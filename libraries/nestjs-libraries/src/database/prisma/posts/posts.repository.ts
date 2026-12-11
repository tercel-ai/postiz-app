import { assertLocalVideosAvailableIn } from '../../../extension/local-video-release';
import { readPublishNowRequestedAt, withPublishNowRequestedAt, sortPublishDispatchRows } from '../../../extension/send-dispatch';
import { SendModeService } from '../../../extension/send-mode.service';
import { BadRequestException, ConflictException, ForbiddenException } from '@nestjs/common';
import { isLegacyExecution, legacyExecutionWhere } from '../../../extension/legacy-execution';
import { PrismaRepository, PrismaTransaction } from '@gitroom/nestjs-libraries/database/prisma/prisma.service';
import { hasLocalOpfsMedia, sendHash, sendTransaction } from '../../../extension/send-coordination.utils';
import { Injectable, ServiceUnavailableException } from '@nestjs/common';
import { Post as PostBody } from '@gitroom/nestjs-libraries/dtos/posts/create.post.dto';
import { APPROVED_SUBMIT_FOR_ORDER, Post, Prisma, PublishMethod, State } from '@prisma/client';
import { GetPostsDto } from '@gitroom/nestjs-libraries/dtos/posts/get.posts.dto';
import { PostSource } from '@gitroom/nestjs-libraries/dtos/posts/post-source';
import { GetPostsListDto } from '@gitroom/nestjs-libraries/dtos/posts/get.posts-list.dto';
import { LocatePostInListDto } from '@gitroom/nestjs-libraries/dtos/posts/locate.post-in-list.dto';
import { titleFromSettings } from '@gitroom/nestjs-libraries/database/prisma/posts/settings-title';
import { clearRedditPlanSchedulePending, hasRedditPlanSchedulePending, REDDIT_TARGET_PENDING_KEY } from '@gitroom/nestjs-libraries/engage/reddit-pending-target';
import { prepareRedditPlanEdit, redditPlanScheduleBlock, stageLegacyRedditFlairIn, legacyRedditFlairNeedsResolution } from '@gitroom/nestjs-libraries/engage/reddit-plan-readiness';
import dayjs from 'dayjs';
import isoWeek from 'dayjs/plugin/isoWeek';
import weekOfYear from 'dayjs/plugin/weekOfYear';
import isSameOrAfter from 'dayjs/plugin/isSameOrAfter';
import isSameOrBefore from 'dayjs/plugin/isSameOrBefore';
import utc from 'dayjs/plugin/utc';
import timezone from 'dayjs/plugin/timezone';
import { v4 as uuidv4 } from 'uuid';
import { parseDate } from '@gitroom/helpers/utils/date.utils';
import { CreateTagDto } from '@gitroom/nestjs-libraries/dtos/posts/create.tag.dto';

dayjs.extend(isoWeek);
dayjs.extend(weekOfYear);
dayjs.extend(isSameOrAfter);
dayjs.extend(isSameOrBefore);
dayjs.extend(utc);
dayjs.extend(timezone);

function diagnosticErrorPostsWhere(since: Date | null): Prisma.PostWhereInput {
  return {
    state: 'ERROR',
    deletedAt: null,
    // No errorAt column exists; updatedAt is the available state-change proxy.
    ...(since ? { updatedAt: { gte: since } } : {}),
  };
}

function displayToUnit(display: 'day' | 'week' | 'month'): 'day' | 'isoWeek' | 'month' {
  if (display === 'day') return 'day';
  if (display === 'week') return 'isoWeek';
  return 'month';
}

/**
 * Build the `Post.operationPlanId` clause shared by `getPosts`, `getPostsList`
 * and `locatePostInList` — the three must stay byte-identical or the page index
 * `locatePostInList` computes stops matching `/posts/list`.
 *
 * An explicit `operationPlanId` wins; otherwise `hasOperationPlan` acts as a
 * presence filter (`true` → belongs to some plan, `false` → belongs to none).
 * Omitting both returns plan and non-plan posts alike (legacy behavior).
 */
function operationPlanWhere(query: {
  operationPlanId?: string;
  hasOperationPlan?: boolean;
}): { operationPlanId?: Prisma.StringNullableFilter | string | null } {
  if (query.operationPlanId) {
    return { operationPlanId: query.operationPlanId };
  }
  if (query.hasOperationPlan === true) {
    return { operationPlanId: { not: null } };
  }
  if (query.hasOperationPlan === false) {
    return { operationPlanId: null };
  }
  return {};
}

/**
 * Build the reference-post clauses shared by `getPosts`, `getPostsList` and
 * `locatePostInList` — like `operationPlanWhere` above, the three must stay
 * identical or the page index `locatePostInList` computes stops matching
 * `/posts/list`.
 *
 * A reference-post is one produced by `POST /engage/opportunities/:id/
 * generate-post` (docs/engage/reference-post-generation.md §4). It has no
 * `source` of its own — by design it stays `'calendar'` so it behaves like any
 * other calendar post everywhere (§4.1) — so the marker is the
 * `referenceOpportunityId` column, plus a `source != 'engage'` guard: §4.4
 * plans to backfill that same column onto engage REPLY posts, and a reply is
 * not a reference-post. An explicit `referenceOpportunityId` wins and is left
 * unguarded: asking for one opportunity's posts by id means every post that
 * traces back to it, reply included.
 *
 * Returned as a clause ARRAY for the caller's `AND`, never as top-level `where`
 * keys: `source` is already a top-level key here (`query.source`) and
 * `getPosts` already owns a top-level `OR`, so spreading these in would
 * silently overwrite one filter with the other.
 *
 * Known limitation (accepted — schema.prisma `Post.referenceOpportunityId`,
 * §4.2): the column is `onDelete: SetNull` and `EngageOpportunity` rows are
 * hard-deleted, so a post whose source opportunity is gone stops matching
 * `isReferencePost=true`. The durable copy lives in
 * `settings.referenceOpportunity`, which is a String column and not a query
 * key.
 */
function referencePostWhere(query: {
  referenceOpportunityId?: string;
  isReferencePost?: boolean;
}): Prisma.PostWhereInput[] {
  if (query.referenceOpportunityId) {
    return [{ referenceOpportunityId: query.referenceOpportunityId }];
  }
  if (query.isReferencePost === true) {
    return [
      { referenceOpportunityId: { not: null } },
      { source: { not: 'engage' } },
    ];
  }
  if (query.isReferencePost === false) {
    return [{ OR: [{ referenceOpportunityId: null }, { source: 'engage' }] }];
  }
  return [];
}

/**
 * Flatten a stored `Post.analytics` value (an AnalyticsData[] of
 * `{ label, data: [{ total, date }] }`) into a plain `{ label: number }` map,
 * taking each metric's latest `total`. Returns null when there is no analytics
 * payload. Used by the admin list to expose metrics as key/value pairs without
 * making callers walk the nested array. Example outputs:
 *   Reddit → { score: 1, comments: 0 }
 *   X      → { Impressions: 100, Likes: 2, Retweets: 0, Replies: 1, ... }
 */
function flattenAnalytics(analytics: unknown): Record<string, number> | null {
  if (!Array.isArray(analytics)) return null;
  const out: Record<string, number> = {};
  for (const entry of analytics as Array<{
    label?: unknown;
    data?: Array<{ total?: string | number }>;
  }>) {
    if (!entry || typeof entry.label !== 'string') continue;
    const data = Array.isArray(entry.data) ? entry.data : [];
    const last = data[data.length - 1];
    const n = Number(last?.total);
    out[entry.label] = Number.isFinite(n) ? n : 0;
  }
  return out;
}

@Injectable()
export class PostsRepository {
  constructor(
    private _post: PrismaRepository<'post'>,
    private _popularPosts: PrismaRepository<'popularPosts'>,
    private _comments: PrismaRepository<'comments'>,
    private _tags: PrismaRepository<'tags'>,
    private _tagsPosts: PrismaRepository<'tagsPosts'>,
    private _errors: PrismaRepository<'errors'>,
    private _tx?: PrismaTransaction,
    private _sendModes?: SendModeService
  ) { }

  searchForMissingThreeHoursPosts() {
    return this._post.model.post.findMany({
      where: {
        integration: {
          refreshNeeded: false,
          inBetweenSteps: false,
          disabled: false,
        },
        OR: [
          // Normal case: posts due within ±2 hours
          {
            publishDate: {
              gte: dayjs.utc().subtract(2, 'hour').toDate(),
              lt: dayjs.utc().add(2, 'hour').toDate(),
            },
          },
          // Recurring posts stuck in the past (initial workflow failed or
          // server restarted).  These need to be picked up so their
          // publishDate can be advanced and the next cycle scheduled.
          {
            intervalInDays: { not: null },
            sourcePostId: null,
            publishDate: {
              lt: dayjs.utc().subtract(2, 'hour').toDate(),
            },
          },
          // Non-recurring posts stuck in the past (orchestrator was down >2h).
          // Recovery window: up to 7 days back.  Posts older than that are
          // swept to ERROR by markStaleQueuePostsAsError.
          {
            intervalInDays: null,
            sourcePostId: null,
            publishDate: {
              gte: dayjs.utc().subtract(7, 'day').toDate(),
              lt: dayjs.utc().subtract(2, 'hour').toDate(),
            },
          },
        ],
        state: 'QUEUE',
        deletedAt: null,
        parentPostId: null,
      },
      select: {
        id: true,
        organizationId: true,
        integration: {
          select: {
            providerIdentifier: true,
          },
        },
        publishDate: true,
      },
    });
  }

  getOldPosts(orgId: string, date: string) {
    return this._post.model.post.findMany({
      where: {
        integration: {
          refreshNeeded: false,
          inBetweenSteps: false,
          disabled: false,
        },
        organizationId: orgId,
        publishDate: {
          lte: dayjs(date).toDate(),
        },
        deletedAt: null,
        parentPostId: null,
      },
      orderBy: {
        publishDate: 'desc',
      },
      select: {
        id: true,
        content: true,
        publishDate: true,
        releaseURL: true,
        state: true,
        integration: {
          select: {
            id: true,
            name: true,
            providerIdentifier: true,
            picture: true,
            type: true,
          },
        },
      },
    });
  }

  async getPostByIdForAdmin(id: string) {
    const post = await this._post.model.post.findUnique({
      where: { id, deletedAt: null },
      select: {
        id: true,
        content: true,
        image: true,
        publishDate: true,
        createdAt: true,
        updatedAt: true,
        releaseURL: true,
        releaseId: true,
        state: true,
        error: true,
        group: true,
        delay: true,
        intervalInDays: true,
        organizationId: true,
        providerIdentifier: true,
        publishMethod: true,
        source: true,
        impressions: true,
        trafficScore: true,
        analytics: true,
        tags: { select: { tag: true } },
        integration: {
          select: {
            id: true,
            providerIdentifier: true,
            name: true,
            picture: true,
          },
        },
        organization: {
          select: { id: true, name: true },
        },
        childrenPost: {
          where: { deletedAt: null },
          select: {
            id: true,
            content: true,
            image: true,
            delay: true,
          },
        },
      },
    });
    if (!post) return post;
    // Same flattening as the admin list: expose metrics as a { label: value }
    // map alongside the raw `analytics` array. See flattenAnalytics.
    return { ...post, metrics: flattenAnalytics(post.analytics) };
  }

  async getAllPostsList(
    query: GetPostsListDto & {
      organizationId?: string | string[];
      publishMethod?: PublishMethod[];
    }
  ) {
    const skip = (query.page - 1) * query.pageSize;
    const where = {
      deletedAt: null,
      parentPostId: null,
      ...(query.organizationId
        ? { organizationId: Array.isArray(query.organizationId) ? { in: query.organizationId } : query.organizationId }
        : {}),
      ...(query.state
        ? {
            OR: [
              { state: query.state, intervalInDays: null },
              { intervalInDays: { not: null } },
            ],
          }
        : {}),
      ...(query.integrationId?.length
        ? { integrationId: { in: query.integrationId } }
        : {}),
      // Filter on the persisted Post.providerIdentifier column, NOT the
      // integration relation: it needs no join, and it also matches accountless
      // rows (extension-published operation-plan posts with integrationId null),
      // which a relation filter silently excludes.
      ...(query.channel?.length
        ? { providerIdentifier: { in: query.channel } }
        : {}),
      ...(query.publishMethod?.length
        ? { publishMethod: { in: query.publishMethod } }
        : {}),
      ...(query.source?.length ? { source: { in: query.source } } : {}),
    };

    const [results, total] = await Promise.all([
      this._post.model.post.findMany({
        where,
        orderBy: { [query.sortBy]: query.sortOrder },
        select: {
          id: true,
          content: true,
          image: true,
          publishDate: true,
          createdAt: true,
          releaseURL: true,
          state: true,
          group: true,
          organizationId: true,
          providerIdentifier: true,
          publishMethod: true,
          source: true,
          impressions: true,
          trafficScore: true,
          analytics: true,
          tags: {
            select: { tag: true },
          },
          integration: {
            select: {
              id: true,
              providerIdentifier: true,
              name: true,
              picture: true,
            },
          },
          organization: {
            select: {
              id: true,
              name: true,
              users: {
                where: { role: { in: ['SUPERADMIN', 'ADMIN'] }, disabled: false },
                orderBy: { role: 'asc' },
                take: 1,
                select: { userId: true },
              },
            },
          },
        },
        skip,
        take: query.pageSize,
      }),
      this._post.model.post.count({ where }),
    ]);

    return {
      results: results.map(({ organization, ...item }) => ({
        ...item,
        // `item.analytics` is the raw stored AnalyticsData[]; `metrics` is the
        // same data flattened into a { label: value } map so callers get plain
        // key/value pairs (Reddit { score: 1, comments: 0 }, X { Impressions:
        // 100, Likes: 2, ... }) without walking the nested array.
        metrics: flattenAnalytics(item.analytics),
        organization: {
          id: organization.id,
          name: organization.name,
        },
        userId: organization.users[0]?.userId ?? null,
      })),
      total,
      page: query.page,
      pageSize: query.pageSize,
      totalPages: Math.ceil(total / query.pageSize),
    };
  }

  async getPostsList(orgId: string, query: GetPostsListDto) {
    const skip = (query.page - 1) * query.pageSize;
    // Kept out of the object literal below: these clauses constrain `source`,
    // which is already a top-level key there — see referencePostWhere.
    const referenceClauses = referencePostWhere(query);
    const where = {
      organizationId: orgId,
      deletedAt: null,
      parentPostId: null,
      ...(query.view === 'templates' ? { sourcePostId: null } : {}),
      ...(query.sourcePostId ? { sourcePostId: query.sourcePostId } : {}),
      // IMPORTANT — keep this as a plain `{ state: query.state }`.
      //
      // Unlike `getPosts` (calendar) above, this endpoint:
      //   1. has no date-range / virtual-occurrence expansion, and
      //   2. returns Prisma rows DIRECTLY to the client with NO post-filter.
      //
      // The calendar version uses an `OR` that intentionally pulls every
      // recurring template regardless of state, because two later in-memory
      // filters (line ~452 and line ~489 in getPosts) re-apply the state
      // constraint after expansion. This endpoint has neither of those, so
      // the same OR would leak QUEUE/DRAFT recurring templates into results
      // filtered by `state=ERROR` — that bug existed between commit 95aa1dc8
      // (2026-04-03) and its fix; do not reintroduce it by "aligning" this
      // clause with the calendar one. See the long comment in getPosts above
      // for the full rationale.
      ...(query.state ? { state: query.state } : {}),
      ...(query.source?.length ? { source: { in: query.source } } : {}),
      ...(query.integrationId?.length
        ? { integrationId: { in: query.integrationId } }
        : {}),
      // Direct Post.providerIdentifier filter (no join) — a relation filter
      // would silently drop accountless rows (integrationId null). See
      // getAllPostsList's note.
      ...(query.channel?.length
        ? { providerIdentifier: { in: query.channel } }
        : {}),
      // Opaque aisee-core products.id. Omitting it returns every post the
      // caller can already see (legacy, non-project behavior preserved
      // during migration — project-scoped-post-engage-design.md §8/§11).
      ...(query.projectId ? { projectId: query.projectId } : {}),
      ...operationPlanWhere(query),
      ...(referenceClauses.length ? { AND: referenceClauses } : {}),
    };

    const [results, total] = await Promise.all([
      this._post.model.post.findMany({
        where,
        orderBy: [
          { [query.sortBy]: query.sortOrder },
          // Stable tiebreaker so `locatePostInList` can reproduce the exact
          // page index for posts sharing the same `sortBy` value.
          { id: query.sortOrder },
        ],
        select: {
          id: true,
          title: true,
          content: true,
          image: true,
          publishDate: true,
          publishMethod: true,
          createdAt: true,
          releaseURL: true,
          intervalInDays: true,
          state: true,
          group: true,
          error: true,
          sourcePostId: true,
          operationPlanId: true,
          providerIdentifier: true,
          // See the same pair in getPosts' select: `source` separates an engage
          // reply from a calendar post, `referenceOpportunityId` marks a
          // reference-post under the rule referencePostWhere filters on.
          source: true,
          referenceOpportunityId: true,
          impressions: true,
          trafficScore: true,
          lastMetricsFetchAt: true,
          analytics: true,
          // Selected, deliberately NOT filtered on. A post the platform removed
          // stays in the list — the user was notified once and this is the only
          // place they can see it afterwards — so the row needs the fact to
          // render it. Same treatment engage gives replies in
          // getSentReplyContext.
          removedAt: true,
          removedReason: true,
          tags: {
            select: {
              tag: true,
            },
          },
          integration: {
            select: {
              id: true,
              providerIdentifier: true,
              name: true,
              picture: true,
            },
          },
        },
        skip,
        take: query.pageSize,
      }),
      this._post.model.post.count({ where }),
    ]);

    return {
      results,
      total,
      page: query.page,
      pageSize: query.pageSize,
      totalPages: Math.ceil(total / query.pageSize),
    };
  }

