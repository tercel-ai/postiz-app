import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  EngageScanLeaseService,
  normalizeKeyword,
  normalizeUsername,
  isValidUsername,
  SCAN_LEASE_TTL_MS,
} from '../engage-scan-lease.service';

function build(row: any, mutateCount = 1) {
  const engageScanCursor = {
    upsert: vi.fn(async () => row),
    findUnique: vi.fn(async () => row),
    findMany: vi.fn(async (_where: unknown) => [row]),
    updateMany: vi.fn(async () => ({ count: mutateCount })),
    update: vi.fn(async () => ({})),
  };
  const repo = { model: { engageScanCursor } } as any;
  return { svc: new EngageScanLeaseService(repo), engageScanCursor };
}

const NOW = new Date('2026-06-17T12:00:00.000Z');
const base = {
  id: 'c1',
  platform: 'reddit',
  scanType: 'keyword',
  scanKey: 'ai',
  status: 'IDLE',
  lastScanStartedAt: null,
  lastSeenExternalId: null,
  lastSeenAt: null,
  cooldownUntil: null,
};
const claimArgs = {
  platform: 'reddit',
  scanType: 'keyword',
  scanKey: 'ai',
  cadenceMs: 6 * 3600_000,
  now: NOW,
};

describe('normalizeKeyword', () => {
  it('lowercases, trims and collapses whitespace', () => {
    expect(normalizeKeyword('  AI ')).toBe('ai');
    expect(normalizeKeyword('Machine   Learning')).toBe('machine learning');
    expect(normalizeKeyword('Ai')).toBe(normalizeKeyword(' ai '));
  });
});

describe('normalizeUsername', () => {
  it('case-insensitive platforms: trims, strips @ / u/ prefix, lowercases', () => {
    expect(normalizeUsername('x', '  @Alice ')).toBe('alice');
    expect(normalizeUsername('x', 'Alice')).toBe(normalizeUsername('x', '@alice'));
    expect(normalizeUsername('reddit', 'u/Spez')).toBe('spez');
    expect(normalizeUsername('reddit', '/u/Spez')).toBe('spez');
  });

  it('the X from: query value is invariant to case/@ (same scan-unit key)', () => {
    expect(normalizeUsername('x', '@ElonMusk')).toBe('elonmusk');
    expect(normalizeUsername('x', 'elonmusk')).toBe('elonmusk');
  });

  it('case-SENSITIVE / unknown platforms are preserved verbatim (no lowercasing)', () => {
    // A future id-based platform (e.g. a Bluesky DID) must not be mangled.
    expect(normalizeUsername('bluesky', 'did:plc:AbC123')).toBe('did:plc:AbC123');
    expect(normalizeUsername('youtube', 'UC_AbC')).toBe('UC_AbC');
  });
});

describe('isValidUsername (from: query-injection guard)', () => {
  it('accepts plain handles per platform', () => {
    expect(isValidUsername('x', 'elonmusk')).toBe(true);
    expect(isValidUsername('x', 'a_b_123')).toBe(true);
    expect(isValidUsername('reddit', 'some-user_1')).toBe(true);
  });

  it('rejects query-shaping / out-of-charset usernames', () => {
    expect(isValidUsername('x', 'evil) or is:verified')).toBe(false); // spaces + parens
    expect(isValidUsername('x', 'from:victim')).toBe(false); // colon (from: operator)
    expect(isValidUsername('x', 'waytoolongusername16')).toBe(false); // > 15 chars
    expect(isValidUsername('x', '')).toBe(false); // empty (e.g. after stripping)
    expect(isValidUsername('reddit', 'bad)name')).toBe(false);
  });
});

