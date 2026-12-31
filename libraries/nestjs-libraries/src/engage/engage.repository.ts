import type { XhsTargetQueryDto, XhsTargetRepairDto } from '../dtos/engage/xiaohongshu-target.dto';
import { withPublishNowRequestedAt } from '../extension/send-dispatch';
import { isCurrentSessionHandover } from '../extension/send-mode-handover';
import { SendModeService } from '../extension/send-mode.service';
import { CONTROLLED_REPLY_PLATFORMS, xhsDetailId } from '../extension/controlled-platforms';
import { sendTransaction } from '../extension/send-coordination.utils';
import { latestDraft, savedDraftInput } from './engage-draft-working-copy';
import { isLegacyExecution, legacyBrowserDispatchWhere, legacyExecutionWhere } from '../extension/legacy-execution';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import {
  Prisma,
  EngageOpportunity,
  EngageOpportunityStatus,
  State,
} from '@prisma/client';
import { publicIntegration } from '../extension/public-integration';
import {
  PrismaRepository,
  PrismaTransaction,
  PrismaService,
} from '@gitroom/nestjs-libraries/database/prisma/prisma.service';
import {
  AddKeywordDto,
  AddKeywordsBulkDto,
  AddMonitoredChannelDto,
  AddTrackedAccountDto,
  ListOpportunitiesDto,
  ListSentDto,
  LocateOpportunityDto,
  LocateSentReplyDto,
  OpportunityCountsSummaryDto,
  SentCountsSummaryDto,
  SetupEngageDto,
  UpdateKeywordDto,
  UpdateMonitoredChannelDto,
  UpdateReplyAccountDto,
  UpdateTrackedAccountDto,
} from '@gitroom/nestjs-libraries/engage/dtos/engage.dto';
import { DEFAULT_SCAN_INTERVAL_HOURS } from '@gitroom/nestjs-libraries/engage/engage-entitlement.service';
import {
  normalizeKeyword,
  normalizeUsername,
  isValidUsername,
} from '@gitroom/nestjs-libraries/engage/engage-scan-lease.service';
import {
  buildScanTargetKey,
  CHANNEL_SCOPE_PLATFORMS,
  normalizePlatform,
  partitionScanTargets,
  scanKeyFor,
  ScanTargetScope,
  scanTypeFor,
  toChannelShape,
} from '@gitroom/nestjs-libraries/engage/engage-scan-target';
import {
  EngageScanConfigService,
  resolveEngageListDefaultMinScore,
  SCANNABLE_PLATFORMS,
} from '@gitroom/nestjs-libraries/engage/engage-scan-config.service';
import {
  pickXReplyIntegration,
  XReplyResolution,
} from '@gitroom/nestjs-libraries/engage/resolve-x-reply-integration';
import { markEngageScanWork } from '@gitroom/nestjs-libraries/engage/engage-scan-hint';
import {
  EngageConfigMetadataPatch,
  isRepliesActive,
  mergeEngageConfigMetadata,
  readEngageConfigMetadata,
  type PlanRenewalCheck,
} from '@gitroom/nestjs-libraries/engage/engage-config-metadata';
import {
  isEmptyRedditCapability,
  mergeRedditCapability,
  readRedditCapability,
  redditFlairOptionsRevision,
  RedditChannelCapability,
} from '@gitroom/nestjs-libraries/engage/reddit-channel-capability';
import {
  restageRedditFlairAfterCatalogChange,
  unresolvedRedditPostWhere,
} from '@gitroom/nestjs-libraries/engage/reddit-plan-readiness';
import {
  classifyReplyMetric,
  normalizeReplyMetrics,
} from '@gitroom/nestjs-libraries/engage/engage-metrics-stats';
import { parseXTweetId } from '@gitroom/nestjs-libraries/engage/x-tweet';
import { normalizeExternalPostUrl } from '@gitroom/nestjs-libraries/engage/engage-scan-ingest.service';
import { EngageAuthorProfile } from '@gitroom/nestjs-libraries/engage/engage-author';
// Shared with the Post-side extension attribution (PostsService): one rule for
// "which account did the browser publish this as?", so a reply and a post can
// never disagree about it.
import { resolveExtensionPublisher } from '@gitroom/nestjs-libraries/database/prisma/integrations/extension-session.utils';
import { engageDateWindow } from '@gitroom/nestjs-libraries/engage/engage-date-window';
import dayjs from 'dayjs';
import isoWeek from 'dayjs/plugin/isoWeek';
import utc from 'dayjs/plugin/utc';

dayjs.extend(isoWeek);
dayjs.extend(utc);

/**
 * The later of two optional timestamps, or null when neither exists.
 *
 * Small on purpose: it keeps the reply-pacing clock defined in ONE place, read
 * identically by the gate that hands replies out and by the countdown the user
 * sees. Those two disagreeing is precisely the bug it was introduced for — the
 * UI reporting hours remaining while a reply went out every five minutes.
 */
function laterOf(
  a?: Date | null,
  b?: Date | null
): Date | null {
  if (!a) return b ?? null;
  if (!b) return a;
  return a > b ? a : b;
}

// getOrgScanStatus derives "next scan" = lastScanStartedAt + cadence (or
// cooldownUntil, whichever is later). The activity/workflows own the actual
// scheduling; this only reports the derived timing to the UI. Cadence is the
// org's plan scan_interval_hours, passed in by the caller (single interval for
// keyword/channel/tracked alike); falls back to DEFAULT_SCAN_INTERVAL_HOURS.
const INITIAL_SCAN_PLATFORMS = ['reddit', 'x'] as const;

// Only NEW/AUTO_QUEUED opportunities can be replied to. Every other status is a
// terminal/non-actionable state — map each to a precise, human-readable reason
// (code + message) so the reply gate can tell the user *why* generation is
// blocked instead of a generic 404. The gate trusts this persisted status; it
// never recomputes expiry from the post's age.
const NON_ACTIONABLE_REPLY_REASONS: Record<
  EngageOpportunityStatus,
  { code: string; message: string } | null
> = {
  NEW: null,
  AUTO_QUEUED: null,
  EXPIRED: {
    code: 'engage_opportunity_expired',
    message:
      'This opportunity has expired and can no longer be replied to. It dropped out of the actionable feed because it is no longer fresh.',
  },
  REPLIED: {
    code: 'engage_opportunity_replied',
    message: 'You have already replied to this opportunity.',
  },
  SCHEDULED: {
    code: 'engage_opportunity_scheduled',
    message:
      'A reply to this opportunity is already scheduled. Cancel the scheduled reply before generating a new draft.',
  },
  DISMISSED: {
    code: 'engage_opportunity_dismissed',
    message:
      'This opportunity was dismissed. Restore it from the feed before replying.',
  },
};

/**
 * Prefix of the error stamped on a reply closed by a "replies disabled" report.
 *
 * Shared by the write (markOpportunityRepliesDisabled) and its undo
 * (restoreOpportunityRepliesForAdmin) on purpose: the error string is the ONLY
 * marker distinguishing a reply that this verdict closed from one that failed
 * for any other reason, so the two must not be able to drift apart.
 */
export const REPLIES_DISABLED_ERROR_PREFIX =
  'Replies are disabled on this post: ';

export interface ScanTiming {
  lastScanAt: Date | null; // most recent successful completion
  nextScanAt: Date | null; // earliest upcoming scan (derived, not stored)
}

// One entry in EngageOpportunityState.generationHistory — a single AI reply draft
// the org generated for the opportunity. Appended on every successful generation
// (the user may regenerate many times), so the whole array is the version history.
// `billingTaskId` links to the BillingRecord (taskId) charged for THIS generation,
// closing the audit loop between "what was generated" and "what was billed".
export interface GenerationHistoryEntry {
  // Provenance of this entry's content: 'ai' = produced by a charged generateDraft
  // call (the live path always writes 'ai'); 'manual' = hand-typed / hand-saved with
  // no AI charge (only ever produced by the historical backfill, which infers it from
  // the absence of an engage_reply BillingRecord). Lets the UI label each version.
  source: 'ai' | 'manual';
  content: string;
  strategy: string;
  brandStrength: number;
  mentions?: string[];
  createdAt: string; // ISO timestamp
  // AI-only fields — absent on 'manual' entries (hand-typed work has no length
  // tier and is NEVER charged, so it has no BillingRecord). `billingTaskId` present
  // ⟺ a real engage_reply charge exists (the audit link to BillingRecord.taskId).
  length?: 'short' | 'medium' | 'long';
  cost?: number; // credits charged for this generation
  billingTaskId?: string; // → BillingRecord.taskId
  // Set ONLY by the historical backfill script; absent on live entries. Lets a
  // re-run tell its own reconstructed rows apart from live-generated ones (a live
  // 'ai' draft lives only here, so it must not be clobbered by a re-backfill).
  backfilled?: boolean;
}

// Coerce the stored generationHistory Json (null | unknown[]) into a clean,
// newest-first GenerationHistoryEntry[]. Tolerant of legacy/malformed rows: a
// non-array stored value yields [] rather than throwing in a list response.
function normalizeGenerationHistory(value: unknown): GenerationHistoryEntry[] {
  if (!Array.isArray(value)) return [];
  return (value as GenerationHistoryEntry[]).slice().reverse();
}

export interface OrgScanStatus {
  lastScanAt: Date | null;
  nextScanAt: Date | null;
  keyword: ScanTiming; // org-independent global firehose (X + Reddit)
  channel: ScanTiming; // this org's monitored subreddits
  tracked: ScanTiming; // this org's tracked accounts
}

type ScanCursorTiming = {
  lastScanStartedAt: Date | null;
  lastScannedAt: Date | null;
  cooldownUntil: Date | null;
};

// next = max(lastScanStartedAt + cadence, cooldownUntil). Anchored to scan
// START (not duration) so scan length never affects the next-due time; a unit
// never scanned is due now. cooldownUntil pushes it out under rate-limit.
function deriveNext(
  row: ScanCursorTiming,
  cadenceMs: number,
  now: number
): number {
  const base = row.lastScanStartedAt
    ? row.lastScanStartedAt.getTime() + cadenceMs
    : now;
  const cd = row.cooldownUntil ? row.cooldownUntil.getTime() : 0;
  return Math.max(base, cd);
}

function aggregateScan(
  rows: ScanCursorTiming[],
  cadenceMs: number,
  now: number
): ScanTiming {
  if (!rows.length) return { lastScanAt: null, nextScanAt: null };
  const lasts = rows
    .map((r) => r.lastScannedAt?.getTime())
    .filter((n): n is number => n != null);
  const nexts = rows.map((r) => deriveNext(r, cadenceMs, now));
  return {
    lastScanAt: lasts.length ? new Date(Math.max(...lasts)) : null,
    nextScanAt: nexts.length ? new Date(Math.min(...nexts)) : null,
  };
}

function maxDate(ds: (Date | null)[]): Date | null {
  const ts = ds.filter((d): d is Date => d != null).map((d) => d.getTime());
  return ts.length ? new Date(Math.max(...ts)) : null;
}

function minDate(ds: (Date | null)[]): Date | null {
  const ts = ds.filter((d): d is Date => d != null).map((d) => d.getTime());
  return ts.length ? new Date(Math.min(...ts)) : null;
}

/**
 * A one-line label for an opportunity in the dashboard highlights: its own
 * title where the platform has one, else the opening of the body. Rows stored
 * before the title column existed have a null title and a postContent that
 * still begins with the title, so the fallback stays right for them too.
 */
function highlightTitle(o: {
  title?: string | null;
  postContent: string;
}): string {
  const title = (o.title ?? '').trim();
  return (title || o.postContent).slice(0, 80);
}

/**
 * The direct media URLs (photos / videos) archived on an opportunity's rawData.
 *
 * A post's body never contains them: X substitutes a t.co placeholder for an
 * attachment, which the scanner strips from postContent because x.com renders
 * it as an image rather than as text. The real URLs are archived on rawData at
 * ingest, and this is the ONLY part of rawData a client ever receives — the
 * blob itself stays unexposed (the server-side X adapter stores a whole tweet
 * payload in there, which would bloat every list response).
 *
 * Always an array: a row with no attachment, a row ingested before this field
 * existed, and a row whose rawData holds an unrelated payload all yield [].
 */
export function opportunityMediaUrls(rawData: unknown): string[] {
  const urls = (rawData as { mediaUrls?: unknown } | null)?.mediaUrls;
  if (!Array.isArray(urls)) return [];
  return urls.filter((u): u is string => typeof u === 'string' && !!u.trim());
}

/**
 * Whether an opportunity's postContent is something other than a plain post
 * body — currently only X's long-form Article. X's SearchTimeline mixes an
 * Article into ordinary tweet results with no separate entry shape (a tweet
 * node with an extra `article` field), so the extension marks it on rawData
 * at ingest instead; without this a client would treat the article's preview
 * text as if it were the whole tweet.
 *
 * null for every other row, including a plain tweet and one ingested before
 * this field existed — same "absent means normal" contract as
 * opportunityMediaUrls' [].
 */
export function opportunityContentType(rawData: unknown): 'article' | null {
  const type = (rawData as { postContentType?: unknown } | null)
    ?.postContentType;
  return type === 'article' ? 'article' : null;
}

/**
 * Rewrite ONLY `__type` in a Post.settings JSON blob, preserving every other key
 * it carries — `engageAuthor` above all, which the publish paths merge in after
 * the fact and which a blind overwrite would silently drop.
 *
 * Null/unparseable/non-object input yields a fresh `{__type}`: there was nothing
 * readable to keep, and the discriminator has to be there.
 */
function mergeSettingsType(
  settings: string | null | undefined,
  type: string
): string {
  let parsed: Record<string, unknown> = {};
  try {
    const raw = JSON.parse(settings ?? '{}');
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      parsed = raw as Record<string, unknown>;
    }
  } catch {
    /* unparseable settings: fall through to a fresh object */
  }
  return JSON.stringify({ ...parsed, __type: type });
}

/**
 * Pull the reply author (engageAuthor) out of a Post.settings JSON blob. Returns
 * null when settings is absent/unparseable or carries no engageAuthor.
 */
function parseEngageAuthor(
  settings: string | null
): EngageAuthorProfile | null {
  if (!settings) return null;
  try {
    const parsed = JSON.parse(settings) as {
      engageAuthor?: EngageAuthorProfile;
    };
    return parsed?.engageAuthor ?? null;
  } catch {
    return null;
  }
}

/**
 * Resolve a single, unified `replyAuthor` (who posted the reply) so the frontend
 * reads one field regardless of source. settings.engageAuthor is the source of
 * truth — it records who ACTUALLY posted (e.g. the browser extension's in-browser
 * X session under Option A, which can differ from the selected integration). Only
 * when no engageAuthor is recorded do we fall back to the connected integration.
 */
function resolveReplyAuthor(
  integration:
    | {
        profile: string | null;
        internalId: string | null;
        name: string | null;
        picture: string | null;
      }
    | null
    | undefined,
  settings: string | null
): EngageAuthorProfile | null {
  const fromSettings = parseEngageAuthor(settings);
  if (fromSettings) return fromSettings;

  if (integration) {
    return {
      handle: (integration.profile ?? '').replace(/^@/, ''),
      ...(integration.internalId ? { id: integration.internalId } : {}),
      ...(integration.name ? { name: integration.name } : {}),
      ...(integration.picture ? { avatarUrl: integration.picture } : {}),
    };
  }
  return null;
}

/**
 * Lease window used when a caller has no pacing config to hand — currently only
 * `_deleteDraftsForOpportunity`, deciding whether a queued reply is still held
 * by a browser. Mirrors `DEFAULT_REPLY_PACING.claimLeaseMinutes`; duplicated
 * rather than imported because the repository must not depend on the driver.
 */
const DEFAULT_CLAIM_LEASE_MINUTES = 30;

/**
 * Whether a scan cursor still corresponds to a unit the enumerator produces.
 *
 * Shared by the stuck-cursor diagnostic and the orphan sweep so the two can
 * never disagree about what "live" means: one of them REPORTS a row as
 * cleanable and the other DELETES it, and a split definition would have them
 * acting on different sets.
 *
 * Keys are compared through the same helper the enumerator writes them with
 * (`normalizePlatform`). Hand-rolling `.toLowerCase()` here instead would be a
 * second spelling of the rule, and the failure that produces is not a missed
 * row — it is a LIVE unit judged orphaned and deleted.
 */
export function isLiveScanUnit(
  cursor: { platform: string | null; scanType: string; scanKey: string },
  live: { keywords: Set<string>; targets: Set<string> }
): boolean {
  return (cursor.scanType || '').toLowerCase() === 'keyword'
    ? live.keywords.has(cursor.scanKey)
    : live.targets.has(`${normalizePlatform(cursor.platform)}:${cursor.scanKey}`);
}

const MANUAL_FAILURE_PREFIX = 'Manually marked failed: ';

function diagnosticReplyErrorsWhere(since: Date | null): Prisma.EngageSentReplyWhereInput {
  return {
    post: {
      state: 'ERROR',
      deletedAt: null,
      ...(since ? { updatedAt: { gte: since } } : {}),
    },
  };
}

// Preserve the existing reporting order for platforms that can send replies.
const REPLY_REPORTING_PLATFORMS = SCANNABLE_PLATFORMS.filter(platform =>
  (CONTROLLED_REPLY_PLATFORMS as readonly string[]).includes(platform)
);

@Injectable()
export class EngageRepository {
  private readonly _logger = new Logger(EngageRepository.name);

  constructor(
    private _config: PrismaRepository<'engageConfig'>,
    private _keyword: PrismaRepository<'engageKeyword'>,
    private _trackedAccount: PrismaRepository<'engageTrackedAccount'>,
    private _opportunity: PrismaRepository<'engageOpportunity'>,
    private _oppState: PrismaRepository<'engageOpportunityState'>,
    private _sentReply: PrismaRepository<'engageSentReply'>,
    private _integration: PrismaRepository<'integration'>,
    private _integrationProject: PrismaRepository<'integrationProject'>,
    private _post: PrismaRepository<'post'>,
    private _tx: PrismaTransaction,
    private _scanCursor: PrismaRepository<'engageScanCursor'>,
    private _keywordInitialScan: PrismaRepository<'engageKeywordInitialScan'>,
    // The engage_reply ledger. Needed by the broken-address triage below: it is
    // the only signal that survives for legacy paid generations, whose
    // EngageOpportunityState.generationHistory is SQL NULL.
    private _billingRecord: PrismaRepository<'billingRecord'>,
    private _sendModes?: SendModeService,
    private _scanConfig?: EngageScanConfigService
  ) {}

  // Runs a create that may hit a unique constraint and converts the resulting
  // Prisma P2002 into a readable 409 ConflictException instead of letting it
  // bubble up as a generic 500. `label` describes the duplicated entity, e.g.
  // `Keyword "nestjs"`.
  private async _createOrConflict<T>(
    label: string,
    op: () => Promise<T>
  ): Promise<T> {
    try {
      return await op();
    } catch (err) {
      if (
        err instanceof Prisma.PrismaClientKnownRequestError &&
        err.code === 'P2002'
      ) {
        throw new ConflictException(`${label} already exists`);
      }
      throw err;
    }
  }

  // ─── Config ────────────────────────────────────────────────────────────────

  /**
   * Render a config's single `trackedAccounts` relation as the two lists every
   * caller still consumes. The scan-target tables were merged, but the config
   * contract (and the frontend/extension reading it) keeps both keys — see
   * engage-scan-target.ts.
   */
  private _withScanTargetShape<
    T extends { trackedAccounts: Parameters<typeof partitionScanTargets>[0] }
  >(config: T) {
    return { ...config, ...partitionScanTargets(config.trackedAccounts) };
  }

  async getOrCreateConfig(
    organizationId: string,
    projectId: string | null = null
  ) {
    const include = {
      keywords: {
        orderBy: { createdAt: 'asc' as const },
        include: { initialScans: { orderBy: { platform: 'asc' as const } } },
      },
      // ONE relation now holds both scopes; _withScanTargetShape splits it back
      // into monitoredChannels/trackedAccounts for every consumer of this method.
      trackedAccounts: { orderBy: { createdAt: 'asc' as const } },
    };

    if (projectId != null) {
      // Atomic upsert: two concurrent first-call requests would otherwise both
      // miss findFirst and race on create → Prisma P2002 unique violation.
      return this._withScanTargetShape(
        await this._config.model.engageConfig.upsert({
          where: { organizationId_projectId: { organizationId, projectId } },
          create: { organizationId, projectId, enabled: false },
          update: {},
          include,
        })
      );
    }

    // Legacy null-project row: a nullable column can never satisfy a
    // compound-unique upsert (Postgres NULL != NULL) — same accepted
    // transient-migration race as EngageScanIngestService's
    // _upsertOpportunityState (collapses away once projectId is required,
    // §11 step 8). Not a behavior change today: this is the only path any
    // current caller exercises (none pass a real projectId yet).
    const existing = await this._config.model.engageConfig.findFirst({
      where: { organizationId, projectId: null },
      include,
    });
    if (existing) return this._withScanTargetShape(existing);
    return this._withScanTargetShape(
      await this._config.model.engageConfig.create({
        data: { organizationId, projectId: null, enabled: false },
        include,
      })
    );
  }

  /**
   * Keep only the rows whose project is still active in aisee-core.
   *
   * A no-op without a validator, so every existing caller keeps its behaviour.
   * Fails OPEN on a validator that throws: this backs a read-only panel, where
   * wrongly SHOWING a keyword costs an empty claim, while wrongly HIDING the
   * org's whole configuration during a brief aisee-core blip reads as data loss
   * and invites the user to rebuild what is still there.
   */
  private async _filterActiveProjectRows<T extends { projectId: string | null }>(
    rows: T[],
    isProjectActive?: (projectId: string) => Promise<boolean>
  ): Promise<T[]> {
    if (!isProjectActive || !rows.length) return rows;
    const verdicts = await Promise.all(
      rows.map(async (row) => {
        if (!row.projectId) return true;
        try {
          return await isProjectActive(row.projectId);
        } catch {
          return true;
        }
      })
    );
    return rows.filter((_, index) => verdicts[index]);
  }

  /**
   * Org-level aggregate config for clients that have no project context — the
   * browser extension's scan panel, which enumerates keywords/channels/tracked
   * accounts client-side to render the selectable scan units. It must see the
   * SAME org-wide set the server-side scan loop (claimNext) enumerates, or the
   * extension's units diverge from what actually gets scanned.
   *
   * The null-project row supplies the scalar/entitlement/replyAccounts shape
   * (so the response is shape-identical to getConfig(projectId)); the three
   * relation lists are then REPLACED with the union across every ENABLED
   * project-scoped config, deduped by the same global unit identity the scan
   * loop keys on (normalized keyword / platform+normalized target key). The
   * dedup runs over the MERGED scan-target rows and is split into the
   * channel/tracked response lists afterwards, so a subreddit and an account can
   * never collide in one map. The legacy null-project row is EXCLUDED — its
   * keywords/channels/tracked accounts are pre-project data that must no longer
   * be scanned; only its scalar shape is reused as the base. Disabled configs
   * are excluded — consistent with claimNext, which only scans enabled configs.
   * Duplicates prefer an enabled row so a keyword enabled under any project
   * surfaces as enabled.
   *
   * `isProjectActive` extends that same "match claimNext" contract to aisee-core's
   * `Product.is_active` switch, which lives outside this database and so cannot be
   * expressed as a Prisma predicate. Passing it drops deactivated projects from
   * the union — without it the panel would keep listing keywords the scan loop
   * refuses to claim, and selecting one would return an empty batch with nothing
   * saying why. Omitted (unit tests, any caller with no validator) = no gate,
   * exactly as before.
   */
  async getOrgAggregateConfig(
    organizationId: string,
    isProjectActive?: (projectId: string) => Promise<boolean>
  ) {
    const include = {
      keywords: {
        orderBy: { createdAt: 'asc' as const },
        include: { initialScans: { orderBy: { platform: 'asc' as const } } },
      },
      trackedAccounts: { orderBy: { createdAt: 'asc' as const } },
    };
    const [base, configs, automationRows] = await Promise.all([
      this.getOrCreateConfig(organizationId, null),
      this._config.model.engageConfig.findMany({
        where: { organizationId, enabled: true, projectId: { not: null } },
        include,
      }),
      // Unfiltered by `enabled` (the Engage scan switch), unlike `configs`
      // above: a project whose Automation master switch is on for scheduled
      // publishing alone never flips scanning on (saveReplies is the only
      // writer that does, per docs/automation-api.md's switch chain), so it
      // would be invisible to the query above despite genuinely having
      // automation running. This is the only field read off these rows.
      this._config.model.engageConfig.findMany({
        where: { organizationId, projectId: { not: null } },
        select: { projectId: true, metadata: true },
      }),
    ]);

    // Deactivated projects drop out of BOTH lists. `configs` feeds the scan-unit
    // union (the claimNext parity above); `automationRows` feeds the org-wide
    // "is anything automated" flag, which must not stay true on the strength of
    // a project that can no longer publish or reply.
    const [activeConfigs, activeAutomationRows] = await Promise.all([
      this._filterActiveProjectRows(configs, isProjectActive),
      this._filterActiveProjectRows(automationRows, isProjectActive),
    ]);

    const pickEnabled = <T extends { enabled: boolean }>(
      map: Map<string, T>,
      key: string,
      row: T
    ) => {
      const prev = map.get(key);
      if (!prev || (!prev.enabled && row.enabled)) map.set(key, row);
    };

    const kwByKey = new Map<string, (typeof base.keywords)[number]>();
    const targetByKey = new Map<
      string,
      (typeof configs)[number]['trackedAccounts'][number]
    >();
    for (const c of activeConfigs) {
      for (const kw of c.keywords) {
        const key = normalizeKeyword(kw.keyword);
        if (key) pickEnabled(kwByKey, key, kw);
      }
      for (const t of c.trackedAccounts) {
        pickEnabled(
          targetByKey,
          `${t.platform}:${normalizeUsername(t.platform ?? 'x', t.username)}`,
          t
        );
      }
    }
    const targets = partitionScanTargets([...targetByKey.values()]);

    return {
      ...base,
      keywords: [...kwByKey.values()],
      monitoredChannels: targets.monitoredChannels,
      trackedAccounts: targets.trackedAccounts,
      // OR across every real project: this org-wide view has no single
      // project to report a scoped switch for, so "is anything automated"
      // is the only question it can answer. Read by getConfig() in place of
      // the null-project base row's own (always-off) metadata.
      automationEnabled: activeAutomationRows.some(
        (row) => readEngageConfigMetadata(row as any).automationEnabled
      ),
    };
  }

  async getAllEnabledOrgContexts() {
    const configs = await this._config.model.engageConfig.findMany({
      where: { enabled: true, projectId: { not: null } },
      include: {
        keywords: {
          where: { enabled: true },
          orderBy: { createdAt: 'asc' },
        },
        trackedAccounts: {
          where: { enabled: true },
          orderBy: { createdAt: 'asc' },
        },
      },
    });
    return configs.map((c) => this._withScanTargetShape(c));
  }

  /**
   * One project's enabled engage context (keywords/channels/tracked) for unit
   * enumeration. Null when that project has no enabled engage config.
   *
   * projectId defaults to null (the legacy, pre-project config row) because
   * every current caller — the browser-extension scan-ingest endpoints — is
   * still org-scoped end to end, not yet project-scoped (§14 step 6). An org
   * with more than one project's config enabled would only ever surface the
   * null-project one here; that is unchanged behavior, not a regression this
   * step introduces.
   */
  async getEnabledOrgContext(
    organizationId: string,
    projectId: string | null = null
  ) {
    const config = await this._config.model.engageConfig.findFirst({
      where: { organizationId, projectId, enabled: true },
      include: {
        keywords: { where: { enabled: true }, orderBy: { createdAt: 'asc' } },
        trackedAccounts: {
          where: { enabled: true },
          orderBy: { createdAt: 'asc' },
        },
      },
    });
    return config && this._withScanTargetShape(config);
  }

  /**
   * Every enabled PROJECT-SCOPED engage config for an org. The browser-extension
   * scan loop enumerates units from all of them so that keywords/channels/tracked
   * accounts activated on a project's config (e.g. when an operation plan is
   * committed) are actually scanned. The legacy null-project row is EXCLUDED — it
   * holds pre-project data that must no longer be scanned; new configs always
   * carry a projectId.
   *
   * Scan units are GLOBAL (identified by platform/scanType/scanKey), so the
   * caller dedups units that repeat across projects; fan-out at ingest time is
   * unaffected because getOrgContextsForUnit resolves subscribers per unit.
   */
  async getEnabledConfigsForOrg(organizationId: string) {
    const configs = await this._config.model.engageConfig.findMany({
      where: { organizationId, enabled: true, projectId: { not: null } },
      include: {
        keywords: { where: { enabled: true }, orderBy: { createdAt: 'asc' } },
        trackedAccounts: {
          where: { enabled: true },
          orderBy: { createdAt: 'asc' },
        },
      },
    });
    return configs.map((c) => this._withScanTargetShape(c));
  }

  /**
   * Recent non-deleted global opportunities on the given platforms, newest
   * first, capped. Source for back-attributing existing opportunities to a newly
   * subscribed org (no platform fetch). `since` bounds it to the monitoring
   * window; `limit` bounds the re-score cost.
   */
  async getRecentGlobalOpportunities(
    platforms: string[],
    since: Date,
    limit: number
  ) {
    return this._opportunity.model.engageOpportunity.findMany({
      where: {
        platform: { in: platforms },
        deletedAt: null,
        postPublishedAt: { gte: since },
      },
      orderBy: { postPublishedAt: 'desc' },
      take: limit,
      select: {
        id: true,
        platform: true,
        externalPostId: true,
        externalPostUrl: true,
        channelId: true,
        channelName: true,
        channelFollowers: true,
        authorUsername: true,
        authorDisplayName: true,
        authorFollowers: true,
        authorAvatarUrl: true,
        title: true,
        postContent: true,
        postPublishedAt: true,
        metricLikes: true,
        metricReplies: true,
        metricRetweets: true,
        metricQuotes: true,
        metricBookmarks: true,
        metricViews: true,
        metricShares: true,
        metricSaves: true,
        metricScore: true,
        metricUpvoteRatio: true,
        metricComments: true,
      },
    });
  }

  /** Resolve a SCANNING scan cursor by its lease token (the extension's taskId).
   * Returns the unit identity needed to fan out; null when the token is
   * invalid/expired/rotated. */
  async findScanCursorByToken(leaseToken: string, orgId: string) {
    return this._scanCursor.model.engageScanCursor.findFirst({
      // Scoped to the claiming org: the token is a bearer credential, so
      // matching it alone would let any holder complete a lease it never took.
      where: { leaseToken, status: 'SCANNING', claimedByOrgId: orgId },
      select: { id: true, platform: true, scanType: true, scanKey: true },
    });
  }

  /**
   * Org contexts SUBSCRIBED to one global scan unit — i.e. the orgs a freshly
   * scanned unit should fan out to. Used by the extension scan-ingest endpoint:
   * the browser scans a unit once, and the server scores+persists for every org
   * that subscribes to it (keyword enabled / subreddit monitored / author
   * tracked), so one fetch benefits everyone (cross-org dedup).
   *
   * For keyword, the unit key is the NORMALIZED keyword. Keywords are
   * trim+collapse normalised at write time (AddKeywordDto), so a stored value
   * differs from its normalised key only in CASE — hence the SQL
   * `equals … insensitive` pre-filter is sufficient, and the in-code
   * normalizeKeyword filter is a belt-and-braces guard for any legacy rows
   * persisted before write-time normalisation existed.
   *
   * The legacy null-project config is EXCLUDED from fan-out — even if it still
   * subscribes to a global unit, its pre-project keywords/channels/tracked
   * accounts must no longer receive persisted opportunities. Only project-scoped
   * configs subscribe.
   */
  async getOrgContextsForUnit(
    platform: string,
    scanType: 'keyword' | 'channel' | 'tracked',
    scanKey: string
  ) {
    const include = {
      keywords: {
        where: { enabled: true },
        orderBy: { createdAt: 'asc' as const },
      },
      trackedAccounts: {
        where: { enabled: true },
        orderBy: { createdAt: 'asc' as const },
      },
    };

    // 'channel' and 'tracked' now resolve against the SAME table — the scope is
    // implied by `platform` (scanTypeFor), so a unit whose scanType contradicts
    // its platform (an x 'channel', a reddit 'tracked') matches nothing instead
    // of silently resolving subscribers for a scan no scanner can serve.
    if (scanType !== 'keyword') {
      if (scanTypeFor(platform) !== scanType) return [];
      const configs = await this._config.model.engageConfig.findMany({
        where: {
          enabled: true,
          projectId: { not: null },
          trackedAccounts: {
            some: {
              enabled: true,
              platform,
              username: { equals: scanKey, mode: 'insensitive' },
            },
          },
        },
        include,
      });

      // The keyword branch below re-filters in code as belt-and-braces for rows
      // written before normalisation existed. That trick does NOT transfer here:
      // a legacy target key differs from its unit key by a leading '@' or 'u/',
      // not just case, so `equals … insensitive` never returns the config in the
      // first place and no in-code filter could recover it. The invariant that
      // `username` IS the canonical scan key is established by DATA instead —
      // migration STEP 2c canonicalises every pre-existing row, and every write
      // since goes through buildScanTargetKey.
      //
      // What this check adds is a SIGNAL. If a config matched the SQL predicate
      // but holds no row whose canonical key equals the unit key, the row is
      // un-migrated: the unit gets scanned, paid for, and fans out to nobody.
      // Silent before; now it names the org and the key so STEP 2c can be run.
      for (const c of configs) {
        const canonical = c.trackedAccounts.some(
          (t) => t.enabled && scanKeyFor(t) === scanKey
        );
        if (!canonical) {
          this._logger.warn(
            `[engage] org=${c.organizationId} matched unit ${platform}/${scanType}/${scanKey} ` +
              `only case-insensitively — its scan target holds a non-canonical key. ` +
              `Run migration STEP 2c; until then this unit produces no opportunities for that org.`
          );
        }
      }

      return configs.map((c) => this._withScanTargetShape(c));
    }

    const configs = await this._config.model.engageConfig.findMany({
      where: {
        enabled: true,
        projectId: { not: null },
        keywords: {
          some: {
            enabled: true,
            keyword: { equals: scanKey, mode: 'insensitive' },
          },
        },
      },
      include,
    });
    return configs
      .filter((c) =>
        c.keywords.some(
          (k) => k.enabled && normalizeKeyword(k.keyword) === scanKey
        )
      )
      .map((c) => this._withScanTargetShape(c));
  }

  /**
   * Per-keyword ACTIVATED-subscriber counts across all orgs. "Activated" means
   * the keyword actually runs: EngageConfig.enabled = true AND
   * EngageKeyword.enabled = true. Merely ADDING a keyword to a disabled config,
   * or disabling the keyword, does NOT count. Keys are NORMALIZED
   * (normalizeKeyword), so case/whitespace variants of the same keyword collapse
   * into one row — matching the global scan-unit key. `activatedOrgs` is the
   * distinct org count (engage is per-org); `variants` lists the raw spellings
   * that mapped in. Sorted by activatedOrgs desc. Deliberately a LIVE query, not
   * a persisted counter, so it never drifts as orgs enable/disable. Super-admin
   * / global use only.
   */
  async getKeywordActivationStats(): Promise<
    Array<{ keyword: string; activatedOrgs: number; variants: string[] }>
  > {
    const rows = await this._keyword.model.engageKeyword.findMany({
      where: { enabled: true, config: { enabled: true } },
      select: { keyword: true, organizationId: true },
    });
    // Group by normalized key → distinct orgs + the raw spellings seen.
    const byKey = new Map<
      string,
      { orgs: Set<string>; variants: Set<string> }
    >();
    for (const r of rows) {
      const key = normalizeKeyword(r.keyword);
      if (!key) continue;
      let entry = byKey.get(key);
      if (!entry) {
        entry = { orgs: new Set(), variants: new Set() };
        byKey.set(key, entry);
      }
      entry.orgs.add(r.organizationId);
      entry.variants.add(r.keyword);
    }
    return Array.from(byKey, ([keyword, { orgs, variants }]) => ({
      keyword,
      activatedOrgs: orgs.size,
      variants: Array.from(variants),
    })).sort((a, b) => b.activatedOrgs - a.activatedOrgs);
  }

  /**
   * The bare config row for a project — no entitlement lookup, no scan cursors,
   * none of the decoration `EngageService.getConfig` adds. Automation reads
   * only these three fields, and paying for the full config (dozens of cursor
   * queries) to learn whether replies are on would make the page's one
   * aggregate call slower than the five it replaced.
   *
   * Read-only on purpose: unlike getOrCreateConfig this never inserts, so
   * loading a page cannot create an EngageConfig row for a project that has
   * never used Engage.
   */
  getConfigCore(organizationId: string, projectId: string) {
    return this._config.model.engageConfig.findFirst({
      where: { organizationId, projectId },
      select: { id: true, enabled: true, metadata: true },
    });
  }

  async listEnabledPlanKeywords(organizationId: string, projectId: string) {
    const config = await this.getConfigCore(organizationId, projectId);
    if (!config) return [];
    return this._keyword.model.engageKeyword.findMany({
      where: { configId: config.id, organizationId, enabled: true },
      select: { id: true, keyword: true },
      orderBy: { keyword: 'asc' },
    });
  }

  async claimPlanRenewalCheck(organizationId: string, projectId: string, planId: string, now: Date) {
    return this.updatePlanRenewalCheck(organizationId, projectId, current => {
      const previous = current?.planId === planId ? current : undefined;
      if (previous && previous.nextCheckAt > now.getTime()) return;
      return {
        planId, checkedAt: now.getTime(), nextCheckAt: now.getTime() + 15 * 60_000,
        failures: previous?.failures ?? 0, failureCode: previous?.failureCode ?? null,
      };
    });
  }

