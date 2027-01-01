import type { XhsTargetQueryDto, XhsTargetRepairDto } from '../dtos/engage/xiaohongshu-target.dto';
import { getSocialTaskQueue } from '../temporal/task-queue';
import { SendModeService } from '../extension/send-mode.service';
import { controlledReplySettings, matchesCommentReceipt, usesCommentAnchor } from '@gitroom/nestjs-libraries/extension/controlled-platforms';
import { isAccountBoundSendingEnabled } from '@gitroom/nestjs-libraries/extension/account-bound-sending.config';
import { needsSendSummary } from '@gitroom/nestjs-libraries/extension/send-business-summary';
import { AutomaticSendProducerService } from '../extension/automatic-send-producer.service';
import { isLegacyExecution } from '../extension/legacy-execution';
import { AiUsageInfo } from '@gitroom/nestjs-libraries/openai/openai.service';
import {
  BadRequestException,
  ForbiddenException,
  HttpException,
  Injectable,
  InternalServerErrorException,
  Logger,
  NotFoundException,
  OnApplicationBootstrap,
  ServiceUnavailableException,
} from '@nestjs/common';
import { EngageSentReply, Organization, State } from '@prisma/client';
import { TemporalService } from 'nestjs-temporal-core';
import dayjs from 'dayjs';
import utc from 'dayjs/plugin/utc';
import {
  EngageRepository,
  GenerationHistoryEntry,
} from '@gitroom/nestjs-libraries/engage/engage.repository';
import { ProjectValidationService } from '@gitroom/nestjs-libraries/projects/project-validation.service';
import { CONTROLLED_REPLY_PLATFORMS } from '@gitroom/nestjs-libraries/extension/controlled-platforms';
import { PostsService, RESCHEDULE_LOCKOUT_MS } from '@gitroom/nestjs-libraries/database/prisma/posts/posts.service';
import { PostOverageService } from '@gitroom/nestjs-libraries/database/prisma/posts/post-overage.service';
import { SettingsService } from '@gitroom/nestjs-libraries/database/prisma/settings/settings.service';
import { OperationPlanRepository } from '@gitroom/nestjs-libraries/database/prisma/operation-plan/operation-plan.repository';
import { MediaService } from '@gitroom/nestjs-libraries/database/prisma/media/media.service';
import { UploadFactory } from '@gitroom/nestjs-libraries/upload/upload.factory';
import { hasValidMediaExtension } from '@gitroom/helpers/utils/valid.url.path';
import { limitToOnePostableVideo } from '@gitroom/helpers/utils/postable-media';
import {
  dataUriToBuffer,
  isXAnimatedGifMp4,
  transcodeMp4ToAnimatedGif,
  xAnimatedGifPosterUrl,
} from '@gitroom/nestjs-libraries/engage/x-animated-gif';
import { fetchMediaAsDataUri } from '@gitroom/nestjs-libraries/engage/safe-media-fetch';
import { AiseeCreditService } from '@gitroom/nestjs-libraries/database/prisma/ai-pricing/aisee-credit.service';
import {
  AiseeNotificationChannel,
  AiseeNotificationClient,
  AiseeNotificationEvent,
} from '@gitroom/nestjs-libraries/notifications/aisee-notification.client';
import {
  AiseeBusinessType,
  AiseeBusinessSubType,
  AiseeClient,
} from '@gitroom/nestjs-libraries/database/prisma/ai-pricing/aisee.client';
import {
  EngageReferencePostService,
  ReferencePostGenerationError,
  ReferencePostUsage,
} from '@gitroom/nestjs-libraries/engage/engage-reference-post.service';
import {
  OPERATION_PLAN_ALLOWED_PLATFORMS_KEY,
  OPERATION_PLAN_MAX_DURATION_DAYS_KEY,
} from '@gitroom/nestjs-libraries/database/prisma/operation-plan/operation-plan.service';

dayjs.extend(utc);

// §6.1: "the sending account hit its own per-account daily cap." No dedicated
// capacity table — the cap VALUE is a Settings config; "sends so far" is a
// live COUNT (EngageRepository.countAccountSentRepliesToday).
/**
 * Legacy connected-account reply platforms. Controlled sending uses all seven
 * supported platforms and requires actual project reply authorization.
 */
export const ACCOUNT_REPLY_PLATFORMS = ['x'] as const;

/** Per-(project, platform) reply policy — the shape of EngageConfig.replyPolicies. */
export interface EngageReplyPolicy {
  /** Whether unattended replying is allowed on this platform for this project. */
  autoReplyEnabled?: boolean;
  /** Local-time window 'HH:MM'; absent = no window restriction. */
  windowStart?: string;
  windowEnd?: string;
  /** IANA timezone the window is expressed in. */
  timezone?: string;
  /** Reply strategy the driver generates with on this platform. */
  defaultStrategy?: string;
  /** Draft length tier the driver generates with. Absent = 'medium'. */
  length?: 'short' | 'medium' | 'long';
  /** @-mentions steered into the generated draft on this platform. */
  mentionTags?: string[];
  /**
   * Replies allowed per LOCAL day on this platform, clamped to the platform's
   * ceiling. Absent = DEFAULT_REPLY_DAILY_LIMIT. With the window above it forms
   * this platform's whole reply schedule, and the driver's spacing is derived
   * from the pair — see engage-reply-schedule.ts.
   */
  dailyReplyLimit?: number;
  /**
   * @deprecated The per-platform "check every N minutes" cadence. It answered
   * neither question a user actually has ("when may this account be seen
   * replying", "how many replies a day is still a person"), and answering both
   * from one number is only possible once the window's length is known — so the
   * pair replaced it and the spacing is now derived. Read-only legacy: rows
   * written by an older client still carry it, no gate consults it.
   */
  checkIntervalMinutes?: number;
}

export const ENGAGE_REPLY_ACCOUNT_DAILY_CAP_KEY =
  'engage_reply_account_daily_cap';
const DEFAULT_REPLY_ACCOUNT_DAILY_CAP = 50;
import {
  EngageEntitlementService,
  ReplyLength,
} from '@gitroom/nestjs-libraries/engage/engage-entitlement.service';
import {
  EngageConfigMetadataPatch,
  EngagePlatformPolicy,
  readEngageConfigMetadata,
} from '@gitroom/nestjs-libraries/engage/engage-config-metadata';
import {
  AddKeywordDto,
  AddKeywordsBulkDto,
  AddMonitoredChannelDto,
  ReportRedditChannelCapabilityDto,
  AddTrackedAccountDto,
  ConfirmManualReplyDto,
  ListOpportunitiesDto,
  ListSentDto,
  LocateOpportunityDto,
  LocateSentReplyDto,
  OpportunityCountsSummaryDto,
  SentCountsSummaryDto,
  SaveEngageConfigDto,
  SetupEngageDto,
  BatchScheduleReplyDto,
  BatchSendReplyDto,
  ScheduleReplyDto,
  SaveDraftDto,
  GenerateReferencePostDto,
  resolveSourceAdaptation,
  resolveThreadPostCount,
  ScoreStatsDto,
  SendReplyDto,
  UpdateKeywordDto,
  UpdateMonitoredChannelDto,
  UpdateReplyAccountDto,
  UpdateTrackedAccountDto,
  UpdateScheduledReplyDto,
} from '@gitroom/nestjs-libraries/engage/dtos/engage.dto';
import { parseXTweetId } from '@gitroom/nestjs-libraries/engage/x-tweet';
import { isThreadCapablePlatform } from '@gitroom/nestjs-libraries/integrations/thread-capability';
import { socialIntegrationList } from '@gitroom/nestjs-libraries/integrations/integration.manager';
import { referencePostTitle } from '@gitroom/nestjs-libraries/integrations/social.abstract';
import { titleFromSettings } from '@gitroom/nestjs-libraries/database/prisma/posts/settings-title';
import { normalizeEngagePlatform } from '@gitroom/nestjs-libraries/engage/engage-draft-length';
import { resolveRequestedXCeiling } from '@gitroom/nestjs-libraries/integrations/x-account-ceiling';
import {
  fetchRedditAuthorProfile,
  EngageAuthorProfile,
} from '@gitroom/nestjs-libraries/engage/engage-author';
import { parseRedditCommentId } from '@gitroom/nestjs-libraries/engage/reddit-url';
import {
  redditPublicGet,
  warmRedditLoidCache,
} from '@gitroom/nestjs-libraries/engage/reddit-loid';
import {
  isRedditBackendReadAvailable,
  redditBackendReadBlockedReason,
} from '@gitroom/nestjs-libraries/engage/reddit-egress';
import {
  dispatchReplyMetricsSync,
  buildReplyMetricsFromRaw,
  REPLY_METRICS_PLATFORMS,
  type MetricsSyncDeps,
  type RawReplyMetrics,
} from '@gitroom/nestjs-libraries/engage/engage-metrics-sync';
import { normalizeReplyMetrics } from '@gitroom/nestjs-libraries/engage/engage-metrics-stats';
import { parseDevtoCommentShortId } from '@gitroom/nestjs-libraries/engage/devto-url';
import { normalizeKeyword } from '@gitroom/nestjs-libraries/engage/engage-scan-lease.service';
import {
  buildScanTargetKey,
  ScanTargetScope,
} from '@gitroom/nestjs-libraries/engage/engage-scan-target';
import {
  EngageScanConfigService,
  fallbackOpportunityTtlDaysMap,
  hostMatchesPlatform,
  PLATFORM_HOSTS,
  type OpportunityTtlDays,
  type ScanPlatform,
} from '@gitroom/nestjs-libraries/engage/engage-scan-config.service';
import {
  BIZ_USAGE,
  runWithBizUsage,
} from '@gitroom/nestjs-libraries/database/prisma/api-usage/api-usage.service';

// Host validation lives with the platform list (engage-scan-config.service.ts's
// PLATFORM_HOSTS / hostMatchesPlatform), not here: it used to be three private
// copies in this file — an isRedditUrl, an isXUrl, and a map for the rest — and
// a platform added to SCANNABLE_PLATFORMS reached none of them.

// Event-driven metrics refresh (`refreshMetricsForPosts`): hard cap on how many
// client-supplied post ids one request may refresh, bounding external API work
// (X tier-rate risk) even if a caller sends an oversized page.
const REFRESH_METRICS_MAX_POSTS = 100;
// Floor for the returned `nextRefreshAt` AND the in-memory scan-signal debounce:
// the client caches nextRefreshAt and won't re-call before it, so this is the
// minimum spacing between effective triggers regardless of how fast a user
// browses (also stops a 0-interval plan from inviting hammering).
const DEFAULT_REFRESH_FLOOR_SECONDS = 60;

function engageRefreshFloorMs(): number {
  const value = Number(
    process.env.ENGAGE_REFRESH_FLOOR_SECONDS ?? DEFAULT_REFRESH_FLOOR_SECONDS
  );
  return (
    (Number.isFinite(value) && value > 0
      ? value
      : DEFAULT_REFRESH_FLOOR_SECONDS) * 1000
  );
}

/**
 * What POST /opportunities/:id/generate-post streams back. `text` and `postId`
 * are the original two fields; the rest describe the THREAD outcome, which the
 * caller cannot infer on its own — it never chose the platform (that is the
 * opportunity's), so it cannot know whether the platform can chain a thread.
 */
export interface ReferencePostResult {
  /** The whole post — thread parts joined by a blank line. */
  text: string;
  /** Root `Post` id. Follow-up parts are its parentPostId chain, same group. */
  postId: string;
  /** One entry per post in the chain, in publish order. */
  parts: string[];
  /** Whether a thread was actually produced (parts.length > 1). */
  thread: boolean;
  /**
   * The post's own headline, on the platforms that submit one through a field
   * of its own (`TITLE_SEPARATED_PLATFORMS`: reddit/hackernews/medium/devto).
   * Absent everywhere else, where the post has no title at all.
   *
   * This is the title that was PERSISTED — the model's own `TITLE:` line, or
   * the `referencePostTitle` fallback when it emitted none — read back out of
   * the settings actually saved, so it can never disagree with what publishes.
   *
   * Returned because the caller otherwise cannot see it: the title is lifted
   * OFF the response before `text`/`parts` are built (the body must not repeat
   * it — see reference-post-generation.md §6.5), so a client that renders the
   * streamed text alone shows a Reddit/Medium/dev.to/HN post with its headline
   * missing, and has no field to read it from.
   */
  title?: string;
  /** Only when `thread` was requested but a single post came back. */
  threadSkippedReason?: 'platform_unsupported' | 'single_post_generated';
  /**
   * Trailing thread parts discarded for overrunning the platform ceiling.
   * Present only when it happened. `parts`/`postId` already describe the
   * truncated chain — this is here so the UI can say the thread came back
   * shorter than it was written, instead of silently showing fewer posts.
   */
  droppedParts?: number;
  /**
   * How many posts were asked for (`maxThreadParts`, directly comparable to
   * `parts.length`), present only when `parts` came back shorter than that.
   * That field is an exact count, so a short chain is an outcome the UI has
   * to be able to name — whether the model would not write the last post or
   * the length gate dropped it (see `droppedParts`).
   */
  requestedParts?: number;
}

/**
 * A community the user can add as a monitored channel. Shaped to match the body
 * `POST /engage/monitored-channels` accepts, so a search hit can be added
 * verbatim — and so the extension, which produces these from Reddit's own JSON
 * when this server cannot, has one shape to target.
 */
export interface SearchedChannel {
  platform: 'reddit';
  channelId: string;
  channelName: string;
  audienceSize: number;
  metadata: {
    description?: unknown;
    url: string;
    avatar: string | null;
  };
}

@Injectable()
export class EngageService implements OnApplicationBootstrap {
  private readonly logger = new Logger(EngageService.name);
  // Same pattern as agent.graph.service.ts's uploadPictures — download an
  // external URL and re-host it via the app's own storage provider (local/R2
  // per STORAGE_PROVIDER). Not injected: UploadFactory.createStorage() is a
  // plain factory call, same as every other caller of it.
  private readonly _storage = UploadFactory.createStorage();
  // §6.1 reference-media reuse caps — no platform this app posts to accepts
  // more than a handful of images per post, and a timeout bounds the worst
  // case of a slow/hanging third-party CDN response.
  private readonly _maxReferenceMediaItems = 4;
  private readonly _referenceMediaTimeoutMs = 20_000;
  // uploadSimple buffers whole responses with no cap of its own; this bounds
  // one attachment. 64MB comfortably clears a platform-length video while
  // keeping a hostile/huge URL from being an easy memory-pressure lever.
  private readonly _maxReferenceMediaBytes = 64 * 1024 * 1024;

  constructor(
    private _engageRepository: EngageRepository,
    private _temporalService: TemporalService,
    private _postsService: PostsService,
    private _postOverageService: PostOverageService,
    private _entitlementService: EngageEntitlementService,
    private _scanConfig?: EngageScanConfigService,
    // Optional (like _scanConfig) so existing tests that construct
    // EngageService directly don't all need updating — production wiring via
    // DatabaseModule always provides both. §6.1/§6 pacing checks no-op (never
    // block a send) when either is absent, matching _scanConfig's own
    // never-throws fallback posture elsewhere in this file.
    private _operationPlanRepository?: OperationPlanRepository,
    private _settingsService?: SettingsService,
    // Same reason as the two above: optional so existing positional test
    // constructors keep working. Used only by generateReferencePost
    // (reference-post-generation.md).
    private _aiseeCredit?: AiseeCreditService,
    private _referencePostService?: EngageReferencePostService,
    private _mediaService?: MediaService,
    // Same optional-positional reason as above. Gates the org-wide aggregate
    // config on aisee-core's project switch (see getConfig).
    private _projectValidation?: ProjectValidationService,
    // Optional for the same reason as the params above: tests build this
    // service positionally. A missing client simply means no Aisee
    // notification, which is the correct degradation for a side channel.
    private _aiseeNotificationClient?: AiseeNotificationClient,
    private _automaticSends?: AutomaticSendProducerService,
    private _sendModes?: SendModeService
  ) { }

  private async isControlled(org: string) {
    return this._sendModes ? this._sendModes.isControlled(org) : isAccountBoundSendingEnabled();
  }

  // Auto-start global workflows on every app boot so pnpm dev / Docker restart
  // never leaves the system in a state where no workflow is running.
  async onApplicationBootstrap() {
    // Not awaited, and first: it is the one piece of boot work whose whole point
    // is to finish before a user request needs it, and it must not be able to
    // delay the two below (or boot) if reddit.com is slow. warmRedditLoidCache
    // returns void and swallows its own failures, so there is nothing here to
    // handle.
    warmRedditLoidCache((m) => this.logger.log(m));
    await this._seedDefaultSettings();
    await this._ensureGlobalWorkflowsRunning();
  }

  // Seed engage Settings knobs that otherwise live only as code-level fallbacks
  // and never surface in the admin Settings UI until someone sets them once.
  // Insert-if-absent only — never overwrite an operator's configured value, and
  // never let a settings failure block boot.
  private async _seedDefaultSettings() {
    if (!this._settingsService) return;
    try {
      const existing = await this._settingsService.get<number>(
        ENGAGE_REPLY_ACCOUNT_DAILY_CAP_KEY
      );
      if (existing === null || existing === undefined) {
        await this._settingsService.set(
          ENGAGE_REPLY_ACCOUNT_DAILY_CAP_KEY,
          DEFAULT_REPLY_ACCOUNT_DAILY_CAP,
          {
            type: 'number',
            description:
              'Max engage replies a single connected account may send per UTC day (0 = uncapped). Send-time pacing cap (§6.1).',
            defaultValue: DEFAULT_REPLY_ACCOUNT_DAILY_CAP,
          }
        );
      }
    } catch (err) {
      this.logger.error(
        `Failed to seed default setting ${ENGAGE_REPLY_ACCOUNT_DAILY_CAP_KEY}:`,
        err
      );
    }
  }

  // ─── Config ───────────────────────────────────────────────────────────────