describe('EngageScanLeaseService.readAttemptTimes', () => {
  it('looks up the exact candidate keys in bounded batches for an uncapped organization', async () => {
    const { svc, engageScanCursor } = build(base);
    const keywords = Array.from({ length: 4_000 }, (_, index) => `keyword-${index}`);
    const units = [
      ...keywords.map((scanKey) => ({ platform: 'youtube', scanType: 'keyword', scanKey })),
      { platform: 'reddit', scanType: 'channel', scanKey: 'ai' },
      { platform: 'reddit', scanType: 'keyword', scanKey: 'ai' },
    ];

    await svc.readAttemptTimes(units);
    expect(engageScanCursor.findMany).toHaveBeenCalledTimes(2);
    expect(engageScanCursor.findMany).toHaveBeenNthCalledWith(1, expect.objectContaining({
      where: { OR: [{ platform: 'youtube', scanType: 'keyword', scanKey: { in: keywords } }] },
    }));
    expect(engageScanCursor.findMany).toHaveBeenNthCalledWith(2, expect.objectContaining({
      where: { OR: [
        { platform: 'reddit', scanType: 'channel', scanKey: { in: ['ai'] } },
        { platform: 'reddit', scanType: 'keyword', scanKey: { in: ['ai'] } },
      ] },
    }));
  });
});

describe('EngageScanLeaseService.claim', () => {
  beforeEach(() => vi.clearAllMocks());

  it('claims an IDLE unit, writes a fresh leaseToken, and returns it', async () => {
    const { svc, engageScanCursor } = build({ ...base });
    const res = await svc.claim(claimArgs);
    expect(res).toMatchObject({ id: 'c1', scanKey: 'ai' });
    expect(res!.leaseToken).toMatch(/^[0-9a-f]{48}$/); // 24 random bytes, hex
    const data = engageScanCursor.updateMany.mock.calls[0][0].data;
    expect(data.status).toBe('SCANNING');
    expect(data.lastScanStartedAt).toBe(NOW);
    expect(data.leaseToken).toBe(res!.leaseToken); // same token persisted + returned
  });

  it('rotates the token each claim (two claims → different tokens)', async () => {
    const a = await build({ ...base }).svc.claim(claimArgs);
    const b = await build({ ...base }).svc.claim(claimArgs);
    expect(a!.leaseToken).not.toBe(b!.leaseToken);
  });

  it('skips a unit freshly leased by someone else (SCANNING, not stale)', async () => {
    const fresh = new Date(NOW.getTime() - 10_000); // 10s ago, well within TTL
    const { svc, engageScanCursor } = build({
      ...base,
      status: 'SCANNING',
      lastScanStartedAt: fresh,
    });
    expect(await svc.claim(claimArgs)).toBeNull();
    expect(engageScanCursor.updateMany).not.toHaveBeenCalled();
  });

  it('reclaims a STALE SCANNING unit (lease expired — browser vanished)', async () => {
    const stale = new Date(NOW.getTime() - SCAN_LEASE_TTL_MS - 1000);
    const { svc, engageScanCursor } = build({
      ...base,
      status: 'SCANNING',
      lastScanStartedAt: stale,
    });
    const res = await svc.claim(claimArgs);
    expect(res).not.toBeNull();
    expect(engageScanCursor.updateMany).toHaveBeenCalledTimes(1);
  });

  it('honours the cadence gate: skips a recently-scanned IDLE unit', async () => {
    const recent = new Date(NOW.getTime() - 60_000); // 1min ago < 6h cadence
    const { svc } = build({ ...base, lastScanStartedAt: recent });
    expect(await svc.claim(claimArgs)).toBeNull();
  });

  it('force bypasses the cadence gate', async () => {
    const recent = new Date(NOW.getTime() - 60_000);
    const { svc, engageScanCursor } = build({ ...base, lastScanStartedAt: recent });
    expect(await svc.claim({ ...claimArgs, force: true })).not.toBeNull();
    expect(engageScanCursor.updateMany).toHaveBeenCalledTimes(1);
  });

  it('skips a unit still in cooldown', async () => {
    const until = new Date(NOW.getTime() + 60_000);
    const { svc } = build({ ...base, cooldownUntil: until });
    expect(await svc.claim(claimArgs)).toBeNull();
  });

  it('returns null when the atomic CAS loses the race (0 rows updated)', async () => {
    const { svc } = build({ ...base }, 0);
    expect(await svc.claim(claimArgs)).toBeNull();
  });
});