  async finishPlanRenewalCheck(
    organizationId: string, projectId: string, claim: PlanRenewalCheck, failureCode: string | null
  ) {
    await this.updatePlanRenewalCheck(organizationId, projectId, current => {
      if (current?.planId !== claim.planId || current.checkedAt !== claim.checkedAt) return;
      const failures = failureCode ? current.failures + 1 : 0;
      const delay = 15 * 60_000 * 2 ** Math.min(2, Math.max(0, failures - 1));
      return { ...current, failures, failureCode, nextCheckAt: current.checkedAt + delay };
    });
  }

  private async updatePlanRenewalCheck(
    organizationId: string, projectId: string,
    update: (state?: PlanRenewalCheck) => PlanRenewalCheck | undefined
  ) {
    const where = { organizationId_projectId: { organizationId, projectId } };
    return sendTransaction(this._tx.model, async tx => {
      const config = await tx.engageConfig.findUnique({ where, select: { metadata: true } });
      const settings = readEngageConfigMetadata(config);
      if (!settings.automationEnabled || !settings.planRenewalEnabled) return;
      const planRenewalCheck = update(settings.planRenewalCheck);
      if (!planRenewalCheck) return;
      await tx.engageConfig.update({
        where, data: { metadata: mergeEngageConfigMetadata(config, { planRenewalCheck }) as unknown as Prisma.InputJsonValue },
      });
      return planRenewalCheck;
    }, { backoffOnConflict: true });
  }

  listPlanRenewalProjects() {
    return this._config.model.engageConfig.findMany({
      where: {
        projectId: { not: null },
        AND: [
          { metadata: { path: ['automationEnabled'], equals: true } },
          { metadata: { path: ['planRenewalEnabled'], equals: true } },
        ],
      },
      select: { organizationId: true, projectId: true },
    });
  }

  /**
   * Write the config row.
   *
   * `metadata` is a PATCH, not a replacement: it is folded onto whatever the row
   * currently resolves to and stored whole, so the blob is always self-describing
   * rather than a sparse diff readers would have to reassemble.
   *
   * Retry the entire metadata merge when concurrent project settings change.
   */
  async saveConfig(
    organizationId: string,
    data: Partial<{
      enabled: boolean;
      lastScanAt: Date;
      metadata: EngageConfigMetadataPatch;
    }>,
    projectId: string | null = null
  ) {
    const { metadata: patch, ...columns } = data;
    if (projectId != null) {
      const key = { organizationId, projectId };
      return sendTransaction(this._tx.model, async tx => {
        const current = patch && await tx.engageConfig.findUnique({
          where: { organizationId_projectId: key },
          select: { metadata: true },
        });
        const payload = {
          ...columns,
          ...(patch && { metadata: mergeEngageConfigMetadata(current, patch) as unknown as Prisma.InputJsonValue }),
        };
        return tx.engageConfig.upsert({
          where: { organizationId_projectId: key },
          create: { ...key, ...payload },
          update: payload,
        });
      }, { backoffOnConflict: true });
    }
    const current = patch && await this._config.model.engageConfig.findFirst({
      where: { organizationId, projectId: null }, select: { metadata: true },
    });
    const payload = {
      ...columns,
      ...(patch && { metadata: mergeEngageConfigMetadata(current, patch) as unknown as Prisma.InputJsonValue }),
    };
    // Legacy null-project row — see getOrCreateConfig's note (nullable column
    // can't back a compound-unique upsert).
    const existing = await this._config.model.engageConfig.findFirst({
      where: { organizationId, projectId: null },
      select: { id: true },
    });
    if (existing) {
      return this._config.model.engageConfig.update({
        where: { id: existing.id },
        data: payload,
      });
    }
    return this._config.model.engageConfig.create({
      data: { organizationId, projectId: null, ...payload },
    });
  }

  async resetConfig(organizationId: string, projectId: string | null = null) {
    if (projectId != null) {
      return this._config.model.engageConfig.update({
        where: { organizationId_projectId: { organizationId, projectId } },
        data: { enabled: false },
      });
    }
    const existing = await this._config.model.engageConfig.findFirst({
      where: { organizationId, projectId: null },
      select: { id: true },
    });
    if (!existing) {
      throw new NotFoundException('Engage config not found');
    }
    return this._config.model.engageConfig.update({
      where: { id: existing.id },
      data: { enabled: false },
    });
  }

  // Per-org scan timing, derived from the shared EngageScanCursor rows. The
  // keyword firehose is org-independent (one cursor per platform), while
  // channel/tracked timing comes from the cursors for THIS org's monitored
  // subreddits / tracked usernames. "Next scan" is derived (lastScanStartedAt +
  // env cadence, or cooldownUntil) — never stored — so changing the cadence env
  // is reflected immediately. A scoped type the org hasn't configured reports
  // null/null. NOTE: a keyword/subreddit shared with a more aggressive org is
  // scanned on that org's cadence, so the reported time can be fresher than this
  // org's own interval — intentional (shared data, always fresher is fine).
  //
  // The reported set MUST equal the set the scan loop actually enumerates
  // (claimNext → getEnabledConfigsForOrg → _enumerateUnits), on both axes:
  //
  //   config — units are read through the SAME config filter (enabled + a
  //     non-null projectId). Reading them org-wide instead pulled in the legacy
  //     null-project config's keywords/targets, which no scan path touches any
  //     more; their cursors froze on the day that exclusion landed, and since
  //     `nextScanAt` folds with min() one such cursor pinned the aggregate to a
  //     permanently-overdue time — so the top-level pair (floored at `now`) read
  //     "due right now" forever and refreshOnVisit's due gate never throttled.
  //
  //   platform — `platforms` is the resolved scan allowlist
  //     (settings.providers.user_allowed_platforms; absent → ENGAGE_SUPPORTED_PLATFORMS)
  //     and gates every track, exactly as it gates enumeration. Keyword units fan
  //     out per platform, so switching X off (its documented kill switch) strands
  //     every keyword's x cursor — counted here, never scanned there.
  //
  // Omitting `platforms` (undefined/null) applies NO platform gate: the caller
  // could not resolve the allowlist, and a status reader must not silently narrow
  // to zero over a wiring gap — same posture as the scan loop's own env fallback.
  // An explicit `[]`, by contrast, is authoritative "scan nothing": every track
  // is filtered out, so the status reports no upcoming scan rather than claiming
  // disabled platforms are due.
  async getOrgScanStatus(
    organizationId: string,
    scanIntervalHours: number = DEFAULT_SCAN_INTERVAL_HOURS,
    platforms?: readonly string[]
  ): Promise<OrgScanStatus> {
    const now = Date.now();
    const cadenceMs =
      (Number.isFinite(scanIntervalHours) && scanIntervalHours > 0
        ? scanIntervalHours
        : DEFAULT_SCAN_INTERVAL_HOURS) * 3_600_000;
    const allowed = platforms != null
      ? new Set(platforms.map((p) => p.trim().toLowerCase()).filter(Boolean))
      : null;
    // Same predicate as getEnabledConfigsForOrg — expressed as a relation filter
    // so the two cannot drift into different SQL. Annotated because outside a
    // Prisma argument position this file's tsconfig infers the bare `null` as an
    // implicit any (TS7018).
    const scannedConfig: { enabled: boolean; projectId: { not: null } } = {
      enabled: true,
      projectId: { not: null },
    };

    const [targets, keywords] = await Promise.all([
      this._trackedAccount.model.engageTrackedAccount.findMany({
        where: { organizationId, enabled: true, config: scannedConfig },
        select: { platform: true, username: true },
      }),
      this._keyword.model.engageKeyword.findMany({
        where: { organizationId, enabled: true, config: scannedConfig },
        select: { keyword: true },
      }),
    ]);
    // One table, two scopes: `platform` decides which cursor namespace a target
    // belongs to (scanTypeFor: reddit → channel, everything else → an author
    // feed). Both sides key by the NORMALIZED value (matching the writer +
    // extension), so look up cursors by those keys.
    //
    // Grouped BY PLATFORM rather than pinned to one: the two queries used to
    // hardcode `platform: 'reddit'` / `platform: 'x'`, from when those were the
    // only two scannable platforms. `scanKeyFor` normalizes per platform and
    // scan keys are only unique WITHIN a platform, so a pinned query both
    // dropped every other platform's targets (a LinkedIn/dev.to/Medium/Quora/
    // Hacker News account simply never appeared in the status) and risked
    // reading a same-named key from the wrong namespace.
    const allowedTarget = (platform: string) => !allowed || allowed.has(platform);
    const keysByPlatform = new Map<string, Set<string>>();
    for (const t of targets) {
      const platform = normalizePlatform(t.platform) || 'x';
      if (!allowedTarget(platform)) continue;
      const key = scanKeyFor(t);
      if (!key) continue;
      const bucket = keysByPlatform.get(platform);
      if (bucket) bucket.add(key);
      else keysByPlatform.set(platform, new Set([key]));
    }
    // One OR arm per platform — `{ platform, scanKey: { in: [...] } }` — so each
    // key is only ever matched inside its own namespace.
    const armsFor = (scope: ScanTargetScope) =>
      [...keysByPlatform]
        .filter(([platform]) => scanTypeFor(platform) === scope)
        .map(([platform, keys]) => ({ platform, scanKey: { in: [...keys] } }));
    const channelArms = armsFor('channel');
    const trackedArms = armsFor('tracked');
    // Keywords are scanned as per-keyword global units keyed by their normalized
    // form (shared across orgs + the extension path), so look up THIS org's
    // keyword cursors by those keys — mirroring the channel/tracked lookups.
    // A keyword carries no platform of its own (it fans out to every allowlisted
    // one), so here the allowlist narrows the query instead of the key set.
    const keywordKeys = Array.from(
      new Set(keywords.map((k) => normalizeKeyword(k.keyword)).filter(Boolean))
    );
    const keywordPlatforms = allowed ? [...allowed] : null;

    const [keywordCursors, channelCursors, trackedCursors] = await Promise.all([
      keywordKeys.length
        ? this._scanCursor.model.engageScanCursor.findMany({
            where: {
              scanType: 'keyword',
              scanKey: { in: keywordKeys },
              ...(keywordPlatforms && { platform: { in: keywordPlatforms } }),
            },
          })
        : Promise.resolve([]),
      channelArms.length
        ? this._scanCursor.model.engageScanCursor.findMany({
            where: { scanType: 'channel', OR: channelArms },
          })
        : Promise.resolve([]),
      trackedArms.length
        ? this._scanCursor.model.engageScanCursor.findMany({
            where: { scanType: 'tracked', OR: trackedArms },
          })
        : Promise.resolve([]),
    ]);

    const keyword = aggregateScan(keywordCursors, cadenceMs, now);
    const channel = aggregateScan(channelCursors, cadenceMs, now);
    const trackedAgg = aggregateScan(trackedCursors, cadenceMs, now);

    // The two top-level fields aggregate in OPPOSITE directions — `lastScanAt`
    // is the most recent scan of any track, `nextScanAt` the soonest due of any
    // track — so they describe different tracks and can invert: a healthy
    // keyword scan finishing at 10:00 next to a tracked cursor that has been
    // overdue since July reads as "last scan 10:00, next scan in July".
    //
    // `deriveNext` deliberately returns times in the past (an overdue cursor is
    // due NOW, and the per-track fields below keep that meaning — the extension
    // reads `nextScanAt <= now` exactly that way). What must not leak out is a
    // top-level pair that contradicts itself, so the aggregate is floored at
    // `now`: "the soonest anything is due, and never earlier than this moment".
    const earliestNext = minDate([
      keyword.nextScanAt,
      channel.nextScanAt,
      trackedAgg.nextScanAt,
    ]);
    return {
      lastScanAt: maxDate([
        keyword.lastScanAt,
        channel.lastScanAt,
        trackedAgg.lastScanAt,
      ]),
      nextScanAt: earliestNext
        ? new Date(Math.max(earliestNext.getTime(), now))
        : null,
      keyword,
      channel,
      tracked: trackedAgg,
    };
  }

  /**
   * Per-keyword per-platform scan cursor times for this org's active keywords.
   * Returns a map: normalizedKey → array of { platform, lastScannedAt, lastScanStartedAt, cooldownUntil }.
   * Used by getConfig to annotate each keyword with its actual scan history.
   *
   * `platforms` is the resolved scan allowlist, gating the rows the same way it
   * gates getOrgScanStatus and unit enumeration: a platform the operator has
   * switched off keeps its stale cursor row, and surfacing it here would show
   * every keyword a permanently-overdue "next scan" for a platform nothing
   * scans. Omitted (undefined/null) applies no gate; an explicit `[]` filters
   * everything out (see getOrgScanStatus).
   */
  async getKeywordCursors(
    keywordKeys: string[],
    cadenceMs: number,
    now: number = Date.now(),
    platforms?: readonly string[]
  ): Promise<
    Record<
      string,
      {
        platform: string;
        lastScannedAt: Date | null;
        nextScanAt: Date | null;
      }[]
    >
  > {
    if (!keywordKeys.length) return {};
    const allowed = platforms != null
      ? platforms.map((p) => p.trim().toLowerCase()).filter(Boolean)
      : null;
    const rows = await this._scanCursor.model.engageScanCursor.findMany({
      where: {
        scanType: 'keyword',
        scanKey: { in: keywordKeys },
        ...(allowed && { platform: { in: allowed } }),
      },
      select: {
        platform: true,
        scanKey: true,
        lastScannedAt: true,
        lastScanStartedAt: true,
        cooldownUntil: true,
      },
    });
    const out: Record<
      string,
      {
        platform: string;
        lastScannedAt: Date | null;
        nextScanAt: Date | null;
      }[]
    > = {};
    for (const row of rows) {
      const next = new Date(deriveNext(row, cadenceMs, now));
      (out[row.scanKey] ??= []).push({
        platform: row.platform,
        lastScannedAt: row.lastScannedAt,
        nextScanAt: next,
      });
    }
    return out;
  }

  /**
   * Per-channel scan cursor times for this org's monitored subreddits. Mirrors
   * getKeywordCursors so the config API reports the SAME source of truth
   * (EngageScanCursor) for channels as for keywords — NOT the per-row
   * EngageTrackedAccount.lastCheckedAt bookkeeping field, which only the
   * workflow writes (so a unit advanced by the extension scan path left it stale
   * and the UI showed an old "last scanned" while the cursor was fresh).
   * Keyed by the caller's original `${platform}:${channelId}`. `platforms` is the
   * resolved scan allowlist, applied for the same reason as in getKeywordCursors
   * (a target on a switched-off platform has no upcoming scan to report).
   */
  async getChannelCursors(
    channels: { platform: string; channelId: string }[],
    cadenceMs: number,
    now: number = Date.now(),
    platforms?: readonly string[]
  ): Promise<
    Record<string, { lastScannedAt: Date | null; nextScanAt: Date | null }>
  > {
    return this._getTargetCursors(
      'channel',
      channels.map((c) => ({ platform: c.platform, key: c.channelId })),
      cadenceMs,
      now,
      platforms
    );
  }

  /**
   * Per-account scan cursor times for this org's tracked accounts. Same rationale
   * as getChannelCursors: report EngageScanCursor truth, not the workflow-only
   * EngageTrackedAccount.lastCheckedAt. The cursor scanKey is the NORMALIZED
   * username; normalisation is done here so the caller (getConfig) can key by the
   * ORIGINAL `${platform}:${username}` and needs no normaliser of its own.
   */
  async getTrackedCursors(
    accounts: { platform: string; username: string }[],
    cadenceMs: number,
    now: number = Date.now(),
    platforms?: readonly string[]
  ): Promise<
    Record<string, { lastScannedAt: Date | null; nextScanAt: Date | null }>
  > {
    return this._getTargetCursors(
      'tracked',
      accounts.map((a) => ({ platform: a.platform, key: a.username })),
      cadenceMs,
      now,
      platforms
    );
  }

  /**
   * Shared body of getChannelCursors/getTrackedCursors — identical since the
   * scan-target tables merged; only the cursor namespace differs. Looks cursors
   * up by the NORMALIZED key, then re-keys the result by the caller's ORIGINAL
   * `${platform}:${key}` so no caller needs a normaliser of its own.
   * Targets on a platform outside `platforms` (the resolved scan allowlist) are
   * dropped before the lookup, so they report no cursor at all rather than a
   * frozen one — see getOrgScanStatus for why a stale cursor must not surface as
   * an upcoming scan. An omitted allowlist applies no gate; an explicit `[]`
   * drops every target.
   */
  private async _getTargetCursors(
    scanType: 'channel' | 'tracked',
    targets: { platform: string; key: string }[],
    cadenceMs: number,
    now: number,
    platforms?: readonly string[]
  ): Promise<
    Record<string, { lastScannedAt: Date | null; nextScanAt: Date | null }>
  > {
    if (!targets.length) return {};
    const allowed = platforms != null
      ? new Set(platforms.map((p) => p.trim().toLowerCase()).filter(Boolean))
      : null;
    const inScope = allowed
      ? targets.filter((t) => allowed.has(normalizePlatform(t.platform) || 'x'))
      : targets;
    if (!inScope.length) return {};
    const norm = (t: { platform: string; key: string }) =>
      normalizeUsername(t.platform ?? 'x', t.key);
    const keys = Array.from(new Set(inScope.map(norm)));
    const rows = await this._scanCursor.model.engageScanCursor.findMany({
      where: {
        scanType,
        scanKey: { in: keys },
        ...(allowed && { platform: { in: [...allowed] } }),
      },
      select: {
        platform: true,
        scanKey: true,
        lastScannedAt: true,
        lastScanStartedAt: true,
        cooldownUntil: true,
      },
    });
    const byNorm = new Map<
      string,
      { lastScannedAt: Date | null; nextScanAt: Date | null }
    >();
    for (const row of rows) {
      byNorm.set(`${row.platform}:${row.scanKey}`, {
        lastScannedAt: row.lastScannedAt,
        nextScanAt: new Date(deriveNext(row, cadenceMs, now)),
      });
    }
    const out: Record<
      string,
      { lastScannedAt: Date | null; nextScanAt: Date | null }
    > = {};
    for (const t of inScope) {
      const platform = t.platform ?? 'x';
      const hit = byNorm.get(`${platform}:${norm(t)}`);
      if (hit) out[`${platform}:${t.key}`] = hit;
    }
    return out;
  }

  // ─── Keywords ──────────────────────────────────────────────────────────────

  async addKeyword(
    configId: string,
    organizationId: string,
    dto: AddKeywordDto
  ) {
    // Unique violation on (configId, keyword) → 409 with a readable message.
    const created = await this._createOrConflict(
      `Keyword "${dto.keyword}"`,
      () =>
      this._keyword.model.engageKeyword.create({
        data: {
          configId,
          organizationId,
          keyword: dto.keyword,
          type: dto.type ?? null,
          enabled: dto.enabled ?? true,
          ...((dto.enabled ?? true) && {
            initialScans: {
              create: INITIAL_SCAN_PLATFORMS.map((platform) => ({
                organizationId,
                platform,
                keyword: dto.keyword,
                status: 'PENDING',
              })),
            },
          }),
        },
      })
    );
    // A new enabled keyword has no scan cursor yet, so it is due the instant
    // anyone asks. Raise the fast-lane hint so the extension picks it up on its
    // 1-min probe instead of waiting out the 15-min backstop alarm. Placed here
    // rather than in the caller so both the manual add and operation-plan
    // generation (resolveOrCreateKeywordIds) are covered; setupEngage builds
    // its rows inside a transaction and marks separately, after the commit.
    if (dto.enabled ?? true) await markEngageScanWork(organizationId);
    return created;
  }

  // Atomic bulk-add — used by the setup wizard so a partial-commit mid-loop
  // cannot leave the user in a half-initialized state. createMany compiles to
  // a single INSERT … ON CONFLICT DO NOTHING (skipDuplicates), so repeating a
  // setup attempt with overlapping keywords is safe.
  async addKeywordsBulk(
    configId: string,
    organizationId: string,
    dto: AddKeywordsBulkDto
  ) {
    const data = dto.keywords.map((kw) => ({
      configId,
      organizationId,
      keyword: kw.keyword,
      type: kw.type ?? null,
      enabled: kw.enabled ?? true,
    }));
    const result = await this._keyword.model.engageKeyword.createMany({
      data,
      skipDuplicates: true,
    });
    await this._ensureInitialScansForEnabledKeywords(configId, organizationId);
    // Same fast-lane hint as addKeyword — this path bypasses it (createMany, so
    // the per-row helper never runs), but the new keywords are just as due.
    // Gate on an ENABLED row actually landing: `count` alone would also fire for
    // a batch of disabled keywords, which produce no scan unit at all.
    if (result.count > 0 && data.some((k) => k.enabled)) {
      await markEngageScanWork(organizationId);
    }
    return result;
  }

  /**
   * Map keyword TEXTS to their `EngageKeyword.id` for a project, creating any
   * that don't exist yet. Lets operation-plan generation key
   * `engagePolicies[].keywordTargets` by real `EngageKeyword.id` instead of raw
   * text (the plan's upstream analysis only knows keyword text). Ensures the
   * project's `EngageConfig` exists first.
   *
   * Matching is by `normalizeKeyword` (case/whitespace-insensitive), so "AI"
   * and "ai" collapse to one row. Returns a map keyed by the ORIGINAL input
   * text → the resolved/created id; blank inputs are skipped. Newly created
   * keywords go through `addKeyword`, so they get the same initial-scan seeding
   * and (configId, keyword) conflict handling as a manual add — i.e. this WRITES
   * rows (and enqueues initial scans); do not call it on a read-only/preview
   * path.
   */
  async resolveOrCreateKeywordIds(
    organizationId: string,
    projectId: string | null,
    keywords: string[]
  ): Promise<Record<string, string>> {
    // Dedup inputs by normalized form; keep the first raw spelling to create with.
    const normToRaw = new Map<string, string>();
    for (const raw of keywords ?? []) {
      const text = (raw ?? '').trim();
      if (!text) continue;
      const norm = normalizeKeyword(text);
      if (!norm || normToRaw.has(norm)) continue;
      normToRaw.set(norm, text);
    }
    if (!normToRaw.size) return {};

    const config = await this.getOrCreateConfig(organizationId, projectId);
    const configId = config.id;

    // Activate the config so the plan's keywords actually run. getOrCreateConfig
    // CREATES a new project config DISABLED (the general engage config-family
    // APIs want an explicit opt-in), but an operation plan's keywords are meant
    // to scan/reply immediately — and the run gate is
    // `EngageConfig.enabled = true AND EngageKeyword.enabled = true`, so a
    // disabled config would leave every (enabled) plan keyword dormant. This is
    // the ONLY caller of resolveOrCreateKeywordIds (operation-plan generation),
    // so enabling here never affects a config the user manages elsewhere. Only
    // write when actually flipping, to avoid a needless update on re-drives.
    if (!config.enabled) {
      await this._config.model.engageConfig.update({
        where: { id: configId },
        data: { enabled: true },
      });
    }

    // Existing keywords under this config, indexed by normalized form.
    const existing = await this._keyword.model.engageKeyword.findMany({
      where: { configId, organizationId },
      select: { id: true, keyword: true },
    });
    const normToId = new Map<string, string>();
    for (const row of existing)
      normToId.set(normalizeKeyword(row.keyword), row.id);

    for (const [norm, text] of normToRaw) {
      if (normToId.has(norm)) continue;
      try {
        const created = await this.addKeyword(configId, organizationId, {
          keyword: text,
        } as AddKeywordDto);
        normToId.set(norm, created.id);
      } catch {
        // Lost a concurrent create race (P2002 → ConflictException); the row
        // now exists, so re-read it by its normalized text.
        const row = await this._keyword.model.engageKeyword.findFirst({
          where: {
            configId,
            organizationId,
            keyword: { equals: text, mode: 'insensitive' },
          },
          select: { id: true, keyword: true },
        });
        if (row) normToId.set(normalizeKeyword(row.keyword), row.id);
      }
    }

    // Key the result by the ORIGINAL input text (post-trim), preserving each
    // caller-supplied spelling even when several collapse to one id.
    const out: Record<string, string> = {};
    for (const raw of keywords ?? []) {
      const text = (raw ?? '').trim();
      if (!text) continue;
      const id = normToId.get(normalizeKeyword(text));
      if (id) out[text] = id;
    }
    return out;
  }

  async updateKeyword(
    organizationId: string,
    id: string,
    dto: UpdateKeywordDto
  ) {
    const kw = await this._keyword.model.engageKeyword.findFirst({
      where: { id, organizationId },
    });
    if (!kw) throw new NotFoundException('Keyword not found');
    const shouldResetInitialScan = dto.enabled === true && kw.enabled === false;
    const updated = await this._keyword.model.engageKeyword.update({
      where: { id },
      data: {
        ...(dto.type !== undefined && { type: dto.type }),
        ...(dto.enabled !== undefined && { enabled: dto.enabled }),
      },
    });
    if (shouldResetInitialScan) {
      await this._resetInitialScansForKeyword(
        updated.id,
        organizationId,
        updated.keyword
      );
      // Re-enabling revives a scan unit; if the keyword was never scanned it
      // still has no cursor and is due immediately. Same fast lane as a create.
      await markEngageScanWork(organizationId);
    }
    return updated;
  }

  private async _ensureInitialScansForEnabledKeywords(
    configId: string,
    organizationId: string
  ): Promise<void> {
    const keywords = await this._keyword.model.engageKeyword.findMany({
      where: { configId, organizationId, enabled: true },
      select: { id: true, keyword: true },
    });
    if (!keywords.length) return;
    await this._keywordInitialScan.model.engageKeywordInitialScan.createMany({
      data: keywords.flatMap((kw) =>
        INITIAL_SCAN_PLATFORMS.map((platform) => ({
          organizationId,
          keywordId: kw.id,
          keyword: kw.keyword,
          platform,
          status: 'PENDING',
        }))
      ),
      skipDuplicates: true,
    });
  }

  private async _resetInitialScansForKeyword(
    keywordId: string,
    organizationId: string,
    keyword: string
  ): Promise<void> {
    for (const platform of INITIAL_SCAN_PLATFORMS) {
      await this._keywordInitialScan.model.engageKeywordInitialScan.upsert({
        where: { keywordId_platform: { keywordId, platform } },
        create: {
          organizationId,
          keywordId,
          keyword,
          platform,
          status: 'PENDING',
        },
        update: {
          keyword,
          status: 'PENDING',
          startedAt: null,
          completedAt: null,
          error: null,
          attempts: 0,
        },
      });
    }
  }

  async deleteKeyword(organizationId: string, id: string) {
    const kw = await this._keyword.model.engageKeyword.findFirst({
      where: { id, organizationId },
    });
    if (!kw) throw new NotFoundException('Keyword not found');
    return this._keyword.model.engageKeyword.delete({ where: { id } });
  }

  async getKeywordPosts(organizationId: string, keywordId: string, limit = 8) {
    const kw = await this._keyword.model.engageKeyword.findFirst({
      where: { id: keywordId, organizationId },
    });
    if (!kw) throw new NotFoundException('Keyword not found');
    // Posts are global now — preview any post whose content matches the keyword.
    // Title is matched alongside the body: it holds text that used to live in
    // postContent (a Quora question, a Reddit headline), so matching the body
    // alone would drop every post that mentions the keyword only in its title.
    // Trigram GIN indexes on BOTH columns back this ILIKE (engage-indexes.sql).
    return this._opportunity.model.engageOpportunity.findMany({
      where: {
        deletedAt: null,
        OR: [
          { postContent: { contains: kw.keyword, mode: 'insensitive' } },
          { title: { contains: kw.keyword, mode: 'insensitive' } },
        ],
      },
      orderBy: { postPublishedAt: 'desc' },
      take: limit,
      select: {
        id: true,
        platform: true,
        externalPostUrl: true,
        authorUsername: true,
        title: true,
        postContent: true,
        postPublishedAt: true,
        metricScore: true,
        metricComments: true,
        metricLikes: true,
        scoreHeat: true,
      },
    });
  }

  // ─── Monitored Channels ───────────────────────────────────────────────────
  //
  // Channels live in EngageTrackedAccount alongside author targets (the scope is
  // implied by `platform`). These four methods keep the legacy channel field
  // names on the way in and out so the /engage/monitored-channels routes, the
  // frontend and the extension are unaffected by the merge.

  async addMonitoredChannel(
    configId: string,
    organizationId: string,
    dto: AddMonitoredChannelDto
  ) {
    // ONE write boundary: canonicalises the platform, asserts the scope matches
    // this door, normalises the key and validates it against the CHANNEL
    // alphabet. Shared with setupEngage so the bulk path cannot skip it.
    const { platform, username } = buildScanTargetKey(
      dto.platform,
      dto.channelId,
      'channel'
    );
    // Unique violation on (configId, platform, username) → 409.
    const created = await this._createOrConflict(
      `Channel "${dto.channelName ?? dto.channelId}"`,
      () =>
        this._trackedAccount.model.engageTrackedAccount.create({
          data: {
            configId,
            organizationId,
            platform,
            username,
            displayName: dto.channelName,
            enabled: dto.enabled ?? true,
            audienceSize: dto.audienceSize ?? 0,
            ...(dto.metadata && {
              metadata: dto.metadata as Prisma.InputJsonValue,
            }),
          },
        })
    );
    // A channel is its own scan unit, so this is due immediately just like a new
    // keyword. Matters most for operation-plan generation, which lands keywords
    // and Tier-2-discovered subreddits in the same run — without this the
    // subreddits would trail the keywords by a full backstop period.
    if (dto.enabled ?? true) await markEngageScanWork(organizationId);
    return toChannelShape(created);
  }

  async listMonitoredChannels(
    organizationId: string,
    projectId: string | null = null
  ) {
    const rows = await this._trackedAccount.model.engageTrackedAccount.findMany(
      {
      where: {
        organizationId,
        config: { projectId },
        platform: { in: [...CHANNEL_SCOPE_PLATFORMS] },
      },
      orderBy: { createdAt: 'asc' },
      }
    );
    return rows.map(toChannelShape);
  }

  async updateMonitoredChannel(
    organizationId: string,
    id: string,
    dto: UpdateMonitoredChannelDto
  ) {
    const channel = await this._findChannelOr404(organizationId, id);
    const updated =
      await this._trackedAccount.model.engageTrackedAccount.update({
      where: { id: channel.id },
      data: {
        ...(dto.enabled !== undefined && { enabled: dto.enabled }),
          ...(dto.channelName !== undefined && {
            displayName: dto.channelName,
          }),
        ...(dto.audienceSize !== undefined && {
          audienceSize: dto.audienceSize,
        }),
      },
    });
    return toChannelShape(updated);
  }

  async removeMonitoredChannel(organizationId: string, id: string) {
    const channel = await this._findChannelOr404(organizationId, id);
    const deleted =
      await this._trackedAccount.model.engageTrackedAccount.delete({
      where: { id: channel.id },
    });
    return toChannelShape(deleted);
  }

  /**
   * What r/<subreddit> requires of a post (flair options, flair/title-tag
   * rules), as last observed BY THIS ORG. Empty when nothing has been observed.
   *
   * Scoped to `organizationId`, symmetric with the write below. An earlier
   * version read across orgs on the theory that a flair list is a public
   * property of the community rather than tenant data. That is true of the
   * FACT, but not of the value stored here: nothing server-side can fetch a
   * flair list (Reddit answers USER_REQUIRED without credentials — the premise
   * of this whole feature), so the record is one tenant's unverified assertion,
   * validated for shape and never for truth. Serving it to another tenant let
   * any org steer a victim's outbound posts — a seeded one-element list makes
   * matchRedditFlairLabel drop the victim's proposed flair, and the effect
   * landed on exactly the subreddits a victim had NOT monitored, since a
   * Tier-2 discovery has no own row until after resolution.
   *
   * A subreddit this org has never published to therefore resolves as
   * "unknown", which resolveRedditTargets already handles by passing the
   * generated label through unverified — the pre-feature behavior.
   */
  async getRedditChannelCapability(
    organizationId: string,
    subreddit: string,
    client: Pick<Prisma.TransactionClient, 'engageTrackedAccount'> = this._trackedAccount.model
  ): Promise<RedditChannelCapability> {
    // `?? ''` before normalizeUsername, which dereferences its argument: this
    // is reachable from a query string, so a missing param must return the
    // empty record rather than a TypeError.
    const username = normalizeUsername('reddit', subreddit ?? '');
    if (!username) return {};
    // One org can monitor the same subreddit from several projects (a row per
    // EngageConfig) and every one of them carries the same observation, so the
    // freshest row is enough — no need to materialize the rest.
    const row = await client.engageTrackedAccount.findFirst(
      {
      where: { organizationId, platform: 'reddit', username },
      select: { metadata: true },
      orderBy: { updatedAt: 'desc' },
      }
    );
    return row ? readRedditCapability(row.metadata) : {};
  }

  /**
   * Fold one observation of r/<subreddit>'s posting rules into this org's rows.
   *
   * Multi-row, not single-row: one org can monitor the same subreddit from
   * several projects (a row per EngageConfig), and all of them should carry the
   * same observation. Per-row `update` rather than one `updateMany` because the
   * merge reads each row's existing metadata — see the inline note below.
   *
   * Zero matched rows is a normal no-op: this org does not monitor the
   * subreddit, and the capability record is a cache attached to a monitoring
   * relationship, not an entity of its own. Creating a row here to hold it
   * would silently add a scan target nobody asked for.
   */
  async recordRedditChannelCapability(
    organizationId: string,
    subreddit: string,
    patch: RedditChannelCapability
  ): Promise<{ updated: number }> {
    const username = normalizeUsername('reddit', subreddit);
    if (!username || isEmptyRedditCapability(patch)) return { updated: 0 };

    return sendTransaction(this._tx.model, async (tx) => {
      const rows = await tx.engageTrackedAccount.findMany({
        where: { organizationId, platform: 'reddit', username },
        select: { id: true, metadata: true },
        orderBy: { updatedAt: 'desc' },
      });
      if (!rows.length) return { updated: 0 };

      const observedAt = new Date().toISOString();
      const incoming = readRedditCapability(mergeRedditCapability({}, patch, observedAt)).flairs;
      const optionsRevision = redditFlairOptionsRevision(incoming?.map(({ label }) => label));
      const previous = rows.map(row => readRedditCapability(row.metadata).flairs).find(flairs => flairs !== undefined);
      const previousRevision = redditFlairOptionsRevision(previous?.map(({ label }) => label));

      // Every monitored row gets the same observation, retaining its other metadata.
      for (const row of rows) {
        await tx.engageTrackedAccount.update({
          where: { id: row.id },
          data: { metadata: mergeRedditCapability(row.metadata, patch, observedAt) as Prisma.InputJsonValue },
        });
      }
      if (optionsRevision && optionsRevision !== previousRevision) {
        await this.restageRedditPlanDrafts(tx, organizationId, username, optionsRevision, observedAt);
      }
      return { updated: rows.length };
    });
  }

  private async restageRedditPlanDrafts(
    tx: Prisma.TransactionClient,
    organizationId: string,
    subreddit: string,
    optionsRevision: string,
    observedAt: string
  ) {
    const scope = { ...unresolvedRedditPostWhere(organizationId), state: State.DRAFT };
    const roots = await tx.post.findMany({
      where: {
        ...scope,
        operationPlanId: { not: null },
        projectId: { not: null },
        parentPostId: null,
        OR: [
          { settings: { contains: '"flairRequired":true' } },
          { settings: { contains: '"is_flair_required":true' } },
        ],
      },
      select: { id: true, group: true, operationPlanId: true, projectId: true, settings: true },
      orderBy: { id: 'asc' },
    });
    const restage = (settings: string | null) =>
      restageRedditFlairAfterCatalogChange(settings, subreddit, optionsRevision, observedAt);

    for (const root of roots) {
      if (!restage(root.settings)) continue;
      const thread = await tx.post.findMany({
        where: { organizationId, group: root.group, deletedAt: null },
        select: {
          id: true, group: true, operationPlanId: true, projectId: true, settings: true, updatedAt: true,
          state: true, providerIdentifier: true, sendIntentId: true, claimedAt: true, releaseId: true, releaseURL: true,
        },
        orderBy: { id: 'asc' },
      });
      if (!thread.some(row => row.id === root.id) || thread.some(row =>
        row.state !== State.DRAFT || row.providerIdentifier !== 'reddit' ||
        row.operationPlanId !== root.operationPlanId || row.projectId !== root.projectId ||
        row.sendIntentId || row.claimedAt || row.releaseId || row.releaseURL
      )) continue;
      const changes = thread.map(row => ({ row, settings: restage(row.settings) }));
      if (changes.some(change => change.settings === undefined)) continue;
      for (const { row, settings } of changes) {
        const applied = await tx.post.updateMany({
          where: {
            ...scope, id: row.id, group: row.group, operationPlanId: row.operationPlanId,
            projectId: row.projectId, settings: row.settings, updatedAt: row.updatedAt,
          },
          data: { settings, contentRevision: { increment: 1 } },
        });
        if (applied.count !== 1) throw new ConflictException('REDDIT_TARGET_CHANGED');
      }
    }
  }

  /**
   * A channel-scope row owned by this org, or 404. The platform predicate keeps
   * the channel routes from reaching an author target that happens to share an
   * id — they address disjoint subsets of one table now.
   */
  private async _findChannelOr404(organizationId: string, id: string) {
    const row = await this._trackedAccount.model.engageTrackedAccount.findFirst(
      {
      where: {
        id,
        organizationId,
        platform: { in: [...CHANNEL_SCOPE_PLATFORMS] },
      },
      }
    );
    if (!row) throw new NotFoundException('Channel not found');
    return row;
  }

  // ─── Tracked Accounts ─────────────────────────────────────────────────────