  async getConfig(org: Organization, projectId?: string | null) {
    const [entitlement, scanPlatforms] = await Promise.all([
      this._entitlementService.getEntitlementSummary(org.id),
      this._resolveScanPlatforms(),
    ]);
    const scanIntervalHours = entitlement.limits.scanIntervalHours;
    const cadenceMs = scanIntervalHours * 3_600_000;
    const [config, scanStatus, priorityUsageByPlatform] = await Promise.all([
      // No projectId → the caller has no project context (the browser extension's
      // scan panel). Return the org-wide aggregate (union across every enabled
      // config, deduped) so its selectable scan units match what the server-side
      // scan loop actually enumerates. A concrete projectId → that project's
      // config only. aisee-app always passes projectId, so it is unaffected.
      // The two branches treat aisee-core's `Product.is_active` switch
      // DIFFERENTLY, because they answer different questions:
      //
      //   projectId → a READ of one project, for aisee-app's per-project
      //     Engage settings page. It must NOT filter: the user edits keywords
      //     here, and hiding them on a deactivated project reads as data loss
      //     rather than "switched off". Reads stay open on a deactivated
      //     project by design (ProjectAuthGuard only asserts ACCESS on GET) so
      //     it can be inspected and switched back on. The verdict is reported
      //     instead, as `projectActive` below.
      //
      //   no projectId → the browser extension's org-wide scan panel, whose
      //     whole contract is to list the units claimNext will actually claim.
      //     It has no project dimension at all (keywords are deduped across
      //     projects into one flat list), so there is nothing a per-row status
      //     flag could even be attached to — filtering is the only coherent
      //     answer, and it restores the parity claimNext's own gate broke.
      projectId
        ? this._engageRepository.getOrCreateConfig(org.id, projectId)
        : this._engageRepository.getOrgAggregateConfig(
            org.id,
            this._projectValidation
              ? async (pid) =>
                  // Fails OPEN on `unknown`: this list is read-only, so wrongly
                  // showing a keyword costs one empty claim, while wrongly
                  // hiding the org's whole configuration over a brief
                  // aisee-core blip reads as data loss.
                  (await this._projectValidation!.getActivationVerdict(
                    org.id,
                    pid
                  )) !== 'inactive'
              : undefined
          ),
      // getOrgScanStatus stays org-scoped (not yet project-aware) — a known,
      // separately-flagged gap, not a regression introduced here. It DOES take
      // the resolved scan allowlist, so what it reports as pending matches what
      // the scan loop enumerates (see its own comment).
      this._engageRepository.getOrgScanStatus(
        org.id,
        scanIntervalHours,
        scanPlatforms
      ),
      // Org-wide enabled tracked+channels per platform — feeds the per-platform
      // priority-accounts rollup in entitlement.counts.priorityAccounts.
      this._entitlementService.getPriorityAccountsUsageByPlatform(org.id),
    ]);

    // Per-keyword per-platform scan times (from EngageScanCursor). Queried after
    // config so we know the keyword list; empty map when no keywords configured.
    const keywordKeys = Array.from(
      new Set(
        config.keywords
          .filter((k) => k.enabled)
          .map((k) => normalizeKeyword(k.keyword))
          .filter(Boolean)
      )
    );
    const kwCursors = await this._engageRepository.getKeywordCursors(
      keywordKeys,
      cadenceMs,
      Date.now(),
      scanPlatforms
    );
    // Decorate each keyword with its per-platform scan cursor times.
    const keywords = config.keywords.map((kw) => {
      const key = normalizeKeyword(kw.keyword);
      return { ...kw, scanCursors: kwCursors[key] ?? [] };
    });

    // Decorate channels / tracked accounts with their REAL EngageScanCursor
    // last/next scan, exactly like keywords. Previously they carried only the
    // per-row bookkeeping field (EngageMonitoredChannel.lastScannedAt /
    // EngageTrackedAccount.lastCheckedAt), which ONLY the workflow writes — so a
    // unit advanced by the extension scan path showed a stale "last scanned"
    // while its shared cursor was fresh. scanCursor is the single source of truth
    // the frontends read; the legacy field is overwritten with it for back-compat.
    const [channelCursors, trackedCursors] = await Promise.all([
      this._engageRepository.getChannelCursors(
        config.monitoredChannels.map((c) => ({
          platform: c.platform,
          channelId: c.channelId,
        })),
        cadenceMs,
        Date.now(),
        scanPlatforms
      ),
      this._engageRepository.getTrackedCursors(
        config.trackedAccounts.map((a) => ({
          platform: a.platform,
          username: a.username,
        })),
        cadenceMs,
        Date.now(),
        scanPlatforms
      ),
    ]);
    const monitoredChannels = config.monitoredChannels.map((ch) => {
      const cur = channelCursors[`${ch.platform}:${ch.channelId}`] ?? null;
      return {
        ...ch,
        lastScannedAt: cur?.lastScannedAt ?? ch.lastScannedAt ?? null,
        scanCursor: cur,
      };
    });
    const trackedAccounts = config.trackedAccounts.map((a) => {
      const cur = trackedCursors[`${a.platform}:${a.username}`] ?? null;
      return {
        ...a,
        lastCheckedAt: cur?.lastScannedAt ?? a.lastCheckedAt ?? null,
        scanCursor: cur,
      };
    });

    // Per-type added/active/max so the frontend renders "active / added / cap"
    // without re-deriving it. `added` = total rows (incl. disabled), straight off
    // the already-loaded config lists (no extra query); `active` reuses the
    // enabled-only counts in entitlement.usage; `max` is the plan cap (null =
    // unlimited, 0 = feature hidden). subreddits mirrors usage.subreddits, which
    // counts ALL monitored channels (no platform filter) — keep them aligned.
    //
    // trackedAccounts and subreddits share ONE cap pair (priorityAccountsMax /
    // priorityAccountsPerProjectMax), scoped PER PLATFORM: both blocks report
    // the same `max`, which bounds accounts+channels combined on EACH platform,
    // while `added`/`active` here are totals across platforms. A UI that wants
    // to pre-disable "+ Add" must count per platform; the server-side assert
    // (which receives the platform) remains the source of truth either way.
    //
    // Two caps apply to every activation, so each type also carries a `project`
    // block with the SAME shape scoped to the requested project. It is null when
    // no projectId was passed (the extension's org-wide aggregate view has no
    // single project to report). Its counts come from the already-loaded config
    // lists — with a projectId, `config` IS that project's config — so this adds
    // no query. The UI should disable "+ Add" when EITHER cap is reached.
    const enabledCount = <T extends { enabled: boolean }>(rows: T[]) =>
      rows.filter((r) => r.enabled).length;
    const projectCounts = projectId
      ? {
          keywords: {
            added: config.keywords.length,
            active: enabledCount(config.keywords),
            max: entitlement.limits.keywordsPerProjectMax,
          },
          trackedAccounts: {
            added: config.trackedAccounts.length,
            active: enabledCount(config.trackedAccounts),
            max: entitlement.limits.priorityAccountsPerProjectMax,
          },
          subreddits: {
            added: config.monitoredChannels.length,
            active: enabledCount(config.monitoredChannels),
            max: entitlement.limits.priorityAccountsPerProjectMax,
          },
        }
      : null;
    // The authoritative per-platform rollup for the shared priority-accounts
    // pool: `max`/`projectMax` are the per-platform caps, and each platform
    // entry carries the org-wide enabled count plus (when a projectId scoped
    // this call) this project's added/active. A platform is addable when
    // `active < max` AND `project.active < projectMax` (null = unlimited) —
    // exactly what the server-side assert enforces.
    const projectPerPlatform = projectId
      ? (() => {
          const map: Record<string, { added: number; active: number }> = {};
          const bump = (platform: string, enabled: boolean) => {
            const entry = (map[platform] ??= { added: 0, active: 0 });
            entry.added += 1;
            if (enabled) entry.active += 1;
          };
          for (const a of config.trackedAccounts) bump(a.platform, a.enabled);
          for (const c of config.monitoredChannels) bump(c.platform, c.enabled);
          return map;
        })()
      : null;
    const priorityPlatforms = new Set([
      ...Object.keys(priorityUsageByPlatform),
      ...Object.keys(projectPerPlatform ?? {}),
    ]);
    const priorityAccounts = {
      max: entitlement.limits.priorityAccountsMax,
      projectMax: entitlement.limits.priorityAccountsPerProjectMax,
      byPlatform: Object.fromEntries(
        [...priorityPlatforms].map((platform) => [
          platform,
          {
            active: priorityUsageByPlatform[platform] ?? 0,
            project: projectPerPlatform
              ? projectPerPlatform[platform] ?? { added: 0, active: 0 }
              : null,
          },
        ])
      ),
    };
    const counts = {
      keywords: {
        added: config.keywords.length,
        active: entitlement.usage.keywords,
        max: entitlement.limits.keywordsMax,
        project: projectCounts?.keywords ?? null,
      },
      trackedAccounts: {
        added: config.trackedAccounts.length,
        active: entitlement.usage.trackedAccounts,
        max: entitlement.limits.priorityAccountsMax,
        project: projectCounts?.trackedAccounts ?? null,
      },
      subreddits: {
        added: config.monitoredChannels.length,
        active: entitlement.usage.subreddits,
        max: entitlement.limits.priorityAccountsMax,
        project: projectCounts?.subreddits ?? null,
      },
      priorityAccounts,
    };
    // Lifted out of `metadata` so the response keeps its historical top-level
    // shape — the HTTP contract never mentioned where these were stored.
    const settings = readEngageConfigMetadata(config as any);

    return {
      ...config,
      // Top-level fields with the names and shapes clients already expect.
      autoReplyEnabled: settings.autoReplyEnabled,
      replyPolicies: settings.replyPolicies,
      // With a projectId, `config` IS that project's row and `settings` (read
      // from its own metadata) is already correct. Without one, `config` is
      // the org-wide aggregate, which precomputes this same field by ORing
      // across every real project — `settings.automationEnabled` there would
      // instead read the null-project base row, which Automation never
      // writes to and so always reports off. See getOrgAggregateConfig.
      automationEnabled:
        (config as { automationEnabled?: boolean }).automationEnabled ??
        settings.automationEnabled,
      keywords,
      monitoredChannels,
      trackedAccounts,
      scanPlatforms,
      // Plan limits + current usage + reply pricing, so the frontend can disable
      // entrypoints and show usage. Backend asserts remain the source of truth.
      // `entitlement.counts` adds per-type added/active/max for the UI.
      entitlement: { ...entitlement, counts },
      // Single per-plan scan cadence applied to keyword/channel/tracked alike.
      // Legacy per-type keys kept for frontend compatibility (all equal now).
      scanIntervals: {
        scanIntervalHours,
        keywordHours: scanIntervalHours,
        channelHours: scanIntervalHours,
        trackedHours: scanIntervalHours,
      },
      // Per-org last/next scan timing (derived from EngageScanCursor). Overall +
      // per-type (keyword / channel / tracked). next is derived, never stored.
      scanStatus,
      // Admin-configured operation-plan limits, surfaced here so a plan-creation
      // UI can bound its date range / platform picker from the same call. Only
      // the client-relevant knobs — `operation_plan.platform_cadence` is
      // deliberately NOT exposed: it steers the generator's editorial strategy
      // and no client has a use for it.
      operationPlan: await this._getOperationPlanConfig(),
      // How many days a scanned post stays actionable before its opportunity
      // expires, per platform. Admin-configured (engage_opportunity_ttl_days_by_platform
      // via PUT /admin/settings/:key); surfaced here read-only so a client can
      // show "expires in N days" without a separate call.
      opportunityTtlDays: await this._getOpportunityTtlDaysConfig(),
      // Is this project still switched on in aisee-core (`Product.is_active`)?
      // Reported rather than enforced: everything above is still returned for a
      // deactivated project so the settings page stays inspectable, and this
      // flag is what lets the UI say "scanning and replying are paused" instead
      // of silently showing a configuration that no longer runs.
      //
      // Costs no extra aisee-core call: ProjectAuthGuard already validated this
      // projectId on the way in, and the verdict it cached is what this reads.
      // `null` when there is no project to report on (the org-wide aggregate)
      // or when the verdict could not be reached — a client must not render
      // "deactivated" on the strength of an aisee-core outage.
      projectActive: await this._resolveProjectActive(org.id, projectId),
    };
  }

  /**
   * Tri-state `projectActive` for the getConfig response: true/false when
   * aisee-core answered, null when there is nothing to ask about or the answer
   * did not arrive. Never throws — this decorates a read that must still
   * succeed when project validation is down.
   */
  private async _resolveProjectActive(
    organizationId: string,
    projectId?: string | null
  ): Promise<boolean | null> {
    if (!projectId || !this._projectValidation) return null;
    const verdict = await this._projectValidation.getActivationVerdict(
      organizationId,
      projectId
    );
    return verdict === 'unknown' ? null : verdict === 'active';
  }

  /**
   * Effective opportunity TTL (days) per platform, read-only decoration on
   * `/engage/config`. Falls back to the env/default resolution (no DB read)
   * when `_scanConfig` was not wired in (e.g. a test constructing EngageService
   * directly) — mirrors `_scanConfig`'s own never-throws posture elsewhere in
   * this file.
   */
  /**
   * The live scan-platform allowlist (settings.providers.user_allowed_platforms;
   * absent → ENGAGE_SUPPORTED_PLATFORMS), as EngageScanTasksService resolves it
   * for unit enumeration. Handed to the scan-status readers so they report the
   * same set the scan loop actually works on.
   *
   * Returns undefined rather than [] ONLY when it cannot be resolved (`_scanConfig`
   * not wired in, or the Settings read threw): the callers treat undefined as
   * "no platform gate", so a wiring gap degrades to the old, wider reading
   * instead of silently reporting that nothing is scheduled. An authoritative
   * `[]` (operator saved an empty catalog) is passed through and gates everything
   * out.
   */
  private async _resolveScanPlatforms(): Promise<string[] | undefined> {
    if (!this._scanConfig?.getSupportedScanPlatforms) return undefined;
    try {
      const resolved = await this._scanConfig.getSupportedScanPlatforms();
      return Array.isArray(resolved) ? [...resolved] : undefined;
    } catch (err) {
      this.logger.warn(
        `Scan platform resolution failed; reporting scan status ungated: ${
          (err as Error)?.message ?? err
        }`
      );
      return undefined;
    }
  }

  private async _getOpportunityTtlDaysConfig(): Promise<OpportunityTtlDays> {
    if (!this._scanConfig) return fallbackOpportunityTtlDaysMap();
    try {
      return await this._scanConfig.getOpportunityTtlDaysMap();
    } catch (err) {
      this.logger.error(
        'Failed to read engage_opportunity_ttl_days_by_platform for /engage/config:',
        err
      );
      return fallbackOpportunityTtlDaysMap();
    }
  }

  /**
   * Global operation-plan knobs a client needs to build a valid create request.
   *
   * `allowedPlatforms` is the raw `operation_plan.allowed_platforms` allowlist,
   * returned verbatim — it is the ONLY platform gate the create endpoint applies
   * (publishing is by-platform via the plugin, so a platform needs no connected
   * integration; see OperationPlanService._validateInput). Returning the
   * allowlist as-is keeps the picker in lockstep with what POST accepts when a
   * list is configured.
   *
   * An empty allowlist means the admin has NOT scoped platforms: the create
   * endpoint is then unrestricted, but a UI cannot render a picker from
   * "anything", so this returns `[]` — configure the allowlist to drive the
   * picker. (Deliberately NOT intersected with connected integrations: an
   * unconnected platform is still plannable, so filtering by connection would
   * hide platforms POST would accept.)
   */
  private async _getOperationPlanConfig(): Promise<{
    maxDurationDays: number;
    allowedPlatforms: string[];
  }> {
    const fallback = { maxDurationDays: 30, allowedPlatforms: [] as string[] };
    if (!this._settingsService) return fallback;
    try {
      const [maxDays, allowedRaw] = await Promise.all([
        this._settingsService.get<number>(OPERATION_PLAN_MAX_DURATION_DAYS_KEY),
        this._settingsService.get(OPERATION_PLAN_ALLOWED_PLATFORMS_KEY),
      ]);
      const allowlist = Array.isArray(allowedRaw)
        ? allowedRaw.filter(
            (p): p is string => typeof p === 'string' && p.trim().length > 0
          )
        : [];
      // `SettingsService.get` returns null on a missing key, and `Number(null)`
      // is 0 — which would pass Number.isFinite and cap every plan at zero days.
      // Only an actual positive number may override the default.
      const maxDaysValue =
        maxDays === null || maxDays === undefined ? NaN : Number(maxDays);
      return {
        maxDurationDays:
          Number.isFinite(maxDaysValue) && maxDaysValue > 0
            ? maxDaysValue
            : fallback.maxDurationDays,
        allowedPlatforms: allowlist,
      };
    } catch (err) {
      // Config is decoration on this endpoint — never fail the whole Engage
      // page because a Settings read hiccuped.
      this.logger.error(
        'Failed to read operation-plan settings for /engage/config:',
        err
      );
      return fallback;
    }
  }

  async saveConfig(org: Organization, dto: SaveEngageConfigDto) {
    // The unattended-reply driver only ever reads project-scoped configs
    // (getAutoReplyConfigs filters projectId: { not: null }), so a mode set on
    // the legacy null-project row would be accepted, stored, echoed back by
    // GET /config — and never do anything. Refuse it instead of shipping a
    // switch that silently does nothing.
    if (dto.autoReplyEnabled && !dto.projectId) {
      throw new BadRequestException({
        code: 'engage_auto_reply_requires_project',
        message:
          "autoReplyEnabled requires a projectId — unattended replying is driven by a project's operation plan.",
      });
    }
    // `enabled` is still a column (scan enumeration filters on it); the two
    // settings are folded into `metadata`. The HTTP contract is unchanged —
    // only where the values are stored moved.
    const metadata: EngageConfigMetadataPatch = {
      ...(dto.autoReplyEnabled !== undefined && {
        autoReplyEnabled: dto.autoReplyEnabled,
      }),
      ...(dto.replyPolicies !== undefined && {
        replyPolicies: dto.replyPolicies as Record<string, EngagePlatformPolicy>,
      }),
    };
    const result = await this._engageRepository.saveConfig(
      org.id,
      {
        ...(dto.enabled !== undefined && { enabled: dto.enabled }),
        ...(Object.keys(metadata).length ? { metadata } : {}),
      },
      dto.projectId
    );
    if (dto.enabled) {
      await this.activateScanning(org);
    }
    return result;
  }

  async activateScanning(org: Organization) {
    await this._ensureGlobalWorkflowsRunning();
    this.triggerImmediateScan(org).catch((err) => this.logger.warn(`Immediate scan trigger failed for org ${org.id}:`, err));
  }

  async setupEngage(org: Organization, dto: SetupEngageDto) {
    // Resolve the config up front so the quota check can see what already
    // exists (repository.setupEngage upserts the same row, so this is
    // idempotent — it only flips enabled=true a moment earlier).
    const config = await this._engageRepository.getOrCreateConfig(
      org.id,
      dto.projectId
    );
    await this._assertSetupWithinQuota(org.id, config, dto);
    const result = await this._engageRepository.setupEngage(
      org.id,
      dto,
      dto.projectId
    );
    await this._ensureGlobalWorkflowsRunning();
    this.triggerImmediateScan(org).catch((err) =>
      this.logger.warn(`Immediate scan trigger failed for org ${org.id}:`, err)
    );
    return result;
  }

  /**
   * Quota gate for the bulk setup path, which writes all three unit types at
   * once and would otherwise bypass both the org-wide and the per-project cap.
   *
   * Charges the NET NEW activations, not the payload size: repository.setupEngage
   * appends with `createMany({ skipDuplicates: true })` — it never deletes, and a
   * row that already exists under this config is silently skipped (and keeps its
   * current `enabled` value). Counting the raw payload would therefore make a
   * legitimate re-run of the same setup fail once the totals approach the cap.
   *
   * Dedup mirrors each table's unique key exactly — `(configId, keyword)`,
   * `(configId, platform, channelId)`, `(configId, platform, username)` — so a
   * payload repeating the same unit is charged once, like the write will be.
   * Keywords are compared raw because AddKeywordDto already trims/collapses them
   * at the boundary, matching what gets stored. Channels and tracked accounts
   * have no `enabled` field in the DTO and land on the schema default (true), so
   * every genuinely new one counts; a keyword explicitly sent as
   * `enabled: false` costs nothing, since caps only ever count enabled rows.
   */
  private async _assertSetupWithinQuota(
    orgId: string,
    config: {
      id: string;
      keywords: { keyword: string }[];
      monitoredChannels: { platform: string; channelId: string }[];
      trackedAccounts: { platform: string; username: string }[];
    },
    dto: SetupEngageDto
  ): Promise<void> {
    const newUnits = <T>(
      incoming: T[] | undefined,
      key: (item: T) => string,
      existingKeys: string[]
    ): number => {
      const existing = new Set(existingKeys);
      const fresh = new Set<string>();
      for (const item of incoming ?? []) {
        const k = key(item);
        if (!existing.has(k)) fresh.add(k);
      }
      return fresh.size;
    };

    const keywords = newUnits(
      (dto.keywords ?? []).filter((kw) => kw.enabled !== false),
      (kw) => kw.keyword,
      config.keywords.map((kw) => kw.keyword)
    );

    // Channels and tracked accounts share ONE per-platform priority-accounts
    // pool, so their net-new units are grouped by platform and asserted as a
    // single combined charge per platform — asserting the two types separately
    // would let each fill the same pool past the cap.
    const perPlatform = new Map<string, number>();
    const chargePlatform = (platform: string, keys: Set<string>) => {
      if (keys.size > 0) {
        perPlatform.set(platform, (perPlatform.get(platform) ?? 0) + keys.size);
      }
    };
    const freshKeys = <T>(
      incoming: T[] | undefined,
      key: (item: T) => string,
      existingKeys: string[]
    ): Map<string, Set<string>> => {
      // platform → fresh unit keys, deduped the same way the write will be.
      const existing = new Set(existingKeys);
      const byPlatform = new Map<string, Set<string>>();
      for (const item of incoming ?? []) {
        const k = key(item);
        if (existing.has(k)) continue;
        const platform = k.slice(0, k.indexOf(':'));
        if (!byPlatform.has(platform)) byPlatform.set(platform, new Set());
        byPlatform.get(platform)!.add(k);
      }
      return byPlatform;
    };
    // BOTH sides of the comparison go through the same key function the WRITE
    // uses (buildScanTargetKey → normalizePlatform + normalizeUsername). The
    // stored value is normalized, so projecting the raw DTO value here would
    // never match a channel the org already has — every re-run of an identical
    // setup would be charged against the cap again while createMany's
    // skipDuplicates correctly wrote nothing. An unparseable entry (bad scope
    // or charset) is left to the repository's own guard to reject with a 400;
    // charging it here would be wrong either way.
    const targetKey = (
      rawPlatform: string | null | undefined,
      rawKey: string,
      scope: ScanTargetScope
    ): string | null => {
      try {
        const { platform, username } = buildScanTargetKey(
          rawPlatform,
          rawKey,
          scope
        );
        return `${platform}:${username}`;
      } catch {
        return null;
      }
    };
    const definedKeys = (keys: (string | null)[]) =>
      keys.filter((k): k is string => !!k);

    for (const [platform, keys] of freshKeys(
      dto.monitoredChannels,
      (ch) =>
        targetKey(ch.platform, ch.channelId, 'channel') ??
        `${ch.platform}:${ch.channelId}`,
      definedKeys(
        config.monitoredChannels.map((ch) =>
          targetKey(ch.platform, ch.channelId, 'channel')
        )
      )
    )) {
      chargePlatform(platform, keys);
    }
    // `platform ?? 'x'` mirrors the default repository.setupEngage writes.
    for (const [platform, keys] of freshKeys(
      dto.trackedAccounts,
      (acc) =>
        targetKey(acc.platform ?? 'x', acc.username, 'tracked') ??
        `${acc.platform ?? 'x'}:${acc.username}`,
      definedKeys(
        config.trackedAccounts.map((acc) =>
          targetKey(acc.platform, acc.username, 'tracked')
        )
      )
    )) {
      chargePlatform(platform, keys);
    }

    // Sequential, not parallel: the first cap to be exceeded should be the one
    // reported, and each assert issues its own counting queries anyway.
    if (keywords > 0) {
      await this._entitlementService.assertCanActivate(
        orgId,
        'keyword',
        keywords,
        config.id
      );
    }
    for (const [platform, count] of perPlatform) {
      await this._entitlementService.assertCanActivate(
        orgId,
        'tracked',
        count,
        config.id,
        platform
      );
    }
  }

  async resetConfig(org: Organization, projectId?: string | null) {
    return this._engageRepository.resetConfig(org.id, projectId);
  }

  // ─── Keywords ─────────────────────────────────────────────────────────────

  // NOTE for every add* below: the config is resolved BEFORE the entitlement
  // assert, because the per-project cap is keyed on the config id. Resolving it
  // first only ever materialises an empty config row (idempotent upsert) — the
  // units themselves are still written after the assert passes.
  async addKeyword(org: Organization, dto: AddKeywordDto) {
    const config = await this._engageRepository.getOrCreateConfig(
      org.id,
      dto.projectId
    );
    await this._entitlementService.assertCanActivate(
      org.id,
      'keyword',
      1,
      config.id
    );
    return this._engageRepository.addKeyword(config.id, org.id, dto);
  }

  async addKeywordsBulk(org: Organization, dto: AddKeywordsBulkDto) {
    const config = await this._engageRepository.getOrCreateConfig(
      org.id,
      dto.projectId
    );
    await this._entitlementService.assertCanActivate(
      org.id,
      'keyword',
      dto.keywords.length,
      config.id
    );
    return this._engageRepository.addKeywordsBulk(config.id, org.id, dto);
  }

  async updateKeyword(org: Organization, id: string, dto: UpdateKeywordDto) {
    if (dto.enabled === true) {
      await this._entitlementService.assertCanEnable(org.id, 'keyword', id);
    }
    return this._engageRepository.updateKeyword(org.id, id, dto);
  }

  async deleteKeyword(org: Organization, id: string) {
    return this._engageRepository.deleteKeyword(org.id, id);
  }

  async getKeywordPosts(org: Organization, keywordId: string) {
    return this._engageRepository.getKeywordPosts(org.id, keywordId);
  }