  async locatePostInList(orgId: string, query: LocatePostInListDto) {
    // Mirror the `where` from `getPostsList` exactly so the position we
    // compute matches the index the post occupies in `/posts/list`.
    const referenceClauses = referencePostWhere(query);
    const where = {
      organizationId: orgId,
      deletedAt: null,
      parentPostId: null,
      ...(query.view === 'templates' ? { sourcePostId: null } : {}),
      ...(query.sourcePostId ? { sourcePostId: query.sourcePostId } : {}),
      ...(query.state ? { state: query.state } : {}),
      ...(query.source?.length ? { source: { in: query.source } } : {}),
      ...(query.integrationId?.length
        ? { integrationId: { in: query.integrationId } }
        : {}),
      // Direct column filter — must stay identical to getPostsList's clause.
      ...(query.channel?.length
        ? { providerIdentifier: { in: query.channel } }
        : {}),
      // Must mirror getPostsList's projectId/operationPlanId clauses exactly
      // — see the "Mirror the where from getPostsList" note above.
      ...(query.projectId ? { projectId: query.projectId } : {}),
      ...operationPlanWhere(query),
      ...(referenceClauses.length ? { AND: referenceClauses } : {}),
    };

    const sortBy = query.sortBy!;
    const sortOrder = query.sortOrder!;
    const pageSize = query.pageSize!;

    const post = await this._post.model.post.findFirst({
      where: { ...where, id: query.postId },
      select: {
        id: true,
        publishDate: true,
        createdAt: true,
        updatedAt: true,
        state: true,
      },
    });

    if (!post) {
      // Either the post does not exist, does not belong to the org, or it
      // is excluded by the same filters that `/posts/list` would apply.
      const total = await this._post.model.post.count({ where });
      return {
        found: false as const,
        page: null as number | null,
        position: null as number | null,
        total,
        pageSize,
        totalPages: Math.ceil(total / pageSize),
      };
    }

    const sortValue = (post as Record<string, unknown>)[sortBy];
    // For desc, "before" the target means strictly greater; for asc, less.
    // Tiebreaker on equal sort values follows the same id ordering applied
    // in `getPostsList`.
    const cmp = sortOrder === 'desc' ? 'gt' : 'lt';

    const [precedingByValue, precedingByTie, total] = await Promise.all([
      this._post.model.post.count({
        where: { ...where, [sortBy]: { [cmp]: sortValue } },
      }),
      this._post.model.post.count({
        where: {
          ...where,
          [sortBy]: { equals: sortValue },
          id: { [cmp]: post.id },
        },
      }),
      this._post.model.post.count({ where }),
    ]);

    const position = precedingByValue + precedingByTie + 1;
    const page = Math.ceil(position / pageSize);

    return {
      found: true as const,
      page,
      position,
      total,
      pageSize,
      totalPages: Math.ceil(total / pageSize),
    };
  }

  updateImages(id: string, images: string) {
    return this._post.model.post.update({
      where: {
        id,
      },
      data: {
        image: images,
      },
    });
  }

  getPostUrls(orgId: string, ids: string[]) {
    return this._post.model.post.findMany({
      where: {
        organizationId: orgId,
        id: {
          in: ids,
        },
      },
      select: {
        id: true,
        releaseURL: true,
      },
    });
  }

  async getPosts(orgId: string, query: GetPostsDto, tz?: string) {
    let startDate = parseDate(query.startDate, tz).toDate();
    let endDate = parseDate(query.endDate, tz).toDate();

    if (tz && query.display) {
      const unit = displayToUnit(query.display);
      startDate = parseDate(query.startDate, tz).startOf(unit).toDate();
      endDate = parseDate(query.endDate, tz).endOf(unit).toDate();
    }

    const list = await this._post.model.post.findMany({
      where: {
        AND: [
          {
            OR: [
              {
                organizationId: orgId,
              },
              {
                submittedForOrganizationId: orgId,
              },
            ],
          },
          {
            OR: [
              {
                publishDate: {
                  gte: startDate,
                  lte: endDate,
                },
              },
              {
                intervalInDays: {
                  not: null,
                },
              },
            ],
          },
          // Reference-post filter. Lives inside this `AND` rather than beside
          // `query.source` below because it constrains `source` itself — see
          // referencePostWhere's own note.
          ...referencePostWhere(query),
        ],
        deletedAt: null,
        parentPostId: null,
        // Removed sourcePostId: null to allow clones to be fetched.
        //
        // IMPORTANT — recurring template state filter:
        // Recurring template originals always stay in QUEUE state (clones carry
        // the real lifecycle state, see posts.service.ts notes on
        // `intervalInDays=null` for clones). The OR below intentionally pulls
        // ALL templates regardless of `query.state`, because the calendar
        // post-processing below needs them to (a) anchor cycle clones via
        // `originals.find(...)` at line ~468 and (b) expand `virtualEntries`
        // for future occurrences at line ~487.
        //
        // The leak that this would otherwise cause (templates surviving a
        // `state=ERROR` filter) is closed by TWO post-filters further down:
        //   - line ~452: `if (query.state && p.state !== query.state) return false;`
        //   - line ~489: `if (query.state && query.state !== 'QUEUE') continue;`
        // Both must stay in sync with this OR — do not relax them.
        //
        // DO NOT copy this OR pattern into endpoints that return rows directly
        // without those post-filters. The sibling `getPostsList` below uses a
        // plain `{ state: query.state }` for exactly that reason — see the
        // comment there. Mirroring this OR into a list-style endpoint reopens
        // the bug fixed in this file's history (QUEUE/DRAFT recurring rows
        // leaking into `state=ERROR` results).
        ...(query.state
          ? {
              OR: [
                { state: query.state, intervalInDays: null },
                { intervalInDays: { not: null } },
              ],
            }
          : {}),
        ...(query.source?.length ? { source: { in: query.source } } : {}),
        ...(query.integrationId?.length
          ? { integrationId: { in: query.integrationId } }
          : {}),
        // Channel filters on the persisted Post.providerIdentifier column (no
        // join, and it matches accountless operation-plan rows a relation
        // filter would drop). customer stays a relation filter — customerId
        // only exists on Integration, so it inherently requires a bound account.
        ...(query.channel?.length
          ? { providerIdentifier: { in: query.channel } }
          : {}),
        ...(query.customer
          ? { integration: { customerId: query.customer } }
          : {}),
        // Opaque aisee-core products.id. Omitting it returns every post in
        // the org (legacy, non-project calendar behavior preserved during
        // migration — project-scoped-post-engage-design.md §8/§11).
        ...(query.projectId ? { projectId: query.projectId } : {}),
        ...operationPlanWhere(query),
      },
      select: {
        id: true,
        title: true,
        content: true,
        image: true,
        publishDate: true,
        publishMethod: true,
        createdAt: true,
        releaseURL: true,
        releaseId: true,
        state: true,
        intervalInDays: true,
        group: true,
        integrationId: true,
        sourcePostId: true,
        operationPlanId: true,
        providerIdentifier: true,
        // Attribution the calendar renders badges from: `source` separates an
        // engage reply from a calendar post, and `referenceOpportunityId` marks
        // a reference-post (non-null + source != 'engage', the same rule
        // referencePostWhere filters on).
        source: true,
        referenceOpportunityId: true,
        // Selected, not filtered — see the same pair in getPostsList. The
        // calendar must keep rendering a removed post, with the fact attached.
        removedAt: true,
        removedReason: true,
        tags: {
          select: {
            tag: true,
          },
        },
        integration: {
          select: {
            id: true,
            providerIdentifier: true,
            name: true,
            picture: true,
            profile: true,
          },
        },
      },
    });

    const now = dayjs.utc();
    const start = dayjs.utc(startDate);
    const end = dayjs.utc(endDate);

    const allIds = new Set(list.map((p) => p.id));
    const originals = list.filter((p) => p.intervalInDays);
    const realPosts = list
      .filter((p) => {
        const pDate = dayjs.utc(p.publishDate);
        const inRange = pDate.isSameOrAfter(start) && pDate.isSameOrBefore(end);
        if (!inRange) return false;

        // Filter by state if requested
        if (query.state && p.state !== query.state) {
          return false;
        }

        // If it's a release clone (sourcePostId is set), only show it if the original isn't already in the list
        // This prevents duplicates for non-recurring posts that might have snapshots.
        if (p.sourcePostId && allIds.has(p.sourcePostId)) {
          return false;
        }

        return true;
      })
      .map((p) => {
        if (p.intervalInDays) return p;

        // Link clones (Cycle Clones have sourcePostId: null, Release Clones have it set)
        const original = originals.find(
          (o) =>
            (p.sourcePostId && o.id === p.sourcePostId) ||
            (o.group === p.group && o.integrationId === p.integrationId)
        );

        return original ? { ...p, actualDate: original.publishDate } : p;
      });

    const realPostsSlots = new Set(
      realPosts.map(
        (p) =>
          `${p.group}:${p.integrationId}:${dayjs
            .utc(p.publishDate)
            .format('YYYY-MM-DD')}`
      )
    );

    const virtualEntries = [];
    for (const post of originals) {
      if (post.state === 'DRAFT') continue;
      if (query.state && query.state !== 'QUEUE') continue;

      let startingDate = tz
        ? dayjs.tz(post.publishDate, tz)
        : dayjs.utc(post.publishDate);

      // Fast-forward startingDate to the first occurrence that could be within or after the range
      if (startingDate.isBefore(start)) {
        const daysToWait = start.diff(startingDate, 'days');
        const occurrencesToSkip = Math.floor(daysToWait / post.intervalInDays);
        if (occurrencesToSkip > 0) {
          startingDate = startingDate.add(
            occurrencesToSkip * post.intervalInDays,
            'days'
          );
        }
        while (startingDate.isBefore(start)) {
          startingDate = startingDate.add(post.intervalInDays, 'days');
        }
      }

      while (end.isSameOrAfter(startingDate)) {
        if (startingDate.isSameOrAfter(start) && startingDate.isAfter(now)) {
          // Check if we already have a real post for this group, account and day
          const slotKey = `${post.group}:${
            post.integrationId
          }:${startingDate.format('YYYY-MM-DD')}`;
          if (!realPostsSlots.has(slotKey)) {
            virtualEntries.push({
              ...post,
              publishDate: startingDate.toDate(),
              actualDate: post.publishDate,
              state: 'QUEUE' as const,
            });
          }
        }
        startingDate = startingDate.add(post.intervalInDays, 'days');
      }
    }

    return [...realPosts, ...virtualEntries];

  }

  /**
   * Soft-delete QUEUE/DRAFT posts in a group, optionally excluding specific IDs.
   * PUBLISHED and ERROR posts are never touched — they are immutable history.
   * All group-level deletions (explicit delete, edit cleanup) must go through here.
   */
  private async softDeleteLegacyPosts(
    where: Prisma.PostWhereInput,
    organizationId?: string,
    preservePendingQueue = false
  ): Promise<Prisma.BatchPayload> {
    const remove = (client: Pick<Prisma.TransactionClient, 'post'>, scope = where) =>
      client.post.updateMany({
        where: scope,
        data: { parentPostId: null, deletedAt: new Date() },
      });
    if (!this._sendModes) return remove(this._post.model);
    if (!organizationId) throw new BadRequestException('SEND_ORGANIZATION_REQUIRED');
    if (!this._tx) throw new ServiceUnavailableException('SEND_DRAFT_TRANSACTION_REQUIRED');
    return sendTransaction(this._tx.model, async client => {
      const state = await this._sendModes!.lockModeIn(client, organizationId);
      if (!state.transition && !state.legacyDrain) return remove(client);
      const active = await this._sendModes!.activeLegacyPostIdsIn(client, organizationId);
      if (preservePendingQueue) {
        // Editor cleanup must not cancel a captured send or detach its thread.
        return remove(client, { AND: [where, { state: 'DRAFT', releaseId: null, id: { notIn: active } }] });
      }
      const claimed = await client.post.findFirst({
        where: { AND: [where, { OR: [{ state: { not: 'PUBLISHED' }, releaseId: { not: null } }, { id: { in: active } }] }] },
        select: { id: true },
      });
      if (claimed) throw new ConflictException('SEND_MODE_TRANSITION_PENDING');
      return remove(client);
    });
  }

  async softDeleteGroupPosts(
    group: string,
    opts: { organizationId?: string; excludeIds?: string[] } = {}
  ) {
    return this.softDeleteLegacyPosts({
      group,
      sendIntentId: null,
      deletedAt: null,
      state: { in: ['QUEUE', 'DRAFT'] },
      ...(opts.organizationId ? { organizationId: opts.organizationId } : {}),
      ...(opts.excludeIds?.length ? { id: { notIn: opts.excludeIds } } : {}),
    }, opts.organizationId, true);
  }

  async deletePost(orgId: string, group: string) {
    const controlled = await this._post.model.post.findFirst({ where: { organizationId: orgId, group, sendIntentId: { not: null } }, select: { id: true } });
    if (controlled) throw new ConflictException('SEND_INTENT_IMMUTABLE');
    // For recurring posts: preserve PUBLISHED/ERROR clones (publish history).
    // For non-recurring posts: delete everything including PUBLISHED — the user
    // wants the post gone, there are no separate clone rows to preserve.
    const hasRecurring = await this._post.model.post.findFirst({
      where: { organizationId: orgId, group, intervalInDays: { not: null }, deletedAt: null },
      select: { id: true },
    });

    await this.softDeleteLegacyPosts({
      organizationId: orgId, group, deletedAt: null, sendIntentId: null,
      ...(hasRecurring ? { state: { in: ['QUEUE', 'DRAFT'] as State[] } } : {}),
    }, orgId);

    return this._post.model.post.findFirst({
      where: {
        organizationId: orgId,
        group,
        parentPostId: null,
        deletedAt: null,
      },
      select: {
        id: true,
      },
    });
  }

  async deletePostById(orgId: string, id: string) {
    const { count } = await this.softDeleteLegacyPosts({
      organizationId: orgId, id, deletedAt: null,
    }, orgId);

    return count > 0;
  }

  getPostsByGroup(orgId: string, group: string) {
    return this._post.model.post.findMany({
      where: {
        group,
        ...(orgId ? { organizationId: orgId } : {}),
        deletedAt: null,
      },
      include: {
        integration: true,
        tags: {
          select: {
            tag: true,
          },
        },
      },
    });
  }

  getPost(
    id: string,
    includeIntegration = false,
    orgId?: string,
    isFirst?: boolean,
    projectId?: string
  ) {
    return this._post.model.post.findUnique({
      where: {
        id,
        ...(orgId ? { organizationId: orgId } : {}),
        // Same authorization posture as organizationId above (§8: "404 or
        // the established authorization-safe response for records
        // belonging to another project").
        ...(projectId ? { projectId } : {}),
        deletedAt: null,
      },
      include: {
        ...(includeIntegration
          ? {
            integration: true,
            tags: {
              select: {
                tag: true,
              },
            },
          }
          : {}),
        childrenPost: true,
      },
    });
  }

  /**
   * Commit a successful send: PUBLISHED + the platform's permalink/id, and
   * `publishDate` re-stamped to WHEN THE SEND ACTUALLY HAPPENED.
   *
   * Until the send, `publishDate` is an intention ("go out at 10:00"); once it
   * lands it is the only column that answers "when did this go out", and every
   * read path treats it as exactly that — the calendar, `/dashboard/*`, the
   * engage replies-trend buckets and the metrics freshness window all slice on
   * it. Leaving the scheduled value behind is what made a post the extension
   * picked up an hour late (or a whole engage reply drafted this morning and
   * posted this evening) report a send time that never happened.
   *
   * `publishedAt` lets one caller stamp a whole thread with a single instant —
   * a chain is one send, and the segments must not fan out across the calendar
   * (they share one `publishDate` at schedule time for the same reason). Left
   * out, now() is correct: this write runs immediately after the platform call.
   *
   * Recurring cycle clones deliberately do NOT come through here — see
   * {@link finalizeCycleClone}, whose `publishDate` is an identity, not a
   * timestamp.
   */
  updatePost(
    id: string,
    postId: string,
    releaseURL: string,
    publishedAt?: Date
  ) {
    return this._post.model.post.update({
      where: {
        id,
        AND: [legacyExecutionWhere()],
      },
      data: {
        state: 'PUBLISHED',
        publishDate: publishedAt ?? new Date(),
        releaseURL,
        releaseId: postId,
        error: null,
      },
    });
  }

  /**
   * Idempotent: find or create a QUEUE clone for a recurring post cycle.
   * Uses (group, publishDate) to detect existing clones — no sourcePostId
   * so the clone is always a standalone post visible in calendar and list.
   *
   * Returns { clone, alreadyHandled }:
   *  - alreadyHandled=true  → clone is PUBLISHED or ERROR, skip this cycle
   *  - alreadyHandled=false → clone is QUEUE, proceed to publish
   */
  async findOrCreateCycleClone(
    originalPost: any,
    cyclePublishDate: Date,
    claimToken: string,
    tx?: Prisma.TransactionClient
  ): Promise<{ clone: any; alreadyHandled: boolean }> {
    if (!isLegacyExecution(originalPost.executionProtocol)) throw new ServiceUnavailableException('ACCOUNT_BOUND_SEND_NOT_ENABLED');
    if (this._sendModes && !tx) {
      if (!this._tx) throw new ServiceUnavailableException('SEND_DRAFT_TRANSACTION_REQUIRED');
      return sendTransaction(this._tx.model, async client => {
        const drainIds = await this._sendModes!.autonomousDrainPostIdsIn(client, originalPost.organizationId);
        if (drainIds) {
          const existing = await client.post.findFirst({
            where: {
              organizationId: originalPost.organizationId,
              group: originalPost.group,
              publishDate: cyclePublishDate,
              id: { in: drainIds, not: originalPost.id },
            },
            select: { id: true },
          });
          if (!existing) throw new ConflictException('SEND_MODE_TRANSITION_PENDING');
        }
        return this.findOrCreateCycleClone(originalPost, cyclePublishDate, claimToken, client);
      });
    }
    const existing = await (tx?.post ?? this._post.model.post).findFirst({
      where: {
        group: originalPost.group,
        publishDate: cyclePublishDate,
        id: { not: originalPost.id },
      },
      select: { id: true, state: true, releaseId: true },
    });

    if (existing) {
      if (existing.state === 'PUBLISHED' || existing.state === 'ERROR') {
        return { clone: existing, alreadyHandled: true };
      }

      // Clone is QUEUE — try to atomically claim it by setting releaseId.
      // Only succeeds if releaseId is still null (no other workflow claimed it).
      const claimed = await (tx?.post ?? this._post.model.post).updateMany({
        where: {
          id: existing.id,
          state: 'QUEUE',
          releaseId: null,
        },
        data: {
          releaseId: claimToken,
        },
      });

      if (claimed.count === 0) {
        // Another workflow already claimed this QUEUE clone
        return { clone: existing, alreadyHandled: true };
      }

      return { clone: existing, alreadyHandled: false };
    }

    const clone = await (tx?.post ?? this._post.model.post).create({
      data: {
        content: originalPost.content,
        title: originalPost.title,
        description: originalPost.description,
        image: originalPost.image,
        settings: originalPost.settings,
        group: originalPost.group,
        delay: originalPost.delay,
        organizationId: originalPost.organizationId,
        integrationId: originalPost.integrationId,
        // Platform identity travels with the clone, same as settings — the
        // integration fallback would cover today's clones (they always have a
        // bound account), but the persisted column must not silently degrade.
        providerIdentifier: originalPost.providerIdentifier ?? null,
        // A recurring post's future cycles stay attributed to the same
        // project/plan as the template they were cloned from.
        projectId: originalPost.projectId,
        operationPlanId: originalPost.operationPlanId,
        // Inherit the template's send-path decision so a clone routes exactly
        // like its original. Defensive: today an EXTENSION post never enters
        // Temporal (so no clone is made for it), but if that ever changes a
        // null here would let the clone's routing drift to the env-driven
        // isExtensionPublish fallback instead of the original's explicit intent.
        publishMethod: originalPost.publishMethod,
        publishDate: cyclePublishDate,
        state: 'QUEUE',
        releaseId: claimToken,
      },
    });

    // Guard against concurrent creates: if another workflow also created a
    // clone for the same (group, publishDate) between our findFirst and
    // create, multiple clones exist.  The earliest createdAt wins.
    const allClones = await (tx?.post ?? this._post.model.post).findMany({
      where: {
        group: originalPost.group,
        publishDate: cyclePublishDate,
        id: { not: originalPost.id },
      },
      select: { id: true, createdAt: true },
      orderBy: { createdAt: 'asc' },
    });

    if (allClones.length > 1 && allClones[0].id !== clone.id) {
      // We lost the race — delete our clone and report as already handled
      await (tx?.post ?? this._post.model.post).delete({ where: { id: clone.id } });
      return { clone: allClones[0], alreadyHandled: true };
    }

    return { clone, alreadyHandled: false };
  }