  async addTrackedAccount(
    configId: string,
    organizationId: string,
    dto: AddTrackedAccountDto
  ) {
    // Same write boundary as addMonitoredChannel — it rejects the wrong door
    // (a reddit "tracked account" used to be storable and was then scanned as
    // /r/<username>) and rejects a key that could shape the `from:<username>`
    // X query. The NORMALIZED key is what gets STORED: it is the scan-unit key,
    // and `getOrgContextsForUnit` matches it with `equals … insensitive`, which
    // bridges case but not a stray `@` or `u/` — so a raw `@Alice` would be
    // scanned and then fan out to zero subscribers.
    const { platform, username } = buildScanTargetKey(
      dto.platform ?? 'x',
      dto.username,
      'tracked'
    );
    // Unique violation on (configId, platform, username) → 409.
    const created = await this._createOrConflict(
      `Account "${dto.username}"`,
      () =>
      this._trackedAccount.model.engageTrackedAccount.create({
        data: {
          configId,
          organizationId,
          platform,
          username,
          ...(dto.picture && { picture: dto.picture }),
          ...(dto.categoryLabel && { categoryLabel: dto.categoryLabel }),
          ...(dto.enabled !== undefined && { enabled: dto.enabled }),
        },
      })
    );
    // A tracked account is its own scan unit — same fast lane as a keyword.
    if (dto.enabled ?? true) await markEngageScanWork(organizationId);
    return created;
  }

  async listTrackedAccounts(
    organizationId: string,
    projectId: string | null = null
  ) {
    return this._trackedAccount.model.engageTrackedAccount.findMany({
      where: {
        organizationId,
        config: { projectId },
        // Channel-scope rows share this table but belong to the
        // /engage/monitored-channels contract — see listMonitoredChannels.
        platform: { notIn: [...CHANNEL_SCOPE_PLATFORMS] },
      },
      orderBy: { createdAt: 'asc' },
    });
  }

  async updateTrackedAccount(
    organizationId: string,
    id: string,
    dto: UpdateTrackedAccountDto
  ) {
    const account =
      await this._trackedAccount.model.engageTrackedAccount.findFirst({
        where: {
          id,
          organizationId,
          platform: { notIn: [...CHANNEL_SCOPE_PLATFORMS] },
        },
      });
    if (!account) throw new NotFoundException('Tracked account not found');
    return this._trackedAccount.model.engageTrackedAccount.update({
      where: { id },
      data: {
        ...(dto.enabled !== undefined && { enabled: dto.enabled }),
        ...(dto.picture !== undefined && { picture: dto.picture }),
        ...(dto.categoryLabel !== undefined && {
          categoryLabel: dto.categoryLabel,
        }),
      },
    });
  }

  async removeTrackedAccount(organizationId: string, id: string) {
    const account =
      await this._trackedAccount.model.engageTrackedAccount.findFirst({
        where: {
          id,
          organizationId,
          platform: { notIn: [...CHANNEL_SCOPE_PLATFORMS] },
        },
      });
    if (!account) throw new NotFoundException('Tracked account not found');
    return this._trackedAccount.model.engageTrackedAccount.delete({
      where: { id },
    });
  }

  // ─── Reply Accounts ───────────────────────────────────────────────────────

  /**
   * Connected accounts that Engage may reply AS, for one project.
   *
   * Platform-scoped rather than X-only: `engageEnabled` is a per-(integration,
   * project) fact, so it lives on IntegrationProject — the join table that IS
   * that grain. Its default is TRUE (opt-out), which is why an org that never
   * configured anything still sees every connected account as selectable.
   *
   * Only platforms whose replies go out through a CONNECTED ACCOUNT belong here.
   * Extension-published replies (Reddit and friends) use the browser's own
   * session — nothing picks an account for them, so their policy is
   * per-platform, in EngageConfig.replyPolicies.
   */
  async listReplyAccountIntegrations(
    organizationId: string,
    projectId: string | null = null,
    platforms: readonly string[] = ['x'],
    controlled = false
  ) {
    const integrations = await this._integration.model.integration.findMany({
      where: {
        organizationId,
        providerIdentifier: { in: [...platforms] },
        deletedAt: null,
        ...(!controlled ? { disabled: false } : {}),
        type: 'social',
      },
      // Controlled candidates report actual project authorization. Legacy X
      // settings retain their historical absent-binding default.
      include: {
        ...(projectId
          ? {
              integrationProjects: {
                where: { projectId, organizationId },
                select: { engageEnabled: true, disabled: true },
              },
            }
          : {}),
      },
      orderBy: { createdAt: 'asc' },
    });
    return integrations.map(({ integrationProjects, ...integration }: any) => ({
      ...publicIntegration(integration),
      engageEnabled: controlled
        ? !!projectId && integrationProjects?.[0]?.engageEnabled === true
        : integrationProjects?.[0]?.engageEnabled ?? true,
      ...(controlled ? {
        projectAssigned: !!projectId && !!integrationProjects?.[0],
        projectDisabled: integrationProjects?.[0]?.disabled ?? null,
        action: 'REPLY',
        blockCode: !projectId ? 'SEND_PROJECT_REQUIRED'
          : !integrationProjects?.[0] || integrationProjects[0].disabled ? 'ACCOUNT_NOT_ASSIGNED'
          : integration.disabled || integration.inBetweenSteps ? 'ACCOUNT_DISABLED'
          : !integrationProjects[0].engageEnabled ? 'REPLY_ACCOUNT_DISABLED'
          : !integration.internalId || !integration.identityNamespace || integration.identityNamespace === 'legacy'
          ? 'ACCOUNT_IDENTITY_UNRESOLVED' : null,
      } : {}),
    }));
  }

  /**
   * Create or update the project-level Engage reply setting for an account.
   */
  async upsertReplyAccount(
    organizationId: string,
    integrationId: string,
    dto: UpdateReplyAccountDto
  ) {
    if (!dto.projectId) {
      throw new BadRequestException(
        'A projectId is required: Engage reply participation is per-project'
      );
    }

    const integration = await this._integration.model.integration.findFirst({
      where: { id: integrationId, organizationId, deletedAt: null },
      select: { id: true },
    });
    if (!integration) throw new NotFoundException('Integration not found');

    const replyAccount =
      await this._integrationProject.model.integrationProject.upsert({
        where: {
          integrationId_projectId: {
            integrationId,
            projectId: dto.projectId,
          },
        },
        create: {
          integrationId,
          projectId: dto.projectId,
          organizationId,
          ...(dto.engageEnabled === undefined
            ? {}
            : { engageEnabled: dto.engageEnabled }),
        },
        update: {
          organizationId,
          ...(dto.engageEnabled === undefined
            ? {}
            : { engageEnabled: dto.engageEnabled }),
        },
        select: { engageEnabled: true },
      });

    return {
      integrationId,
      projectId: dto.projectId,
      engageEnabled: replyAccount.engageEnabled,
    };
  }

  // ─── Opportunities ────────────────────────────────────────────────────────

  // Flatten a per-org state row + its global opportunity into the legacy
  // EngageOpportunity response shape the API/frontend expect. `id` remains the
  // global opportunity id for read compatibility; `stateId` is the mutation id.
  //
  // Fields are listed explicitly (not via `...opportunity`) so the compiler
  // catches any future schema migration that accidentally moves a score field
  // to the wrong table — the global/per-org boundary is enforced at the type
  // level by naming each field's source.
  private _merge<
    T extends {
      id: string;
      projectId: string | null;
      status: EngageOpportunityStatus;
      bookmarked: boolean;
      score: number;
      scoreKeyword: number;
      scoreTracked: number;
      matchedKeywords: string[];
      createdAt: Date;
      opportunity: EngageOpportunity;
    }
  >(state: T) {
    const {
      opportunity,
      status,
      bookmarked,
      score,
      scoreKeyword,
      scoreTracked,
      matchedKeywords,
      createdAt,
    } = state;
    return {
      // ── Global fields (EngageOpportunity) ──────────────────────────────────
      id: opportunity.id,
      // Reply mutations address this per-project state id. The global
      // opportunity id remains available as `id` for legacy read-only callers.
      stateId: state.id,
      projectId: state.projectId,
      platform: opportunity.platform,
      externalPostId: opportunity.externalPostId,
      externalPostUrl: opportunity.externalPostUrl,
      channelId: opportunity.channelId,
      channelName: opportunity.channelName,
      channelFollowers: opportunity.channelFollowers,
      authorUsername: opportunity.authorUsername,
      authorDisplayName: opportunity.authorDisplayName,
      authorFollowers: opportunity.authorFollowers,
      authorAvatarUrl: opportunity.authorAvatarUrl,
      title: opportunity.title,
      postContent: opportunity.postContent,
      postPublishedAt: opportunity.postPublishedAt,
      // Objective scores — identical across all orgs
      scoreHeat: opportunity.scoreHeat,
      scoreAuthority: opportunity.scoreAuthority,
      scoreRecency: opportunity.scoreRecency,
      intentTags: opportunity.intentTags,
      primaryIntent: opportunity.primaryIntent,
      intentScore: opportunity.intentScore,
      metricLikes: opportunity.metricLikes,
      metricReplies: opportunity.metricReplies,
      metricRetweets: opportunity.metricRetweets,
      metricQuotes: opportunity.metricQuotes,
      metricBookmarks: opportunity.metricBookmarks,
      metricViews: opportunity.metricViews,
      metricShares: opportunity.metricShares,
      metricSaves: opportunity.metricSaves,
      metricScore: opportunity.metricScore,
      metricUpvoteRatio: opportunity.metricUpvoteRatio,
      metricComments: opportunity.metricComments,
      // rawData (full platform JSON payload) is intentionally NOT exposed:
      // returning it per item bloats every _merge-based response (notably the
      // paginated opportunities list) — the server-side X adapter archives a
      // whole tweet payload in there. What a client actually needs is derived
      // out of it explicitly instead: the attachment URLs, which the body
      // cannot carry because postContent strips X's t.co media placeholder,
      // and whether postContent is an X Article's preview text rather than a
      // full tweet body. Free of extra DB cost — the row is already loaded
      // via `include: { opportunity: true }`.
      mediaUrls: opportunityMediaUrls(opportunity.rawData),
      contentType: opportunityContentType(opportunity.rawData),
      // Per-org createdAt (when this org first saw the opportunity).
      createdAt,
      updatedAt: opportunity.updatedAt,
      deletedAt: opportunity.deletedAt,
      // Returned so the feed can say WHY a post it is still showing never gets
      // an automatic reply. The row deliberately stays visible (that is the
      // whole difference from deletedAt — see the column's note in schema.prisma),
      // and without this the card would look identical to one that is simply
      // waiting its turn.
      repliesDisabledAt: opportunity.repliesDisabledAt,
      // ── Per-org fields (EngageOpportunityState) ───────────────────────────
      status,
      bookmarked,
      score,
      scoreKeyword,
      scoreTracked,
      matchedKeywords,
    };
  }

  // Shared by listOpportunities/locateOpportunity so their postPublishedAt
  // window can't drift out of sync. Two independent ways to set the lower
  // bound: the `date` calendar preset (today/week, UTC day/isoWeek start), or
  // an exact `startDate` instant, which takes priority if both are given —
  // callers doing a rolling window (e.g. "last 24h") need hour precision that
  // `date` can't express. `endDate` is the exact upper-bound instant, applied
  // as-is with no rounding: pass a full timestamp for a precise cutoff, or a
  // bare date for its UTC midnight.
  private _postPublishedAtFilter(dto: {
    date?: 'today' | 'week';
    startDate?: string;
    endDate?: string;
  }): Prisma.DateTimeFilter | undefined {
    const filter: Prisma.DateTimeFilter = {};
    if (dto.startDate) {
      filter.gte = dayjs.utc(dto.startDate).toDate();
    } else if (dto.date === 'today') {
      filter.gte = dayjs.utc().startOf('day').toDate();
    } else if (dto.date === 'week') {
      filter.gte = dayjs.utc().startOf('isoWeek').toDate();
    }
    if (dto.endDate) {
      filter.lte = dayjs.utc(dto.endDate).toDate();
    }
    return Object.keys(filter).length ? filter : undefined;
  }

  // Single source of truth for the /opportunities where-clause, shared by
  // listOpportunities / locateOpportunity / countOpportunities and the counts
  // rollups so their scoping can't drift. Filters absent from the caller's dto
  // (e.g. `status`/`platform` on the counts-summary contract) are simply not
  // applied. The nested opportunity filter is returned separately: call sites
  // injecting `platform` must spread `oppFilter` — spreading `where.opportunity`
  // would widen to the field's declared union type (EngageOpportunityWhereInput
  // | EngageOpportunityScalarRelationFilter) and no longer accept `platform`.
  /**
   * Projects whose EngageConfig opts into unattended replying, with the mode.
   * The switch lives on EngageConfig (per project = the granularity an operation
   * plan works at). Per-PLATFORM refinements live in EngageConfig.replyPolicies.
   *
   * `enabled` is required too: a project whose Engage is switched off must not
   * keep replying just because a mode was left set.
   */
  /**
   * Projects whose managed replies are actually driveable right now.
   *
   * The switch chain, top down (docs/automation-api.md): the Automation master
   * switch, then the managed-replies feature switch (`autoReplyEnabled`).
   * `enabled` remains the Engage feature's own switch (it also gates scanning).
   * The per-platform level is applied by the caller, which reads
   * `replyPolicies[platform].autoReplyEnabled`.
   *
   * Filtering here rather than in the driver keeps a switched-off project out of
   * the result set entirely, so no budget lookup or pacing query is spent on it.
   */
  async getAutoReplyConfigs(organizationId: string) {
    const rows = await this._config.model.engageConfig.findMany({
      // Only the real columns are filtered in SQL; the switch chain lives in
      // `metadata` and is applied in code below.
      //
      // A JSON path filter could express it, but keeping it in code means the
      // driver's gate and every other read share one implementation of the
      // defaults — and it costs nothing here, where the row count is "projects
      // in this org", not "opportunities".
      where: { organizationId, enabled: true, projectId: { not: null } },
      select: { id: true, projectId: true, metadata: true },
    });

    return rows
      .map((row) => ({ row, meta: readEngageConfigMetadata(row) }))
      // Master switch AND the managed-replies feature switch. The per-platform
      // level is applied by the caller against replyPolicies[platform].
      .filter(({ meta }) => isRepliesActive(meta))
      .map(({ row, meta }) => ({
        id: row.id,
        projectId: row.projectId,
        replyPolicies: meta.replyPolicies,
      }));
  }

  /**
   * LEASE + return this org's queued engage replies for one platform.
   *
   * The same claim `claimDueExtensionPublishPosts` performs for scheduled posts,
   * applied to replies — deliberately the same three steps, on the same two
   * columns, with the same release semantics:
   *   1. pick QUEUE replies without an outstanding claim (releaseId null);
   *   2. stamp our leaseToken and claimedAt using the same predicate;
   *   3. read back only the rows carrying our token.
   *
   * A successful reply backfills PUBLISHED. An unresolved claim stays attached
   * until it is settled or released by the existing stop-evidence flow.
   *
   * **`state: QUEUE` is what separates an automated reply from a human's draft.**
   * `POST /opportunities/:id/save-draft` writes DRAFT and the unattended driver
   * writes QUEUE; nothing else distinguishes them, and both produce an
   * `EngageSentReply` over a `Post`. A DRAFT is something a person is still
   * deciding about — it is theirs to send, and it must never be picked up here.
   */
  async claimDueEngageReplies(
    organizationId: string,
    projectId: string,
    platform: string,
    opts: {
      limit: number;
      leaseToken: string;
      now: Date;
      /**
       * Channels that have already had their allowance today. A queued reply is
       * still a reply ARRIVING in that community, so the concentration cap has
       * to hold here too — otherwise a backlog delivers exactly the stack of
       * comments in one subreddit that the cap exists to prevent.
       */
      excludeChannelIds?: string[];
    },
    tx?: Prisma.TransactionClient,
    drainPostIds?: string[] | null
  ): Promise<{ id: string; projectId: string | null; opportunityId: string; platform: string; url: string; content: string }[]> {
    if (this._sendModes && !tx) {
      return sendTransaction(this._tx.model, async client => {
        const captured = await this._sendModes!.autonomousDrainPostIdsIn(client, organizationId);
        return this.claimDueEngageReplies(organizationId, projectId, platform, opts, client, captured);
      });
    }
    if (opts.limit <= 0) return [];

    const dispatch = legacyBrowserDispatchWhere();
    const availablePost: Prisma.PostWhereInput = {
      ...dispatch,
      state: 'QUEUE',
      deletedAt: null,
      releaseURL: null,
      releaseId: null,
      publishDate: { lte: opts.now },
      AND: [
        ...dispatch.AND,
        { OR: [{ publishMethod: null }, { publishMethod: 'EXTENSION' }] },
      ],
    };
    const dueWhere: Prisma.EngageSentReplyWhereInput = {
      organizationId,
      // Scoped to ONE project, because the caller's gates are: the local-time
      // window and the minimum gap are per (project, platform), and a claim that
      // spanned projects would be answering for gates it never checked.
      projectId,
      // An opportunity with no address cannot be replied to, and re-offering it
      // is not harmless: the claim succeeds, the extension fails at the poster,
      // the record stays QUEUE, and the next lease cycle offers it again — the
      // loop behind EngageOpportunity 8007f51d. Excluded here rather than left
      // to the executor so the row simply stops being handed out; repairing its
      // address (admin URL repair) puts it straight back in the queue.
      //
      // `deletedAt` is the same loop with a different cause — the address is
      // fine, the POST behind it is gone (deleted, removed, author suspended) —
      // and it needs the same exclusion. pickAutoReplyCandidates has always
      // filtered on it, so a retired opportunity stopped producing NEW drafts;
      // the one already sitting in QUEUE went on being claimed forever, which
      // is what users saw as the same four dead posts retried across days.
      //
      // This is a GUARDRAIL, not the mechanism: markOpportunityTargetGone also
      // closes those queued replies outright. Without the filter, though, any
      // reply that gets stamped by some other route — the admin sweep, a
      // partial failure — would keep looping.
      // `repliesDisabledAt` is the third cause with the same shape: the address
      // resolves and the post is alive, but the platform does not accept
      // replies on it (comments turned off, thread locked, responses closed).
      // Same guardrail role as `deletedAt` above — markOpportunityRepliesDisabled
      // already closes the queued replies, this stops any that some other route
      // leaves behind from being handed out forever.
      opportunity: {
        platform,
        externalPostUrl: { not: '' },
        deletedAt: null,
        repliesDisabledAt: null,
        ...(opts.excludeChannelIds?.length && {
          channelId: { notIn: opts.excludeChannelIds },
        }),
      },
      post: {
        ...availablePost,
        ...(drainPostIds ? { id: { in: drainPostIds } } : {}),
      },
    };

    const candidates = await (tx?.engageSentReply ?? this._sentReply.model.engageSentReply).findMany({
      where: dueWhere,
      // Keep existing pacing order for safely released replies. Never-claimed
      // rows go first, followed by the least recently attempted reply.
      orderBy: [
        { post: { claimedAt: { sort: 'asc', nulls: 'first' } } },
        { createdAt: 'asc' },
      ],
      take: opts.limit,
      select: { postId: true },
    });
    const postIds = candidates.map((c) => c.postId);
    if (!postIds.length) return [];

    await (tx?.post ?? this._post.model.post).updateMany({
      // Re-check availability at write time: a concurrent claim of the same
      // candidate loses the race for that row, where the guard is a no-op.
      where: { ...availablePost, organizationId, id: { in: postIds } },
      data: { releaseId: opts.leaseToken, claimedAt: opts.now },
    });

    const won = await (tx?.engageSentReply ?? this._sentReply.model.engageSentReply).findMany({
      where: { postId: { in: postIds }, post: { releaseId: opts.leaseToken } },
      orderBy: { createdAt: 'asc' },
      select: {
        id: true,
        projectId: true,
        opportunity: { select: { id: true, platform: true, externalPostUrl: true } },
        post: { select: { content: true } },
      },
    });

    return won.map((row) => ({
      id: row.id,
      projectId: row.projectId,
      opportunityId: row.opportunity.id,
      platform: row.opportunity.platform,
      url: row.opportunity.externalPostUrl || '',
      content: row.post.content,
    }));
  }

  /**
   * Opportunities this project could auto-reply to, best first.
   *
   * Only `NEW` rows qualify — every other status means the opportunity is spoken
   * for (REPLIED / SCHEDULED / AUTO_QUEUED) or deliberately out (DISMISSED /
   * EXPIRED). `isCurrentlyMatched` drops rows whose keywords were since edited or
   * disabled, so a plan never replies through a keyword its owner removed.
   *
   * Rows that already carry an EngageSentReply for this (org, project) are
   * excluded: one of those is a saved DRAFT awaiting review, and drafting it a
   * second time would both double-charge and put two replies in front of the
   * user for the same post.
   *
   * `keywords` narrows to a specific keyword's quota (the per-keyword targets a
   * plan sets); omit it to draw from the whole matched pool.
   */
  async pickAutoReplyCandidates(
    organizationId: string,
    projectId: string,
    platform: string,
    opts: {
      limit: number;
      keywords?: string[];
      minScore?: number;
      /**
       * Channels (subreddits…) that have already had their allowance today.
       * Excluded HERE rather than after the pick, for the same reason the dead
       * addresses above are: this is where the money goes, and a candidate we
       * would refuse to send is a draft we must not pay to write.
       */
      excludeChannelIds?: string[];
    }
  ) {
    if (opts.limit <= 0) return [];
    return this._oppState.model.engageOpportunityState.findMany({
      where: {
        organizationId,
        projectId,
        status: 'NEW',
        isCurrentlyMatched: true,
        ...(opts.minScore !== undefined && { score: { gte: opts.minScore } }),
        ...(opts.keywords?.length && {
          matchedKeywords: { hasSome: opts.keywords },
        }),
        opportunity: {
          deletedAt: null,
          // A post whose replies the platform has turned off, for the same
          // reason the empty address below is excluded here rather than at send
          // time: drafting is where the money goes. Without this, every poll
          // pays an LLM to write a reply into a box that does not exist, and
          // the only thing that learns anything is the failed attempt.
          //
          // Cross-org by design. The write is on the shared opportunity row, so
          // one org's poster discovering that comments are off spares every
          // other org the same wasted generation.
          repliesDisabledAt: null,
          platform,
          // Drafting is where the money is spent, so an address that cannot be
          // replied to has to be excluded HERE, not at send time — otherwise
          // every poll pays an LLM to write a reply that the poster can only
          // refuse. Empty addresses used to reach ingest from LinkedIn's SDUI
          // search layout; they are now dropped on the way in as well.
          externalPostUrl: { not: '' },
          // No reply record for THIS project yet (another project replying to the
          // same global post is fine — state is per-org/project).
          sentReplies: { none: { organizationId, projectId } },
          ...(opts.excludeChannelIds?.length && {
            channelId: { notIn: opts.excludeChannelIds },
          }),
        },
      },
      // Score first; same-score ties go to the freshest underlying post — a
      // reply reads more natural on a conversation that just happened than one
      // that's been sitting in our queue a while. `postPublishedAt` (the post's
      // own timestamp) rather than `createdAt` (when WE scanned it in) is the
      // field that actually means "how recent" from a reader's perspective —
      // the two can diverge by hours if the scan cadence lags.
      orderBy: [
        { score: 'desc' },
        { opportunity: { postPublishedAt: 'desc' } },
      ],
      take: opts.limit,
      select: {
        id: true,
        opportunityId: true,
        score: true,
        matchedKeywords: true,
      },
    });
  }

  /**
   * How many replies are already generated and sitting in `QUEUE` for this
   * (project, platform) — read-only, unlike {@link claimDueEngageReplies},
   * which leases what it finds. Counts a currently-leased row too: it is still
   * "in the queue" from an operator's point of view, just mid-attempt.
   */
  async countQueuedEngageReplies(
    organizationId: string,
    projectId: string,
    platform: string
  ): Promise<number> {
    return this._sentReply.model.engageSentReply.count({
      where: {
        organizationId,
        projectId,
        opportunity: { platform },
        post: { state: 'QUEUE', deletedAt: null, releaseURL: null },
      },
    });
  }

  /**
   * How many opportunities could still become a queued reply — the read-only
   * count behind {@link pickAutoReplyCandidates}'s same where-clause, so a
   * status check and the actual pick can never disagree about what "eligible"
   * means.
   */
  async countEligibleOpportunities(
    organizationId: string,
    projectId: string,
    platform: string,
    opts: { minScore?: number; keywords?: string[] } = {}
  ): Promise<number> {
    return this._oppState.model.engageOpportunityState.count({
      where: {
        organizationId,
        projectId,
        status: 'NEW',
        isCurrentlyMatched: true,
        ...(opts.minScore !== undefined && { score: { gte: opts.minScore } }),
        // The plan's per-keyword budget, exactly as pickAutoReplyCandidates
        // applies it. Leaving it out is what let this report 134 eligible while
        // the pick handed out nothing for two days: the overview and the gate
        // disagreed, and the overview was the one being believed.
        //
        // Absent/empty means the caller has no keyword budget to apply (no
        // active plan), which is also when the pick runs unfiltered — so the
        // two stay in step in both directions.
        ...(opts.keywords?.length && {
          matchedKeywords: { hasSome: opts.keywords },
        }),
        opportunity: {
          deletedAt: null,
          // Mirrors pickAutoReplyCandidates — see the note on the disagreement
          // this pair exists to prevent, immediately below.
          repliesDisabledAt: null,
          platform,
          // Mirrors pickAutoReplyCandidates. Without it this reports work the
          // pick will never hand out, which is precisely the disagreement the
          // doc comment above promises cannot happen.
          externalPostUrl: { not: '' },
          sentReplies: { none: { organizationId, projectId } },
        },
      },
    });
  }

  /**
   * Reserve an auto-reply candidate before model generation. The conditional
   * update is the cross-worker claim: concurrent pollers may discover the same
   * NEW row, but only one can move it to AUTO_QUEUED and spend generation
   * credits on it.
   */
  async claimAutoReplyCandidate(
    organizationId: string,
    projectId: string,
    stateId: string
  ): Promise<boolean> {
    const updated =
      await this._oppState.model.engageOpportunityState.updateMany({
      where: { id: stateId, organizationId, projectId, status: 'NEW' },
      data: { status: 'AUTO_QUEUED' },
    });
    return updated.count === 1;
  }

  /** Release a failed auto-reply reservation so a later poll can retry it. */
  async releaseAutoReplyCandidate(
    organizationId: string,
    projectId: string,
    stateId: string
  ): Promise<void> {
    await this._oppState.model.engageOpportunityState.updateMany({
      where: { id: stateId, organizationId, projectId, status: 'AUTO_QUEUED' },
      data: { status: 'NEW' },
    });
  }

  /**
   * When this project last replied on this platform — the input to the driver's
   * human-like spacing. Without it a poll loop would empty a whole day's budget
   * into one burst the moment the active window opened, which is exactly the
   * behaviour that gets an account rate-limited.
   *
   * "Last replied" is the later of TWO timestamps, and reading only the first
   * is a bug that has already reached production:
   *
   *  - `createdAt` — when the draft was generated. Written once, by the drafting
   *    path only.
   *  - `post.claimedAt` — when the draft was HANDED TO THE EXTENSION to send
   *    (claimDueEngageReplies stamps it, same column the publish lease uses).
   *
   * A poll that hands out an ALREADY-QUEUED draft creates no row, so it moves
   * `createdAt` not at all. Against `createdAt` alone the gate therefore opens
   * once — when the newest draft ages past the interval — and never closes
   * again: every subsequent poll sees an even older timestamp and hands out one
   * more reply, so a backlog drains at the extension's poll rate (one per five
   * minutes) no matter what interval the project configured. Observed live as
   * three Reddit replies inside thirteen minutes against a 4-6 hour setting.
   *
   * Taking the later of the two makes every hand-out — fresh draft or queued
   * one — advance the clock, which is what the gate was always meant to measure.
   */
  async getLastSentReplyAt(
    organizationId: string,
    projectId: string,
    platform: string
  ): Promise<Date | null> {
    // Platform lives on the opportunity, not the reply row — same join the
    // daily-target counts use.
    const where = { organizationId, projectId, opportunity: { platform } };
    const [lastDrafted, lastHandedOut] = await Promise.all([
      this._sentReply.model.engageSentReply.findFirst({
        where,
        orderBy: { createdAt: 'desc' },
        select: { createdAt: true },
      }),
      this._sentReply.model.engageSentReply.findFirst({
        where: { ...where, post: { claimedAt: { not: null } } },
        orderBy: { post: { claimedAt: 'desc' } },
        select: { post: { select: { claimedAt: true } } },
      }),
    ]);
    return laterOf(lastDrafted?.createdAt, lastHandedOut?.post?.claimedAt);
  }

  /**
   * The last time ANY track wrote to this platform for this ORG — a reply, or a
   * post the extension took to publish.
   *
   * Deliberately NOT scoped to a project, unlike {@link getLastSentReplyAt}.
   * A project is our concept; the throttle belongs to the platform ACCOUNT, and
   * two projects publishing to the same Hacker News login share one. Scoping
   * this by project would let N projects each spend the full floor.
   *
   * `claimedAt` is the post side's write moment: it is stamped when the
   * extension takes the post to publish, which is the instant the platform
   * actually sees traffic — `publishDate` is only when we intended to.
   */
  async getLastPlatformWriteAt(
    organizationId: string,
    platform: string
  ): Promise<Date | null> {
    const [lastReply, lastPost] = await Promise.all([
      // ENGAGE replies. Keyed through `opportunity.platform`, which is the true
      // platform, and gated on `claimedAt` — the moment the extension took the
      // reply to post it, i.e. when the account is actually touched.
      //
      // Deliberately NOT `createdAt`, unlike getLastSentReplyAt. Creating a
      // draft is an LLM call and a row insert; a human draft parked in Awaiting
      // Review may never be sent at all. Counting it would let one person
      // generating drafts hold back every project's replies on that platform.
      this._sentReply.model.engageSentReply.findFirst({
        where: {
          organizationId,
          opportunity: { platform },
          post: { claimedAt: { not: null } },
        },
        orderBy: { post: { claimedAt: 'desc' } },
        select: { post: { select: { claimedAt: true } } },
      }),
      // PUBLISHED posts, excluding engage's own rows — those are covered above,
      // by their true platform.
      //
      // The exclusion is load-bearing, not tidiness. Two reasons, and the
      // second outlives the first:
      //
      //   1. Rows written before upsertDraft was fixed carry
      //      `providerIdentifier: platform === 'x' ? 'x' : 'reddit'` — every
      //      non-X reply filed under reddit. Matching on that column without
      //      the filter counted an HN reply as a reddit write and starved the
      //      org's reddit replies for a full floor. The backfill in
      //      `fix-engage-post-provider-identifier.sql` repairs them, but this
      //      query must be correct against an un-migrated database too.
      //   2. Even with every row correct, an engage reply is already counted
      //      above by its true `opportunity.platform` — leaving it in here
      //      would just match the same hand-out twice.
      //
      // The platform match mirrors how the publish path resolves it
      // (posts.service.getDuePublishPosts): the column first, then the bound
      // integration for legacy rows that never had it written. Without the
      // second arm those rows publish through the extension while staying
      // invisible to this clock — the floor simply would not apply to them.
      this._post.model.post.findFirst({
        where: {
          organizationId,
          claimedAt: { not: null },
          deletedAt: null,
          source: { not: 'engage' },
          OR: [
            { providerIdentifier: platform },
            {
              providerIdentifier: null,
              integration: { providerIdentifier: platform },
            },
          ],
        },
        orderBy: { claimedAt: 'desc' },
        select: { claimedAt: true },
      }),
    ]);
    return laterOf(lastReply?.post?.claimedAt, lastPost?.claimedAt);
  }

  /**
   * The same lookup as {@link getLastSentReplyAt}, batched across every
   * platform a project has a reply policy for — one caller (the Automation
   * overview) needs it for N platforms at once, and N sequential calls would
   * cost N round trips for what is otherwise a handful of rows.
   *
   * Shares that method's definition of "last replied" deliberately: this feeds
   * the countdown the user reads ("next reply in 4h 56m"), and a countdown
   * computed from a different clock than the gate it is describing is worse
   * than none — it was reporting hours remaining while replies went out every
   * five minutes.
   */
  async getLastSentReplyAtByPlatform(
    organizationId: string,
    projectId: string,
    platforms: string[]
  ): Promise<Record<string, Date>> {
    if (!platforms.length) return {};
    const rows = await this._sentReply.model.engageSentReply.findMany({
      where: { organizationId, projectId, opportunity: { platform: { in: platforms } } },
      orderBy: { createdAt: 'desc' },
      select: {
        createdAt: true,
        post: { select: { claimedAt: true } },
        opportunity: { select: { platform: true } },
      },
    });
    const out: Record<string, Date> = {};
    // Row order can NOT be trusted to pick the winner here: rows are sorted by
    // createdAt, but an older draft handed out five minutes ago outranks a
    // newer one that has never left the queue. Every row is compared.
    for (const row of rows) {
      const platform = row.opportunity.platform;
      const rowLatest = laterOf(row.createdAt, row.post?.claimedAt);
      if (!rowLatest) continue;
      const current = out[platform];
      if (!current || rowLatest > current) out[platform] = rowLatest;
    }
    return out;
  }

  private _opportunityWhere(
    organizationId: string,
    dto: Omit<ListOpportunitiesDto, 'sortBy' | 'sortOrder' | 'page' | 'limit'>,
    minScore: number
  ): {
    where: Prisma.EngageOpportunityStateWhereInput;
    oppFilter: Prisma.EngageOpportunityWhereInput;
  } {
    const postPublishedAtFilter = this._postPublishedAtFilter(dto);

    // Identity filters are CASE-INSENSITIVE on both axes. The scan-target key is
    // stored normalized (lowercased) while EngageOpportunity.channelId /
    // authorUsername keep the platform's display casing — an exact match would
    // silently return nothing for every mixed-case subreddit or handle. Each
    // axis is its own OR set, so they are combined through AND rather than
    // sharing one `OR` key (which would make the two filters alternatives).
    const identityFilters: Prisma.EngageOpportunityWhereInput[] = [];
    if (dto.channels?.length) {
      identityFilters.push({
        OR: dto.channels.map((c) => ({
          channelId: { equals: c, mode: 'insensitive' as const },
        })),
      });
    }
    if (dto.authors?.length) {
      identityFilters.push({
        OR: dto.authors.map((a) => ({
          authorUsername: { equals: a, mode: 'insensitive' as const },
        })),
      });
    }

    // Global (EngageOpportunity) filters.
    const oppFilter: Prisma.EngageOpportunityWhereInput = {
      deletedAt: null,
      ...(dto.platform?.length && { platform: { in: dto.platform } }),
      ...(identityFilters.length && { AND: identityFilters }),
      ...(dto.intent?.length && { intentTags: { hasSome: dto.intent } }),
      ...(dto.minScoreHeat !== undefined && {
        scoreHeat: { gte: dto.minScoreHeat },
      }),
      ...(dto.minScoreAuthority !== undefined && {
        scoreAuthority: { gte: dto.minScoreAuthority },
      }),
      ...(postPublishedAtFilter && { postPublishedAt: postPublishedAtFilter }),
    };

    // State-table filters (per-org) + nested opportunity filters (global).
    const where: Prisma.EngageOpportunityStateWhereInput = {
      organizationId,
      projectId: dto.projectId ?? null,
      ...(dto.status?.length && { status: { in: dto.status } }),
      ...(dto.bookmarked !== undefined && { bookmarked: dto.bookmarked }),
      score: { gte: minScore },
      ...(dto.minScoreKeyword !== undefined && {
        scoreKeyword: { gte: dto.minScoreKeyword },
      }),
      // Keyword filter — exact match against this org's matchedKeywords. `keyword`
      // (single) and `keywords` (multi) union into one OR set (hasSome), so either
      // or both params work and a match on any listed keyword keeps the row.
      ...(() => {
        const set = [
          ...(dto.keyword ? [dto.keyword] : []),
          ...(dto.keywords ?? []),
        ];
        return set.length ? { matchedKeywords: { hasSome: set } } : {};
      })(),
      opportunity: oppFilter,
    };

    return { where, oppFilter };
  }

  private async _listMinScore(minScore: number | undefined): Promise<number> {
    return (
      minScore ??
      (await this._scanConfig?.getListDefaultMinScore()) ??
      resolveEngageListDefaultMinScore()
    );
  }