  // ─── Monitored Channels ───────────────────────────────────────────────────

  async listMonitoredChannels(org: Organization, projectId?: string | null) {
    return this._engageRepository.listMonitoredChannels(org.id, projectId);
  }

  async addMonitoredChannel(org: Organization, dto: AddMonitoredChannelDto) {
    const config = await this._engageRepository.getOrCreateConfig(
      org.id,
      dto.projectId
    );
    await this._entitlementService.assertCanActivate(
      org.id,
      'subreddit',
      1,
      config.id,
      dto.platform
    );
    return this._engageRepository.addMonitoredChannel(config.id, org.id, dto);
  }

  /**
   * Record what the extension observed about a subreddit's posting rules while
   * publishing there.
   *
   * Deliberately not gated on entitlements or on the subreddit being monitored:
   * it writes no new rows (see recordRedditChannelCapability) and only enriches
   * ones this org already has, so there is nothing to meter. `updated: 0` is a
   * normal answer, not an error — the extension reports after every publish and
   * cannot know whether this org monitors the community it just posted to.
   */
  async reportRedditChannelCapability(
    org: Organization,
    dto: ReportRedditChannelCapabilityDto
  ) {
    const result = await this._engageRepository.recordRedditChannelCapability(
      org.id,
      dto.subreddit,
      {
      ...(dto.flairs ? { flairs: dto.flairs } : {}),
      ...(dto.flairTemplates ? { flairTemplates: dto.flairTemplates } : {}),
      ...(typeof dto.flairRequired === 'boolean'
        ? { flairRequired: dto.flairRequired }
        : {}),
      ...(typeof dto.titleTagRequired === 'boolean'
        ? { titleTagRequired: dto.titleTagRequired }
        : {}),
      source: 'extension',
      }
    );
    return result.updated === 0 ? { ...result, supportsUnmonitoredFlairRetry: true as const } : result;
  }

  async updateMonitoredChannel(
    org: Organization,
    id: string,
    dto: UpdateMonitoredChannelDto
  ) {
    if (dto.enabled === true) {
      await this._entitlementService.assertCanEnable(org.id, 'subreddit', id);
    }
    return this._engageRepository.updateMonitoredChannel(org.id, id, dto);
  }

  async removeMonitoredChannel(org: Organization, id: string) {
    return this._engageRepository.removeMonitoredChannel(org.id, id);
  }

  /**
   * Channel search, with an explicit "ask the extension instead" answer.
   *
   * The response shape carries `needsExtension` rather than just an empty list
   * because those two cases need opposite handling in the UI and were
   * indistinguishable before: "Reddit has no community matching this" is a dead
   * end the user should see, while "this server cannot reach Reddit" is a
   * retry the browser can satisfy on its own. Returning [] for both is what made
   * a blocked egress look like a bad search term.
   *
   * The backend is still tried FIRST when it has a working route: it answers in
   * one request, needs no extension installed, and does not drive a tab. The
   * extension is the fallback, not the default.
   */
  async searchChannels(
    org: Organization,
    platform: string,
    query: string
  ): Promise<{ results: SearchedChannel[]; needsExtension: boolean }> {
    if (platform !== 'reddit') return { results: [], needsExtension: false };

    // One route to check, because there is now one route: the breaker models
    // exactly what _searchRedditSubreddits uses (see the note there on why the
    // OAuth branch is gone).
    if (!isRedditBackendReadAvailable()) {
      this.logger.log(
        `[redditSearch] no Reddit egress (${redditBackendReadBlockedReason()}); handing off to the extension`
      );
      return { results: [], needsExtension: true };
    }

    const results = await this._searchRedditSubreddits(query);
    // An empty result from a REACHABLE Reddit is a real answer; an empty result
    // from a route that just broke is not. Re-checking the breaker after the
    // call is what tells them apart — _searchRedditSubreddits swallows its own
    // failures, so its return value alone cannot.
    if (!results.length && !isRedditBackendReadAvailable()) {
      return { results: [], needsExtension: true };
    }
    return { results, needsExtension: false };
  }

  // ─── Tracked Accounts ─────────────────────────────────────────────────────

  async listTrackedAccounts(org: Organization, projectId?: string | null) {
    return this._engageRepository.listTrackedAccounts(org.id, projectId);
  }

  async addTrackedAccount(org: Organization, dto: AddTrackedAccountDto) {
    const config = await this._engageRepository.getOrCreateConfig(
      org.id,
      dto.projectId
    );
    // `?? 'x'` mirrors the default platform repository.addTrackedAccount writes.
    await this._entitlementService.assertCanActivate(
      org.id,
      'tracked',
      1,
      config.id,
      dto.platform ?? 'x'
    );
    return this._engageRepository.addTrackedAccount(config.id, org.id, dto);
  }

  async updateTrackedAccount(
    org: Organization,
    id: string,
    dto: UpdateTrackedAccountDto
  ) {
    if (dto.enabled === true) {
      await this._entitlementService.assertCanEnable(org.id, 'tracked', id);
    }
    return this._engageRepository.updateTrackedAccount(org.id, id, dto);
  }

  async removeTrackedAccount(org: Organization, id: string) {
    return this._engageRepository.removeTrackedAccount(org.id, id);
  }

  // ─── Reply Accounts ───────────────────────────────────────────────────────

  /**
   * Connected accounts Engage may reply as, for this project.
   *
   * Controlled candidates expose real project permissions on every supported
   * platform. Legacy X enumeration retains its historical settings semantics.
   */
  async listReplyAccounts(org: Organization, projectId?: string | null) {
    const controlled = await this.isControlled(org.id);
    if (controlled && projectId) {
      if (!this._projectValidation) throw new ServiceUnavailableException('PROJECT_VALIDATION_UNAVAILABLE');
      await this._projectValidation.assertProjectAccess(org.id, projectId);
    }
    return this._engageRepository.listReplyAccountIntegrations(
      org.id,
      projectId,
      controlled ? [...CONTROLLED_REPLY_PLATFORMS, 'linkedin-page'] : ACCOUNT_REPLY_PLATFORMS,
      controlled
    );
  }

  async upsertReplyAccountSettings(
    org: Organization,
    integrationId: string,
    dto: UpdateReplyAccountDto
  ) {
    return this._engageRepository.upsertReplyAccount(
      org.id,
      integrationId,
      dto
    );
  }

  // ─── Opportunities ────────────────────────────────────────────────────────

  async listOpportunities(org: Organization, dto: ListOpportunitiesDto) {
    return this._engageRepository.listOpportunities(org.id, dto);
  }

  async dismissOpportunity(
    org: Organization,
    id: string,
    projectId?: string | null
  ) {
    return this._engageRepository.dismissOpportunity(org.id, id, projectId);
  }

  /**
   * The extension reporting that a reply target no longer exists on the
   * platform (deleted post, removed article, suspended author).
   *
   * The repository owns both the entitlement check and the two writes — see
   * markOpportunityTargetGone for why a global row is safe to stamp from an
   * org-scoped call. This layer adds only the user-facing notification.
   */
  async markOpportunityTargetGone(
    org: Organization,
    id: string,
    reason: string,
    confirmed: boolean
  ) {
    const result = await this._engageRepository.markOpportunityTargetGone(
      org.id,
      id,
      reason,
      confirmed
    );

    // A reply the extension was carrying just ended without going out, so the
    // user hears about it here — the same ENGAGE_REPLY_FAILED that
    // closeUnconfirmedReply sends, because from the user's side the two are one
    // outcome: "the queued reply will not be sent." Retryable failures (signed
    // out, rate limited, markup moved) never reach this method — they stay in
    // QUEUE and go out on a later poll, and notifying on those would announce a
    // failure that has not happened yet.
    await this._notifyRepliesFailed(org, result.closedReplyIds);

    return result;
  }

  /**
   * The extension reporting that the PLATFORM refuses replies on this post —
   * comments turned off, thread locked, responses closed.
   *
   * The repository owns the entitlement check and both writes; see
   * markOpportunityRepliesDisabled for why this one stamps a globally-shared
   * row when an unconfirmed target-gone report may not. This layer adds only
   * the user-facing notification.
   */
  async markOpportunityRepliesDisabled(
    org: Organization,
    id: string,
    reason: string
  ) {
    const result = await this._engageRepository.markOpportunityRepliesDisabled(
      org.id,
      id,
      reason
    );

    // Same reasoning as markOpportunityTargetGone: whatever the platform's
    // reason, the queued reply is closed and will not be re-sent.
    await this._notifyRepliesFailed(org, result.closedReplyIds);

    return result;
  }

  /**
   * Tell the Aisee notification centre that queued replies were closed without
   * being sent.
   *
   * Shared by every terminal extension-failure path: the target is gone, the
   * post refuses replies, or a send fired and could never be confirmed. All
   * three leave a reply in ERROR that nothing will retry, which is the only
   * thing the user can act on — so all three emit the same event, keyed per
   * reply (`engage.reply_failed:{sentReplyId}`) exactly as the published event
   * is, since an org may have several replies parked on one opportunity.
   *
   * Best-effort throughout: the client never throws, a context lookup that
   * fails still emits with the platform/project fields absent rather than
   * dropping the notification, and nothing here can fail the report that
   * triggered it — the reply is already closed in the database.
   */
  private async _notifyRepliesFailed(
    org: Organization,
    sentReplyIds: string[]
  ) {
    if (!sentReplyIds?.length || !this._aiseeNotificationClient) return;

    for (const sentReplyId of sentReplyIds) {
      const ctx = await this._engageRepository
        .getSentReplyContext(org.id, sentReplyId)
        .catch(() => null);
      await this._aiseeNotificationClient.notify({
        organizationId: org.id,
        eventKey: AiseeNotificationEvent.ENGAGE_REPLY_FAILED,
        dedupKey: `engage.reply_failed:${sentReplyId}`,
        data: {
          platform: ctx?.platform,
          sent_reply_id: sentReplyId,
          project_id: ctx?.projectId || undefined,
        },
        channel: AiseeNotificationChannel.ENGAGE,
      });
    }
  }

  /** Persist a human decision to close a reply, with an explicit terminal acknowledgement. */
  async closeManuallyFailedReply(
    org: Organization,
    sentReplyId: string,
    reason: string
  ) {
    const message = reason.trim();
    if (!message || message.length > 500) {
      throw new BadRequestException('A failure reason of 1 to 500 characters is required');
    }
    await this._engageRepository.closeManuallyFailedReply(org.id, sentReplyId, message);
    return { ok: true, terminal: true, state: 'ERROR' };
  }

  /**
   * The extension reporting an ORDINARY (retryable) send failure — signed
   * out, rate limited, a selector that moved, a transient network error.
   * Unlike closeUnconfirmedReply/markOpportunity*, this makes no claim the
   * reply is unrecoverable: the record is left exactly as it was (still
   * QUEUE, still offered on the next poll) and — deliberately, see
   * _notifyRepliesFailed's comment on closeUnconfirmedReply — no
   * notification-centre event fires, because the failure it would announce
   * has not actually happened yet.
   *
   * Purely a telemetry sink: before this, every failure that was not
   * target-gone/replies-disabled was invisible to the backend. Each attempt
   * now lands in the same Errors table the core publish pipeline already
   * writes to, so failure-rate stats (by platform/org) work for engage the
   * same way they already do for everything else.
   */
  async reportReplyFailed(
    org: Organization,
    sentReplyId: string,
    platform?: string,
    reason?: string
  ) {
    const ctx = await this._engageRepository.getSentReplyContext(
      org.id,
      sentReplyId
    );
    if (!ctx) throw new NotFoundException('Sent reply not found');

    const message = reason || 'reply failed';

    // Two writes, two audiences, and neither replaces the other.
    //
    // The Errors row is the OPERATOR's: it accumulates, so a platform breaking
    // for everyone at once shows up as a pattern rather than as one user's bad
    // afternoon. It also survives the next attempt overwriting the row's own
    // `error`.
    await this._postsService.logRetryableFailure(
      ctx.postId,
      platform || ctx.platform || undefined,
      message
    );

    // The row's own `error` is the USER's: it is what the Sent list and the
    // status poll can show, so someone who closed the page mid-send comes back
    // to "not sent — not signed in to Reddit" instead of a draft that looks
    // like they never pressed send. Deliberately does NOT touch `state` — a
    // transient failure leaves the reply sendable, and closing a QUEUE row here
    // would remove it from claimDueEngageReplies for good. See
    // recordReplyAttemptFailure.
    await this._engageRepository.recordReplyAttemptFailure(
      org.id,
      sentReplyId,
      message
    );

    return { ok: true };
  }

  /**
   * The extension reporting a send that fired but was never confirmed, so the
   * record is closed rather than re-offered. See closeUnconfirmedReply for why
   * closing beats leaving it queued.
   */
  async closeUnconfirmedReply(
    org: Organization,
    sentReplyId: string,
    reason: string
  ) {
    const result = await this._engageRepository.closeUnconfirmedReply(
      org.id,
      sentReplyId,
      reason
    );

    // Only when a row actually moved to ERROR. `closed: false` means the reply
    // had already reached PUBLISHED, so telling the user it failed would
    // contradict a confirmed send.
    if (result.closed) {
      await this._notifyRepliesFailed(org, [sentReplyId]);
    }

    return result;
  }

  async toggleBookmark(
    org: Organization,
    id: string,
    projectId?: string | null
  ) {
    return this._engageRepository.toggleBookmark(org.id, id, projectId);
  }

  async getScoreStats(org: Organization, dto: ScoreStatsDto) {
    return this._engageRepository.getScoreStats(
      org.id,
      dto.date,
      dto.platform,
      dto.projectId
    );
  }

  async getOpportunityCountsSummary(
    org: Organization,
    dto: OpportunityCountsSummaryDto
  ) {
    return this._engageRepository.getOpportunityCountsSummary(org.id, dto);
  }

  async countOpportunities(org: Organization, dto: ListOpportunitiesDto) {
    return this._engageRepository.countOpportunities(org.id, dto);
  }

  async getOpportunityById(
    org: Organization,
    id: string,
    projectId?: string | null,
    userId?: string
  ) {
    // Preserve the flat card fields while supplying the saved editor content.
    const [card, detail] = await Promise.all([
      this._engageRepository.getOpportunityById(org.id, id, projectId),
      this._engageRepository.getOpportunityDetail(org.id, id, projectId),
    ]);
    const [sentReply] = await this.attachSentReplySending(org, userId, detail.sentReply ? [detail.sentReply] : []);
    return { ...card, sentReply: sentReply ?? null };
  }

  async getOpportunityDetail(
    org: Organization,
    id: string,
    projectId?: string | null
  ) {
    return this._engageRepository.getOpportunityDetail(org.id, id, projectId);
  }

  async getOpportunityForReply(
    org: Organization,
    id: string,
    projectId?: string | null
  ) {
    return this._engageRepository.getOpportunityForReply(org.id, id, projectId);
  }

  // Persist an unpublished working draft (AI-generated, edited, or hand-typed) for
  // an opportunity — one DRAFT per opportunity, upserted. Decoupled from generation
  // so a manually-typed reply is saved too. Unlike send/schedule/manual it does NOT
  // claim the opportunity (it stays actionable in the feed), charge credits, or sync
  // metrics; it just stores the content as a Post(state=DRAFT)+EngageSentReply so it
  // surfaces in GET /sent?status=awaiting.
  async saveDraft(org: Organization, opportunityId: string, dto: SaveDraftDto) {
    // Gate on actionable status (same as draft generation): no drafts for an
    // expired/replied/scheduled/dismissed opportunity. Throws Forbidden otherwise.
    const opportunity = await this._engageRepository.getOpportunityForReply(
      org.id,
      opportunityId,
      dto.projectId
    );
    const resolvedOpportunityId = opportunity.id;
    const resolvedProjectId = opportunity.projectId ?? dto.projectId;
    const saved = await this._engageRepository.upsertDraft(
      org.id,
      resolvedOpportunityId,
      {
      platform: opportunity.platform,
      content: dto.draftContent,
      inputData: {
        strategy: dto.strategy,
        brandStrength: dto.brandStrength,
        mentions: dto.mentions,
      },
      // Always DRAFT, and deliberately not a parameter of `SaveDraftDto`: this
      // is a public endpoint, and a client able to ask for QUEUE could put text
      // in front of a real audience with no human step. Queueing is the
      // unattended driver's to do — see `queueAutoReply`.
      state: 'DRAFT',
      },
      resolvedProjectId
    );

    // Also record this save as a 'manual' version in generationHistory so the
    // version history is complete (AI + hand-typed/edited), each tagged by source.
    // Deduped against the latest entry (saving an unchanged AI draft won't dup it).
    // Best-effort: a history hiccup must not fail the save itself.
    await this._engageRepository
      .recordManualGeneration(
        org.id,
        resolvedOpportunityId,
        {
        source: 'manual',
        content: dto.draftContent,
        strategy: dto.strategy,
        brandStrength: dto.brandStrength,
        ...(dto.mentions?.length ? { mentions: dto.mentions } : {}),
        createdAt: new Date().toISOString(),
        },
        resolvedProjectId
      )
      .catch(() => undefined);

    return saved;
  }

  /**
   * Persist an unattended reply straight into the send QUEUE.
   *
   * The driver's counterpart to `saveDraft`, and a separate method rather than a
   * flag on it because the difference is not a detail of one operation — it is
   * who the reply belongs to. A DRAFT waits for a person; a QUEUE reply is
   * already approved by the project's own automation switch and is waiting only
   * for a browser to send it, the same way a scheduled post waits for its slot.
   *
   * Keeping it off the public DTO is the point: `saveDraft` is reachable by any
   * client, and a `state` it could set would let it put text in front of a real
   * audience with no human step anywhere.
   *
   * No generationHistory entry — that records what a PERSON wrote or picked, and
   * the driver already appends its own AI entry at generation time.
   */
  async queueAutoReply(
    org: Organization,
    opportunityId: string,
    data: {
      platform: string;
      content: string;
      inputData: object;
      projectId?: string | null;
      coordinated?: boolean;
    }
  ) {
    if (data.coordinated) await this._automaticSends!.owner(org.id, data.projectId!, 'REPLY');
    const saved = await this._engageRepository.upsertDraft(
      org.id,
      opportunityId,
      {
        platform: data.platform,
        content: data.content,
        inputData: data.inputData,
        state: data.coordinated ? 'DRAFT' : 'QUEUE',
        ...(data.coordinated ? { coordinatedAutomatic: true } : {}),
      },
      data.projectId
    );
    if (data.coordinated) await this._automaticSends!.enqueue(org.id, data.projectId!, saved.post.id, 'REPLY');
    return saved;
  }

  // Append one AI-generation entry to the opportunity's per-org version history
  // (every successful generation is kept so the user can review past versions).
  // Best-effort at the call site — losing an audit entry must not fail a draft
  // that was already produced and charged.
  async recordGeneration(
    org: Organization,
    opportunityId: string,
    entry: GenerationHistoryEntry,
    projectId?: string
  ): Promise<void> {
    await this._engageRepository.appendGenerationHistory(
      org.id,
      opportunityId,
      entry,
      projectId
    );
  }

  // ─── Reply-draft billing (the only credit-charging action in engage) ───────

  /**
   * Reserve a reply generation before any model call: monthly cap + credit
   * balance, writing the cap-ledger row up front. Throws ForbiddenException
   * (typed code) when blocked. Returns the length-based cost AND the reservation
   * taskId — the caller MUST later settle (success) or release (failure/abort).
   */
  async reserveReplyGeneration(
    org: Organization,
    length: ReplyLength,
    opportunityId: string
  ) {
    return this._entitlementService.reserveReplyGeneration(
      org.id,
      length,
      opportunityId
    );
  }

  /** Settle a reserved reply after a successful generation (charges credits). */
  async settleReplyGeneration(
    org: Organization,
    taskId: string,
    length: ReplyLength,
    cost: number,
    /** The generation's LLM usage, recorded on the charge — see generateDraft. */
    usages: AiUsageInfo[] = []
  ): Promise<void> {
    await this._entitlementService.settleReplyGeneration(
      org.id,
      taskId,
      length,
      cost,
      usages
    );
  }

  /** Release a reservation when generation failed/aborted (uncounts it). */
  async releaseReplyGeneration(
    taskId: string,
    /** What the failed generation burned before it stopped — still real spend. */
    usages: AiUsageInfo[] = []
  ): Promise<void> {
    await this._entitlementService.releaseReplyGeneration(taskId, usages);
  }

  // ─── Reference-Post Generation (docs/engage/reference-post-generation.md) ─
  // Generates AND saves an ORIGINAL post inspired by an opportunity — not a
  // reply. Deliberately separate from the reply-draft machinery above: no
  // EngageEntitlementService reservation (that model is reply-credit
  // specific), no opportunity claim, and the opportunity is resolved via
  // getOpportunityById (no reply-eligibility status gate — §5 of the doc).
  //
  // One call, not a generate-then-save pair: it always persists as an
  // account-less DRAFT (source='calendar', providerIdentifier= the TARGET
  // platform — `dto.targetPlatform` when the caller names one, otherwise the
  // opportunity's own — with no bound integration, the same shape as an
  // operation-plan post for a platform the org hasn't connected). Everything
  // after that — editing content, picking which of the org's accounts to
  // publish through, scheduling, publishing — is the EXISTING generic
  // POST /api/posts/ edit flow (re-post with the same group), same as any
  // other draft already sitting in the calendar. A dedicated
  // save-generated-post endpoint isn't needed for that: this feature's job
  // ends at "produce a correctly-attributed draft," not at "manage its
  // lifecycle," which the rest of the app already does for every draft.

