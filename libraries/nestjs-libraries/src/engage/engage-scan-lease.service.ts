import { Injectable } from '@nestjs/common';
import { randomBytes } from 'crypto';
import { PrismaRepository } from '@gitroom/nestjs-libraries/database/prisma/prisma.service';

/**
 * Default lease TTL for a claimed scan unit. The extension path is ASYNC — a
 * browser claims a unit, fetches over several jittered pages, then posts back —
 * so the lease must outlive a realistic in-browser scan (and self-heal if the
 * tab closes mid-scan). Generous on purpose; callers may override per path.
 */
export const SCAN_LEASE_TTL_MS = 5 * 60 * 1000;

// Self-hosted organizations can have unlimited keywords and accounts.
const SCAN_ATTEMPT_LOOKUP_BATCH_SIZE = 4_000;

/**
 * Canonical form of a keyword used as the GLOBAL scan-unit key
 * (`EngageScanCursor.scanKey` for scanType='keyword'). Normalising is what makes
 * cross-org dedup work: org1's "AI", org2's " ai " and "Ai" all collapse to one
 * global unit, so the keyword is fetched once for everyone.
 */
export function normalizeKeyword(keyword: string): string {
  return keyword.trim().toLowerCase().replace(/\s+/g, ' ');
}

// Platforms whose target key is case-INSENSITIVE: "@Alice", " alice ",
// "u/Alice" all denote one account, so the scan-unit key (and cross-org/
// cross-path dedup) lowercases them. ID-based platforms whose key is a
// case-SENSITIVE opaque id (Bluesky DID, YouTube channelId) must NOT be added
// here — they fall to the default branch and are preserved verbatim. Reddit is
// here for its CHANNEL scope: subreddit lookups are case-insensitive, so one
// canonical lowercase form keeps the key stable across paths.
const CASE_INSENSITIVE_HANDLE_PLATFORMS = new Set([
  'x',
  'reddit',
  'threads',
  'instagram',
  'tiktok',
  // dev.to normalises usernames to lowercase; Medium @handles are
  // case-insensitive too. Hacker News + Quora keep case-SENSITIVE keys (HN
  // usernames preserve case; Quora profile slugs are "First-Last"), so they are
  // intentionally omitted and fall through to the verbatim branch.
  'devto',
  'medium',
]);

/**
 * Canonical form of a scan target's key (`EngageTrackedAccount.username`), used
 * as `EngageScanCursor.scanKey` for both scan scopes. ONE entry point so every
 * caller (workflow writer, extension enumerator, status reader) keys a target
 * identically — a split "case-sensitive vs not" choice made per call site is
 * exactly the drift this prevents. Strips a leading `@` (X family), `u/` or `r/`
 * (Reddit), then lowercases ONLY for case-insensitive platforms.
 *
 * Reddit rows are CHANNEL scope, so the key is a bare subreddit name and `r/` is
 * the prefix that actually shows up; `u/` is still stripped because the same
 * function fed the (now removed) reddit tracked scope. Agrees with
 * `normalizeSubreddit` on every input that one accepts.
 */
