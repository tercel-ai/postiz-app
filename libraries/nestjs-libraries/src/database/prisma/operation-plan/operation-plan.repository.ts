import { sendTransaction } from '../../../extension/send-coordination.utils';
import { matchesPlanWindow } from './operation-plan-window';
import { PlanExecutionService } from '../../../extension/plan-execution.service';
import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { v5 as uuidv5 } from 'uuid';
import { readEngageConfigMetadata } from '../../../engage/engage-config-metadata';
import { PrismaRepository, PrismaTransaction } from '@gitroom/nestjs-libraries/database/prisma/prisma.service';
import { OperationPlan, Prisma } from '@prisma/client';
import { postTitleFromTheme } from './theme-title';
import { persistPlanDrafts } from './operation-plan-supersession';
import { stripDuplicatedTitleFromContent } from '@gitroom/nestjs-libraries/integrations/title-body-split';
import { TITLE_REQUIRED_PLATFORMS } from '@gitroom/helpers/extension/post-publish';
import { COMMUNITY_TITLE_PLATFORMS } from '@gitroom/nestjs-libraries/database/prisma/posts/settings-title';
import { redditPlanScheduleBlock } from '@gitroom/nestjs-libraries/engage/reddit-plan-readiness';
import type { ResolvedRedditTarget as ResolverRedditTarget } from './reddit-target-resolver';
import {
  clearRedditPlanSchedulePending,
  hasRedditPlanSchedulePending,
  REDDIT_PLAN_SCHEDULE_PENDING_KEY,
  REDDIT_TARGET_PENDING_KEY,
  RedditTargetPending,
} from '@gitroom/nestjs-libraries/engage/reddit-pending-target';

// Fixed namespace for deriving a materialized Post.id from a (plan, payload id)
// pair. The generation payload's ids are minted by the LLM, which only guarantees
// uniqueness WITHIN a plan — it routinely re-emits the same UUID across separate
// generations for the same project. Feeding those raw ids straight into Post.id
// let a later plan collide with an earlier plan's row and throw
// OPERATION_PLAN_POST_ID_CONFLICT. Namespacing by plan.id makes the Post.id a pure
// function of (plan.id, rawId): globally unique across plans, yet deterministic so
// re-materializing the SAME plan stays idempotent. Any fixed UUID works as the
// value, but it MUST NEVER CHANGE once in use: the derived id is part of the
// idempotency key, so altering this constant would make every already-materialized
// plan re-materialize under new ids and duplicate its posts.
const OPERATION_PLAN_POST_ID_NAMESPACE = '6f4d2b1e-9c3a-4d7e-8b2f-0a1c3e5d7f90';

// Derive the stable, globally-unique Post.id for a payload id under a given plan.
// Applied uniformly to anchor ids AND thread parentPostId references so the
// self-referential thread chain stays internally consistent.
export function deriveOperationPlanPostId(planId: string, rawId: string): string {
  return uuidv5(`${planId}:${rawId}`, OPERATION_PLAN_POST_ID_NAMESPACE);
}

type GeneratedThreadPart = {
  id: string;
  content: string;
  media?: { url: string; altText?: string | null }[] | null;
};

// Reddit-only publishing header, attached during generation by the reddit target
// resolver (resolveRedditTargets). Present only on platform==='reddit' posts that
// resolved to a valid subreddit; a reddit post WITHOUT it was dropped at
// resolution time and should never reach here. Folded into settings.subreddit so
// the Reddit provider's submit (which reads post.settings.subreddit) can publish.
// Imported rather than re-declared: a structural copy of this shape used to live
// here and silently went stale the moment the resolver grew a field, so the
// producer owns the type.
type ResolvedRedditTarget = ResolverRedditTarget;

/**
 * Dev.to tags, normalized to what the platform actually accepts: a single
 * lowercase alphanumeric token each, deduped, capped at 4 (DevToSettingsDto's
 * ArrayMaxSize — a fifth tag would fail validation and strand the post).
 *
 * `value` is the dev.to tag id, which plan generation has no way to know (the
 * lookup needs a connected integration's api-key). It is a UI-only field —
 * DevToProvider.post() sends `label` alone — but react-tag-autocomplete keys
 * selected tags by it, so the values must at least be distinct. Deliberately
 * NEGATIVE: real dev.to tag ids are positive, so a synthetic id can never be
 * mistaken for, or collide with, a real one in the editor's tag picker.
 */