  /**
   * Generate an AI original post seeded by `opportunityId` and persist it as
   * a DRAFT `Post`. Bills AI_COPYWRITING/POST_GEN_REFERENCE for every model
   * call the generation made (including the similarity corrective retry, if
   * any) as ONE BillingRecord — see §7.1. Billing is best-effort: a billing
   * failure must not withhold a draft that was already generated (the spend
   * already happened regardless of whether the deduction succeeds).
   */
  async generateReferencePost(
    org: Organization,
    userId: string,
    opportunityId: string,
    dto: GenerateReferencePostDto,
    signal?: AbortSignal
  ): Promise<ReferencePostResult> {
    const opportunity = await this._engageRepository.getOpportunityById(
      org.id,
      opportunityId,
      dto.projectId
    );

    if (!this._referencePostService) {
      throw new InternalServerErrorException(
        'Reference-post generation is not configured'
      );
    }

    // Through the SHARED resolver, not a local `?? DEFAULT`: generation and
    // the billing record below must attribute the spend to the same mode, and
    // an internal caller (which bypasses the DTO's @IsIn) can send anything.
    const sourceAdaptation = resolveSourceAdaptation(dto.sourceAdaptation);

    // WHICH PLATFORM THIS POST IS FOR. `opportunity.platform` keeps its
    // original meaning — where the REFERENCE came from — and everything about
    // the post being written (length budget, style, the draft's provider, its
    // settings, thread capability) keys off `targetPlatform` instead. Omitted
    // by the caller, they are the same value and the whole method behaves
    // exactly as it did before this became an a→any generator.
    //
    // Normalized once, here, rather than at each use: the DTO's @IsIn accepts
    // the scannable vocabulary, but an internal caller bypasses it and legacy
    // rows still say `twitter`.
    const targetPlatform = normalizeEngagePlatform(
      dto.targetPlatform ?? opportunity.platform
    );
    if (targetPlatform === 'youtube' || targetPlatform === 'tiktok' || targetPlatform === 'douyin' || targetPlatform === 'xiaohongshu') {
      const label = { xiaohongshu: 'Xiaohongshu', douyin: 'Douyin', youtube: 'YouTube', tiktok: 'TikTok' }[targetPlatform];
      throw new BadRequestException({
        code: 'reference_post_target_required',
        message: `Choose a text-post platform for this ${label} reference.`,
      });
    }

    // A thread is only ever produced on a platform that can actually chain
    // one — and it is the TARGET that has to chain it, not the platform the
    // reference happened to come from. An unsupported target degrades to a
    // single post and SAYS SO in the result, rather than 400-ing (the client
    // may well not have chosen the platform in the first place: an omitted
    // targetPlatform inherits the opportunity's). Capability comes from the
    // one shared rule (integrations/thread-capability.ts), which covers both
    // the API and the extension publish paths.
    const threadCapable = isThreadCapablePlatform(targetPlatform);
    const wantsThread = !!dto.thread;
    const threadRequested = wantsThread && threadCapable;
    // How many posts the caller actually asked for. Needed HERE — not just
    // inside the generator — because `threadSkippedReason` is only honest
    // when a thread was possible in the first place: `maxThreadParts: 1` is
    // an explicitly valid request (@Min(1)) for a single post, and under the
    // exact-count semantics the generator is then TOLD to write one post and
    // emits no thread instructions at all. Reporting that as a skipped thread
    // would tell the client the model declined to thread when nobody ever
    // asked it to.
    // Keyed off `wantsThread`, NOT `threadRequested`: how many posts the
    // caller asked for is independent of whether the platform can chain them.
    // Using the capability-gated flag here would resolve every unsupported
    // platform to 1 and silently retire `platform_unsupported`.
    const requestedPosts = wantsThread ? resolveThreadPostCount(dto) : 1;
    if (wantsThread && !threadCapable) {
      this.logger.warn(
        `Thread requested for opportunity ${opportunityId} targeting ${targetPlatform}, which cannot publish a native thread; generating a single post instead.`
      );
    }

    // Pre-flight balance gate, mirroring reserveReplyGeneration's first step.
    //
    // This generation IS billed, but only afterwards and on ACTUAL token usage
    // (_billReferencePostUsages → billCollectedUsages, which by contract does no
    // balance check because the work is already done). Without a check up front,
    // an org at zero could generate indefinitely: every call would run the model,
    // persist a draft, then fail its charge into a caught-and-logged branch.
    //
    // Unlike a reply, the cost is not knowable before the model runs — it is
    // per-token, and a similarity retry can multiply it — so this asserts only
    // that the balance is positive rather than that it covers the bill. That
    // closes "free forever at zero" without pretending to price the call.
    // hasCredits() returns true when billing is disabled (self-hosted).
    if (this._aiseeCredit && !(await this._aiseeCredit.hasCredits(org.id))) {
      throw new ForbiddenException({
        code: 'engage_insufficient_credits',
        message:
          'Not enough credits to generate a post. Top up to continue.',
      });
    }

    // Where a reddit-targeted post gets submitted, most specific source first:
    //
    //  1. `dto.targetChannel` — the caller said so. The ONLY source a
    //     cross-platform reddit post has: an X or LinkedIn opportunity carries
    //     no subreddit anywhere, and guessing one would publish into a
    //     community the post does not belong to.
    //  2. `opportunity.channelId` — what the scanner recorded for a reddit
    //     opportunity (both the server adapter and the extension store the
    //     bare name), so a reddit→reddit generation needs no caller input.
    //  3. the opportunity URL, re-parsed inside RedditProvider — the last
    //     resort for rows stored before that column was populated.
    //
    // Ignored by every non-reddit target: no other platform's settings need a
    // destination the post does not already carry.
    const targetChannel = dto.targetChannel ?? opportunity.channelId;

    // Pre-flight the TARGET's Post.settings before spending a model call on a
    // draft that cannot be persisted. Reddit is the case that makes this
    // necessary: with none of the three sources above yielding a subreddit —
    // `targetPlatform: 'reddit'` on an X opportunity and no `targetChannel`
    // — the draft is unsavable, which used to surface as a 400 raised at the
    // persistence step BELOW, after the generation had already run and cost
    // real tokens. Same exception, same message, just raised before the spend
    // instead of after it. The title is a throwaway here (referencePostTitle
    // floors to "Generated post"); the real settings are still built from the
    // real text at persistence time.
    this._buildReferencePostSettings(
      targetPlatform,
      opportunity.externalPostUrl,
      '',
      undefined,
      targetChannel
    );

    let text: string;
    let parts: string[];
    // The model's own title, on a target that submits one separately. Left
    // undefined everywhere else — `_buildReferencePostSettings` then derives
    // one from the body, which is what every platform used to get.
    let generatedTitle: string | undefined;
    // Held, NOT billed here. A generation that succeeds and then fails to
    // persist leaves the caller with nothing, so the charge waits until the
    // post is on disk — see the billing call at the end of this method.
    let usages: ReferencePostUsage[];
    // Trailing parts the generator had to discard for length — reported back
    // so the caller can surface it rather than silently returning a shorter
    // thread than was asked for.
    let droppedParts = 0;
    // The count asked for, echoed back only when the chain came up short of
    // it — see ReferencePostResult.requestedParts.
    let requestedParts = 0;
    try {
      const result = await this._referencePostService.generate(opportunity, {
        strategy: dto.strategy,
        targetPlatform,
        // The request selects the X generation ladder. The value is bounded
        // here and does not authorize publication for any account.
        ...(targetPlatform === 'x'
          ? { maxWeighted: resolveRequestedXCeiling(dto.maxWeighted) }
          : {}),
        sourceAdaptation,
        brandStrength: dto.brandStrength,
        mentions: dto.mentions,
        outputLength: dto.outputLength,
        thread: threadRequested,
        maxThreadParts: dto.maxThreadParts,
        signal,
      });
      usages = result.usages;
      droppedParts = result.droppedParts ?? 0;
      requestedParts = result.requestedParts ?? 0;
      text = result.text;
      generatedTitle = result.title;
      // An aborted generation comes back with no parts at all; keep the
      // single-(empty)-post shape the persistence below has always been
      // handed rather than building a post with zero content entries, which
      // createOrUpdatePost would turn into zero rows.
      parts = result.parts?.length ? result.parts : [result.text];
    } catch (err) {
      // Even a FAILED generation (similarity gate exhausted, a later attempt
      // erroring after an earlier one already succeeded) can carry real,
      // billable usage from the attempts that did complete — see
      // ReferencePostGenerationError. Bill it, then let the original error
      // (TooSimilarToReferenceError etc.) propagate unchanged so the
      // controller's error-frame mapping still sees the right type.
      if (err instanceof ReferencePostGenerationError && err.usages.length) {
        await this._billReferencePostUsages(
          org,
          opportunityId,
          targetPlatform,
          opportunity.platform,
          dto.strategy,
          sourceAdaptation,
          err.usages
        );
      }
      throw err;
    }

    // Opt-in only (§6.1) — best-effort: a media failure must not sink an
    // already-generated, already-billed draft. Runs after generation
    // succeeds, not in parallel with it, so a failed/too-similar generation
    // never pays for media downloads that would just be thrown away.
    const media = dto.includeReferenceMedia
      ? await this._fetchReferenceMedia(org.id, opportunityId)
      : [];

    // Built ONCE and held, rather than inlined into the post below, because
    // the persisted title is read back out of it for the response (see the
    // `title` field on ReferencePostResult). Re-deriving that title in the
    // return statement would be a second copy of "the model's title, else the
    // body-derived fallback" — and where a platform KEEPS its title differs
    // per platform anyway, which is knowledge only titleFromSettings has.
    const settings = this._buildReferencePostSettings(
      targetPlatform,
      opportunity.externalPostUrl,
      text,
      generatedTitle,
      targetChannel
    );

    // Persist as an account-less draft. CreatePostDto.date is unconditionally
    // required even for a draft with nothing scheduled yet, so this value is a
    // placeholder — nothing ever publishes off it.
    const date = await this._resolveDraftPlaceholderDate(org.id, dto.projectId);
    const mapped = await this._postsService.mapTypeToPost(
      {
        type: 'draft',
        projectId: dto.projectId,
        // Always 'calendar' — never taken from the request body. See §4.1:
        // a reference-inspired post behaves like a normal calendar post
        // everywhere (publish-due, dashboard, billing channel), and only the
        // referenceOpportunityId column (attached below) carries provenance.
        source: 'calendar',
        shortLink: false,
        tags: [],
        date,
        posts: [
          {
            // The stored platform and settings discriminator must agree, and
            // both describe the platform this draft PUBLISHES to — the
            // target, which is the opportunity's own only when the caller
            // did not ask for another. (`twitter` opportunities publish
            // through the `x` provider; targetPlatform is already normalized
            // for that.)
            providerIdentifier: targetPlatform,
            // An account-less DRAFT is later re-submitted through POST /posts
            // after the user picks an account. Give it the platform-specific
            // defaults now, rather than only a discriminator which can fail
            // the regular CreatePostDto validation on that later save.
            settings,
            // One value entry per post in the chain — createOrUpdatePost
            // turns entries 2..N into parentPostId-chained rows, which IS
            // how every thread in this app is stored. Media rides on the
            // ANCHOR only: thread continuations are text-only on the
            // extension publish path (getDuePublishPosts drops images on
            // segments), so attaching it further down would silently lose it.
            value: parts.map((content, index) => ({
              content,
              image: index === 0 ? media : [],
            })),
          },
        ],
      } as never,
      org.id
    );
    const created = await this._postsService.createPost(org.id, mapped, userId);
    const postId = created?.[0]?.postId;
    if (!postId) {
      throw new InternalServerErrorException('Post creation failed');
    }

    await this._engageRepository.attachReferenceOpportunity(postId, {
      opportunityId,
      platform: opportunity.platform,
      externalPostUrl: opportunity.externalPostUrl,
      authorUsername: opportunity.authorUsername,
      snapshotTitle: opportunity.title ?? null,
      snapshotContent: opportunity.postContent,
    });

    // Charged LAST, once the post this spend produced is safely persisted.
    //
    // The model call has really happened by the time we reach the generation
    // block above, so billing it the moment it returned looked right — but
    // everything between there and here (media re-hosting, the placeholder
    // date, mapTypeToPost's validation, createPost, the attach above) can
    // still fail, and every one of those failures is OUR bug or OUR
    // misconfiguration, not something the user asked for. Charging for them
    // billed the user for a post they never received. Deferring the charge
    // makes us, not them, absorb the cost of our own defects.
    //
    // Deliberately NOT extended to the generation-failure path (the catch
    // above): a similarity-gate rejection or a mid-flight model error is the
    // generation itself not working out, which §7.1 charges for, and no post
    // was ever owed there.
    await this._billReferencePostUsages(
      org,
      opportunityId,
      targetPlatform,
      opportunity.platform,
      dto.strategy,
      sourceAdaptation,
      usages
    );

    // Read back from the settings that were just saved, so the response and
    // the stored post can never disagree — and so the four title-separated
    // platforms are covered without a per-platform branch here: Reddit keeps
    // its title nested under `subreddit[0].value`, the other three at the top
    // level, and titleFromSettings is the one place that knows which. Undefined
    // on x/linkedin/quora, whose settings carry no title at all, which keeps
    // the frame shape unchanged for them.
    const title = titleFromSettings(targetPlatform, settings);

    return {
      text,
      postId,
      parts,
      thread: parts.length > 1,
      ...(title ? { title } : {}),
      ...(droppedParts ? { droppedParts } : {}),
      ...(requestedParts ? { requestedParts } : {}),
      // A skip reason answers "you asked for a thread and did not get one".
      // Neither half of that is true when the request itself resolved to a
      // single post, so a 1-post request reports no reason at all.
      ...(wantsThread && parts.length <= 1 && requestedPosts > 1
        ? {
            threadSkippedReason: threadCapable
              ? ('single_post_generated' as const)
              : ('platform_unsupported' as const),
          }
        : {}),
    };
  }

  /**
   * The placeholder `date` for the account-less DRAFT this endpoint persists.
   *
   * Best-effort by design. findFreeDateTime resolves a slot from the posting
   * times of the org's channels — or, when a projectId scopes the call, ONLY
   * from that project's IntegrationProject bindings, which deliberately do not
   * fall back to Integration.postingTimes. A project whose bindings carry no
   * postingTimes therefore yields an empty schedule set, and findFreeDateTime
   * walks 365 days finding nothing and throws.
   *
   * That must not sink the generation: the post has already been produced and
   * already BILLED by the time we get here, and this draft has no account and
   * no schedule, so the date it is stamped with is never read by anything. It
   * exists solely to satisfy a required DTO field. Losing a paid-for post to a
   * calendar setting it does not use is the wrong trade — fall back to now and
   * let the user pick a real time when they schedule it.
   */
  private async _resolveDraftPlaceholderDate(
    orgId: string,
    projectId?: string
  ): Promise<string> {
    try {
      return await this._postsService.findFreeDateTime(
        orgId,
        undefined,
        projectId
      );
    } catch (err) {
      this.logger.warn(
        `No posting-time slot resolvable for org ${orgId}${
          projectId ? ` / project ${projectId}` : ''
        }; stamping the reference-post draft with the current time instead: ${
          err instanceof Error ? err.message : err
        }`
      );
      return dayjs.utc().format('YYYY-MM-DDTHH:mm:00');
    }
  }

  /**
   * Opt-in (§6.1): download the reference opportunity's own media (external
   * CDN URLs — X/Reddit/etc, never yet hosted by this app) and re-host each
   * into this org's media library, for direct attachment to the generated
   * post. Best-effort per item — a broken/slow/oversized URL is skipped
   * (logged), never fatal to the whole generation: unlike text, there is no
   * fallback rewrite for media, so silently degrading to "post without that
   * one image" is the only sane failure mode. Capped at
   * `_maxReferenceMediaItems`.
   */
  private async _fetchReferenceMedia(
    orgId: string,
    opportunityId: string
  ): Promise<Array<{ id: string; path: string }>> {
    if (!this._mediaService) return [];

    let urls: string[];
    try {
      urls = await this._engageRepository.getOpportunityMediaUrls(
        opportunityId
      );
    } catch (err) {
      this.logger.warn(
        `Failed to look up reference media for opportunity ${opportunityId}: ${
          err instanceof Error ? err.message : err
        }`
      );
      return [];
    }

    const results: Array<{ id: string; path: string }> = [];
    for (const url of urls.slice(0, this._maxReferenceMediaItems)) {
      try {
        // NOT storage.uploadSimple(url) directly: these URLs are scraped
        // third-party page content (see safe-media-fetch.ts's header), and
        // uploadSimple's bare axios.get would make a hostile post author an
        // SSRF vector. Download under guards first, hand storage an inert
        // data: URI — a shape it already ingests (the DALL-E path).
        const dataUri = await this._referenceMediaDataUri(url, opportunityId);
        const uploaded = await this._storage.uploadSimple(dataUri);
        // uploadSimple names the file from the content type
        // (`mime.getExtension(...) || 'png'`), and third-party CDNs serve
        // plenty that MediaDto rejects — X hands out image/avif, Reddit
        // video/webm. Such a path would sail through here and then blow up
        // in mapTypeToPost's ValidationPipe, taking the whole (already
        // generated, already billed) post down with it. Drop it here
        // instead, so an unusable file costs at most that one attachment.
        if (!hasValidMediaExtension(uploaded)) {
          this.logger.warn(
            `Skipping reference media ${url} for opportunity ${opportunityId}: re-hosted as ${uploaded
              .split('/')
              .pop()}, an extension MediaDto does not accept`
          );
          continue;
        }
        const name = uploaded.split('/').pop()!;
        const saved = await this._mediaService.saveFile(orgId, name, uploaded);
        results.push({ id: saved.id, path: saved.path });
      } catch (err) {
        this.logger.warn(
          `Skipping reference media ${url} for opportunity ${opportunityId}: ${
            err instanceof Error ? err.message : err
          }`
        );
      }
    }
    return limitToOnePostableVideo(results, (dropped) =>
      this.logger.warn(
        `Dropping reference media ${dropped} for opportunity ${opportunityId}: ` +
          'a post carries one video or several images, never a mix'
      )
    );
  }

  /**
   * The inert data: URI to hand storage for one reference-media URL.
   *
   * Ordinary media is just downloaded under the SSRF guard. An X ANIMATED GIF
   * is not ordinary: X stores it as an mp4, so re-hosting it verbatim makes a
   * GIF into a "video", and a post carries one video or several images — a
   * source with two GIFs then seeds a draft that cannot be published at all.
   *
   * Three steps, each a strict improvement on the next:
   *
   *   1. transcode the mp4 back to a real .gif — an IMAGE, so several
   *      compose, and the X provider uploads it as `tweet_gif` with the
   *      animation intact;
   *   2. failing that (no ffmpeg on this host, clip too large, output over
   *      budget), fetch X's own poster frame — a still, but still an image,
   *      so nothing is dropped from a multi-GIF post;
   *   3. failing that too, the mp4 as before, which limitToOnePostableVideo
   *      will cap to one.
   */
  private async _referenceMediaDataUri(
    url: string,
    opportunityId: string
  ): Promise<string> {
    const fetchOpts = {
      maxBytes: this._maxReferenceMediaBytes,
      timeoutMs: this._referenceMediaTimeoutMs,
    };
    if (!isXAnimatedGifMp4(url)) {
      return fetchMediaAsDataUri(url, fetchOpts);
    }

    const mp4 = await fetchMediaAsDataUri(url, fetchOpts);
    const gif = await transcodeMp4ToAnimatedGif(dataUriToBuffer(mp4));
    if (gif) {
      return `data:image/gif;base64,${gif.toString('base64')}`;
    }

    const poster = xAnimatedGifPosterUrl(url);
    if (poster) {
      try {
        const still = await fetchMediaAsDataUri(poster, fetchOpts);
        this.logger.warn(
          `Reference media ${url} for opportunity ${opportunityId}: could not ` +
            'transcode the GIF, attaching X\'s poster frame instead'
        );
        return still;
      } catch {
        // Poster unavailable — fall through to the mp4 below.
      }
    }
    this.logger.warn(
      `Reference media ${url} for opportunity ${opportunityId}: neither a GIF ` +
        'transcode nor a poster frame was available, keeping the mp4'
    );
    return mp4;
  }

  /** Best-effort: a billing failure must not withhold a draft that was
   *  already generated — the spend already happened regardless of whether
   *  the deduction succeeds. See §7.1. */
  private async _billReferencePostUsages(
    org: Organization,
    opportunityId: string,
    // The platform the post was WRITTEN FOR. `platform` on the billing record
    // has always meant "what did this generation produce", which is the
    // target — a cross-platform generation that cost X tokens to write a
    // LinkedIn post is a LinkedIn generation, not an X one.
    platform: string,
    // Where the reference came from, recorded alongside it so a cross-platform
    // generation is still identifiable in the ledger. Audit-only.
    sourcePlatform: string,
    strategy: string,
    // Audit-only, like `strategy`: it does not change what is charged, but it
    // is the axis that most affects how close the output sits to the source,
    // so a billed generation should record which mode produced it.
    sourceAdaptation: string,
    usages: ReferencePostUsage[]
  ): Promise<void> {
    if (!this._aiseeCredit || !usages.length) return;
    try {
      await this._aiseeCredit.billCollectedUsages(
        {
          userId: org.id,
          taskId: AiseeClient.buildTaskId(`engage_ref_post_${org.id}`),
          businessType: AiseeBusinessType.AI_COPYWRITING,
          subType: AiseeBusinessSubType.POST_GEN_REFERENCE,
          // The opportunity, not the Post — no Post exists yet at
          // generation time (§7 of the design doc).
          relatedId: opportunityId,
          description: 'Reference-post generation (Engage)',
          data: { platform, sourcePlatform, strategy, sourceAdaptation },
        },
        usages.map((usage) => ({
          servicer: usage.provider,
          provider: usage.provider,
          model: usage.model,
          type: 'text' as const,
          billing_mode: 'per_token' as const,
          method: 'messages.create',
          usage: {
            prompt_tokens: usage.promptTokens,
            completion_tokens: usage.completionTokens,
            total_tokens: usage.totalTokens,
          },
        }))
      );
    } catch (billErr) {
      this.logger.error(
        `Reference-post generation billing failed for opportunity ${opportunityId} (org ${org.id})`,
        billErr instanceof Error ? billErr.stack : billErr
      );
    }
  }

  // ─── Sent Replies ─────────────────────────────────────────────────────────