describe('EngageScanLeaseService.resumeByToken', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  function buildTwoBrowsers() {
    const row = {
      ...base,
      lastScanStartedAt: null as Date | null,
      cooldownUntil: null as Date | null,
      lastSeenExternalId: 'previous-post' as string | null,
      lastSeenAt: NOW as Date | null,
      leaseToken: null as string | null,
      claimedByOrgId: null as string | null,
    };
    type ExactConditions = Pick<typeof row, 'id' | 'status' | 'leaseToken' | 'claimedByOrgId' | 'cooldownUntil' | 'lastSeenAt'>;
    type Conditions = Partial<ExactConditions> & {
      lastScanStartedAt?: Date | { lte: Date } | null;
      OR?: Conditions[];
    };

    function matches({ lastScanStartedAt, OR, ...exact }: Conditions): boolean {
      for (const [key, value] of Object.entries(exact)) {
        const current = row[key as keyof ExactConditions];
        if (value instanceof Date) {
          if (!(current instanceof Date) || current.getTime() !== value.getTime()) return false;
        } else if (current !== value) {
          return false;
        }
      }
      if (lastScanStartedAt === null && row.lastScanStartedAt !== null) return false;
      if (lastScanStartedAt instanceof Date && lastScanStartedAt.getTime() !== row.lastScanStartedAt?.getTime()) return false;
      if (lastScanStartedAt && 'lte' in lastScanStartedAt &&
          (!row.lastScanStartedAt || row.lastScanStartedAt > lastScanStartedAt.lte)) return false;
      return !OR || OR.some(matches);
    }

    async function commit({ where, data }: { where: Conditions; data: Partial<typeof row> }) {
      if (!matches(where)) return { count: 0 };
      Object.assign(row, data);
      return { count: 1 };
    }

    const updateMany = vi.fn(commit);
    const repo = { model: { engageScanCursor: { upsert: async () => ({ ...row }), updateMany } } };
    return {
      a: new EngageScanLeaseService(repo as any),
      b: new EngageScanLeaseService(repo as any),
      row,
      updateMany,
      commit,
    };
  }

  const sameOrg = 'test-org';
  const claimNow = { ...claimArgs, now: undefined, claimedByOrgId: sameOrg };

  it('denies the first browser after another browser reclaims the unit at five minutes', async () => {
    const { a, b, row } = buildTwoBrowsers();
    const first = (await a.claim(claimNow))!;
    vi.setSystemTime(NOW.getTime() + SCAN_LEASE_TTL_MS - 1);
    await expect(b.claim(claimNow)).resolves.toBeNull();

    vi.setSystemTime(NOW.getTime() + SCAN_LEASE_TTL_MS);
    const second = (await b.claim(claimNow))!;
    expect(second.leaseToken).not.toBe(first.leaseToken);
    vi.setSystemTime(Date.now() + 2_000);
    const startedBeforeResume = row.lastScanStartedAt;
    await expect(a.resumeByToken(first.leaseToken, sameOrg)).resolves.toBe(0);
    await expect(a.resumeByToken(second.leaseToken, 'different-org')).resolves.toBe(0);
    expect(row.lastScanStartedAt).toBe(startedBeforeResume);

    await expect(b.resumeByToken(second.leaseToken, sameOrg)).resolves.toBe(SCAN_LEASE_TTL_MS);
    expect(row).toMatchObject({
      leaseToken: second.leaseToken,
      lastScanStartedAt: new Date(),
      lastSeenExternalId: 'previous-post',
      lastSeenAt: NOW,
    });
    await expect(b.completeByToken(second.leaseToken, sameOrg, { lastSeenExternalId: 'next-post' })).resolves.toBe(true);
    expect(row).toMatchObject({ status: 'IDLE', leaseToken: null, lastSeenExternalId: 'next-post' });
  });

  it('reports the remaining duration after the conditional database update', async () => {
    const { a, updateMany, commit } = buildTwoBrowsers();
    const first = (await a.claim(claimNow))!;
    updateMany.mockImplementationOnce(async (renewal) => {
      vi.setSystemTime(Date.now() + 250);
      return commit(renewal);
    });
    await expect(a.resumeByToken(first.leaseToken, sameOrg)).resolves.toBe(SCAN_LEASE_TTL_MS - 250);
  });

  it('lets the current browser resume a lease past five minutes before a racing reclaim commits', async () => {
    const { a, b, row, updateMany, commit } = buildTwoBrowsers();
    const first = (await a.claim(claimNow))!;
    vi.setSystemTime(NOW.getTime() + SCAN_LEASE_TTL_MS + 1);

    updateMany.mockImplementationOnce(async (reclaim) => {
      // Browser B already saw a stale lease during lookup. Browser A wins
      // the atomic resume before B's conditional update reaches the row.
      await expect(a.resumeByToken(first.leaseToken, sameOrg)).resolves.toBe(SCAN_LEASE_TTL_MS);
      return commit(reclaim);
    });
    await expect(b.claim(claimNow)).resolves.toBeNull();
    expect(row).toMatchObject({ leaseToken: first.leaseToken, lastScanStartedAt: new Date() });
  });

  it('denies a stale reclaim if the original browser resumes and completes after lookup', async () => {
    const { a, b, row, updateMany, commit } = buildTwoBrowsers();
    const first = (await a.claim(claimNow))!;
    vi.setSystemTime(NOW.getTime() + SCAN_LEASE_TTL_MS + 1);

    updateMany.mockImplementationOnce(async (reclaim) => {
      // B observed SCANNING and skipped the cadence gate. A renewed and
      // completed the scan before B could write its claim.
      await expect(a.resumeByToken(first.leaseToken, sameOrg)).resolves.toBe(SCAN_LEASE_TTL_MS);
      await expect(a.completeByToken(first.leaseToken, sameOrg, {
        lastSeenExternalId: 'completed-by-a',
        lastSeenAt: new Date(),
      })).resolves.toBe(true);
      return commit(reclaim);
    });

    await expect(b.claim(claimNow)).resolves.toBeNull();
    expect(row).toMatchObject({ status: 'IDLE', leaseToken: null, lastSeenExternalId: 'completed-by-a' });
    // A subsequent claim must see the completed attempt and apply cadence.
    await expect(b.claim(claimNow)).resolves.toBeNull();
  });
});

