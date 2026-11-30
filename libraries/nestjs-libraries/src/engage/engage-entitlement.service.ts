import {
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleInit,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { randomBytes } from 'crypto';
import { AiUsageInfo } from '@gitroom/nestjs-libraries/openai/openai.service';
import dayjs from 'dayjs';
import utc from 'dayjs/plugin/utc';
import { SettingsService } from '@gitroom/nestjs-libraries/database/prisma/settings/settings.service';
import { UsersService } from '@gitroom/nestjs-libraries/database/prisma/users/users.service';
import {
  AiseeCreditService,
} from '@gitroom/nestjs-libraries/database/prisma/ai-pricing/aisee-credit.service';
import {
  AiseeBusinessType,
  AiseeCostItem,
  deriveTokenColumns,
  AISEE_PLAN_CODES,
  AiseePlanCode,
  normalizeAiseePlanName,
  resolveAiseePlanCode,
} from '@gitroom/nestjs-libraries/database/prisma/ai-pricing/aisee.client';
import {
  PrismaRepository,
  PrismaTransaction,
} from '@gitroom/nestjs-libraries/database/prisma/prisma.service';
import { CHANNEL_SCOPE_PLATFORMS } from '@gitroom/nestjs-libraries/engage/engage-scan-target';

dayjs.extend(utc);

// ─── Settings keys (admin-configurable via /admin/settings, no redeploy) ──────
export const ENGAGE_ENTITLEMENTS_KEY = 'engage_entitlements';
export const ENGAGE_REPLY_CREDITS_KEY = 'engage_reply_credits';

// NOTE: the former `engage_periodic_metrics_enabled` toggle was removed together
// with the daily engageDataTicksWorkflow. Engage reply metrics now refresh ONLY
// on page-visit events (refreshOnVisit) — "no views → no update" — with no
// background re-poll path to gate.

// Key under Organization.data holding the org's user-set metrics-monitoring
// window (days). Cross-module: governs both own-post analytics and engage
// (opportunities/sent) monitoring, so it lives org-level, not in EngageConfig.
export const ORG_DATA_METRICS_WINDOW_KEY = 'metricsWindowDays';

// Reply-cap reservation lifecycle, stored as BillingRecord.status. The cap is
// the count of engage_reply rows whose status is NOT 'released': a reservation
// is written BEFORE generation (so concurrent requests see it and the cap holds
// even if the later charge fails), then settled (success/unbilled) on a
// delivered draft or released (excluded) on failure/abort.
const RESERVED_STATUS = 'reserved';
const RELEASED_STATUS = 'released';
// Prisma error code for a serialization conflict (Postgres 40001) — the signal
// to retry the cap reserve under SERIALIZABLE.
const SERIALIZATION_FAILURE_CODE = 'P2034';

export type EngagePlanCode = AiseePlanCode;
const ENGAGE_PLAN_CODES: readonly EngagePlanCode[] = AISEE_PLAN_CODES;
export type ReplyLength = 'short' | 'medium' | 'long';

/**
 * The unit kinds a plan caps. `tracked` (priority accounts) and `subreddit`
 * (monitored channels) are two names for rows of the SAME table — they were
 * separate tables until the scan-target merge, and both have always drawn from
 * the SAME cap pair (`priorityAccounts*`), scoped PER PLATFORM. The two names
 * survive as caller-facing labels; every count below treats them identically.
 */
export type EngageLimitType = 'keyword' | 'tracked' | 'subreddit';

/** True for the caller-facing labels that both mean "a scan target". */
const isTargetLimit = (type: EngageLimitType): boolean => type !== 'keyword';

/** Which cap rejected an activation — the org-wide budget or the per-project one. */
export type EngageLimitScope = 'organization' | 'project';

/**
 * Per-plan engage limits. `null` means "unlimited" (no hard cap). Mirrors the
 * product spec table; every value is overridable from the Settings store.
 *
 * Caps come in PAIRS: an org-wide budget (`*Max`) and a per-project one
 * (`*PerProjectMax`). Both are enforced on every activation, so the effective
 * headroom for one project is `min(org remaining, project remaining)` — the
 * org cap bounds what the account can run in total, the project cap stops a
 * single project from consuming the whole account budget. A per-project value
 * larger than its org counterpart is not an error; the org cap simply wins.
 */
export interface EngageEntitlement {
  /** Max simultaneously-enabled keywords, org-wide. */
  keywordsMax: number | null;
  /**
   * Max enabled priority accounts PER PLATFORM, org-wide (0 = feature hidden).
   * One pool per platform: on each platform, tracked accounts AND monitored
   * channels (subreddits, LinkedIn pages, …) count against it together — so a
   * cap of 10 allows up to 10 follows on X plus 10 on Reddit, etc.
   */
  priorityAccountsMax: number | null;
  /** Max simultaneously-enabled keywords within ONE project. */
  keywordsPerProjectMax: number | null;
  /**
   * Max enabled priority accounts PER PLATFORM within ONE project — same
   * per-platform pool as `priorityAccountsMax` (tracked accounts + monitored
   * channels combined), scoped to the project.
   */
  priorityAccountsPerProjectMax: number | null;
  /** Scan cadence applied to this org's keyword/channel/tracked units. */
  scanIntervalHours: number;
  /** Max reply drafts generated per billing period (null = unlimited). */
  replyMonthlyCap: number | null;
  /**
   * Plan ceiling (in days) for how far back a post stays under metrics
   * monitoring after it is published. The effective window is
   * `min(user override, metricsWindowDaysMax)`; a user cannot monitor beyond
   * this cap. Not nullable — an unbounded window would defeat the demand-driven
   * fetch design (it would pull every historical post).
   */
  metricsWindowDaysMax: number;
  /**
   * Minimum spacing (hours) between two metrics fetches for the same post — the
   * dedup gate behind the demand-driven extension fetch ("don't re-pull what was
   * pulled recently"). Lower = fresher (higher tiers refresh more often).
   */
  metricsFetchIntervalHours: number;
}

export type EngageEntitlementMap = Record<EngagePlanCode, EngageEntitlement>;

export interface EngageReplyCredits {
  /** Base credits for a Short reply. */
  base: number;
  /** Length multipliers applied to `base`; cost = round(base × multiplier). */
  multipliers: Record<ReplyLength, number>;
}

// ─── Defaults (seeded on first boot; spec §1 + §3.2) ──────────────────────────
// priorityAccounts caps absorb the former subreddits caps (sum of the two old
// defaults; null = unlimited wins): starter 0+10, developer 10+50, pro
// null+150 / per-project 2+2, 10+8, 20+15. The pool applies PER PLATFORM, so
// each platform independently gets this many follows (accounts + channels).
//
// starter/developer/pro are legacy tiers, retained only so pre-existing
// subscriptions keep resolving (see AiseePlanCode). 'growth-loop' is the only
// plan aisee-core sells going forward.
//
// growth-loop no longer copies the old 'pro' shape. 'pro' left
// priorityAccountsMax unlimited, which was survivable while aisee-core still
// capped how many products a tier could own — it does not: GROWTH_LOOP's
// product limit is null (unlimited) in product_limit_service.py, so an
// unlimited per-platform follow pool times an unlimited project count left the
// scan-unit count, and therefore the ingest volume it authorises, with no
// upper bound at all. A DEFAULT is a safety floor, not a tuning knob: it has to
// hold when an admin has configured nothing. Settings overrides raise it.
//
// Note the same null still stands on 'pro' — deliberately, since that tier is
// closed to new subscriptions and its remaining orgs were sold uncapped.
//
// growth-loop's PER-PROJECT numbers are the ones the plan is actually sold on,
// so they are transcribed from the plan panel in aisee-app (StatsPanel /
// MetricPanel) rather than chosen here: 30 tracked keywords, 20 accounts per
// platform, a 24h scan frequency. That panel hardcodes its figures and never
// reads scanIntervals.scanIntervalHours back from this service, so a divergence
// is invisible in the product — which is how growth-loop came to run a 6h scan
// against a 24h promise, inherited from the 'pro' copy it was seeded from. Four
// times the fetches, the ingest volume and the intent-classification calls that
// were paid for.
//
// The org-wide caps stay 10x their per-project counterparts, the ratio
// keywordsMax already used — i.e. the account budget is sized for ~10 projects.
// ─── Cadence/window defaults ──────────────────────────────────────────────────
//
// Declared here, above DEFAULT_ENTITLEMENTS, because 'growth-loop' REFERENCES
// them rather than repeating the numbers. Each is the single place its value is
// written, so changing one moves the sold plan and the no-billing fallback
// together — which is the point: those two must agree, and a literal in each
// place is exactly how they drift apart.
//
// The legacy tiers keep their own literals on purpose. starter/developer are a
// deliberate ladder BELOW these values, not the same value spelled twice, so
// binding them here would collapse the ladder the next time a default moves.

/** Scan cadence for the sold plan, and when no entitlement applies (self-hosted / billing off). */
export const DEFAULT_SCAN_INTERVAL_HOURS = 24;

/**
 * How many days after publication a post stays eligible for metrics fetching —
 * for the sold plan, and when no plan cap applies (self-hosted / billing off).
 *
 * Not only a cost dial: the same window decides how far back
 * `backfillFromExisting` reaches when an org adds a keyword, so shrinking it
 * also thins the cold-start signal a new keyword arrives with.
 */
export const DEFAULT_METRICS_WINDOW_DAYS = 30;

/** Minimum spacing between two metrics fetches of one post, for the sold plan and the no-plan fallback. */
export const DEFAULT_METRICS_FETCH_INTERVAL_HOURS = 6;

const DEFAULT_ENTITLEMENTS: EngageEntitlementMap = {
  starter: {
    keywordsMax: 30,
    priorityAccountsMax: 10,
    keywordsPerProjectMax: 5,
    priorityAccountsPerProjectMax: 4,
    scanIntervalHours: 24,
    replyMonthlyCap: 10,
    metricsWindowDaysMax: 7,
    metricsFetchIntervalHours: 24,
  },
  developer: {
    keywordsMax: 100,
    priorityAccountsMax: 60,
    keywordsPerProjectMax: 15,
    priorityAccountsPerProjectMax: 18,
    scanIntervalHours: 24,
    replyMonthlyCap: null,
    metricsWindowDaysMax: 14,
    metricsFetchIntervalHours: 12,
  },
  pro: {
    keywordsMax: 300,
    priorityAccountsMax: null,
    keywordsPerProjectMax: 30,
    priorityAccountsPerProjectMax: 35,
    scanIntervalHours: 6,
    replyMonthlyCap: null,
    metricsWindowDaysMax: 30,
    metricsFetchIntervalHours: 6,
  },
  'growth-loop': {
    keywordsMax: 300,
    priorityAccountsMax: 200,
    keywordsPerProjectMax: 30,
    priorityAccountsPerProjectMax: 20,
    scanIntervalHours: DEFAULT_SCAN_INTERVAL_HOURS,
    replyMonthlyCap: null,
    metricsWindowDaysMax: DEFAULT_METRICS_WINDOW_DAYS,
    metricsFetchIntervalHours: DEFAULT_METRICS_FETCH_INTERVAL_HOURS,
  },
};

const DEFAULT_REPLY_CREDITS: EngageReplyCredits = {
  base: 2,
  multipliers: { short: 1.0, medium: 1.5, long: 2.5 },
};

// When billing is active but no plan can be resolved (no/expired package, or an
// unrecognised plan name), fall back to the most restrictive tier. Over-blocking
// an anomalous account is safer for revenue than silently granting Pro limits.
const FALLBACK_PLAN_CODE: EngagePlanCode = 'starter';

// Fully-unlimited entitlement used when billing is disabled (self-hosted). No
// hard caps; scan cadence falls back to the default.
const UNLIMITED_ENTITLEMENT: EngageEntitlement = {
  keywordsMax: null,
  priorityAccountsMax: null,
  keywordsPerProjectMax: null,
  priorityAccountsPerProjectMax: null,
  scanIntervalHours: DEFAULT_SCAN_INTERVAL_HOURS,
  replyMonthlyCap: null,
  metricsWindowDaysMax: DEFAULT_METRICS_WINDOW_DAYS,
  metricsFetchIntervalHours: DEFAULT_METRICS_FETCH_INTERVAL_HOURS,
};

interface ResolvedPlan {
  /** null when billing is disabled (self-hosted) — unlimited entitlement. */
  code: EngagePlanCode | null;
  /** Billing-period start; null when billing off or package missing. */
  periodStart: Date | null;
  /**
   * true when `code` is FALLBACK_PLAN_CODE applied because the real plan
   * couldn't be resolved (aisee API failure, no/expired package, or an
   * unrecognised plan name) — NOT because the org is actually on that plan.
   * Internal callers (getEntitlement, reply-cap checks) should keep using
   * `code` as-is for conservative limit enforcement; anything exposed to a
   * caller as a factual "your plan is X" label must check this first instead
   * of presenting the fallback code as a real plan.
   */
  degraded?: boolean;
}

/**
 * Owns the engage subscription entitlements and reply-credit pricing.
 *
 * Plans themselves live in aisee-core; this service maps a user's resolved plan
 * to engage-specific limits (stored in the Postiz Settings table so an admin can
 * tune them without a redeploy) and enforces them server-side. The only
 * credit-charging action in engage is generating a reply draft — priced by
 * length and deducted through the shared Aisee credit pipeline.
 */
@Injectable()
export class EngageEntitlementService implements OnModuleInit {
  private readonly logger = new Logger(EngageEntitlementService.name);

  // orgId → resolved plan, short-lived to avoid an Aisee round-trip per call
  // (e.g. once per scan tick across every enabled org).
  private readonly _planCache = new Map<
    string,
    { plan: ResolvedPlan; expiresAt: number }
  >();
  private static readonly PLAN_TTL_MS = 5 * 60 * 1000;

  constructor(
    private readonly _settings: SettingsService,
    private readonly _users: UsersService,
    private readonly _aiseeCredit: AiseeCreditService,
    private readonly _keyword: PrismaRepository<'engageKeyword'>,
    private readonly _trackedAccount: PrismaRepository<'engageTrackedAccount'>,
    private readonly _billingRecord: PrismaRepository<'billingRecord'>,
    private readonly _organization: PrismaRepository<'organization'>,
    private readonly _tx: PrismaTransaction
  ) {}

  async onModuleInit(): Promise<void> {
    await this._seedPlansIfMissing(
      ENGAGE_ENTITLEMENTS_KEY,
      DEFAULT_ENTITLEMENTS,
      'Per-plan engage limits: org-wide keywords + priority accounts (one shared pool covering tracked accounts AND monitored channels, all platforms), their per-project counterparts (*PerProjectMax), scan interval, reply cap, metrics window days, metrics fetch interval. null = unlimited; both caps apply.'
    );
    await this._warnOnUnreachableProjectCaps();
    await this._seedIfMissing(
      ENGAGE_REPLY_CREDITS_KEY,
      DEFAULT_REPLY_CREDITS,
      'Engage reply-draft pricing: cost = round(base × length multiplier).'
    );
  }

  /**
   * Warn when a plan's org-wide cap sits BELOW its per-project counterpart.
   *
   * Both caps are enforced on every activation and the effective head-room is
   * `min(org remaining, project remaining)`, so an org cap under the project one
   * makes the project cap unreachable — the plan then quietly grants less than
   * the number its own pricing page advertises, and nothing about the failure
   * says which of the two settings is at fault. This has already happened once:
   * a 'growth-loop' row filled in from starter's shape carried keywordsMax 10
   * against a keywordsPerProjectMax of 30.
   *
   * Warn rather than throw: a mistuned cap is over-restrictive, not dangerous,
   * and refusing to boot over a settings typo would turn a bad limit into an
   * outage. Runs against the MERGED map, so it catches a bad default as readily
   * as a bad stored override.
   */
  private async _warnOnUnreachableProjectCaps(): Promise<void> {
    let entitlements: EngageEntitlementMap;
    try {
      entitlements = await this._loadEntitlements();
    } catch (err) {
      this.logger.error(
        'Could not read engage entitlements to validate their caps',
        err as Error
      );
      return;
    }
    // null = unlimited, which is never below anything.
    const below = (org: number | null, project: number | null) =>
      org !== null && project !== null && org < project;

    for (const [code, limits] of Object.entries(entitlements)) {
      const offenders: string[] = [];
      if (below(limits.keywordsMax, limits.keywordsPerProjectMax)) {
        offenders.push(
          `keywordsMax=${limits.keywordsMax} < keywordsPerProjectMax=${limits.keywordsPerProjectMax}`
        );
      }
      if (
        below(limits.priorityAccountsMax, limits.priorityAccountsPerProjectMax)
      ) {
        offenders.push(
          `priorityAccountsMax=${limits.priorityAccountsMax} < priorityAccountsPerProjectMax=${limits.priorityAccountsPerProjectMax}`
        );
      }
      if (offenders.length) {
        this.logger.warn(
          `${ENGAGE_ENTITLEMENTS_KEY}.${code}: ${offenders.join('; ')} — the ` +
            'org-wide cap is the binding one, so the per-project cap can never ' +
            'be reached and this plan grants less than it advertises. Set the ' +
            'org cap to roughly (per-project cap x the plan\'s project limit).'
        );
      }
    }
  }

  /**
   * Seed a PER-PLAN settings map, backfilling plan codes the stored object does
   * not carry yet.
   *
   * `_seedIfMissing` tests only whether the KEY exists, which is right for a
   * flat value and wrong for a map keyed by plan: `engage_entitlements` was
   * written when starter/developer/pro were the only codes, so 'growth-loop' —
   * added to AISEE_PLAN_CODES afterwards — could never reach the table. Nothing
   * broke, because _loadEntitlements merges each plan over DEFAULT_ENTITLEMENTS,
   * but the admin settings UI renders the STORED object: it listed three tiers
   * nobody can buy any more and omitted the only one that is sold, so every
   * limit tuned there silently applied to no paying customer.
   *
   * Stored entries are never touched — an admin's tuning outranks a default, and
   * a plan absent from `defaults` (a code retired in code but still stored) is
   * left in place rather than pruned, so a downgrade cannot erase a tier some
   * org is still resolving to.
   */
  private async _seedPlansIfMissing<T>(
    key: string,
    defaults: Record<string, T>,
    description: string
  ): Promise<void> {
    const existing = await this._settings.get<Record<string, unknown>>(key);
    if (existing === null || existing === undefined) {
      await this._seedIfMissing(key, defaults, description);
      return;
    }
    if (typeof existing !== 'object' || Array.isArray(existing)) {
      this.logger.warn(
        `${key} is not an object; leaving it alone rather than overwriting an admin's value`
      );
      return;
    }
    // Backfill at FIELD level too, not just plan level: a field added to the
    // shape later can otherwise never reach the table, and the admin UI renders
    // the STORED object — so the knob exists in code, is enforced at runtime via
    // the per-field merge in _loadEntitlements, and is invisible on screen.
    // `null` is a real value (unlimited) and is never treated as missing.
    const added: string[] = [];
    const merged: Record<string, unknown> = { ...existing };
    for (const code of Object.keys(defaults)) {
      const stored = existing[code];
      if (stored === undefined) {
        merged[code] = defaults[code];
        added.push(code);
        continue;
      }
      if (typeof stored !== 'object' || stored === null || Array.isArray(stored)) {
        continue;
      }
      const entry = stored as Record<string, unknown>;
      const fields = Object.keys(defaults[code] as Record<string, unknown>).filter(
        (f) => entry[f] === undefined
      );
      if (!fields.length) continue;
      merged[code] = {
        ...entry,
        ...Object.fromEntries(
          fields.map((f) => [f, (defaults[code] as Record<string, unknown>)[f]])
        ),
      };
      added.push(...fields.map((f) => `${code}.${f}`));
    }
    if (!added.length) return;

    await this._settings.set(key, merged, {
      type: 'object',
      description,
      defaultValue: defaults,
    });
    this.logger.log(`Backfilled ${key}: ${added.join(', ')}`);
  }

  private async _seedIfMissing(
    key: string,
    value: unknown,
    description: string
  ): Promise<void> {
    const existing = await this._settings.get(key);
    if (existing === null || existing === undefined) {
      await this._settings.set(key, value, {
        type: 'object',
        description,
        defaultValue: value,
      });
      this.logger.log(`Seeded default ${key}`);
    }
  }

  // ─── Entitlement resolution ────────────────────────────────────────────────

  private async _loadEntitlements(): Promise<EngageEntitlementMap> {
    const stored = await this._settings.get<
      Partial<Record<EngagePlanCode, Partial<EngageEntitlement>>>
    >(ENGAGE_ENTITLEMENTS_KEY);
    // Merge per-plan so a partial admin override never drops a tier.
    return ENGAGE_PLAN_CODES.reduce((acc, code) => {
      acc[code] = {
        ...DEFAULT_ENTITLEMENTS[code],
        ...this._foldLegacySubredditCaps(stored?.[code]),
      };
      return acc;
    }, {} as EngageEntitlementMap);
  }

  /**
   * Settings rows seeded before the caps merged still carry the removed
   * `subredditsMax`/`subredditsPerProjectMax` keys — and, worse, an old
   * `priorityAccountsMax` that excluded channels (e.g. starter's former 0).
   * Fold each legacy pair into the unified priority-accounts cap by summing
   * (null = unlimited wins), so a stored legacy row yields the same effective
   * capacity it granted before instead of silently blocking channels.
   */
  private _foldLegacySubredditCaps(
    entry:
      | (Partial<EngageEntitlement> & {
          subredditsMax?: number | null;
          subredditsPerProjectMax?: number | null;
        })
      | undefined
  ): Partial<EngageEntitlement> {
    if (!entry) return {};
    const { subredditsMax, subredditsPerProjectMax, ...rest } = entry;
    // `undefined` (key absent) counts as 0 so the surviving key carries the pair
    // on its own; `null` (explicitly unlimited) must reach the null branch, so it
    // is NOT coalesced away before the check — coalescing it would silently
    // demote a stored "unlimited" to a finite cap.
    const sum = (a: number | null | undefined, b: number | null) =>
      a === null || b === null ? null : (a ?? 0) + b;
    if (subredditsMax !== undefined) {
      rest.priorityAccountsMax = sum(rest.priorityAccountsMax, subredditsMax);
    }
    if (subredditsPerProjectMax !== undefined) {
      rest.priorityAccountsPerProjectMax = sum(
        rest.priorityAccountsPerProjectMax,
        subredditsPerProjectMax
      );
    }
    return rest;
  }

  private async _loadReplyCredits(): Promise<EngageReplyCredits> {
    const stored = await this._settings.get<Partial<EngageReplyCredits>>(
      ENGAGE_REPLY_CREDITS_KEY
    );
    return {
      base: stored?.base ?? DEFAULT_REPLY_CREDITS.base,
      multipliers: {
        ...DEFAULT_REPLY_CREDITS.multipliers,
        ...(stored?.multipliers ?? {}),
      },
    };
  }

  /**
   * Fuzzy fallback: normalise an aisee plan DISPLAY name to an engage plan
   * code. Kept as a static for existing callers/tests; the logic itself is the
   * shared aisee-client helper so every plan-mapping module agrees on it.
   */
  static normalizePlanName(name: string | undefined | null): EngagePlanCode | null {
    return normalizeAiseePlanName(name);
  }

  /** Resolve (and cache) the org's plan code + billing-period start. */
  private async _resolvePlan(orgId: string): Promise<ResolvedPlan> {
    const cached = this._planCache.get(orgId);
    if (cached && Date.now() < cached.expiresAt) {
      return cached.plan;
    }

    const plan = await this._resolvePlanUncached(orgId);
    this._planCache.set(orgId, {
      plan,
      expiresAt: Date.now() + EngageEntitlementService.PLAN_TTL_MS,
    });
    return plan;
  }

  private async _resolvePlanUncached(orgId: string): Promise<ResolvedPlan> {
    const userId = await this._aiseeCredit.resolveOwnerUserId(orgId);
    const limits = await this._users.getUserLimits(userId);

    // null => billing disabled (self-hosted): no entitlement enforcement.
    if (limits === null) {
      return { code: null, periodStart: null };
    }

    const name = 'name' in limits ? limits.name : undefined;
    const rawPlan = 'plan' in limits ? limits.plan : undefined;
    const periodStart =
      'periodStart' in limits && limits.periodStart
        ? new Date(limits.periodStart)
        : null;

    // Prefer the exact base-tier code aisee-core derives itself from
    // product_code (e.g. "developer-month" -> "developer") — only fall back
    // to fuzzy-matching the free-text display name for older records that
    // predate this field.
    const code = resolveAiseePlanCode({ plan: rawPlan, name });
    if (!code) {
      this.logger.warn(
        `Unrecognised plan name "${name}" for org=${orgId}; applying "${FALLBACK_PLAN_CODE}" limits`
      );
      return { code: FALLBACK_PLAN_CODE, periodStart, degraded: true };
    }
    return { code, periodStart };
  }

  /** Resolve the org's effective engage entitlement. */
  async getEntitlement(orgId: string): Promise<EngageEntitlement> {
    const plan = await this._resolvePlan(orgId);
    if (plan.code === null) {
      return UNLIMITED_ENTITLEMENT;
    }
    const entitlements = await this._loadEntitlements();
    return entitlements[plan.code];
  }

  /**
   * Resolved entitlement + current usage + reply pricing for one org — the
   * read model the frontend needs to disable entrypoints ("+ Add" once a cap is
   * hit), show "N/cap" reply usage, and label length costs. Server-side checks
   * (§15.3) remain the source of truth; this is only for UX.
   */
  async getEntitlementSummary(orgId: string): Promise<{
    /** Real resolved plan, or null when unknown (self-hosted, OR the plan
     *  couldn't be resolved — see `degraded`). Never the fallback code. */
    plan: EngagePlanCode | null;
    /** true when `plan` is null because resolution failed (aisee API error,
     *  no/expired package, unrecognised name) — NOT because billing is off.
     *  `limits` still enforces FALLBACK_PLAN_CODE regardless of this flag. */
    degraded: boolean;
    limits: EngageEntitlement;
    usage: {
      keywords: number;
      trackedAccounts: number;
      subreddits: number;
      repliesThisPeriod: number;
    };
    replyCredits: Record<ReplyLength, number>;
  }> {
    const [plan, limits] = await Promise.all([
      this._resolvePlan(orgId),
      this.getEntitlement(orgId),
    ]);
    const [keywords, trackedAccounts, subreddits, repliesThisPeriod, replyCredits] =
      await Promise.all([
        this._countEnabled(orgId, 'keyword'),
        this._countEnabled(orgId, 'tracked'),
        this._countEnabled(orgId, 'subreddit'),
        this.countRepliesThisPeriod(orgId),
        this.getAllReplyCosts(),
      ]);
    return {
      // Never surface FALLBACK_PLAN_CODE as if it were the org's real plan —
      // callers that need a "your plan is X" label must not be lied to.
      plan: plan.degraded ? null : plan.code,
      degraded: plan.degraded ?? false,
      limits,
      usage: { keywords, trackedAccounts, subreddits, repliesThisPeriod },
      replyCredits,
    };
  }

  /**
   * Public, org-independent plan catalog: every tier's limits (admin overrides
   * from Settings applied) plus reply-draft credit pricing — the data a pricing
   * page needs. Contains no org/usage/billing state, so it is safe to serve
   * unauthenticated. `null` anywhere means "unlimited".
   */
  async getPublicPlanCatalog(): Promise<{
    plans: Array<{ code: EngagePlanCode; limits: EngageEntitlement }>;
    replyCredits: Record<ReplyLength, number>;
  }> {
    const [entitlements, replyCredits] = await Promise.all([
      this._loadEntitlements(),
      this.getAllReplyCosts(),
    ]);
    return {
      plans: ENGAGE_PLAN_CODES.map((code) => ({
        code,
        limits: entitlements[code],
      })),
      replyCredits,
    };
  }

  /** Scan cadence (hours) for this org's units. Falls back to the default. */
  async getScanIntervalHours(orgId: string): Promise<number> {
    const entitlement = await this.getEntitlement(orgId);
    const hours = entitlement.scanIntervalHours;
    return Number.isFinite(hours) && hours > 0
      ? hours
      : DEFAULT_SCAN_INTERVAL_HOURS;
  }

  /**
   * Effective metrics-monitoring window (days) for this org: posts published
   * within this many days stay under monitoring; older ones fall out.
   *
   * `effective = min(userOverride ?? planMax, planMax)`. Clamping at READ time is
   * intentional — an over-set override or a later plan downgrade is bounded here,
   * so the stored override never has to be rewritten when the plan changes.
   */
  async getMetricsWindowDays(orgId: string): Promise<number> {
    const { effective } = await this.getMetricsWindowSetting(orgId);
    return effective;
  }

  /**
   * Full metrics-window read model for a settings UI: the plan ceiling (`max`),
   * the raw user override if any (`override`), and the resolved `effective`
   * window actually applied (`min(override ?? max, max)`).
   */
  async getMetricsWindowSetting(orgId: string): Promise<{
    effective: number;
    max: number;
    override: number | null;
  }> {
    const entitlement = await this.getEntitlement(orgId);
    const rawMax = entitlement.metricsWindowDaysMax;
    const max =
      Number.isFinite(rawMax) && rawMax > 0 ? rawMax : DEFAULT_METRICS_WINDOW_DAYS;
    const override = await this._readWindowOverride(orgId);
    const effective = override === null ? max : Math.min(override, max);
    return { effective, max, override };
  }

  /**
   * Persist the org's user-set monitoring window (days) into Organization.data.
   * The raw value is stored as-is (read-modify-write to preserve other keys);
   * the plan ceiling is applied at read time, not here. `days` must be a
   * positive integer. Returns the updated setting (effective/max/override).
   */
  async setMetricsWindowOverride(
    orgId: string,
    days: number
  ): Promise<{ effective: number; max: number; override: number | null }> {
    if (!Number.isInteger(days) || days <= 0) {
      throw new ForbiddenException({
        code: 'engage_invalid_metrics_window',
        message: 'Monitoring window must be a positive whole number of days.',
      });
    }
    const current = await this._readOrgData(orgId);
    await this._organization.model.organization.update({
      where: { id: orgId },
      data: { data: { ...current, [ORG_DATA_METRICS_WINDOW_KEY]: days } },
    });
    return this.getMetricsWindowSetting(orgId);
  }

  /**
   * Minimum spacing (hours) between two metrics fetches of the same post for
   * this org — the dedup gate for demand-driven fetching. Falls back to the
   * generous default when no plan applies.
   */
  async getMetricsFetchIntervalHours(orgId: string): Promise<number> {
    const entitlement = await this.getEntitlement(orgId);
    const hours = entitlement.metricsFetchIntervalHours;
    return Number.isFinite(hours) && hours > 0
      ? hours
      : DEFAULT_METRICS_FETCH_INTERVAL_HOURS;
  }

  /** Raw Organization.data object (empty when unset). */
  private async _readOrgData(orgId: string): Promise<Record<string, unknown>> {
    const row = await this._organization.model.organization.findUnique({
      where: { id: orgId },
      select: { data: true },
    });
    const data = row?.data;
    return data && typeof data === 'object' && !Array.isArray(data)
      ? (data as Record<string, unknown>)
      : {};
  }

  /** The stored window override (positive int) or null when unset/invalid. */
  private async _readWindowOverride(orgId: string): Promise<number | null> {
    const value = (await this._readOrgData(orgId))[ORG_DATA_METRICS_WINDOW_KEY];
    return typeof value === 'number' && Number.isInteger(value) && value > 0
      ? value
      : null;
  }

  // ─── Hard limit checks (server-side; the frontend can be bypassed) ─────────

  /**
   * Ensure activating `count` more units of `type` stays within BOTH plan caps:
   * the org-wide budget, and — when `configId` identifies the project config the
   * units land in — that project's own cap. Each check is a no-op when its cap
   * is null (unlimited). The org cap is evaluated first, so an account that is
   * globally out of budget reports that rather than a project-local shortfall.
   *
   * `configId` is optional only for callers with no project context; omitting it
   * silently skips the project check, so always pass the resolved config id.
   *
   * For 'tracked'/'subreddit', `platform` scopes the priority-accounts pool to
   * the platform the new units land on (the cap is per platform). Always pass
   * it; when omitted the count spans ALL platforms — a stricter, fail-closed
   * fallback, never a wider allowance.
   */
  async assertCanActivate(
    orgId: string,
    type: EngageLimitType,
    count = 1,
    configId?: string | null,
    platform?: string | null
  ): Promise<void> {
    const entitlement = await this.getEntitlement(orgId);

    const orgMax = this._orgMax(entitlement, type);
    if (orgMax !== null) {
      const current = await this._countEnabledForCap(orgId, type, platform);
      if (current + count > orgMax) {
        throw this._limitError(type, 'organization', orgMax, current, platform);
      }
    }

    if (!configId) return;
    const projectMax = this._projectMax(entitlement, type);
    if (projectMax === null) return; // unlimited per project
    const currentInProject = await this._countEnabledInConfig(
      configId,
      type,
      platform
    );
    if (currentInProject + count > projectMax) {
      throw this._limitError(
        type,
        'project',
        projectMax,
        currentInProject,
        platform
      );
    }
  }

  /**
   * Enforce the caps only when an existing unit transitions disabled → enabled.
   * Re-enabling an already-enabled row, or touching an unknown id, is a no-op so
   * the count is never double-charged. The row's own `configId` supplies the
   * project scope and its own `platform` supplies the per-platform pool, so the
   * caps are checked against the project and platform the unit belongs to.
   */
  async assertCanEnable(
    orgId: string,
    type: EngageLimitType,
    id: string
  ): Promise<void> {
    const row = await this._currentlyEnabled(orgId, type, id);
    if (!row || row.enabled) return; // already enabled / not found
    await this.assertCanActivate(orgId, type, 1, row.configId, row.platform);
  }

  // 'tracked' and 'subreddit' resolve to the SAME cap: a per-platform
  // priority-accounts pool shared by that platform's tracked accounts and
  // monitored channels.
  private _orgMax(
    entitlement: EngageEntitlement,
    type: EngageLimitType
  ): number | null {
    return type === 'keyword'
      ? entitlement.keywordsMax
      : entitlement.priorityAccountsMax;
  }

  private _projectMax(
    entitlement: EngageEntitlement,
    type: EngageLimitType
  ): number | null {
    return type === 'keyword'
      ? entitlement.keywordsPerProjectMax
      : entitlement.priorityAccountsPerProjectMax;
  }

  private _limitError(
    type: EngageLimitType,
    scope: EngageLimitScope,
    max: number,
    current: number,
    platform?: string | null
  ): ForbiddenException {
    // The priority-accounts pool is per platform, so the shortfall wording (and
    // the `platform` payload field) names the platform that is full.
    const perPlatform = type === 'keyword' ? '' : ' per platform';
    return new ForbiddenException({
      code: 'engage_limit_reached',
      limit: type,
      // Which of the two caps rejected this — the frontend needs it to word the
      // remedy ("upgrade your plan" vs "free a slot in this project").
      scope,
      max,
      current,
      ...(platform ? { platform } : {}),
      message:
        scope === 'project'
          ? `Your plan allows up to ${max} active ${this._label(
              type
            )}${perPlatform} per project.`
          : `Your plan allows up to ${max} active ${this._label(
              type
            )}${perPlatform}.`,
    });
  }

  private async _currentlyEnabled(
    orgId: string,
    type: EngageLimitType,
    id: string
  ): Promise<{
    enabled: boolean;
    configId: string;
    platform?: string | null;
  } | null> {
    if (type === 'keyword') {
      return this._keyword.model.engageKeyword.findFirst({
        where: { id, organizationId: orgId },
        select: { enabled: true, configId: true },
      });
    }
    // Scan-target rows carry the platform their per-platform pool keys on. Both
    // 'tracked' and 'subreddit' resolve here — one table, one lookup.
    return this._trackedAccount.model.engageTrackedAccount.findFirst({
      where: { id, organizationId: orgId },
      select: { enabled: true, configId: true, platform: true },
    });
  }

  private _label(type: EngageLimitType): string {
    // tracked + subreddit share one cap, so the shortfall message names the
    // shared pool rather than whichever label happened to trigger it.
    return type === 'keyword' ? 'keywords' : 'priority accounts';
  }

  /**
   * Org-wide enabled priority-accounts usage per platform — the numbers a UI
   * needs to gate "+ Add" against the per-platform cap without re-deriving the
   * pool rule. Tracked accounts and monitored channels are the same table, so
   * this is one groupBy; the pool rule ("both kinds share a platform's budget")
   * is now enforced by storage rather than by summing two queries.
   */
  async getPriorityAccountsUsageByPlatform(
    orgId: string
  ): Promise<Record<string, number>> {
    const args = {
      by: ['platform'],
      where: { organizationId: orgId, enabled: true },
      _count: { _all: true },
    };
    // The model is cast to `any` before calling groupBy: Prisma's groupBy
    // generics expand into a self-referencing mapped type that tsc rejects
    // with TS2615 (argument-level `as any` does not stop the inference).
    const rows = (await (
      this._trackedAccount.model.engageTrackedAccount as any
    ).groupBy(args)) as Array<{ platform: string; _count: { _all: number } }>;
    const usage: Record<string, number> = {};
    for (const row of rows) {
      usage[row.platform] = (usage[row.platform] ?? 0) + row._count._all;
    }
    return usage;
  }

  /**
   * Enabled rows of ONE kind, org-wide — the per-kind breakdown the read model
   * shows. Unlike the cap counts below, this DOES separate accounts from
   * channels (the settings UI lists them apart), so it filters on the platform
   * sets that define each scope.
   */
  private async _countEnabled(
    orgId: string,
    type: EngageLimitType
  ): Promise<number> {
    if (type === 'keyword') {
      return this._keyword.model.engageKeyword.count({
        where: { organizationId: orgId, enabled: true },
      });
    }
    return this._trackedAccount.model.engageTrackedAccount.count({
      where: {
        organizationId: orgId,
        enabled: true,
        platform:
          type === 'tracked'
            ? { notIn: [...CHANNEL_SCOPE_PLATFORMS] }
            : { in: [...CHANNEL_SCOPE_PLATFORMS] },
      },
    });
  }

  /**
   * Org-wide usage counted AGAINST the cap for `type`: keywords count alone,
   * while tracked accounts and monitored channels count TOGETHER — on ONE
   * platform they consume the same per-platform priority-accounts budget, which
   * is why this deliberately does NOT filter by scope the way _countEnabled
   * does. Omitting `platform` counts across all platforms (fail-closed fallback).
   */
  private async _countEnabledForCap(
    orgId: string,
    type: EngageLimitType,
    platform?: string | null
  ): Promise<number> {
    if (!isTargetLimit(type)) {
      return this._countEnabled(orgId, 'keyword');
    }
    return this._trackedAccount.model.engageTrackedAccount.count({
      where: {
        organizationId: orgId,
        enabled: true,
        ...(platform ? { platform } : {}),
      },
    });
  }

  /**
   * Enabled units inside ONE project config, counted against the cap (tracked
   * accounts + monitored channels summed for the per-platform pool; `platform`
   * scoping as in _countEnabledForCap). `configId` is unique per
   * (organizationId, projectId), so it already scopes the count to both the org
   * and the project — no extra orgId predicate needed.
   */
  private async _countEnabledInConfig(
    configId: string,
    type: EngageLimitType,
    platform?: string | null
  ): Promise<number> {
    if (!isTargetLimit(type)) {
      return this._keyword.model.engageKeyword.count({
        where: { configId, enabled: true },
      });
    }
    return this._trackedAccount.model.engageTrackedAccount.count({
      where: {
        configId,
        enabled: true,
        ...(platform ? { platform } : {}),
      },
    });
  }

  // ─── Reply generation: monthly cap + credit cost ───────────────────────────

  /** All three length costs from ONE settings load (avoids 3× reads on getConfig). */
  async getAllReplyCosts(): Promise<Record<ReplyLength, number>> {
    const credits = await this._loadReplyCredits();
    const cost = (length: ReplyLength) =>
      Math.max(0, Math.round(credits.base * (credits.multipliers[length] ?? 1)));
    return { short: cost('short'), medium: cost('medium'), long: cost('long') };
  }

  /** Credits charged for a reply draft of the given length. */
  async getReplyCost(length: ReplyLength): Promise<number> {
    return (await this.getAllReplyCosts())[length];
  }

  /**
   * Reply drafts counted against the cap in the current billing period: every
   * engage_reply BillingRecord whose status is NOT 'released' (i.e. an in-flight
   * reservation, a settled charge, or a delivered-but-unbilled draft). Window =
   * billing periodStart, or the start of the calendar month (UTC) when unknown.
   */
  async countRepliesThisPeriod(orgId: string): Promise<number> {
    const plan = await this._resolvePlan(orgId);
    const windowStart =
      plan.periodStart ?? dayjs.utc().startOf('month').toDate();
    return this._billingRecord.model.billingRecord.count({
      where: this._capWindowWhere(orgId, windowStart),
    });
  }

  private _capWindowWhere(orgId: string, windowStart: Date) {
    return {
      organizationId: orgId,
      businessType: AiseeBusinessType.ENGAGE_REPLY,
      createdAt: { gte: windowStart },
      status: { not: RELEASED_STATUS },
    };
  }

  /**
   * The flat-rate line a reply generation records — at reservation with no usage
   * yet, and again at settle/release carrying the tokens the generation burned.
   *
   * One line, not one per LLM call: the reply is PRICED by length, so this line's
   * `amount` is the charge and `model` stays the product label (`engage_reply`,
   * the same convention as `post_send` / `post_analytics`). The tokens ride on
   * that same line so the row reads "charged N credits, burned M tokens" — the
   * comparison that says whether a length tier's flat price covers its cost.
   * Splitting them onto separate zero-amount lines would leave this line as a
   * per_token item with no split, and deriveTokenColumns would then (correctly)
   * refuse to report the split for the row at all.
   *
   * AiUsageInfo always carries prompt/completion as numbers (the draft service
   * defaults a missing report to 0), so the split is present whenever usage is.
   */
  private static RESERVATION_ITEMS = (
    cost: number,
    usages: AiUsageInfo[] = []
  ): AiseeCostItem[] => {
    const line: AiseeCostItem = {
      type: 'text',
      amount: cost.toFixed(6),
      model: 'engage_reply',
      billing_mode: 'per_token',
      quantity: 0,
    };
    if (!usages.length) {
      return [line];
    }

    let cached = 0;
    for (const usage of usages) {
      line.quantity += usage.usage.total_tokens;
      line.prompt_tokens = (line.prompt_tokens ?? 0) + usage.usage.prompt_tokens;
      line.completion_tokens =
        (line.completion_tokens ?? 0) + usage.usage.completion_tokens;
      cached += usage.usage.cached_prompt_tokens ?? 0;
    }
    if (cached > 0) {
      line.cached_prompt_tokens = cached;
    }
    return [line];
  };

  /**
   * Write a generation's token usage onto its reservation row.
   *
   * Independent of how the charge ends — success, unbilled, internal or released
   * — because the LLM already ran and the tokens are already spent. Best-effort
   * like the rest of settle/release: a token-accounting failure must never block
   * the reply or the charge it belongs to. The four columns are derived from the
   * same items written to `costItems`, so the two can never disagree.
   */
  private async _stampReplyUsage(
    taskId: string,
    items: AiseeCostItem[],
    data?: Record<string, unknown>
  ): Promise<void> {
    await this._billingRecord.model.billingRecord
      .update({
        where: { taskId },
        data: {
          costItems: JSON.stringify(items),
          ...deriveTokenColumns(items),
          ...(data && { data: data as any }),
        },
      })
      .catch((error: unknown) => {
        this.logger.warn(
          `Could not record token usage on reply reservation ${taskId}: ${
            error instanceof Error ? error.message : error
          }`
        );
      });
  }

  /**
   * Reserve a reply generation (spec §3.3): balance check, then ATOMICALLY
   * re-count under the cap and write a 'reserved' BillingRecord. Writing the cap
   * ledger row up-front (instead of after generation) closes the TOCTOU race —
   * concurrent reservations serialize on the count+insert and a phantom over the
   * cap predicate aborts one (Postgres SSI), and it guarantees the cap counts the
   * draft even if the later charge fails. Returns the cost + the reservation
   * taskId; the caller MUST later settleReplyGeneration (success) or
   * releaseReplyGeneration (failure/abort). Throws ForbiddenException when blocked.
   */
  async reserveReplyGeneration(
    orgId: string,
    length: ReplyLength,
    opportunityId: string
  ): Promise<{ cost: number; taskId: string }> {
    const entitlement = await this.getEntitlement(orgId);
    const cost = await this.getReplyCost(length);

    // Balance check first — it's an Aisee HTTP call and must not run inside the
    // DB transaction below. null => billing disabled: allow without a check.
    const balance = await this._aiseeCredit.getBalance(orgId);
    if (balance !== null && balance.total < cost) {
      throw new ForbiddenException({
        code: 'engage_insufficient_credits',
        required: cost,
        balance: balance.total,
        message: `Not enough credits: this reply costs ${cost} but your balance is ${balance.total}. Top up to continue.`,
      });
    }

    const taskId = `postiz_engage_reply_${opportunityId}_${Date.now()}_${randomBytes(4).toString('hex')}`;
    const reservation = {
      organizationId: orgId,
      taskId,
      amount: cost.toFixed(6),
      businessType: AiseeBusinessType.ENGAGE_REPLY,
      description: `Engage reply draft (${length})`,
      costItems: JSON.stringify(EngageEntitlementService.RESERVATION_ITEMS(cost)),
      // 0 tokens, not null: a reply draft is priced by length, so the row
      // genuinely used no LLM tokens on the reservation itself.
      ...deriveTokenColumns(EngageEntitlementService.RESERVATION_ITEMS(cost)),
      relatedId: opportunityId,
      data: { length } as any,
      status: RESERVED_STATUS,
    };

    const cap = entitlement.replyMonthlyCap;
    const plan = cap === null ? null : await this._resolvePlan(orgId);
    const windowStart =
      plan?.periodStart ?? dayjs.utc().startOf('month').toDate();

    await this._runSerializable(async (tx) => {
      // Housekeeping may retire the target after the initial eligibility read.
      // Check existence in the same transaction as the generation reservation.
      const opportunity = await tx.engageOpportunity.findUnique({
        where: { id: opportunityId },
        select: { id: true },
      });
      if (!opportunity) throw new NotFoundException('Opportunity not found');
      if (cap !== null) {
        const used = await tx.billingRecord.count({
          where: this._capWindowWhere(orgId, windowStart),
        });
        if (used >= cap) {
          throw new ForbiddenException({
            code: 'engage_reply_cap_reached',
            cap,
            used,
            message: `You have reached your monthly limit of ${cap} reply drafts. Upgrade your plan to generate more.`,
          });
        }
      }
      await tx.billingRecord.create({ data: reservation });
    });

    return { cost, taskId };
  }

  /**
   * Settle a reserved reply after a successful generation (spec §3.3 step 4):
   * deduct the fixed cost through the shared Aisee pipeline, updating the
   * reservation row in place (no new ledger row). A zero-cost reply just marks
   * the reservation settled. If the Aisee deduction itself fails the row stays
   * counted (status 'unbilled') so the cap still holds during a billing outage.
   */
  async settleReplyGeneration(
    orgId: string,
    taskId: string,
    length: ReplyLength,
    cost: number,
    /** Every LLM call the generation made — see EngageDraftService.generateDraft. */
    usages: AiUsageInfo[] = []
  ): Promise<void> {
    const items = EngageEntitlementService.RESERVATION_ITEMS(cost, usages);
    const generationModels = [...new Set(usages.map((usage) => usage.model))];

    // Stamped BEFORE the charge: deductReserved updates only the charge's
    // status/transaction fields and never rewrites costItems, so this is the only
    // place the row learns what it burned. `data` is rebuilt rather than merged —
    // the reservation wrote exactly `{ length }`, and this adds which model(s)
    // actually served, which the product-label `model` on the line cannot say.
    // Only when there is usage to record: without it the row already holds
    // exactly these items (written at reservation), so a write would change
    // nothing.
    if (usages.length) {
      await this._stampReplyUsage(taskId, items, { length, generationModels });
    }

    if (cost <= 0) {
      await this._billingRecord.model.billingRecord
        .update({ where: { taskId }, data: { status: 'success' } })
        .catch(() => undefined);
      return;
    }
    await this._aiseeCredit.deductReserved({
      userId: orgId,
      taskId,
      description: `Engage reply draft (${length})`,
      // The same items the row now holds, so Aisee's ledger gets the tokens too.
      costItems: items,
    });
  }

  /**
   * Release a reservation when generation failed or was aborted — marks it
   * 'released' so it no longer counts toward the cap. Best-effort: the row may
   * not exist (reservation never written).
   */
  async releaseReplyGeneration(
    taskId: string,
    /**
     * Whatever the failed or aborted generation burned before it stopped. Usually
     * non-empty: a draft that exceeds its length after the retry, or loses a
     * required mention twice, has already made up to three paid calls. That is
     * spend with no revenue against it, which is exactly the figure a
     * per-length pricing review needs and would otherwise never see.
     */
    usages: AiUsageInfo[] = []
  ): Promise<void> {
    if (usages.length) {
      // The line keeps the RESERVED amount, read back from the row: "not charged"
      // is what `status: released` says, and zeroing the line would leave the
      // row's `amount` column and its costItems disagreeing about one number.
      const row = await this._billingRecord.model.billingRecord
        .findUnique({ where: { taskId }, select: { amount: true } })
        .catch(() => null);
      if (row) {
        await this._stampReplyUsage(
          taskId,
          EngageEntitlementService.RESERVATION_ITEMS(Number(row.amount) || 0, usages)
        );
      }
    }
    await this._billingRecord.model.billingRecord
      .update({ where: { taskId }, data: { status: RELEASED_STATUS } })
      .catch(() => undefined);
  }

  /**
   * Run a function inside a SERIALIZABLE transaction, retrying a bounded number
   * of times on a serialization conflict (the mechanism that makes the cap
   * count+insert atomic against concurrent reservations).
   */
  private async _runSerializable<T>(
    fn: (tx: Prisma.TransactionClient) => Promise<T>
  ): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await this._tx.model.$transaction(fn, {
          isolationLevel: 'Serializable',
        });
      } catch (err) {
        if (attempt < 3 && (err as { code?: string })?.code === SERIALIZATION_FAILURE_CODE) {
          continue;
        }
        throw err;
      }
    }
  }
}