  async listOpportunities(organizationId: string, dto: ListOpportunitiesDto) {
    const page = dto.page ?? 1;
    const limit = dto.limit ?? 20;
    const offset = (page - 1) * limit;

    const { where } = this._opportunityWhere(
      organizationId,
      dto,
      await this._listMinScore(dto.minScore)
    );

    // Route sort field to the table that owns it.
    const stateSortFields = new Set(['score', 'scoreKeyword', 'scoreTracked']);
    const oppSortFields = new Set([
      'scoreHeat',
      'scoreAuthority',
      'scoreRecency',
      'postPublishedAt',
    ]);
    const sortBy =
      dto.sortBy &&
      (stateSortFields.has(dto.sortBy) || oppSortFields.has(dto.sortBy))
        ? dto.sortBy
        : 'score';
    const sortOrder = dto.sortOrder ?? 'desc';
    const primaryOrderBy = oppSortFields.has(sortBy)
      ? { opportunity: { [sortBy]: sortOrder } }
      : { [sortBy]: sortOrder };
    // Apply a stable tiebreaker so equal primary-sort values fall back to a
    // deterministic order: postPublishedAt-sorted lists break ties by highest
    // score, every other sort breaks ties by newest-published-first.
    const tiebreaker =
      sortBy === 'postPublishedAt'
        ? { score: 'desc' as const }
        : { opportunity: { postPublishedAt: 'desc' as const } };
    // Stable tiebreaker so `locateOpportunity` can reproduce the exact page
    // index for rows sharing the same primary + secondary sort values.
    // EngageOpportunityState has composite PK (organizationId+opportunityId),
    // so opportunityId is the per-org unique discriminator.
    const orderBy = [
      primaryOrderBy,
      tiebreaker,
      { opportunityId: 'desc' as const },
    ];

    const [rows, total] = await Promise.all([
      this._oppState.model.engageOpportunityState.findMany({
        where,
        include: { opportunity: true },
        orderBy,
        skip: offset,
        take: limit,
      }),
      this._oppState.model.engageOpportunityState.count({ where }),
    ]);

    // Both lookups below depend only on `rows`, not on each other, so fan them
    // out in one round trip.
    const oppIds = rows.map((r) => r.opportunity.id);
    // Subreddit avatars live on the scan target's metadata (`metadata.avatar`),
    // keyed by (platform=reddit, username). Only Reddit rows carry a channel
    // avatar; every other platform resolves to null. One bounded query for the
    // channels referenced by the current page.
    //
    // NORMALIZED on both sides: the target's `username` is stored normalized
    // (lowercased) while EngageOpportunity.channelId keeps Reddit's display
    // casing (`AskReddit`), so an as-is comparison would miss every subreddit
    // whose name is not already lowercase.
    const redditChannelIds = [
      ...new Set(
        rows
          .filter(
            (r) =>
              r.opportunity.platform === 'reddit' && r.opportunity.channelId
          )
          .map((r) =>
            normalizeUsername('reddit', r.opportunity.channelId as string)
          )
      ),
    ];

    const [replies, channels] = await Promise.all([
      oppIds.length
        ? this._sentReply.model.engageSentReply
            .findMany({
              // Read drafts for resuming editing, keeping their identity separate
              // from publication/link tracking below.
              where: {
                organizationId,
                projectId: dto.projectId ?? null,
                opportunityId: { in: oppIds },
                OR: [
                  // Platform removal never erases an existing publication/link.
                  { post: { state: { not: 'DRAFT' } } },
                  { removedAt: null, post: { state: 'DRAFT', deletedAt: null } },
                ],
              },
              orderBy: { createdAt: 'desc' },
              select: {
                id: true,
                opportunityId: true,
                createdAt: true,
                inputData: true,
                post: { select: { releaseURL: true, state: true } },
              },
            })
            .then((r) => r ?? [])
        : Promise.resolve([]),
      redditChannelIds.length
        ? this._trackedAccount.model.engageTrackedAccount
            .findMany({
              // The subreddit avatar is a global property of the subreddit, not
              // per-org, so match on (platform, username) only. Scoping by
              // organizationId would miss the avatar whenever this org's own
              // channel row lacks the cached metadata — e.g. the post surfaced via
              // keyword scan for a subreddit this org doesn't monitor but another
              // org does, or this org's row was added without the search metadata.
              where: {
                platform: 'reddit',
                username: { in: redditChannelIds },
              },
              select: { username: true, metadata: true },
            })
            .then((rows) =>
              rows.map((r) => ({ channelId: r.username, metadata: r.metadata }))
            )
        : Promise.resolve([]),
    ]);

    // The manual-reply link status lets the feed show "replied, link pending"
    // and offer a backfill. The latest reply per opportunity wins (per-post
    // tracking means an opportunity may have several replies). `replyLink` is
    // the stored Post.releaseURL (null = not yet submitted); `sentReplyId` is
    // what the backfill endpoint (PATCH /sent/:id/reply-url) needs.
    const latestByOpp = new Map<
      string,
      { id: string; replyLink: string | null }
    >();
    const draftByOpp = new Map<string, string>();
    const draftCopies = new Map<string, typeof replies>();
    for (const rep of replies) {
      if (rep.post?.state === 'DRAFT') {
        const copies = draftCopies.get(rep.opportunityId) ?? [];
        copies.push(rep);
        draftCopies.set(rep.opportunityId, copies);
        continue;
      }
      if (!latestByOpp.has(rep.opportunityId)) {
        latestByOpp.set(rep.opportunityId, {
          id: rep.id,
          replyLink: rep.post?.releaseURL ?? null,
        });
      }
    }

    for (const [opportunityId, copies] of draftCopies) {
      const latest = latestDraft(copies);
      if (latest) draftByOpp.set(opportunityId, latest.id);
    }
    const channelAvatarById = new Map<string, string | null>();
    for (const ch of channels) {
      const meta = ch.metadata as Record<string, unknown> | null;
      const avatar =
        meta && typeof meta === 'object' && typeof meta.avatar === 'string'
          ? (meta.avatar as string)
          : null;
      // Several orgs may track the same subreddit; keep the first non-null
      // avatar so a metadata-less row never clobbers a good one.
      if (avatar !== null || !channelAvatarById.has(ch.channelId)) {
        channelAvatarById.set(ch.channelId, avatar);
      }
    }
    // The map is keyed by the NORMALIZED target key (ch.channelId is the row's
    // `username`), so reads must normalize too — see redditChannelIds above.
    const avatarFor = (platform: string, channelId: string | null) =>
      platform === 'reddit' && channelId
        ? channelAvatarById.get(normalizeUsername('reddit', channelId)) ?? null
        : null;

    const items = rows.map((r) => {
      const merged = this._merge(r);
      const rep = latestByOpp.get(merged.id);
      return {
        ...merged,
        sentReplyId: rep?.id ?? null,
        draftReplyId: draftByOpp.get(merged.id) ?? null,
        replyLink: rep?.replyLink ?? null,
        channelAvatar: avatarFor(merged.platform, merged.channelId),
      };
    });

    return { items, total, page, limit };
  }

  // Rollup for the feed's tab/platform badges: total + byStatus + byPlatform in
  // one round trip, all computed under the SAME conditions (the /opportunities
  // filter contract minus `status`/`platform` — those are the breakdown axes
  // here, not filters; narrowing by them is what countOpportunities is for).
  // `status` lives on EngageOpportunityState itself, so it groups in one
  // query. `platform` lives on the joined EngageOpportunity, which Prisma's
  // groupBy can't traverse — one scoped count per platform stands in for that
  // breakdown, same pattern as getSentStats/getSentCounts below.
  async getOpportunityCountsSummary(
    organizationId: string,
    dto: OpportunityCountsSummaryDto
  ) {
    const minScore = await this._listMinScore(dto.minScore);
    // Every query gets an independently built where-tree: sharing one object
    // across the parallel counts lets anything that mutates its argument bleed
    // filters from one count into another (the exact bug the old structured-
    // Clone guard existed for).
    const build = () => this._opportunityWhere(organizationId, dto, minScore);

    const [total, statusGroups, platformCounts] = await Promise.all([
      this._oppState.model.engageOpportunityState.count({
        where: build().where,
      }),
      this._oppState.model.engageOpportunityState.groupBy({
        by: ['status'],
        where: build().where,
        _count: { _all: true },
      }),
      Promise.all(
        SCANNABLE_PLATFORMS.map((platform) => {
          const { where, oppFilter } = build();
          return this._oppState.model.engageOpportunityState.count({
            where: { ...where, opportunity: { ...oppFilter, platform } },
          });
        })
      ),
    ]);

    return {
      total,
      byStatus: this._zeroFilledByStatus(statusGroups),
      byPlatform: Object.fromEntries(
        SCANNABLE_PLATFORMS.map((p, i) => [p, platformCounts[i]])
      ) as Record<(typeof SCANNABLE_PLATFORMS)[number], number>,
    };
  }

  // Count under EXACTLY the /opportunities filter contract, via the same shared
  // where-builder as listOpportunities so the two can't drift. `total` honors
  // every filter (status/platform included) — it is the same number the list
  // returns. `byStatus` honors every filter EXCEPT `status` itself (status is
  // the breakdown axis; applying it would zero the very badges the breakdown
  // exists for), so per-status badges stay complete while platform/keywords/
  // date/etc. all narrow them. Sort/pagination fields on the dto are ignored —
  // they can't change a count.
  async countOpportunities(organizationId: string, dto: ListOpportunitiesDto) {
    const minScore = await this._listMinScore(dto.minScore);
    const [total, statusGroups] = await Promise.all([
      this._oppState.model.engageOpportunityState.count({
        where: this._opportunityWhere(organizationId, dto, minScore).where,
      }),
      this._oppState.model.engageOpportunityState.groupBy({
        by: ['status'],
        where: this._opportunityWhere(
          organizationId,
          { ...dto, status: undefined },
          minScore
        ).where,
        _count: { _all: true },
      }),
    ]);
    return { total, byStatus: this._zeroFilledByStatus(statusGroups) };
  }

  // All EngageOpportunityStatus keys present (0 when empty) so clients can
  // render fixed tab badges without existence checks.
  private _zeroFilledByStatus(
    statusGroups: Array<{
      status: EngageOpportunityStatus;
      _count: { _all: number };
    }>
  ): Record<EngageOpportunityStatus, number> {
    const byStatus = Object.fromEntries(
      Object.values(EngageOpportunityStatus).map((s) => [s, 0])
    ) as Record<EngageOpportunityStatus, number>;
    for (const g of statusGroups) byStatus[g.status] = g._count._all;
    return byStatus;
  }

  async locateOpportunity(organizationId: string, dto: LocateOpportunityDto) {
    const limit = dto.limit ?? 20;

    // Mirror the `where` from `listOpportunities` exactly (shared builder).
    const { where } = this._opportunityWhere(
      organizationId,
      dto,
      await this._listMinScore(dto.minScore)
    );

    const stateSortFields = new Set(['score', 'scoreKeyword', 'scoreTracked']);
    const oppSortFields = new Set([
      'scoreHeat',
      'scoreAuthority',
      'scoreRecency',
      'postPublishedAt',
    ]);
    const sortBy =
      dto.sortBy &&
      (stateSortFields.has(dto.sortBy) || oppSortFields.has(dto.sortBy))
        ? dto.sortBy
        : 'score';
    const sortOrder = dto.sortOrder ?? 'desc';
    const isOppField = oppSortFields.has(sortBy);

    // Find the target state row — must pass all the same filters as listOpportunities.
    // EngageOpportunityState uses a composite PK (organizationId + opportunityId), so
    // dto.opportunityId is the opportunityId.
    const target = await this._oppState.model.engageOpportunityState.findFirst({
      where: { ...where, opportunityId: dto.opportunityId },
    });

    if (!target) {
      const total = await this._oppState.model.engageOpportunityState.count({
        where,
      });
      return {
        found: false as const,
        page: null as number | null,
        position: null as number | null,
        total,
        limit,
        totalPages: Math.ceil(total / limit),
      };
    }

    // Tiebreaker mirrors listOpportunities: postPublishedAt sort → score desc,
    // else → postPublishedAt desc. `score` lives on the state row; `postPublishedAt`
    // lives on the linked opportunity.
    const tbField = sortBy === 'postPublishedAt' ? 'score' : 'postPublishedAt';
    const tbIsOppField = tbField === 'postPublishedAt';

    // Fetch the linked opportunity once, whenever the primary sort field or the
    // tiebreaker needs a value that lives there instead of on the state row.
    const opp =
      isOppField || tbIsOppField
        ? await this._opportunity.model.engageOpportunity.findFirst({
            where: { id: target.opportunityId },
            select: {
              scoreHeat: true,
              scoreAuthority: true,
              scoreRecency: true,
              postPublishedAt: true,
            },
          })
        : null;

    const sortValue = isOppField
      ? opp
        ? (opp as Record<string, unknown>)[sortBy]
        : null
      : (target as Record<string, unknown>)[sortBy];
    const tbValue = tbIsOppField
      ? opp
        ? (opp as Record<string, unknown>)[tbField]
        : null
      : (target as Record<string, unknown>)[tbField];

    const cmp = sortOrder === 'desc' ? ('gt' as const) : ('lt' as const);
    const baseOpp = (where.opportunity ??
      {}) as Prisma.EngageOpportunityWhereInput;

    // Merge a field condition into `base`, routing it onto the nested
    // `opportunity` relation when the field lives there instead of on the
    // state row — and preserving whatever `opportunity` filter is already on
    // `base` (e.g. the primary sort's own condition), rather than overwriting it.
    const withField = (
      base: Prisma.EngageOpportunityStateWhereInput,
      field: string,
      isOpp: boolean,
      condition: unknown
    ): Prisma.EngageOpportunityStateWhereInput =>
      isOpp
        ? {
            ...base,
            opportunity: {
              ...((base.opportunity as Prisma.EngageOpportunityWhereInput) ??
                baseOpp),
              [field]: condition,
            },
          }
        : { ...base, [field]: condition };

    // Build "strictly before" condition for the primary sort field.
    const precedingByValueWhere = withField(where, sortBy, isOppField, {
      [cmp]: sortValue,
    });

    // Equal primary value.
    const equalPrimaryWhere = withField(where, sortBy, isOppField, sortValue);

    // Stable 3rd tiebreaker: opportunityId desc (mirrors listOpportunities orderBy).
    const [precedingByValue, precedingByTie, precedingByOppId, total] =
      await Promise.all([
        this._oppState.model.engageOpportunityState.count({
          where: precedingByValueWhere,
        }),
        // Equal primary, strictly better tiebreaker (always desc).
        this._oppState.model.engageOpportunityState.count({
          where: withField(equalPrimaryWhere, tbField, tbIsOppField, {
            gt: tbValue,
          }),
        }),
        // Equal primary, equal tiebreaker, opportunityId comes before target (desc).
        this._oppState.model.engageOpportunityState.count({
          where: {
            ...withField(equalPrimaryWhere, tbField, tbIsOppField, tbValue),
            opportunityId: { gt: target.opportunityId },
          },
        }),
        this._oppState.model.engageOpportunityState.count({ where }),
      ]);

    const position = precedingByValue + precedingByTie + precedingByOppId + 1;
    const page = Math.ceil(position / limit);

    return {
      found: true as const,
      page,
      position,
      total,
      limit,
      totalPages: Math.ceil(total / limit),
    };
  }

  /**
   * Retire an opportunity whose post no longer exists on the platform.
   *
   * The failure this closes: the extension posts a QUEUE reply, the poster
   * opens the permalink and finds the post deleted, the reply fails, the record
   * stays QUEUE, {@link claimDueEngageReplies}'s lease expires, and the very
   * same reply is handed out again on the next poll. Nothing in that cycle
   * learns anything, so it repeats for as long as the row exists — the users
   * saw the same four dead posts retried across days.
   *
   * Two writes, and BOTH are needed:
   *
   *   1. `deletedAt` on the opportunity stops any FURTHER draft being generated
   *      against it (pickAutoReplyCandidates already filters on it) and, with
   *      the matching filter added to claimDueEngageReplies, stops the existing
   *      one being re-offered.
   *   2. The replies already parked against it move QUEUE → ERROR. Without this
   *      they would simply stop being handed out and sit in QUEUE forever,
   *      invisible to the queue counts and to whoever is wondering why a
   *      project's reply budget never drains.
   *
   * TWO checks, answering two different questions — conflating them was the
   * original bug here:
   *
   *   WHO may report — the caller must own a reply actually parked against this
   *     opportunity. `EngageOpportunity` is GLOBAL (one row shared by every org
   *     that scanned the same post), so without this any authenticated caller
   *     could speak about any post. No such reply, no write, 404.
   *
   *   WHETHER the report may act GLOBALLY — `confirmed`. Owning a parked reply
   *     establishes standing, not truth. The extension's own detector grades its
   *     evidence: an HTTP 404/410 is the platform stating the address does not
   *     resolve, true for every tenant; a text match is our inference, and page
   *     text cannot separate "deleted for everyone" from "invisible to THIS
   *     browser session" — a protected account, a private community, an author
   *     who blocked that one login. `deletedAt` has no un-retire path anywhere
   *     (verified: three writers touch this table, none clears it, and scan
   *     re-ingest omits the column), and every opportunity read filters on it,
   *     so an unconfirmed verdict acted on globally would delete a live post
   *     from every other tenant's Engage surface permanently.
   *
   * So `confirmed: false` closes only the caller's parked replies and leaves the
   * opportunity alone. That still ends the loop for the reporter — the replies
   * are closed, and `pickAutoReplyCandidates` will not draft another because it
   * excludes opportunities this project already has a reply against.
   *
   * Idempotent: a second confirmed report (two projects, one dead post) finds
   * the row already stamped and keeps the ORIGINAL timestamp.
   */
  async markOpportunityTargetGone(
    organizationId: string,
    opportunityId: string,
    reason: string,
    confirmed: boolean,
    now = new Date()
  ): Promise<{
    retired: boolean;
    repliesClosed: number;
    closedReplyIds: string[];
  }> {
    // The entitlement check AND the work list in one query: these are exactly
    // the replies that get closed below.
    const parked = await this._sentReply.model.engageSentReply.findMany({
      where: {
        organizationId,
        opportunityId,
        post: { state: 'QUEUE', deletedAt: null, releaseURL: null, sendIntentId: null, AND: [legacyExecutionWhere()] },
      },
      // `id` alongside `postId` so the caller can name the replies it just
      // closed — the notification layer keys on the reply, not the post.
      select: { id: true, postId: true },
    });
    if (!parked.length) {
      throw new NotFoundException(
        'No queued reply of yours is waiting on that opportunity'
      );
    }

    const error =
      `Target is gone: ${reason}`.slice(0, 400) +
      ' — the opportunity was retired, so this reply will not be retried.';

    // One transaction: an opportunity retired while its replies stayed QUEUE
    // would go on being claimed until the deletedAt filter caught it, and
    // replies closed against an opportunity that never got stamped would let
    // the next poll draft a fresh one for the same dead post.
    return this._tx.model.$transaction(async (tx) => {
      // The global write, and ONLY on platform-confirmed evidence — see the
      // doc comment. `deletedAt: null` in the where, not a blind update: a row
      // another org already retired keeps its ORIGINAL timestamp, which is when
      // the post was first observed gone rather than when the last report came.
      if (confirmed) {
        await tx.engageOpportunity.updateMany({
          where: { id: opportunityId, deletedAt: null },
          data: { deletedAt: now },
        });
      }
      // Scoped to THIS org's replies — writing into an organization that never
      // asked us to is not ours to do.
      //
      // NOTE the consequence, because it is not self-healing: once `deletedAt`
      // is stamped, `claimDueEngageReplies` filters the opportunity out for
      // EVERY org, so another org's parked reply is never handed out again and
      // that org can never make the report that would close it. Its row is left
      // QUEUE until the housekeeping shelf-life sweep closes it
      // (engage-housekeeping.activity.ts), which bounds the lifetime but
      // attributes the cause as "expired in queue".
      //
      // `releaseId` is cleared so no lease token is left pointing at a post that
      // will never be handed out again. `claimedAt` is deliberately NOT cleared:
      // it is not only a lease column. It is the sole reply-side input to
      // getLastPlatformWriteAt — "the moment the extension took the reply to
      // post it, i.e. when the account is actually touched" — which feeds the
      // platform write floor the auto-reply driver calls never negotiable.
      // Erasing it would rewind that clock to an older hand-out (or to null),
      // letting the next poll write to the same account inside the floor window,
      // which is the burst the floor exists to prevent. Nothing is left holding
      // the row either way: `state: 'ERROR'` already excludes it from
      // claimDueEngageReplies, whose where-clause requires `post.state: 'QUEUE'`.
      const closed = await tx.post.updateMany({
        where: { organizationId, sendIntentId: null, deletedAt: null, id: { in: parked.map((p) => p.postId) }, state: 'QUEUE', AND: [legacyExecutionWhere()] },
        data: { state: 'ERROR', error, releaseId: null },
      });
      // `retired` reports what actually happened, not what was asked for: an
      // unconfirmed report closes replies without retiring anything, and a
      // caller told otherwise would have no way to tell the two apart.
      //
      // `closedReplyIds` lists the replies this report was ABOUT, and is empty
      // when nothing moved. It is the parked set rather than the update's own
      // rows because updateMany returns a count, not ids; the two differ only
      // if a parked reply left QUEUE between the read above and this write,
      // which the caller (the extension reporting a target it just found dead)
      // has no way to produce. Consumers must treat it as best-effort.
      return {
        retired: confirmed,
        repliesClosed: closed.count,
        closedReplyIds: closed.count ? parked.map((p) => p.id) : [],
      };
    });
  }

  /**
   * Mark a post the PLATFORM itself refuses replies on, and close the caller's
   * replies parked against it.
   *
   * The failure this closes is the one target-gone does not: the post is alive,
   * its address resolves, and every read of the page succeeds — but the reply
   * box does not exist, because the author turned comments off, locked the
   * thread, or closed responses. Reported as an ordinary failure it looked like
   * markup drift worth retrying, so the same un-repliable post was drafted
   * against and handed out on every poll, each round paying for one LLM
   * generation to produce a reply nothing could accept.
   *
   * WHY THIS IS A GLOBAL WRITE, unlike an unconfirmed target-gone report.
   * "Comments are off on this post" is a property of the POST: every org that
   * scanned it sees the same closed box, so one org's poster discovering it
   * spares all the others the same wasted generation. Contrast the refusals
   * target-gone grades as unconfirmed — a protected account, a private
   * community, an author who blocked one login — which are true of a SESSION
   * and would be a lie if written globally.
   *
   * WHY NOT `deletedAt`, given both are written once and never cleared:
   * deletedAt is filtered by every engage read (the feed, keyword previews,
   * score stats, even the admin list), so a false positive would erase a
   * healthy post from every tenant's surface SILENTLY — nobody notices what is
   * missing. This column is filtered by the three automated-reply queries only,
   * so a false positive leaves the post on the feed where it can be seen,
   * acted on by hand, and reported. With six of the seven platform detectors
   * newly written, that difference is the point.
   *
   * The authorisation check is the same as target-gone's and for the same
   * reason: `EngageOpportunity` is shared across orgs, so the caller must own a
   * reply actually parked against this one. No such reply, no write, 404.
   *
   * Idempotent: a second report (two orgs, one closed post) finds the row
   * already stamped and keeps the ORIGINAL timestamp — when the closure was
   * first observed, not when the latest report arrived.
   */
  async markOpportunityRepliesDisabled(
    organizationId: string,
    opportunityId: string,
    reason: string,
    now = new Date()
  ): Promise<{
    marked: boolean;
    repliesClosed: number;
    closedReplyIds: string[];
  }> {
    // Entitlement check and work list in one query — exactly the replies closed
    // below, exactly as markOpportunityTargetGone does it.
    const parked = await this._sentReply.model.engageSentReply.findMany({
      where: {
        organizationId,
        opportunityId,
        post: { state: 'QUEUE', deletedAt: null, releaseURL: null, sendIntentId: null, AND: [legacyExecutionWhere()] },
      },
      // `id` for the same reason as target-gone: the caller notifies per reply.
      select: { id: true, postId: true },
    });
    if (!parked.length) {
      throw new NotFoundException(
        'No queued reply of yours is waiting on that opportunity'
      );
    }

    const error =
      `${REPLIES_DISABLED_ERROR_PREFIX}${reason}`.slice(0, 400) +
      ' — the post accepts no replies, so this one will not be retried.';

    // One transaction, for the same reason target-gone uses one: a stamped row
    // whose replies stayed QUEUE would go on being claimed until the filter
    // caught it, and replies closed against an unstamped row would let the next
    // poll draft a fresh one for the same closed post.
    return this._tx.model.$transaction(async (tx) => {
      // `repliesDisabledAt: null` in the where rather than a blind update, so a
      // row another org already stamped keeps its first-observed timestamp.
      const stamped = await tx.engageOpportunity.updateMany({
        where: { id: opportunityId, repliesDisabledAt: null },
        data: { repliesDisabledAt: now },
      });
      // Scoped to THIS org's replies. Other orgs' parked replies are left for
      // their own runners — but unlike the target-gone case, they are not
      // stranded by it: the filter added to claimDueEngageReplies stops the
      // hand-out, and the housekeeping shelf-life sweep closes the row.
      //
      // `releaseId` cleared so no lease token points at a post that will never
      // be handed out again; `claimedAt` deliberately preserved — it is the
      // sole reply-side input to getLastPlatformWriteAt, and rewinding it would
      // let the next poll write to the same account inside the pacing floor.
      const closed = await tx.post.updateMany({
        where: { organizationId, sendIntentId: null, deletedAt: null, id: { in: parked.map((p) => p.postId) }, state: 'QUEUE', AND: [legacyExecutionWhere()] },
        data: { state: 'ERROR', error, releaseId: null },
      });
      // Best-effort, with the same caveat as target-gone's: parked ids, not the
      // update's own rows, because updateMany answers with a count.
      return {
        marked: stamped.count > 0,
        repliesClosed: closed.count,
        closedReplyIds: closed.count ? parked.map((p) => p.id) : [],
      };
    });
  }

  /**
   * Close a reply whose send FIRED but could not be confirmed.
   *
   * Distinct from {@link markOpportunityTargetGone} in both claim and blast
   * radius. That one says "this post does not exist" and retires a row shared
   * by every org. This one says only "we submitted and could not read the
   * result", which is a fact about one attempt — so the opportunity stays live
   * and exactly one reply record is closed.
   *
   * Why close it at all, when the reply may be live: because leaving it QUEUE
   * is the strictly worse option. The lease expires, `claimDueEngageReplies`
   * offers it again, and the extension posts a SECOND copy of a comment that
   * may already be there. Closing risks losing a reply that never went out;
   * leaving it risks publishing one twice. Only the second is visible to the
   * audience and impossible to take back.
   *
   * And closing is recoverable. `utils/reply.unconfirmed.ts` in the extension
   * walks unresolved rows, looks each reply up on the platform by its own text,
   * and commits the record when it finds one — `publishExtensionReply` does not
   * gate on the record's current state, so ERROR → PUBLISHED still works.
   *
   * Idempotent: the state clause in the where means a second report (or a row
   * that went out in the meantime) is a no-op returning `closed: false`.
   *
   * DRAFT as well as QUEUE, because an ATTENDED send produces exactly this
   * outcome too and its record is a DRAFT: save-draft writes DRAFT ("Always
   * DRAFT", see upsertDraft), and only the unattended driver's rows are QUEUE.
   * Limiting this to QUEUE meant a reply fired from the Engage page whose
   * confirmation could not be read closed nothing at all — the row stayed a
   * draft, offering a Retry button for a comment that may already be live. That
   * is the duplicate this endpoint exists to prevent, arriving by the one route
   * it did not cover.
   */
  async closeUnconfirmedReply(
    organizationId: string,
    sentReplyId: string,
    reason: string
  ): Promise<{ closed: boolean }> {
    // Scoped by organizationId through the reply, so one org can never close
    // another's record by guessing an id.
    const reply = await this._sentReply.model.engageSentReply.findFirst({
      where: { id: sentReplyId, organizationId },
      select: { postId: true },
    });
    if (!reply) throw new NotFoundException('Sent reply not found');

    const error =
      `Send unconfirmed: ${reason}`.slice(0, 400) +
      ' — the reply may be live on the platform, so it will NOT be re-sent. ' +
      'Check the post before sending another.';

    const closed = await this._post.model.post.updateMany({
      // The open states re-asserted at write time: a row that reached PUBLISHED
      // between the extension's attempt and this call went out for real, and
      // marking it ERROR would contradict a confirmed send. An already-ERROR row
      // keeps the reason that closed it.
      where: { organizationId, deletedAt: null, sendIntentId: null, id: reply.postId, state: { in: ['DRAFT', 'QUEUE'] }, AND: [legacyExecutionWhere()] },
      // `claimedAt` is preserved — see markOpportunityTargetGone for why. It
      // matters most HERE: this method's own premise is that the send FIRED, so
      // this row's claimedAt is the most recent moment the platform account was
      // actually written to. Clearing it would tell the pacing floor that the
      // account is idle seconds after a comment that probably landed.
      data: { state: 'ERROR', error, releaseId: null },
    });
    return { closed: closed.count > 0 };
  }

  /** Close the reply and dismiss only its owner's opportunity, in one transaction. */
  async closeManuallyFailedReply(
    organizationId: string,
    sentReplyId: string,
    reason: string
  ): Promise<void> {
    await sendTransaction(this._tx.model, async (tx) => {
      if (this._sendModes) await this._sendModes.lockModeIn(tx, organizationId);
      const reply = await tx.engageSentReply.findFirst({
        where: { id: sentReplyId, organizationId },
        select: { postId: true, opportunityId: true, projectId: true },
      });
      if (!reply) throw new NotFoundException('Sent reply not found');

      const post = await tx.post.findFirst({
        where: { id: reply.postId, organizationId, projectId: reply.projectId, deletedAt: null },
      });
      if (!post || post.releaseURL || post.deletedAt || !['DRAFT', 'QUEUE', 'ERROR'].includes(post.state))
        throw new ConflictException('This reply is already published or no longer available');
      // Older unconfirmed sends have no intent or receipt; their error is the durable evidence.
      if (!post.sendIntentId && post.error?.startsWith('Send unconfirmed:'))
        throw new ConflictException('This reply may already be published. Check its status before marking it failed.');
      if (this._sendModes && (await this._sendModes.activeLegacyPostIdsIn(tx, organizationId)).includes(reply.postId))
        throw new ConflictException('The original send is still active or awaiting confirmation. Check its status before marking it failed.');

      if (post.sendIntentId) {
        const intent = await tx.sendIntent.findFirst({ where: {
          id: post.sendIntentId, organizationId, projectId: reply.projectId!, rootPostId: post.id, action: 'REPLY',
        } });
        const alreadyClosed = intent?.status === 'CANCELLED' && post.state === 'ERROR' &&
          post.error?.startsWith(MANUAL_FAILURE_PREFIX);
        if (!intent || post.parentPostId || post.releaseId || intent.activeExecutionId || intent.hasConfirmedSegments ||
            (!alreadyClosed && !['QUEUED', 'FAILED_FINAL'].includes(intent.status)))
          throw new ConflictException('This reply is still sending, unconfirmed, or already published. Check its status before marking it failed.');
        const executions = await tx.sendExecution.findMany({ where: { organizationId, sendIntentId: intent.id } });
        const segments = executions.length ? await tx.sendSegment.findMany({ where: {
          organizationId, executionId: { in: executions.map(execution => execution.id) },
        } }) : [];
        // Expired reservations cannot submit without a permit; preserve their untouched history.
        // Preserve all receipts and quota settlement; never cancel a live writer.
        const occupied = executions.length && await tx.accountWriteState.findFirst({ where: {
          organizationId, activeExecutionId: { in: executions.map(execution => execution.id) },
        }, select: { id: true } });
        const safelyStopped = executions.every((execution) => {
          if (!['FAILED_FINAL', 'EXPIRED', 'CANCELLED'].includes(execution.status))
            return false;
          const ownSegments = segments.filter(
            (segment) => segment.executionId === execution.id
          );
          return ownSegments.length > 0 && ownSegments.every((segment) =>
            segment.postId === post.id && (
              segment.status === 'NOT_SUBMITTED' || (
                execution.status === 'EXPIRED' && !execution.startedAt &&
                segment.status === 'PENDING' && !segment.authorizedAt &&
                !segment.permitHash && !segment.submitBefore &&
                !segment.confirmedAt && segment.result == null
              )
            )
          );
        });
        if (occupied || !safelyStopped)
          throw new ConflictException('The original send has not been confirmed stopped. Check its status before marking it failed.');
        if (!alreadyClosed) {
          const cancelled = await tx.sendIntent.updateMany({
            where: { id: intent.id, organizationId, projectId: reply.projectId!, rootPostId: post.id,
              status: intent.status, revision: intent.revision, activeExecutionId: null, hasConfirmedSegments: false },
            data: { status: 'CANCELLED', revision: { increment: 1 } },
          });
          if (!cancelled.count) throw new ConflictException('The original send changed. Check its status before marking it failed.');
        }
      }

      const closed = await tx.post.updateMany({
        where: { sendIntentId: post.sendIntentId,
          organizationId,
          projectId: reply.projectId,
          id: reply.postId,
          state: { in: ['DRAFT', 'QUEUE', 'ERROR'] },
          releaseURL: null,
          deletedAt: null,
        },
        // ERROR excludes the row from reply-due. Preserve claimedAt, the write clock.
        data: { state: 'ERROR', error: MANUAL_FAILURE_PREFIX + reason, releaseId: null },
      });
      if (!closed.count) {
        throw new ConflictException('This reply is already published or no longer available');
      }
      await tx.engageOpportunityState.updateMany({
        where: {
          organizationId,
          projectId: reply.projectId ?? null,
          opportunityId: reply.opportunityId,
          status: { not: 'REPLIED' },
        },
        data: { status: 'DISMISSED' },
      });
    });
  }

  /**
   * Record WHY the last send attempt did not go out, WITHOUT closing the row.
   *
   * The counterpart of {@link closeUnconfirmedReply}: that one is for a send
   * that FIRED and could not be confirmed, so the row must never be re-sent and
   * ERROR is the right verdict. This one is for every ordinary failure — signed
   * out, network, rate limited, a selector that moved, the browser busy with
   * another platform write — where nothing reached the platform and the row is
   * still perfectly sendable.
   *
   * So `state` is deliberately UNTOUCHED, and the absence of it from `data` is
   * the guardrail this method exists to hold. Moving a QUEUE row to ERROR would
   * remove it from `claimDueEngageReplies` (whose where-clause requires
   * `post.state: 'QUEUE'`) and permanently kill the unattended retry — which is
   * precisely what `logRetryableFailure`, the only thing this path used to
   * call, exists NOT to do. A DRAFT row has no automatic retry at all, so
   * closing it would only move it out of the "Drafts" tab and tell the user it
   * is over when one more click would do.
   *
   * What was missing is the REASON. `logRetryableFailure` writes an Errors row,
   * which nothing user-facing reads, so a person who closed the page mid-send
   * came back to a DRAFT indistinguishable from one they never sent. This puts
   * the reason on the row itself, where both the Sent list and
   * {@link getSentReplyStatus} can show it — so the row can say "not sent yet,
   * and here is why" instead of only "not sent yet".
   *
   * Scoped to rows that are still OPEN: a PUBLISHED row's send succeeded, and
   * an ERROR row's `error` already explains what closed it, so neither may be
   * overwritten by a late report. Cleared again by {@link updateReplyUrl} on
   * commit and by {@link upsertDraft} when the draft is edited.
   */
  async recordReplyAttemptFailure(
    organizationId: string,
    sentReplyId: string,
    reason: string
  ): Promise<{ recorded: boolean }> {
    // Scoped by organizationId through the reply, so one org can never write
    // into another's record by guessing an id. Same guard as
    // closeUnconfirmedReply.
    const reply = await this._sentReply.model.engageSentReply.findFirst({
      where: { id: sentReplyId, organizationId },
      select: { postId: true },
    });
    if (!reply) throw new NotFoundException('Sent reply not found');

    const recorded = await this._post.model.post.updateMany({
      where: { organizationId, deletedAt: null, sendIntentId: null,
        AND: [legacyExecutionWhere()],
        id: reply.postId,
        // Re-asserted at write time so a report racing a commit cannot stamp a
        // failure onto a reply that is already live.
        state: { in: ['DRAFT', 'QUEUE'] },
      },
      // 400 chars matches closeUnconfirmedReply's own truncation.
      data: { error: reason.slice(0, 400) },
    });
    return { recorded: recorded.count > 0 };
  }

  async dismissOpportunity(
    organizationId: string,
    id: string,
    projectId?: string | null
  ) {
    // Atomic: only dismiss actionable opportunities. Replied/scheduled rows are protected.
    // `id` is the opportunity id; status lives on this org's (+project's) state row.
    const result = await this._oppState.model.engageOpportunityState.updateMany(
      {
      where: {
        organizationId,
        projectId: projectId ?? null,
        opportunityId: id,
        status: { in: ['NEW', 'AUTO_QUEUED'] },
      },
      data: { status: 'DISMISSED' },
      }
    );
    if (result.count === 0) {
      throw new NotFoundException(
        'Opportunity not found or no longer actionable'
      );
    }
    // Not findUnique: projectId is nullable, and a nullable column can never
    // satisfy a compound-unique lookup (Postgres NULL != NULL) — see the
    // schema comment on EngageOpportunityState's surrogate id.
    const row = await this._oppState.model.engageOpportunityState.findFirst({
      where: {
        organizationId,
        projectId: projectId ?? null,
        opportunityId: id,
      },
      include: { opportunity: true },
    });
    return row ? this._merge(row) : null;
  }

  // Atomic claim — only one concurrent caller succeeds. Prevents the orphan-Post + duplicate-X-reply
  // race where two concurrent reply attempts both pass a non-locking findFirst then both invoke
  // PostsService.createPost.
  //
  // Returns the opportunity plus the `priorStatus` (NEW | AUTO_QUEUED) so the caller can restore
  // the original status on rollback — preventing the loss of AUTO_QUEUED markers when the
  // auto-reply worker had pre-queued the opportunity.
  private async _findReplyState(
    organizationId: string,
    id: string,
    projectId?: string | null
  ) {
    if (projectId !== undefined) {
      return this._oppState.model.engageOpportunityState.findFirst({
        where: {
          organizationId,
          projectId: projectId ?? null,
          opportunityId: id,
        },
        include: { opportunity: true },
      });
    }

    // Public reply routes use the surrogate state id. Fall back to the legacy
    // null-project opportunity id only for older callers that predate it.
    const state = await this._oppState.model.engageOpportunityState.findFirst({
      where: { organizationId, id },
      include: { opportunity: true },
    });
    if (state) return state;
    return this._oppState.model.engageOpportunityState.findFirst({
      where: { organizationId, projectId: null, opportunityId: id },
      include: { opportunity: true },
    });
  }