  private async attachSentReplySending<T extends { postId: string; post?: { id: string; executionProtocol?: string | null; sendIntentId?: string | null } | null }>(
    org: Organization, userId: string | undefined, items: T[]
  ): Promise<Array<T & { sending?: Awaited<ReturnType<PostsService['getSendingSummary']>> }>> {
    if (!userId || !items.length) return items;
    const controlled = await this.isControlled(org.id);
    const summaries = new Map<string, ReturnType<PostsService['getSendingSummary']>>();
    return Promise.all(items.map(async item => {
      const post = item.post;
      if (!post || !needsSendSummary(post, controlled)) return item;
      let summary = summaries.get(post.id);
      if (!summary) {
        summary = this._postsService.getSendingSummary(org.id, userId, post.id);
        summaries.set(post.id, summary);
      }
      const sending = await summary;
      return { ...item, sending, post: { ...post, sending } };
    }));
  }

  async listSentReplies(org: Organization, dto: ListSentDto, userId?: string) {
    const result = await this._engageRepository.listSentReplies(org.id, dto);
    return { ...result, items: await this.attachSentReplySending(org, userId, result.items) };
  }

  listXhsNotes(organizationId: string, query: XhsTargetQueryDto) {
    return this._engageRepository.listXhsNotes(organizationId, query);
  }

  repairXhsNotes(organizationId: string, items: XhsTargetRepairDto['items']) {
    return this._engageRepository.repairXhsNotes(organizationId, items);
  }

  // Cross-organization triage is restricted to the SuperAdmin controller.
  listOpportunitiesForAdmin(query: {
    platform?: string;
    page?: number;
    pageSize?: number;
    onlyBrokenUrls?: boolean;
  }) {
    return this._engageRepository.listOpportunitiesForAdmin(query);
  }

  repairOpportunityUrlsForAdmin(items: { id: string; externalPostUrl: string }[]) {
    return this._engageRepository.repairOpportunityUrlsForAdmin(items);
  }

  deleteOpportunitiesForAdmin(ids: string[]) {
    return this._engageRepository.deleteOpportunitiesForAdmin(ids);
  }

  // The undo of markOpportunityRepliesDisabled: clears the shared stamp and
  // reopens the replies that same verdict closed. Admin-only by design — the
  // stamp is written on an extension detector's word, so the correction has to
  // come from somewhere the detector cannot reach.
  restoreOpportunityRepliesForAdmin(ids: string[]) {
    return this._engageRepository.restoreOpportunityRepliesForAdmin(ids);
  }

  listSentRepliesForAdmin(query: {
    page?: number;
    pageSize?: number;
    organizationId?: string | string[];
    platform?: string;
    externalPostUrl?: string;
    state?: State;
    // Tri-state — see the repository for why `false` is not the same as absent.
    repliesDisabled?: boolean;
    sortOrder?: 'asc' | 'desc';
  }) {
    return this._engageRepository.listSentRepliesForAdmin(query);
  }

  async locateOpportunity(org: Organization, dto: LocateOpportunityDto) {
    return this._engageRepository.locateOpportunity(org.id, dto);
  }

  async locateSentReply(org: Organization, dto: LocateSentReplyDto) {
    return this._engageRepository.locateSentReply(org.id, dto);
  }

  // Poll target for the in-browser extension reply loop: returns once the
  // extension has backfilled the permalink (replyUrl non-null).
  async getSentReplyStatus(org: Organization, sentReplyId: string, userId?: string) {
    const result = await this._engageRepository.getSentReplyStatus(org.id, sentReplyId);
    return userId && result.postId && needsSendSummary(result, await this.isControlled(org.id)) ? { ...result, sending: await this._postsService.getSendingSummary(org.id, userId, result.postId) } : result;
  }

  async getSentReplyItemById(org: Organization, sentReplyId: string, userId?: string) {
    const result = await this._engageRepository.getSentReplyItemById(org.id, sentReplyId);
    const [item] = await this.attachSentReplySending(org, userId, [result]);
    return item;
  }

  async updateScheduledReply(
    org: Organization,
    id: string,
    dto: UpdateScheduledReplyDto,
    userId?: string
  ) {
    const original = await this._engageRepository.getSentReplyById(org.id, id);
    if (original.post.sendIntentId)
      return this._postsService.editUnsentReply(org.id, userId ?? '', id, dto);
    if (dto.scheduledAt !== undefined) {
      if ((dto.scheduledAt === null || new Date(dto.scheduledAt) <= new Date())) {
        throw new BadRequestException('scheduledAt must be a future date');
      }
    }

    const inputData =
      dto.strategy !== undefined ||
      dto.brandStrength !== undefined ||
      dto.mentions !== undefined
        ? {
            strategy: dto.strategy,
            brandStrength: dto.brandStrength,
            mentions: dto.mentions,
          }
      : undefined;

    if (dto.content !== undefined || inputData !== undefined || dto.scheduledAt !== undefined) {
      const saved = await this._engageRepository.updateScheduledReply(org.id, id, {
        content: dto.content, inputData,
        ...(dto.scheduledAt ? { publishDate: new Date(dto.scheduledAt), rescheduleLockoutMs: RESCHEDULE_LOCKOUT_MS } : {}),
      });
      if (dto.scheduledAt && saved && (saved.post.publishMethod === 'API' ||
          saved.post.publishMethod == null && saved.post.integrationId)) {
        const platform = saved.post.providerIdentifier || saved.post.integration?.providerIdentifier || original.post.providerIdentifier;
        try { await this._postsService.startWorkflow(getSocialTaskQueue(platform!), saved.postId, org.id); }
        catch { throw new BadRequestException('Reschedule failed, please try again'); }
      }
      return saved;
    }

    return this._engageRepository.getSentReplyById(org.id, id);
  }

  async getSentStats(
    org: Organization,
    dto: {
      date?: string;
      startDate?: string;
      endDate?: string;
      platform?: string;
      status?: string;
      projectId?: string;
    } = {}
  ) {
    return this._engageRepository.getSentStats(org.id, dto);
  }

  async getSentCountsSummary(
    org: Organization,
    dto: SentCountsSummaryDto = {}
  ) {
    return this._engageRepository.getSentCountsSummary(org.id, dto);
  }

  async countSentReplies(org: Organization, dto: ListSentDto) {
    return this._engageRepository.countSentReplies(org.id, dto);
  }

  // ─── Dashboard ────────────────────────────────────────────────────────────

  async getDashboardSummary(
    org: Organization,
    opts: { projectId?: string; platform?: string; date?: string } = {}
  ) {
    return this._engageRepository.getDashboardSummary(org.id, opts);
  }

  async getDashboardRepliesTrend(
    org: Organization,
    period?: 'daily' | 'weekly' | 'monthly',
    projectId?: string
  ) {
    return this._engageRepository.getDashboardRepliesTrend(
      org.id,
      period,
      projectId
    );
  }

  async getDashboardTraffics(
    org: Organization,
    opts: { projectId?: string; platform?: string; limit?: number }
  ) {
    return this._engageRepository.getDashboardTraffics(org.id, opts);
  }

  async getDashboardImpressions(
    org: Organization,
    period: 'daily' | 'weekly' | 'monthly' = 'daily',
    projectId?: string
  ) {
    return this._engageRepository.getDashboardImpressions(
      org.id,
      period,
      projectId
    );
  }

  async getDashboardTopSources(
    org: Organization,
    opts: { projectId?: string; platform?: string; limit?: number }
  ) {
    return this._engageRepository.getDashboardTopSources(org.id, opts);
  }

  async submitManualReplyUrl(
    org: Organization,
    sentReplyId: string,
    url: string,
    author?: EngageAuthorProfile
  ) {
    // Load state + platform in one read. The manual backfill is ONLY meaningful for
    // a reply that was already posted (PUBLISHED) but whose permalink is still
    // pending. A DRAFT working-copy was never sent; QUEUE will auto-fire later; an
    // ERROR publish failed — attaching a link to any of them would mint a record
    // that looks "live" without ever having been published (and, for X, kick off a
    // metrics sync against a tweet that doesn't exist). Guard with an explicit 400
    // so the frontend can tell the user exactly why, instead of silently corrupting
    // the row. The extension publish-on-success path intentionally backfills a DRAFT
    // and flips it PUBLISHED in one write — but it goes through publishExtensionReply
    // (updateReplyUrl with markPublished), never here, so this guard can't break it.
    const ctx = await this._engageRepository.getSentReplyContext(
      org.id,
      sentReplyId
    );
    if (!ctx) throw new NotFoundException('Sent reply not found');
    if (ctx.state !== 'PUBLISHED') {
      throw new BadRequestException(
        ctx.state === 'DRAFT'
          ? 'This reply is still a draft — send it before submitting its link.'
          : `Cannot attach a reply link to a ${String(
              ctx.state ?? 'unknown'
            ).toLowerCase()} reply — only a posted reply awaiting its link can be backfilled.`
      );
    }
    const platform = ctx.platform ?? '';
    // The backfill URL is mandatory here, so always validate format + reachability.
    await this._validateReplyUrl(platform, url, ctx.externalPostId);
    // Save the URL immediately. When the caller already supplies the real poster
    // (e.g. the browser extension captured it from X's CreateTweet response), pass
    // it straight through so it's recorded synchronously — and skip the slow
    // out-of-band lookup. Otherwise resolve the author out of band (Reddit scrape /
    // X API), which is slow + display-only and must never block saving the URL.
    const result = await this._engageRepository.updateReplyUrl(
      org.id,
      sentReplyId,
      url,
      author
    );
    if (!author) {
      this._storeReplyAuthorInBackground(org.id, sentReplyId, platform, url);
    }
    return result;
  }

  /**
   * The other half of publishExtensionReply: the extension posted successfully,
   * checked seconds later from a logged-out view, and found the platform had
   * removed it.
   *
   * A SEPARATE endpoint rather than a flag on publish-reply, because the two do
   * opposite things. publish-reply commits: DRAFT→PUBLISHED, claim the
   * opportunity, charge. This one records that there is nothing to commit —
   * which is the entire point of checking before committing rather than
   * correcting afterwards. Neither the claim nor the charge has a reverse, so
   * the only way not to bill for a reply nobody can read is never to bill for
   * it.
   *
   * The user still spends the post from their period allowance (the Post stays
   * PUBLISHED, and countPostsFromDay counts it) — it was published. They are
   * not charged overage for it.
   */
  async markExtensionReplyRemoved(
    org: Organization,
    sentReplyId: string,
    reason: string,
    url?: string | null
  ) {
    const ctx = await this._engageRepository.getSentReplyContext(
      org.id,
      sentReplyId
    );
    if (!ctx) throw new NotFoundException('Sent reply not found');
    if (ctx.sendIntentId || !isLegacyExecution(ctx.executionProtocol))
      throw new BadRequestException('ACCOUNT_BOUND_PROTOCOL_REQUIRED');

    // 'removed' (a tombstone was left) and 'gone' (not publicly visible at all)
    // are the extension's two verdicts. Anything else is stored as 'removed' —
    // the fact is what matters, and an unrecognised label must not lose it.
    const verdict = reason === 'gone' ? 'gone' : 'removed';

    this.logger.log(
      `markExtensionReplyRemoved: ${sentReplyId} (${ctx.platform}) verdict=${verdict}`
    );

    // Read before the write: markSentReplyRemoved re-stamps removedAt
    // unconditionally, so afterwards the row can no longer answer "was this
    // report new?" and a re-check reporting the same removal twice would notify
    // twice. The Aisee dedup key catches retries of one emit, not two genuine
    // emits for the same fact.
    const firstReport = !ctx.removedAt;

    const result = await this._engageRepository.markSentReplyRemoved(
      org.id,
      sentReplyId,
      verdict,
      url
    );

    // Deliberately NOT engage.reply_failed. The reply was posted and was live;
    // the platform removing it afterwards says something different to the user
    // and offering "Retry" would send them straight back into the rule that
    // just removed them. Same split as the Post side's post.removed.
    if (firstReport) {
      await this._notifyReplyRemoved(org, ctx, verdict, url);
    }

    return result;
  }

  /**
   * Tell the Aisee notification centre that the platform took a published reply
   * down.
   *
   * Separate from _notifyRepliesFailed rather than a flag on it, because the two
   * events are not variants of one outcome: that one is "it never went out, try
   * again", this one is "it went out, then was taken down". The context is
   * already loaded by the caller, so nothing is re-read here.
   */
  private async _notifyReplyRemoved(
    org: Organization,
    ctx: {
      sentReplyId: string;
      platform: string | null;
      projectId: string | null;
      releaseURL: string | null;
    },
    verdict: string,
    url?: string | null
  ) {
    if (!this._aiseeNotificationClient) return;
    await this._aiseeNotificationClient.notify({
      organizationId: org.id,
      eventKey: AiseeNotificationEvent.ENGAGE_REPLY_REMOVED,
      dedupKey: `engage.reply_removed:${ctx.sentReplyId}`,
      data: {
        platform: ctx.platform,
        sent_reply_id: ctx.sentReplyId,
        project_id: ctx.projectId || undefined,
        // 'removed' (a tombstone was left) vs 'gone' (not publicly visible at
        // all). Carried for triage only — the copy treats both the same, and
        // the name is NOT short_reason, which in the registry means a sentence
        // to append to the message.
        verdict,
        external_url: url || ctx.releaseURL || undefined,
      },
      channel: AiseeNotificationChannel.ENGAGE,
    });
  }

  /**
   * Extension publish-on-success callback. Unlike confirmManualReply (which
   * optimistically creates a PUBLISHED post + charges at confirm time), the
   * extension flow saves a DRAFT first (save-draft) and commits NOTHING until the
   * browser confirms the reply actually posted. This is that commit point:
   *   1. backfill the permalink (releaseURL/releaseId/integration/author) AND flip
   *      the post DRAFT→PUBLISHED in one write;
   *   2. claim the opportunity → REPLIED (best-effort: the reply is already live,
   *      so a non-actionable opportunity must not lose the record);
   *   3. charge here, and ONLY here, on confirmed success (idempotent by postId).
   * Idempotent: a duplicate/late callback for an already-published reply no-ops
   * (no re-charge, no re-claim) — the releaseURL is the success marker.
   */
  async publishExtensionReply(
    org: Organization,
    userId: string | undefined,
    sentReplyId: string,
    url?: string | null,
    author?: EngageAuthorProfile,
    browserWriteId?: string
  ) {
    const ctx = await this._engageRepository.getSentReplyContext(
      org.id,
      sentReplyId
    );
    if (!ctx) throw new NotFoundException('Sent reply not found');

    if (ctx.deletedAt) throw new NotFoundException('Sent reply not found');
    if (ctx.sendIntentId || !isLegacyExecution(ctx.executionProtocol))
      throw new BadRequestException('ACCOUNT_BOUND_PROTOCOL_REQUIRED');

    if (ctx.state === 'PUBLISHED' && (ctx.releaseURL || !url)) {
      return {
        id: sentReplyId,
        state: 'PUBLISHED',
        replyUrl: ctx.releaseURL,
        alreadyPublished: true,
      };
    }
    // Stale restriction from when the extension only drove X/Reddit: it now
    // posts replies for the browser reply platforms (linkedin,
    // hackernews, devto, medium, quora — see post-reply.ts's postByPlatform),
    // and this callback is their ONLY path to DRAFT/QUEUE→PUBLISHED. Blocking
    // it here left every non-X/Reddit reply stuck in QUEUE forever, even
    // though the platform post itself succeeded.
    if (!(CONTROLLED_REPLY_PLATFORMS as readonly string[]).includes(ctx.platform)) {
      throw new BadRequestException(
        `Publish is not supported for platform "${ctx.platform}".`
      );
    }

    // A linkless publication needs the original browser write. The older
    // link-only callback and the manual link endpoint keep their URL validation.
    // Legacy linkless Toutiao callbacks can still resolve their scoped browser write.
    const anchored = usesCommentAnchor(ctx.platform) && (ctx.platform !== 'toutiao' || !!url);
    if (url && !(anchored && browserWriteId)) {
      await this._validateReplyUrl(ctx.platform, url, ctx.externalPostId);
    }

    if (anchored && !browserWriteId)
      throw new BadRequestException('CONFIRMED_BROWSER_REPLY_RECEIPT_REQUIRED');
    const requiresCommentReceipt = ctx.platform === 'youtube' || ctx.platform === 'tiktok';
    const commentId = requiresCommentReceipt && url
      ? new URL(url).searchParams.get(ctx.platform === 'tiktok' ? 'comment' : 'lc')
      : undefined;
    if (requiresCommentReceipt && (!commentId || !browserWriteId))
      throw new BadRequestException('CONFIRMED_BROWSER_REPLY_RECEIPT_REQUIRED');

    let releaseId: string | undefined;
    if (!url || browserWriteId !== undefined) {
      if (!userId || (browserWriteId !== undefined && (typeof browserWriteId !== 'string' || !/^\S{1,128}$/.test(browserWriteId))))
        throw new BadRequestException('CONFIRMED_BROWSER_REPLY_RECEIPT_REQUIRED');
      const receipt = await this._sendModes?.getConfirmedBrowserReply(org.id, userId, browserWriteId, ctx.postId, ctx.platform, url);
      if (!receipt || (commentId && receipt.releaseId !== commentId) ||
          (anchored && !matchesCommentReceipt(ctx.platform, ctx.externalPostId, receipt.releaseId, url || undefined)))
        throw new BadRequestException('CONFIRMED_BROWSER_REPLY_RECEIPT_REQUIRED');
      releaseId = receipt.releaseId;
    }

    try {
      await this._engageRepository.updateReplyUrl(org.id, sentReplyId, url || null, author,
        { markPublished: true, ...(releaseId ? { releaseId } : {}) });
    } catch (error) {
      if (error && typeof error === 'object' && 'code' in error && error.code === 'P2025') {
        const latest = await this._engageRepository.getSentReplyContext(org.id, sentReplyId);
        if (latest?.state === 'PUBLISHED' && (!url || latest.releaseURL) && !latest.deletedAt &&
            !latest.sendIntentId && isLegacyExecution(latest.executionProtocol))
          return { id: sentReplyId, state: 'PUBLISHED', replyUrl: latest.releaseURL, alreadyPublished: true };
      }
      throw error;
    }

    // The reply is live on the platform; recording it wins over claim bookkeeping.
    // Claim the SAME (org, project) state row the draft was saved under — omitting
    // projectId would target the org-level (null-project) row, silently leaving the
    // project row unclaimed (stuck NEW).
    try {
      await this._engageRepository.claimOpportunityForReply(
        org.id,
        ctx.opportunityId,
        'REPLIED',
        ctx.projectId
      );
    } catch (err) {
      this.logger.warn(
        `publishExtensionReply: could not claim opportunity ${ctx.opportunityId} ` +
          `(already replied/expired?): ${
            err instanceof Error ? err.message : err
          }`
      );
    }

    // The draft-created reply row (upsertDraft) carries no matchedKeywords
    // snapshot; fill it now from the state row. Runs regardless of the claim
    // outcome and best-effort — attribution must not fail a publish whose reply
    // is already live.
    await this._engageRepository
      .snapshotSentReplyMatchedKeywords(
        org.id,
        sentReplyId,
        ctx.projectId,
        ctx.opportunityId
      )
      .catch((err) =>
        this.logger.warn(
          `publishExtensionReply: could not snapshot matchedKeywords for sent reply ${sentReplyId}: ` +
            `${err instanceof Error ? err.message : err}`
        )
      );

    // Charge ONLY now, on confirmed success. Fire-and-forget — billing must not
    // break the user-visible publish — and idempotent by postId (taskId).
    if (userId) {
      this._postOverageService
        .deductIfOverage(org.id, userId, ctx.postId, 'engage')
        .catch((err) =>
          this.logger.error(
            `publishExtensionReply: deductIfOverage failed for postId=${ctx.postId}:`,
            err
          )
        );
    } else {
      this.logger.warn(
        `publishExtensionReply: skipping deductIfOverage for postId=${ctx.postId} — no userId`
      );
    }

    // The extension usually supplies the real poster (X CreateTweet capture);
    // when it doesn't, resolve it out of band like the manual backfill path.
    // The lookup needs the reply's own URL, so URL-less publishes skip it.
    if (!author && url) {
      this._storeReplyAuthorInBackground(
        org.id,
        sentReplyId,
        ctx.platform,
        url
      );
    }

    // Aisee notification centre. Keyed on the sent reply rather than the
    // opportunity: an org may reply to the same opportunity from several of its
    // accounts, and each of those is its own event. The early return above
    // already absorbs a repeat callback, but only when a URL was captured —
    // a URL-less confirm re-runs this whole path, so the dedup key is what
    // actually holds the guarantee.
    await this._aiseeNotificationClient?.notify({
      organizationId: org.id,
      eventKey: AiseeNotificationEvent.ENGAGE_REPLIED,
      dedupKey: `engage.replied:${sentReplyId}`,
      data: {
        platform: ctx.platform,
        sent_reply_id: sentReplyId,
        project_id: ctx.projectId || undefined,
        external_url: url || undefined,
      },
      channel: AiseeNotificationChannel.ENGAGE,
    });

    return { id: sentReplyId, state: 'PUBLISHED', replyUrl: url || null };
  }