  /**
   * Finalize a cycle clone after publish attempt.
   *
   * The ONE publish-success commit that does not re-stamp `publishDate` to the
   * real send time the way {@link updatePost} does, and it must stay that way:
   * for a cycle clone `publishDate` is not a timestamp but the clone's
   * IDENTITY. `findOrCreateCycleClone` recognises an already-handled cycle by
   * `(group, publishDate)`, so moving it here would hide the PUBLISHED clone
   * from the next lookup for that same cycle — a retried or restarted workflow
   * would then create a fresh QUEUE clone and post the content a second time.
   * (`admin-diagnostics` hunts for exactly that shape: several PUBLISHED clones
   * sharing one day.)
   *
   * The drift it leaves behind is a Temporal timer's worth of seconds, not the
   * hours the extension path used to accumulate, so it buys nothing worth a
   * duplicate post. A truthful send time for recurring cycles needs its own
   * column, not this one.
   */
  async finalizeCycleClone(
    cloneId: string,
    data: {
      state: 'PUBLISHED' | 'ERROR';
      releaseId?: string;
      releaseURL?: string;
      error?: string;
    }
  ) {
    return this._post.model.post.update({
      where: { id: cloneId },
      data: {
        state: data.state,
        releaseId: data.releaseId || null,
        releaseURL: data.releaseURL || null,
        error: data.error || null,
      },
    });
  }

  async clonePostAsRelease(
    originalPost: any,
    data: {
      releaseId: string;
      releaseURL?: string;
      state: 'PUBLISHED' | 'ERROR';
      error?: string;
    }
  ) {
    if (originalPost.sendIntentId || !isLegacyExecution(originalPost.executionProtocol)) throw new ConflictException('SEND_INTENT_IMMUTABLE');
    // Check if a clone already exists for this (sourcePostId, releaseId) pair
    // to prevent duplicates from retry loops.
    const existing = await this._post.model.post.findFirst({
      where: {
        sourcePostId: originalPost.id,
        releaseId: data.releaseId,
      },
      select: { id: true },
    });

    if (existing) {
      // Update existing clone instead of creating duplicate
      return this._post.model.post.update({
        where: { id: existing.id },
        data: {
          state: data.state,
          releaseURL: data.releaseURL || null,
          error: data.error || null,
        },
      });
    }

    return this._post.model.post.create({
      data: {
        content: originalPost.content,
        title: originalPost.title,
        description: originalPost.description,
        image: originalPost.image,
        settings: originalPost.settings,
        group: originalPost.group,
        delay: originalPost.delay,
        organizationId: originalPost.organizationId,
        integrationId: originalPost.integrationId,
        // Platform identity travels with the clone — see findOrCreateCycleClone.
        providerIdentifier: originalPost.providerIdentifier ?? null,
        // A release clone stays attributed to the same project/plan as the
        // post it was cloned from.
        projectId: originalPost.projectId,
        operationPlanId: originalPost.operationPlanId,
        publishDate: originalPost.publishDate,
        state: data.state,
        releaseId: data.releaseId,
        releaseURL: data.releaseURL || null,
        error: data.error || null,
        sourcePostId: originalPost.id,
      },
    });
  }

  /**
   * Reset the claim lock on a QUEUE post whose workflow was terminated.
   * Only resets if the post is still in QUEUE — a PUBLISHED post must not be touched.
   * The releaseId is a claim token (starts with 'claim_'), not a platform post ID.
   */
  async resetClaimForPost(id: string, tx?: Prisma.TransactionClient): Promise<void> {
    if (this._sendModes && !tx) {
      if (!this._tx) throw new ServiceUnavailableException('SEND_DRAFT_TRANSACTION_REQUIRED');
      return sendTransaction(this._tx.model, async client => {
        const post = await client.post.findUnique({ where: { id }, select: { organizationId: true } });
        if (!post) return;
        const mode = await this._sendModes!.lockModeIn(client, post.organizationId);
        if (mode.configuredMode === 'CONTROLLED' || mode.transition) return;
        return this.resetClaimForPost(id, client);
      });
    }
    await (tx?.post ?? this._post.model.post).updateMany({
      where: {
        id,
        sendIntentId: null,
        state: 'QUEUE',
        releaseId: { not: null },
      },
      data: {
        releaseId: null,
      },
    });
  }

  /**
   * Mark non-recurring QUEUE posts whose publishDate is over 7 days old as ERROR.
   * These fell outside the recovery window and will never be published.
   * Excludes recurring originals (intervalInDays set) and thread children (parentPostId set).
   */
  /**
   * "This QUEUE post waits for the browser extension, not Temporal."
   *
   * ONE definition, because three call sites must agree on it and they drifted
   * once already: the publish-due offer ({@link extensionRoutedWhere}), the
   * stale sweep ({@link markStaleQueuePostsAsError}), and the backlog count. A
   * post the due query OFFERS but the sweep does not EXCLUDE gets ERRORed out
   * from under the extension seven days later; a post the sweep excludes but
   * the due query never offers waits in QUEUE forever. Neither failure is
   * visible until someone goes looking.
   *
   * Three ways a post routes to the extension:
   *   (1) publishMethod = EXTENSION — the explicit decision written at schedule
   *       time. Carries NO integration constraint: it holds even when
   *       integrationId is null.
   *   (2) publishMethod = null on a post bound to an extension-routed account.
   *   (3) publishMethod = null on a post with NO account at all, whose own
   *       providerIdentifier is extension-routed — reference-post and
   *       operation-plan drafts for a platform the org never connected. (2)'s
   *       integration join structurally cannot match these.
   *
   * The disabled/deleted account condition on (2) is part of the shared
   * definition, NOT a per-caller option, and that is what makes the invariant
   * hold: a post this predicate excludes from the sweep is exactly a post the
   * due query will offer. Letting the sweep match on a DISABLED account while
   * the due query would not was a silent black hole — such a post is diverted
   * away from Temporal, never offered to the extension because the account is
   * dead, and then never swept either, so it sits in QUEUE forever with nothing
   * reporting it. Swept, it surfaces as an ERROR the user can see and retry
   * (retryPost works: the post HAS an integration). Account-less posts are
   * unaffected — (3) carries no account condition at all, so they stay excluded
   * from the sweep, which matters because retryPost could not resurrect one.
   */
  private static extensionRouteBranches(
    providerIdentifiers: string[]
  ): Prisma.PostWhereInput[] {
    const routes: Prisma.PostWhereInput[] = [{ publishMethod: 'EXTENSION' }];
    if (!providerIdentifiers.length) return routes;
    routes.push({
      publishMethod: null,
      integration: {
        providerIdentifier: { in: providerIdentifiers },
        disabled: false,
        deletedAt: null,
      },
    });
    routes.push({
      publishMethod: null,
      integrationId: null,
      providerIdentifier: { in: providerIdentifiers },
    });
    return routes;
  }

  async markStaleQueuePostsAsError(
    extensionProviderIds: string[] = []
  ): Promise<{
    count: number;
    // Roots this sweep actually closed. They are the only rows worth a
    // notification: a thread's children ride along with their root and were
    // never independently notified either.
    closedRoots: Array<{
      id: string;
      organizationId: string;
      projectId: string | null;
      providerIdentifier: string | null;
      integration: { providerIdentifier: string | null } | null;
    }>;
  }> {
    const cutoff = dayjs.utc().subtract(7, 'day').toDate();
    // Extension-routed posts must NEVER be swept: they legitimately sit in QUEUE
    // until the user's browser comes online (a pull executor, not Temporal), so a
    // time-based "never published" sweep would wrongly ERROR them — and an
    // integration-less operation-plan draft can't even be retried afterwards
    // (retryPost needs an integration), stranding it permanently. Shares its
    // routing definition with the publish-due offer; see extensionRouteBranches.
    const extensionRoutes =
      PostsRepository.extensionRouteBranches(extensionProviderIds);
    // Engage replies are excluded for the same reason as extension-routed
    // posts, and they need saying separately because they match neither
    // routing branch: a reply Post carries no `publishMethod` and no
    // integration (the extension sends through the user's own browser
    // session, so there is no OAuth row to route by).
    //
    // They are drained by `POST /api/engage/reply-due`, a pull executor on
    // the same "waits for a browser" footing — sitting in QUEUE for a week
    // is a user who has not opened Chrome, not a failure. Sweeping one to
    // ERROR would discard a reply that was generated and paid for, and
    // `retryPost` could not resurrect it (it needs an integration).
    //
    // `publishMethod: EXTENSION` would have inherited the exclusion above,
    // but it is not available here: `publish-due` selects on exactly that,
    // and a reply offered to the publish queue is posted as a brand-new
    // post — the shape of a real incident. Both places therefore exclude
    // engage replies by `source`.
    const excludeWaitingOnBrowser: Prisma.PostWhereInput = {
      NOT: { OR: [...extensionRoutes, { source: 'engage' }] },
    };

    const staleWhere: Prisma.PostWhereInput = {
      sendIntentId: null,
      releaseId: null,
      state: 'QUEUE',
      deletedAt: null,
      parentPostId: null,
      intervalInDays: null,
      publishDate: {
        lt: cutoff,
      },
      ...excludeWaitingOnBrowser,
    };

    const staleError =
      'Post was never published — it fell outside the recovery window. Please reschedule.';
    const errorData: Prisma.PostUpdateManyMutationInput = {
      state: State.ERROR,
      error: staleError,
      releaseId: null,
    };

    // Read the roots BEFORE updating them: once they are ERROR the predicate no
    // longer selects them, and their `group` is the only handle on the thread
    // children that have to follow.
    const staleRoots = await this._post.model.post.findMany({
      where: staleWhere,
      select: {
        id: true,
        group: true,
        organizationId: true,
        projectId: true,
        providerIdentifier: true,
        integration: { select: { providerIdentifier: true } },
      },
    });
    if (!staleRoots.length) return { count: 0, closedRoots: [] };

    // The predicate is re-asserted rather than trusting the ids alone: this read
    // and the write below are not one atomic statement (they used to be a single
    // updateMany), so a row that published in between must not be flipped to
    // ERROR on the strength of a stale read.
    const result = await this._post.model.post.updateMany({
      where: { AND: [{ id: { in: staleRoots.map((r) => r.id) } }, staleWhere] },
      data: errorData,
    });

    // Thread children ride along with their root — they are excluded from the
    // predicate above (a child has no independent publish decision), which used
    // to mean a swept thread left its children in QUEUE forever: no sweep would
    // ever look at them again, and no publish path would pick them up without a
    // root. The result was a permanently "queued" half of a thread that had
    // already failed, invisible to every root-scoped query and to the backlog
    // counts.
    //
    // Matched by `group` rather than by `parentPostId in roots`, so a chain
    // deeper than one level is covered in the same pass.
    //
    // Still-QUEUE only: a child that already published is history and must keep
    // its state, and the same extension/engage exclusions are inherited by
    // construction — a child of an excluded root is never in `staleRoots`.
    const children = await this._post.model.post.updateMany({
      where: {
        // `group` comes from `body.group || uuidv4()` — caller-supplied, so it
        // is not guaranteed unique across organizations. Scoping by the roots'
        // own orgs keeps a colliding group from reaching into another tenant.
        organizationId: {
          in: [...new Set(staleRoots.map((r) => r.organizationId))],
        },
        group: { in: [...new Set(staleRoots.map((r) => r.group))] },
        parentPostId: { not: null },
        sendIntentId: null,
        releaseId: null,
        state: State.QUEUE,
        deletedAt: null,
        // Restated rather than inferred from the root. A child SHOULD share its
        // root's routing, but nothing enforces it, and the cost of being wrong
        // is erroring a post that is legitimately waiting for a browser.
        ...excludeWaitingOnBrowser,
      },
      data: errorData,
    });

    // Report only the roots this pass actually closed. The predicate was
    // re-asserted above, so a root that published between the read and the write
    // stayed PUBLISHED and must not be announced as a failure; matching on the
    // sweep's own error text excludes rows another cause already closed.
    const closedRoots = await this._post.model.post.findMany({
      where: {
        id: { in: staleRoots.map((r) => r.id) },
        state: State.ERROR,
        error: staleError,
      },
      select: {
        id: true,
        organizationId: true,
        projectId: true,
        providerIdentifier: true,
        integration: { select: { providerIdentifier: true } },
      },
    });

    return { count: result.count + children.count, closedRoots };
  }

  /**
   * The (organizationId, projectId, state) a post belongs to — the minimum
   * needed to ask aisee-core whether the owning project is still active before
   * publishing. `state` rides along so the caller can scope any write to a post
   * that is still QUEUE. Null when the post no longer exists; projectId is null
   * for legacy posts written before project scoping.
   */
  async getPostProjectScope(
    id: string
  ): Promise<{
    organizationId: string;
    projectId: string | null;
    state: State;
  } | null> {
    return this._post.model.post.findUnique({
      where: { id },
      select: { organizationId: true, projectId: true, state: true },
    });
  }

  /**
   * Atomically claim a non-recurring QUEUE post for publishing.
   * Sets releaseId to the given claimToken only if it is currently null and state is QUEUE.
   * Returns true if this caller won the claim; false if another workflow already claimed it.
   */
  async claimPostForPublishing(id: string, claimToken: string, tx?: Prisma.TransactionClient): Promise<boolean> {
    if (this._sendModes && !tx) {
      if (!this._tx) throw new ServiceUnavailableException('SEND_DRAFT_TRANSACTION_REQUIRED');
      return sendTransaction(this._tx.model, async client => {
        const post = await client.post.findUnique({ where: { id }, select: { organizationId: true } });
        if (!post) return false;
        const mode = await this._sendModes!.assertAutonomousIn(client, post.organizationId, [id]);
        if (mode?.configuredMode === 'CONTROLLED') return false;
        return this.claimPostForPublishing(id, claimToken, client);
      });
    }
    const result = await (tx?.post ?? this._post.model.post).updateMany({
      where: {
        id,
        AND: [legacyExecutionWhere()],
        state: 'QUEUE',
        releaseId: null,
      },
      data: {
        releaseId: claimToken,
      },
    });
    return result.count > 0;
  }

  /**
   * Advance publishDate using optimistic locking.
   * Only succeeds if publishDate still equals currentPublishDate (i.e. no
   * other workflow has already advanced it).  Returns true on success.
   */
  async advancePublishDate(id: string, currentPublishDate: Date, intervalInDays: number): Promise<boolean> {
    // Calculate the next publish date.  If currentPublishDate + interval is
    // still in the past (e.g. the post was stuck), keep advancing until we
    // land in the future.  This prevents a burst of rapid catch-up publishes.
    const now = dayjs.utc();
    let next = dayjs.utc(currentPublishDate).add(intervalInDays, 'days');
    while (next.isBefore(now)) {
      next = next.add(intervalInDays, 'days');
    }

    const result = await this._post.model.post.updateMany({
      where: {
        id,
        publishDate: currentPublishDate,
      },
      data: {
        publishDate: next.toDate(),
      },
    });
    return result.count > 0;
  }

  /**
   * Find all recurring main posts (intervalInDays > 0, not a clone).
   */
  findRecurringPosts() {
    return this._post.model.post.findMany({
      where: {
        intervalInDays: { not: null },
        sourcePostId: null,
        parentPostId: null,
        deletedAt: null,
      },
      select: {
        id: true,
        group: true,
        publishDate: true,
        intervalInDays: true,
        state: true,
        createdAt: true,
        integration: {
          select: {
            id: true,
            providerIdentifier: true,
            name: true,
            picture: true,
            profile: true,
          },
        },
      },
    });
  }

  /**
   * Find all clone posts for given recurring post groups.
   */
  findClonesByGroups(groups: string[], excludeIds: string[]) {
    return this._post.model.post.findMany({
      where: {
        group: { in: groups },
        id: { notIn: excludeIds },
        deletedAt: null,
        parentPostId: null,
      },
      select: {
        id: true,
        group: true,
        publishDate: true,
        createdAt: true,
        state: true,
        releaseURL: true,
        releaseId: true,
        error: true,
      },
      orderBy: { publishDate: 'asc' },
    });
  }