  async claimOpportunityForReply(
    organizationId: string,
    id: string,
    claimStatus: 'REPLIED' | 'SCHEDULED',
    projectId?: string | null
  ) {
    // Read prior status (snapshot for rollback). The followup updateMany is conditional
    // on this exact status — if a concurrent claimer flipped it between the read and
    // the update, the conditional update yields count=0 and we throw.
    // Not findUnique: projectId is nullable — see dismissOpportunity's note.
    const existing = await this._findReplyState(organizationId, id, projectId);
    // Give each failure its OWN status code so the frontend can tell them apart,
    // mirroring getOpportunityForReply (the generateDraft gate):
    //   • genuinely missing per-org state row → 404 Not Found
    //   • exists but no longer actionable (replied / scheduled / dismissed /
    //     expired) → 403 Forbidden carrying the precise {code, message} reason
    // The old single "Opportunity not found or already replied" 404 hid "you already
    // replied to this" behind the same code, so the UI could only show a generic
    // error and couldn't surface the real reason.
    if (!existing) {
      throw new NotFoundException('Opportunity not found');
    }
    const blockReason = NON_ACTIONABLE_REPLY_REASONS[existing.status];
    if (blockReason) {
      throw new ForbiddenException(blockReason);
    }
    const priorStatus = existing.status as 'NEW' | 'AUTO_QUEUED';

    const result = await this._oppState.model.engageOpportunityState.updateMany(
      {
      where: { organizationId, id: existing.id, status: priorStatus },
      data: { status: claimStatus },
      }
    );
    if (result.count === 0) {
      throw new ConflictException(
        'Opportunity already claimed by another request'
      );
    }
    const row = await this._oppState.model.engageOpportunityState.findFirst({
      where: { organizationId, id: existing.id },
      include: { opportunity: true },
    });
    if (!row) throw new NotFoundException('Opportunity not found');
    return {
      opp: this._merge(row),
      priorStatus,
      stateId: row.id,
      projectId: row.projectId,
      opportunityId: row.opportunityId,
    };
  }

  /**
   * Drop every UNSENT reply for an opportunity — a real reply has gone out, and
   * anything still waiting to say the same thing is now obsolete.
   *
   * Covers BOTH unsent states, and the QUEUE half is the one that matters:
   *   - `DRAFT` — a person's saved working copy.
   *   - `QUEUE` — an automated reply waiting for a browser to send it.
   *
   * Missing the QUEUE half would post the same opportunity twice. The driver
   * itself cannot cause that (`pickAutoReplyCandidates` excludes an opportunity
   * that already carries an `EngageSentReply`), but a reply queued BEFORE the
   * user replied by hand is already past that check and would go out anyway.
   *
   * `releaseURL: null` keeps this to replies that never went out. A published
   * row is history and is never deleted, whatever its state says.
   *
   * A reply under an ACTIVE claim is left alone, and that is not caution — it is
   * the only useful choice. The extension already holds its text and is posting
   * it; deleting the row cannot call that back. All it would do is destroy the
   * record of a reply that goes live anyway — unbillable, untrackable, and
   * invisible in Sent. Leaving it lets the send complete and commit normally.
   *
   * Expired leases are removable only when no durable admission or captured
   * execution still owns the row; a timeout does not stop a remote executor.
   *
   * Deleting the Post cascades to its EngageSentReply (onDelete: Cascade).
   * No-op when none exist.
   */
  private async _deleteDraftsForOpportunity(
    organizationId: string,
    opportunityId: string,
    projectId?: string | null,
    leaseCutoff?: Date,
    tx?: Prisma.TransactionClient
  ): Promise<void> {
    if (this._sendModes && !tx) {
      return sendTransaction(this._tx.model, async client => {
        await this._sendModes!.lockModeIn(client, organizationId);
        return this._deleteDraftsForOpportunity(organizationId, opportunityId, projectId, leaseCutoff, client);
      });
    }
    const protectedIds = this._sendModes && tx
      ? await this._sendModes.activeLegacyPostIdsIn(tx, organizationId) : [];
    const cutoff =
      leaseCutoff ??
      new Date(Date.now() - DEFAULT_CLAIM_LEASE_MINUTES * 60_000);
    const drafts = await (tx?.engageSentReply ?? this._sentReply.model.engageSentReply).findMany({
      where: {
        organizationId,
        projectId: projectId ?? null,
        opportunityId,
        post: {
          id: { notIn: protectedIds },
          state: { in: ['DRAFT', 'QUEUE'] },
          releaseURL: null,
          // Un-held only: no claim, or one whose lease has lapsed.
          OR: [{ releaseId: null }, { claimedAt: { lte: cutoff } }],
        },
      },
      select: { postId: true },
    });
    if (!drafts.length) return;
    await (tx?.post ?? this._post.model.post).deleteMany({
      where: { organizationId, id: { in: drafts.map(d => d.postId), notIn: protectedIds }, sendIntentId: null },
    });
  }

  // Upsert the single working DRAFT reply for an opportunity. Stored as a
  // Post(state=DRAFT, source=engage) + EngageSentReply so it flows through the same
  // machinery as sent replies and surfaces in /sent?status=awaiting — but it is NOT
  // a sent reply: no releaseURL, it never claims the opportunity, and every
  // "sent reply" count/analytic excludes DRAFT (only `awaiting` includes it).
  /**
   * `state` decides who owns the reply, and it is the ONLY thing that does.
   *
   * `DRAFT` — a person saved it and is still deciding. Theirs to send; it sits
   * in Awaiting review and no automated path may touch it.
   *
   * `QUEUE` — the unattended driver produced it and it is waiting to go out,
   * exactly like a scheduled post waiting for its slot. `claimDueEngageReplies`
   * only ever picks these up.
   *
   * Both produce the same rows otherwise — same `EngageSentReply` over the same
   * `Post` — so there is no second signal to fall back on. Writing an automated
   * reply as DRAFT would put it somewhere nothing sends from; writing a human's
   * as QUEUE would publish something they never approved.
   */
  async upsertDraft(
    organizationId: string,
    opportunityId: string,
    data: {
      platform: string;
      content: string;
      inputData: object;
      /** Automated replies queue for sending; a person's draft waits for them. */
      state?: 'DRAFT' | 'QUEUE';
      coordinatedAutomatic?: boolean;
    },
    projectId?: string | null
  ) {
    const state = data.state ?? 'DRAFT';
    const { randomUUID } = await import('crypto');
    // Lookup and writes share the existing Serializable transaction/retry
    // boundary. Concurrent first saves must retry against the committed working
    // copy instead of leaving a second draft or an orphan Post.
    return sendTransaction(this._tx.model, async (tx) => {
      if (this._sendModes) {
        if (data.coordinatedAutomatic) await this._sendModes.assertControlledIn(tx, organizationId);
        else if (state === 'QUEUE') await this._sendModes.assertAutonomousIn(tx, organizationId);
        else await this._sendModes.lockModeIn(tx, organizationId);
      }
      // Scoped to the state being written: re-saving a human's draft updates
      // that draft, and the driver's own upsert can only ever meet its own
      // queued row. Without the scope a driver run would silently overwrite a
      // draft the user was editing — and hand it to the extension.
      // Share the lookup predicate with the atomic update: archived evidence
      // cannot be edited even if quarantine happens after the lookup.
      const editablePost: Prisma.PostWhereInput = {
        organizationId,
        projectId: projectId ?? null,
        state,
        sendIntentId: null,
        deletedAt: null,
        ...(data.coordinatedAutomatic
          ? { executionProtocol: 'ACCOUNT_BOUND_V1', sendOrigin: 'AUTOMATION' }
          : { AND: [legacyExecutionWhere(), ...(state === 'DRAFT' ? [{ OR: [{ sendOrigin: null }, { sendOrigin: { not: 'AUTOMATION' } }] }] : [])] }),
      };
      const humanDraft = state === 'DRAFT' && !data.coordinatedAutomatic;
      const lookup = {
        where: {
          organizationId,
          projectId: projectId ?? null,
          opportunityId,
          post: editablePost,
        },
        select: {
          id: true,
          postId: true,
          // Needed to re-stamp the platform below without clobbering anything
          // else the settings blob carries.
          post: { select: { settings: true as const } },
        },
      } satisfies Prisma.EngageSentReplyFindManyArgs;
      // Preserve automatic producer lookup semantics. Only human working copies
      // need explicit save provenance and historical-duplicate selection.
      const existing = humanDraft
        ? latestDraft(await tx.engageSentReply.findMany({ ...lookup, select: { ...lookup.select, createdAt: true, inputData: true } }))
        : await tx.engageSentReply.findFirst(lookup);
      const inputData = humanDraft ? savedDraftInput(undefined, data.inputData) : data.inputData;

      if (existing) {
        if (this._sendModes && (await this._sendModes.activeLegacyPostIdsIn(tx, organizationId)).includes(existing.postId))
          throw new ConflictException('SEND_MODE_TRANSITION_PENDING');
        await tx.post.update({
          where: { ...editablePost, id: existing.postId },
          data: {
            content: data.content,
            contentRevision: { increment: 1 },
            ...(data.coordinatedAutomatic ? { executionProtocol: 'ACCOUNT_BOUND_V1', sendOrigin: 'AUTOMATION' } : {}),
            // Re-stamp the platform on every save, so a row written before this
            // was fixed repairs itself the next time its draft is edited rather
            // than waiting on the backfill migration. Idempotent: an
            // opportunity's platform never changes, so this rewrites the same
            // value on an already-correct row.
            providerIdentifier: data.platform,
            settings: mergeSettingsType(existing.post?.settings, data.platform),
            // A re-saved draft is a NEW attempt's content: the previous
            // attempt's reason describes text that no longer exists, and
            // keeping it would caption an edited draft with a failure it never
            // had. See recordReplyAttemptFailure.
            error: null,
          },
        });
        return tx.engageSentReply.update({
          where: { id: existing.id },
          data: { inputData: inputData as Prisma.InputJsonValue },
          include: {
            post: { select: { id: true, content: true, state: true, routeRevision: true, contentRevision: true, integrationId: true, accountSelectionMode: true } },
          },
        });
      }

      const post = await tx.post.create({
        data: {
          organizationId,
          projectId: projectId ?? null,
          content: data.content,
          publishDate: new Date(),
          state,
          ...(data.coordinatedAutomatic ? { executionProtocol: 'ACCOUNT_BOUND_V1', sendOrigin: 'AUTOMATION' } : {}),
          source: 'engage',
          image: '[]',
          // The opportunity's OWN platform, verbatim. This used to be
          // `platform === 'x' ? 'x' : 'reddit'`, which filed every non-X reply
          // (hackernews, quora, linkedin, medium, devto) under reddit: the admin
          // Post list and the calendar filter on this column directly
          // (posts.repository `channel` filter), so a Hacker News reply showed up
          // as a reddit row whose releaseURL pointed at news.ycombinator.com.
          //
          // Safe to widen because nothing ROUTES on it for an engage reply: the
          // send path claims by `opportunity.platform`
          // (claimDueEngageReplies), and both publish queues exclude
          // `source: 'engage'` outright, so this value never reaches
          // getSocialTaskQueue or the extension's provider lookup. It is the
          // reporting/filtering column, and it must tell the truth.
          providerIdentifier: data.platform,
          settings: JSON.stringify({ __type: data.platform }),
          group: randomUUID(),
          delay: 0,
        },
      });
      return tx.engageSentReply.create({
        data: {
          organizationId,
          projectId: projectId ?? null,
          opportunityId,
          postId: post.id,
          inputData: inputData as Prisma.InputJsonValue,
        },
        include: { post: { select: { id: true, content: true, state: true, routeRevision: true, contentRevision: true, integrationId: true, accountSelectionMode: true } } },
      });
    });
  }

  // Append one AI-generation entry to the opportunity's per-org generationHistory
  // (every successful generation is kept, so the user can review/re-use any past
  // version). Implemented as an atomic jsonb concat (COALESCE(...,'[]') || entry)
  // so two near-simultaneous generations can't clobber each other via a
  // read-modify-write race. No-op (0 rows) when no state row exists for the org —
  // best-effort; an actionable opportunity always has one, but losing an audit
  // entry must never fail an already-delivered draft.
  async appendGenerationHistory(
    organizationId: string,
    opportunityId: string,
    entry: GenerationHistoryEntry,
    projectId?: string | null
  ): Promise<void> {
    // `model` is typed to the model accessor only, but the runtime object is the
    // full PrismaClient — cast to reach $executeRaw for the atomic jsonb concat.
    // IS NOT DISTINCT FROM (not =) so a nullable projectId still matches NULL rows.
    await (this._oppState.model as unknown as PrismaService).$executeRaw`
      UPDATE "EngageOpportunityState"
      SET "generationHistory" =
            COALESCE("generationHistory", '[]'::jsonb) || ${JSON.stringify([
              entry,
            ])}::jsonb,
          "updatedAt" = NOW()
      WHERE "organizationId" = ${organizationId}
        AND "opportunityId" = ${opportunityId}
        AND "projectId" IS NOT DISTINCT FROM ${projectId ?? null}
    `;
  }

  // Record a hand-typed/edited draft as a 'manual' version in generationHistory so
  // the version history is complete (AI + manual), each tagged by source. Deduped:
  // skips the append when the content matches the most-recent entry — saving an
  // unchanged AI draft, or an autosave, must not spawn a duplicate version. Returns
  // whether an entry was actually appended. Best-effort read-modify-write: save-draft
  // is a deliberate single-user action, so the dedup read racing a concurrent write
  // is negligible (and the append itself is still the atomic concat).
  async recordManualGeneration(
    organizationId: string,
    opportunityId: string,
    entry: GenerationHistoryEntry,
    projectId?: string | null
  ): Promise<boolean> {
    const state = await this._oppState.model.engageOpportunityState.findFirst({
      where: { organizationId, projectId: projectId ?? null, opportunityId },
      select: { generationHistory: true },
    });
    if (!state) return false; // no per-org row to store onto
    const history = Array.isArray(state.generationHistory)
      ? (state.generationHistory as unknown as GenerationHistoryEntry[])
      : [];
    const last = history[history.length - 1];
    if (last && last.content === entry.content) return false; // unchanged → skip
    await this.appendGenerationHistory(
      organizationId,
      opportunityId,
      entry,
      projectId
    );
    return true;
  }

  // Rollback helper — restores an opportunity to its prior status after a failed
  // post-claim operation. Best-effort; never throws.
  async releaseOpportunityClaim(
    organizationId: string,
    id: string,
    priorStatus: 'NEW' | 'AUTO_QUEUED' = 'NEW',
    projectId?: string | null
  ) {
    try {
      if (projectId === undefined) {
        const state =
          await this._oppState.model.engageOpportunityState.findFirst({
          where: { organizationId, id },
          select: { id: true },
        });
        if (state) {
          await this._oppState.model.engageOpportunityState.updateMany({
            where: { organizationId, id: state.id },
            data: { status: priorStatus },
          });
          return;
        }
      }
      await this._oppState.model.engageOpportunityState.updateMany({
        where: {
          organizationId,
          projectId: projectId ?? null,
          opportunityId: id,
        },
        data: { status: priorStatus },
      });
    } catch {
      // swallow — caller is already handling an error
    }
  }

  // Resets a SCHEDULED opportunity back to NEW so that sendReply can claim it.
  // Used by cancelAndSendNow after the scheduled post has been deleted.
  async resetScheduledOpportunity(
    organizationId: string,
    opportunityId: string,
    projectId?: string | null
  ) {
    if (projectId === undefined) {
      const state = await this._oppState.model.engageOpportunityState.findFirst(
        {
        where: { organizationId, id: opportunityId },
        select: { id: true },
        }
      );
      if (state) {
        const result =
          await this._oppState.model.engageOpportunityState.updateMany({
          where: { organizationId, id: state.id, status: 'SCHEDULED' },
          data: { status: 'NEW' },
        });
        if (result.count === 0) {
          throw new BadRequestException(
            'Opportunity is not in SCHEDULED state'
          );
        }
        return;
      }
    }
    const result = await this._oppState.model.engageOpportunityState.updateMany(
      {
        where: {
          organizationId,
          projectId: projectId ?? null,
          opportunityId,
          status: 'SCHEDULED',
        },
      data: { status: 'NEW' },
      }
    );
    if (result.count === 0) {
      throw new BadRequestException('Opportunity is not in SCHEDULED state');
    }
  }

  async deletePostById(postId: string) {
    if (this._sendModes) {
      return sendTransaction(this._tx.model, async tx => {
        const post = await tx.post.findUnique({ where: { id: postId },
          select: { organizationId: true, sendIntentId: true } });
        if (!post) return;
        await this._sendModes!.lockModeIn(tx, post.organizationId);
        if (post.sendIntentId) throw new ConflictException('SEND_INTENT_IMMUTABLE');
        if ((await this._sendModes!.activeLegacyPostIdsIn(tx, post.organizationId)).includes(postId))
          throw new ConflictException('SEND_MODE_TRANSITION_PENDING');
        await tx.post.deleteMany({ where: { id: postId, organizationId: post.organizationId, sendIntentId: null } });
      });
    }
    try {
      await this._post.model.post.delete({ where: { id: postId } });
    } catch {
      // swallow — best-effort cleanup
    }
  }

  async toggleBookmark(
    organizationId: string,
    id: string,
    projectId?: string | null
  ) {
    const row = await this._oppState.model.engageOpportunityState.findFirst({
      where: {
        organizationId,
        projectId: projectId ?? null,
        opportunityId: id,
      },
    });
    if (!row) throw new NotFoundException('Opportunity not found');
    // Update by the resolved surrogate id — projectId is nullable so it can't
    // back a compound-unique `where` (see dismissOpportunity's note).
    const updated = await this._oppState.model.engageOpportunityState.update({
      where: { id: row.id },
      data: { bookmarked: !row.bookmarked },
      include: { opportunity: true },
    });
    return this._merge(updated);
  }

  async getScoreStats(
    organizationId: string,
    date?: 'today' | 'week' | 'month',
    platform?: string,
    projectId?: string | null
  ) {
    // Date/platform filters live on the global opportunity; per-org membership is
    // expressed via the state relation. Two aggregates: org-specific scores from
    // the state table, objective scores from the opportunity table.
    const oppFilter: Prisma.EngageOpportunityWhereInput = {
      deletedAt: null,
      ...(platform && { platform }),
      ...(date === 'today' && {
        postPublishedAt: { gte: dayjs.utc().startOf('day').toDate() },
      }),
      ...(date === 'week' && {
        postPublishedAt: { gte: dayjs.utc().startOf('isoWeek').toDate() },
      }),
      ...(date === 'month' && {
        postPublishedAt: { gte: dayjs.utc().startOf('month').toDate() },
      }),
    };
    const stateWhere: Prisma.EngageOpportunityStateWhereInput = {
      organizationId,
      projectId: projectId ?? null,
      opportunity: oppFilter,
    };
    const oppWhere: Prisma.EngageOpportunityWhereInput = {
      ...oppFilter,
      states: { some: { organizationId, projectId: projectId ?? null } },
    };

    const round1 = (n: number | null | undefined) =>
      n == null ? 0 : Math.round(n * 10) / 10;

    const [
      stateAgg,
      oppAgg,
      distRows,
      trackedCount,
      bestKeyword,
      bestHeat,
      bestAuthority,
    ] = await Promise.all([
        this._oppState.model.engageOpportunityState.aggregate({
          where: stateWhere,
          _count: { _all: true },
          _avg: { score: true, scoreKeyword: true, scoreTracked: true },
        }),
        this._opportunity.model.engageOpportunity.aggregate({
          where: oppWhere,
          _avg: { scoreHeat: true, scoreAuthority: true, scoreRecency: true },
        }),
        this._oppState.model.engageOpportunityState.findMany({
          where: stateWhere,
          select: { score: true },
          take: 10_000,
        }),
        this._oppState.model.engageOpportunityState.count({
          where: { ...stateWhere, scoreTracked: { gt: 0 } },
        }),
        this._oppState.model.engageOpportunityState.findFirst({
          where: stateWhere,
          orderBy: { scoreKeyword: 'desc' },
          select: {
            opportunityId: true,
            scoreKeyword: true,
            opportunity: { select: { title: true, postContent: true } },
          },
        }),
        this._opportunity.model.engageOpportunity.findFirst({
          where: oppWhere,
          orderBy: { scoreHeat: 'desc' },
          select: { id: true, scoreHeat: true, title: true, postContent: true },
        }),
        this._opportunity.model.engageOpportunity.findFirst({
          where: oppWhere,
          orderBy: { scoreAuthority: 'desc' },
        select: {
          id: true,
          scoreAuthority: true,
          title: true,
          postContent: true,
        },
        }),
      ]);

    const total = stateAgg._count._all;
    if (total === 0) {
      return {
        total: 0,
        avgScore: 0,
        avgScoreKeyword: 0,
        avgScoreHeat: 0,
        avgScoreAuthority: 0,
        avgScoreRecency: 0,
        avgScoreTracked: 0,
        distribution: [] as Array<{
          range: string;
          count: number;
          pct: number;
        }>,
        topByKeyword: null as null | {
          id: string;
          score: number;
          title: string;
        },
        topByHeat: null as null | { id: string; score: number; title: string },
        topByAuthority: null as null | {
          id: string;
          score: number;
          title: string;
        },
        trackedCount: 0,
      };
    }

    const buckets = [
      { range: '85-100' as const, min: 85, max: 100 },
      { range: '70-84' as const, min: 70, max: 84 },
      { range: '60-69' as const, min: 60, max: 69 },
    ];
    const distSampleSize = distRows.length;
    const distribution = buckets.map(({ range, min, max }) => {
      const count = distRows.filter(
        (o) => o.score >= min && o.score <= max
      ).length;
      return {
        range,
        count,
        pct:
          distSampleSize > 0 ? Math.round((count / distSampleSize) * 100) : 0,
      };
    });

    return {
      total,
      avgScore: round1(stateAgg._avg.score),
      avgScoreKeyword: round1(stateAgg._avg.scoreKeyword),
      avgScoreHeat: round1(oppAgg._avg.scoreHeat),
      avgScoreAuthority: round1(oppAgg._avg.scoreAuthority),
      avgScoreRecency: round1(oppAgg._avg.scoreRecency),
      avgScoreTracked: round1(stateAgg._avg.scoreTracked),
      distribution,
      // The post's own title when it has one; otherwise the opening of the body,
      // which is all a title-less platform (X, LinkedIn) ever offers.
      topByKeyword: bestKeyword && {
        id: bestKeyword.opportunityId,
        score: bestKeyword.scoreKeyword,
        title: highlightTitle(bestKeyword.opportunity),
      },
      topByHeat: bestHeat && {
        id: bestHeat.id,
        score: bestHeat.scoreHeat,
        title: highlightTitle(bestHeat),
      },
      topByAuthority: bestAuthority && {
        id: bestAuthority.id,
        score: bestAuthority.scoreAuthority,
        title: highlightTitle(bestAuthority),
      },
      trackedCount,
    };
  }

  async getOpportunityById(
    organizationId: string,
    id: string,
    projectId?: string | null
  ) {
    const row = await this._oppState.model.engageOpportunityState.findFirst({
      where: {
        organizationId,
        projectId: projectId ?? null,
        opportunityId: id,
      },
      include: { opportunity: true },
    });
    if (!row) throw new NotFoundException('Opportunity not found');

    const merged = this._merge(row);
    const [sentReply, channel] = await Promise.all([
      this._sentReply.model.engageSentReply.findFirst({
        where: {
          organizationId,
          // Scope to the same project as the state row above; a global opportunity
          // may have been replied under another project in this org, whose reply
          // must not leak onto this project's card.
          projectId: projectId ?? null,
          opportunityId: id,
          post: { state: { not: 'DRAFT' } },
        },
        orderBy: { createdAt: 'desc' },
        select: { id: true, post: { select: { releaseURL: true } } },
      }),
      row.opportunity.platform === 'reddit' && row.opportunity.channelId
        ? this._trackedAccount.model.engageTrackedAccount.findFirst({
            where: {
              platform: 'reddit',
              // Normalized: the stored key is lowercased, the opportunity keeps
              // Reddit's display casing (see listOpportunities' redditChannelIds).
              username: normalizeUsername('reddit', row.opportunity.channelId),
            },
            select: { metadata: true },
          })
        : Promise.resolve(null),
    ]);

    const metadata = channel?.metadata as
      | Record<string, unknown>
      | null
      | undefined;
    const channelAvatar =
      metadata &&
      typeof metadata === 'object' &&
      typeof metadata.avatar === 'string'
        ? metadata.avatar
        : null;

    return {
      ...merged,
      sentReplyId: sentReply?.id ?? null,
      replyLink: sentReply?.post?.releaseURL ?? null,
      channelAvatar,
    };
  }

  async getOpportunityDetail(
    organizationId: string,
    id: string,
    projectId?: string | null
  ) {
    const row = await this._oppState.model.engageOpportunityState.findFirst({
      where: {
        organizationId,
        projectId: projectId ?? null,
        opportunityId: id,
      },
      include: { opportunity: true },
    });
    if (!row) throw new NotFoundException('Opportunity not found');

    const merged = this._merge(row);

    if (!['NEW', 'SCHEDULED', 'REPLIED'].includes(row.status))
      return { ...merged, sentReply: null };

    // An opportunity may now carry several replies (batch send); surface the
    // most recent for the detail panel.
    const replyQuery = {
      where: {
        organizationId,
        projectId: projectId ?? null,
        opportunityId: id,
        ...(row.status === 'NEW'
          ? { removedAt: null, post: { deletedAt: null, state: 'DRAFT' as const } }
          : { post: { state: { not: 'DRAFT' as const } } }),
      },
      orderBy: { createdAt: 'desc' },
      include: {
        post: {
          select: {
            id: true,
            content: true,
            state: true,
            executionProtocol: true,
            sendIntentId: true,
            releaseURL: true,
            publishDate: true,
            impressions: true,
            trafficScore: true,
            analytics: true,
            lastMetricsFetchAt: true,
            integration: {
              select: {
                id: true,
                name: true,
                providerIdentifier: true,
                picture: true,
              },
            },
          },
        },
        opportunity: {
          select: {
            id: true,
            platform: true,
            externalPostUrl: true,
            title: true,
            postContent: true,
            authorUsername: true,
            authorDisplayName: true,
          },
        },
      },
    } satisfies Prisma.EngageSentReplyFindManyArgs;
    const sentReply = row.status === 'NEW'
      ? latestDraft(await this._sentReply.model.engageSentReply.findMany(replyQuery))
      : await this._sentReply.model.engageSentReply.findFirst(replyQuery);
    return { ...merged, sentReply };
  }

  async getOpportunityForReply(
    organizationId: string,
    id: string,
    projectId?: string | null
  ) {
    const row = await this._findReplyState(organizationId, id, projectId);
    if (!row) {
      throw new NotFoundException('Opportunity not found');
    }
    // Gate purely on the persisted status — never recompute expiry from the
    // post's age here. Every non-actionable status (EXPIRED/REPLIED/SCHEDULED/
    // DISMISSED) surfaces its own precise reason so the UI can tell the user why
    // generation is blocked, instead of a generic 404.
    const blockReason = NON_ACTIONABLE_REPLY_REASONS[row.status];
    if (blockReason) {
      throw new ForbiddenException(blockReason);
    }
    return this._merge(row);
  }

  // ─── Sent Replies ─────────────────────────────────────────────────────────

  async createSentReply(data: {
    organizationId: string;
    projectId?: string | null;
    opportunityId: string;
    postId: string;
    inputData: object;
    // Send-time snapshot of which keyword(s) this opportunity matched for
    // this project — copied from EngageOpportunityState.matchedKeywords by
    // the caller (schema.prisma's EngageSentReply.matchedKeywords comment).
    // Never recomputed here.
    matchedKeywords?: string[];
  }) {
    // Tracking is keyed per-post (postId is @unique), so a batch that sends N
    // replies to one opportunity records N rows. There is no per-opportunity
    // unique to collide on, so this is a plain create.
    const reply = await this._sentReply.model.engageSentReply.create({
      data: {
        organizationId: data.organizationId,
        projectId: data.projectId ?? null,
        opportunityId: data.opportunityId,
        postId: data.postId,
        inputData: data.inputData as Prisma.InputJsonValue,
        matchedKeywords: data.matchedKeywords ?? [],
      },
    });
    // A committed real reply obsoletes any saved working DRAFT for this opportunity.
    // Done HERE (after the reply row exists) rather than at claim time so a FAILED
    // publish — which rolls the claim back — leaves the saved draft intact. Best-
    // effort: the reply is already live/scheduled, so a cleanup failure must not fail
    // the flow.
    await this._deleteDraftsForOpportunity(
      data.organizationId,
      data.opportunityId,
      data.projectId
    ).catch(() => undefined);
    return reply;
  }

  /**
   * Copy the (org, project) state row's matchedKeywords onto a sent reply whose
   * snapshot is still empty. The extension flow's reply row is created at
   * save-draft time (upsertDraft) with NO snapshot, so publishExtensionReply
   * calls this at its commit point — the extension path's "send time" — giving
   * it the same send-time snapshot the direct-send paths take from their claim.
   * Operation-plan reply pacing attributes replies by this field. No-op when the
   * state row is missing/empty or the reply already has a snapshot.
   */
  async snapshotSentReplyMatchedKeywords(
    organizationId: string,
    sentReplyId: string,
    projectId: string | null | undefined,
    opportunityId: string
  ): Promise<void> {
    const state = await this._oppState.model.engageOpportunityState.findFirst({
      where: { organizationId, projectId: projectId ?? null, opportunityId },
      select: { matchedKeywords: true },
    });
    if (!state?.matchedKeywords?.length) return;
    await this._sentReply.model.engageSentReply.updateMany({
      where: {
        id: sentReplyId,
        organizationId,
        matchedKeywords: { isEmpty: true },
      },
      data: { matchedKeywords: state.matchedKeywords },
    });
  }

  // §6.1 per-account daily send cap: live count of one integration's sent
  // replies since `since` (the caller passes today's UTC start). No
  // dedicated capacity table — the cap VALUE lives in Settings, this is just
  // the "how many so far" half (project-scoped-post-engage-design.md §3.4).
  async countAccountSentRepliesToday(
    integrationId: string,
    since: Date,
    until?: Date
  ): Promise<number> {
    return this._sentReply.model.engageSentReply.count({
      where: {
        post: {
          integrationId,
          publishDate: { gte: since, ...(until && { lt: until }) },
          state: { in: ['QUEUE', 'PUBLISHED'] },
        },
      },
    });
  }

  // §6 project daily target gate: live count of this project's sent replies
  // on one platform since `since`. `qualifiedReplyCount` in the design doc's
  // formulas — always a live COUNT, never a maintained counter.
  async countProjectSentRepliesToday(
    organizationId: string,
    projectId: string,
    platform: string,
    since: Date,
    until?: Date
  ): Promise<number> {
    return this._sentReply.model.engageSentReply.count({
      where: {
        organizationId,
        projectId,
        post: {
          publishDate: { gte: since, ...(until && { lt: until }) },
          state: { in: ['QUEUE', 'PUBLISHED'] },
        },
        opportunity: { platform },
      },
    });
  }

  /**
   * When this org FIRST replied on a platform — the warm-up clock.
   *
   * ORG-wide, not per project, for the same reason `getLastPlatformWriteAt` is:
   * a project is our concept, and the account being warmed up belongs to the
   * platform. Two projects driving one reddit login share its history, and
   * scoping this per project would hand a second project a fresh warm-up on an
   * account that has been replying for months.
   *
   * Null when the org has never replied there, which the caller reads as day 0
   * — the slowest tier — rather than as "unknown, go ahead".
   */
  async getFirstSentReplyAt(
    organizationId: string,
    platform: string
  ): Promise<Date | null> {
    const row = await this._sentReply.model.engageSentReply.findFirst({
      where: { organizationId, opportunity: { platform } },
      orderBy: { createdAt: 'asc' },
      select: { createdAt: true },
    });
    return row?.createdAt ?? null;
  }

  /**
   * Today's reply count per PLATFORM for one project, in ONE query — what the
   * Automation page needs to report the gap the driver will actually wait.
   *
   * Per project, unlike the channel tally beside it: this feeds the daily LIMIT,
   * which is a number the user configured for this project.
   *
   * One window for every platform, so a project whose platforms sit in different
   * timezones is counted against the caller's day rather than each platform's.
   * That is the page's own tolerance, not the gate's: the driver counts each
   * platform in its own local day, and this only feeds a projected time the API
   * already documents as "not before".
   */
  async countTodaySentRepliesByPlatform(
    organizationId: string,
    projectId: string,
    platforms: string[],
    since: Date,
    until: Date
  ): Promise<Record<string, number>> {
    if (!platforms.length) return {};
    const rows = await this._sentReply.model.engageSentReply.findMany({
      where: {
        organizationId,
        projectId,
        post: {
          publishDate: { gte: since, lt: until },
          state: { in: ['QUEUE', 'PUBLISHED'] },
        },
        opportunity: { platform: { in: platforms } },
      },
      select: { opportunity: { select: { platform: true } } },
    });
    const out: Record<string, number> = {};
    for (const row of rows) {
      const platform = row.opportunity?.platform;
      if (!platform) continue;
      out[platform] = (out[platform] ?? 0) + 1;
    }
    return out;
  }

  /** {@link getFirstSentReplyAt} for several platforms in one query. */
  async getFirstSentReplyAtByPlatform(
    organizationId: string,
    platforms: string[]
  ): Promise<Record<string, Date>> {
    if (!platforms.length) return {};
    const rows = await this._sentReply.model.engageSentReply.findMany({
      where: { organizationId, opportunity: { platform: { in: platforms } } },
      orderBy: { createdAt: 'asc' },
      select: { createdAt: true, opportunity: { select: { platform: true } } },
    });
    const out: Record<string, Date> = {};
    // Ascending, so the FIRST row seen for a platform is its earliest.
    for (const row of rows) {
      const platform = row.opportunity.platform;
      if (!out[platform]) out[platform] = row.createdAt;
    }
    return out;
  }

  /**
   * Today's reply count per CHANNEL for one platform — how many went to each
   * subreddit (or publication, tag…), keyed by `channelId`.
   *
   * ORG-wide, deliberately, unlike {@link countProjectSentRepliesToday} beside
   * it. That one enforces a number the USER configured, which is a per-project
   * setting; this one exists because a community's spam filter counts an
   * ACCOUNT's comments and cannot see our project boundaries — two projects
   * driving one reddit login stacking two comments each in r/foo is exactly the
   * four-in-a-row this prevents. Same reasoning as `getLastPlatformWriteAt`.
   *
   * Same window and state semantics as {@link countProjectSentRepliesToday}, so
   * the two can never disagree about what "sent today" means; this one only
   * splits a wider set by where each reply landed.
   *
   * Counted in memory rather than with `groupBy`, because the column lives on
   * the joined EngageOpportunity and Prisma can only group by a model's OWN
   * scalars. The set being tallied is one project+platform's replies for ONE
   * day — tens of rows at the ceilings we allow — so the join-and-count is
   * cheaper than the raw query it would take to push the grouping down.
   *
   * Replies whose opportunity carries no channel (x has none) are skipped:
   * there is no community to concentrate in, so there is nothing to cap.
   */
  async countTodayRepliesByChannel(
    organizationId: string,
    platform: string,
    since: Date,
    until: Date
  ): Promise<Record<string, number>> {
    const rows = await this._sentReply.model.engageSentReply.findMany({
      where: {
        organizationId,
        post: {
          publishDate: { gte: since, lt: until },
          state: { in: ['QUEUE', 'PUBLISHED'] },
        },
        opportunity: { platform },
      },
      select: { opportunity: { select: { channelId: true } } },
    });
    const out: Record<string, number> = {};
    for (const row of rows) {
      const channelId = row.opportunity?.channelId;
      if (!channelId) continue;
      out[channelId] = (out[channelId] ?? 0) + 1;
    }
    return out;
  }