  /**
   * Resolve the reply's author (handle + avatar/name) and persist it to
   * settings.engageAuthor — OUT OF BAND, fire-and-forget. The lookup is slow
   * (Reddit: comment→author then author→/about, each behind the loid/WAF path) and
   * purely cosmetic, so callers save the URL first and invoke this without
   * awaiting. Never throws — failures are logged and the reply keeps its URL with
   * no author (the replies list simply shows no avatar/name until a later retry).
   */
  private _storeReplyAuthorInBackground(
    orgId: string,
    sentReplyId: string,
    platform: string,
    url: string
  ): void {
    void runWithBizUsage(
      { organizationId: orgId, bizCategory: BIZ_USAGE.ENGAGE_AUTHOR_ENRICH },
      async () => {
      let engageAuthor: EngageAuthorProfile | null = null;
      if (platform === 'x') {
          engageAuthor =
            (await this._postsService.fetchEngageXAuthor(orgId, url)) ?? null;
      } else if (platform === 'reddit') {
        engageAuthor = await fetchRedditAuthorProfile(url, (message) =>
          this.logger.warn(`storeReplyAuthor: ${message}`)
        );
      } else {
        // No SERVER-side lookup exists for this platform: X puts the handle in
        // the reply URL and Reddit exposes the comment's author over its API,
        // but hackernews/quora/linkedin/medium/devto offer neither from a
        // logged-out backend. That is not a failure to report as one — the
        // author reaches us the other way, from the extension, which posted the
        // reply as the logged-in session and knows exactly who that was
        // (`probeSessionAccount`). Persisting it is now open to every platform
        // (updateReplyUrl / updateReplyAuthor); only this backstop is X/Reddit.
        this.logger.debug(
          `storeReplyAuthor: no server-side author lookup for ${platform} ` +
            `(sentReplyId=${sentReplyId}) — relying on the extension to supply it`
        );
        return;
      }
      if (!engageAuthor) {
        this.logger.warn(
          `storeReplyAuthor: could not resolve ${platform} reply author for sentReplyId=${sentReplyId}`
        );
        return;
      }
        await this._engageRepository.updateReplyAuthor(
          orgId,
          sentReplyId,
          engageAuthor
        );
      }
    ).catch((err) =>
      this.logger.error(
        `storeReplyAuthor: background author enrichment failed for sentReplyId=${sentReplyId}:`,
        err instanceof Error ? err.stack : err
      )
    );
  }

  /**
   * Validate a reply URL against its platform: correct format only. Shared by the
   * confirm path (only when a URL is supplied) and the backfill path (always).
   *
   * Two layers, in order:
   *   1. HOST — browser reply platforms, using the PLATFORM_HOSTS registry.
   *   2. ID SHAPE — only where a downstream parser depends on it (below).
   *
   * Network reachability of the target (Reddit comment / X tweet) is intentionally
   * NOT checked: the verification fetch goes out through the global proxy
   * dispatcher, which returns 407 in environments without proxy credentials and
   * blocks legitimate backfills. We trust the user-supplied link's format instead.
   */
  private async _validateReplyUrl(
    platform: string,
    url: string,
    externalPostId?: string | null
  ): Promise<void> {
    if (platform === 'xiaohongshu') throw new BadRequestException('XIAOHONGSHU_REPLY_PERMALINK_UNVERIFIED');
    if (platform === 'douyin') throw new BadRequestException('DOUYIN_REPLY_PERMALINK_UNVERIFIED');
    if (platform === 'toutiao') {
      throw new BadRequestException('TOUTIAO_REPLY_PERMALINK_UNVERIFIED');
    }
    if (!(CONTROLLED_REPLY_PLATFORMS as readonly string[]).includes(platform)) {
      throw new BadRequestException(
        `Reply-URL backfill is not supported for platform "${platform}"`
      );
    }

    if (!hostMatchesPlatform(platform, url)) {
      // The accepted hosts come from the registry rather than the message, so a
      // newly added platform states its own domains correctly without anyone
      // remembering to write a sentence for it.
      throw new BadRequestException(
        `Invalid ${platform} reply URL — must be a link on ` +
          `${PLATFORM_HOSTS[platform as ScanPlatform].join(' or ')}.`
      );
    }

    // Beyond the host, two platforms need the URL to carry a parseable id,
    // because their metrics sync derives it from the stored releaseURL. Host-only
    // validation let truncated/post-only links through, which persisted a
    // releaseURL nothing could ever sync — a silent, permanent no-metrics state.
    // Everything else has no releaseURL-dependent id parser, so the host IS the
    // whole check; when one gains a parser, add it here next to these.
    if (platform === 'tiktok') {
      const link = new URL(url);
      const video = /^\/@[a-z\d_.]{1,24}\/video\/(\d{18,20})$/i.exec(link.pathname)?.[1];
      if (link.origin !== 'https://www.tiktok.com' || link.username || link.password || link.hash ||
          !video || video !== externalPostId || !/^\?comment=\d{18,20}$/.test(link.search))
        throw new BadRequestException('Invalid TikTok reply URL — link directly to a comment on the original video.');
    }
    if (platform === 'youtube') {
      const link = new URL(url);
      const videos = link.searchParams.getAll('v');
      const comments = link.searchParams.getAll('lc');
      if (link.origin !== 'https://www.youtube.com' || link.username || link.password || link.pathname !== '/watch' ||
          videos.length !== 1 || !/^[\w-]{11}$/.test(videos[0]) || (externalPostId && videos[0] !== externalPostId) ||
          comments.length !== 1 || !/^[\w-]{1,128}$/.test(comments[0]))
        throw new BadRequestException('Invalid YouTube reply URL — link directly to the comment.');
    }
    if (platform === 'reddit' && !parseRedditCommentId(url)) {
      throw new BadRequestException(
        'Invalid Reddit comment URL — must link to a specific comment, e.g. ' +
          'https://www.reddit.com/r/<sub>/comments/<postId>/comment/<commentId>/ ' +
          '(share params like ?utm_source are fine).'
      );
    }
    if (platform === 'devto' && !parseDevtoCommentShortId(url)) {
      throw new BadRequestException(
        'Invalid dev.to reply URL — must link to a specific comment, e.g. ' +
          'https://dev.to/<author>/comment/<id> or the article link ending in ' +
          '#comment-<id> (dev.to\'s own "Copy link" gives the second form).'
      );
    }
    if (platform === 'x' && !parseXTweetId(url)) {
      throw new BadRequestException(
        'Invalid X reply URL — must link to a specific tweet, e.g. ' +
          'https://x.com/<user>/status/<id> (tracking params like ?s=20 are fine).'
      );
    }
  }

  // ─── Private helpers ──────────────────────────────────────────────────────