/**
 * Offset `date` by a uniform-random amount in [-jitterMinutes, +jitterMinutes],
 * clamped to the SAME UTC calendar day `date` already falls on.
 *
 * The generator (see the plan-generation prompt) is only ever told a content
 * item's DATE must fall in [startAt, endAt] — nothing steers the clock time —
 * so left alone it tends to cluster on round numbers, and a plan can end up
 * firing every post at the same time of day. The clamp exists because a plan's
 * per-day pacing (reply targets, dailyTargets overrides, the UI's calendar
 * grouping) all key off the UTC calendar day; jitter crossing midnight would
 * silently move a post into a different day's bucket than the one it was
 * planned for.
 *
 * `jitterMinutes <= 0` returns `date` unchanged (0 = disabled).
 */
export function applyPublishTimeJitter(date: Date, jitterMinutes: number): Date {
  if (!(jitterMinutes > 0)) return date;
  const offsetMs = (Math.random() * 2 - 1) * jitterMinutes * 60_000;
  const dayStart = Date.UTC(
    date.getUTCFullYear(),
    date.getUTCMonth(),
    date.getUTCDate()
  );
  const dayEndExclusive = dayStart + 24 * 60 * 60 * 1000;
  const clamped = Math.min(
    Math.max(date.getTime() + offsetMs, dayStart),
    dayEndExclusive - 1
  );
  return new Date(clamped);
}

export function normalizeDevtoTags(
  raw: unknown
): { value: number; label: string }[] {
  if (!Array.isArray(raw)) return [];
  const labels = raw
    .map((t) => String(t ?? '').toLowerCase().replace(/[^a-z0-9]/g, ''))
    .filter(Boolean);
  return [...new Set(labels)]
    .slice(0, 4)
    .map((label, index) => ({ value: -(index + 1), label }));
}

type GeneratedPlatformPost = {
  id: string;
  platform: string;
  content: string;
  // Nullable (not optional) to match the generation schema — OpenAI Structured
  // Outputs requires every field present, with null for "absent".
  media?: { url: string; altText?: string | null }[] | null;
  // Ordered follow-up posts published as a native reply-chain under `content`.
  // null/empty = a single post. See the generation schema's `thread` field.
  thread?: GeneratedThreadPart[] | null;
  // Resolved Reddit target (subreddit/title/type). See ResolvedRedditTarget.
  redditTarget?: ResolvedRedditTarget | null;
  // Set INSTEAD of redditTarget when no component that ran during generation
  // could pick a community. The post is still materialized — parked, with
  // this marker in place of settings.subreddit — and the browser extension
  // finishes it later. See reddit-pending-target.ts.
  redditTargetPending?: RedditTargetPending | null;
  // Dev.to only: topic tags for its tag feeds. See normalizeDevtoTags.
  tags?: string[] | null;
};

type GeneratedContentItem = {
  contentId: string;
  utcDate: string;
  themeKey: string;
  themeTitle: string;
  platforms: GeneratedPlatformPost[];
};

type GeneratedPlanPayload = {
  campaignId?: string;
  contentItems?: GeneratedContentItem[];
  // The analyzed project's own canonical URL (aisee task.url), stamped onto
  // the payload at generation time (see operation-plan.service.ts). Used to
  // fill hackernews's link-post `url` deterministically — see
  // materializePlanPosts — rather than trusting the LLM to reproduce it.
  sourceUrl?: string | null;
};

@Injectable()
export class OperationPlanRepository {
  constructor(
    private _operationPlan: PrismaRepository<'operationPlan'>,
    private _post: PrismaRepository<'post'>,
    private _sentReply: PrismaRepository<'engageSentReply'>,
    private _keyword: PrismaRepository<'engageKeyword'>,
    private _integration?: PrismaRepository<'integration'>,
    private _planExecution?: PlanExecutionService,
    private _transaction?: PrismaTransaction
  ) {}

  latestPlanWindow(organizationId: string, projectId: string) {
    return this._operationPlan.model.operationPlan.findFirst({
      where: { organizationId, projectId },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      select: { id: true, status: true, taskId: true, platforms: true, startsAt: true, endsAt: true, updatedAt: true, errorCode: true, planPayload: true },
    });
  }