export function normalizeUsername(platform: string, username: string): string {
  const trimmed = username.trim();
  if (CASE_INSENSITIVE_HANDLE_PLATFORMS.has(platform.toLowerCase())) {
    return trimmed
      .replace(/^@/, '')
      .replace(/^\/?[ur]\//i, '')
      .replace(/\/+$/, '')
      .toLowerCase();
  }
  // Case-sensitive / id-based platforms (e.g. Bluesky DID, YouTube channelId):
  // the key is an opaque id — preserve it verbatim, only trimming surrounding ws.
  return trimmed;
}

// Per-platform safe handle charset. Validate (on the NORMALIZED form) at the
// add boundary so a stored username can never shape the X `from:` search query
// (e.g. "evil) OR is:verified"). X: ≤15 alphanumerics/underscore. Reddit: + '-'.
// Unknown platforms: reject only clearly query-unsafe chars (ws, parens, quotes,
// colon — the `from:` operator delimiter).
const HANDLE_PATTERN: Record<string, RegExp> = {
  x: /^[a-z0-9_]{1,15}$/,
  reddit: /^[a-z0-9_-]{1,30}$/,
  // LinkedIn vanity public-id slug (the /in/<handle> segment). Case-preserved
  // (verbatim in normalizeUsername), alphanumerics + hyphen/underscore.
  linkedin: /^[a-zA-Z0-9_-]{1,100}$/,
};
export function isValidUsername(
  platform: string,
  normalizedUsername: string
): boolean {
  if (!normalizedUsername) return false;
  const pattern = HANDLE_PATTERN[platform.toLowerCase()];
  return pattern
    ? pattern.test(normalizedUsername)
    : /^[^\s()"':]+$/.test(normalizedUsername);
}

export interface ScanCursorSnapshot {
  id: string;
  platform: string;
  scanType: string;
  scanKey: string;
  lastSeenExternalId: string | null;
  lastSeenAt: Date | null;
  // The per-claim handle the caller hands to the client AS the taskId. The
  // client never sees the cursor id; it echoes this token back, and only the
  // session holding the current token can complete the lease.
  leaseToken: string;
}

export interface ClaimArgs {
  platform: string;
  scanType: string; // 'keyword' | 'tracked' | 'channel'
  scanKey: string; // normalized keyword | username | subreddit id
  /** Min spacing between two scans of this unit; the cadence gate. */
  cadenceMs: number;
  /**
   * Optional dynamic cadence: when set, the gate uses `cadenceFn(row, now)`
   * instead of the fixed `cadenceMs`, computed from the just-read cursor row
   * (which carries `lastSeenAt`). Lets a caller back off dormant units — e.g.
   * tracked accounts that haven't posted in a while are scanned less often —
   * without an extra read or a schema column. `cadenceMs` stays the base/default.
   */
  cadenceFn?: (row: { lastSeenAt: Date | null }, now: Date) => number;
  /** Bypass the cadence gate (manual / forced refresh). */
  force?: boolean;
  /** Override the lease TTL (stale-reclaim window). */
  leaseTtlMs?: number;
  /** Injectable clock for tests. */
  now?: Date;
  /**
   * Organization taking the lease, recorded so only it may complete or release
   * by token. Omit on the server-side workflow path, which holds the row for one
   * activity and finishes by id.
   */
  claimedByOrgId?: string | null;
}

export interface ReleaseByUnitArgs {
  platform: string;
  scanType: string;
  scanKey: string;
  /** Also clear rate-limit backoff. Defaults to false for safer debug release. */
  clearCooldown?: boolean;
}

export interface ReleaseByUnitResult {
  found: boolean;
  released: boolean;
  platform: string;
  scanType: string;
  scanKey: string;
  previousStatus?: string;
  status?: string;
  reason?: 'cursor not found' | 'not scanning' | 'release race lost';
}

/**
 * Atomic, lease-aware claim/complete/release for a GLOBAL scan unit
 * (`EngageScanCursor`), shared by the workflow and the extension scan path.
 *
 * The cursor row is org-independent — keyed by (platform, scanType, scanKey) —
 * so whichever caller claims a unit first scans it once for every org that
 * subscribes to it; the others skip on the cadence gate. The claim is a single
 * compare-and-swap (only one winner under concurrency) and ALSO reclaims a unit
 * stuck in SCANNING past the lease TTL — essential for the async extension path,
 * where the browser holding the lease may simply vanish.
 */
@Injectable()
export class EngageScanLeaseService {
  constructor(
    private readonly _scanCursor: PrismaRepository<'engageScanCursor'>
  ) {}

  /** Read only scheduling timestamps for the caller's candidate units. */
  async readAttemptTimes(
    units: Pick<ClaimArgs, 'platform' | 'scanType' | 'scanKey'>[]
  ) {
    const attempts = [];
    for (let offset = 0; offset < units.length; offset += SCAN_ATTEMPT_LOOKUP_BATCH_SIZE) {
      const batch = units.slice(offset, offset + SCAN_ATTEMPT_LOOKUP_BATCH_SIZE);
      const groups = new Map<string, { platform: string; scanType: string; scanKeys: string[] }>();
      for (const { platform, scanType, scanKey } of batch) {
        const key = `${platform}:${scanType}`;
        const group = groups.get(key) ?? { platform, scanType, scanKeys: [] };
        group.scanKeys.push(scanKey);
        groups.set(key, group);
      }

      const rows = await this._scanCursor.model.engageScanCursor.findMany({
        where: {
          OR: [...groups.values()].map(({ platform, scanType, scanKeys }) => ({
            platform,
            scanType,
            scanKey: { in: scanKeys },
          })),
        },
        select: {
          platform: true,
          scanType: true,
          scanKey: true,
          lastScanStartedAt: true,
          lastScannedAt: true,
        },
      });
      attempts.push(...rows);
    }
    return attempts;
  }

  /**
   * Try to claim the unit. Returns the cursor snapshot (with the incremental
   * cursor to resume from) on success, or null when it is not due, cooling down,
   * actively leased by someone else, or lost to a concurrent claim.
   */
  async claim(args: ClaimArgs): Promise<ScanCursorSnapshot | null> {
    const now = args.now ?? new Date();
    const leaseTtlMs = args.leaseTtlMs ?? SCAN_LEASE_TTL_MS;
    const staleCutoff = new Date(now.getTime() - leaseTtlMs);

    const row = await this._scanCursor.model.engageScanCursor.upsert({
      where: {
        platform_scanType_scanKey: {
          platform: args.platform,
          scanType: args.scanType,
          scanKey: args.scanKey,
        },
      },
      create: {
        platform: args.platform,
        scanType: args.scanType,
        scanKey: args.scanKey,
        status: 'IDLE',
      },
      update: {},
    });

    const isScanning = row.status === 'SCANNING';
    const isStale =
      isScanning &&
      (!row.lastScanStartedAt || row.lastScanStartedAt <= staleCutoff);

    if (row.status !== 'IDLE' && !isStale) return null;
    // Backing off after a rate-limit.
    if (row.cooldownUntil && row.cooldownUntil > now) return null;
    // Cadence gate — but a stale-SCANNING reclaim retries immediately (its prior
    // attempt never completed), so the gate does not apply to it. The effective
    // cadence may be backed off per-unit via cadenceFn (e.g. dormant accounts).
    const effectiveCadenceMs = args.cadenceFn
      ? args.cadenceFn(row, now)
      : args.cadenceMs;
    if (
      !isStale &&
      !args.force &&
      row.lastScanStartedAt &&
      row.lastScanStartedAt.getTime() + effectiveCadenceMs > now.getTime()
    ) {
      return null;
    }

    // Fresh per-claim secret — rotates the lease so any prior token is dead.
    const leaseToken = randomBytes(24).toString('hex');

    // Claim the exact lease state used for the scheduling decision. If a
    // stale holder resumes and completes after the lookup, the new IDLE
    // state must go through the cadence gate on the next claim.
    const claimed = await this._scanCursor.model.engageScanCursor.updateMany({
      where: {
        id: row.id,
        status: row.status,
        leaseToken: row.leaseToken,
        claimedByOrgId: row.claimedByOrgId,
        lastScanStartedAt: row.lastScanStartedAt,
        cooldownUntil: row.cooldownUntil,
        lastSeenAt: row.lastSeenAt,
      },
      data: {
        status: 'SCANNING',
        lastScanStartedAt: now,
        leaseToken,
        // Always written, including the null of a workflow claim — a leftover
        // owner from a previous claim would otherwise outlive its lease and
        // decide who may complete this one.
        claimedByOrgId: args.claimedByOrgId ?? null,
      },
    });
    if (claimed.count !== 1) return null; // lost the race

    return {
      id: row.id,
      platform: row.platform,
      scanType: row.scanType,
      scanKey: row.scanKey,
      lastSeenExternalId: row.lastSeenExternalId,
      lastSeenAt: row.lastSeenAt,
      leaseToken,
    };
  }

  /**
   * Renew a browser lease immediately before a platform read. An old lease
   * can resume if its current token still owns the row. A reclaim that wins
   * first rotates the token, and a resume that wins first resets the age
   * checked by the reclaim. The last completed scan and cursor stay intact.
   */
  async resumeByToken(leaseToken: string, orgId: string): Promise<number> {
    const now = new Date();
    const result = await this._scanCursor.model.engageScanCursor.updateMany({
      where: {
        leaseToken,
        status: 'SCANNING',
        claimedByOrgId: orgId,
        // An older request must not shorten a lease already renewed by a
        // more recent request for this token.
        lastScanStartedAt: { lte: now },
      },
      data: { lastScanStartedAt: now },
    });
    if (result.count !== 1) return 0;

    const elapsedMs = Math.max(0, Date.now() - now.getTime());
    return Math.max(0, SCAN_LEASE_TTL_MS - elapsedMs);
  }

  /**
   * Complete a lease the EXTENSION holds, identified by its `leaseToken` (the
   * client never learns the cursor id). Atomically requires the token to match
   * the CURRENT lease AND the unit to still be SCANNING — a stale/forged/rotated
   * token matches 0 rows. Returns true on success, false when the token is
   * invalid/expired (caller should ignore the submission).
   */
  async completeByToken(
    leaseToken: string,
    orgId: string,
    next: { lastSeenExternalId?: string | null; lastSeenAt?: Date | null },
    now: Date = new Date()
  ): Promise<boolean> {
    const res = await this._scanCursor.model.engageScanCursor.updateMany({
      // `claimedByOrgId` is matched, not merely read: a token is a bearer
      // credential, so possession alone must not be enough to complete someone
      // else's lease. A lease claimed before this column existed carries null
      // and therefore no longer matches — it is left to expire on the 5-minute
      // TTL and be reclaimed, which is the whole cost of the migration.
      where: { leaseToken, status: 'SCANNING', claimedByOrgId: orgId },
      data: {
        status: 'IDLE',
        lastScannedAt: now,
        lastSeenExternalId: next.lastSeenExternalId ?? null,
        lastSeenAt: next.lastSeenAt ?? null,
        cooldownUntil: null,
        leaseToken: null,
        claimedByOrgId: null,
      },
    });
    return res.count === 1;
  }

  /**
   * Release a token-held lease without advancing (skipped/aborted by client).
   * Scoped to the holder for the same reason as {@link completeByToken}:
   * releasing someone else's in-flight lease hands their unit to whoever claims
   * it next, discarding the pages they already fetched.
   */
  async releaseByToken(leaseToken: string, orgId: string): Promise<boolean> {
    const res = await this._scanCursor.model.engageScanCursor.updateMany({
      where: { leaseToken, status: 'SCANNING', claimedByOrgId: orgId },
      data: { status: 'IDLE', leaseToken: null, claimedByOrgId: null },
    });
    return res.count === 1;
  }

  /**
   * Admin/debug release by global scan unit identity. This intentionally does
   * not advance cursor fields; it only clears the active lease so the unit can
   * be claimed again. The caller must provide already-normalized scanKey.
   */
  async releaseByUnit(args: ReleaseByUnitArgs): Promise<ReleaseByUnitResult> {
    const identity = {
      platform: args.platform,
      scanType: args.scanType,
      scanKey: args.scanKey,
    };
    const row = await this._scanCursor.model.engageScanCursor.findUnique({
      where: { platform_scanType_scanKey: identity },
      select: {
        id: true,
        platform: true,
        scanType: true,
        scanKey: true,
        status: true,
      },
    });

    if (!row) {
      return {
        found: false,
        released: false,
        ...identity,
        reason: 'cursor not found',
      };
    }

    const current = {
      platform: row.platform,
      scanType: row.scanType,
      scanKey: row.scanKey,
      previousStatus: row.status,
      status: row.status,
    };

    if (row.status !== 'SCANNING') {
      return {
        found: true,
        released: false,
        ...current,
        reason: 'not scanning',
      };
    }

    const data: {
      status: 'IDLE';
      leaseToken: null;
      claimedByOrgId: null;
      cooldownUntil?: null;
    } = { status: 'IDLE', leaseToken: null, claimedByOrgId: null };
    if (args.clearCooldown) data.cooldownUntil = null;

    const res = await this._scanCursor.model.engageScanCursor.updateMany({
      where: { id: row.id, status: 'SCANNING' },
      data,
    });

    if (res.count !== 1) {
      return {
        found: true,
        released: false,
        ...current,
        reason: 'release race lost',
      };
    }

    return {
      found: true,
      released: true,
      ...current,
      status: 'IDLE',
    };
  }

  // ─── Id-based lifecycle (synchronous WORKFLOW path) ────────────────────────
  // The workflow holds the cursor row for the duration of one activity, so it
  // completes/cools/releases by id (no rotating token needed). It shares this
  // service's `claim` — and thus its stale-SCANNING reclaim — so a crashed
  // worker's lease self-heals instead of stranding the unit forever.

  /** Finish a scan: advance the incremental cursor and release the lease. */
  async complete(
    id: string,
    next: { lastSeenExternalId?: string | null; lastSeenAt?: Date | null },
    now: Date = new Date()
  ): Promise<void> {
    await this._scanCursor.model.engageScanCursor.update({
      where: { id },
      data: {
        status: 'IDLE',
        lastScannedAt: now,
        lastSeenExternalId: next.lastSeenExternalId ?? null,
        lastSeenAt: next.lastSeenAt ?? null,
        cooldownUntil: null,
        leaseToken: null,
        claimedByOrgId: null,
      },
    });
  }

  /** Back off this unit until `until` after a rate-limit, releasing the lease. */
  async cooldown(id: string, until: Date): Promise<void> {
    await this._scanCursor.model.engageScanCursor.update({
      where: { id },
      data: {
        status: 'IDLE',
        cooldownUntil: until,
        leaseToken: null,
        claimedByOrgId: null,
      },
    });
  }

  /**
   * Release the lease without advancing the cursor (skipped/aborted). With
   * `resetStartedAt`, also clear lastScanStartedAt so the cadence gate does not
   * count this as a completed scan — the unit becomes due again immediately.
   */
  async release(
    id: string,
    opts: { resetStartedAt?: boolean } = {}
  ): Promise<void> {
    await this._scanCursor.model.engageScanCursor.update({
      where: { id },
      data: {
        status: 'IDLE',
        leaseToken: null,
        claimedByOrgId: null,
        ...(opts.resetStartedAt && { lastScanStartedAt: null }),
      },
    });
  }
}