  /**
   * Resolve EngageKeyword ids to their keyword TEXT.
   *
   * An operation plan stores `engagePolicies[].keywordTargets` keyed by keyword
   * ID, while every match snapshot — `EngageOpportunityState.matchedKeywords`
   * and `EngageSentReply.matchedKeywords` — stores keyword TEXT. Two array
   * filters compare the two directly (`hasSome` in pickAutoReplyCandidates,
   * `has` in countProjectKeywordSentRepliesToday), so without this translation
   * both compare an id against text and can only ever return the empty set: the
   * driver picks no candidate and every per-keyword tally reads zero, silently,
   * for as long as a plan is active.
   *
   * Ids that resolve to nothing are simply absent from the map, and the caller
   * keeps the original key. A key that is ALREADY text — a plan from an older
   * generator, or a hand-edited one — must keep working, and "leave it alone"
   * is the only reading that serves both shapes.
   */
  async resolveKeywordTexts(
    organizationId: string,
    ids: string[]
  ): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    if (!ids.length) return out;
    const rows = await this._keyword.model.engageKeyword.findMany({
      where: { organizationId, id: { in: ids } },
      select: { id: true, keyword: true },
    });
    for (const row of rows) out.set(row.id, row.keyword);
    return out;
  }

  // §3.4/§6 per-keyword daily target gate: same window/state semantics as
  // countProjectSentRepliesToday, additionally narrowed to replies whose
  // send-time `matchedKeywords` snapshot contains `keyword`. A reply matching
  // three keywords counts toward each of their three per-keyword tallies (the
  // `has` array filter is the single-table `unnest` the design's §3.3bis calls
  // for) — it still counts as one unit toward the aggregate target above.
  async countProjectKeywordSentRepliesToday(
    organizationId: string,
    projectId: string,
    platform: string,
    keyword: string,
    since: Date,
    until?: Date
  ): Promise<number> {
    return this._sentReply.model.engageSentReply.count({
      where: {
        organizationId,
        projectId,
        matchedKeywords: { has: keyword },
        post: {
          publishDate: { gte: since, ...(until && { lt: until }) },
          state: { in: ['QUEUE', 'PUBLISHED'] },
        },
        opportunity: { platform },
      },
    });
  }

  // Shared filter for the sent-reply LIST and STATS so both apply identical
  // date/platform/status semantics. No `date` → all-time (no publishDate window),
  // mirroring /engage/sent. Returns both the Post-scoped and SentReply-scoped where.
  //
  // `includeDrafts` ONLY affects the no-status ("All") branch: the LIST passes true
  // so the default feed shows saved DRAFT working-copies too (otherwise `awaiting`
  // could return MORE rows than the unfiltered list, since DRAFTs live only there —
  // confusing). STATS leaves it false because the cards are "发出回复" (sent-reply)
  // performance — a never-sent draft has no impressions, drags down the response
  // rate, and isn't a reply that went out. All explicit status filters are
  // unaffected (each pins its own state).
  private _buildSentReplyFilter(
    organizationId: string,
    dto: {
      date?: string;
      startDate?: string;
      endDate?: string;
      platform?: string;
      status?: string;
      projectId?: string;
    },
    opts: { includeDrafts?: boolean } = {}
  ): {
    postWhere: Prisma.PostWhereInput;
    sentWhere: Prisma.EngageSentReplyWhereInput;
  } {
    // Single source of truth for the date→publishDate window (shared with
    // getDashboardSummary), so /sent, /sent/stats, /sent/count(s) and
    // /dashboard/summary all accept the same vocabulary: the rolling presets
    // (all | day | today | week | month) plus the exact `startDate`/`endDate`
    // bounds, which override a preset.
    const postWhere: Prisma.PostWhereInput = {
      source: 'engage',
      // Sending summaries require a live Post; keep list, stats and badges in
      // that same scope so a deleted reply cannot invalidate an entire page.
      deletedAt: null,
      ...engageDateWindow(dto),
    };

    // Narrows the linked EngageOpportunity beyond the plain platform filter.
    // Only 'awaiting-draft' / 'awaiting-expired' set this — they key off this
    // org's EngageOpportunityState.status (EXPIRED = the draft's source post aged
    // out of the actionable feed and can no longer be turned into a real reply).
    let opportunityWhere: Prisma.EngageOpportunityWhereInput | undefined;

    // The verified comment ID is the publication evidence for Douyin and Xiaohongshu.
    const commentReceipt: Prisma.PostWhereInput = { providerIdentifier: { in: ['douyin', 'xiaohongshu'] }, releaseId: { not: null } };
    const published: Prisma.PostWhereInput[] = [
      { state: 'PUBLISHED', releaseURL: { not: null } },
      { state: 'PUBLISHED', ...commentReceipt },
    ];
    if (dto.status === 'published') {
      postWhere.OR = published;
    } else if (dto.status === 'scheduled') postWhere.state = 'QUEUE';
    else if (dto.status === 'error') postWhere.state = 'ERROR';
    else if (dto.status === 'draft') postWhere.state = 'DRAFT';
    else if (dto.status === 'manual') {
      postWhere.state = 'PUBLISHED';
      postWhere.releaseURL = null;
      postWhere.NOT = commentReceipt;
    } else if (dto.status === 'awaiting') {
      // "Awaiting review": has content but not yet live and a person can still
      // act on it — a saved working DRAFT (generated/typed but never sent) or a
      // manual link-pending publish without a permalink or a Douyin receipt. A failed
      // publish (ERROR) is deliberately NOT here: reviewing it cannot turn it
      // into a live reply, and it has its own `error` filter. This is the ONLY
      // filter that surfaces DRAFT working-copies; the OR ANDs with
      // source=engage + the date window above. (Replaces the former
      // GET /engage/awaiting-review endpoint.)
      postWhere.OR = [
        { state: 'DRAFT' },
        { state: 'PUBLISHED', releaseURL: null, NOT: commentReceipt },
      ];
    } else if (dto.status === 'awaiting-draft') {
      // Awaiting-review tab "Drafts": a saved working DRAFT whose source
      // opportunity is still actionable for this org.
      postWhere.state = 'DRAFT';
      opportunityWhere = {
        states: {
          some: {
            organizationId,
            projectId: dto.projectId ?? null,
            status: { not: 'EXPIRED' },
          },
        },
      };
    } else if (dto.status === 'awaiting-expired') {
      // Awaiting-review tab "Expired": a saved working DRAFT whose source
      // opportunity aged out of the actionable feed for this org — read-only.
      postWhere.state = 'DRAFT';
      opportunityWhere = {
        states: {
          some: {
            organizationId,
            projectId: dto.projectId ?? null,
            status: 'EXPIRED',
          },
        },
      };
    } else if (dto.status === 'awaiting-link') {
      // Awaiting-review tab "Awaiting link": a posted reply whose permalink the
      // user still has to submit (PUBLISHED with no releaseURL). ERROR is
      // excluded for the same reason `awaiting` excludes it, and because this
      // filter must stay a strict SUBSET of `awaiting` — otherwise the
      // drafts/link/expired breakdown would out-count the rollup it breaks down.
      postWhere.state = 'PUBLISHED';
      postWhere.releaseURL = null;
      postWhere.NOT = commentReceipt;
    } else if (dto.status === 'settled') {
      // "Settled" (已处理): no further user action needed — published & live
      // (PUBLISHED with a releaseURL or a Douyin receipt) OR scheduled (QUEUE). Together
      // with `awaiting` this no longer partitions every state: a failed publish
      // (ERROR) belongs to neither rollup and is reachable only via `error` or the
      // unfiltered "All" list. The OR ANDs with source=engage and the date window
      // above.
      postWhere.OR = [
        ...published,
        { state: 'QUEUE' },
      ];
    } else if (!opts.includeDrafts) {
      // No status filter, STATS scope = "All" SENT replies: exclude unsent DRAFT
      // working-copies — a saved draft is not a sent reply, so it must not pollute
      // the "发出回复" / response-rate / impression cards (and the dashboards, which
      // also exclude DRAFT). The LIST scope passes includeDrafts:true and skips this
      // branch entirely, so the default feed shows every engage item (incl. DRAFT)
      // and `awaiting`/`settled` stay subsets of it.
      postWhere.state = { not: 'DRAFT' };
    }

    const sentWhere: Prisma.EngageSentReplyWhereInput = {
      organizationId,
      projectId: dto.projectId ?? null,
      post: postWhere,
      // Apply platform filter via the linked opportunity's platform field, merged
      // with the EXPIRED-state sub-filter above when both are present.
      ...((dto.platform || opportunityWhere) && {
        opportunity: {
          ...(dto.platform && { platform: dto.platform }),
          ...opportunityWhere,
        },
      }),
    };

    return { postWhere, sentWhere };
  }

  async listSentReplies(organizationId: string, dto: ListSentDto) {
    const page = dto.page ?? 1;
    const limit = dto.limit ?? 20;
    const offset = (page - 1) * limit;

    // The list shows DRAFT working-copies in the default "All" view too, so
    // `awaiting` (which always includes DRAFT) can never return more rows than the
    // unfiltered list.
    const { sentWhere: where } = this._buildSentReplyFilter(
      organizationId,
      dto,
      {
      includeDrafts: true,
      }
    );

    const [items, total] = await Promise.all([
      this._sentReply.model.engageSentReply.findMany({
        where,
        include: {
          post: {
            select: {
              id: true,
              content: true,
              state: true,
              executionProtocol: true,
              sendIntentId: true,
              releaseURL: true,
              publishDate: true,
              impressions: true,
              trafficScore: true,
              analytics: true,
              lastMetricsFetchAt: true,
              // Why the last send attempt did not go out, surfaced as `lastError`.
              // Read ONLY together with `state`: a DRAFT carrying this reads
              // "still sendable, and here is what went wrong", which is the whole
              // difference between that row and one the user never sent. Without
              // it, someone who closed the page mid-send came back to a draft
              // that explains nothing. See recordReplyAttemptFailure.
              error: true,
              // settings carries engageAuthor for manual replies posted from an
              // account that isn't a connected integration (integrationId=null).
              settings: true,
              integration: {
                select: {
                  id: true,
                  name: true,
                  providerIdentifier: true,
                  picture: true,
                  // profile (@handle) + internalId (numeric X id) let us build a
                  // unified replyAuthor from the integration when it authored the reply.
                  profile: true,
                  internalId: true,
                },
              },
            },
          },
          opportunity: {
            select: {
              id: true,
              platform: true,
              externalPostUrl: true,
              title: true,
              postContent: true,
              authorUsername: true,
              authorDisplayName: true,
              authorFollowers: true,
              authorAvatarUrl: true,
              postPublishedAt: true,
            },
          },
        },
        // Newest reply FIRST by when the reply actually went out, not by when the
        // row was created: every publish-success commit re-stamps Post.publishDate
        // to the real send time, so a reply drafted days ago and sent today belongs
        // at the top — createdAt would bury it. QUEUE rows keep their scheduled
        // (future) publishDate and therefore lead the list, which is what the
        // "upcoming first" reading of a sent feed expects; DRAFT rows sort on the
        // date they were saved with. Stable tiebreaker so `locateSentReply` can
        // reproduce the exact page index for replies sharing the same publishDate.
        orderBy: [{ post: { publishDate: 'desc' } }, { id: 'desc' }],
        skip: offset,
        take: limit,
      }),
      this._sentReply.model.engageSentReply.count({ where }),
    ]);

    // Attach the keywords this org matched on the opportunity (shown on the sent
    // card so the user remembers why they replied). matchedKeywords is per-org,
    // living on EngageOpportunityState — joined here by (organizationId,
    // opportunityId) rather than via the opportunity, since the SentReply links
    // to the shared opportunity, not the org's state row. One bounded query.
    const oppIds = items.map((it) => it.opportunity.id);
    const states = oppIds.length
      ? (await this._oppState.model.engageOpportunityState.findMany({
          where: {
            organizationId,
            projectId: dto.projectId ?? null,
            opportunityId: { in: oppIds },
          },
          select: {
            opportunityId: true,
            matchedKeywords: true,
            // Per-org lifecycle status of the opportunity (NEW/REPLIED/SCHEDULED/…),
            // surfaced on the sent card so the frontend can reflect the org's state.
            status: true,
            // The org's full version history of AI-generated reply drafts for this
            // opportunity — returned so the frontend can show past generations.
            generationHistory: true,
          },
        })) ?? []
      : [];
    const keywordsByOpp = new Map(
      states.map((s) => [s.opportunityId, s.matchedKeywords])
    );
    // Per-org opportunity status, attached to the opportunity object below.
    const statusByOpp = new Map(states.map((s) => [s.opportunityId, s.status]));
    // newest-first so the UI lists the most recent generation at the top.
    const historyByOpp = new Map(
      states.map((s) => [
        s.opportunityId,
        normalizeGenerationHistory(s.generationHistory),
      ])
    );

    // Attach a flat, frontend-friendly `metrics` object (every per-platform field
    // present) derived from the verbose Post.analytics array, so the UI can read
    // e.g. metrics.bookmarks directly. Post.analytics is kept for compatibility.
    const itemsWithMetrics = items.map((it) => {
      const opportunity = {
        ...it.opportunity,
        status: statusByOpp.get(it.opportunity.id) ?? null,
        matchedKeywords: keywordsByOpp.get(it.opportunity.id) ?? [],
        generationHistory: historyByOpp.get(it.opportunity.id) ?? [],
      };
      if (!it.post) return { ...it, opportunity };
      // Surface the reply author (the account that posted the reply) as a clean
      // `replyAuthor` field, and drop the raw `settings` blob from the response.
      // `error` is renamed on the way out: the column holds the row's own error
      // whether that error CLOSED the row or merely annotates an attempt, and
      // `lastError` names the reading the client must apply — the last
      // attempt's reason, interpreted through `state`.
      const { settings, error, ...postRest } = it.post;
      return {
        ...it,
        opportunity,
        post: {
          ...postRest,
          lastError: error ?? null,
          replyAuthor: resolveReplyAuthor(it.post.integration, settings),
          metrics: normalizeReplyMetrics(
            it.opportunity.platform,
            it.post.analytics,
            it.post.impressions,
            it.post.trafficScore
          ),
        },
      };
    });

    return { items: itemsWithMetrics, total, page, limit };
  }

  // Cross-org Engage reply list for the admin console (GET /admin/engage/sent).
  // Anchored on EngageSentReply just like the org-scoped listSentReplies, but
  // NOT locked to a single org / project — an optional organizationId (string or
  // string[]) narrows it, otherwise every org's replies are returned. `platform`
  // filters via the linked opportunity, `state` via the reply Post. Returns the
  // admin envelope { results, total, page, pageSize, totalPages } to match
  // getAllPostsList (AdminPostsController), enriched with org + author info.
  // ── Broken-address triage (admin) ──────────────────────────────────────────
  // See docs/admin-engage-opportunities.md. Driven by the browser extension,
  // which is the only place a LinkedIn address can be re-resolved: those pages
  // are members-only, so no server-side job can read them.

  /**
   * Opportunities whose stored address can never be replied to: an entity page's
   * post LIST (…/company/<slug>/posts/ and the school/showcase equivalents), or
   * no address at all.
   *
   * Matched as a substring rather than a regex so it works identically on any
   * database Prisma targets; the single-post forms (/posts/, /pulse/,
   * /feed/update/) never contain these fragments.
   */
  private brokenUrlFilter(): Prisma.EngageOpportunityWhereInput {
    return {
      OR: [
        { externalPostUrl: '' },
        { externalPostUrl: { contains: 'linkedin.com/company/' } },
        { externalPostUrl: { contains: 'linkedin.com/school/' } },
        { externalPostUrl: { contains: 'linkedin.com/showcase/' } },
      ],
    };
  }

  /**
   * Which of these opportunities cost someone something.
   *
   * THE definition of "paid work", in one place, because both the listing (which
   * decides what an operator is shown) and the delete (which decides what is
   * destroyed) must agree — a row judged free by one and paid by the other is
   * exactly how paid work gets deleted.
   *
   * Three independent signals, ANY of which counts:
   *   1. an EngageSentReply — a reply was sent, or is queued to be;
   *   2. a non-empty generationHistory on any of its states;
   *   3. ANY engage_reply BillingRecord, whatever its status.
   *
   * (3) is not filtered by status even though 'released' means the reservation
   * was returned: releaseReplyGeneration fires both when generateDraft threw
   * (nothing produced) and when queueAutoReply failed to persist a draft that
   * WAS produced, and those are indistinguishable in the data. A draft that
   * exists must never be deleted, so the charge row alone spares the row.
   */
  private async opportunityIdsWithPaidWork(
    ids: string[],
    tx?: Prisma.TransactionClient
  ): Promise<Set<string>> {
    if (!ids.length) return new Set();
    const [replies, states, charges] = await Promise.all([
      (tx?.engageSentReply ?? this._sentReply.model.engageSentReply).findMany({
        where: { opportunityId: { in: ids } },
        select: { opportunityId: true },
      }),
      (tx?.engageOpportunityState ?? this._oppState.model.engageOpportunityState).findMany({
        where: { opportunityId: { in: ids }, generationHistory: { not: Prisma.DbNull } },
        select: { opportunityId: true, generationHistory: true },
      }),
      (tx?.billingRecord ?? this._billingRecord.model.billingRecord).findMany({
        where: { relatedId: { in: ids }, businessType: 'engage_reply' },
        select: { relatedId: true },
      }),
    ]);

    const paid = new Set<string>();
    for (const r of replies) paid.add(r.opportunityId);
    for (const s of states) {
      // `not: DbNull` still lets through JSON null and an empty array.
      if (Array.isArray(s.generationHistory) && s.generationHistory.length > 0) {
        paid.add(s.opportunityId);
      }
    }
    for (const c of charges) if (c.relatedId) paid.add(c.relatedId);
    return paid;
  }

  async deleteStaleLowScoreOpportunities(
    cutoff: Date,
    minScore: number
  ): Promise<number> {
    const eligible: Prisma.EngageOpportunityWhereInput = {
      createdAt: { lt: cutoff },
      postPublishedAt: { lt: cutoff },
      sentReplies: { none: {} },
      referencedByPosts: { none: {} },
      states: {
        some: {},
        none: {
          OR: [
            { status: { notIn: ['EXPIRED', 'DISMISSED'] } },
            { score: { gte: minScore } },
            { createdAt: { gte: cutoff } },
            { bookmarked: true },
          ],
        },
      },
    };

    const limit = 500;
    let deleted = 0;
    let afterId: string | undefined;
    while (deleted < limit) {
      const take = limit - deleted;
      const page = await sendTransaction(this._tx.model, async (tx) => {
        const candidates = await tx.engageOpportunity.findMany({
          where: { ...eligible, ...(afterId && { id: { gt: afterId } }) },
          orderBy: { id: 'asc' },
          take,
          select: { id: true },
        });
        const ids = candidates.map(({ id }) => id);
        const paid = await this.opportunityIdsWithPaidWork(ids, tx);
        const ungenerated = ids.filter((id) => !paid.has(id));
        // This transaction reads the ledger before deleting the target. The
        // reservation transaction reads the target before inserting a ledger
        // row, so concurrent generation and deletion cannot both commit.
        const result = ungenerated.length
          ? await tx.engageOpportunity.deleteMany({
              where: { ...eligible, id: { in: ungenerated } },
            })
          : { count: 0 };
        return { count: result.count, ids };
      });
      deleted += page.count;
      if (page.ids.length < take) break;
      afterId = page.ids[page.ids.length - 1];
    }
    return deleted;
  }

  private xhsNotesFor(organizationId: string): Prisma.EngageOpportunityWhereInput {
    if (!organizationId) throw new BadRequestException('ORGANIZATION_REQUIRED');
    return { platform: 'xiaohongshu', deletedAt: null, states: { some: { organizationId } } };
  }

  async listXhsNotes(organizationId: string, { page, pageSize, onlyBrokenUrls, noteId }: XhsTargetQueryDto) {
    const where = {
      ...this.xhsNotesFor(organizationId),
      // A note ID must also find signed addresses that have already been refreshed.
      ...(noteId ? { externalPostId: noteId } : onlyBrokenUrls
        ? { externalPostUrl: { startsWith: 'https://www.xiaohongshu.com/search_result_ai?' } }
        : {}),
    };
    const notes = this._opportunity.model.engageOpportunity;
    const [items, total] = await Promise.all([
      notes.findMany({
        where, skip: (page - 1) * pageSize, take: pageSize,
        orderBy: [{ postPublishedAt: 'desc' }, { id: 'asc' }],
        select: { id: true, platform: true, externalPostId: true, externalPostUrl: true, authorUsername: true, postContent: !noteId },
      }),
      // (platform, externalPostId) is unique. The first page already gives the count.
      noteId && page === 1 ? undefined : notes.count({ where }),
    ]);
    return { items, total: total ?? items.length, page, pageSize };
  }

  async repairXhsNotes(organizationId: string, items: XhsTargetRepairDto['items']) {
    const scope = this.xhsNotesFor(organizationId);
    const repairs = items.map(({ id, externalPostUrl, previousUrl }) => {
      const externalPostId = xhsDetailId(externalPostUrl);
      if (!externalPostId) throw new BadRequestException('INVALID_XIAOHONGSHU_DETAIL_URL');
      if (!previousUrl) throw new BadRequestException('XIAOHONGSHU_PREVIOUS_URL_REQUIRED');
      return {
        where: { ...scope, id, externalPostId, externalPostUrl: previousUrl },
        data: { externalPostUrl },
      };
    });
    let updated = 0;
    for (const repair of repairs) {
      const res = await this._opportunity.model.engageOpportunity.updateMany(repair);
      updated += res.count;
    }
    return { updated };
  }

  async listOpportunitiesForAdmin(query: {
    platform?: string;
    page?: number;
    pageSize?: number;
    onlyBrokenUrls?: boolean;
  }) {
    const page = query.page ?? 1;
    const pageSize = query.pageSize ?? 25;

    const where: Prisma.EngageOpportunityWhereInput = {
      deletedAt: null,
      ...(query.platform ? { platform: query.platform } : {}),
      ...(query.onlyBrokenUrls ? this.brokenUrlFilter() : {}),
    };

    const [rows, total] = await Promise.all([
      this._opportunity.model.engageOpportunity.findMany({
        where,
        skip: (page - 1) * pageSize,
        take: pageSize,
        orderBy: { postPublishedAt: 'desc' },
        select: {
          id: true,
          platform: true,
          externalPostId: true,
          externalPostUrl: true,
          postContent: true,
          authorDisplayName: true,
          // The repair handle for a row that stored no address at all: its
          // author's recent-activity page is a post list the extension can
          // re-read and match the stored content against. Without it those rows
          // are unrepairable, and they are exactly the ones that reach the reply
          // queue with nowhere to send to.
          authorUsername: true,
          postPublishedAt: true,
          // Surfaced here on purpose. This is the column's audit trail: the
          // admin list is where someone can ask "which posts did the detectors
          // close, and were they right", which is the whole reason the verdict
          // lands on a row that stays visible instead of on `deletedAt`.
          repliesDisabledAt: true,
        },
      }),
      this._opportunity.model.engageOpportunity.count({ where }),
    ]);

    const paid = await this.opportunityIdsWithPaidWork(rows.map((r) => r.id));

    return {
      items: rows.map((r) => ({
        ...r,
        postPublishedAt: r.postPublishedAt?.toISOString?.() ?? null,
        // The extension triages on this: > 0 means repair the address (paid work
        // is waiting on it), 0 means the row is safe to retire. It is a flag
        // reported as a count, not a reply tally — see opportunityIdsWithPaidWork.
        replyCount: paid.has(r.id) ? 1 : 0,
      })),
      total,
      page,
      pageSize,
    };
  }

  /**
   * Rewrite verified addresses. Idempotent: re-sending the same pair updates
   * nothing new and is not an error, so a partially-failed batch can be re-run.
   *
   * Only externalPostUrl is touched. externalPostId backs
   * @@unique([platform, externalPostId]) and is the identity the extension
   * verified the new address against — re-keying a row is a separate migration.
   */
  async repairOpportunityUrlsForAdmin(items: { id: string; externalPostUrl: string }[]) {
    let updated = 0;
    for (const item of items) {
      const res = await this._opportunity.model.engageOpportunity.updateMany({
        where: { id: item.id, deletedAt: null, platform: { not: 'xiaohongshu' } },
        data: { externalPostUrl: item.externalPostUrl },
      });
      updated += res.count;
    }
    return { updated };
  }

  /**
   * Retire rows that produced no paid work, cascading to their states.
   *
   * The caller's own filtering is NOT trusted: it is a browser extension whose
   * counts are as old as its last list call, so every id is re-checked here, at
   * delete time. A row that gained a reply in between is skipped and counted,
   * never deleted. EngageSentReply is not cascaded in the schema either, so even
   * a bug here meets a foreign-key refusal rather than destroying a paid reply.
   */
  async deleteOpportunitiesForAdmin(ids: string[]) {
    const paid = await this.opportunityIdsWithPaidWork(ids);
    const deletable = ids.filter((id) => !paid.has(id));
    if (!deletable.length) return { deleted: 0, skipped: ids.length };

    const res = await this._opportunity.model.engageOpportunity.deleteMany({
      where: { id: { in: deletable } },
    });
    return { deleted: res.count, skipped: ids.length - deletable.length };
  }

  /**
   * Clear `repliesDisabledAt` — the ONE reactivation path for a post the
   * detectors closed, and deliberately an admin-only one.
   *
   * The column is written on the word of a browser extension reporting what it
   * saw on a page, through seven platform detectors, six of them new. A false
   * positive there costs EVERY tenant the automated replies on a perfectly open
   * post, and until now nothing but a hand-written UPDATE could undo it (see
   * the column's note in schema.prisma). This is that UPDATE, made reviewable.
   *
   * **Reopening the closed replies is part of the undo, not an extra.** The
   * stamp alone would restore almost nothing: pickAutoReplyCandidates skips an
   * opportunity this org/project already has a reply row for, so the org whose
   * poster made the false report would never draft against it again — its one
   * reply would simply stay ERROR forever. Only replies THIS verdict closed are
   * reopened, identified by the error prefix the same write stamped
   * ({@link REPLIES_DISABLED_ERROR_PREFIX}); a reply that failed for any other
   * reason keeps its own error and stays closed.
   *
   * Cross-org, matching the write it undoes: the stamp closed replies belonging
   * to whichever orgs had one parked, and leaving those shut while the row goes
   * back into circulation would be a half-undo nobody can see.
   *
   * Idempotent: a row that is not stamped is counted as untouched rather than
   * rewritten, so `restored` reports real work.
   */
  async restoreOpportunityRepliesForAdmin(
    ids: string[]
  ): Promise<{ restored: number; repliesReopened: number }> {
    if (!ids.length) return { restored: 0, repliesReopened: 0 };

    // Read OUTSIDE the transaction, exactly as markOpportunityRepliesDisabled
    // does: Post carries no opportunityId, so the reply rows are the only route
    // from an opportunity to the posts to reopen.
    const parked = await this._sentReply.model.engageSentReply.findMany({
      where: { opportunityId: { in: ids } },
      select: { postId: true, organizationId: true },
    });

    return sendTransaction(this._tx.model, async (tx) => {
      const byOrganization = new Map<string, string[]>();
      for (const reply of parked) {
        const postIds = byOrganization.get(reply.organizationId) ?? [];
        postIds.push(reply.postId);
        byOrganization.set(reply.organizationId, postIds);
      }
      const eligiblePostIds: string[] = [];
      for (const organizationId of [...byOrganization.keys()].sort()) {
        if (this._sendModes) {
          const mode = await this._sendModes.lockModeIn(tx, organizationId);
          // Repairing a shared opportunity does not authorize new legacy sends.
          if (mode.mode !== 'AUTONOMOUS' || !mode.autonomousAllowed || mode.transition) continue;
        }
        eligiblePostIds.push(...byOrganization.get(organizationId)!);
      }
      // `repliesDisabledAt: { not: null }` rather than a blind update, so an
      // untouched row is reported as untouched.
      const cleared = await tx.engageOpportunity.updateMany({
        where: { id: { in: ids }, repliesDisabledAt: { not: null } },
        data: { repliesDisabledAt: null },
      });

      let repliesReopened = 0;
      if (parked.length) {
        // ERROR → QUEUE puts the reply back within claimDueEngageReplies' reach:
        // the close already nulled `releaseId`, so nothing else is holding it.
        // `releaseURL: null` and `deletedAt: null` are re-asserted here because
        // a reply that DID go out (or was removed afterwards) must never be
        // re-sent, however its error text reads.
        const reopened = eligiblePostIds.length ? await tx.post.updateMany({
          where: {
            id: { in: eligiblePostIds },
            sendIntentId: null,
            AND: [legacyExecutionWhere()],
            state: 'ERROR',
            deletedAt: null,
            releaseURL: null,
            error: { startsWith: REPLIES_DISABLED_ERROR_PREFIX },
          },
          data: { state: 'QUEUE', error: null },
        }) : { count: 0 };
        repliesReopened = reopened.count;
      }

      return { restored: cleared.count, repliesReopened };
    });
  }

  async listSentRepliesForAdmin(query: {
    page?: number;
    pageSize?: number;
    organizationId?: string | string[];
    platform?: string;
    externalPostUrl?: string;
    state?: State;
    // Tri-state on the SHARED opportunity's `repliesDisabledAt`: true = only
    // posts the platform was reported as closed to replies, false = only open
    // ones, undefined = no filter. Answers the question this list is opened
    // with — "which of these stopped going out because the box is shut, and
    // which failed for their own reasons" — which `state=ERROR` alone cannot.
    repliesDisabled?: boolean;
    sortOrder?: 'asc' | 'desc';
  }) {
    const page = query.page ?? 1;
    const pageSize = query.pageSize ?? 20;
    const offset = (page - 1) * pageSize;
    const sortOrder = query.sortOrder ?? 'desc';

    const postWhere: Prisma.PostWhereInput = {
      source: 'engage',
      ...(query.state ? { state: query.state } : {}),
    };

    // Normalised so a pasted `twitter.com/u/status/1?s=20` matches the row
    // stored as `x.com/u/status/1`; a no-op for any other platform's URL. A
    // substring match, so a bare status id finds the post too.
    const urlQuery = query.externalPostUrl?.trim();
    const normalizedUrl = urlQuery
      ? normalizeExternalPostUrl('x', urlQuery)
      : undefined;

    // Both filters narrow the SAME relation, so they must be merged into one
    // `opportunity` object — written as two keys, the second would silently
    // overwrite the first and drop a filter the caller asked for.
    const opportunityWhere: Prisma.EngageOpportunityWhereInput = {
      ...(query.platform ? { platform: query.platform } : {}),
      ...(normalizedUrl
        ? {
            externalPostUrl: {
              contains: normalizedUrl,
              mode: 'insensitive' as const,
            },
          }
        : {}),
      // `undefined` means "no filter", so the check is against undefined rather
      // than falsiness — `false` is a filter of its own (only open posts), and
      // treating it as absent would answer a question nobody asked.
      ...(query.repliesDisabled === undefined
        ? {}
        : {
            repliesDisabledAt: query.repliesDisabled ? { not: null } : null,
          }),
    };

    const where: Prisma.EngageSentReplyWhereInput = {
      ...(query.organizationId
        ? {
            organizationId: Array.isArray(query.organizationId)
              ? { in: query.organizationId }
              : query.organizationId,
          }
        : {}),
      post: postWhere,
      ...(Object.keys(opportunityWhere).length
        ? { opportunity: opportunityWhere }
        : {}),
    };

    const [items, total] = await Promise.all([
      this._sentReply.model.engageSentReply.findMany({
        where,
        include: {
          organization: {
            select: {
              id: true,
              name: true,
              users: {
                where: {
                  role: { in: ['SUPERADMIN', 'ADMIN'] },
                  disabled: false,
                },
                orderBy: { role: 'asc' },
                take: 1,
                select: { userId: true },
              },
            },
          },
          post: {
            select: {
              id: true,
              content: true,
              state: true,
              releaseURL: true,
              publishDate: true,
              createdAt: true,
              impressions: true,
              trafficScore: true,
              analytics: true,
              lastMetricsFetchAt: true,
              settings: true,
              integration: {
                select: {
                  id: true,
                  name: true,
                  providerIdentifier: true,
                  picture: true,
                  profile: true,
                  internalId: true,
                },
              },
            },
          },
          opportunity: {
            select: {
              id: true,
              platform: true,
              externalPostUrl: true,
              title: true,
              postContent: true,
              authorUsername: true,
              authorDisplayName: true,
              authorFollowers: true,
              authorAvatarUrl: true,
              postPublishedAt: true,
              // Why a reply row carries a column that lives on the shared
              // opportunity: this list is where an operator lands when someone
              // reports "my replies stopped going out", and a closed reply box
              // is the answer in the one case where the post itself still looks
              // fine. It is also the trigger for the undo —
              // PATCH /admin/engage/opportunities/replies-disabled.
              repliesDisabledAt: true,
            },
          },
        },
        // Deliberately NOT the org-facing listSentReplies ordering: that one sorts
        // on the reply post's publishDate (when it went out), which is the right
        // axis for a user's feed. The admin console is a triage tool — an operator
        // asks "what came in around the time of the report", and `sortOrder` flips
        // the window open at either end — so it stays on the row's own createdAt.
        // Stable tiebreaker (id) keeps pages deterministic.
        orderBy: [{ createdAt: sortOrder }, { id: 'desc' }],
        skip: offset,
        take: pageSize,
      }),
      this._sentReply.model.engageSentReply.count({ where }),
    ]);

    const results = items.map(
      ({ organization, post, opportunity, ...rest }) => {
      const base = {
        id: rest.id,
        createdAt: rest.createdAt,
        projectId: rest.projectId,
        matchedKeywords: rest.matchedKeywords,
        platform: opportunity.platform,
        organization: { id: organization.id, name: organization.name },
        userId: organization.users[0]?.userId ?? null,
        opportunity,
      };
      if (!post) return { ...base, post: null };
      const { settings, ...postRest } = post;
      return {
        ...base,
        post: {
          ...postRest,
          replyAuthor: resolveReplyAuthor(post.integration, settings),
          metrics: normalizeReplyMetrics(
            opportunity.platform,
            post.analytics,
            post.impressions,
            post.trafficScore
          ),
        },
      };
      }
    );

    return {
      results,
      total,
      page,
      pageSize,
      totalPages: Math.ceil(total / pageSize),
    };
  }

  async locateSentReply(organizationId: string, dto: LocateSentReplyDto) {
    const limit = dto.limit ?? 20;

    // Mirror the `where` from `listSentReplies` exactly — including DRAFT in the
    // "All" view, so a draft row can be located on the same page the list shows it.
    const { sentWhere: where } = this._buildSentReplyFilter(
      organizationId,
      dto,
      {
      includeDrafts: true,
      }
    );

    const target = await this._sentReply.model.engageSentReply.findFirst({
      where: { ...where, id: dto.sentReplyId },
      select: { id: true, post: { select: { publishDate: true } } },
    });

    if (!target) {
      const total = await this._sentReply.model.engageSentReply.count({
        where,
      });
      return {
        found: false as const,
        page: null as number | null,
        position: null as number | null,
        total,
        limit,
        totalPages: Math.ceil(total / limit),
      };
    }

    // The publishDate predicates go through `AND` rather than being merged into
    // the `post` filter: a `date` window already put a `publishDate: { gte }` on
    // that same object, and spreading a second one would silently drop the window.
    const targetPublishDate = target.post.publishDate;
    const [precedingByPublishDate, precedingById, total] = await Promise.all([
      // Replies with a strictly newer publishDate come before target in desc order.
      this._sentReply.model.engageSentReply.count({
        where: {
          ...where,
          AND: [{ post: { publishDate: { gt: targetPublishDate } } }],
        },
      }),
      // Ties on publishDate: id desc, so higher id = earlier in list.
      this._sentReply.model.engageSentReply.count({
        where: {
          ...where,
          id: { gt: target.id },
          AND: [{ post: { publishDate: targetPublishDate } }],
        },
      }),
      this._sentReply.model.engageSentReply.count({ where }),
    ]);

    const position = precedingByPublishDate + precedingById + 1;
    const page = Math.ceil(position / limit);

    return {
      found: true as const,
      page,
      position,
      total,
      limit,
      totalPages: Math.ceil(total / limit),
    };
  }

  // Aggregate stats for sent replies, scoped by the same date/platform/status
  // filters as listSentReplies (no `date` → all-time). repliesCount, responseRate,
  // totalImpressions and avgLikes all reflect the selected window. NOTE: unlike the
  // list, the no-status ("All") scope here EXCLUDES DRAFT (includeDrafts defaults
  // false) — these are "发出回复" / sent-reply performance numbers, and a never-sent
  // draft has no impressions and would deflate the response rate.
  async getSentStats(
    organizationId: string,
    dto: {
      date?: string;
      startDate?: string;
      endDate?: string;
      platform?: string;
      status?: string;
      projectId?: string;
    } = {}
  ) {
    const { postWhere, sentWhere } = this._buildSentReplyFilter(
      organizationId,
      dto
    );

    // Totals and response rate via DB aggregation — no row cap.
    const [total, repliedCount, impressionsAgg, likeSample] = await Promise.all(
      [
      this._sentReply.model.engageSentReply.count({ where: sentWhere }),
      this._sentReply.model.engageSentReply.count({
        where: { ...sentWhere, authorReplied: true },
      }),
      // Impressions live on Post; sum across the windowed engage posts. The
      // platform filter goes through the post→engageSentReply→opportunity link.
      this._post.model.post.aggregate({
        where: {
          organizationId,
          // Match the project scope of `sentWhere` above: engage Posts carry the
          // same projectId as their EngageSentReply, so without this the
          // impressions/traffic totals sum org-wide while repliesCount/responseRate
          // are project-scoped — inconsistent numbers and a cross-project leak.
          projectId: dto.projectId ?? null,
          ...postWhere,
          ...(dto.platform
              ? {
                  engageSentReply: {
                    is: { opportunity: { platform: dto.platform } },
                  },
                }
            : {}),
        },
        _sum: { impressions: true, trafficScore: true },
      }),
      // Analytics is a JSON column; aggregating inside is database-specific.
      // Keep a bounded recent sample (1_000 most recent replies) just for the
      // avgLikes derivation — total/responseRate/impressions are now exact.
      this._sentReply.model.engageSentReply.findMany({
        where: sentWhere,
        orderBy: { createdAt: 'desc' },
        take: 1_000,
        select: {
          post: { select: { analytics: true } },
          opportunity: { select: { platform: true } },
        },
      }),
      ]
    );

    const responseRate =
      total > 0 ? Math.round((repliedCount / total) * 100) : 0;
    const totalImpressions = impressionsAgg._sum.impressions ?? 0;
    const totalTrafficScore = Math.round(impressionsAgg._sum.trafficScore ?? 0);

    // 平均获赞 = AVG(X like_count) combined with AVG(Reddit score). Both are read
    // out of the analytics blob via the same platform-aware extractor.
    const likesPerReply = likeSample
      .map((r) => this._extractLikes(r.post?.analytics, r.opportunity.platform))
      .filter((v) => v > 0);

    const avgLikes =
      likesPerReply.length > 0
        ? Math.round(
            likesPerReply.reduce((s, v) => s + v, 0) / likesPerReply.length
          )
        : 0;

    return {
      repliesCount: total,
      responseRate,
      totalImpressions,
      totalTrafficScore,
      avgLikes,
    };
  }

  // Single round trip replacing the frontend's `listSentReplies({ platform,
  // limit: 1 })` x3 (for the x/reddit tab badges) plus a further x3 for the
  // all/settled/awaiting rollup badges. `byPlatform` respects the passed-in
  // `status` scope (mirrors fetchSentPlatformCounts' per-tab platform split);
  // `rollups` always recomputes settled/awaiting from `date` alone (ignoring
  // any passed-in `status`) since those badges need their own totals
  // regardless of which status tab is currently active.
  //
  // `awaitingBreakdown` (drafts/link/expired) only fires when `status=awaiting`
  // — it backs the Awaiting-review page's own Drafts / Awaiting link / Expired
  // sub-tab badges, which are only ever visible while that page is open, so the
  // three extra counts stay off the hot path for every other status scope.
  // Rollup for the sent tabs' badges: total + byPlatform + rollups +
  // awaitingBreakdown under the /sent filter contract minus `status`/`platform`
  // (the breakdown axes here, not filters — narrowing by them is what
  // countSentReplies is for). Equivalent to countSentReplies with neither
  // filter set; kept as its own endpoint so the rollup contract is explicit
  // and a status/platform param can't silently skew the badges.
  async getSentCountsSummary(
    organizationId: string,
    dto: SentCountsSummaryDto = {}
  ) {
    return this.countSentReplies(organizationId, {
      projectId: dto.projectId,
      date: dto.date,
      startDate: dto.startDate,
      endDate: dto.endDate,
    });
  }

  // Filtered counts under EXACTLY the /sent filter contract, one round trip.
  // `total` honors every filter (status/platform/date included) — the same
  // number /sent returns. Each breakdown honors every filter EXCEPT its own
  // axis (applying it would zero the very badges the breakdown exists for):
  //   byPlatform        pins one platform per count; status/date still narrow.
  //   rollups           settled/awaiting with the status filter dropped;
  //                     platform/date still narrow.
  //   awaitingBreakdown drafts/link/expired — the awaiting rollup's sub-axis,
  //                     same status-less scoping as rollups.
  // Pagination fields are ignored (they can't change a count). All counts run
  // with includeDrafts to mirror the LIST, whose default view shows drafts.
  // Every count builds its own where-tree via _buildSentReplyFilter — no
  // shared mutable filter objects across the parallel queries.
  async countSentReplies(organizationId: string, dto: ListSentDto) {
    const where = (status?: string, platform?: string) =>
      this._buildSentReplyFilter(
        organizationId,
        {
          date: dto.date,
          // The exact bounds travel with the preset. Forgetting them here is
          // how a badge ends up counting all-time while the list it labels is
          // filtered to one day.
          startDate: dto.startDate,
          endDate: dto.endDate,
          projectId: dto.projectId,
          status,
          platform,
        },
        { includeDrafts: true }
      ).sentWhere;
    const count = (w: Prisma.EngageSentReplyWhereInput) =>
      this._sentReply.model.engageSentReply.count({ where: w });

    const [total, platformCounts, settled, awaiting, drafts, link, expired] =
      await Promise.all([
        count(where(dto.status, dto.platform)),
        Promise.all(
          REPLY_REPORTING_PLATFORMS.map((platform) =>
            count(where(dto.status, platform))
          )
        ),
        count(where('settled', dto.platform)),
        count(where('awaiting', dto.platform)),
        count(where('awaiting-draft', dto.platform)),
        count(where('awaiting-link', dto.platform)),
        count(where('awaiting-expired', dto.platform)),
      ]);

    return {
      total,
      byPlatform: Object.fromEntries(
        REPLY_REPORTING_PLATFORMS.map((p, i) => [p, platformCounts[i]])
      ) as Record<(typeof REPLY_REPORTING_PLATFORMS)[number], number>,
      rollups: { settled, awaiting },
      awaitingBreakdown: { drafts, link, expired },
    };
  }

  // Pull the "likes" metric out of a Post.analytics JSON blob. X stores it under
  // a like/favorite label; Reddit's equivalent is the post score. The sync writes
  // each metric as { label, data: [{ total, date }], percentageChange }.
  private _extractLikes(analytics: unknown, platform: string): number {
    if (!Array.isArray(analytics)) return 0;
    const wanted =
      platform === 'reddit' ? /score|upvote/i : /like|favorite|reaction/i;
    const entry = (
      analytics as Array<{
        label?: string;
        data?: Array<{ total?: string | number }>;
      }>
    ).find((a) => a.label && wanted.test(a.label));
    const raw = entry?.data?.[entry.data.length - 1]?.total;
    const n =
      typeof raw === 'string'
        ? parseInt(raw, 10)
        : typeof raw === 'number'
        ? raw
        : 0;
    return Number.isFinite(n) ? n : 0;
  }

  // Dashboard panel ① "Engage Performance": reply count, response rate,
  // impressions, traffic index, total likes/upvotes, per-platform split, and the
  // single best reply — all scoped to the optional platform + date window
  // (default all-time). Pass any REPLY_REPORTING_PLATFORMS value for the UI
  // tab/chip scope; `platformSplit`/`impressionsByPlatform`/`trafficByPlatform`
  // always break down across every engage platform, not just x/reddit.
  async getDashboardSummary(
    organizationId: string,
    opts: { projectId?: string; platform?: string; date?: string } = {}
  ) {
    const platform = opts.platform;
    const platformFilter = platform ? { opportunity: { platform } } : {};
    const dateWindow = engageDateWindow({ date: opts.date });
    // Optional project scope. Folded into the related Post filter (Post.projectId)
    // so every EngageSentReply query below inherits it via `post.is`; the two
    // direct Post aggregates apply it on their own top-level where. Omitted =
    // organization-wide (legacy behavior).
    const projectFilter = opts.projectId ? { projectId: opts.projectId } : {};

    // Reply-count + best-reply metrics: only replies actually SENT (`PUBLISHED`,
    // excludes future-scheduled QUEUE and errored), within the date window.
    const sentPostFilter = {
      is: {
        source: 'engage',
        state: 'PUBLISHED',
        ...dateWindow,
        ...projectFilter,
      } as Prisma.PostWhereInput,
    };
    // Window filter for the totals/response-rate scope: any SENT/attempted state
    // but NOT unsent DRAFT working-copies (a draft is not a reply, so it must not
    // inflate the response-rate denominator).
    const windowedPostFilter = {
      is: {
        source: 'engage',
        state: { not: 'DRAFT' },
        ...dateWindow,
        ...projectFilter,
      } as Prisma.PostWhereInput,
    };

    const [
      total,
      repliedCount,
      sentReplies,
      sentByPlatform,
      totalPostAgg,
      aggByPlatform,
      replyRows,
      bestReplyRows,
    ] = await Promise.all([
        // Response-rate DENOMINATOR. Removed replies are excluded, and the
        // reason is structural rather than cosmetic: `authorReplied` is only
        // ever set by the metrics sync, which now skips removed replies — so a
        // removed reply can never enter the numerator, no matter what happens.
        // Left in the denominator it would drag response rate down by exactly
        // the removal rate, and the panel would end up measuring how strict the
        // communities are instead of how good the replies are. Nobody can reply
        // to a comment they cannot see.
        this._sentReply.model.engageSentReply.count({
          where: {
            organizationId,
            post: windowedPostFilter,
            removedAt: null,
            ...platformFilter,
          },
        }),
        this._sentReply.model.engageSentReply.count({
        where: {
          organizationId,
          post: windowedPostFilter,
          removedAt: null,
          authorReplied: true,
          ...platformFilter,
        },
        }),
        this._sentReply.model.engageSentReply.count({
          where: { organizationId, post: sentPostFilter, ...platformFilter },
        }),
        // Per-platform SENT-reply counts across every engage platform (not just
        // x/reddit) — powers `platformSplit`. One scoped count per platform stands
        // in for a group-by, same pattern as countSentReplies/getOpportunityCountsSummary.
        Promise.all(
          REPLY_REPORTING_PLATFORMS.map((p) =>
            this._sentReply.model.engageSentReply.count({
              where: {
                organizationId,
                post: sentPostFilter,
                opportunity: { platform: p },
              },
            })
          )
        ),
        // Headline impressions + traffic for the selected UI scope + date window.
        this._post.model.post.aggregate({
          where: {
            organizationId,
            source: 'engage',
            ...dateWindow,
            ...projectFilter,
            ...(platform
              ? { engageSentReply: { is: { opportunity: { platform } } } }
              : {}),
          },
          _sum: { impressions: true, trafficScore: true },
        }),
        // Per-platform cumulative impressions + traffic across every engage
        // platform in window. Queried directly per platform (not `total - x`) —
        // with 5 non-x/reddit engage platforms now live, that subtraction would
        // silently fold all of their impressions/traffic into whichever platform
        // got queried last.
        Promise.all(
          REPLY_REPORTING_PLATFORMS.map((p) =>
            this._post.model.post.aggregate({
              where: {
                organizationId,
                source: 'engage',
                ...dateWindow,
                ...projectFilter,
                engageSentReply: { is: { opportunity: { platform: p } } },
              },
              _sum: { impressions: true, trafficScore: true },
            })
          )
        ),
        // Likes/upvotes for the selected UI scope + window. Analytics is JSON, so use
        // the same platform-aware extractor as sent stats after loading the rows.
        this._sentReply.model.engageSentReply.findMany({
          where: { organizationId, post: windowedPostFilter, ...platformFilter },
          select: {
            opportunity: { select: { platform: true } },
            post: { select: { analytics: true } },
          },
        }),
        // All sent replies, to pick the single best one (most likes/upvotes).
        this._sentReply.model.engageSentReply.findMany({
          where: { organizationId, post: sentPostFilter, ...platformFilter },
          select: {
            opportunity: {
              select: {
                id: true,
                platform: true,
                externalPostUrl: true,
                authorUsername: true,
                authorDisplayName: true,
                authorAvatarUrl: true,
              },
            },
          post: {
            select: { content: true, releaseURL: true, analytics: true },
          },
          },
        }),
      ]);

    const platformIndex = (p: (typeof REPLY_REPORTING_PLATFORMS)[number]) =>
      REPLY_REPORTING_PLATFORMS.indexOf(p);
    const xPostAgg = aggByPlatform[platformIndex('x')];
    const redditPostAgg = aggByPlatform[platformIndex('reddit')];

    const responseRate =
      total > 0 ? Math.round((repliedCount / total) * 100) : 0;

    let bestReply: {
      opportunityId: string;
      platform: string;
      content: string;
      likes: number;
      url: string | null;
      // Account info of the original post's author (the engagement source).
      author: {
        username: string;
        displayName: string | null;
        avatarUrl: string | null;
      };
    } | null = null;
    let bestLikes = 0;
    for (const r of bestReplyRows) {
      const likes = this._extractLikes(
        r.post?.analytics,
        r.opportunity.platform
      );
      if (likes > bestLikes) {
        bestLikes = likes;
        bestReply = {
          opportunityId: r.opportunity.id,
          platform: r.opportunity.platform,
          content: r.post?.content ?? '',
          likes,
          url: r.post?.releaseURL ?? r.opportunity.externalPostUrl ?? null,
          author: {
            username: r.opportunity.authorUsername,
            displayName: r.opportunity.authorDisplayName ?? null,
            avatarUrl: r.opportunity.authorAvatarUrl ?? null,
          },
        };
      }
    }

    const xImpressions = xPostAgg._sum.impressions ?? 0;
    const totalImpressions = totalPostAgg._sum.impressions ?? 0;

    return {
      // All-time count of SENT replies (PUBLISHED only).
      repliesCount: sentReplies,
      responseRate,
      xImpressions, // legacy X-only helper, kept for existing callers
      xTrafficIndex: Math.round(xPostAgg._sum.trafficScore ?? 0), // legacy X-only helper
      totalImpressions,
      totalTrafficScore: Math.round(totalPostAgg._sum.trafficScore ?? 0),
      totalLikes: replyRows.reduce(
        (sum, r) =>
          sum + this._extractLikes(r.post?.analytics, r.opportunity.platform),
        0
      ),
      // Full breakdown across every engage platform (not just x/reddit).
      impressionsByPlatform: REPLY_REPORTING_PLATFORMS.map((p, i) => ({
        platform: p,
        value: aggByPlatform[i]._sum.impressions ?? 0,
      })),
      trafficByPlatform: REPLY_REPORTING_PLATFORMS.map((p, i) => ({
        platform: p,
        value: Math.round(aggByPlatform[i]._sum.trafficScore ?? 0),
      })),
      platformSplit: Object.fromEntries(
        REPLY_REPORTING_PLATFORMS.map((p, i) => [p, sentByPlatform[i]])
      ) as Record<(typeof REPLY_REPORTING_PLATFORMS)[number], number>,
      bestReply,
    };
  }

  // Dashboard panel ② "Your Posts" overlay: Engage reply counts bucketed by
  // period (daily/weekly/monthly).
  async getDashboardRepliesTrend(
    organizationId: string,
    period: 'daily' | 'weekly' | 'monthly' = 'daily',
    projectId?: string
  ) {
    let rangeStart: Date;
    if (period === 'monthly') {
      rangeStart = dayjs.utc().subtract(11, 'month').startOf('month').toDate();
    } else if (period === 'weekly') {
      rangeStart = dayjs
        .utc()
        .subtract(11, 'week')
        .isoWeekday(1)
        .startOf('day')
        .toDate();
    } else {
      rangeStart = dayjs.utc().subtract(29, 'day').startOf('day').toDate();
    }

    const rows = await this._sentReply.model.engageSentReply.findMany({
      where: {
        organizationId,
        // Exclude unsent DRAFT working-copies — they are not replies and must not be
        // counted in the replies-per-day trend. Optional project scope via
        // Post.projectId; omitted = organization-wide.
        post: {
          is: {
            source: 'engage',
            state: { not: 'DRAFT' },
            publishDate: { gte: rangeStart },
            ...(projectId ? { projectId } : {}),
          },
        },
      },
      select: {
        opportunity: { select: { platform: true } },
        post: { select: { publishDate: true } },
      },
    });

    const buckets = new Map<
      string,
      { date: string; count: number; x: number; reddit: number }
    >();

    // Pre-seed continuous buckets so chart has zero-filled slots.
    if (period === 'monthly') {
      for (let i = 11; i >= 0; i--) {
        const d = dayjs.utc().subtract(i, 'month').format('YYYY-MM');
        buckets.set(d, { date: d, count: 0, x: 0, reddit: 0 });
      }
    } else if (period === 'weekly') {
      for (let i = 11; i >= 0; i--) {
        const d = dayjs
          .utc()
          .subtract(i, 'week')
          .isoWeekday(1)
          .format('YYYY-MM-DD');
        buckets.set(d, { date: d, count: 0, x: 0, reddit: 0 });
      }
    } else {
      for (let i = 29; i >= 0; i--) {
        const d = dayjs.utc().subtract(i, 'day').format('YYYY-MM-DD');
        buckets.set(d, { date: d, count: 0, x: 0, reddit: 0 });
      }
    }

    for (const r of rows) {
      if (!r.post?.publishDate) continue;
      const d = dayjs.utc(r.post.publishDate);
      let dateKey: string;
      switch (period) {
        case 'monthly':
          dateKey = d.format('YYYY-MM');
          break;
        case 'weekly':
          dateKey = d.isoWeekday(1).format('YYYY-MM-DD');
          break;
        default:
          dateKey = d.format('YYYY-MM-DD');
      }
      const b = buckets.get(dateKey);
      if (!b) continue;
      b.count++;
      // `count` covers every engage platform; x/reddit are broken out for the
      // chart's two named series only — a non-x/reddit platform (linkedin,
      // medium, devto, hackernews, quora) still counts toward `count` but is
      // deliberately NOT folded into either named bucket (it used to fall into
      // `x` via the `else` branch, mislabeling e.g. LinkedIn replies as X).
      if (r.opportunity.platform === 'reddit') b.reddit++;
      else if (r.opportunity.platform === 'x') b.x++;
    }

    return { period: period ?? 'daily', items: [...buckets.values()] };
  }

  // Dashboard panel ③ "Traffic from Engage": total traffic index (clicks) plus a
  // per-reply breakdown sorted by traffic, for the progress-bar list. Defaults to
  // all engage platforms; pass platform='x' for the X-only "X 流量指数汇总".
  async getDashboardTraffics(
    organizationId: string,
    opts: { projectId?: string; platform?: string; limit?: number } = {}
  ) {
    const limit = opts.limit ?? 10;
    const platform = opts.platform;
    const projectId = opts.projectId;

    const [agg, items] = await Promise.all([
      this._post.model.post.aggregate({
        where: {
          organizationId,
          source: 'engage',
          ...(projectId ? { projectId } : {}),
          ...(platform
            ? { engageSentReply: { is: { opportunity: { platform } } } }
            : {}),
        },
        _sum: { trafficScore: true },
      }),
      this._sentReply.model.engageSentReply.findMany({
        where: {
          organizationId,
          ...(platform ? { opportunity: { platform } } : {}),
          post: {
            is: {
              source: 'engage',
              trafficScore: { not: null },
              ...(projectId ? { projectId } : {}),
            },
          },
        },
        select: {
          opportunity: {
            select: { id: true, platform: true, externalPostUrl: true },
          },
          post: {
            select: {
              content: true,
              releaseURL: true,
              publishDate: true,
              trafficScore: true,
            },
          },
        },
        orderBy: { post: { trafficScore: 'desc' } },
        take: limit,
      }),
    ]);

    return {
      totalClicks: Math.round(agg._sum.trafficScore ?? 0),
      items: items.map((r) => ({
        opportunityId: r.opportunity.id,
        platform: r.opportunity.platform,
        content: r.post?.content ?? '',
        clicks: Math.round(r.post?.trafficScore ?? 0),
        time: r.post?.publishDate ?? null,
        url: r.post?.releaseURL ?? r.opportunity.externalPostUrl ?? null,
      })),
    };
  }

  // Panel ④ "Engage Impressions Trend" — impressions by publish date and
  // platform for engage posts. Period bucketing matches /dashboard/impressions
  // so the frontend can reuse the same chart component.
  async getDashboardImpressions(
    organizationId: string,
    period: 'daily' | 'weekly' | 'monthly' = 'daily',
    projectId?: string
  ) {
    const sinceDays =
      period === 'monthly' ? 365 : period === 'weekly' ? 90 : 30;
    const rangeStart = dayjs
      .utc()
      .subtract(sinceDays, 'day')
      .startOf('day')
      .toDate();

    const rows = await this._post.model.post.findMany({
      where: {
        organizationId,
        source: 'engage',
        // Exclude unsent DRAFT working-copies (no impressions; not a published post).
        state: { not: 'DRAFT' },
        publishDate: { gte: rangeStart },
        // Optional project scope via Post.projectId; omitted = organization-wide.
        ...(projectId ? { projectId } : {}),
      },
      select: {
        impressions: true,
        publishDate: true,
        engageSentReply: {
          select: { opportunity: { select: { platform: true } } },
        },
      },
    });

    const buckets = new Map<
      string,
      { date: string; platform: string; value: number }
    >();

    for (const row of rows) {
      if (!row.publishDate) continue;
      const d = dayjs.utc(row.publishDate);
      let dateKey: string;
      switch (period) {
        case 'weekly':
          dateKey = d.isoWeekday(1).format('YYYY-MM-DD');
          break;
        case 'monthly':
          dateKey = d.format('YYYY-MM');
          break;
        default:
          dateKey = d.format('YYYY-MM-DD');
      }

      const platform = row.engageSentReply?.opportunity?.platform ?? 'unknown';
      const key = `${dateKey}|${platform}`;
      const existing = buckets.get(key);
      if (existing) {
        existing.value += row.impressions ?? 0;
      } else {
        buckets.set(key, {
          date: dateKey,
          platform,
          value: row.impressions ?? 0,
        });
      }
    }

    const result = Array.from(buckets.values());
    result.sort(
      (a, b) =>
        a.date.localeCompare(b.date) || a.platform.localeCompare(b.platform)
    );
    return result;
  }

  // Panel ⑤ "Top engage sources" — top engage replies ranked by the per-platform
  // engagement metric: X by likes, Reddit by upvotes (descending). Deliberately
  // kept SEPARATE from /sent (listSentReplies): the panel only needs the reply
  // itself + the posting account + metrics, so this query skips the original-post
  // (opportunity) author fields and the per-org matchedKeywords join that /sent
  // carries. likes/upvotes live inside Post.analytics (extracted by
  // normalizeReplyMetrics), not as a sortable column, so we fetch the published
  // candidate set and rank in memory. With no platform filter each item ranks by
  // its own metric, so a mixed list still sorts sensibly.
  async getDashboardTopSources(
    organizationId: string,
    opts: { projectId?: string; platform?: string; limit?: number } = {}
  ) {
    const limit = opts.limit ?? 10;
    const platform = opts.platform;
    const projectId = opts.projectId;

    const rows = await this._sentReply.model.engageSentReply.findMany({
      where: {
        organizationId,
        ...(platform ? { opportunity: { platform } } : {}),
        post: {
          is: {
            source: 'engage',
            trafficScore: { not: null },
            ...(projectId ? { projectId } : {}),
          },
        },
      },
      select: {
        id: true,
        // Only the platform is needed (to pick the ranking metric) and the
        // external URL as a link fallback — no original-post author fields.
        opportunity: { select: { platform: true, externalPostUrl: true } },
        post: {
          select: {
            id: true,
            content: true,
            releaseURL: true,
            publishDate: true,
            impressions: true,
            trafficScore: true,
            analytics: true,
            // settings carries engageAuthor for manual replies; integration is
            // the connected account — together they resolve the reply author.
            settings: true,
            integration: {
              select: {
                id: true,
                name: true,
                providerIdentifier: true,
                picture: true,
                profile: true,
                internalId: true,
              },
            },
          },
        },
      },
    });

    // Reddit → upvotes, everything else (X) → likes; missing metrics rank as 0.
    const rankValue = (
      p: string,
      metrics: { likes?: number; upvotes?: number }
    ) => (p === 'reddit' ? metrics.upvotes ?? 0 : metrics.likes ?? 0);

    const items = rows.map((r) => {
      const p = r.opportunity?.platform ?? 'unknown';
      const metrics = normalizeReplyMetrics(
        p,
        r.post?.analytics,
        r.post?.impressions,
        r.post?.trafficScore
      );
      return {
        id: r.id,
        platform: p,
        post: {
          id: r.post?.id ?? null,
          content: r.post?.content ?? '',
          releaseURL:
            r.post?.releaseURL ?? r.opportunity?.externalPostUrl ?? null,
          publishDate: r.post?.publishDate ?? null,
          // The account that posted the reply (avatar + @handle), as in /sent.
          replyAuthor: resolveReplyAuthor(
            r.post?.integration ?? null,
            r.post?.settings ?? null
          ),
          metrics,
        },
        metric: rankValue(p, metrics),
      };
    });

    items.sort((a, b) => b.metric - a.metric);
    return { items: items.slice(0, limit), total: items.length };
  }

  async updateScheduledReply(
    organizationId: string,
    id: string,
    data: { content?: string; inputData?: object; publishDate?: Date; rescheduleLockoutMs?: number }
  ) {
    return sendTransaction(this._tx.model, async (tx) => {
      // Admission and legacy claims take this same lock before capturing content.
      if (this._sendModes) await this._sendModes.lockModeIn(tx, organizationId);
      const reply = await tx.engageSentReply.findFirst({
        where: { id, organizationId, removedAt: null }, include: { post: true },
      });
      if (!reply) throw new NotFoundException('Sent reply not found');
      const post = reply.post;
      const humanDraft = post.state === 'DRAFT' && post.sendOrigin !== 'AUTOMATION';
      if (post.sendIntentId || !isLegacyExecution(post.executionProtocol))
        throw new ConflictException('SEND_INTENT_IMMUTABLE');
      if (!['DRAFT', 'QUEUE'].includes(post.state))
        throw new BadRequestException('Reply has already been sent — cannot edit');
      // Saving an existing working copy is not a new reply claim. A sibling
      // send can own SCHEDULED while this original remains a private DRAFT.
      // Scheduling still requires the normal enqueue/claim path.
      if (post.state === 'DRAFT' && data.publishDate)
        throw new BadRequestException('A draft must be enqueued before it can be rescheduled');
      if (post.deletedAt || post.releaseId || post.claimedAt || post.releaseURL ||
          this._sendModes && (await this._sendModes.activeLegacyPostIdsIn(tx, organizationId)).includes(post.id))
        throw new ConflictException('LEGACY_CONTENT_DRAIN_REQUIRED');
      if (data.publishDate) {
        if (!Number.isFinite(data.publishDate.getTime()) || data.publishDate <= new Date())
          throw new BadRequestException('scheduledAt must be a future date');
        if (new Date(post.publishDate).getTime() - Date.now() < (data.rescheduleLockoutMs ?? 0))
          throw new BadRequestException('Post is too close to publication to reschedule');
        const platform = post.providerIdentifier || (post.integrationId && (await tx.integration.findFirst({
          where: { id: post.integrationId, organizationId }, select: { providerIdentifier: true },
        }))?.providerIdentifier);
        if (!platform) throw new BadRequestException('Integration not found or has been removed');
      }
      if (data.content !== undefined || data.inputData !== undefined || data.publishDate) {
        const changed = await tx.post.updateMany({
          where: { id: post.id, organizationId, state: post.state, sendIntentId: null,
            deletedAt: null, releaseId: null, releaseURL: null, claimedAt: null,
            contentRevision: post.contentRevision, routeRevision: post.routeRevision, publishDate: post.publishDate, AND: [legacyExecutionWhere()] },
          data: { ...(data.content !== undefined ? { content: data.content } : {}),
            ...(data.publishDate ? { publishDate: data.publishDate, sendTarget: withPublishNowRequestedAt(post.sendTarget, null) } : {}),
            contentRevision: { increment: 1 } },
        });
        if (changed.count !== 1) throw new ConflictException('SEND_REPLY_CHANGED');
        if (humanDraft || data.inputData !== undefined) await tx.engageSentReply.update({
          where: { id, organizationId, postId: post.id }, data: { inputData: humanDraft
            ? savedDraftInput(reply.inputData, data.inputData) as Prisma.InputJsonValue
            : data.inputData },
        });
      }
      return tx.engageSentReply.findFirst({ where: { id, organizationId }, include: {
        post: { select: { id: true, content: true, state: true, publishDate: true, publishMethod: true,
          integrationId: true, providerIdentifier: true, routeRevision: true, contentRevision: true,
          integration: { select: { providerIdentifier: true } } } },
      } });
    });
  }

  async getSentReplyByOpportunity(
    organizationId: string,
    opportunityId: string,
    projectId?: string | null
  ) {
    // Per-post tracking means an opportunity can have multiple replies; return
    // the most recent (used by cancelAndSendNow to find a still-pending reply).
    let resolvedOpportunityId = opportunityId;
    let resolvedProjectId = projectId;
    if (projectId === undefined) {
      const state = await this._oppState.model.engageOpportunityState.findFirst(
        {
        where: { organizationId, id: opportunityId },
        select: { opportunityId: true, projectId: true },
        }
      );
      if (state) {
        resolvedOpportunityId = state.opportunityId;
        resolvedProjectId = state.projectId;
      }
    }
    return this._sentReply.model.engageSentReply.findFirst({
      where: {
        organizationId,
        opportunityId: resolvedOpportunityId,
        ...(resolvedProjectId !== undefined && {
          projectId: resolvedProjectId ?? null,
        }),
      },
      orderBy: { createdAt: 'desc' },
      include: { post: { select: { id: true, state: true, sendIntentId: true } } },
    });
  }

  async getSentReplyById(organizationId: string, id: string) {
    const reply = await this._sentReply.model.engageSentReply.findFirst({
      where: { id, organizationId },
      include: { post: true },
    });
    if (!reply) throw new NotFoundException('Sent reply not found');
    return reply;
  }

  async getSentReplyItemById(organizationId: string, id: string) {
    const reply = await this._sentReply.model.engageSentReply.findFirst({
      where: { id, organizationId, post: { deletedAt: null } },
      include: {
        post: {
          select: {
            id: true,
            content: true,
            state: true,
            executionProtocol: true,
            sendIntentId: true,
            releaseURL: true,
            // Same as listSentReplies — and this is the path a page takes to
            // re-read ONE row right after an attempt failed, so without it the
            // refresh that follows a failure still shows nothing.
            error: true,
            publishDate: true,
            impressions: true,
            trafficScore: true,
            analytics: true,
            lastMetricsFetchAt: true,
            settings: true,
            integration: {
              select: {
                id: true,
                name: true,
                providerIdentifier: true,
                picture: true,
                profile: true,
                internalId: true,
              },
            },
          },
        },
        opportunity: {
          select: {
            id: true,
            platform: true,
            externalPostUrl: true,
            title: true,
            postContent: true,
            authorUsername: true,
            authorDisplayName: true,
            authorFollowers: true,
            authorAvatarUrl: true,
            postPublishedAt: true,
          },
        },
      },
    });
    if (!reply) throw new NotFoundException('Sent reply not found');

    // Scope the state lookup to the SAME project this reply was sent under
    // (reply.projectId is the send-time snapshot — the authoritative source
    // here, not a caller-supplied value). findFirst, not findUnique: a
    // nullable projectId can't back a compound-unique lookup.
    const state = await this._oppState.model.engageOpportunityState.findFirst({
      where: {
        organizationId,
        projectId: reply.projectId ?? null,
        opportunityId: reply.opportunity.id,
      },
      select: {
        matchedKeywords: true,
        status: true,
        generationHistory: true,
      },
    });

    const opportunity = {
      ...reply.opportunity,
      status: state?.status ?? null,
      matchedKeywords: state?.matchedKeywords ?? [],
      generationHistory: normalizeGenerationHistory(state?.generationHistory),
    };
    if (!reply.post) return { ...reply, opportunity };

    const { settings, error, ...postRest } = reply.post;
    return {
      ...reply,
      opportunity,
      post: {
        ...postRest,
        lastError: error ?? null,
        replyAuthor: resolveReplyAuthor(reply.post.integration, settings),
        metrics: normalizeReplyMetrics(
          reply.opportunity.platform,
          reply.post.analytics,
          reply.post.impressions,
          reply.post.trafficScore
        ),
      },
    };
  }

  async updateReplyUrl(
    organizationId: string,
    sentReplyId: string,
    // null = extension confirmed the send but captured no permalink; the state
    // flip (markPublished) still applies and releaseURL stays null so the Sent
    // card offers the manual "submit link" flow.
    url: string | null,
    engageAuthor?: EngageAuthorProfile,
    // When markPublished is set (extension publish-on-success path), also flip the
    // post DRAFT→PUBLISHED and re-stamp publishDate to now in the same write —
    // this call is the moment the reply went live. The human manual-paste path
    // leaves it unset: its post is already PUBLISHED (created so by
    // confirmManualReply), so a backfill there only fills the URL.
    opts: { markPublished?: boolean; releaseId?: string } = {}
  ) {
    // Join the opportunity for its platform. X retains its URL-derived ID for
    // link-only callbacks. X/Reddit get author enrichment
    // merged into settings — everything below is genuinely platform-specific
    // enrichment, gated per-branch, not a reason to refuse the write outright.
    // The caller (service) has already validated the URL matches this
    // platform via _validateReplyUrl; this only guards against an opportunity
    // whose platform is outside the browser reply capability list.
    const reply = await this._sentReply.model.engageSentReply.findFirst({
      where: { id: sentReplyId, organizationId },
      include: {
        opportunity: { select: { platform: true } },
        post: { select: { executionProtocol: true, sendIntentId: true } },
      },
    });
    if (!reply) throw new NotFoundException('Sent reply not found');
    const platform = reply.opportunity.platform;
    if (!(CONTROLLED_REPLY_PLATFORMS as readonly string[]).includes(platform)) {
      throw new BadRequestException(
        `Reply-URL backfill is not supported for platform "${platform}"`
      );
    }
    // A confirmed coordinated reply may still need its permalink. This is
    // metadata only: publication and account attribution remain coordinator-owned.
    if (!opts.markPublished && reply.post?.executionProtocol === 'ACCOUNT_BOUND_V1') {
      if (!url || !reply.projectId || !reply.post.sendIntentId)
        throw new BadRequestException('ACCOUNT_BOUND_PROTOCOL_REQUIRED');
      return this._post.model.post.update({
        where: {
          id: reply.postId, organizationId, projectId: reply.projectId,
          state: 'PUBLISHED', deletedAt: null, executionProtocol: 'ACCOUNT_BOUND_V1',
          sendIntentId: reply.post.sendIntentId, releaseId: { not: null },
          sendIntent: {
            organizationId, projectId: reply.projectId, rootPostId: reply.postId,
            action: 'REPLY', status: 'SUCCEEDED', hasConfirmedSegments: true,
            activeExecutionId: null,
          },
        },
        data: { releaseURL: url },
      });
    }
    const releaseId = (platform === 'x' && url ? parseXTweetId(url) : undefined) ?? opts.releaseId;

    // If this reply was recorded without a connected account, resolve one now —
    // so the Sent card can say who replied and metrics sync has an account to
    // read with. Only fill when currently null — never override an account the
    // user explicitly chose at confirm time.
    let integrationId: string | undefined;
    let mergedSettings: string | undefined;
    // One read serves both jobs below, on every platform. It used to sit inside
    // an `if (platform === 'x') ... else if (platform === 'reddit')` chain,
    // which meant a hackernews/quora/linkedin/medium/devto reply had its author
    // SILENTLY DROPPED even when the extension had captured and sent one — the
    // caller supplied ground truth and the write threw it away.
    if (engageAuthor || opts.markPublished || (platform === 'x' && url)) {
      const post = await this._post.model.post.findUnique({
        where: { id: reply.postId },
        select: { integrationId: true, settings: true, executionProtocol: true, sendIntentId: true, sendTarget: true, publishMethod: true, providerIdentifier: true },
      });

      if (!post?.integrationId && !(post && isCurrentSessionHandover(post))) {
        // X ONLY: an OAuth account can be matched back from the reply URL's
        // own handle, which is the strongest evidence available on that
        // platform — it names the account the permalink belongs to.
        if (platform === 'x' && url) {
          integrationId =
            (await this.resolveXReplyIntegrationId(organizationId, url))
              ?.integrationId ?? undefined;
        }

        // Every platform: the extension publishes as the browser's own session,
        // so the reply carries no account of its own and these rows were left
        // unattributed forever. The reported author (captured from the
        // platform's response) names it outright; failing that, the session
        // report's `activeSessionClient: EXTENSION` row for this platform says
        // which account the browser is signed into.
        if (!integrationId) {
          integrationId = await this._resolveExtensionReplyIntegrationId(
            organizationId,
            platform,
            engageAuthor,
            // Only the extension publish-on-success path may fall back to the
            // session reading: it is the one caller we know published from THIS
            // browser just now. The human "paste your reply link" path may well
            // have replied from another device, where the reading describes a
            // browser that had nothing to do with it.
            !!opts.markPublished
          );
        }
      }

      // Record the actual poster whenever one is supplied, on ANY platform. The
      // browser extension posts as the logged-in session, which can differ from
      // the selected integration — that real author is ground truth, so it is
      // stored even when an integration is linked. Without an explicit author
      // the old behaviour stands: settings untouched, and the integration (or a
      // later background lookup) speaks for the reply.
      if (engageAuthor) {
        mergedSettings = this._mergeEngageAuthor(
          post?.settings,
          platform,
          engageAuthor
        );
      }
    }

    return this._post.model.post.update({
      // Recheck at the write boundary; a prior context read cannot authorize
      // reviving quarantined content or bypassing coordinated settlement.
      where: { organizationId, deletedAt: null, sendIntentId: null, id: reply.postId, AND: [legacyExecutionWhere()],
        ...(opts.markPublished
          ? { OR: [{ state: { not: 'PUBLISHED' } }, ...(url ? [{ releaseURL: null }] : [])] }
          : { state: 'PUBLISHED' }) },
      data: {
        // Empty/absent URL persists as null (never '') so every "awaiting its
        // link" check — which tests releaseURL for null — keeps working.
        releaseURL: url || null,
        ...(releaseId ? { releaseId } : {}),
        ...(integrationId ? { integrationId } : {}),
        ...(mergedSettings ? { settings: mergedSettings } : {}),
        // The reply went out, so whatever the previous attempt complained about
        // is now false. Left standing it would be a permanent "last attempt
        // failed: not signed in" caption under a published reply — the exact
        // self-contradiction that makes a row's own history untrustworthy.
        //
        // Cleared on BOTH commit paths, not just markPublished: the human
        // paste-the-link path lands on a row a failed extension attempt may well
        // have annotated, and pasting the link settles that too.
        error: null,
        // The commit, and with it the ONLY moment this reply's send time is
        // known. The draft's `publishDate` was stamped when save-draft wrote
        // the row — the extension then posts whenever the browser, the
        // platform's pacing and the reply queue allow, routinely hours later,
        // and every engage read path (the Sent list's time, replies-trend's
        // daily buckets, the metrics freshness gate) reported that stale draft
        // time as the reply time. Deliberately tied to `markPublished`: the
        // human paste-the-link path backfills a URL onto a post that has been
        // PUBLISHED since confirm time, and moving its date to whenever
        // somebody got round to pasting would be a fresh lie.
        ...(opts.markPublished
          ? { state: 'PUBLISHED' as const, publishDate: new Date() }
          : {}),
      },
    });
  }

  /**
   * Which of the org's accounts on `platform` posted an extension-driven reply.
   *
   * The Post-side mirror of this lives in PostsService, but the rule is one
   * pure function shared by both (resolveExtensionPublisher): the reported
   * author outranks the session reading, and the session reading only counts
   * while it is fresh. `allowActiveSession` is the caller's statement that the
   * send came from THIS browser now — without it only an author match can
   * attribute the reply.
   *
   * Never throws: this runs on a reply that is already live on the platform,
   * and a failed lookup must not fail the commit that records it.
   */
  private async _resolveExtensionReplyIntegrationId(
    organizationId: string,
    platform: string,
    engageAuthor: EngageAuthorProfile | undefined,
    allowActiveSession: boolean
  ): Promise<string | undefined> {
    const reported = engageAuthor?.handle || engageAuthor?.id
      ? { id: engageAuthor.id, handle: engageAuthor.handle }
      : null;
    if (!reported && !allowActiveSession) return undefined;

    try {
      const rows = await this._integration.model.integration.findMany({
        where: {
          organizationId,
          providerIdentifier: platform,
          deletedAt: null,
        },
        select: {
          id: true,
          internalId: true,
          profile: true,
          activeSessionClient: true,
          extensionSessionCheckedAt: true,
        },
      });

      const pick = resolveExtensionPublisher(rows, reported);
      if (!pick) return undefined;
      // A session-based pick is only allowed for the extension publish path;
      // an author match stands either way.
      if (pick.matchedBy === 'active-session' && !allowActiveSession) {
        return undefined;
      }
      return pick.integrationId;
    } catch (err) {
      this._logger.warn(
        `_resolveExtensionReplyIntegrationId: org=${organizationId} platform=${platform} failed: ${
          (err as Error)?.message || err
        }`
      );
      return undefined;
    }
  }

  // Lightweight read for the extension publish-on-success path: enough to decide
  // idempotency (already published?), validate the platform, claim the
  // opportunity, and attribute billing to the post. Returns null when the reply
  // doesn't belong to this org.
  async getSentReplyContext(organizationId: string, sentReplyId: string) {
    const reply = await this._sentReply.model.engageSentReply.findFirst({
      where: { id: sentReplyId, organizationId },
      select: {
        id: true,
        postId: true,
        opportunityId: true,
        projectId: true,
        // markSentReplyRemoved re-stamps this unconditionally, so a caller that
        // needs to know whether a removal report is NEW has to read it here,
        // before the write — see markExtensionReplyRemoved.
        removedAt: true,
        post: { select: { state: true, releaseURL: true, sendIntentId: true, executionProtocol: true, deletedAt: true } },
        opportunity: { select: { platform: true, externalPostId: true } },
      },
    });
    if (!reply) return null;
    return {
      sentReplyId: reply.id,
      postId: reply.postId,
      opportunityId: reply.opportunityId,
      projectId: reply.projectId,
      removedAt: reply.removedAt ?? null,
      state: reply.post?.state ?? null,
      deletedAt: reply.post?.deletedAt ?? null,
      releaseURL: reply.post?.releaseURL ?? null,
      platform: reply.opportunity?.platform ?? null,
      externalPostId: reply.opportunity?.externalPostId ?? null,
      sendIntentId: reply.post?.sendIntentId ?? null,
      executionProtocol: reply.post?.executionProtocol ?? null,
    };
  }

  /**
   * Record that the platform removed a reply we posted, and stop the
   * opportunity from being handed out again.
   *
   * Three writes, and each is deliberately NOT the obvious alternative:
   *
   *   Post.state → PUBLISHED, keeping releaseURL. The reply WAS published; the
   *     platform removed it afterwards. Not ERROR — that is `retryPost`'s
   *     precondition, so it would offer to re-send content that was just
   *     removed, and `changeState(ERROR)` nulls releaseId, discarding the id
   *     needed to investigate. Not DRAFT either: that reads as "never sent" and
   *     invites a duplicate.
   *     `publishDate` is pointedly NOT re-stamped, unlike every other write
   *     that sets PUBLISHED (see updateReplyUrl's markPublished branch): this
   *     runs when a removal is DETECTED, which is minutes to hours after the
   *     send and on the ordinary path a row that publishExtensionReply already
   *     dated correctly. Stamping now() would overwrite a true send time with
   *     the time we noticed the post was gone.
   *
   *   removedAt / removedReason on the reply. What the platform did afterwards
   *     is an engage-domain fact, not a state of our publish.
   *
   *   Opportunity → DISMISSED. Not left NEW: an opportunity is one specific
   *     post in one specific community, so re-offering it means posting into
   *     the same rule that just removed us — another write and another exposure
   *     of the account for an outcome already observed. Not REPLIED: that
   *     asserts a reply is standing there, which is the belief this whole path
   *     exists to correct.
   *
   * Nothing is charged here, because publishExtensionReply is never reached.
   */
  async markSentReplyRemoved(
    organizationId: string,
    sentReplyId: string,
    reason: string,
    url?: string | null
  ) {
    const reply = await this._sentReply.model.engageSentReply.findFirst({
      where: { id: sentReplyId, organizationId },
      select: { id: true, postId: true, opportunityId: true, projectId: true },
    });
    if (!reply) throw new NotFoundException('Sent reply not found');

    // Guard the Post before recording any legacy reply fact, including during enqueue races.
    await this._post.model.post.update({
      where: { organizationId, sendIntentId: null, id: reply.postId, AND: [legacyExecutionWhere()] },
      data: {
        state: 'PUBLISHED',
        // Only when the extension captured one — never overwrite a stored URL
        // with an empty string.
        ...(url ? { releaseURL: url } : {}),
      },
    });

    await this._sentReply.model.engageSentReply.update({
      where: { id: reply.id },
      data: { removedAt: new Date(), removedReason: reason },
    });

    // Best-effort, and last: the removal is recorded either way. updateMany
    // rather than update so a state row that has already moved on (a concurrent
    // claim, an expiry) is a no-op instead of a throw.
    await this._oppState.model.engageOpportunityState.updateMany({
      where: {
        organizationId,
        projectId: reply.projectId ?? null,
        opportunityId: reply.opportunityId,
      },
      data: { status: 'DISMISSED' },
    });

    return { id: reply.id, removed: true, reason };
  }

  /**
   * Patch ONLY settings.engageAuthor for a sent reply's post — the
   * display-only author/avatar enrichment the confirm + backfill paths resolve
   * out of band (the URL is saved synchronously; this fills the author once the
   * platform finally answers, or once a caller hands one over).
   *
   * Works on EVERY engage platform. It used to bail on anything that was not X
   * or Reddit, so a hackernews/quora/linkedin/medium/devto reply could never
   * record who posted it — not even when the caller already knew.
   *
   * The one platform rule that remains is X's, and it is a real semantic, not a
   * gate: a connected X integration IS the author, so settings are left alone
   * rather than shadowed by a second identity. Everywhere else there is no
   * integration to speak for the reply, so the supplied author is recorded.
   *
   * No-ops when the initial read finds no reply or post. A concurrent archive
   * or protocol change rejects the atomic write; background callers handle that
   * failure without restoring the archived record.
   */
  async updateReplyAuthor(
    organizationId: string,
    sentReplyId: string,
    engageAuthor: EngageAuthorProfile
  ) {
    const reply = await this._sentReply.model.engageSentReply.findFirst({
      where: { id: sentReplyId, organizationId },
      include: { opportunity: { select: { platform: true } } },
    });
    if (!reply) return undefined;
    const platform = reply.opportunity.platform;

    const post = await this._post.model.post.findUnique({
      where: { id: reply.postId },
      select: { integrationId: true, settings: true },
    });
    if (!post) return undefined;
    // X: a connected integration is the source of truth — leave settings untouched.
    if (platform === 'x' && post.integrationId) return undefined;

    const mergedSettings = this._mergeEngageAuthor(
      post.settings,
      platform,
      engageAuthor
    );
    return this._post.model.post.update({
      // Background enrichment may finish after the original reply is archived.
      where: { organizationId, deletedAt: null, sendIntentId: null, id: reply.postId, AND: [legacyExecutionWhere()] },
      data: { settings: mergedSettings },
    });
  }

  /** Merge engageAuthor into a Post.settings JSON string, preserving __type and any
   *  other keys; tolerant of null/unparseable input. */
  private _mergeEngageAuthor(
    settings: string | null | undefined,
    type: string,
    engageAuthor: EngageAuthorProfile
  ): string {
    let parsed: Record<string, unknown> = { __type: type };
    try {
      parsed = { ...parsed, ...(JSON.parse(settings ?? '{}') ?? {}) };
    } catch {
      /* keep the {__type} default on unparseable settings */
    }
    return JSON.stringify({ ...parsed, engageAuthor });
  }

  /**
   * Media URLs (external CDN — X/Reddit/etc, not yet re-hosted) attached to
   * an opportunity's original post, for the opt-in reference-post media reuse
   * path (docs/engage/reference-post-generation.md §6.1). A dedicated,
   * narrowly-`select`ed query rather than exposing `rawData` on the general
   * opportunity fetch path (_merge deliberately omits it — "bloats every
   * _merge-based response", see opportunityMediaUrls' own comment) — this
   * one extra query is paid only when a caller actually opts into media.
   */
  async getOpportunityMediaUrls(opportunityId: string): Promise<string[]> {
    const row = await this._opportunity.model.engageOpportunity.findUnique({
      where: { id: opportunityId },
      select: { rawData: true },
    });
    return opportunityMediaUrls(row?.rawData);
  }

  /**
   * Attach reference-post provenance to a just-created Post: the queryable FK
   * column plus a content snapshot merged into settings (durable display/audit
   * — EngageOpportunity rows can be hard-deleted or drift on re-scan, see
   * docs/engage/reference-post-generation.md §4). `createPost`'s own return
   * value carries no `settings`, hence the read-then-merge instead of a
   * blind overwrite (same tolerant-merge shape as _mergeEngageAuthor).
   */
  async attachReferenceOpportunity(
    postId: string,
    snapshot: {
      opportunityId: string;
      platform: string;
      externalPostUrl: string;
      authorUsername: string;
      snapshotTitle: string | null;
      snapshotContent: string;
    }
  ) {
    const post = await this._post.model.post.findUnique({
      where: { id: postId },
      select: { settings: true },
    });
    let parsed: Record<string, unknown> = {};
    try {
      parsed = JSON.parse(post?.settings ?? '{}') ?? {};
    } catch {
      /* keep {} on unparseable settings */
    }
    return this._post.model.post.update({
      where: { id: postId },
      data: {
        referenceOpportunityId: snapshot.opportunityId,
        settings: JSON.stringify({
          ...parsed,
          referenceOpportunity: snapshot,
        }),
      },
    });
  }

  // Lightweight status of a single sent reply — for the frontends to poll while
  // an in-browser extension reply posts + self-backfills its permalink. Success
  // is signalled by `replyUrl` (Post.releaseURL) flipping non-null; the Post is
  // already PUBLISHED at creation time, so state alone can't be the signal.
  async getSentReplyStatus(organizationId: string, sentReplyId: string) {
    const reply = await this._sentReply.model.engageSentReply.findFirst({
      where: { id: sentReplyId, organizationId, post: { deletedAt: null } },
      select: {
        id: true,
        // `error`: why the LAST attempt did not go out. Only meaningful together
        // with `state` — on a DRAFT/QUEUE row it reads "still sendable, and this
        // is what went wrong"; on ERROR it is what closed the row. A client that
        // read it without the state would report a live reply as failed.
        //
        // No timestamp rides with it, deliberately. `Post.updatedAt` is the
        // obvious candidate and it is wrong here: it is `@updatedAt`, so on a
        // QUEUE row every lease hand-out (claimDueEngageReplies stamps
        // claimedAt/releaseId) moves it — a failure from forty minutes ago would
        // read "just now". The exact time of each attempt lives in the Errors
        // table, which is where precision is actually needed.
        post: { select: { id: true, state: true, releaseURL: true, error: true,
          executionProtocol: true, sendIntentId: true, routeRevision: true, contentRevision: true } },
        opportunity: { select: { externalPostUrl: true } },
      },
    });
    if (!reply) throw new NotFoundException('Sent reply not found');
    return {
      id: reply.id,
      postId: reply.post?.id ?? null,
      executionProtocol: reply.post?.executionProtocol ?? 'LEGACY',
      sendIntentId: reply.post?.sendIntentId ?? null,
      routeRevision: reply.post?.routeRevision ?? null,
      contentRevision: reply.post?.contentRevision ?? null,
      state: reply.post?.state ?? null,
      replyUrl: reply.post?.releaseURL ?? null,
      lastError: reply.post?.error ?? null,
      ...(reply.post?.state === 'ERROR' && reply.post.error?.startsWith(MANUAL_FAILURE_PREFIX)
        ? {
            manuallyFailed: true,
            manualFailureReason: reply.post.error.slice(MANUAL_FAILURE_PREFIX.length),
          }
        : {}),
      // The CURRENT address of the post being replied to. The extension holds
      // its own copy from when the reply was drafted, and a manual retry of an
      // old failure would otherwise re-send to an address that has since been
      // repaired — failing again for a reason that no longer exists.
      targetUrl: reply.opportunity?.externalPostUrl ?? null,
    };
  }

  async markAuthorReplied(sentReplyId: string) {
    return this._sentReply.model.engageSentReply.update({
      where: { id: sentReplyId },
      data: { authorReplied: true },
    });
  }

  async findPendingEngageMetrics(orgId?: string, platform?: string) {
    return this._sentReply.model.engageSentReply.findMany({
      where: {
        ...(orgId ? { organizationId: orgId } : {}),
        // Removed replies keep state=PUBLISHED and impressions=null forever, so
        // without this they are permanent residents of the "pending metrics"
        // set: re-fetched on every resync, never resolvable.
        removedAt: null,
        post: {
          source: 'engage',
          state: 'PUBLISHED',
          releaseURL: { not: null },
          impressions: null,
        },
        ...(platform ? { opportunity: { platform } } : {}),
      },
      select: {
        id: true,
        organizationId: true,
        authorReplied: true,
        post: { select: { id: true, releaseURL: true, integrationId: true } },
        opportunity: {
          select: {
            platform: true,
            externalPostId: true,
            authorUsername: true,
          },
        },
      },
    });
  }

  /**
   * Engage replies whose metrics should be RE-FETCHED on the daily schedule:
   * every PUBLISHED engage reply published within the last `sinceDays` days,
   * REGARDLESS of whether impressions are already set. This is what makes engage
   * metrics keep updating daily (mirroring the calendar DataTicks lookback)
   * instead of freezing after the first non-null fetch (the `findPendingEngageMetrics`
   * path only ever picks `impressions: null` rows, so a synced row never updates).
   * The `impressions > 0` write guard in PostsService keeps a transient empty/0
   * read from clobbering a previously good value.
   */
  async findEngageRepliesInWindow(
    sinceDays: number,
    orgId?: string,
    platform?: string
  ) {
    const cutoff = dayjs
      .utc()
      .subtract(sinceDays, 'day')
      .startOf('day')
      .toDate();
    return this._sentReply.model.engageSentReply.findMany({
      where: {
        ...(orgId ? { organizationId: orgId } : {}),
        // Same reason as findPendingEngageMetrics: a removed reply has no
        // counters to fetch, so re-polling it daily only spends platform calls.
        removedAt: null,
        post: {
          source: 'engage',
          state: 'PUBLISHED',
          releaseURL: { not: null },
          publishDate: { gte: cutoff },
        },
        ...(platform ? { opportunity: { platform } } : {}),
      },
      select: {
        id: true,
        organizationId: true,
        authorReplied: true,
        post: { select: { id: true, releaseURL: true, integrationId: true } },
        opportunity: {
          select: {
            platform: true,
            externalPostId: true,
            authorUsername: true,
          },
        },
      },
    });
  }

  /**
   * Event-driven metrics refresh: the replies for an explicit set of post ids
   * (the posts the client is currently looking at on /engage/sent). Returns BOTH
   * the metrics gate fields (publishDate, lastMetricsFetchAt) the caller needs to
   * decide due-ness AND the sync fields (releaseURL, opportunity) syncX/syncReddit
   * need — so a single fetch drives the whole "refresh what the user can see"
   * path. Scoped to this org's PUBLISHED engage replies with a release URL.
   */
  async findEngageRepliesByPostIds(organizationId: string, postIds: string[]) {
    if (postIds.length === 0) return [];
    return this._sentReply.model.engageSentReply.findMany({
      where: {
        organizationId,
        postId: { in: postIds },
        // A removed reply keeps state=PUBLISHED (it WAS published), so it would
        // otherwise stay a metrics candidate forever: every refresh spends a
        // platform call fetching counters for a comment nobody can read, and
        // gets nothing back. Skipped here rather than deeper down so it never
        // consumes the per-platform hourly budget either.
        removedAt: null,
        post: {
          source: 'engage',
          state: 'PUBLISHED',
          releaseURL: { not: null },
        },
      },
      select: {
        id: true,
        organizationId: true,
        authorReplied: true,
        post: {
          select: {
            id: true,
            releaseURL: true,
            integrationId: true,
            publishDate: true,
            lastMetricsFetchAt: true,
          },
        },
        opportunity: {
          select: {
            platform: true,
            externalPostId: true,
            authorUsername: true,
          },
        },
      },
    });
  }

  /**
   * Fill Post.integrationId for X engage replies that have none, resolving a
   * usable X account per reply (author-handle → engage reply account → any live
   * account; see resolveXReplyIntegrationId). Without an integration,
   * checkPostAnalytics can't read X metrics. Reddit needs no integration and is
   * left untouched. Returns what was (or, in dryRun, would be) filled.
   */
  async backfillXReplyIntegrations(organizationId: string, dryRun: boolean) {
    const pending = await this._sentReply.model.engageSentReply.findMany({
      where: {
        organizationId,
        opportunity: { platform: 'x' },
        post: { source: 'engage', integrationId: null },
      },
      select: { post: { select: { id: true, releaseURL: true } } },
    });

    let filled = 0;
    let unresolved = 0;
    const items: Array<{
      postId: string;
      integrationId: string;
      matchedBy: string;
    }> = [];

    for (const r of pending) {
      if (!r.post) continue;
      const pick = await this.resolveXReplyIntegrationId(
        organizationId,
        r.post.releaseURL
      );
      if (!pick) {
        unresolved++;
        continue;
      }
      if (!dryRun) {
        await this._post.model.post.update({
          where: { id: r.post.id },
          data: { integrationId: pick.integrationId },
        });
      }
      filled++;
      items.push({
        postId: r.post.id,
        integrationId: pick.integrationId,
        matchedBy: pick.matchedBy,
      });
    }

    return { found: pending.length, filled, unresolved, items };
  }

  /**
   * Per-platform snapshot of PUBLISHED engage replies: how many carry metrics,
   * how many are still missing — broken down by WHY (no link yet / no
   * integration / no tweet id / syncable-but-empty) — and the impression/traffic
   * totals. Powers the /admin/sync-metrics before/after summary. Engage replies
   * are few, so one findMany + in-memory fold is fine. Classification is shared
   * with the script via classifyReplyMetric.
   */
  async getEngageMetricsStats(organizationId: string, platform?: string) {
    const rows = await this._sentReply.model.engageSentReply.findMany({
      where: {
        organizationId,
        ...(platform ? { opportunity: { platform } } : {}),
        post: { source: 'engage', state: 'PUBLISHED' },
      },
      select: {
        post: {
          select: {
            impressions: true,
            trafficScore: true,
            integrationId: true,
            releaseURL: true,
            releaseId: true,
          },
        },
        opportunity: { select: { platform: true } },
      },
    });

    const stats: Record<
      string,
      {
        published: number;
        withMetrics: number;
        missing: number;
        // Breakdown of `missing` by blocker:
        missingNoReleaseURL: number; // needs PATCH /sent/:id/reply-url
        missingNoIntegration: number; // X — run integration backfill
        missingNoReleaseId: number; // X — URL has no /status/<id>
        missingSyncable: number; // ready, but fetch returned nothing (tier/WAF)
        totalImpressions: number;
        totalTrafficScore: number;
      }
    > = {};

    for (const r of rows) {
      const p = r.opportunity.platform;
      const s = (stats[p] ??= {
        published: 0,
        withMetrics: 0,
        missing: 0,
        missingNoReleaseURL: 0,
        missingNoIntegration: 0,
        missingNoReleaseId: 0,
        missingSyncable: 0,
        totalImpressions: 0,
        totalTrafficScore: 0,
      });
      s.published++;
      const status = classifyReplyMetric({
        platform: p,
        impressions: r.post?.impressions,
        releaseURL: r.post?.releaseURL,
        releaseId: r.post?.releaseId,
        integrationId: r.post?.integrationId,
      });
      if (status === 'has_metrics') {
        s.withMetrics++;
        s.totalImpressions += r.post?.impressions ?? 0;
        s.totalTrafficScore += r.post?.trafficScore ?? 0;
      } else {
        s.missing++;
        if (status === 'no_release_url') s.missingNoReleaseURL++;
        else if (status === 'no_integration') s.missingNoIntegration++;
        else if (status === 'no_release_id') s.missingNoReleaseId++;
        else s.missingSyncable++;
      }
    }
    for (const s of Object.values(stats))
      s.totalTrafficScore = Math.round(s.totalTrafficScore);
    return stats;
  }

  async updatePostMetrics(
    postId: string,
    impressions: number,
    analytics: unknown,
    trafficScore?: number
  ) {
    return this._post.model.post.update({
      where: { id: postId },
      data: {
        impressions,
        analytics: analytics as never,
        ...(trafficScore !== undefined && { trafficScore }),
      },
    });
  }

  /**
   * A manual reply confirmed on any platform that is NOT X — reddit, hackernews,
   * quora, linkedin, medium, devto. X has its own path (createManualXPost)
   * because only there is a reply bound to a connected OAuth account, whose
   * token drives the metrics sync.
   *
   * `platform` is REQUIRED, and it is the whole point of this signature. The
   * method used to be `createManualRedditPost` and hard-coded `'reddit'`, so a
   * Hacker News reply was persisted as a reddit Post whose releaseURL pointed at
   * news.ycombinator.com — mislabelled everywhere the admin list, the calendar
   * and the platform write clock filter on `providerIdentifier`. Taking the
   * platform as an argument makes the caller say which one it is.
   */
  async createManualCommunityPost(data: {
    organizationId: string;
    platform: string;
    content: string;
    date: Date;
    replyUrl?: string;
    engageAuthor?: EngageAuthorProfile;
    projectId?: string | null;
  }) {
    const { randomUUID } = await import('crypto');
    return this._post.model.post.create({
      data: {
        organizationId: data.organizationId,
        content: data.content,
        publishDate: data.date,
        state: 'PUBLISHED',
        source: 'engage',
        image: '[]',
        providerIdentifier: data.platform,
        // These platforms never have an integration, so engageAuthor (the
        // account that posted the reply) is the source of truth when known.
        settings: JSON.stringify({
          __type: data.platform,
          ...(data.engageAuthor ? { engageAuthor: data.engageAuthor } : {}),
        }),
        group: randomUUID(),
        delay: 0,
        ...(data.replyUrl ? { releaseURL: data.replyUrl } : {}),
        // Project attribution, so the manual reply's Post row is filtered/counted
        // by project like every other engage post (matches the EngageSentReply
        // row's projectId written by confirmManualReply).
        ...(data.projectId ? { projectId: data.projectId } : {}),
        // integrationId intentionally omitted: these platforms have no integration
      },
    });
  }

  /**
   * Pick the connected X integration that AUTHORED a manual engage reply: the live
   * X account whose handle matches the reply URL's author. Returns null when no
   * connected account authored the reply (external account / unparseable handle) —
   * see resolve-x-reply-integration.ts for why we no longer attach a fallback.
   */
  async resolveXReplyIntegrationId(
    organizationId: string,
    replyUrl?: string | null,
    projectId: string | null = null
  ): Promise<XReplyResolution | null> {
    const liveX = await this._integration.model.integration.findMany({
      where: {
        organizationId,
        providerIdentifier: 'x',
        deletedAt: null,
        disabled: false,
      },
      select: {
        id: true,
        profile: true,
        // Plural now — see listReplyAccountIntegrations's note (a
        // global UNIQUE(integrationId) no longer exists). Scoped to THIS
        // project's config so at most one row comes back per integration.
        integrationProjects: {
          where: { projectId: projectId ?? undefined },
          select: { engageEnabled: true },
        },
      },
      orderBy: { updatedAt: 'desc' },
    });

    return pickXReplyIntegration(
      liveX.map((i) => ({
        id: i.id,
        profile: i.profile,
        // Absent binding = never excluded. Previously this defaulted to FALSE,
        // which was harmless only because pickXReplyIntegration ignores the flag
        // entirely (it matches by handle) — keep the honest default now that the
        // field has one meaning everywhere.
        engageEnabled: i.integrationProjects?.[0]?.engageEnabled ?? true,
      })),
      replyUrl
    );
  }

  async createManualXPost(data: {
    organizationId: string;
    content: string;
    date: Date;
    replyUrl?: string;
    integrationId?: string;
    engageAuthor?: EngageAuthorProfile;
    projectId?: string | null;
  }) {
    // The integration is optional. When provided, its OAuth token lets
    // checkPostAnalytics read the reply tweet's impressions/bookmarks. When
    // omitted (user replied manually without connecting an X account), the post
    // is still recorded but the per-account metrics sync is skipped — only the
    // app-only bearer can later read public metrics (likes/replies/retweets/
    // quotes), and the author-replied check still runs.
    let integrationId = data.integrationId;
    if (integrationId) {
      // Validate the integration belongs to this org and is an X social account.
      const integration = await this._integration.model.integration.findFirst({
        where: {
          id: integrationId,
          organizationId: data.organizationId,
          providerIdentifier: 'x',
          deletedAt: null,
        },
        select: { id: true },
      });
      if (!integration) {
        throw new NotFoundException(
          'X integration not found for this organization'
        );
      }
    } else {
      // No account picked: resolve one so metrics aren't stuck null forever.
      // Prefer the tweet author's own integration (by handle) so impressions are
      // readable; else the org's engage reply account; else any live X account.
      integrationId =
        (
          await this.resolveXReplyIntegrationId(
            data.organizationId,
            data.replyUrl
          )
        )?.integrationId ?? undefined;
    }

    // Parse the snowflake tweet id from the pasted reply URL into releaseId.
    // checkPostAnalytics early-returns when releaseId is null, so without this
    // the metrics sync can never fetch impressions/likes/retweets/etc. When the
    // reply URL is omitted ("I'll add the link later"), both are left null and
    // backfilled later via updateReplyUrl.
    const releaseId = parseXTweetId(data.replyUrl);

    const { randomUUID } = await import('crypto');
    return this._post.model.post.create({
      data: {
        organizationId: data.organizationId,
        content: data.content,
        publishDate: data.date,
        state: 'PUBLISHED',
        source: 'engage',
        image: '[]',
        providerIdentifier: 'x',
        settings: JSON.stringify({
          __type: 'x',
          // engageAuthor is only a FALLBACK identity for when no connected account
          // authored the reply. When integrationId is set it IS the source of truth
          // for who replied, so we don't duplicate the author into settings.
          ...(!integrationId && data.engageAuthor
            ? { engageAuthor: data.engageAuthor }
            : {}),
        }),
        group: randomUUID(),
        delay: 0,
        ...(data.replyUrl ? { releaseURL: data.replyUrl } : {}),
        ...(releaseId ? { releaseId } : {}),
        // Project attribution — see createManualCommunityPost's note.
        ...(data.projectId ? { projectId: data.projectId } : {}),
        // Scalar FK (not a `connect` relation) to stay in Prisma's unchecked
        // create form alongside organizationId; ownership is validated/resolved
        // above. Left null when no connected account authored the reply — the
        // author is captured in settings.engageAuthor instead.
        ...(integrationId ? { integrationId } : {}),
      },
    });
  }

  // ─── Setup (atomic bulk init) ─────────────────────────────────────────────

  async setupEngage(
    organizationId: string,
    dto: SetupEngageDto,
    projectId: string | null = null
  ) {
    const config = await this._tx.model.$transaction(async (tx) => {
      const config =
        projectId != null
          ? await tx.engageConfig.upsert({
              where: {
                organizationId_projectId: { organizationId, projectId },
              },
              create: { organizationId, projectId, enabled: true },
              update: { enabled: true },
            })
          : // Legacy null-project row — see getOrCreateConfig's note (nullable
            // column can't back a compound-unique upsert).
            await (async () => {
              const existing = await tx.engageConfig.findFirst({
                where: { organizationId, projectId: null },
              });
              return existing
                ? tx.engageConfig.update({
                    where: { id: existing.id },
                    data: { enabled: true },
                  })
                : tx.engageConfig.create({
                    data: { organizationId, projectId: null, enabled: true },
                  });
            })();

      if (dto.keywords?.length) {
        await tx.engageKeyword.createMany({
          data: dto.keywords.map((kw) => ({
            configId: config.id,
            organizationId,
            keyword: kw.keyword,
            type: kw.type ?? null,
            enabled: kw.enabled ?? true,
          })),
          skipDuplicates: true,
        });
        const enabledKeywords = await tx.engageKeyword.findMany({
          where: {
            configId: config.id,
            organizationId,
            enabled: true,
            keyword: { in: dto.keywords.map((kw) => kw.keyword) },
          },
          select: { id: true, keyword: true },
        });
        if (enabledKeywords.length) {
          await tx.engageKeywordInitialScan.createMany({
            data: enabledKeywords.flatMap((kw) =>
              INITIAL_SCAN_PLATFORMS.map((platform) => ({
                organizationId,
                keywordId: kw.id,
                keyword: kw.keyword,
                platform,
                status: 'PENDING',
              }))
            ),
            skipDuplicates: true,
          });
        }
      }

      // Channels and accounts land in the SAME table — two createMany calls only
      // because the DTO still carries them as two lists. BOTH go through
      // buildScanTargetKey, the same boundary the per-row add endpoints use:
      // this path takes the same externally-supplied DTO and writes the same
      // table, so skipping the scope + charset guards here (as it did) let a
      // `monitoredChannels` entry on platform `x` become a tracked target whose
      // key reached the shared X `from:` query unescaped.
      if (dto.monitoredChannels?.length) {
        await tx.engageTrackedAccount.createMany({
          data: dto.monitoredChannels.map((ch) => {
            const { platform, username } = buildScanTargetKey(
              ch.platform,
              ch.channelId,
              'channel'
            );
            return {
              configId: config.id,
              organizationId,
              platform,
              username,
              displayName: ch.channelName,
              audienceSize: ch.audienceSize ?? 0,
              ...(ch.metadata && {
                metadata: ch.metadata as Prisma.InputJsonValue,
              }),
            };
          }),
          skipDuplicates: true,
        });
      }

      if (dto.trackedAccounts?.length) {
        await tx.engageTrackedAccount.createMany({
          data: dto.trackedAccounts.map((acc) => {
            const { platform, username } = buildScanTargetKey(
              acc.platform ?? 'x',
              acc.username,
              'tracked'
            );
            return {
              configId: config.id,
              organizationId,
              platform,
              username,
              ...(acc.picture && { picture: acc.picture }),
              ...(acc.categoryLabel && { categoryLabel: acc.categoryLabel }),
            };
          }),
          skipDuplicates: true,
        });
      }

      return config;
    });

    // Fast-lane hint, raised AFTER the commit — never inside the transaction.
    // A hint the extension acts on mid-transaction would have it claim against
    // rows it cannot see yet, find nothing, and retract the hint, parking this
    // setup's units on the 15-min backstop — the exact opposite of the point.
    // (clearEngageScanWork's token check narrows that race but does not remove
    // the reason to mark late.)
    const setupCreatesUnit =
      (dto.keywords ?? []).some((kw) => kw.enabled ?? true) ||
      Boolean(dto.monitoredChannels?.length) ||
      Boolean(dto.trackedAccounts?.length);
    if (setupCreatesUnit) await markEngageScanWork(organizationId);

    return config;
  }

  // ─── Admin diagnostics ───────────────────────────────────────────────────

  /**
   * Every scan unit the enumerator would produce right now, GLOBALLY — the set a
   * cursor row has to be in to still mean anything.
   *
   * A cursor is keyed by (platform, scanType, scanKey) and org-independent, so
   * "is this unit live" is a question about the whole install, not one org. The
   * filters mirror `getEnabledConfigsForOrg` exactly — `enabled: true` AND a
   * NON-NULL projectId — because that is what decides whether anything will ever
   * claim the cursor again. The legacy null-project config is the reason this
   * exists: excluding it from scanning left its cursors frozen mid-SCANNING with
   * nothing to pick them up, and the stuck-cursor diagnostic then reported them
   * as outages for months.
   *
   * Returned as SETS of scanKey, keyed the same way the enumerator keys them
   * (`normalizeKeyword` / `scanKeyFor`), so the caller compares like with like.
   */
  async getLiveScanUnitKeys(): Promise<{
    keywords: Set<string>;
    targets: Set<string>;
    /** Keys that exist ONLY under a null-project config — the legacy population. */
    nullProjectKeywords: Set<string>;
    nullProjectTargets: Set<string>;
  }> {

    const [live, legacy, liveTargets, legacyTargets] = await Promise.all([
      this._keyword.model.engageKeyword.findMany({
        where: { enabled: true, config: { enabled: true, projectId: { not: null } } },
        select: { keyword: true },
      }),
      this._keyword.model.engageKeyword.findMany({
        where: { enabled: true, config: { enabled: true, projectId: null } },
        select: { keyword: true },
      }),
      this._trackedAccount.model.engageTrackedAccount.findMany({
        where: { enabled: true, config: { enabled: true, projectId: { not: null } } },
        select: { platform: true, username: true },
      }),
      this._trackedAccount.model.engageTrackedAccount.findMany({
        where: { enabled: true, config: { enabled: true, projectId: null } },
        select: { platform: true, username: true },
      }),
    ]);

    const keywords = new Set(
      live.map((k) => normalizeKeyword(k.keyword)).filter(Boolean)
    );
    const targets = new Set(
      liveTargets.map((t) => `${normalizePlatform(t.platform)}:${scanKeyFor(t)}`)
    );
    return {
      keywords,
      targets,
      // "Only under a legacy config" — a keyword that ALSO lives under a real
      // project is live, and saying otherwise would blame the wrong thing.
      nullProjectKeywords: new Set(
        legacy
          .map((k) => normalizeKeyword(k.keyword))
          .filter((k) => k && !keywords.has(k))
      ),
      nullProjectTargets: new Set(
        legacyTargets
          .map((t) => `${normalizePlatform(t.platform)}:${scanKeyFor(t)}`)
          .filter((k) => !targets.has(k))
      ),
    };
  }

  /**
   * Delete scan cursors nothing will ever claim again.
   *
   * Two conditions, both required. The row must be older than `cutoff` — so a
   * unit merely between scans is never touched — AND absent from the live
   * enumeration set, which is the part that makes this safe: a keyword still
   * being scanned keeps its cursor however old the row looks.
   *
   * Deleting is close to free even when wrong: `EngageScanLeaseService.claim`
   * upserts the row back the moment anything asks for that unit, losing only an
   * incremental cursor position — which for a unit nobody enumerates does not
   * exist. That is why this deletes rather than marking: a tombstone column
   * would need its own sweep, and the row carries nothing worth keeping.
   *
   * Candidates are read before deleting (rather than one `deleteMany` with a
   * NOT-IN) because the live set is a composite of keyword text and
   * platform:key pairs that no single Prisma filter expresses — and because the
   * caller logs which units went, which a blind count cannot say.
   */
  async deleteOrphanedScanCursors(
    cutoff: Date,
    live: { keywords: Set<string>; targets: Set<string> },
    limit = 500
  ): Promise<{ deleted: number; examined: number }> {
    const candidates = await this._scanCursor.model.engageScanCursor.findMany({
      where: {
        OR: [
          { lastScanStartedAt: { lt: cutoff } },
          // Never claimed and never completed: a row created by an upsert whose
          // claim then lost the CAS. Bounded by createdAt so a row from the last
          // few minutes is not swept mid-race.
          { lastScanStartedAt: null, createdAt: { lt: cutoff } },
        ],
      },
      select: { id: true, platform: true, scanType: true, scanKey: true },
      // Oldest first, and ordered at all: `take` without an order is an
      // arbitrary page, so a run whose page happened to be mostly live units
      // would delete little and could be handed the same rows again next hour.
      // Ordering makes each run finish the oldest backlog first and guarantees
      // progress across runs.
      orderBy: { lastScanStartedAt: 'asc' },
      take: limit,
    });

    const doomed = candidates.filter((c) => !isLiveScanUnit(c, live));
    if (!doomed.length) return { deleted: 0, examined: candidates.length };

    const { count } = await this._scanCursor.model.engageScanCursor.deleteMany({
      where: { id: { in: doomed.map((d) => d.id) } },
    });
    return { deleted: count, examined: candidates.length };
  }

  async findStuckScanCursors(before: Date) {
    return this._scanCursor.model.engageScanCursor.findMany({
      where: {
        status: 'SCANNING',
        lastScanStartedAt: { lt: before },
      },
      select: {
        id: true,
        platform: true,
        scanType: true,
        scanKey: true,
        lastScanStartedAt: true,
        lastScannedAt: true,
      },
      orderBy: { lastScanStartedAt: 'asc' },
    });
  }

  async findFailedKeywordScans(stuckBefore: Date, since: Date | null = null) {
    return this._keywordInitialScan.model.engageKeywordInitialScan.findMany({
      where: {
        OR: [
          { status: 'FAILED' },
          { status: 'RUNNING', startedAt: { lt: stuckBefore } },
        ],
        ...(since ? { updatedAt: { gte: since } } : {}),
      },
      select: {
        id: true,
        organizationId: true,
        keyword: true,
        platform: true,
        status: true,
        startedAt: true,
        attempts: true,
        error: true,
        updatedAt: true,
      },
      orderBy: { createdAt: 'asc' },
    });
  }

  /**
   * Accounts Engage may reply as whose underlying integration is dead (needs a
   * re-auth, or is disabled) — a silent failure: the account still shows as
   * selectable while every send through it fails.
   *
   * Reads the project binding now that engageEnabled lives there. Rows for a
   * soft-deleted integration are excluded: that is a removed account, not a
   * broken one.
   */
  async findDeadReplyAccounts() {
    return this._integrationProject.model.integrationProject.findMany({
      where: {
        engageEnabled: true,
        integration: {
          deletedAt: null,
          OR: [{ refreshNeeded: true }, { disabled: true }],
        },
      },
      select: {
        id: true,
        organizationId: true,
        projectId: true,
        integrationId: true,
        integration: {
          select: {
            id: true,
            name: true,
            providerIdentifier: true,
            refreshNeeded: true,
            disabled: true,
          },
        },
      },
      orderBy: { organizationId: 'asc' },
    });
  }

  countEngageReplyErrors(since: Date | null) {
    return this._sentReply.model.engageSentReply.count({ where: diagnosticReplyErrorsWhere(since) });
  }

  async findEngageReplyErrors(since: Date | null, skip = 0, take = 20) {
    return this._sentReply.model.engageSentReply.findMany({
      where: diagnosticReplyErrorsWhere(since),
      skip,
      take,
      select: {
        id: true,
        organizationId: true,
        opportunityId: true,
        postId: true,
        createdAt: true,
        post: {
          select: { id: true, state: true, error: true, createdAt: true, updatedAt: true },
        },
        opportunity: { select: { externalPostUrl: true, platform: true } },
      },
      orderBy: [{ post: { updatedAt: 'desc' } }, { id: 'desc' }],
    });
  }

  // ─── Private helpers ──────────────────────────────────────────────────────

  private async _getConfigId(
    organizationId: string,
    projectId: string | null = null
  ): Promise<string> {
    const config = await this._config.model.engageConfig.findFirst({
      where: { organizationId, projectId },
    });
    if (!config)
      throw new NotFoundException(
        'EngageConfig not found — call GET /engage/config first'
      );
    return config.id;
  }
}