  // Both entry points read the same project/window inside SERIALIZABLE.
  // A concurrent insert forces a retry, which returns the winning row.
  create(data: Prisma.OperationPlanUncheckedCreateInput & {
    startsAt: Date; endsAt: Date; platforms: string[];
  }, sourceId?: string, retryVersion?: Date) {
    const { organizationId, projectId, startsAt, endsAt, platforms } = data;
    return sendTransaction(this._transaction!.model, async (tx) => {
      const candidates = await tx.operationPlan.findMany({
        where: { organizationId, projectId, taskId: data.taskId, startsAt },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      });
      const matching = candidates.filter(row => matchesPlanWindow(row, startsAt, endsAt, platforms));
      const existing = matching.find(row => row.status !== 'FAILED');
      if (existing) return { plan: existing, created: false };
      let retry = sourceId ? undefined : matching[0];
      if (sourceId) {
        const config = await tx.engageConfig.findUnique({
          where: { organizationId_projectId: { organizationId, projectId } },
          select: { metadata: true },
        });
        const settings = readEngageConfigMetadata(config);
        if (!settings.automationEnabled || !settings.planRenewalEnabled) return null;
        const latest = await tx.operationPlan.findFirst({
          where: { organizationId, projectId },
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        });
        if (retryVersion) {
          const payload = latest?.planPayload as { renewedFrom?: string } | null;
          if (!latest || latest.status !== 'FAILED' || payload?.renewedFrom !== sourceId ||
              latest.updatedAt.getTime() !== retryVersion.getTime()) return null;
          retry = latest;
        } else if (latest?.id !== sourceId || latest.status !== 'READY') {
          return null;
        }
      }
      if (retry) {
        const retryPayload = retry.planPayload as { renewedFrom?: string; renewalAttempts?: number };
        const plan = await tx.operationPlan.update({
          where: { id: retry.id, status: 'FAILED', updatedAt: retry.updatedAt },
          data: {
            taskId: data.taskId,
            sourceTaskVersion: data.sourceTaskVersion,
            sourceResultHash: data.sourceResultHash,
            startsAt,
            endsAt,
            platforms,
            status: 'GENERATING',
            errorCode: null,
            errorMessage: null,
            planPayload: {
              ...(data.planPayload as Prisma.InputJsonObject),
              ...(retryPayload?.renewedFrom && {
                renewedFrom: retryPayload.renewedFrom,
                renewalAttempts: (retryPayload.renewalAttempts ?? 1) + 1,
              }),
            },
          },
        });
        return { plan, created: true };
      }
      const plan = await tx.operationPlan.create({
        data: sourceId
          ? { ...data, id: uuidv5('brand-plan-renewal:' + sourceId, uuidv5.URL) }
          : data,
      });
      return { plan, created: true };
    }, { backoffOnConflict: true });
  }

  async retryFailedBilling(plan: OperationPlan) {
    await this._operationPlan.model.operationPlan.updateMany({
      where: { id: plan.id, status: 'BILLING_FAILED', updatedAt: plan.updatedAt },
      data: {
        status: 'BILLING_PENDING',
        errorCode: null,
        errorMessage: null,
        planPayload: {
          ...(plan.planPayload as Prisma.InputJsonObject),
          billingStartedAt: new Date().toISOString(),
        },
      },
    });
    return this.getById(plan.id, plan.organizationId);
  }

  async getById(id: string, organizationId: string) {
    const plan = await this._operationPlan.model.operationPlan.findFirst({
      where: { id, organizationId },
    });
    if (!plan) {
      throw new NotFoundException('Operation plan not found');
    }
    return plan;
  }

  // A task may own multiple plans (one per distinct parameter set), so this
  // returns ALL of them; the service picks the one whose parameters match the
  // request (idempotent reuse) or falls through to create a brand-new plan.
  findManyByTaskId(organizationId: string, taskId: string) {
    return this._operationPlan.model.operationPlan.findMany({
      where: { organizationId, taskId },
    });
  }