  /**
   * Find non-recurring QUEUE posts whose publishDate has passed.
   */
  findStuckQueuePosts(before: Date) {
    return this._post.model.post.findMany({
      where: {
        state: 'QUEUE',
        publishDate: { lt: before },
        deletedAt: null,
        parentPostId: null,
        sourcePostId: null,
        intervalInDays: null,
        // Extension-routed posts wait in QUEUE by design (published in-browser
        // when the user's browser is online), so they are not "stuck" — exclude
        // the explicitly-routed ones. `NOT: {}` (not `{ not: 'EXTENSION' }`) so
        // null-method rows are kept, not dropped by SQL NULL semantics.
        //
        // Null-method rows are deliberately NOT excluded here even though most
        // of them now route to the extension too: a whole fleet of browsers
        // being offline is precisely what an operator needs this diagnostic to
        // show. They are returned with `publishMethod`/`providerIdentifier` so
        // the caller can separate "waiting for a browser" from "genuinely
        // stuck" instead of the two being one indistinguishable number.
        NOT: { publishMethod: 'EXTENSION' },
      },
      select: {
        id: true,
        publishDate: true,
        createdAt: true,
        intervalInDays: true,
        organizationId: true,
        publishMethod: true,
        providerIdentifier: true,
        integration: {
          select: {
            id: true,
            providerIdentifier: true,
            name: true,
            picture: true,
            profile: true,
          },
        },
      },
      orderBy: { publishDate: 'asc' },
    });
  }

  /**
   * Count QUEUE posts grouped by integration ID.
   */
  countQueuePostsByIntegrations(integrationIds: string[]) {
    return this._post.model.post.groupBy({
      by: ['integrationId'],
      where: {
        integrationId: { in: integrationIds },
        state: 'QUEUE',
        deletedAt: null,
        parentPostId: null,
      },
      _count: true,
    });
  }

  /**
   * Find recent posts with ERROR state.
   */
  countRecentErrorPosts(since: Date | null) {
    return this._post.model.post.count({ where: diagnosticErrorPostsWhere(since) });
  }