  private async _searchRedditSubreddits(
    query: string
  ): Promise<SearchedChannel[]> {
    // Strip leading "r/" so users can type either "SEO" or "r/SEO".
    // Trim BEFORE stripping as well as after: a leading space stops `^r/`
    // matching, so "  r/  " would survive as the literal query "r/". The
    // extension's searchRedditChannels does the same — the two sides must agree
    // on what a query means, or the same input returns different results
    // depending on which of them happened to answer.
    const normalized = query.trim().replace(/^\/?r\//i, '').trim();
    if (!normalized) return [];

    this.logger.log(
      `[redditSearch] query="${query}" normalized="${normalized}"`
    );

    // ONE route: the public .json API through redditPublicGet, which carries the
    // loid cookie (clears Reddit's anti-bot WAF) and owns its proxy strategy
    // (fresh exit IP per retry on 403/429).
    //
    // There used to be an OAuth branch, preferred whenever the org had a
    // connected Reddit account, and it was strictly worse in three ways at once:
    //
    //  1. It reached oauth.reddit.com over a PLAIN fetch(), i.e. the process's
    //     global dispatcher. That dispatcher silently degrades Reddit traffic to
    //     a DIRECT connection the moment the proxy has a connection-level blip
    //     (ProxyFallbackDispatcher) — and a direct connection from this
    //     deployment's datacenter IP is blocked by Reddit outright. The symptom
    //     was Reddit's own IP-block page ("whoa there, pardner", ~1522 bytes),
    //     which reads like a ban and is really a routing accident.
    //  2. It sent no loid, so it could not clear the WAF even where the IP was
    //     acceptable.
    //  3. Taking it RETURNED, so a connected account removed the only route that
    //     actually worked. An org with a Reddit integration searched worse than
    //     an org without one.
    //
    // The app-level client_credentials token is gone with it: Reddit forbids
    // that grant for "web app" type apps (403), and REDDIT_CLIENT_ID/SECRET are
    // unset in this deployment anyway, so it was never anything but null.
    //
    // What is given up: nothing this feature uses. Public search returns the
    // same communities; OAuth would only add private/restricted subreddits the
    // token's own account can see, which are not candidates for a monitored
    // channel in the first place.
    const redditFetch = (
      url: string
    ): Promise<{ status: number; ok: boolean; text(): Promise<string> }> =>
      redditPublicGet(url, {}, { log: (m) => this.logger.warn(m) });

    const searchBase = `https://www.reddit.com/subreddits/search.json`;

    const aboutBase = (name: string) =>
      `https://www.reddit.com/r/${encodeURIComponent(name)}/about.json`;

    const mapSubreddit = (d: Record<string, unknown>) => ({
      platform: 'reddit' as const,
      channelId: d.display_name as string,
      channelName: `r/${d.display_name as string}`,
      audienceSize: Number(d.subscribers ?? 0),
      metadata: {
        description: d.public_description,
        url: `https://reddit.com/r/${d.display_name}`,
        avatar:
          (d.community_icon as string)?.split('?')[0] ||
          (d.icon_img as string) ||
          null,
      },
    });

    // Primary: subreddit search.
    try {
      const url = `${searchBase}?q=${encodeURIComponent(
        normalized
      )}&limit=10&type=sr`;
      this.logger.log(`[redditSearch] primary GET ${url}`);
      const res = await redditFetch(url);
      const raw = await res.text();
      this.logger.log(
        `[redditSearch] primary status=${res.status} ok=${res.ok} bodyLen=${
          raw.length
        } body=${raw.slice(0, 2000)}`
      );
      if (res.ok) {
        const json = JSON.parse(raw) as {
          data?: { children?: Array<{ data: Record<string, unknown> }> };
        };
        const children = json?.data?.children ?? [];
        this.logger.log(
          `[redditSearch] primary parsed children=${children.length}`
        );
        const results = children.map((c) => mapSubreddit(c.data));
        if (results.length) {
          this.logger.log(
            `[redditSearch] primary returning ${results.length} result(s)`
          );
          return results;
        }
      }
    } catch (err) {
      this.logger.warn(
        `[redditSearch] primary failed: ${(err as Error).message}`
      );
      // fall through to direct lookup
    }

    // Fallback: exact subreddit name — handles small/new subreddits absent from search index.
    try {
      const aboutUrl = aboutBase(normalized);
      this.logger.log(`[redditSearch] fallback GET ${aboutUrl}`);
      const aboutRes = await redditFetch(aboutUrl);
      const raw = await aboutRes.text();
      this.logger.log(
        `[redditSearch] fallback status=${aboutRes.status} ok=${
          aboutRes.ok
        } bodyLen=${raw.length} body=${raw.slice(0, 2000)}`
      );
      if (!aboutRes.ok) return [];
      const about = JSON.parse(raw) as { data?: Record<string, unknown> };
      const d = about.data;
      if (!d || d.subreddit_type === 'private') {
        this.logger.log(
          `[redditSearch] fallback no usable data (type=${
            d?.subreddit_type ?? 'missing'
          })`
        );
        return [];
      }
      this.logger.log(`[redditSearch] fallback returning r/${d.display_name}`);
      return [mapSubreddit(d)];
    } catch (err) {
      this.logger.warn(
        `[redditSearch] fallback failed: ${(err as Error).message}`
      );
      return [];
    }
  }

  // Workflow ids of retired scan workflows. Terminated on boot so upgrading
  // deployments don't leave them looping into now-incompatible code.
  //  • engage-keyword/channel/tracked-global — the old per-type workflows.
  //  • engage-scan-ticker — the old 5-minute *periodic* ticker. Its history has
  //    a sleep timer the new (event-driven, timer-less) workflow no longer
  //    schedules, so replaying it under the new code would throw a
  //    non-determinism error. We terminate it and run the new logic under a
  //    fresh id (SCAN_WORKFLOW_ID below) instead.
  private static readonly LEGACY_SCAN_WORKFLOW_IDS = [
    'engage-keyword-global',
    'engage-channel-global',
    'engage-tracked-global',
    'engage-scan-ticker',
  ];

  // Current scan-executor workflow id. Bumped from 'engage-scan-ticker' when the
  // workflow went from periodic to purely event-driven (breaking history change).
  private static readonly SCAN_WORKFLOW_ID = 'engage-scan-ticker-v2';

  // Ensures the single engage scan executor exists so it can receive wake
  // signals. It is PURELY EVENT-DRIVEN — no periodic tick; it just waits for a
  // page-visit / setup signal and scans the units that are due. The per-unit
  // cadence is enforced inside the activity. USE_EXISTING makes this idempotent.
  private async _ensureGlobalWorkflowsRunning(): Promise<void> {
    const client = this._temporalService.client?.getRawClient();
    if (!client) return;

    // Best-effort cleanup of retired scan workflows (incl. the old periodic
    // ticker, whose history is incompatible with the new event-driven code).
    for (const id of EngageService.LEGACY_SCAN_WORKFLOW_IDS) {
      try {
        await client.workflow
          ?.getHandle(id)
          .terminate('superseded by engage-scan-ticker-v2');
      } catch {
        // Not running / already gone — ignore.
      }
    }

    try {
      await client.workflow?.start('engageScanTickerWorkflow', {
        workflowId: EngageService.SCAN_WORKFLOW_ID,
        taskQueue: 'main',
        args: [],
        workflowIdConflictPolicy: 'USE_EXISTING',
      });
    } catch (err) {
      this.logger.error('Failed to start engageScanTickerWorkflow:', err);
    }
  }

  // ─── Reply pacing gate (§6/§6.1) ───────────────────────────────────────────
  //
  // Independent of, and additional to, EngageEntitlementService's monthly
  // reply-GENERATION credit cap (§6.2) — that gate runs at draft-generation
  // time and governs LLM-cost admission; this one runs at SEND time and
  // governs pacing. A reply passes both, and neither substitutes for the
  // other. Called from inside each send/schedule flow's existing claim→
  // publish try/catch, right before the platform-side publish call, so a
  // blocked send hits the SAME rollback path (release the claim) as any
  // other pre-publish failure — never a change to that error-handling shape.

  /**
   * Throws ForbiddenException if the request would exceed any of: the project's
   * active-plan daily reply TARGET (`targetRepliesPerDay`), a per-keyword target
   * (`keywordTargets[keyword]`) for any keyword this reply matched, an optional
   * extra safety cap (`dailyHardCap`/`hardCapRepliesPerDay`, tighter of the two
   * wins), or an account's per-account daily cap. No-ops (never blocks) if
   * OperationPlanRepository/SettingsService weren't wired in (test
   * construction) — see the constructor note.
   *
   * `matchedKeywords` is the claimed opportunity's send-time keyword snapshot;
   * every request in a call targets the same opportunity, so one array covers
   * the whole batch.
   */
  private async _assertReplyPacing(
    organizationId: string,
    projectId: string | null | undefined,
    platform: string,
    matchedKeywords: string[],
    requests: Array<{ integrationId: string; at: Date }>
  ): Promise<void> {
    const projectGroups = new Map<
      string,
      { start: Date; end: Date; count: number }
    >();
    const accountGroups = new Map<
      string,
      { integrationId: string; start: Date; end: Date; count: number }
    >();
    for (const request of requests) {
      const start = dayjs.utc(request.at).startOf('day');
      const end = start.add(1, 'day');
      const dayKey = start.toISOString();
      const projectGroup = projectGroups.get(dayKey);
      if (projectGroup) projectGroup.count += 1;
      else
        projectGroups.set(dayKey, {
          start: start.toDate(),
          end: end.toDate(),
          count: 1,
        });

      const accountKey = `${request.integrationId}:${dayKey}`;
      const accountGroup = accountGroups.get(accountKey);
      if (accountGroup) accountGroup.count += 1;
      else {
        accountGroups.set(accountKey, {
          integrationId: request.integrationId,
          start: start.toDate(),
          end: end.toDate(),
          count: 1,
        });
      }
    }
    await Promise.all([
      ...Array.from(projectGroups.values()).map((group) =>
        this._assertProjectDailyTarget(
          organizationId,
          projectId,
          platform,
          matchedKeywords,
          group.start,
          group.end,
          group.count
        )
      ),
      ...Array.from(accountGroups.values()).map((group) =>
        this._assertAccountDailyCap(
          group.integrationId,
          group.start,
          group.end,
          group.count
        )
      ),
    ]);
  }

  /**
   * The project's reply budget for one platform on one UTC day, as FACTS rather
   * than a verdict: the day's target, how many already went out, and the same
   * per keyword.
   *
   * Two callers read it with OPPOSITE defaults, which is why it reports
   * `cap: null` instead of picking one:
   *   - the send-time gate (_assertProjectDailyTarget) treats `null` as
   *     "uncapped — don't block", because a project with no active plan has
   *     always been allowed to reply (§3.4);
   *   - the auto-reply driver treats `null` as "nothing to drive", because
   *     without a plan there is no target to pace against and it must not invent
   *     one.
   * Sharing this one computation is what keeps "what we hand out" and "what we
   * let through" from ever disagreeing.
   */
  async getReplyBudget(
    organizationId: string,
    projectId: string | null | undefined,
    platform: string,
    day: Date
  ): Promise<{
    /** null = no active plan / no enabled policy for this platform. */
    cap: number | null;
    sentToday: number;
    /** null when `cap` is null. Never negative. */
    remaining: number | null;
    keywords: Array<{
      keyword: string;
      target: number;
      sentToday: number;
      remaining: number;
    }>;
  }> {
    const dayStart = dayjs.utc(day).startOf('day');
    const dayEnd = dayStart.add(1, 'day');
    const empty = {
      cap: null as number | null,
      sentToday: 0,
      remaining: null as number | null,
      keywords: [] as Array<{
        keyword: string;
        target: number;
        sentToday: number;
        remaining: number;
      }>,
    };
    if (!projectId || !this._operationPlanRepository) return empty;

    const policy = await this._resolveEngagePolicy(
      organizationId,
      projectId,
      platform,
      dayStart.toDate()
    );
    if (!policy) return empty;

    const caps = [policy.dailyTarget, policy.dailyHardCap].filter(
      (c): c is number => typeof c === 'number' && c >= 0
    );
    // A target of exactly 0 is meaningful ("no replies this day"), so it must
    // survive into the cap rather than being filtered out as falsy.
    const cap = caps.length ? Math.min(...caps) : null;

    const sentToday = await this._engageRepository.countProjectSentRepliesToday(
      organizationId,
      projectId,
      platform,
      dayStart.toDate(),
      dayEnd.toDate()
    );

    // `policy.keywordTargets` is already keyed by keyword TEXT — see the
    // translation in _resolveEngagePolicy — so these keys can be matched
    // directly against the stored `matchedKeywords` snapshots.
    const keywords = await Promise.all(
      Object.entries(policy.keywordTargets)
        .filter(([, target]) => typeof target === 'number' && target > 0)
        .map(async ([keyword, target]) => {
          const kwSent =
            await this._engageRepository.countProjectKeywordSentRepliesToday(
              organizationId,
              projectId,
              platform,
              keyword,
              dayStart.toDate(),
              dayEnd.toDate()
            );
          return {
            keyword,
            target,
            sentToday: kwSent,
            remaining: Math.max(0, target - kwSent),
          };
        })
    );

    return {
      cap,
      sentToday,
      remaining: cap === null ? null : Math.max(0, cap - sentToday),
      keywords,
    };
  }

  /**
   * This day's engage policy for one platform, resolved from the project's active
   * plan: the day's target (a `dailyTargets` override for the exact UTC date wins
   * over `targetRepliesPerDay`), the optional extra hard cap, and the per-keyword
   * targets. Null when no plan / no enabled policy covers the platform.
   */
  private async _resolveEngagePolicy(
    organizationId: string,
    projectId: string,
    platform: string,
    dayStart: Date
  ): Promise<{
    dailyTarget?: number;
    dailyHardCap?: number;
    keywordTargets: Record<string, number>;
  } | null> {
    const plan = await this._operationPlanRepository!.getActivePlan(
      organizationId,
      projectId,
      dayStart
    );
    if (!plan) return null;

    const policies = (
      plan.planPayload as {
        engagePolicies?: Array<{
      platform: string;
      enabled: boolean;
      targetRepliesPerDay?: number;
      dailyTargets?: Array<{ date: string; target: number }>;
      keywordTargets?: Record<string, number>;
      dailyHardCap?: number;
      hardCapRepliesPerDay?: number;
        }>;
      } | null
    )?.engagePolicies;
    const policy = policies?.find(
      (p) => p?.platform === platform && p?.enabled
    );
    if (!policy) return null;

    // This day's target: a `dailyTargets` entry for the exact UTC date wins,
    // else the policy default. A 0 override is meaningful ("send nothing this
    // day"), so check for presence, not truthiness.
    const dayKey = dayjs.utc(dayStart).format('YYYY-MM-DD');
    const override = policy.dailyTargets?.find((d) => d?.date === dayKey);
    // A plan stores `keywordTargets` keyed by keyword ID, but every consumer
    // compares those keys against a stored match snapshot — which holds keyword
    // TEXT (`EngageOpportunityState.matchedKeywords`,
    // `EngageSentReply.matchedKeywords`). Translating HERE, in the one resolver
    // both consumers share, is what keeps them from disagreeing:
    //
    //   · getReplyBudget       → per-keyword tallies, and the `hasSome` filter
    //                            pickAutoReplyCandidates applies to them. With
    //                            ids the filter matches nothing, so the
    //                            unattended driver hands out NO reply at all
    //                            while a plan is active — silently.
    //   · _assertProjectDailyTarget → the send-time per-keyword ceiling. With
    //                            ids `applicableKeywords` is always empty, so
    //                            that ceiling is never enforced — silently, and
    //                            in the opposite direction.
    //
    // A key that does not resolve keeps its original value: it is most likely
    // already text (an older generator, or a hand-edited plan), and dropping it
    // would silently shrink the plan's keyword budget.
    const rawTargets = policy.keywordTargets ?? {};
    const keywordTexts = await this._engageRepository.resolveKeywordTexts(
      organizationId,
      Object.keys(rawTargets)
    );
    const keywordTargets = Object.fromEntries(
      Object.entries(rawTargets).map(([key, target]) => [
        keywordTexts.get(key) ?? key,
        target,
      ])
    );

    return {
      dailyTarget:
        override && typeof override.target === 'number'
          ? override.target
          : policy.targetRepliesPerDay,
      dailyHardCap: policy.dailyHardCap ?? policy.hardCapRepliesPerDay,
      keywordTargets,
    };
  }

  private async _assertProjectDailyTarget(
    organizationId: string,
    projectId: string | null | undefined,
    platform: string,
    matchedKeywords: string[],
    dayStart: Date,
    dayEnd: Date,
    requested: number
  ): Promise<void> {
    // No project context → no plan can exist for it → no target to enforce
    // (§3.4: "a project with no active plan has no daily target").
    if (!projectId || !this._operationPlanRepository) return;

    // Same resolution the auto-reply driver reads (getReplyBudget), so the
    // targets we hand out and the ones we let through can never disagree.
    const resolved = await this._resolveEngagePolicy(
      organizationId,
      projectId,
      platform,
      dayStart
    );
    if (!resolved) return;
    const policy = { keywordTargets: resolved.keywordTargets };
    const dailyTarget = resolved.dailyTarget;
    const dayKey = dayjs.utc(dayStart).format('YYYY-MM-DD');

    // Aggregate daily ceiling: the day's target is the primary cap; an optional
    // dailyHardCap tightens it further. Enforce the tighter of whichever exist.
    // A target of exactly 0 means "no replies today" — enforce it rather than
    // letting the `> 0` filter drop it into "uncapped".
    if (dailyTarget === 0 || resolved.dailyHardCap === 0) {
      throw new ForbiddenException({
        code: 'engage_daily_hard_cap_reached',
        message: `This project's plan sets a 0 reply cap for ${platform} on ${dayKey}.`,
        hardCap: 0,
        sentToday: 0,
        requested,
      });
    }
    const caps = [dailyTarget, resolved.dailyHardCap].filter(
      (c): c is number => typeof c === 'number' && c >= 0
    );
    const effectiveCap = caps.length ? Math.min(...caps) : undefined;

    // Per-keyword sub-targets that apply to THIS reply (only keywords it matched).
    const keywordTargets = policy.keywordTargets ?? {};
    const applicableKeywords = matchedKeywords.filter(
      (k) => typeof keywordTargets[k] === 'number' && keywordTargets[k] > 0
    );

    if (effectiveCap === undefined && applicableKeywords.length === 0) return;

    await Promise.all([
      // Aggregate target/hard-cap check.
      (async () => {
        if (effectiveCap === undefined) return;
        const sentToday =
          await this._engageRepository.countProjectSentRepliesToday(
          organizationId,
          projectId,
          platform,
          dayStart,
          dayEnd
        );
        if (sentToday + requested > effectiveCap) {
          throw new ForbiddenException({
            code: 'engage_daily_hard_cap_reached',
            message: `This project would exceed its daily reply target for ${platform} (${effectiveCap}).`,
            hardCap: effectiveCap,
            sentToday,
            requested,
          });
        }
      })(),
      // Per-keyword target checks — one live count per applicable keyword.
      ...applicableKeywords.map(async (keyword) => {
        const target = keywordTargets[keyword];
        const sentToday =
          await this._engageRepository.countProjectKeywordSentRepliesToday(
            organizationId,
            projectId,
            platform,
            keyword,
            dayStart,
            dayEnd
          );
        if (sentToday + requested > target) {
          throw new ForbiddenException({
            code: 'engage_daily_keyword_target_reached',
            message: `This project would exceed its daily reply target for keyword "${keyword}" on ${platform} (${target}).`,
            keyword,
            target,
            sentToday,
            requested,
          });
        }
      }),
    ]);
  }

  private async _assertAccountDailyCap(
    integrationId: string,
    dayStart: Date,
    dayEnd: Date,
    requested: number
  ): Promise<void> {
    if (!this._settingsService) return;
    const cap =
      (await this._settingsService.get<number>(
        ENGAGE_REPLY_ACCOUNT_DAILY_CAP_KEY
      )) ?? DEFAULT_REPLY_ACCOUNT_DAILY_CAP;
    if (!cap || cap <= 0) return; // 0/unset = uncapped

    const sentToday = await this._engageRepository.countAccountSentRepliesToday(
      integrationId,
      dayStart,
      dayEnd
    );
    if (sentToday + requested > cap) {
      throw new ForbiddenException({
        code: 'engage_account_daily_cap_reached',
        message: `This account has reached its daily reply cap (${cap}).`,
        cap,
        sentToday,
        requested,
      });
    }
  }

  // ─── Reply transactional flows ────────────────────────────────────────────
  //
  // These three methods own the multi-step claim → publish → sentReply → sync
  // orchestration. They live in the service tier (not the controller) so the
  // controller only depends on services, never on EngageRepository directly.

  async sendReply(
    org: Organization,
    userId: string | undefined,
    opportunityId: string,
    body: SendReplyDto
  ) {
    if (!(await this.isControlled(org.id)) && !body.integrationId)
      throw new BadRequestException('SEND_BINDING_REQUIRED');
    // Atomic claim: marks status=REPLIED iff currently NEW/AUTO_QUEUED. Loser
    // of a concurrent race throws NotFoundException here, BEFORE createPost —
    // eliminates duplicate X publishes and orphan Post rows.
    const claim = await this._engageRepository.claimOpportunityForReply(
        org.id,
        opportunityId,
        'REPLIED',
        body.projectId
      );
    const { opp: opportunity, priorStatus } = claim;
    const resolvedOpportunityId = claim.opportunityId ?? opportunityId;
    const resolvedProjectId = claim.projectId ?? body.projectId;

    // Phase 1 — invoke the post pipeline. type='now' BLOCKS until X publish
    // completes; a failure means the reply never reached X. Full rollback safe.
    let postId: string | undefined;
    try {
      // §6/§6.1 pacing gate — a blocked send hits this same catch/rollback.
      if (!(await this.isControlled(org.id))) await this._assertReplyPacing(
        org.id,
        resolvedProjectId,
        opportunity.platform,
        opportunity.matchedKeywords ?? [],
        [{ integrationId: body.integrationId, at: new Date() }]
      );

      const created = await this._postsService.createPost(
        org.id,
        {
          type: 'now',
          source: 'engage',
          projectId: resolvedProjectId,
          tags: [],
          shortLink: false,
          date: new Date().toISOString(),
          posts: [
            {
              ...(body.integrationId ? {integration:{id:body.integrationId}} : {}),
              providerIdentifier: opportunity.platform,
              publishMethod: (await this.isControlled(org.id)) ? 'extension' : 'api',
              value: [
                {
                  content: body.draftContent,
                  image: [],
                  delay: 0,
                  id: '',
                } as never,
              ],
              group: '',
              settings: this._buildReplySettings(
                opportunity.platform,
                opportunity.externalPostId,
                opportunity.externalPostUrl,
                await this.isControlled(org.id)
              ) as never,
            } as never,
          ],
        },
        userId,
        ...((await this.isControlled(org.id)) ? [{ contentUnitId: `reply-primary:${resolvedProjectId}:${resolvedOpportunityId}`, context: { channel: opportunity.channelId, matchedKeywords: opportunity.matchedKeywords ?? [] }, origin: 'MANUAL' as const }] : [])
      );
      // PostsService.createPost returns objects keyed `postId` (not `id`).
      postId = created?.[0]?.postId;
      if (!postId) throw new Error('Post creation failed');
    } catch (err) {
      if ((await this.isControlled(org.id)) && await this._postsService.hasContentSendIntent(org.id, `reply-primary:${resolvedProjectId}:${resolvedOpportunityId}`)) throw err;
      if (postId) await this._engageRepository.deletePostById(postId);
      await this._engageRepository.releaseOpportunityClaim(
        org.id,
        opportunityId,
        priorStatus,
        body.projectId
      );
      throw err;
    }

    // Phase 2: the post owns a queue or confirmed result; tracking failure must not recreate it.
    try {
      const sentReply = await this._engageRepository.createSentReply({
        organizationId: org.id,
        projectId: resolvedProjectId,
        opportunityId: resolvedOpportunityId,
        postId,
        inputData: {
          strategy: body.strategy,
          brandStrength: body.brandStrength,
          mentions: body.mentions,
        },
        matchedKeywords: opportunity.matchedKeywords,
      });
      return sentReply;
    } catch (err) {
      this.logger.error(
        `sendReply: reply queued or published (postId=${postId}, opportunityId=${resolvedOpportunityId}, ` +
        `orgId=${org.id}) but failed to record EngageSentReply.`,
        err instanceof Error ? err.stack : err
      );
      if (err instanceof HttpException) throw err;
      throw new InternalServerErrorException(
        'Reply was queued or published but the tracking record could not be created. ' +
        'Contact support to reconcile.',
        { cause: err instanceof Error ? err : undefined }
      );
    }
  }

  async cancelAndSendNow(
    org: Organization,
    userId: string | undefined,
    opportunityId: string,
    body: SendReplyDto
  ) {
    const existing = await this._engageRepository.getSentReplyByOpportunity(
      org.id,
      opportunityId,
      body.projectId
    );
    if (existing) {
      if (existing.post.sendIntentId) throw new BadRequestException('SEND_INTENT_REQUIRES_CONTROLLED_RESCHEDULE');
      if (existing.post.state !== 'QUEUE') {
        throw new BadRequestException(
          'Scheduled post is no longer pending — cannot cancel'
        );
      }
      await this._engageRepository.deletePostById(existing.postId);
      await this._engageRepository.resetScheduledOpportunity(
        org.id,
        opportunityId,
        body.projectId
      );
    }
    return this.sendReply(org, userId, opportunityId, body);
  }

  /**
   * Resolve settings through the provider registered for the opportunity's
   * platform. Engage deliberately owns no per-platform switch: a provider owns
   * its DTO, publishing semantics, and the matching reference-post defaults.
   */
  private _buildReferencePostSettings(
    platform: string,
    externalPostUrl: string,
    generatedText: string,
    /**
     * The title the MODEL wrote, on the platforms that submit one separately
     * (reddit/hackernews/medium/devto ask for an explicit `TITLE:` line — see
     * reference-post-generation.md §6.5). Absent on every other platform, and
     * absent on those four when the model ignored the format; both fall back
     * to `referencePostTitle`, which slices the body.
     *
     * That slice is a LAST RESORT, not the norm it used to be: it takes the
     * body's first 280 characters, so on a long-form post it is a sentence cut
     * in half that the body then repeats verbatim — exactly what the
     * body-only prompt rule exists to prevent.
     */
    generatedTitle?: string,
    /**
     * The opportunity's recorded community (`EngageOpportunity.channelId`: a
     * bare subreddit on Reddit, null on X and every other channel-less
     * platform). Reddit prefers it over re-parsing `externalPostUrl` for a
     * value the scanner already extracted into that column.
     */
    targetChannel?: string | null
  ): Record<string, unknown> {
    const providerIdentifier = normalizeEngagePlatform(platform);
    const provider = socialIntegrationList.find(
      (candidate) => candidate.identifier === providerIdentifier
    );
    if (!provider) {
      throw new BadRequestException(
        `Reference-post generation is not supported for platform "${platform}"`
      );
    }

    const settings = provider.buildReferencePostSettings({
      externalPostUrl,
      title: generatedTitle?.trim() || referencePostTitle(generatedText),
      targetChannel: targetChannel ?? undefined,
    });
    if (!settings) {
      throw new BadRequestException(
        `Cannot derive required settings for a ${providerIdentifier} reference post`
      );
    }
    return settings;
  }

  /**
   * Per-platform Post.settings shape for a scheduled/Temporal-published reply.
   * Each provider's `.post()` needs its own reply-mode fields — reusing X's
   * shape for every platform (the historical bug here) produces a Post that
   * validates fine at creation but throws inside the publish activity, since
   * e.g. RedditProvider.post() expects `subreddit`/`replyToId`, not
   * `reply_to_tweet_id`. Throws for any platform whose provider has no
   * reply-mode support yet, instead of silently creating a Post that will
   * fail when Temporal tries to publish it.
   */
  private _buildReplySettings(
    platform: string,
    externalPostId: string,
    externalPostUrl?: string,
    controlled = false
  ): unknown {
    if (controlled) {
      const settings = controlledReplySettings(platform, externalPostId, externalPostUrl);
      if (settings) return { __type: platform, ...settings };
    }
    switch (platform) {
      case 'x':
        return {
          __type: 'x',
          reply_to_tweet_id: externalPostId,
          who_can_reply_post: 'everyone',
        };
      case 'reddit':
        return { __type: 'reddit', replyToId: externalPostId };
      default:
        throw new BadRequestException(
          `Scheduled replies are not supported for platform "${platform}" yet`
        );
    }
  }

  async scheduleReply(
    org: Organization,
    userId: string | undefined,
    opportunityId: string,
    body: ScheduleReplyDto
  ) {
    if (!(await this.isControlled(org.id)) && !body.integrationId)
      throw new BadRequestException('SEND_BINDING_REQUIRED');
    if (new Date(body.scheduledAt) <= new Date()) {
      throw new BadRequestException('scheduledAt must be a future date');
    }

    const claim = await this._engageRepository.claimOpportunityForReply(
        org.id,
        opportunityId,
        'SCHEDULED',
        body.projectId
      );
    const { opp: opportunity, priorStatus } = claim;
    const resolvedOpportunityId = claim.opportunityId ?? opportunityId;
    const resolvedProjectId = claim.projectId ?? body.projectId;

    // Scheduled posts publish at a future time — full rollback on failure is safe.
    let postId: string | undefined;
    try {
      if (!(await this.isControlled(org.id))) await this._assertReplyPacing(
        org.id,
        resolvedProjectId,
        opportunity.platform,
        opportunity.matchedKeywords ?? [],
        [{ integrationId: body.integrationId, at: new Date(body.scheduledAt) }]
      );

      const created = await this._postsService.createPost(
        org.id,
        {
          type: 'schedule',
          source: 'engage',
          projectId: resolvedProjectId,
          tags: [],
          shortLink: false,
          date: body.scheduledAt,
          posts: [
            {
              ...(body.integrationId ? {integration:{id:body.integrationId}} : {}),
              providerIdentifier: opportunity.platform,
              publishMethod: (await this.isControlled(org.id)) ? 'extension' : 'api',
              value: [
                {
                  content: body.draftContent,
                  image: [],
                  delay: 0,
                  id: '',
                } as never,
              ],
              group: '',
              settings: this._buildReplySettings(
                opportunity.platform,
                opportunity.externalPostId,
                opportunity.externalPostUrl,
                await this.isControlled(org.id)
              ) as never,
            } as never,
          ],
        },
        userId,
        ...((await this.isControlled(org.id)) ? [{ contentUnitId: `reply-primary:${resolvedProjectId}:${resolvedOpportunityId}`, context: { channel: opportunity.channelId, matchedKeywords: opportunity.matchedKeywords ?? [] }, origin: 'MANUAL' as const }] : [])
      );
      postId = created?.[0]?.postId;
      if (!postId) throw new Error('Post creation failed');

      return await this._engageRepository.createSentReply({
        organizationId: org.id,
        projectId: resolvedProjectId,
        opportunityId: resolvedOpportunityId,
        postId,
        inputData: {
          strategy: body.strategy,
          brandStrength: body.brandStrength,
          mentions: body.mentions,
        },
        matchedKeywords: opportunity.matchedKeywords,
      });
      // metrics sync is started after the scheduled post actually publishes
      // (the post workflow triggers it via engage-metrics-sync-on-publish).
    } catch (err) {
      if ((await this.isControlled(org.id)) && await this._postsService.hasContentSendIntent(org.id, `reply-primary:${resolvedProjectId}:${resolvedOpportunityId}`)) throw err;
      if (postId) await this._engageRepository.deletePostById(postId);
      await this._engageRepository.releaseOpportunityClaim(
        org.id,
        opportunityId,
        priorStatus,
        body.projectId
      );
      throw err;
    }
  }

  async batchScheduleReply(
    org: Organization,
    userId: string | undefined,
    opportunityId: string,
    body: BatchScheduleReplyDto
  ) {
    if ((await this.isControlled(org.id))) throw new BadRequestException('REPLY_CONTENT_REQUIRES_SINGLE_SEND');
    for (const item of body.items) {
      if (new Date(item.scheduledAt) <= new Date()) {
        throw new BadRequestException(
          'All scheduledAt values must be future dates'
        );
      }
    }

    const claim = await this._engageRepository.claimOpportunityForReply(
        org.id,
        opportunityId,
        'SCHEDULED',
        body.projectId
      );
    const { opp: opportunity, priorStatus } = claim;
    const resolvedOpportunityId = claim.opportunityId ?? opportunityId;
    const resolvedProjectId = claim.projectId ?? body.projectId;

    const createdPostIds: string[] = [];
    try {
      await this._assertReplyPacing(
        org.id,
        resolvedProjectId,
        opportunity.platform,
        opportunity.matchedKeywords ?? [],
        body.items.map((item) => ({
          integrationId: item.integrationId,
          at: new Date(item.scheduledAt),
        }))
      );

      for (const item of body.items) {
        const created = await this._postsService.createPost(
          org.id,
          {
            type: 'schedule',
            source: 'engage',
            projectId: resolvedProjectId,
            tags: [],
            shortLink: false,
            date: item.scheduledAt,
            posts: [
              {
                integration: { id: item.integrationId },
                // Replies are API-only: the extension publish-due loop has no
                // reply-target support and would post them as NEW posts.
                publishMethod: 'api',
                value: [
                  {
                    content: item.draftContent,
                    image: [],
                    delay: 0,
                    id: '',
                  } as never,
                ],
                group: '',
                settings: this._buildReplySettings(
                  opportunity.platform,
                  opportunity.externalPostId,
                opportunity.externalPostUrl
                ) as never,
              } as never,
            ],
          },
          userId
        );
        const postId = created?.[0]?.postId;
        if (!postId) throw new Error('Post creation failed');
        createdPostIds.push(postId);
      }
    } catch (err) {
      for (const postId of createdPostIds) {
        await this._engageRepository.deletePostById(postId);
      }
      await this._engageRepository.releaseOpportunityClaim(
        org.id,
        opportunityId,
        priorStatus,
        body.projectId
      );
      throw err;
    }

    // Phase 2: one tracking row per scheduled post. Tracking is keyed per-post,
    // so the items are independent — isolate failures (a transient DB error on
    // one must not drop the others) and surface genuine failures via the log.
    const settled = await Promise.allSettled(
      body.items.map((item, i) =>
        this._engageRepository.createSentReply({
          organizationId: org.id,
          projectId: resolvedProjectId,
          opportunityId: resolvedOpportunityId,
          postId: createdPostIds[i],
          inputData: {
            strategy: item.strategy,
            brandStrength: item.brandStrength,
            mentions: item.mentions,
          },
          matchedKeywords: opportunity.matchedKeywords,
        })
      )
    );
    const results: EngageSentReply[] = [];
    settled.forEach((r, i) => {
      if (r.status === 'fulfilled') {
        results.push(r.value);
      } else {
        this.logger.error(
          `batchScheduleReply: post scheduled (postId=${createdPostIds[i]}, opportunityId=${resolvedOpportunityId}, ` +
          `orgId=${org.id}) but failed to record EngageSentReply.`,
          r.reason instanceof Error ? r.reason.stack : r.reason
        );
      }
    });
    return results;
  }

  async batchSendReply(
    org: Organization,
    userId: string | undefined,
    opportunityId: string,
    body: BatchSendReplyDto
  ) {
    if ((await this.isControlled(org.id))) throw new BadRequestException('REPLY_CONTENT_REQUIRES_SINGLE_SEND');
    const claim = await this._engageRepository.claimOpportunityForReply(
        org.id,
        opportunityId,
        'REPLIED',
        body.projectId
      );
    const { opp: opportunity, priorStatus } = claim;
    const resolvedOpportunityId = claim.opportunityId ?? opportunityId;
    const resolvedProjectId = claim.projectId ?? body.projectId;

    const now = new Date().toISOString();
    const createdPostIds: string[] = [];
    try {
      await this._assertReplyPacing(
        org.id,
        resolvedProjectId,
        opportunity.platform,
        opportunity.matchedKeywords ?? [],
        body.items.map((item) => ({
          integrationId: item.integrationId,
          at: new Date(),
        }))
      );

      for (const item of body.items) {
        const created = await this._postsService.createPost(
          org.id,
          {
            type: 'now',
            source: 'engage',
            projectId: resolvedProjectId,
            tags: [],
            shortLink: false,
            date: now,
            posts: [
              {
                integration: { id: item.integrationId },
                // Replies are API-only: the extension publish-due loop has no
                // reply-target support and would post them as NEW posts.
                publishMethod: 'api',
                value: [
                  {
                    content: item.draftContent,
                    image: [],
                    delay: 0,
                    id: '',
                  } as never,
                ],
                group: '',
                settings: this._buildReplySettings(
                  opportunity.platform,
                  opportunity.externalPostId,
                opportunity.externalPostUrl
                ) as never,
              } as never,
            ],
          },
          userId
        );
        const postId = created?.[0]?.postId;
        if (!postId) throw new Error('Post creation failed');
        createdPostIds.push(postId);
      }
    } catch (err) {
      for (const postId of createdPostIds) {
        await this._engageRepository.deletePostById(postId);
      }
      await this._engageRepository.releaseOpportunityClaim(
        org.id,
        opportunityId,
        priorStatus,
        body.projectId
      );
      throw err;
    }

    // Phase 2: all X replies are LIVE. Do NOT roll back. One tracking row per
    // post (per-post keying), isolated so one transient failure doesn't drop the
    // rest. Genuine failures are logged (the reply is live but untracked).
    const settled = await Promise.allSettled(
      body.items.map((item, i) =>
        this._engageRepository
          .createSentReply({
            organizationId: org.id,
            projectId: resolvedProjectId,
            opportunityId: resolvedOpportunityId,
            postId: createdPostIds[i],
            inputData: {
              strategy: item.strategy,
              brandStrength: item.brandStrength,
              mentions: item.mentions,
            },
            matchedKeywords: opportunity.matchedKeywords,
          })
          .then(async (sentReply) => sentReply)
      )
    );
    const results: EngageSentReply[] = [];
    settled.forEach((r, i) => {
      if (r.status === 'fulfilled') {
        results.push(r.value);
      } else {
        this.logger.error(
          `batchSendReply: X reply published (postId=${createdPostIds[i]}, opportunityId=${resolvedOpportunityId}, ` +
          `orgId=${org.id}) but failed to record EngageSentReply.`,
          r.reason instanceof Error ? r.reason.stack : r.reason
        );
      }
    });
    if (results.length === 0) {
      throw new InternalServerErrorException(
        'All replies were published but no tracking records could be created. Contact support to reconcile.'
      );
    }
    return results;
  }

  async confirmManualReply(
    org: Organization,
    userId: string | undefined,
    opportunityId: string,
    body: ConfirmManualReplyDto
  ) {
    // No _assertReplyPacing gate here (unlike sendReply/scheduleReply/batch*):
    // the reply was already sent manually, outside Postiz, before this call —
    // blocking the CONFIRMATION doesn't undo an already-sent reply, it only
    // loses the tracking record. This call still counts toward future pacing
    // checks via the recorded EngageSentReply below.
    const claim = await this._engageRepository.claimOpportunityForReply(
        org.id,
        opportunityId,
        'REPLIED',
        body.projectId
      );
    const { opp, priorStatus } = claim;
    const resolvedOpportunityId = claim.opportunityId ?? opportunityId;
    const resolvedProjectId = claim.projectId ?? body.projectId;

    // The reply URL is optional for both platforms now ("I've posted it — I'll
    // add the link later"). When omitted the reply is recorded with a null
    // releaseURL and the opportunity still moves to REPLIED; the user backfills
    // the link afterwards via PATCH /sent/:id/reply-url, which is when metrics
    // tracking can begin (X needs the tweet id from the URL). The posting
    // integration is also optional: when supplied, its OAuth token drives the
    // per-account metrics sync; when omitted, only the app-only bearer can read
    // public metrics later.
    let postId: string | undefined;
    try {
      // If the user supplied the link now, hold it to the same standard as the
      // backfill path: validate format. When omitted, skip the check entirely
      // ("I'll add the link later"). A failure here is caught below and releases
      // the claim, so the opportunity isn't stuck in REPLIED.
      if (opp.platform === 'douyin' || opp.platform === 'xiaohongshu')
        throw new BadRequestException('CONFIRMED_BROWSER_REPLY_RECEIPT_REQUIRED');
      if (opp.platform === 'youtube' && !body.replyUrl?.trim())
        throw new BadRequestException('A YouTube comment link is required to confirm publication.');
      if (body.replyUrl) {
        await this._validateReplyUrl(opp.platform, body.replyUrl, opp.externalPostId);
      }
      // The reply author (handle + avatar) is recorded out of band after the
      // EngageSentReply exists — see _storeReplyAuthorInBackground below. Resolving
      // it here would make the user wait on 1–2 slow Reddit hops just to confirm a
      // reply, so the post is created without it and enriched asynchronously.
      const post =
        opp.platform === 'x'
          ? await this._engageRepository.createManualXPost({
              organizationId: org.id,
              content: body.draftContent,
              date: new Date(),
              replyUrl: body.replyUrl,
              integrationId: body.integrationId,
              projectId: resolvedProjectId,
            })
          : await this._engageRepository.createManualCommunityPost({
              organizationId: org.id,
              // The opportunity's OWN platform. Everything non-X shares this
              // path (reddit, hackernews, quora, linkedin, medium, devto), so
              // passing a constant here is what filed an HN reply as reddit.
              platform: opp.platform,
              content: body.draftContent,
              date: new Date(),
              replyUrl: body.replyUrl,
              projectId: resolvedProjectId,
            });
      postId = post.id;
    } catch (err) {
      await this._engageRepository.releaseOpportunityClaim(
        org.id,
        resolvedOpportunityId,
        priorStatus,
        resolvedProjectId
      );
      throw err;
    }

    // Engage shares the regular post quota. The manual reply path bypasses
    // PostsService.createPost, so we trigger the overage check here.
    // Fire-and-forget — billing failures must not break the user-visible flow.
    if (userId) {
      this._postOverageService
        .deductIfOverage(org.id, userId, postId, 'engage')
        .catch((err) => {
          this.logger.error(
            `confirmManualReply: deductIfOverage failed for postId=${postId}:`,
            err
          );
        });
    } else {
      this.logger.warn(
        `confirmManualReply: skipping deductIfOverage for postId=${postId} — no userId on request`
      );
    }

    try {
      const sentReply = await this._engageRepository.createSentReply({
        organizationId: org.id,
        projectId: resolvedProjectId,
        opportunityId: resolvedOpportunityId,
        postId,
        inputData: {
          strategy: body.strategy,
          brandStrength: body.brandStrength,
        },
        matchedKeywords: opp.matchedKeywords,
      });
      // Now that the reply row exists, resolve + persist its author out of band.
      // Only when a URL was supplied — without one there's nothing to look up.
      if (body.replyUrl) {
        this._storeReplyAuthorInBackground(
          org.id,
          sentReply.id,
          opp.platform,
          body.replyUrl
        );
      }
      return sentReply;
    } catch (err) {
      this.logger.error(
        `confirmManualReply: manual reply recorded (postId=${postId}, ` +
        `opportunityId=${resolvedOpportunityId}, orgId=${org.id}) but failed to record EngageSentReply.`,
        err instanceof Error ? err.stack : err
      );
      if (err instanceof HttpException) throw err;
      throw new InternalServerErrorException(
        'Reply was recorded but the tracking record could not be created. ' +
        'Contact support to reconcile.',
        { cause: err instanceof Error ? err : undefined }
      );
    }
  }

  // FORCE scan: bypass the per-unit cadence gate and scan all units now. For
  // explicit user actions (engage setup / enable) where an immediate first scan
  // is expected. Page visits use triggerDueScan (cadence-respecting) instead.
  async triggerImmediateScan(
    org: Organization,
    _keywordIds: string[] = []
  ): Promise<{ status: 'signaled' | 'started' | 'no_client' | 'error' }> {
    return this._signalScanExecutor(
      org,
      'triggerScanNow',
      'triggerImmediateScan'
    );
  }

  // DUE scan (non-force): wake the executor to scan only units whose per-unit
  // cadence is due. The page-visit trigger uses this so a frequent visitor
  // mostly no-ops at the lease layer ("check first, scan only if due").
  async triggerDueScan(
    org: Organization
  ): Promise<{ status: 'signaled' | 'started' | 'no_client' | 'error' }> {
    return this._signalScanExecutor(org, 'triggerDueScan', 'triggerDueScan');
  }

  // Signal the global scan executor; start it first (idempotent) if it isn't
  // running yet, then signal. The executor is event-driven — no interval args.
  private async _signalScanExecutor(
    org: Organization,
    signalName: 'triggerScanNow' | 'triggerDueScan',
    logLabel: string
  ): Promise<{ status: 'signaled' | 'started' | 'no_client' | 'error' }> {
    const touchEnabled =
      !this._scanConfig ||
      (await this._scanConfig.isTouchEnabled().catch(() => true));
    if (!touchEnabled) {
      this.logger.log(
        `${logLabel}: backend scan disabled (engage_touch_switch=false) — skipping signal`
      );
      return { status: 'signaled' };
    }

    const client = this._temporalService.client?.getRawClient();
    if (!client) return { status: 'no_client' };

    try {
      await client.workflow
        .getHandle(EngageService.SCAN_WORKFLOW_ID)
        .signal(signalName);
      return { status: 'signaled' };
    } catch {
      try {
        await client.workflow.start('engageScanTickerWorkflow', {
          workflowId: EngageService.SCAN_WORKFLOW_ID,
          taskQueue: 'main',
          args: [],
          workflowIdConflictPolicy: 'USE_EXISTING',
        });
        await client.workflow
          .getHandle(EngageService.SCAN_WORKFLOW_ID)
          .signal(signalName);
        return { status: 'started' };
      } catch (startErr) {
        this.logger.error(
          `${logLabel}: failed to start/signal ${EngageService.SCAN_WORKFLOW_ID} (org=${org.id})`,
          startErr
        );
        return { status: 'error' };
      }
    }
  }

  // Per-org, in-memory debounce for the scan signal so rapid multi-tab visits
  // don't spam the ticker before it has had a chance to advance the cursors (the
  // cursor cadence is the durable gate; this only smooths the signal-to-run gap).
  private readonly _lastScanSignalAt = new Map<string, number>();

  private _shouldSignalScan(orgId: string, now: number): boolean {
    const last = this._lastScanSignalAt.get(orgId) ?? 0;
    if (now - last < engageRefreshFloorMs()) return false;
    this._lastScanSignalAt.set(orgId, now);
    return true;
  }

  /**
   * Page-visit trigger for the SCAN side only (keywords / tracked / channels).
   * The frontend fires this fire-and-forget on every Engage visit; it only
   * *requests* a scan — the per-unit cadence gate (`EngageScanCursor`) decides
   * whether the scan ticker actually claims any unit. Metrics are NOT handled
   * here: they refresh purely on demand via `refreshMetricsForPosts`, driven by
   * the exact post ids the client has on screen ("no views → no update").
   *
   * Returns `nextRefreshAt` — the soonest a future visit could run a scan —
   * which the client caches so it can skip the call until then. Due-ness is
   * gate-derived: a once-a-week visitor scans immediately on entry, a brand-new
   * org (cold start, no cursors) runs its first scan, and a frequent visitor
   * mostly no-ops — all from the SAME interval gate.
   */
  async refreshOnVisit(org: Organization): Promise<{
    status: 'accepted' | 'throttled';
    coldStart: boolean;
    nextRefreshAt: string;
  }> {
    const now = Date.now();
    const [scanIntervalHours, scanPlatforms] = await Promise.all([
      this._entitlementService.getScanIntervalHours(org.id),
      this._resolveScanPlatforms(),
    ]);

    // ── Scan side: per-unit cadence gate (EngageScanCursor) ──────────────────
    // Allowlist-gated for the same reason the gate exists: a cursor no scan path
    // enumerates any more is permanently overdue, and counting it here pinned
    // `scanDue` to true on every visit — the throttle branch was unreachable.
    const scanStatus = await this._engageRepository.getOrgScanStatus(
      org.id,
      scanIntervalHours,
      scanPlatforms
    );
    // No cursors yet → never scanned → empty feed. The visit kicks the first scan.
    const coldStart = scanStatus.lastScanAt == null;
    const scanNextMs = scanStatus.nextScanAt
      ? scanStatus.nextScanAt.getTime()
      : now;
    const scanDue = scanNextMs <= now;

    // ── Kick (fire-and-forget) — never block the page ────────────────────────
    // Non-force: the executor scans only units whose per-unit cadence is due, so
    // a frequent visitor mostly no-ops at the lease layer (no wasted API calls).
    if (scanDue && this._shouldSignalScan(org.id, now)) {
      this.triggerDueScan(org).catch((err) =>
        this.logger.warn(
          `refreshOnVisit: scan trigger failed (org=${org.id}): ${
            (err as Error)?.message ?? err
          }`
        )
      );
    }

    const nextRefreshMs = Math.max(scanNextMs, now + engageRefreshFloorMs());
    return {
      status: scanDue ? 'accepted' : 'throttled',
      coldStart,
      nextRefreshAt: new Date(nextRefreshMs).toISOString(),
    };
  }

  /**
   * Event-driven metrics refresh for the posts the client is currently viewing
   * on /engage/sent. The client sends the post ids on screen (any sort / filter
   * / page — the server never guesses the set), and the server refreshes only
   * those that are PUBLISHED, inside the monitoring window, and past their
   * per-plan metrics interval (`lastMetricsFetchAt` gate). The gate is stamped
   * optimistically BEFORE the async fetch so repeat requests within the interval
   * no-op. The real X/Reddit fetch runs fire-and-forget — this returns
   * immediately with the sentReplyIds whose fetch was kicked (`accepted`, poll
   * `/sent/:id/status`) vs skipped (`throttled`). This is the ONLY metrics path
   * when periodic refresh is disabled (the default).
   */
  async refreshMetricsForPosts(
    org: Organization,
    postIds: string[]
  ): Promise<{
    accepted: string[];
    throttled: string[];
    nextRefreshAt: string;
  }> {
    const now = Date.now();
    const capped = postIds.slice(0, REFRESH_METRICS_MAX_POSTS);
    if (capped.length === 0) {
      return {
        accepted: [],
        throttled: [],
        nextRefreshAt: new Date(now + engageRefreshFloorMs()).toISOString(),
      };
    }

    const [metricsWindowDays, metricsIntervalHours] = await Promise.all([
      this._entitlementService.getMetricsWindowDays(org.id),
      this._entitlementService.getMetricsFetchIntervalHours(org.id),
    ]);
    const windowStartMs = now - metricsWindowDays * 86_400_000;
    const intervalMs = metricsIntervalHours * 3_600_000;

    const rows = await this._engageRepository.findEngageRepliesByPostIds(
      org.id,
      capped
    );

    const dueRows: typeof rows = [];
    const duePostIds: string[] = [];
    const throttled: string[] = [];
    let metricsNextMs: number | null = null;
    for (const row of rows) {
      const post = row.post;
      // Out of the monitoring window → never refreshed on demand.
      if (!post?.publishDate || post.publishDate.getTime() < windowStartMs) {
        throttled.push(row.id);
        continue;
      }
      const lastMs = post.lastMetricsFetchAt
        ? post.lastMetricsFetchAt.getTime()
        : null;
      const isDue = lastMs == null || lastMs < now - intervalMs;
      // Due rows are about to be stamped now → their next-due is now + interval.
      const nextMs = isDue ? now + intervalMs : (lastMs as number) + intervalMs;
      metricsNextMs =
        metricsNextMs == null ? nextMs : Math.min(metricsNextMs, nextMs);
      if (isDue) {
        dueRows.push(row);
        duePostIds.push(post.id);
      } else {
        throttled.push(row.id);
      }
    }

    if (duePostIds.length > 0) {
      // Stamp BEFORE the async fetch so a repeat request within the interval
      // no-ops while the fire-and-forget sync is still running.
      await this._postsService
        .markMetricsFetched(org.id, duePostIds)
        .catch(() => undefined);
      this._runMetricsSyncForReplies(dueRows).catch((err) =>
        this.logger.warn(
          `refreshMetricsForPosts: sync failed (org=${org.id}): ${
            (err as Error)?.message ?? err
          }`
        )
      );
    }

    const nextRefreshMs = Math.max(
      metricsNextMs == null ? now : metricsNextMs,
      now + engageRefreshFloorMs()
    );
    return {
      accepted: dueRows.map((r) => r.id),
      throttled,
      nextRefreshAt: new Date(nextRefreshMs).toISOString(),
    };
  }

  /**
   * Persist metrics for ONE published reply that the browser extension scraped
   * from the reply's own page (X TweetDetail / Reddit comment .json) and handed
   * back to the page. Unlike refreshMetricsForPosts (server pulls via OAuth /
   * public APIs), here the EXTENSION is the fetcher and the server only normalises
   * + stores — but the persisted shape is identical, so the list/dashboard read
   * it back exactly the same way. Returns the canonical normalized metrics so the
   * page can update the card in place without re-fetching the list.
   */
  async ingestReplyMetrics(
    org: Organization,
    sentReplyId: string,
    raw: RawReplyMetrics
  ) {
    const ctx = await this._engageRepository.getSentReplyContext(
      org.id,
      sentReplyId
    );
    if (!ctx) throw new NotFoundException('Sent reply not found');
    // The platforms whose reply carries a page the extension can read counters
    // off. Everything else (linkedin, hackernews, medium, quora) either has no
    // addressable reply or publishes no per-reply figure, so an ingest for one
    // could only be noise.
    if (!REPLY_METRICS_PLATFORMS.includes(ctx.platform)) {
      throw new BadRequestException(
        'Metrics ingest is only valid for X, Reddit or Dev.to replies'
      );
    }
    if (raw.platform !== ctx.platform) {
      throw new BadRequestException('Metrics platform mismatch for this reply');
    }
    // The reply must be a live, linked post; otherwise there is nothing whose
    // metrics these counters describe (a DRAFT/ERROR/no-URL reply was never sent).
    if (ctx.state !== 'PUBLISHED' || !ctx.releaseURL) {
      throw new BadRequestException(
        'This reply has no published post to attach metrics to'
      );
    }

    const built = buildReplyMetricsFromRaw({ ...raw, platform: ctx.platform });
    await this._engageRepository.updatePostMetrics(
      ctx.postId,
      built.impressions,
      built.analytics,
      built.trafficScore
    );
    // Stamp lastMetricsFetchAt so the demand-driven server pull treats this as
    // freshly synced and won't immediately re-fetch over the extension's data.
    // Only report the stamp to the caller if it actually persisted — otherwise
    // the client would believe the interval gate advanced when it did not and
    // suppress a needed re-fetch.
    const stampedAt = new Date();
    const stampOk = await this._postsService
      .markMetricsFetched(org.id, [ctx.postId], stampedAt)
      .then(() => true)
      .catch(() => false);

    const metrics = normalizeReplyMetrics(
      ctx.platform,
      built.analytics,
      built.impressions,
      built.trafficScore
    );
    return {
      id: sentReplyId,
      postId: ctx.postId,
      impressions: built.impressions,
      trafficScore: built.trafficScore,
      metrics,
      lastMetricsFetchAt: stampOk ? stampedAt : null,
    };
  }

  /**
   * Real, in-process X/Reddit metrics fetch for a set of replies — the event-
   * driven executor (replaces the never-registered `engageMetricsSyncWorkflow`).
   * Runs serially to bound external API concurrency (X tier-rate risk). Each
   * reply's failure is isolated; the gate was already stamped by the caller, so
   * a failure just leaves that value stale until the next visit past the interval.
   */
  private async _runMetricsSyncForReplies(
    rows: Awaited<ReturnType<EngageRepository['findEngageRepliesByPostIds']>>
  ): Promise<void> {
    const deps = this._metricsSyncDeps();
    for (const row of rows) {
      try {
        await runWithBizUsage(
          {
            organizationId: row.organizationId,
            bizCategory: BIZ_USAGE.ENGAGE_METRICS,
          },
          () => dispatchReplyMetricsSync(row, deps)
        );
      } catch (err) {
        this.logger.warn(
          `_runMetricsSyncForReplies: failed for sentReplyId=${row.id}: ${
            (err as Error).message
          }`
        );
      }
    }
  }

  async resyncEngageMetrics(
    opts: {
    orgId?: string;
    platform?: string;
    dryRun?: boolean;
    /**
     * When set, re-fetch EVERY published engage reply from the last `sinceDays`
     * days regardless of whether impressions are already set (full re-poll,
     * same selection the daily Temporal job uses). When omitted, keep the
     * legacy "fill missing" behaviour (only `impressions: null` rows).
     */
    sinceDays?: number;
    } = {}
  ): Promise<{
    found: number;
    updated: number;
    written: number;
    empty: number;
    unreachable: number;
    skipped: number;
    errors: number;
  }> {
    const { orgId, platform, dryRun = false, sinceDays } = opts;
    const pending =
      sinceDays != null
        ? await this._engageRepository.findEngageRepliesInWindow(
            sinceDays,
            orgId,
            platform
          )
        : await this._engageRepository.findPendingEngageMetrics(
            orgId,
            platform
          );
    // Count REAL outcomes from the shared sync, not attempts — so the caller can
    // tell "fetched & written" apart from "API returned nothing / WAF blocked".
    const tally = {
      written: 0,
      empty: 0,
      unreachable: 0,
      skipped: 0,
      errors: 0,
    };

    for (const reply of pending) {
      if (dryRun) continue;
      try {
        const outcome = await runWithBizUsage(
          {
            organizationId: reply.organizationId,
            bizCategory: BIZ_USAGE.ENGAGE_METRICS,
          },
          () => dispatchReplyMetricsSync(reply, this._metricsSyncDeps())
        );
        tally[outcome]++;
      } catch (err) {
        this.logger.warn(
          `resyncEngageMetrics: failed for sentReplyId=${reply.id}: ${
            (err as Error).message
          }`
        );
        tally.errors++;
      }
    }

    // `updated` retains its name but now means rows that actually got metrics.
    return { found: pending.length, updated: tally.written, ...tally };
  }

  /**
   * Admin "manual wake-up": backfill missing X integrations, then resync metrics
   * for every PUBLISHED engage reply whose impressions are still null, returning
   * a before/after per-platform stats summary. This is the request-time twin of
   * scripts/engage-sync-metrics.ts. The resync uses the exact shared logic of the
   * 24h Temporal sync, so the only new behaviour over /admin/resync-metrics is
   * the integration backfill (so X replies can actually be read) plus the stats.
   */
  async syncEngageMetricsWithStats(
    org: Organization,
    opts: { platform?: string; dryRun?: boolean; backfill?: boolean } = {}
  ) {
    const { platform, dryRun = false, backfill = true } = opts;

    const before = await this._engageRepository.getEngageMetricsStats(
      org.id,
      platform
    );

    // Backfill only matters for X — Reddit metrics never need an integration.
    const backfillResult =
      backfill && platform !== 'reddit'
        ? await this._engageRepository.backfillXReplyIntegrations(
            org.id,
            dryRun
          )
        : { found: 0, filled: 0, unresolved: 0, items: [] as Array<unknown> };

    const resync = await this.resyncEngageMetrics({
      orgId: org.id,
      platform,
      dryRun,
    });

    const after = await this._engageRepository.getEngageMetricsStats(
      org.id,
      platform
    );

    return {
      dryRun,
      backfill: backfillResult,
      resync,
      stats: { before, after },
    };
  }

  /** Sinks for the shared engage-metrics-sync module (see engage-metrics-sync.ts). */
  private _metricsSyncDeps(): MetricsSyncDeps {
    return {
      updatePostMetrics: (postId, impressions, analytics, trafficScore) =>
        this._engageRepository.updatePostMetrics(
          postId,
          impressions,
          analytics,
          trafficScore
        ),
      markAuthorReplied: (sentReplyId) =>
        this._engageRepository.markAuthorReplied(sentReplyId),
      // Shared engage X analytics read with the own-token → app-only fallback
      // chain (PostsService is the single source of truth; the scheduled Temporal
      // activity uses the same method so both behave identically).
      checkPostAnalytics: (orgId, postId, when) =>
        this._postsService.checkEngageXAnalyticsWithFallback(
          orgId,
          postId,
          when
        ),
      warn: (m) => this.logger.warn(m),
      log: (m) => this.logger.log(m),
    };
  }
}