  findBillingPending(limit = 50) {
    return this._operationPlan.model.operationPlan.findMany({
      where: { status: 'BILLING_PENDING' },
      orderBy: { updatedAt: 'asc' },
      take: limit,
    });
  }

  // GENERATING rows whose background generation appears stuck — untouched for
  // longer than `olderThanMs` (a crashed/interrupted worker never advanced them
  // past the stub). Mirrors findBillingPending so the generation sweeper can
  // re-drive them idempotently. `updatedAt` is the freshness signal: it is set
  // on creation, refreshed by heartbeats and fenced on completion.
  findStuckGenerating(olderThanMs: number, limit = 20) {
    const threshold = new Date(Date.now() - olderThanMs);
    return this._operationPlan.model.operationPlan.findMany({
      where: { status: 'GENERATING', updatedAt: { lt: threshold } },
      orderBy: { updatedAt: 'asc' },
      take: limit,
    });
  }

  // READY rows whose materialization may not have finished — the status write
  // and _materializePlanPosts (create -> align -> auto-commit) are separate
  // awaits with no transaction spanning them, so a crash anywhere in that
  // sequence can leave a plan permanently READY with no Posts, or with Posts
  // that never got aligned/committed. Mirrors findStuckGenerating /
  // findBillingPending so the materialization sweeper can re-drive them.
  //
  // Bounded on BOTH ends, unlike the other two `findStuck*` queries: a plan
  // that materialized and committed successfully never touches `updatedAt`
  // again, so an unbounded upper end would let the sweep's `orderBy asc, take
  // limit` fill up forever with old, perfectly-fine plans — starving out
  // genuinely-recent stuck ones once the org has more than `limit` READY
  // plans older than `olderThanMs`. `maxAgeMs` caps how far back automatic
  // retry reaches; anything older is not un-recoverable, it just falls back
  // to the existing manual paths (toggling Automation, an explicit `commit`,
  // or the same-params create() retry) rather than being polled forever.
  findStaleReadyPlans(olderThanMs: number, maxAgeMs: number, limit = 20) {
    const now = Date.now();
    return this._operationPlan.model.operationPlan.findMany({
      where: {
        status: 'READY',
        updatedAt: { lt: new Date(now - olderThanMs), gt: new Date(now - maxAgeMs) },
      },
      orderBy: { updatedAt: 'asc' },
      take: limit,
    });
  }

  /** Retry already resolved roots independently of the plan generation age. */
  findPendingRedditPlanSchedule(limit: number) {
    return this._post.model.post.findMany({
      where: {
        state: 'DRAFT', providerIdentifier: 'reddit', deletedAt: null, parentPostId: null,
        projectId: { not: null }, releaseId: null, releaseURL: null, claimedAt: null, sendIntentId: null,
        operationPlan: { status: 'READY' },
        settings: { contains: `"${REDDIT_PLAN_SCHEDULE_PENDING_KEY}":true` },
      },
      select: { id: true, organizationId: true, projectId: true, operationPlanId: true, settings: true },
      orderBy: [{ updatedAt: 'asc' }, { id: 'asc' }],
      take: limit,
    });
  }

  settleRedditPlanSchedule(
    draft: { id: string; organizationId: string; settings: string },
    retry: boolean
  ) {
    return this._post.model.post.updateMany({
      where: { id: draft.id, organizationId: draft.organizationId, settings: draft.settings,
        state: 'DRAFT', providerIdentifier: 'reddit', deletedAt: null, sendIntentId: null },
      data: retry ? { updatedAt: new Date() } : { settings: clearRedditPlanSchedulePending(draft.settings) },
    });
  }

  // Only drafts admission can act on indicate interrupted auto-commit.
  async countDraftPostsForPlan(planId: string) {
    const roots = await this._post.model.post.findMany({
      where: { operationPlanId: planId, deletedAt: null, state: 'DRAFT', parentPostId: null },
      select: { providerIdentifier: true, settings: true },
    });
    return roots.filter(root => !redditPlanScheduleBlock(root) &&
      !(root.providerIdentifier === 'reddit' && hasRedditPlanSchedulePending(root.settings))).length;
  }

  // Tombstones are also materialization evidence. A superseded plan whose
  // drafts were all retired must not be treated as an unfinished creation.
  countPostsForPlan(planId: string) {
    return this._post.model.post.count({
      where: { operationPlanId: planId },
    });
  }