describe('EngageScanLeaseService id-based lifecycle (workflow path)', () => {
  beforeEach(() => vi.clearAllMocks());

  it('complete advances the cursor, clears the token, and releases', async () => {
    const { svc, engageScanCursor } = build({ ...base });
    await svc.complete('c1', { lastSeenExternalId: 't3_x', lastSeenAt: NOW }, NOW);
    const data = engageScanCursor.update.mock.calls[0][0].data;
    expect(data).toMatchObject({
      status: 'IDLE',
      lastSeenExternalId: 't3_x',
      lastSeenAt: NOW,
      cooldownUntil: null,
      leaseToken: null,
    });
  });

  it('cooldown releases the lease with a back-off', async () => {
    const until = new Date(NOW.getTime() + 900_000);
    const { svc, engageScanCursor } = build({ ...base });
    await svc.cooldown('c1', until);
    expect(engageScanCursor.update.mock.calls[0][0].data).toEqual({
      status: 'IDLE',
      cooldownUntil: until,
      leaseToken: null,
      claimedByOrgId: null,
    });
  });

  it('release with resetStartedAt makes the unit due again immediately', async () => {
    const { svc, engageScanCursor } = build({ ...base });
    await svc.release('c1', { resetStartedAt: true });
    expect(engageScanCursor.update.mock.calls[0][0].data).toEqual({
      status: 'IDLE',
      leaseToken: null,
      claimedByOrgId: null,
      lastScanStartedAt: null,
    });
  });
});