  findRecentErrorPosts(since: Date | null, skip = 0, take = 20) {
    return this._post.model.post.findMany({
      where: diagnosticErrorPostsWhere(since),
      skip,
      take,
      select: {
        id: true,
        publishDate: true,
        createdAt: true,
        error: true,
        updatedAt: true,
        sourcePostId: true,
        organizationId: true,
        integration: {
          select: {
            id: true,
            providerIdentifier: true,
            name: true,
            picture: true,
            profile: true,
          },
        },
      },
      orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }],
    });
  }

  batchUpdatePostAnalytics(
    updates: Array<{
      id: string;
      impressions?: number;
      trafficScore?: number;
      analytics?: any;
    }>
  ) {
    if (!updates.length) return Promise.resolve([]);
    return Promise.all(
      updates.map((u) =>
        this._post.model.post.update({
          where: { id: u.id },
          data: {
            impressions: u.impressions,
            trafficScore: u.trafficScore,
            analytics: u.analytics,
          },
        })
      )
    );
  }

  // Single-field cap so the message column doesn't grow unbounded. Big enough
  // to comfortably hold a multi-level Temporal ActivityFailure with full
  // stacks and platform response bodies.
  private static readonly MAX_MESSAGE_LEN = 64_000;

  // Headers that carry credentials or session state. Matched case-insensitively
  // against header names. Anything matching is redacted to "[REDACTED]" before
  // the response is serialized into Errors.message.
  private static readonly SENSITIVE_HEADER_PATTERNS: readonly RegExp[] = [
    /^authorization$/i,
    /^proxy-authorization$/i,
    /^cookie$/i,
    /^set-cookie$/i,
    /^x-api-key$/i,
    /^x-auth-token$/i,
    /^x-csrf-token$/i,
    /^x-session-token$/i,
    /^x-access-token$/i,
    /^x-refresh-token$/i,
    /^api-key$/i,
    /^bearer$/i,
    /token/i, // catches x-amz-security-token, dropbox-api-token, etc.
  ];

  // Query-string parameters that may carry credentials. Stripped from
  // captured URLs before storing.
  private static readonly SENSITIVE_QUERY_PARAMS: readonly string[] = [
    'access_token',
    'refresh_token',
    'id_token',
    'code',
    'client_secret',
    'api_key',
    'apikey',
    'token',
    'auth',
    'signature',
    'sig',
  ];

  /**
   * Replace credential-carrying header values with "[REDACTED]". Accepts the
   * shape used by axios/undici/Node http: either a plain `Record<string, string>`
   * or a `Headers`-like object with `.forEach`. Returns a plain object — the
   * caller will JSON.stringify it.
   */
  private static redactHeaders(headers: any): Record<string, string> | undefined {
    if (headers == null) return undefined;

    const isSensitive = (name: string) =>
      PostsRepository.SENSITIVE_HEADER_PATTERNS.some((re) => re.test(name));

    const out: Record<string, string> = {};

    // Headers-API shape (fetch / undici)
    if (typeof headers.forEach === 'function' && typeof headers.get === 'function') {
      try {
        headers.forEach((value: string, name: string) => {
          out[name] = isSensitive(name) ? '[REDACTED]' : String(value);
        });
        return out;
      } catch (_) {
        // fall through to plain-object path
      }
    }

    // Plain object / axios headers
    if (typeof headers === 'object') {
      for (const [name, value] of Object.entries(headers)) {
        if (value == null) continue;
        out[name] = isSensitive(name)
          ? '[REDACTED]'
          : Array.isArray(value)
            ? value.map((v) => String(v)).join(', ')
            : String(value);
      }
      return out;
    }

    return undefined;
  }

  /**
   * Strip credential-carrying query parameters from a URL while preserving
   * the rest. Falsy input passes through unchanged. Unparseable URLs are
   * returned as-is (better to log than to drop the diagnostic info).
   */
  private static redactUrl(url: unknown): string | undefined {
    if (url == null) return undefined;
    const raw = String(url);

    try {
      // URL constructor requires absolute URL or a base. Provider SDKs use
      // absolute URLs; fall back to a synthetic base for safety.
      const u = new URL(raw, 'http://internal.invalid');
      let changed = false;
      for (const key of PostsRepository.SENSITIVE_QUERY_PARAMS) {
        if (u.searchParams.has(key)) {
          u.searchParams.set(key, '[REDACTED]');
          changed = true;
        }
      }
      // Preserve original-style URL: if synthetic base was used and unchanged,
      // hand back the raw string to avoid spurious http://internal.invalid prefix.
      if (!changed && u.origin === 'http://internal.invalid') return raw;
      return u.origin === 'http://internal.invalid'
        ? u.pathname + (u.search || '')
        : u.toString();
    } catch (_) {
      // Best-effort regex fallback for non-URL-parseable strings.
      let s = raw;
      for (const key of PostsRepository.SENSITIVE_QUERY_PARAMS) {
        const re = new RegExp(`([?&]${key}=)[^&]*`, 'gi');
        s = s.replace(re, `$1[REDACTED]`);
      }
      return s;
    }
  }

  /**
   * Walk an error and its cause chain, producing a single comprehensive
   * string suitable for the Errors.message column. We intentionally keep
   * everything in one field (rather than splitting into stack/code/type
   * columns) because:
   *   - Temporal already serializes ActivityFailure to JSON with the full
   *     cause chain, stack traces, retry state, and activity metadata.
   *   - That JSON is stored verbatim by callers that pass it through `body`,
   *     so a parallel column structure would be redundant.
   *   - One field is simpler to inspect in any admin UI / psql query.
   *
   * Output shape:
   *   [Type] (Code: 401) Message  |  [InnerType] (Code: ECONNRESET) InnerMsg  |  ...
   *   Details: <JSON of structured payloads (response bodies, rate limits, etc.)>
   *   Stack:
   *     <full stack traces of every cause-chain level — NOT truncated to 3 lines>
   */
  private extractErrorMessage(err: any): string {
    if (err == null) return '';
    if (typeof err === 'string') return this.truncateMessage(err);

    const messageParts: string[] = [];
    const stackParts: string[] = [];
    const detailParts: any[] = [];

    let current: any = err;
    const seen = new Set<any>();
    let depth = 0;
    const MAX_DEPTH = 10;

    while (current && depth < MAX_DEPTH) {
      if (typeof current === 'object' && seen.has(current)) break;
      if (typeof current === 'object') seen.add(current);

      const message = current.message || current.details?.message || '';
      const type = current.type || current.name || '';
      const code = current.code || current.status || current.statusCode || '';

      let line = '';
      if (type && type !== 'Error') line += `[${type}] `;
      if (code !== undefined && code !== null && code !== '') line += `(Code: ${code}) `;
      if (message) line += message;
      if (line) messageParts.push(line);

      // Capture the FULL stack — no .slice(0, 3) truncation. Final length is
      // capped at the very end so even a 50-frame stack survives.
      const rawStack: string | undefined = current.stackTrace || current.stack;
      if (rawStack) {
        const header = type && type !== 'Error' ? `[${type}]` : '(stack)';
        stackParts.push(`${header}\n${rawStack}`);
      }

      // Structured payloads — common shapes:
      //   - Temporal ApplicationFailure: `details` array
      //   - twitter-api-v2 ApiResponseError: `data`, `errors`, `rateLimit`
      //   - axios / undici: `response.data`, `response.status`, `config.url`
      const structured: Record<string, unknown> = {};
      if (current.details && current.details !== current.message) {
        structured.details = current.details;
      }
      if (current.data !== undefined) structured.data = current.data;
      if (current.errors !== undefined) structured.errors = current.errors;
      if (current.rateLimit !== undefined) structured.rateLimit = current.rateLimit;
      if (current.response !== undefined) {
        const r = current.response;
        structured.response = {
          status: r?.status,
          statusText: r?.statusText,
          data: r?.data,
          // CRITICAL: headers are redacted. axios/undici/twitter-api-v2 error
          // objects expose request+response headers, which routinely contain
          // `Authorization: Bearer <accessToken>` and `Set-Cookie` / session
          // tokens. Persisting these to the multi-tenant Errors table is a
          // credential exposure (any admin / support / analytics consumer
          // could impersonate the user's OAuth identity until rotation).
          headers: PostsRepository.redactHeaders(r?.headers),
        };
      }
      if (current.config?.url) {
        // Same threat: many OAuth providers historically accept
        // `?access_token=...` / `?refresh_token=...` in the URL. Strip
        // sensitive query parameters before storing.
        structured.requestUrl = PostsRepository.redactUrl(current.config.url);
        structured.requestMethod = current.config.method;
      }
      if (Object.keys(structured).length > 0) {
        detailParts.push({
          level: depth,
          type: type || undefined,
          ...structured,
        });
      }

      if (current.cause && current.cause !== current) {
        current = current.cause;
      } else if (current.originalError && current.originalError !== current) {
        current = current.originalError;
      } else {
        break;
      }
      depth++;
    }

    const sections: string[] = [];
    if (messageParts.length > 0) {
      sections.push(messageParts.join(' | '));
    }
    if (detailParts.length > 0) {
      try {
        sections.push(`Details: ${JSON.stringify(detailParts, this.replacer())}`);
      } catch (_) {}
    }
    if (stackParts.length > 0) {
      sections.push(`Stack:\n${stackParts.join('\n\n')}`);
    }

    let out = sections.join('\n');
    if (!out) {
      try {
        out = JSON.stringify(err, this.replacer());
      } catch (_) {
        out = String(err);
      }
    }

    return this.truncateMessage(out);
  }

  private truncateMessage(s: string): string {
    const max = PostsRepository.MAX_MESSAGE_LEN;
    if (s.length <= max) return s;
    return s.slice(0, max) + `\n... [truncated ${s.length - max} chars]`;
  }

  private replacer() {
    const seen = new WeakSet();
    return (_key: string, value: unknown) => {
      if (typeof value === 'object' && value !== null) {
        if (seen.has(value as object)) return '[Circular]';
        seen.add(value as object);
      }
      if (value instanceof Error) {
        return { name: value.name, message: value.message };
      }
      return value;
    };
  }

  /**
   * Record that the platform removed a Post the extension had just published
   * — the general, source-agnostic sibling of EngageSentReply's
   * markSentReplyRemoved (which covers only engage replies). `state` is left
   * PUBLISHED: the post really was published, and this is a fact about what
   * happened afterwards, not about our own publish attempt — see the
   * removedAt/removedReason comment on the Post model for why ERROR (opens
   * retryPost, nulls releaseId) and DRAFT (reads as unsent, invites a
   * duplicate) are each wrong here for the same reasons they are on the
   * EngageSentReply side.
   *
   * Callers scope the initial read by organization. The guarded write also
   * refuses controlled content if enqueue races that read.
   */
  async markPostRemoved(id: string, reason: string, releaseURL?: string | null) {
    return this._post.model.post.update({
      where: { id, sendIntentId: null, AND: [legacyExecutionWhere()] },
      data: {
        removedAt: new Date(),
        removedReason: reason,
        ...(releaseURL ? { releaseURL } : {}),
      },
    });
  }

  async changeState(id: string, state: State, err?: any, body?: any, expectedSettings?: string | null, expectedState?: State) {
    const errorMessage = err ? this.extractErrorMessage(err) : undefined;

    const update = await this._post.model.post.update({
      where: {
        id,
        ...(expectedSettings !== undefined ? { settings: expectedSettings } : {}),
        ...(expectedState ? { state: expectedState } : {}),
        AND: [legacyExecutionWhere()],
      },
      data: {
        state,
        ...(errorMessage ? { error: errorMessage } : {}),
        ...(state === 'ERROR' ? { releaseId: null } : {}),
      },
      include: {
        integration: {
          select: {
            providerIdentifier: true,
          },
        },
      },
    });

    if (state === 'ERROR' && err && body) {
      try {
        await this._errors.model.errors.create({
          data: {
            message: errorMessage || '',
            organizationId: update.organizationId,
            platform: update.integration.providerIdentifier,
            postId: update.id,
            body: typeof body === 'string' ? body : JSON.stringify(body),
          },
        });
      } catch (err) { }
    }

    return update;
  }

  async logError(id: string, err?: any, body?: any) {
    const errorMessage = err ? this.extractErrorMessage(err) : undefined;
    const post = await this._post.model.post.findUnique({
      where: { id },
      include: {
        integration: {
          select: { providerIdentifier: true },
        },
      },
    });
    if (!post) return;

    try {
      await this._errors.model.errors.create({
        data: {
          message: errorMessage || '',
          organizationId: post.organizationId,
          platform: post.integration.providerIdentifier,
          postId: post.id,
          body: body
            ? typeof body === 'string' ? body : JSON.stringify(body)
            : '',
        },
      });
    } catch (_) {}
  }

  /**
   * Log a failure WITHOUT touching Post.state — for retryable failures where
   * the queue item stays exactly as it was and may still succeed on a later
   * poll (engage's extension replies, currently). Deliberately NOT logError:
   * that method reads platform off `post.integration.providerIdentifier`,
   * which throws for any post with no bound integration — routine for
   * extension-posted rows (browser-session platforms), whose platform lives
   * on `providerIdentifier` instead (see that column's comment on the Post
   * model). Falls back to the caller-supplied `platform` only if neither
   * column has one.
   */
  async logRetryableFailure(
    id: string,
    platform: string | undefined,
    err?: any,
    body?: any
  ) {
    const errorMessage = err ? this.extractErrorMessage(err) : undefined;
    const post = await this._post.model.post.findUnique({
      where: { id },
      select: {
        organizationId: true,
        providerIdentifier: true,
        integration: { select: { providerIdentifier: true } },
      },
    });
    if (!post) return;

    try {
      await this._errors.model.errors.create({
        data: {
          message: errorMessage || '',
          organizationId: post.organizationId,
          platform:
            post.integration?.providerIdentifier ||
            post.providerIdentifier ||
            platform ||
            'unknown',
          postId: id,
          body: body
            ? typeof body === 'string' ? body : JSON.stringify(body)
            : '',
        },
      });
    } catch (_) {}
  }

  async changeDate(orgId: string, id: string, date: string) {
    const previous = await this._post.model.post.findFirst({ where: { organizationId: orgId, id, sendIntentId: null }, select: { sendTarget: true } });
    return this._post.model.post.update({
      where: {
        organizationId: orgId,
        id,
        sendIntentId: null,
        sendTarget: { equals: previous?.sendTarget ?? Prisma.AnyNull },
      },
      data: {
        publishDate: dayjs(date).toDate(),
        sendTarget: withPublishNowRequestedAt(previous?.sendTarget, null),
      },
    });
  }

  countPostsFromDay(orgId: string, date: Date) {
    return this._post.model.post.count({
      where: {
        organizationId: orgId,
        parentPostId: null,
        publishDate: {
          gte: date,
        },
        OR: [
          {
            deletedAt: null,
            state: {
              in: ['QUEUE'],
            },
          },
          {
            state: 'PUBLISHED',
          },
        ],
      },
    });
  }

  /**
   * Live DRAFT roots for an org, optionally scoped to one project.
   *
   * `deletedAt: null` is the point of the query, not a detail: re-running an
   * operation plan soft-deletes the previous run's drafts (the supersede sweep
   * in operation-plan.repository), so counting deleted rows would let a project
   * that merely refreshes its plan each month fill its own quota with rows
   * nothing can see any more.
   *
   * Roots only (`parentPostId: null`), matching countPostsFromDay: a thread is
   * one draft to the user, not one per segment.
   */
  countLiveDrafts(orgId: string, projectId?: string | null) {
    return this._post.model.post.count({
      where: {
        organizationId: orgId,
        state: 'DRAFT',
        deletedAt: null,
        parentPostId: null,
        ...(projectId ? { projectId } : {}),
      },
    });
  }

  /** Save the editor's complete original autonomous chain under the existing admission fences. */
  async editAutonomousQueuedPost(organizationId: string, input: {
    state: 'draft' | 'schedule' | 'now'; date: string; body: PostBody;
    tags: { value: string; label: string }[]; inter?: number; source?: PostSource;
    projectId?: string; publishMethod?: PublishMethod; userId: string; requestId: string; shortLink?: boolean;
  }, prepare?: (body: PostBody) => Promise<PostBody>): Promise<{ previousPost: string | undefined; posts: Post[]; withdrewSchedule?: boolean }> {
    if (!this._tx || !this._sendModes) throw new ServiceUnavailableException('SEND_DRAFT_TRANSACTION_REQUIRED');
    return sendTransaction(this._tx.model, async tx => {
      await this._sendModes!.assertAutonomousIn(tx, organizationId);
      const member = await tx.userOrganization.findUnique({ where: { userId_organizationId: { userId: input.userId, organizationId } } });
      if (!member || member.disabled) throw new ForbiddenException('ORGANIZATION_MEMBERSHIP_REQUIRED');
      const rootId = input.body.value[0]?.id;
      const root = rootId ? await tx.post.findFirst({ where: { id: rootId, organizationId, parentPostId: null, deletedAt: null } }) : null;
      if (!root || !input.requestId || root.projectId !== input.projectId || (input.body.group && input.body.group !== root.group)) throw new ConflictException('SEND_CONTENT_CHANGED');
      const key = { organizationId, userId: input.userId, operation: `autonomous-post-edit:${root.id}`, requestId: input.requestId };
      const hash = sendHash({ ...input, date: input.state === 'now' ? null : input.date });
      const receipt = await tx.sendMutationReceipt.findUnique({ where: { organizationId_userId_operation_requestId: key } });
      if (receipt) {
        if (receipt.requestHash !== hash) throw new ConflictException('SEND_IDEMPOTENCY_CONFLICT');
        return receipt.result as unknown as { previousPost: string; posts: Post[] };
      }
      if (!Number.isSafeInteger(input.body.expectedRouteRevision) || !Number.isSafeInteger(input.body.expectedContentRevision) || root.routeRevision !== input.body.expectedRouteRevision || root.contentRevision !== input.body.expectedContentRevision) throw new ConflictException('SEND_CONTENT_REVISION_CONFLICT');
      const protectedIds = new Set(await this._sendModes!.activeLegacyPostIdsIn(tx, organizationId));
      const rows = await tx.post.findMany({ where: { organizationId, group: root.group, deletedAt: null } });
      const chain = [root];
      while (true) {
        const children = rows.filter(post => post.parentPostId === chain[chain.length - 1].id);
        if (!children.length) break;
        if (children.length !== 1 || chain.some(post => post.id === children[0].id)) throw new ConflictException('INVALID_SEND_CHAIN');
        chain.push(children[0]);
      }
      if (chain.some(post => !['QUEUE','DRAFT'].includes(post.state) || !isLegacyExecution(post.executionProtocol) || post.sendIntentId || post.releaseId || post.releaseURL || post.claimedAt || protectedIds.has(post.id) || post.projectId !== root.projectId || post.providerIdentifier !== root.providerIdentifier)) throw new ConflictException('CONTENT_NOT_EDITABLE');
      const sideEffects = await tx.sendMutationReceipt.findMany({ where: { organizationId, operation: 'autonomous-side-effect' } });
      if (sideEffects.some(row => { const result = row.result as { postIds?: string[]; status?: string }; return result.postIds?.some(id => chain.some(post => post.id === id)) && result.status !== 'NOT_SUBMITTED'; })) throw new ConflictException('CONTENT_NOT_EDITABLE');
      const ids = input.body.value.map(value => value.id);
      if (ids.some(id => !id) || new Set(ids).size !== ids.length) throw new ConflictException('INVALID_SEND_CHAIN');
      for (const id of ids) {
        const existing = rows.find(post => post.id === id) ?? await tx.post.findUnique({ where: { id } });
        if (existing && !chain.some(post => post.id === id)) throw new ConflictException('CONTENT_ROOT_CONFLICT');
      }
      for (const post of chain.filter(post => !ids.includes(post.id))) {
        const changed = await tx.post.updateMany({ where: { id: post.id, organizationId, state: post.state, claimedAt: null, releaseId: null, releaseURL: null, sendIntentId: null, routeRevision: post.routeRevision, contentRevision: post.contentRevision }, data: { deletedAt: new Date(), parentPostId: null } });
        if (changed.count !== 1) throw new ConflictException('SEND_CONTENT_CHANGED');
      }
      const saved = await this.createOrUpdatePost(input.state, organizationId, input.date,
        { ...(prepare ? await prepare(input.body) : input.body), group: root.group }, input.tags, input.inter, input.source,
        input.projectId, input.publishMethod, tx, 'AUTONOMOUS', { userId: input.userId, legacyEdit: chain });
      for (const post of saved.posts) {
        const changed = await tx.post.update({ where: { id: post.id, organizationId }, data: { routeRevision: root.routeRevision + 1, contentRevision: root.contentRevision + 1,
          ...(input.body.accountSelectionMode === 'INHERIT' ? { integrationId: null, accountSelectionMode: 'INHERIT' } : {}) } });
        Object.assign(post, changed);
      }
      await tx.sendMutationReceipt.create({ data: { ...key, requestHash: hash, result: JSON.parse(JSON.stringify(saved)) } });
      return saved;
    });
  }

  async createOrUpdatePost(
    state: 'draft' | 'schedule' | 'now',
    orgId: string,
    date: string,
    body: PostBody,
    tags: { value: string; label: string }[],
    inter?: number,
    source?: PostSource,
    projectId?: string,
    publishMethod?: PublishMethod,
    tx?: Prisma.TransactionClient,
    admissionMode?: 'AUTONOMOUS' | 'CONTROLLED',
    draftContext?: { userId?: string; existingOnly?: boolean; requestId?: string; intentEditId?: string; legacyEdit?: Array<Pick<Post, 'id' | 'routeRevision' | 'contentRevision'>> }
  ): Promise<{ previousPost: string | undefined; posts: Post[]; withdrewSchedule?: boolean }> {
    let restrictToUnclaimedDrafts = false;
    let protectedLegacyIds: string[] = [];
    if (this._sendModes && (admissionMode || state === 'draft')) {
      if (!tx) {
        if (!this._tx) throw new ServiceUnavailableException('SEND_DRAFT_TRANSACTION_REQUIRED');
        return sendTransaction(this._tx.model, client => this.createOrUpdatePost(
          state, orgId, date, body, tags, inter, source, projectId, publishMethod, client, admissionMode, draftContext
        ));
      }
      const mode = admissionMode === 'CONTROLLED'
        ? await this._sendModes.assertControlledIn(tx, orgId)
        : state !== 'draft' || admissionMode === 'AUTONOMOUS'
          ? await this._sendModes.assertAutonomousIn(tx, orgId)
          : await this._sendModes.lockModeIn(tx, orgId);
      const localVideos = body.value.filter(value => value.image?.some(media => media.storageType === 'local_opfs'));
      if (localVideos.length) {
        if (mode.mode !== 'CONTROLLED') throw new BadRequestException('LOCAL_VIDEO_CONTROLLED_REQUIRED');
        await assertLocalVideosAvailableIn(tx, orgId, localVideos.map(value => JSON.stringify(value.image)));
      }
      if (!admissionMode && state === 'draft') {
        restrictToUnclaimedDrafts = !!(mode.transition || mode.legacyDrain);
      }
      if (state === 'draft' || mode.transition || mode.legacyDrain)
        protectedLegacyIds = await this._sendModes.activeLegacyPostIdsIn(tx, orgId);
    }
    if ((body.accountSelectionMode === 'INHERIT' && body.integration?.id) ||
        (body.accountSelectionMode === 'EXPLICIT' && !body.integration?.id))
      throw new BadRequestException('SEND_ACCOUNT_SELECTION_CONFLICT');
    let clearSelection = !draftContext?.intentEditId && !draftContext?.legacyEdit && body.accountSelectionMode === 'INHERIT' && body.value.some((value) => !!value.id);
    if (clearSelection && (!Number.isSafeInteger(body.expectedRouteRevision) ||
        body.expectedRouteRevision! < 0 || body.expectedRouteRevision! > 2147483646))
      throw new BadRequestException('SEND_ROUTE_REVISION_REQUIRED');
    if (clearSelection && !tx) {
      if (!this._tx) throw new ServiceUnavailableException('SEND_DRAFT_TRANSACTION_REQUIRED');
      return sendTransaction(this._tx.model, (client) => this.createOrUpdatePost(
        state, orgId, date, body, tags, inter, source, projectId, publishMethod, client, admissionMode, draftContext
      ));
    }
    let withdrewSchedule = false;
    let withdrawalReceipt: {
      key: { organizationId: string; userId: string; operation: string; requestId: string };
      requestHash: string;
    } | undefined;
    const withdrawalIds = new Set<string>();
    if (state === 'draft' && !admissionMode && tx && !draftContext?.legacyEdit) {
      const rootId = body.value[0]?.id;
      const root = rootId ? await tx.post.findFirst({
        where: { id: rootId, organizationId: orgId },
      }) : null;
      if (root && restrictToUnclaimedDrafts && (root.sendIntentId || root.releaseId ||
          root.releaseURL || root.claimedAt || protectedLegacyIds.includes(root.id)))
        throw new ConflictException('SEND_MODE_TRANSITION_PENDING');
      const requestHash = sendHash({ date, body: { ...body, itemKey: undefined }, tags, inter, source, projectId, publishMethod });
      const receiptKey = root && draftContext?.userId ? {
        organizationId: orgId, userId: draftContext.userId,
        operation: `draft-withdrawal:${root.id}`,
        requestId: draftContext.requestId ?? requestHash,
      } : undefined;
      let receipt = receiptKey ? await tx.sendMutationReceipt.findUnique({
        where: { organizationId_userId_operation_requestId: receiptKey },
      }) : null;
      if (receipt && receipt.requestHash !== requestHash)
        throw new ConflictException('SEND_IDEMPOTENCY_CONFLICT');
      if (!receipt && root?.state === 'DRAFT' && receiptKey) {
        // Independently opened dialogs have distinct request IDs for the same withdrawal.
        const matches = await tx.sendMutationReceipt.findMany({ where: {
          organizationId: orgId, operation: receiptKey.operation, requestHash,
        } });
        receipt = matches.map(match => ({
          receipt: match,
          revision: (match.result as { segments?: { revision: number }[] }).segments?.[0]?.revision ?? -1,
        })).sort((left, right) => right.revision - left.revision)[0]?.receipt ?? null;
      }
      if (draftContext?.existingOnly || (root && root.state !== 'DRAFT') || receipt) {
        if (!root || root.deletedAt || root.parentPostId ||
            !['QUEUE', 'DRAFT'].includes(root.state) ||
            (projectId !== undefined && root.projectId !== projectId) ||
            (body.group && body.group !== root.group))
          throw new ConflictException('LEGACY_SCHEDULE_NOT_CANCELLABLE');
        const member = draftContext?.userId ? await tx.userOrganization.findUnique({
          where: { userId_organizationId: { userId: draftContext.userId, organizationId: orgId } },
        }) : null;
        if (!member || member.disabled) throw new ForbiddenException('SEND_POLICY_OWNER_REQUIRED');
        const groupPosts = await tx.post.findMany({
          where: { organizationId: orgId, group: root.group, deletedAt: null },
        });
        const chain = [root];
        while (true) {
          const children = groupPosts.filter(post => post.parentPostId === chain[chain.length - 1].id);
          if (!children.length) break;
          if (children.length !== 1 || chain.some(post => post.id === children[0].id))
            throw new ConflictException('INVALID_SEND_CHAIN');
          chain.push(children[0]);
        }
        if (chain.length !== body.value.length || chain.some((post, index) =>
            post.id !== body.value[index].id || post.projectId !== root.projectId ||
            post.providerIdentifier !== root.providerIdentifier ||
            !['QUEUE', 'DRAFT'].includes(post.state) || !isLegacyExecution(post.executionProtocol) ||
            post.sendIntentId || post.releaseId || post.releaseURL || post.claimedAt ||
            protectedLegacyIds.includes(post.id)))
          throw new ConflictException('LEGACY_SCHEDULE_NOT_CANCELLABLE');
        if (receipt) {
          const saved = receipt.result as { segments?: { id: string; revision: number; routeRevision: number }[] };
          if (saved.segments?.length !== chain.length || chain.some((post, index) =>
              post.state !== 'DRAFT' || post.id !== saved.segments![index].id ||
              post.contentRevision !== saved.segments![index].revision ||
              post.routeRevision !== saved.segments![index].routeRevision))
            throw new ConflictException('SEND_DRAFT_CHANGED');
          return { previousPost: root.id, posts: chain, withdrewSchedule: true };
        }
        if (clearSelection) {
          // An unchanged inherited route is not an account-clear mutation.
          if (chain.some(post => post.integrationId || post.routeRevision !== body.expectedRouteRevision))
            throw new ConflictException('SEND_DRAFT_ROUTE_CHANGED');
          clearSelection = false;
        }
        withdrawalReceipt = { key: receiptKey!, requestHash };
        // Compare every segment in the same transaction as the draft write.
        for (const post of chain) withdrawalIds.add(post.id);
        withdrewSchedule = true;
        body = { ...body, group: root.group };
      }
    } else if (draftContext?.existingOnly) {
      throw new ServiceUnavailableException('SEND_DRAFT_TRANSACTION_REQUIRED');
    }
    const posts: Post[] = [];
    // Reuse existing group when editing, new UUID only for fresh posts.
    // This keeps published clones in the same group as the original.
    const uuid = body.group || uuidv4();

    for (const value of body.value) {
      const id = value.id || uuidv4();
      if (value.id && protectedLegacyIds.includes(id))
        throw new ConflictException('SEND_MODE_TRANSITION_PENDING');
      if (restrictToUnclaimedDrafts && value.id && !withdrawalIds.has(id)) {
        const existing = await tx!.post.findFirst({ where: { id, organizationId: orgId } });
        if (existing && (existing.state !== 'DRAFT' || existing.sendIntentId || existing.releaseId || protectedLegacyIds.includes(existing.id)))
          throw new ConflictException('SEND_MODE_TRANSITION_PENDING');
      }
      if (clearSelection && value.id) {
        const existing = await tx!.post.findFirst({ where: { id, organizationId: orgId } });
        if (existing && (existing.state !== 'DRAFT' || existing.sendIntentId || existing.releaseId ||
            existing.routeRevision !== body.expectedRouteRevision))
          throw new ConflictException('SEND_DRAFT_ROUTE_CHANGED');
        if (!existing && body.expectedRouteRevision !== 0)
          throw new ConflictException('SEND_DRAFT_ROUTE_CHANGED');
      }
      // settings is written wholesale, and for a post with NO integration
      // `providerIdentifier` (persisted below) is the only record of its
      // platform (operation-plan posts, published by the extension) — erasing it
      // would make the post unpublishable. mapTypeToPost guarantees it is
      // present on every path into here: it overwrites it from the bound
      // account, and rejects an accountless post that doesn't carry its own.
      const previous = value.id ? await (tx?.post ?? this._post.model.post).findFirst({
        where: { id, organizationId: orgId },
        select: { sendTarget: true, operationPlanId: true, providerIdentifier: true, deletedAt: true, contentRevision: true, settings: true },
      }) : null;
      const planRedditRoot = !posts.length && previous?.operationPlanId && previous.providerIdentifier === 'reddit' ? previous : null;
      if (planRedditRoot) {
        if (planRedditRoot.deletedAt ||
            (body.expectedContentRevision !== undefined && body.expectedContentRevision !== planRedditRoot.contentRevision)) {
          throw new ConflictException('SEND_CONTENT_REVISION_CONFLICT');
        }
        const settings = prepareRedditPlanEdit(planRedditRoot.settings, JSON.stringify(body.settings));
        const block = redditPlanScheduleBlock({ providerIdentifier: 'reddit', settings });
        if (block && state !== 'draft') throw new BadRequestException(block);
        body = { ...body, settings: JSON.parse(settings) };
      }
      const previousTarget = previous?.sendTarget ?? null;
      const updateData = (type: 'create' | 'update') => ({
        publishDate: dayjs(date).toDate(),
        sendTarget: withPublishNowRequestedAt(type === 'update' ? previousTarget : null, state === 'now' && !posts.length ? dayjs(date).toDate() : null),
        // Persist explicit input provenance; a later enqueue must not guess from a non-null FK.
        ...(body.integration?.id
          ? { accountSelectionMode: 'EXPLICIT' }
          : type === 'create' ? { accountSelectionMode: 'INHERIT' } : {}),
        // integrationId is nullable: an operation-plan post for an unconnected
        // platform has no account and is published by the extension. Connect
        // only what the caller actually sent — omitting the key on an update
        // leaves the existing link alone rather than clearing it.
        ...(body.integration?.id
          ? {
            integration: {
              connect: {
                id: body.integration.id,
                organizationId: orgId,
              },
            },
          }
          : {}),
        ...(posts?.[posts.length - 1]?.id
          ? {
            parentPost: {
              connect: {
                id: posts[posts.length - 1]?.id,
              },
            },
          }
          : type === 'update'
            ? {
              parentPost: {
                disconnect: true,
              },
            }
            : {}),
        content: value.content,
        delay: value.delay || 0,
        group: uuid,
        intervalInDays: withdrewSchedule ? null : inter ? +inter : null,
        ...(type === 'create' ? { source: source || 'calendar' } : {}),
        approvedSubmitForOrder: APPROVED_SUBMIT_FOR_ORDER.NO,
        state: state === 'draft' ? ('DRAFT' as const) : ('QUEUE' as const),
        ...(admissionMode === 'CONTROLLED' ? { executionProtocol: 'ACCOUNT_BOUND_V1' } : {}),
        releaseId: null,
        releaseURL: null,
        error: null,
        image: JSON.stringify(value.image),
        settings: JSON.stringify(body.settings),
        organization: {
          connect: {
            id: orgId,
          },
        },
        // Opaque aisee-core products.id, attribution set at creation time
        // (default null = legacy, non-project post). Unlike source/etc.
        // above, an update only touches it when the caller explicitly
        // passes one — omitting projectId on an edit must not silently
        // clear an existing post's project attribution.
        ...(type === 'create'
          ? { projectId: projectId ?? null }
          : projectId !== undefined
            ? { projectId }
            : {}),
        // Send-path decision. Like projectId: a create defaults it (null =
        // fall back to the platform-capability check at publish time); an edit
        // only touches it when the caller explicitly passes one, so omitting it
        // never silently clears an existing post's method.
        ...(type === 'create'
          ? { publishMethod: publishMethod ?? null }
          : publishMethod !== undefined
            ? { publishMethod }
            : {}),
        // Persisted platform: integration.providerIdentifier when bound, else the
        // caller-supplied value. The HTTP controllers resolve this onto
        // `body.providerIdentifier` via mapTypeToPost, but several internal
        // callers (engage replies, autopost, the chat scheduling tool) build the
        // body by hand and only carry the platform in `settings.__type` — fall
        // back to it so their rows are stamped too, not left null. Written
        // wholesale like settings, on both create and update.
        providerIdentifier:
          body.providerIdentifier ?? (body.settings as any)?.__type ?? null,
        // Persisted headline for the title-submitting platforms. Only the
        // operation-plan materializer used to write this, so every post
        // created through the API arrived with Post.title null and the title
        // reachable ONLY inside settings — where it sits differs per platform
        // (see titleFromSettings), which is exactly how the extension ended up
        // rejecting Reddit posts as titleless. Written wholesale like settings
        // (the DTO carries no title of its own): settings IS the caller's
        // title, so re-deriving on update keeps the two from diverging.
        title:
          titleFromSettings(
            body.providerIdentifier ?? (body.settings as any)?.__type,
            body.settings as any
          ) ?? null,
      });

      posts.push(
        await (tx?.post ?? this._post.model.post).upsert({
          where: {
            id,
            organizationId: orgId,
            ...(planRedditRoot ? { contentRevision: planRedditRoot.contentRevision, deletedAt: null } : {}),
            ...(restrictToUnclaimedDrafts && !withdrawalIds.has(id) ? { state: 'DRAFT', releaseId: null } : {}),
            ...(withdrawalIds.has(id) ? {
              state: { in: ['QUEUE', 'DRAFT'] }, deletedAt: null,
              releaseId: null, releaseURL: null, claimedAt: null,
              projectId: projectId ?? undefined, group: uuid,
            } : {}),
            ...(draftContext?.legacyEdit?.some(post => post.id === id) ? {
              state: { in: ['QUEUE', 'DRAFT'] }, deletedAt: null, claimedAt: null,
              releaseId: null, releaseURL: null, sendIntentId: null,
              routeRevision: draftContext.legacyEdit.find(post => post.id === id)!.routeRevision,
              contentRevision: draftContext.legacyEdit.find(post => post.id === id)!.contentRevision,
              AND: [legacyExecutionWhere()],
            } : {}),
            ...(clearSelection ? {
              state: 'DRAFT', sendIntentId: null, releaseId: null, routeRevision: body.expectedRouteRevision,
            } : draftContext?.intentEditId
              ? { sendIntentId: draftContext.intentEditId, deletedAt: null, releaseId: null, releaseURL: null, claimedAt: null }
              : admissionMode === 'CONTROLLED'
              ? { sendIntentId: null, state: 'DRAFT', releaseId: null }
              : { sendIntentId: null, AND: [legacyExecutionWhere()] }),
          },
          create: { id, ...updateData('create') },
          update: {
            ...updateData('update'),
            contentRevision: { increment: 1 },
            ...(clearSelection ? {
              accountSelectionMode: 'INHERIT', integration: { disconnect: true },
              sendTarget: Prisma.DbNull, bindingSource: null, bindingSourceRevision: null,
              accountResolution: 'DRAFT', routeRevision: { increment: 1 },
            } : {}),
            lastMessage: {
              disconnect: true,
            },
            submittedForOrder: {
              disconnect: true,
            },
          },
        })
      );

      if (posts.length === 1) {
        await (tx?.tagsPosts ?? this._tagsPosts.model.tagsPosts).deleteMany({
          where: {
            post: {
              id: posts[0].id,
            },
          },
        });

        if (tags.length) {
          const tagsList = await (tx?.tags ?? this._tags.model.tags).findMany({
            where: {
              orgId: orgId,
              name: {
                in: tags.map((tag) => tag.label).filter((f) => f),
              },
            },
          });

          if (tagsList.length) {
            await (tx?.post ?? this._post.model.post).update({
              where: {
                id: posts[posts.length - 1].id,
              },
              data: {
                tags: {
                  createMany: {
                    data: tagsList.map((tag) => ({
                      tagId: tag.id,
                    })),
                  },
                },
              },
            });
          }
        }
      }
    }

    const previousPost = body.group
      ? (
        await (tx?.post ?? this._post.model.post).findFirst({
          where: {
            group: body.group,
            deletedAt: null,
            parentPostId: null,
          },
          select: {
            id: true,
          },
        })
      )?.id!
      : undefined;

    if (withdrawalReceipt) {
      await tx!.sendMutationReceipt.create({ data: {
        ...withdrawalReceipt.key, requestHash: withdrawalReceipt.requestHash,
        result: { segments: posts.map(post => ({ id: post.id, revision: post.contentRevision, routeRevision: post.routeRevision })) },
      } });
    }
    return { previousPost, posts, withdrewSchedule };
  }

  async submit(id: string, order: string, buyerOrganizationId: string) {
    return this._post.model.post.update({
      where: {
        id,
      },
      data: {
        submittedForOrderId: order,
        approvedSubmitForOrder: 'WAITING_CONFIRMATION',
        submittedForOrganizationId: buyerOrganizationId,
      },
      select: {
        id: true,
        description: true,
        submittedForOrder: {
          select: {
            messageGroupId: true,
          },
        },
      },
    });
  }

  updateMessage(id: string, messageId: string) {
    return this._post.model.post.update({
      where: {
        id,
      },
      data: {
        lastMessageId: messageId,
      },
    });
  }

  async hasRecurringOriginalInGroup(group: string): Promise<boolean> {
    const count = await this._post.model.post.count({
      where: {
        group,
        intervalInDays: { not: null },
        deletedAt: null,
      },
    });
    return count > 0;
  }

  async resetPostForRetry(id: string, orgId: string, tx?: Prisma.TransactionClient): Promise<boolean> {
    if (this._sendModes && !tx) {
      if (!this._tx) throw new ServiceUnavailableException('SEND_DRAFT_TRANSACTION_REQUIRED');
      return sendTransaction(this._tx.model, async client => {
        await this._sendModes!.assertAutonomousIn(client, orgId);
        return this.resetPostForRetry(id, orgId, client);
      });
    }
    const result = await (tx?.post ?? this._post.model.post).updateMany({
      where: {
        id,
        organizationId: orgId,
        sendIntentId: null,
        AND: [legacyExecutionWhere()],
        state: 'ERROR',
        deletedAt: null,
      },
      data: {
        state: 'QUEUE',
        releaseId: null,
        error: null,
      },
    });
    return result.count > 0;
  }

  getPostById(id: string, org?: string) {
    return this._post.model.post.findUnique({
      where: {
        id,
        ...(org ? { organizationId: org } : {}),
      },
      include: {
        integration: true,
        submittedForOrder: {
          include: {
            posts: {
              where: {
                state: 'PUBLISHED',
              },
            },
            ordersItems: true,
            seller: {
              select: {
                id: true,
                account: true,
              },
            },
          },
        },
      },
    });
  }

  findAllExistingCategories() {
    return this._popularPosts.model.popularPosts.findMany({
      select: {
        category: true,
      },
      distinct: ['category'],
    });
  }

  findAllExistingTopicsOfCategory(category: string) {
    return this._popularPosts.model.popularPosts.findMany({
      where: {
        category,
      },
      select: {
        topic: true,
      },
      distinct: ['topic'],
    });
  }

  findPopularPosts(category: string, topic?: string) {
    return this._popularPosts.model.popularPosts.findMany({
      where: {
        category,
        ...(topic ? { topic } : {}),
      },
      select: {
        content: true,
        hook: true,
      },
    });
  }

  createPopularPosts(post: {
    category: string;
    topic: string;
    content: string;
    hook: string;
  }) {
    return this._popularPosts.model.popularPosts.create({
      data: {
        category: 'category',
        topic: 'topic',
        content: 'content',
        hook: 'hook',
      },
    });
  }

  async getPostsCountsByDates(
    orgId: string,
    times: number[],
    date: dayjs.Dayjs
  ) {
    const dates = await this._post.model.post.findMany({
      where: {
        deletedAt: null,
        organizationId: orgId,
        publishDate: {
          in: times.map((time) => {
            return date.clone().add(time, 'minutes').toDate();
          }),
        },
      },
    });

    return times.filter(
      (time) =>
        date.clone().add(time, 'minutes').isAfter(dayjs.utc()) &&
        !dates.find((dateFind) => {
          return (
            dayjs
              .utc(dateFind.publishDate)
              .diff(date.clone().startOf('day'), 'minutes') == time
          );
        })
    );
  }

  async getComments(postId: string) {
    return this._comments.model.comments.findMany({
      where: {
        postId,
      },
      orderBy: {
        createdAt: 'asc',
      },
    });
  }

  async getTags(orgId: string) {
    return this._tags.model.tags.findMany({
      where: {
        orgId,
      },
    });
  }

  createTag(orgId: string, body: CreateTagDto) {
    return this._tags.model.tags.create({
      data: {
        orgId,
        name: body.name,
        color: body.color,
      },
    });
  }

  editTag(id: string, orgId: string, body: CreateTagDto) {
    return this._tags.model.tags.update({
      where: {
        id,
      },
      data: {
        name: body.name,
        color: body.color,
      },
    });
  }

  createComment(
    orgId: string,
    userId: string,
    postId: string,
    content: string
  ) {
    return this._comments.model.comments.create({
      data: {
        organizationId: orgId,
        userId,
        postId,
        content,
      },
    });
  }

  async getPostByForWebhookId(postId: string) {
    return this._post.model.post.findMany({
      where: {
        id: postId,
        deletedAt: null,
        parentPostId: null,
      },
      select: {
        id: true,
        content: true,
        publishDate: true,
        releaseURL: true,
        state: true,
        integration: {
          select: {
            id: true,
            name: true,
            providerIdentifier: true,
            picture: true,
            profile: true,
            type: true,
          },
        },
      },
    });
  }

  async getPostsSince(orgId: string, since: string) {
    return this._post.model.post.findMany({
      where: {
        organizationId: orgId,
        publishDate: {
          gte: new Date(since),
        },
        deletedAt: null,
        parentPostId: null,
      },
      select: {
        id: true,
        content: true,
        publishDate: true,
        releaseURL: true,
        state: true,
        integration: {
          select: {
            id: true,
            name: true,
            providerIdentifier: true,
            picture: true,
            profile: true,
            type: true,
          },
        },
      },
    });
  }

  /**
   * Of the given candidate post ids (what the user is currently viewing), return
   * only those DUE for a metrics fetch: owned by the org, published, still inside
   * the monitoring window (`publishDate >= windowStart`), and either never
   * fetched or last fetched before `intervalCutoff`. This is the server-side
   * "visible ∩ due" gate behind the demand-driven extension fetch.
   */
  getDueMetricsPosts(
    organizationId: string,
    ids: string[],
    windowStart: Date,
    intervalCutoff: Date
  ) {
    return this._post.model.post.findMany({
      where: {
        id: { in: ids },
        organizationId,
        deletedAt: null,
        state: State.PUBLISHED,
        // The platform took it down, so there is nothing left to read. Filtered
        // here and NOT in the display queries (getPosts / getPostsList), which
        // must keep showing the post — see the Post.removedAt note in the
        // schema: `state` stays PUBLISHED on purpose, and removal is a separate
        // axis meaning "it was sent, and this is what happened after".
        //
        // Without this clause a removed post is due FOREVER: ingest is what
        // stamps lastMetricsFetchAt, an unreadable post never reaches ingest,
        // so `lastMetricsFetchAt IS NULL` keeps matching for the whole
        // monitoring window. Mirrors findPendingEngageMetrics /
        // findEngageRepliesByPostIds, which have always filtered this way.
        removedAt: null,
        publishDate: { gte: windowStart },
        OR: [
          { lastMetricsFetchAt: null },
          { lastMetricsFetchAt: { lt: intervalCutoff } },
        ],
      },
      select: {
        id: true,
        source: true,
        publishDate: true,
        lastMetricsFetchAt: true,
        releaseURL: true,
        integrationId: true,
        // Identity for the extension's Sync Activity list, which is otherwise
        // a column of opaque post ids: a person checking "did MY post sync?"
        // needs to recognise the row. `content` is the post body as stored
        // (HTML for the rich-text platforms); the extension strips tags and
        // truncates for display rather than the server shaping it here, so
        // this stays the same field every other caller reads.
        title: true,
        content: true,
        integration: {
          select: { id: true, name: true, providerIdentifier: true, picture: true, profile: true },
        },
      },
    });
  }

  /**
   * Extension publish-due: QUEUE posts due to publish (publishDate <= now) on an
   * extension-routed integration, that the browser extension should publish
   * in-browser. ROOTS only — a thread's children are never offered on their own;
   * they ride along as extra segments of their anchor's item (see
   * getExtensionPublishChainNodes), which is also why they cannot be claimed
   * twice. Ordered oldest-first so a backlog drains in schedule order.
   */
  /**
   * WHERE for "this QUEUE post is due to be published by the extension": due +
   * single-segment root, routed to the extension. Two ways it routes:
   *   (1) publishMethod = EXTENSION — the explicit decision written at schedule
   *       time. Works even when integrationId is null (operation-plan posts
   *       route by settings.__type, not an OAuth integration), so this branch
   *       carries NO integration constraint.
   *   (2) publishMethod = null (legacy/unset) — fall back to the platform-
   *       capability routing: an extension-routed integration. Preserves the
   *       original behaviour for posts created before publishMethod existed.
   *   (3) publishMethod = null on a post with NO integration at all, whose own
   *       providerIdentifier is extension-routed. Same fallback as (2) for a
   *       post that has a platform but no account — the case (2)'s integration
   *       join structurally cannot express.
   */
  private extensionDueWhere(
    organizationId: string,
    providerIdentifiers: string[],
    now: Date
  ): Prisma.PostWhereInput {
    return {
      ...this.extensionRoutedWhere(organizationId, providerIdentifiers),
      publishDate: { lte: now },
    };
  }

  /**
   * The same predicate WITHOUT the due cutoff: "this QUEUE post belongs to the
   * extension publish queue", whenever it is scheduled for.
   *
   * Split out of {@link extensionDueWhere} so counting the backlog can ask for
   * the not-yet-due half with exactly the routing, exclusion and roots-only
   * rules the due half uses. Keeping the two definitions apart is how a post
   * ends up counted as "scheduled ahead" and then never offered when its time
   * comes — one predicate, two windows.
   */
  private extensionRoutedWhere(
    organizationId: string,
    providerIdentifiers: string[]
  ): Prisma.PostWhereInput {
    const routes =
      PostsRepository.extensionRouteBranches(providerIdentifiers);
    return {
      organizationId,
      AND: [legacyExecutionWhere()],
      deletedAt: null,
      state: State.QUEUE,
      parentPostId: null, // roots only — children ride along as segments
      // Two exclusions, both for the same failure mode: a post the extension
      // would be handed and could never complete stays QUEUE and is re-offered
      // on every poll, forever.
      //
      //  • Engage replies — the due-item shape carries no reply target, so the
      //    extension would publish one as a brand-NEW post (X) or reject it for
      //    lacking a subreddit (Reddit). Stamped publishMethod=API at creation
      //    now, but legacy rows predate the stamp, so exclude by source too.
      //  • Reddit posts still PARKED awaiting a community. `settings` is a JSON
      //    string column, so this matches the marker's key as a raw substring —
      //    the key is a shared constant (REDDIT_TARGET_PENDING_KEY) precisely
      //    because this filter and the writer must agree on its spelling.
      //    Resolution REPLACES the marker with `subreddit` in one write, so a
      //    post becomes eligible the moment it is genuinely publishable.
      NOT: {
        OR: [
          { source: 'engage' },
          { settings: { contains: `"${REDDIT_TARGET_PENDING_KEY}"` } },
        ],
      },
      // Exclude recurring ORIGINALS (intervalInDays > 0): they are permanent
      // QUEUE templates published via the clone-per-cycle mechanism, which is a
      // Temporal-only path. Handing one to the extension would loop — the
      // extension-published backfill (updatePost) rejects a recurring original,
      // so it never leaves QUEUE and gets re-offered every poll. Non-recurring
      // posts and per-cycle clones both have intervalInDays = null and still match.
      intervalInDays: null,
      OR: routes,
    };
  }

  private static readonly PUBLISH_PRIORITY_ORDER: Prisma.PostOrderByWithRelationInput[] = [
    { publishDate: 'asc' },
    { id: 'asc' },
  ];

  private static readonly EXTENSION_DUE_SELECT = {
    id: true,
    executionProtocol: true,
    sendIntentId: true,
    sendTarget: true,
    accountSelectionMode: true,
    // One group = one channel's anchor + its thread chain. It is how a claimed
    // root is expanded into its segments (getExtensionPublishChainNodes) and how
    // the whole chain is settled once the extension reports back.
    group: true,
    content: true,
    image: true,
    settings: true,
    title: true,
    publishDate: true,
    publishMethod: true,
    providerIdentifier: true,
    integration: {
      // internalId + profile identify WHICH account on the platform this post
      // belongs to. The extension publishes with whatever session the browser
      // happens to be logged into, so without these it cannot tell that it is
      // about to post to the wrong account — see getDuePublishPosts.
      select: {
        id: true,
        name: true,
        providerIdentifier: true,
        internalId: true,
        profile: true,
        picture: true,
      },
    },
  } as const;

  /**
   * Every non-deleted node of the given publish groups, for expanding claimed
   * ROOTS into their thread segments. One group = one channel's anchor + its
   * chain — the invariant materializePlanPosts and schedulePostGroupToQueue both
   * maintain — so the group key is what links a root to its children.
   *
   * Returns a flat list (the caller walks parentPostId to order it) rather than
   * a nested include: a chain has no fixed depth, and a nested select would cap
   * it at whatever depth was hard-coded.
   */
  getExtensionPublishChainNodes(organizationId: string, groups: string[]) {
    if (!groups.length) return Promise.resolve([]);
    return this._post.model.post.findMany({
      where: {
        organizationId,
        group: { in: groups },
        deletedAt: null,
      },
      select: {
        id: true,
        group: true,
        parentPostId: true,
        content: true,
        image: true,
      },
    });
  }

  /**
   * Mark SPECIFIC chain nodes PUBLISHED, each with its own permalink — the
   * precise counterpart of publishExtensionChainChildren, used when the
   * extension reports per-segment results.
   *
   * Nodes are addressed by id (never by position in the reported list): the
   * chain can change between the due-offer and the callback, and a positional
   * match would then stamp a live permalink onto the wrong row.
   *
   * QUEUE-only guard makes it idempotent — a replayed callback is a no-op, and a
   * node another path already settled is left alone. Chain length is bounded by
   * the plan's thread ceiling (a handful), so a loop of guarded updates is
   * cheaper to reason about than one statement per column.
   */
  async publishExtensionChainNodes(
    organizationId: string,
    nodes: Array<{ id: string; url?: string; releaseId?: string }>,
    publishedAt?: Date
  ) {
    // ONE instant for the whole chain, resolved before the loop: a thread is a
    // single send, and segments stamped a few milliseconds apart would sort and
    // bucket as separate events on every read path that slices publishDate. The
    // caller normally passes the anchor's own instant so the chain lands
    // together; the local default only covers a direct call.
    const publishTime = publishedAt ?? new Date();
    let count = 0;
    for (const node of nodes) {
      const res = await this._post.model.post.updateMany({
        where: {
          id: node.id,
          organizationId,
          AND: [legacyExecutionWhere()],
          deletedAt: null,
          state: State.QUEUE,
        },
        data: {
          state: 'PUBLISHED',
          publishDate: publishTime,
          error: null,
          // Only overwrite when the extension actually recovered one: a
          // confirmed-but-URL-less send must not blank an existing value.
          ...(node.url ? { releaseURL: node.url } : {}),
          ...(node.releaseId ? { releaseId: node.releaseId } : {}),
        },
      });
      count += res.count;
    }
    return { count };
  }

  /**
   * Stamp the account an extension send actually went out as onto the rows it
   * published — the anchor and its thread segments together, since a group is
   * one channel's chain and they all went out as the same browser session.
   *
   * Every clause of the WHERE is load-bearing:
   *   - `integrationId: null` is the entire point. This fills a blank the
   *     extension path leaves behind (the browser session, not an OAuth
   *     account, is what published), and must never overwrite an account the
   *     user explicitly chose when scheduling.
   *   - `providerIdentifier` so a resolution for one platform can never land
   *     on a row of another.
   *   - `state: PUBLISHED` restricts this to rows that HAVE been sent. Called
   *     after the chain is settled, that is the anchor plus its segments — and
   *     never a QUEUE row this callback did not publish. Nor an ERROR one:
   *     the FAILURE callback calls this too (for the live segments of a
   *     partial thread), and a failed post can be retried under a DIFFERENT
   *     account. Stamping a reading onto an ERROR row would consume the
   *     `integrationId: null` blank that the retry's success callback needs,
   *     leaving the row naming an account that never published it.
   *   - `intervalInDays: null` excludes a recurring ORIGINAL. A cycle clone
   *     shares its template's `group` (findOrCreateCycleClone), so without
   *     this a published clone could stamp an account onto the permanent QUEUE
   *     template — changing how every FUTURE cycle routes (extensionDueWhere's
   *     integration-joined branches) off one session reading. The template is
   *     never itself published, so it is never a row this may describe.
   */
  attributeExtensionPublisher(
    organizationId: string,
    group: string,
    providerIdentifier: string,
    integrationId: string
  ) {
    return this._post.model.post.updateMany({
      where: {
        organizationId,
        AND: [legacyExecutionWhere()],
        group,
        deletedAt: null,
        integrationId: null,
        providerIdentifier,
        state: State.PUBLISHED,
        intervalInDays: null,
      },
      data: { integrationId },
    });
  }

  /**
   * Mark SPECIFIC chain nodes ERROR — the segments of a partially-published
   * thread that never went out. Addressed by id rather than by group so the
   * segments that DID publish are left untouched.
   */
  failExtensionChainNodesByIds(
    organizationId: string,
    ids: string[],
    error: string
  ) {
    if (!ids.length) return Promise.resolve({ count: 0 });
    return this._post.model.post.updateMany({
      where: {
        id: { in: ids },
        organizationId,
        AND: [legacyExecutionWhere()],
        deletedAt: null,
        state: State.QUEUE,
      },
      data: { state: 'ERROR', error },
    });
  }

  /**
   * Settle the CHILDREN of a chain the extension published as one task. It
   * reports back against the anchor's id only, so without this the child rows
   * stay QUEUE forever and the stale sweep eventually flips them to ERROR with a
   * reason that names the wrong cause.
   *
   * Marked PUBLISHED with NO releaseURL/releaseId on purpose: the extension
   * captures one permalink for the thread, and copying it onto every child would
   * make a single platform post look like N to every path that keys off
   * releaseId (metrics sync, analytics). A URL-less PUBLISHED row is already an
   * accepted shape here — see markPublishedFromExtension.
   *
   * QUEUE-only guard keeps it idempotent: a repeated callback is a no-op.
   */
  publishExtensionChainChildren(
    organizationId: string,
    group: string,
    publishedAt?: Date
  ) {
    return this._post.model.post.updateMany({
      where: {
        organizationId,
        AND: [legacyExecutionWhere()],
        group,
        deletedAt: null,
        parentPostId: { not: null },
        state: State.QUEUE,
      },
      // Same instant as the anchor (see publishExtensionChainNodes): whatever
      // this sweep catches went out as part of that one thread.
      data: {
        state: 'PUBLISHED',
        publishDate: publishedAt ?? new Date(),
        error: null,
      },
    });
  }

  /**
   * Failure-path mirror of {@link publishExtensionChainChildren}: an anchor that
   * failed means no thread was posted, so its children must not be left QUEUE to
   * be re-offered (they never can be — they are not roots) nor swept later under
   * a misleading reason.
   */
  failExtensionChainChildren(organizationId: string, group: string, error: string) {
    return this._post.model.post.updateMany({
      where: {
        organizationId,
        AND: [legacyExecutionWhere()],
        group,
        deletedAt: null,
        parentPostId: { not: null },
        state: State.QUEUE,
      },
      data: { state: 'ERROR', error },
    });
  }

  /** Scan immediate candidates in bounded pages, retaining only the earliest requested roots. */
  private async publishDispatchCandidates(model: Prisma.TransactionClient['post'], where: Prisma.PostWhereInput, limit: number) {
    if (!Number.isFinite(limit) || limit <= 0) return [];
    limit = Math.min(Math.floor(limit), 50);
    const pageSize = 100;
    const priorityWhere: Prisma.PostWhereInput = {
      ...where,
      AND: [...(Array.isArray(where.AND) ? where.AND : where.AND ? [where.AND] : []),
        { sendTarget: { path: ['dispatch', 'mode'], equals: 'now' } }],
    };
    let priority: Array<{ id: string; sendTarget: Prisma.JsonValue; publishDate: Date }> = [];
    let cursor: string | undefined;
    while (true) {
      const page = await model.findMany({
        where: priorityWhere,
        orderBy: { id: 'asc' },
        take: pageSize,
        ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
        select: { id: true, sendTarget: true, publishDate: true },
      });
      priority = sortPublishDispatchRows([
        ...priority,
        ...page.filter(row => readPublishNowRequestedAt(row.sendTarget)),
      ]).slice(0, limit);
      if (page.length < pageSize) break;
      cursor = page[page.length - 1].id;
    }
    const selected = priority;
    if (selected.length === limit) return selected;
    // When fewer than the limit are valid, priority still contains every valid ID.
    // Missing, JSON-null and malformed dispatch values remain ordinary candidates.
    const ordinary = await model.findMany({
      where: { ...where, AND: [...(Array.isArray(where.AND) ? where.AND : where.AND ? [where.AND] : []),
        { id: { notIn: priority.map(row => row.id) } }] },
      orderBy: PostsRepository.PUBLISH_PRIORITY_ORDER,
      take: limit - selected.length,
      select: { id: true, sendTarget: true, publishDate: true },
    });
    return [...selected, ...ordinary];
  }

  async getDueExtensionPublishPosts(
    organizationId: string, providerIdentifiers: string[], now: Date, limit: number
  ) {
    const where = this.extensionDueWhere(organizationId, providerIdentifiers, now);
    const candidates = await this.publishDispatchCandidates(this._post.model.post, where, limit);
    if (!candidates.length) return [];
    const rows = await this._post.model.post.findMany({
      where: { AND: [where, { id: { in: candidates.map(row => row.id) } }] },
      select: PostsRepository.EXTENSION_DUE_SELECT,
    });
    return candidates.flatMap(candidate => rows.filter(row => row.id === candidate.id));
  }

  /**
   * LEASE + return the extension-due posts atomically. Prevents two browser
   * instances — or the same instance after an uninstall/reinstall — from both
   * claiming and double-publishing the same post:
   *   1. pick candidates that are due AND currently un-leased (releaseId null) or
   *      whose lease has EXPIRED (claimedAt <= leaseCutoff), oldest first;
   *   2. stamp our unique leaseToken + claimedAt on them, guarded by the SAME
   *      availability predicate so a racing puller that grabbed one first makes
   *      our guarded update a no-op for that row;
   *   3. read back only the rows that now carry OUR leaseToken — those are the
   *      ones we actually won.
   * A successful publish backfills PUBLISHED (overwriting releaseId), releasing
   * the lease; a crashed publish is re-offered only after the lease expires.
   */
  /** Un-leased, or leased so long ago that the lease has expired. */
  private static extensionLeaseAvailableWhere(
    leaseCutoff: Date
  ): Prisma.PostWhereInput {
    return { OR: [{ releaseId: null }, { claimedAt: { lte: leaseCutoff } }] };
  }

  /**
   * Read-only counterpart of {@link claimDueExtensionPublishPosts}: how much
   * work the extension publish queue is holding, WITHOUT leasing any of it.
   *
   * This exists because the claim query cannot be used to answer the question.
   * It leases what it returns for EXTENSION_PUBLISH_LEASE_MINUTES, so a client
   * polling it to display a backlog would take that backlog away from the
   * browser that is supposed to publish it — up to a full batch held hostage
   * per refresh, publishing delayed by exactly as long as someone watches it.
   *
   * Three numbers, because "waiting" hides a distinction that matters when
   * nothing is going out: `dueNow` is claimable this second, `leased` is
   * already with a browser and not yet reported back (so a still-empty queue is
   * a stalled executor, not an empty backlog), and `scheduledAhead` has simply
   * not reached its publish time.
   */
  async countDueExtensionPublishPosts(
    organizationId: string,
    providerIdentifiers: string[],
    now: Date,
    leaseCutoff: Date
  ): Promise<{ dueNow: number; leased: number; scheduledAhead: number }> {
    const dueWhere = this.extensionDueWhere(organizationId, providerIdentifiers, now);
    const available = PostsRepository.extensionLeaseAvailableWhere(leaseCutoff);
    const [dueNow, leased, scheduledAhead] = await Promise.all([
      this._post.model.post.count({ where: { AND: [dueWhere, available] } }),
      this._post.model.post.count({
        // Spelled out rather than `NOT: available`: a row carrying a releaseId
        // with a null claimedAt matches neither side of that negation under SQL
        // three-valued logic, and would vanish from both counts.
        where: {
          AND: [
            dueWhere,
            { releaseId: { not: null } },
            { OR: [{ claimedAt: null }, { claimedAt: { gt: leaseCutoff } }] },
          ],
        },
      }),
      this._post.model.post.count({
        where: {
          ...this.extensionRoutedWhere(organizationId, providerIdentifiers),
          publishDate: { gt: now },
        },
      }),
    ]);
    return { dueNow, leased, scheduledAhead };
  }

  async claimDueExtensionPublishPosts(
    organizationId: string,
    providerIdentifiers: string[],
    now: Date,
    limit: number,
    leaseToken: string,
    leaseCutoff: Date,
    blockedPlatforms: string[] = [],
    tx?: Prisma.TransactionClient,
    drainPostIds?: string[] | null
  ): Promise<Prisma.PostGetPayload<{ select: typeof PostsRepository.EXTENSION_DUE_SELECT }>[]> {
    if (this._sendModes && !tx) {
      if (!this._tx) throw new ServiceUnavailableException('SEND_DRAFT_TRANSACTION_REQUIRED');
      return sendTransaction(this._tx.model, async client => {
        const captured = await this._sendModes!.autonomousDrainPostIdsIn(client, organizationId);
        return this.claimDueExtensionPublishPosts(organizationId, providerIdentifiers, now, limit, leaseToken, leaseCutoff, blockedPlatforms, client, captured);
      });
    }
    const selectedIds = drainPostIds;
    if (selectedIds?.length === 0) return [];
    const available = PostsRepository.extensionLeaseAvailableWhere(leaseCutoff);
    const dueWhere = { ...this.extensionDueWhere(organizationId, providerIdentifiers, now), ...(selectedIds ? { id: { in: selectedIds } } : {}), ...(blockedPlatforms.length ? { AND: [legacyExecutionWhere(), { NOT: { OR: [{ providerIdentifier: { in: blockedPlatforms } }, { integration: { providerIdentifier: { in: blockedPlatforms } } }] } }] } : {}) };

    const model = tx?.post ?? this._post.model.post;
    const candidates: Awaited<ReturnType<PostsRepository['publishDispatchCandidates']>> = [];
    // Staged Reddit roots leave the due query immediately. Continue scanning so
    // they do not consume another platform's place in this claim batch.
    const deferredIds: string[] = [];
    for (let pass = 0; pass <= 10 && candidates.length < limit; pass++) {
      // Bound the Reddit recovery scan; still give other platforms a final
      // opportunity even when many Reddit roots lack evidence.
      const otherPlatforms: Prisma.PostWhereInput[] = pass === 10 ? [{ OR: [
        { providerIdentifier: { not: 'reddit' } },
        { providerIdentifier: null, integration: { providerIdentifier: { not: 'reddit' } } },
        { providerIdentifier: null, integrationId: null },
      ] }] : [];
      const page = await this.publishDispatchCandidates(model, { AND: [dueWhere, available,
        ...otherPlatforms, ...(deferredIds.length ? [{ id: { notIn: deferredIds } }] : [])] }, Math.max(1, Math.min(50, limit - candidates.length + (deferredIds.length ? 10 : 0))));
      if (!page.length) break;
      let staged = false;
      for (const candidate of page) {
        const post = tx ? await tx.post.findFirst({ where: { id: candidate.id, organizationId } }) : null;
        if (tx && post && await stageLegacyRedditFlairIn(tx, post)) { staged = true; continue; }
        let readinessPost = post;
        if (post && !post.providerIdentifier && post.settings) {
          try {
            const provider = JSON.parse(post.settings)?.__type;
            if (typeof provider === 'string') readinessPost = { ...post, providerIdentifier: provider };
          } catch { /* The normal publish validation owns malformed settings. */ }
        }
        if (readinessPost && legacyRedditFlairNeedsResolution(readinessPost)) { deferredIds.push(candidate.id); staged = true; continue; }
        if (candidates.length >= limit) break;
        candidates.push(candidate);
        // Compare the captured dispatch/identity as well as route and lease eligibility.
        await model.updateMany({
          where: { AND: [dueWhere, available, { id: candidate.id },
            { sendTarget: { equals: candidate.sendTarget ?? Prisma.AnyNull } }] },
          data: { releaseId: leaseToken, claimedAt: now },
        });
      }
      if (!staged) break;
    }
    const ids = candidates.map(c => c.id);
    if (!ids.length) return [];
    const rows = await model.findMany({
      where: { AND: [dueWhere, { id: { in: ids }, releaseId: leaseToken }] },
      select: PostsRepository.EXTENSION_DUE_SELECT,
    });
    return candidates.flatMap(candidate => rows.filter(row => row.id === candidate.id));
  }

  /**
   * Load the posts eligible for scheduling (DRAFT -> QUEUE) by id, scoped to the
   * org. Only roots (parentPostId=null) are entry points — a thread's children
   * are flipped implicitly with their anchor via {@link schedulePostGroupToQueue}.
   * Carries just what the send-path resolver needs (integration + settings).
   */
  getSchedulablePostsByIds(organizationId: string, ids: string[]) {
    if (!ids.length) return Promise.resolve([]);
    return this._post.model.post.findMany({
      where: {
        id: { in: ids },
        organizationId,
        deletedAt: null,
        parentPostId: null,
      },
      select: {
        id: true,
        group: true,
        projectId: true,
        state: true,
        integrationId: true,
        executionProtocol: true,
        sendIntentId: true,
        settings: true,
        image: true,
        providerIdentifier: true,
        operationPlanId: true,
        // The send path already persisted on the post — an explicit choice the
        // user made in the editor. schedulePosts falls back to it before
        // auto-resolving, and reports it for an already-scheduled post.
        publishMethod: true,
        integration: {
          select: { providerIdentifier: true, disabled: true, token: true },
        },
      },
    });
  }

  /**
   * Every root post of ONE operation plan that a schedule call could act on,
   * with its current state. The plan-scoped input to schedulePosts: roots only
   * (a thread's children are flipped with their anchor, so returning them would
   * double-process the chain) and soft-deleted rows excluded, so the DRAFT posts
   * of a plan that was superseded by a re-run never resurface.
   *
   * Org-scoped, so a planId belonging to another organization simply matches
   * nothing — the caller gets an empty batch, never another org's posts.
   *
   * Returns non-DRAFT roots too: the caller reports them as already-scheduled,
   * which is what makes a repeated activation legible (nothing to do) instead of
   * indistinguishable from an unknown plan (nothing there).
   */
  /**
   * When this project last actually published something — the newest PUBLISHED
   * post's publish time, or null if it never has.
   *
   * NOT restricted to an operation plan, unlike the queue rollup below. Engage
   * replies are Post rows carrying no `operationPlanId`, and a reply that went
   * out is just as much "something happened" as a scheduled post; filtering by
   * plan would make a project that only replies look like it had never acted.
   *
   * Roots only, matching how the rollup counts: a thread that went out is one
   * action, not one per segment.
   */
  async getLastPublishedAt(organizationId: string, projectId: string) {
    const post = await this._post.model.post.findFirst({
      where: {
        organizationId,
        projectId,
        state: State.PUBLISHED,
        deletedAt: null,
        parentPostId: null,
      },
      select: { publishDate: true },
      orderBy: { publishDate: 'desc' },
    });
    return post?.publishDate ?? null;
  }

  getSchedulablePostRootsByPlan(organizationId: string, operationPlanId: string) {
    return this._post.model.post.findMany({
      where: {
        organizationId,
        operationPlanId,
        deletedAt: null,
        parentPostId: null,
      },
      // providerIdentifier lets the caller filter to specific platforms
      // (POST /projects/:projectId/automation/publishing) without a second query.
      // publishDate lets the caller check it against a configured per-platform
      // time window (extension_publish.time_window) and re-pick it if outside.
      select: { id: true, state: true, providerIdentifier: true, publishDate: true, settings: true },
    });
  }

  /**
   * Plan-post ROOTS of one project in the given states — the input to both
   * publish time-window passes (PostsService.alignPlanDraftPublishDates and
   * rescheduleQueuedPlanPosts).
   *
   * Both passes read DRAFT *and* QUEUE even though each only moves one of them:
   * a post the other pass owns still occupies a slot in the same window, and a
   * placement blind to it would drop a post right on top of one.
   *
   * `operationPlanId: { not: null }` is what keeps hand-created posts out: a
   * post the user wrote themselves carries a null operationPlanId, and null
   * never matches, so aligning a project's plan can never move a manual draft.
   * ROOTS only — a thread's segments share the anchor's time and are moved with
   * it by group — and `deletedAt: null` so a superseded plan's soft-deleted
   * drafts are not resurrected into the schedule.
   *
   * `releaseId` rides along because it is the claim marker: a QUEUE post whose
   * releaseId starts with `claim_` is already being published and must never be
   * rescheduled.
   */
  getPlanPostRootsForProject(
    organizationId: string,
    projectId: string,
    states: State[],
    operationPlanId?: string
  ) {
    return this._post.model.post.findMany({
      where: {
        organizationId,
        projectId,
        operationPlanId: operationPlanId ?? { not: null },
        state: { in: states },
        deletedAt: null,
        parentPostId: null,
        // A recurring original is a permanent QUEUE template published through
        // the clone-per-cycle mechanism, which owns its own publishDate
        // advance. Moving one would fight that mechanism.
        intervalInDays: null,
      },
      select: {
        id: true,
        group: true,
        providerIdentifier: true,
        publishDate: true,
        state: true,
        releaseId: true,
        sendIntentId: true,
        settings: true,
      },
    });
  }

  /**
   * Every future publish time already taken on one platform for this project —
   * plan posts AND hand-scheduled ones, DRAFT and QUEUE alike.
   *
   * Feeds the past-due deferral pass, which has to know what the slots it is
   * about to hand out would collide with. Reading only the current plan's rows
   * (which the caller already has) would let a deferred post land on top of a
   * post someone scheduled by hand — the minimum gap is a property of the
   * PLATFORM's timeline, not of one plan.
   */
  getFuturePublishDates(
    organizationId: string,
    projectId: string,
    platform: string,
    after: Date
  ): Promise<Array<{ publishDate: Date }>> {
    return this._post.model.post.findMany({
      where: {
        organizationId,
        projectId,
        providerIdentifier: platform,
        state: { in: [State.DRAFT, State.QUEUE] },
        deletedAt: null,
        parentPostId: null, // a thread occupies one slot, not one per segment
        // An engage reply is sent on its own cadence by a different driver; it
        // is not part of this platform's publish schedule.
        source: { not: 'engage' },
        publishDate: { gt: after },
      },
      select: { publishDate: true },
    });
  }

  /**
   * The plan posts that may be UNCOMMITTED (QUEUE -> DRAFT) when a project turns
   * scheduled publishing off, drops the master switch, or removes a platform.
   *
   * Every filter here is load-bearing:
   *
   *  - `operationPlanId: { not: null }` — only automation's own work. A post a
   *    person scheduled by hand is their instruction, not automation's, and a
   *    switch that silently unscheduled it would be taking away something the
   *    user never delegated.
   *  - `NOT: { source: 'engage' }` — an engage REPLY is also a QUEUE Post, and
   *    on that side DRAFT means "a human's unsent draft, never auto-sent"
   *    (claimDueEngageReplies). Turning one into a DRAFT would strand the reply
   *    forever AND drop it into the user's review pile. Belt and braces with
   *    the plan-id filter above, which already excludes them.
   *  - the lease predicate — a post already handed to a browser is mid-send;
   *    reverting it would race the backfill that is about to report it
   *    published. It finishes, exactly like a post that is past the gate.
   *  - `publishDate` beyond the lockout — a post seconds from going out is in
   *    the same position, whether or not anyone has claimed it yet.
   *  - `intervalInDays: null` — recurring originals are permanent QUEUE
   *    templates owned by the clone-per-cycle mechanism.
   *
   * Roots only: the group is what gets reverted, so its thread rides along.
   */
  getUncommittablePlanPostRoots(
    organizationId: string,
    projectId: string,
    opts: { leaseCutoff: Date; notBefore: Date; platforms?: string[] }
  ) {
    return this._post.model.post.findMany({
      where: {
        organizationId,
        projectId,
        operationPlanId: { not: null },
        state: State.QUEUE,
        sendIntentId: null,
        deletedAt: null,
        parentPostId: null,
        source: { not: 'engage' },
        intervalInDays: null,
        publishDate: { gt: opts.notBefore },
        ...(opts.platforms?.length
          ? { providerIdentifier: { in: opts.platforms } }
          : {}),
        OR: [{ releaseId: null }, { claimedAt: { lte: opts.leaseCutoff } }],
      },
      select: {
        id: true,
        group: true,
        providerIdentifier: true,
        publishDate: true,
      },
    });
  }

  /**
   * QUEUE -> DRAFT for whole publish groups: the exact inverse of
   * {@link schedulePostGroupToQueue}, so a switch-off puts the schedule back
   * where a switch-on found it.
   *
   * `publishDate` is deliberately LEFT ALONE. The draft keeps the slot the plan
   * gave it, so turning publishing back on re-commits the same schedule rather
   * than inventing a new one — and the past-due pass is what deals with slots
   * that expired while the switch was off.
   *
   * The safety filters are repeated here rather than trusted from the read:
   * between the two statements a post can be claimed, published, or (for an
   * engage reply sharing a group id) mean something entirely different.
   */
  revertPlanGroupsToDraft(
    organizationId: string,
    groups: string[],
    opts: { leaseCutoff: Date; notBefore: Date }
  ) {
    if (!groups.length) return Promise.resolve({ count: 0 });
    return this._post.model.post.updateMany({
      where: {
        organizationId,
        group: { in: groups },
        state: State.QUEUE,
        sendIntentId: null,
        deletedAt: null,
        operationPlanId: { not: null },
        source: { not: 'engage' },
        intervalInDays: null,
        publishDate: { gt: opts.notBefore },
        OR: [{ releaseId: null }, { claimedAt: { lte: opts.leaseCutoff } }],
      },
      data: { state: State.DRAFT },
    });
  }

  /**
   * Move whole publish groups to a new date, guarded on the state they were
   * read in. QUEUE-guarded reschedules are how a post that reached PUBLISHED
   * between the read and the write is left alone; DRAFT-guarded ones likewise
   * skip a post that has since been committed.
   */
  updateGroupPublishDate(
    organizationId: string,
    group: string,
    state: State,
    publishDate: Date
  ) {
    return this._post.model.post.updateMany({
      where: { organizationId, group, state, deletedAt: null, sendIntentId: null },
      data: { publishDate },
    });
  }

  /**
   * Move whole publish groups to a new date. Group-scoped so a thread's
   * segments keep sharing one publish time, and DRAFT-guarded so a post that
   * reached QUEUE between the read and this write is left alone — a QUEUE post
   * cannot be rescheduled by a bare UPDATE (its Temporal workflow captured the
   * old date at start), so it must not be swept up here.
   */
  updateDraftGroupPublishDates(
    organizationId: string,
    updates: Array<{ group: string; publishDate: Date }>
  ) {
    if (!updates.length) return Promise.resolve([]);
    return Promise.all(
      updates.map((update) =>
        this._post.model.post.updateMany({
          where: {
            organizationId,
            group: update.group,
            state: State.DRAFT,
            deletedAt: null,
          },
          data: { publishDate: update.publishDate },
        })
      )
    );
  }

  /** Mutate only scheduling metadata on an unsent autonomous chain. */
  async rescheduleAutonomousQueuedPost(
    organizationId: string, postId: string, userId: string, publishDate: Date,
    publishNow: boolean, tx?: Prisma.TransactionClient
  ): Promise<Prisma.BatchPayload> {
    if (!tx) {
      if (!this._tx || !this._sendModes) throw new ServiceUnavailableException('SEND_DRAFT_TRANSACTION_REQUIRED');
      return sendTransaction(this._tx.model, async client => {
        await this._sendModes!.assertAutonomousIn(client, organizationId);
        return this.rescheduleAutonomousQueuedPost(organizationId, postId, userId, publishDate, publishNow, client);
      });
    }
    const member = userId ? await tx.userOrganization.findUnique({
      where: { userId_organizationId: { userId, organizationId } },
    }) : null;
    if (!member || member.disabled) throw new ForbiddenException('ORGANIZATION_MEMBERSHIP_REQUIRED');
    const root = await tx.post.findFirst({ where: { id: postId, organizationId, deletedAt: null, parentPostId: null } });
    const safe = (post: Post) => post.state === 'QUEUE' && !post.deletedAt &&
      isLegacyExecution(post.executionProtocol) && !post.sendIntentId && !post.releaseURL &&
      !post.intervalInDays && (!post.releaseId || (publishNow && post.releaseId.startsWith('ext_') && !!post.claimedAt));
    if (!root || !safe(root)) throw new ConflictException('LEGACY_SCHEDULE_NOT_RESCHEDULABLE');
    const chain = await tx.post.findMany({ where: { organizationId, group: root.group, deletedAt: null } });
    if (chain.some(post => hasLocalOpfsMedia(post.image)))
      throw new BadRequestException('LOCAL_VIDEO_CONTROLLED_REQUIRED');
    if (!chain.length || chain.some(post => !safe(post) || post.projectId !== root.projectId ||
        post.providerIdentifier !== root.providerIdentifier)) throw new ConflictException('LEGACY_SCHEDULE_NOT_RESCHEDULABLE');
    const reachable = new Set([root.id]);
    let parent = root.id;
    while (true) {
      const children = chain.filter(post => post.parentPostId === parent);
      if (!children.length) break;
      if (children.length !== 1 || reachable.has(children[0].id)) throw new ConflictException('INVALID_SEND_CHAIN');
      parent = children[0].id; reachable.add(parent);
    }
    if (reachable.size !== chain.length) throw new ConflictException('INVALID_SEND_CHAIN');
    const receipts = await tx.sendMutationReceipt.findMany({ where: { organizationId, operation: 'autonomous-side-effect' } });
    if (receipts.some(receipt => {
      const result = receipt.result as { status?: string; postIds?: string[] } | null;
      return result?.postIds?.some(id => reachable.has(id)) && result.status !== 'NOT_SUBMITTED';
    })) throw new ConflictException('LEGACY_SCHEDULE_NOT_RESCHEDULABLE');
    // Compare the observed route/content revisions while leaving all writer leases intact.
    for (const post of chain) {
      const changed = await tx.post.updateMany({
        where: { id: post.id, organizationId, state: 'QUEUE', deletedAt: null,
          contentRevision: post.contentRevision, routeRevision: post.routeRevision,
          releaseId: post.releaseId, claimedAt: post.claimedAt, sendIntentId: null,
          sendTarget: { equals: post.sendTarget ?? Prisma.AnyNull },
          AND: [legacyExecutionWhere()] },
        data: { publishDate, sendTarget: withPublishNowRequestedAt(post.sendTarget, publishNow && post.id === root.id ? publishDate : null) },
      });
      if (changed.count !== 1) throw new ConflictException('LEGACY_SCHEDULE_NOT_RESCHEDULABLE');
    }
    return { count: chain.length };
  }

  /**
   * Schedule a post's whole group (anchor + its thread chain) from DRAFT to QUEUE
   * and stamp the resolved send-path. Group-scoped so a thread commits atomically
   * as one channel's chain. DRAFT-only so already-scheduled / published / errored
   * work is never disturbed. publishDate is left as materialized (planned date).
   */
  async schedulePostGroupToQueue(
    organizationId: string,
    group: string,
    publishMethod: PublishMethod,
    publishDate?: Date,
    tx?: Prisma.TransactionClient,
    publishNow?: boolean,
    expectedRedditDraft?: { id: string; settings: string | null }
  ): Promise<Prisma.BatchPayload> {
    if (this._sendModes && !tx) {
      if (!this._tx) throw new ServiceUnavailableException('SEND_DRAFT_TRANSACTION_REQUIRED');
      return sendTransaction(this._tx.model, async client => {
        await this._sendModes!.assertAutonomousIn(client, organizationId);
        return this.schedulePostGroupToQueue(organizationId, group, publishMethod, publishDate, client, publishNow, expectedRedditDraft);
      });
    }
    const model = tx?.post ?? this._post.model.post;
    const draftWhere: Prisma.PostWhereInput = {
      organizationId, group, state: State.DRAFT, deletedAt: null, AND: [legacyExecutionWhere()],
    };
    if (expectedRedditDraft) {
      // The parent call uses the existing autonomous serializable transaction.
      // Recheck that the ready settings still belong to the root before changing the group.
      const original = await model.findFirst({
        where: { ...expectedRedditDraft, organizationId, group, parentPostId: null,
          state: State.DRAFT, deletedAt: null, AND: [legacyExecutionWhere()] },
        select: { id: true },
      });
      if (!original) return { count: 0 };
    }
    const updateDispatch = publishNow !== undefined || !!publishDate;
    const schedulingRows = await model.findMany({
      where: updateDispatch ? draftWhere : { ...draftWhere, image: { contains: '"local_opfs"' } },
      select: { id: true, parentPostId: true, sendTarget: true, image: true },
    });
    if (schedulingRows.some(post => hasLocalOpfsMedia(post.image)))
      throw new BadRequestException('LOCAL_VIDEO_CONTROLLED_REQUIRED');
    const result = await model.updateMany({
      where: draftWhere,
      data: {
        state: State.QUEUE,
        publishMethod,
        // Only override the materialized publishDate when the caller passes a
        // new time; applied group-wide (thread chain shares one schedule time —
        // order is carried by the parentPostId chain, not by publishDate).
        ...(publishDate ? { publishDate } : {}),
      },
    });
    if (result.count && expectedRedditDraft?.settings && hasRedditPlanSchedulePending(expectedRedditDraft.settings)) {
      const cleared = await model.updateMany({
        where: { ...expectedRedditDraft, organizationId, group, parentPostId: null, state: State.QUEUE, deletedAt: null },
        data: { settings: clearRedditPlanSchedulePending(expectedRedditDraft.settings) },
      });
      if (cleared.count !== 1) throw new ConflictException('SEND_DRAFT_CHANGED');
    }
    const requestedAt = publishNow ? publishDate ?? new Date() : null;
    if (result.count && updateDispatch) for (const row of schedulingRows) {
      const changed = await model.updateMany({
        where: { id: row.id, organizationId, group, state: State.QUEUE, deletedAt: null, AND: [legacyExecutionWhere()], sendTarget: { equals: row.sendTarget ?? Prisma.AnyNull } },
        data: { sendTarget: withPublishNowRequestedAt(row.sendTarget, !row.parentPostId ? requestedAt : null) },
      });
      if (changed.count !== 1) throw new ConflictException('SEND_DRAFT_CHANGED');
    }
    return result;
  }

  /**
   * Resolve the platform (providerIdentifier) for each org-owned post id. Used
   * by the metrics backfill to derive the platform server-side — never trusting
   * a platform the extension claims — so traffic weights and impression labels
   * are applied authoritatively. Posts not owned by the org are simply absent.
   * Reads the persisted `Post.providerIdentifier` directly (set from the bound
   * integration when present, else the caller-supplied platform) — this also
   * fixes accountless (extension-only) posts, which an integration-only lookup
   * could never resolve. Falls back to the bound integration for a row written
   * before the providerIdentifier backfill ran.
   */
  getPostsProviderByIds(organizationId: string, ids: string[]) {
    return this._post.model.post.findMany({
      where: { id: { in: ids }, organizationId, deletedAt: null },
      select: {
        id: true,
        // Currently persisted values — so the ingest response can echo the
        // effective stored value when a fresh read declines to overwrite it
        // (a transient zero read must not flicker the UI back to 0).
        impressions: true,
        trafficScore: true,
        providerIdentifier: true,
        integration: { select: { providerIdentifier: true } },
      },
    });
  }

  /**
   * Stamp `lastMetricsFetchAt = now` for the given org-owned posts — called by
   * the backfill path once the extension returns metrics, so the interval gate
   * holds and the same posts are not re-fetched until the interval elapses.
   */
  markMetricsFetched(organizationId: string, ids: string[], now: Date) {
    return this._post.model.post.updateMany({
      where: { id: { in: ids }, organizationId },
      data: { lastMetricsFetchAt: now },
    });
  }

  async syncPostMetrics(
    orgId: string,
    externalPostId: string,
    metrics: Record<string, number>
  ): Promise<{ updated: boolean }> {
    // Find Post whose releaseURL contains the tweet/reddit-post id.
    // X: https://x.com/user/status/{id}  Reddit: https://reddit.com/r/sub/comments/{id}/...
    const post = await this._post.model.post.findFirst({
      where: { organizationId: orgId, releaseURL: { contains: externalPostId } },
      select: { id: true },
    });
    if (!post) return { updated: false };

    const pick = (key: string) =>
      typeof metrics[key] === 'number' ? metrics[key] : undefined;

    const analytics: Record<string, number> = {};
    const map: Record<string, string> = {
      metricLikes: 'likes', metricReplies: 'replies', metricRetweets: 'retweets',
      metricQuotes: 'quotes', metricBookmarks: 'bookmarks', metricViews: 'views',
      metricShares: 'shares', metricSaves: 'saves', metricComments: 'comments',
      metricScore: 'score',
    };
    for (const [field, key] of Object.entries(map)) {
      const v = pick(key) ?? pick(field);
      if (v !== undefined) analytics[field] = v;
    }

    const viewCount = pick('metricViews') ?? pick('views');
    await this._post.model.post.update({
      where: { id: post.id },
      data: {
        impressions: viewCount !== undefined ? viewCount : undefined,
        analytics: Object.keys(analytics).length ? (analytics as any) : undefined,
        lastMetricsFetchAt: new Date(),
      },
    });
    return { updated: true };
  }
}