  // The timestamp fences both worker recovery and long-running model calls.
  async claimStage(id: string, status: 'GENERATING' | 'BILLING_PENDING', version: Date) {
    const updatedAt = new Date(Math.max(Date.now(), version.getTime() + 1));
    const result = await this._operationPlan.model.operationPlan.updateMany({
      where: { id, status, updatedAt: version },
      data: { updatedAt },
    });
    return result.count === 1 ? updatedAt : null;
  }

  updateStatus(
    id: string,
    data: {
      status: 'BILLING_PENDING' | 'READY' | 'BILLING_FAILED' | 'FAILED';
      billingTransactionId?: string | null;
      creditAmount?: string | null;
      errorCode?: string | null;
      errorMessage?: string | null;
    },
    version: Date
  ) {
    return this._operationPlan.model.operationPlan.update({
      where: {
        id,
        status: data.status === 'FAILED' ? 'GENERATING' : 'BILLING_PENDING',
        updatedAt: version,
      },
      data,
    });
  }

  // Write the generated artifacts onto the existing GENERATING stub row and
  // advance it to BILLING_PENDING in one update — the background job persisted a
  // placeholder with the selected inputs to return an id immediately, and
  // this fills it in once generation finishes. Distinct from updateStatus, which
  // only touches billing/status columns and never the (large) JSON payloads.
  completeGeneration(
    id: string,
    fields: {
      planPayload: Prisma.InputJsonValue;
      data: Prisma.InputJsonValue;
      status: 'BILLING_PENDING';
    },
    generationVersion: Date
  ) {
    return this._operationPlan.model.operationPlan.update({
      where: { id, status: 'GENERATING', updatedAt: generationVersion },
      data: {
        planPayload: fields.planPayload,
        data: fields.data,
        status: fields.status,
      },
    });
  }

  async getConnectedPlatforms(organizationId: string): Promise<string[]> {
    if (!this._integration) return [];
    const rows = await this._integration.model.integration.findMany({
      where: { organizationId, disabled: false, deletedAt: null },
      select: { providerIdentifier: true },
    });
    return [...new Set(rows.map((row) => row.providerIdentifier))];
  }

  // The project's currently-active plan, if any (project-scoped-post-engage-
  // design.md §3.4/§6: "today's target" is read from the active — status
  // READY, startsAt <= now <= endsAt — plan; a project with no active plan
  // simply has no daily target"). `now` is caller-supplied (not Date.now())
  // so callers stay testable without mocking the clock.
  getActivePlan(organizationId: string, projectId: string, now: Date) {
    return this._operationPlan.model.operationPlan.findFirst({
      where: {
        organizationId,
        projectId,
        status: 'READY',
        startsAt: { lte: now },
        endsAt: { gte: now },
      },
      orderBy: { createdAt: 'desc' },
    });
  }

  getPostsForPlan(operationPlanId: string, organizationId: string) {
    return this._post.model.post.findMany({
      where: { operationPlanId, organizationId, deletedAt: null },
      orderBy: { publishDate: 'asc' },
      select: {
        id: true,
        title: true,
        content: true,
        image: true,
        publishDate: true,
        publishMethod: true,
        state: true,
        releaseId: true,
        releaseURL: true,
        group: true,
        settings: true,
        // Thread parts share the anchor's group but carry a parentPostId chain;
        // exposing it lets the overview nest a thread instead of listing its
        // parts as separate top-level posts. null = a standalone/anchor post.
        parentPostId: true,
        integrationId: true,
        providerIdentifier: true,
        routeRevision: true,
        contentRevision: true,
        sendTarget: true,
        sendBlockCode: true,
        executionProtocol: true,
        integration: {
          select: {
            id: true,
            providerIdentifier: true,
            name: true,
            picture: true,
          },
        },
      },
    });
  }