describe('EngageScanLeaseService.completeByToken (session binding)', () => {
  beforeEach(() => vi.clearAllMocks());

  it('completes when the token matches the current SCANNING lease', async () => {
    const { svc, engageScanCursor } = build({ ...base }, 1);
    const ok = await svc.completeByToken(
      'tok123',
      'org1',
      { lastSeenExternalId: 't3_x', lastSeenAt: NOW },
      NOW
    );
    expect(ok).toBe(true);
    const call = (engageScanCursor.updateMany.mock.calls[0] as any[])[0];
    expect(call.where).toEqual({
      leaseToken: 'tok123',
      status: 'SCANNING',
      claimedByOrgId: 'org1',
    });
    expect(call.data.leaseToken).toBeNull(); // token cleared on complete
    expect(call.data.claimedByOrgId).toBeNull(); // and so is the owner
    expect(call.data.status).toBe('IDLE');
  });

  it('returns false for a stale/forged/rotated token (0 rows matched)', async () => {
    const { svc } = build({ ...base }, 0);
    expect(await svc.completeByToken('wrong', 'org1', {}, NOW)).toBe(false);
  });

  it('scopes the update to the claiming org, so a token alone is not enough', async () => {
    // The token is a bearer credential. Without claimedByOrgId in the WHERE,
    // any org holding one could complete a lease it never took — and the ingest
    // that follows writes rows for every OTHER subscriber of that unit.
    const { svc, engageScanCursor } = build({ ...base }, 0);
    expect(await svc.completeByToken('tok123', 'other-org', {}, NOW)).toBe(false);
    expect(
      (engageScanCursor.updateMany.mock.calls[0] as any[])[0].where
    ).toMatchObject({
      claimedByOrgId: 'other-org',
    });
  });

  it('releaseByToken returns false when the token no longer owns the lease', async () => {
    const { svc } = build({ ...base }, 0);
    expect(await svc.releaseByToken('wrong', 'org1')).toBe(false);
  });

  it('releaseByToken is org-scoped too', async () => {
    const { svc, engageScanCursor } = build({ ...base }, 0);
    expect(await svc.releaseByToken('tok123', 'other-org')).toBe(false);
    expect(
      (engageScanCursor.updateMany.mock.calls[0] as any[])[0].where
    ).toEqual({
      leaseToken: 'tok123',
      status: 'SCANNING',
      claimedByOrgId: 'other-org',
    });
  });
});

describe('EngageScanLeaseService.claim — lease ownership', () => {
  beforeEach(() => vi.clearAllMocks());

  it('records the claiming org on the CAS write', async () => {
    const { svc, engageScanCursor } = build({ ...base }, 1);
    await svc.claim({
      platform: 'reddit',
      scanType: 'keyword',
      scanKey: 'mcp',
      cadenceMs: 0,
      force: true,
      claimedByOrgId: 'org1',
    });
    expect(
      (engageScanCursor.updateMany.mock.calls[0] as any[])[0].data
    ).toMatchObject({ status: 'SCANNING', claimedByOrgId: 'org1' });
  });

  it('writes an explicit null for a server-side (workflow) claim', async () => {
    // Always written, never left out: a previous claimant's org would otherwise
    // outlive its lease and decide who may complete the NEXT one.
    const { svc, engageScanCursor } = build({ ...base }, 1);
    await svc.claim({
      platform: 'reddit',
      scanType: 'keyword',
      scanKey: 'mcp',
      cadenceMs: 0,
      force: true,
    });
    expect(
      (engageScanCursor.updateMany.mock.calls[0] as any[])[0].data.claimedByOrgId
    ).toBeNull();
  });
});