  // Sent replies attributed to the plan's project within its date range —
  // the raw material for the per-day/per-platform/per-keyword pacing breakdown.
  // Selects publishDate (day bucket) + matchedKeywords + the opportunity's
  // platform (so pacing splits per platform); the caller buckets in JS (matches
  // this codebase's existing day-bucketing convention, e.g.
  // EngageRepository.getDashboardRepliesTrend — no raw-SQL unnest here).
  getSentRepliesInRange(
    organizationId: string,
    projectId: string,
    startDate: Date,
    endDate: Date
  ) {
    return this._sentReply.model.engageSentReply.findMany({
      where: {
        organizationId,
        projectId,
        // PUBLISHED only: the extension flow keeps a sent-reply row for its saved
        // DRAFT (upsertDraft) and a failed publish leaves ERROR — neither is an
        // "actual" reply for pacing, and QUEUE (scheduled, future) isn't sent yet.
        post: {
          publishDate: { gte: startDate, lte: endDate },
          state: 'PUBLISHED',
        },
      },
      select: {
        matchedKeywords: true,
        post: { select: { publishDate: true } },
        opportunity: { select: { platform: true } },
      },
    });
  }

  resolveKeywordTexts(keywordIds: string[]) {
    if (!keywordIds.length) {
      return Promise.resolve([]);
    }
    return this._keyword.model.engageKeyword.findMany({
      where: { id: { in: keywordIds } },
      select: { id: true, keyword: true },
    });
  }

  /**
   * @param jitterMinutes ± minutes of random offset applied once per content
   *   item (see applyPublishTimeJitter) — 0 (default) reproduces the exact
   *   pre-jitter behaviour, so existing/test callers that omit it are
   *   unaffected.
   */
  async materializePlanPosts(
    plan: OperationPlan,
    planPayload: unknown,
    jitterMinutes = 0
  ) {
    const payload = planPayload as GeneratedPlanPayload | null;
    const contentItems = Array.isArray(payload?.contentItems) ? payload!.contentItems : [];
    const sourceUrl =
      typeof payload?.sourceUrl === 'string' && payload.sourceUrl.trim()
        ? payload.sourceUrl.trim()
        : null;
    // One jittered Date per content ITEM, not per chain node: every node of a
    // thread (anchor + parts) reads the same item.utcDate today, and jittering
    // per-node would scatter one thread's segments across different moments
    // instead of keeping them anchored together (segment-to-segment pacing is a
    // separate, later mechanism — segmentGapSeconds at publish time).
    const jitteredDateByItem = new WeakMap<object, Date>();
    const jitteredPublishDate = (item: { utcDate: string }): Date => {
      const cached = jitteredDateByItem.get(item);
      if (cached) return cached;
      const jittered = applyPublishTimeJitter(new Date(item.utcDate), jitterMinutes);
      jitteredDateByItem.set(item, jittered);
      return jittered;
    };
    // Expand every platform post into a chain: the anchor (parentPostId=null)
    // followed by its thread parts, each linked to the PREVIOUS node's id. This
    // mirrors the main editor (createOrUpdatePost) and is exactly what the
    // publisher walks — getPostsRecursively follows childrenPost[0] down the
    // chain, so a star (all parts pointing at the anchor) would drop every part
    // after the first. Ids come from the payload (stable across re-runs), so the
    // createMany stays idempotent. The anchor is emitted before its children, so
    // the self-referencing FK is satisfied within the single INSERT.
    // Namespace every payload id by this plan so the resulting Post.id is globally
    // unique (no cross-plan collision from an LLM-reused UUID) yet deterministic
    // (same plan re-materialize → same ids → idempotent). Applied to BOTH the node
    // id and the parentPostId reference so the thread chain's FK stays consistent.
    const deriveId = (rawId: string) => deriveOperationPlanPostId(plan.id, rawId);
    const materializedPosts = contentItems.flatMap((item) =>
      item.platforms.flatMap((post) => {
        const chain = [
          { id: deriveId(post.id), content: post.content, media: post.media, parentPostId: null as string | null },
          ...(post.thread ?? []).map((part, index, parts) => ({
            id: deriveId(part.id),
            content: part.content,
            media: part.media,
            parentPostId: index === 0 ? deriveId(post.id) : deriveId(parts[index - 1].id),
          })),
        ];
        // The resolved Reddit target rides on every node of the chain (anchor +
        // thread parts share one subreddit) so each materialized Reddit Post row
        // is independently valid against the settings DTO.
        return chain.map((node) => ({
          item,
          platform: post.platform,
          node,
          redditTarget: post.redditTarget ?? null,
          // Rides the whole chain for the same reason redditTarget does: a
          // thread's parts share one community, so they must be parked and
          // resolved together.
          redditTargetPending: post.redditTargetPending ?? null,
          devtoTags: normalizeDevtoTags(post.tags),
        }));
      })
    );
    if (!materializedPosts.length) {
      return { count: 0 };
    }

    const postIds = [...new Set(materializedPosts.map(({ node }) => node.id))];
    const existingPosts = await this._post.model.post.findMany({
      where: { id: { in: postIds } },
      select: { id: true, organizationId: true, operationPlanId: true },
    });
    const existingById = new Map(existingPosts.map((post) => [post.id, post]));
    const conflictingPost = existingPosts.find((post) =>
      post.organizationId !== plan.organizationId || post.operationPlanId !== plan.id
    );
    if (conflictingPost) {
      throw new ConflictException({
        code: 'OPERATION_PLAN_POST_ID_CONFLICT',
        postId: conflictingPost.id,
      });
    }

    const postsToCreate = materializedPosts
      .filter(({ node }) => !existingById.has(node.id))
      // A Reddit post needs EITHER a resolved target or a parked marker. Having
      // neither is a resolver contract violation (or a legacy payload generated
      // before this feature), so drop it rather than persist a Reddit draft that
      // would throw at submit on `undefined.subreddit`.
      //
      // A PARKED post is deliberately kept. It is equally unpublishable right
      // now, but it is unpublishable in a way the system knows about and can
      // finish — the marker keeps it out of the publish queue (see
      // settingsHavePendingRedditTarget) until the extension fills the community
      // in. Dropping it instead is what used to make a plan silently lose its
      // Reddit half whenever this server could not reach reddit.com.
      .filter(
        ({ platform, redditTarget, redditTargetPending }) =>
          platform !== 'reddit' || !!redditTarget || !!redditTargetPending
      )
      .map(({ item, platform, node, redditTarget, redditTargetPending, devtoTags }) => {
        // integrationId is intentionally left null at generation time: publishing
        // is by platform (the plugin reads settings.__type), and binding a
        // specific account is deferred to schedule time — same as
        // publishMethod. This avoids silently locking a plan post to whichever
        // integration happened to exist (or be oldest) when the plan was
        // generated, letting the user pick the account when they schedule.
        const resolvedPlatform = platform;
        const title = postTitleFromTheme(item.themeTitle);
        // On title-submitting platforms (reddit/hackernews/medium/devto) the
        // title is published from Post.title, so a headline the model repeated
        // as the content's first line would show up twice on the platform.
        // Strip the duplicate from the ANCHOR only (thread parts never carry
        // the title); other platforms keep content verbatim — their first line
        // is real copy, not a separate field.
        const content =
          node.parentPostId === null &&
          (TITLE_REQUIRED_PLATFORMS as readonly string[]).includes(platform)
            ? stripDuplicatedTitleFromContent(title, node.content)
            : node.content;
        return {
          id: node.id,
          // parentPostId chains thread parts to the anchor; null on the anchor.
          parentPostId: node.parentPostId,
          state: 'DRAFT' as const,
          publishDate: jitteredPublishDate(item),
          organizationId: plan.organizationId,
          integrationId: null,
          accountSelectionMode: 'INHERIT',
          accountResolution: 'DRAFT',
          // No bound account at generation time (see comment above), so this is
          // the only record of the post's platform until schedule time binds an
          // integration — mirrors settings.__type below.
          providerIdentifier: resolvedPlatform,
          content,
          delay: 0,
          // group must be per-platform: a single contentItem fans out into
          // multiple platforms (item.platforms), and getPostsByGroup filters by
          // `group` alone (no platform/integration predicate) while reading the
          // integration/settings header from posts[0]. A group shared across
          // platforms therefore mixes e.g. an X anchor with Reddit thread parts.
          // Scoping the group by platform restores the vanilla invariant "one
          // group = one channel's post + its thread chain". Still deterministic
          // (plan.id + contentId + platform), so re-materialize stays idempotent.
          group: `${plan.id}:${item.contentId}:${resolvedPlatform}`,
          // Boundary guard: strip any week label the model leaked into themeTitle
          // so the published post title (Reddit/Hashnode/blog channels submit this
          // verbatim) stays clean even though the prompt asks for a clean title.
          title,
          description: null,
          settings: JSON.stringify({
            // Generation keeps the canonical platform. Enqueue resolves the actor.
            __type: resolvedPlatform,
            campaignId: payload?.campaignId ?? plan.campaignId,
            contentId: item.contentId,
            themeKey: item.themeKey,
            // Title-required, non-community platforms (devto/hackernews/medium/…)
            // read their headline from settings.title, NOT Post.title (see
            // titleFromSettings) — the same place the normal post editor writes
            // it via each platform's *SettingsDto.title. Without this, a
            // plan-generated draft carried the title ONLY on Post.title: the
            // calendar/list view (which reads Post.title) showed it fine, but
            // the editor's per-platform settings form (which reads settings.*)
            // rendered an empty title field, and re-saving from there could
            // wipe the title (createOrUpdatePost derives Post.title FROM
            // settings.title). Reddit/lemmy are excluded — their title nests
            // under settings.subreddit[].value.title, set below instead.
            ...((TITLE_REQUIRED_PLATFORMS as readonly string[]).includes(platform) &&
            !COMMUNITY_TITLE_PLATFORMS.includes(platform)
              ? { title }
              : {}),
            // Reddit needs a real publishing header: the submit call reads
            // settings.subreddit[].value.{subreddit,title,type}. Shaped to
            // RedditSettingsDto (a one-element array; url/flair omitted — only
            // validated for type='link'/is_flair_required, both false here).
            //
            // flairLabel rides alongside as a plain string rather than filling
            // the DTO's `flair` field, which is {id,name} and feeds the OAuth
            // provider's `flair_id`: a label is not an id, and putting one there
            // would make the API path submit a bogus flair_id. The executor that
            // CAN see the real options resolves it instead.
            ...(platform === 'reddit' && redditTarget
              ? {
                  subreddit: [
                    {
                      value: {
                        subreddit: redditTarget.subreddit,
                        title: redditTarget.title,
                        type: redditTarget.type,
                        is_flair_required: redditTarget.is_flair_required,
                        ...(redditTarget.flairLabel
                          ? { flairLabel: redditTarget.flairLabel }
                          : {}),
                        // Rides alongside flairLabel for the same reason: the
                        // DTO's `is_flair_required` makes `flair` conditionally
                        // required and nothing here can supply a flair id, so
                        // the OBSERVED requirement needs its own carrier.
                        ...(redditTarget.flairRequired
                          ? { flairRequired: true }
                          : {}),
                      },
                    },
                  ],
                }
              : {}),
            // A parked post may have a verified community awaiting flair.
            // This marker is what the extension's resolver looks for, and what
            // keeps the post out of the extension publish queue in the meantime
            // (PostsRepository.extensionRoutedWhere matches it as a substring,
            // which is why the key is a shared constant rather than a literal).
            ...(platform === 'reddit' && redditTargetPending
              ? { [REDDIT_TARGET_PENDING_KEY]: redditTargetPending }
              : {}),
            // Dev.to's tag feeds are its distribution, so a generated article
            // ships with tags. Shaped to DevToSettingsDto.tags — the provider's
            // post() sends `label` only. Omitted entirely when the model
            // returned none, so an untagged post still validates.
            ...(platform === 'devto' && devtoTags.length
              ? { tags: devtoTags }
              : {}),
            // Hacker News link post: the project's own canonical URL (resolved
            // from the plan's projectId at generation time — see sourceUrl
            // above), the same "Show HN"-style link every generated HN post
            // should point at. Shaped to HackernewsSettingsDto.url. Omitted
            // when the source task carried no URL, leaving a plain text post.
            ...(platform === 'hackernews' && sourceUrl ? { url: sourceUrl } : {}),
          }),
          image: JSON.stringify(node.media ?? []),
          source: 'calendar',
          projectId: plan.projectId,
          operationPlanId: plan.id,
        };
      });

    return this._planExecution
      ? this._planExecution.materialize(plan.organizationId, plan.id, postsToCreate)
      : persistPlanDrafts({
        operationPlan: this._operationPlan.model.operationPlan,
        post: this._post.model.post,
      }, plan, postsToCreate);
  }
}