describe('EngageScanLeaseService.releaseByUnit (admin debug)', () => {
  beforeEach(() => vi.clearAllMocks());

  it('releases a SCANNING cursor by global unit without advancing the cursor', async () => {
    const row = {
      ...base,
      status: 'SCANNING',
      leaseToken: 'tok123',
      cooldownUntil: new Date(NOW.getTime() + 60_000),
    };
    const { svc, engageScanCursor } = build(row);

    const result = await svc.releaseByUnit({
      platform: 'reddit',
      scanType: 'keyword',
      scanKey: 'ai',
    });

    expect(result).toEqual({
      found: true,
      released: true,
      previousStatus: 'SCANNING',
      status: 'IDLE',
      platform: 'reddit',
      scanType: 'keyword',
      scanKey: 'ai',
    });
    expect(engageScanCursor.updateMany).toHaveBeenCalledWith({
      where: { id: 'c1', status: 'SCANNING' },
      data: { status: 'IDLE', leaseToken: null, claimedByOrgId: null },
    });
  });

  it('can clear cooldown when explicitly requested', async () => {
    const { svc, engageScanCursor } = build({ ...base, status: 'SCANNING' });

    await svc.releaseByUnit({
      platform: 'reddit',
      scanType: 'keyword',
      scanKey: 'ai',
      clearCooldown: true,
    });

    expect(engageScanCursor.updateMany.mock.calls[0][0].data).toEqual({
      status: 'IDLE',
      leaseToken: null,
      claimedByOrgId: null,
      cooldownUntil: null,
    });
  });

  it('reports not scanning without mutating an IDLE cursor', async () => {
    const { svc, engageScanCursor } = build({ ...base, status: 'IDLE' });

    await expect(
      svc.releaseByUnit({ platform: 'reddit', scanType: 'keyword', scanKey: 'ai' })
    ).resolves.toMatchObject({
      found: true,
      released: false,
      previousStatus: 'IDLE',
      status: 'IDLE',
      reason: 'not scanning',
    });
    expect(engageScanCursor.updateMany).not.toHaveBeenCalled();
  });

  it('reports cursor not found', async () => {
    const { svc } = build(null);

    await expect(
      svc.releaseByUnit({ platform: 'reddit', scanType: 'keyword', scanKey: 'ai' })
    ).resolves.toEqual({
      found: false,
      released: false,
      platform: 'reddit',
      scanType: 'keyword',
      scanKey: 'ai',
      reason: 'cursor not found',
    });
  });
});

describe('EngageScanLeaseService.claim cadenceFn (dormant-account backoff)', () => {
  const H = 3600_000;
  const DAY = 86_400_000;
  // 7d+ quiet → 4× base; else base. Mirrors trackedBackoffCadenceMs' top tier.
  const backoff =
    (baseMs: number) =>
    (row: { lastSeenAt: Date | null }, now: Date) =>
      row.lastSeenAt && now.getTime() - row.lastSeenAt.getTime() >= 7 * DAY
        ? baseMs * 4
        : baseMs;

  it('is NOT due under the multiplied cadence even though the base interval elapsed', async () => {
    const { svc, engageScanCursor } = build({
      ...base,
      lastScanStartedAt: new Date(NOW.getTime() - 7 * H), // base 6h would be due
      lastSeenAt: new Date(NOW.getTime() - 8 * DAY), // dormant → 4× = 24h
    });
    const out = await svc.claim({ ...claimArgs, cadenceMs: 6 * H, cadenceFn: backoff(6 * H) });
    expect(out).toBeNull(); // 7h < 24h backed-off cadence
    expect(engageScanCursor.updateMany).not.toHaveBeenCalled();
  });

  it('claims once the multiplied cadence has elapsed', async () => {
    const { svc, engageScanCursor } = build({
      ...base,
      lastScanStartedAt: new Date(NOW.getTime() - 25 * H), // > 24h backoff
      lastSeenAt: new Date(NOW.getTime() - 8 * DAY),
    });
    const out = await svc.claim({ ...claimArgs, cadenceMs: 6 * H, cadenceFn: backoff(6 * H) });
    expect(out).not.toBeNull();
    expect(engageScanCursor.updateMany).toHaveBeenCalledTimes(1);
  });

  it('a freshly-active account (recent lastSeenAt) uses the base cadence', async () => {
    const { svc, engageScanCursor } = build({
      ...base,
      lastScanStartedAt: new Date(NOW.getTime() - 7 * H), // base 6h elapsed
      lastSeenAt: new Date(NOW.getTime() - 1 * H), // active → no backoff
    });
    const out = await svc.claim({ ...claimArgs, cadenceMs: 6 * H, cadenceFn: backoff(6 * H) });
    expect(out).not.toBeNull(); // 7h > base 6h
    expect(engageScanCursor.updateMany).toHaveBeenCalledTimes(1);
  });
});
