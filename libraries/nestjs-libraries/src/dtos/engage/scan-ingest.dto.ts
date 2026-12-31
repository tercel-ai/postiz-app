import { BadRequestException } from '@nestjs/common';
import { hasControlledReplyTarget } from '@gitroom/nestjs-libraries/extension/controlled-platforms';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsDateString,
  IsIn,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  Matches,
  Max,
  Min,
  ValidateNested,
} from 'class-validator';
import { RawPost } from '@gitroom/nestjs-libraries/engage/engage-scorer';
import { SCANNABLE_PLATFORMS } from '@gitroom/nestjs-libraries/engage/engage-scan-config.service';
import { ScanTaskPlatform } from '@gitroom/nestjs-libraries/engage/scan/scan-task.types';

/**
 * Extra platform data the extension archives on EngageOpportunity.rawData — an
 * existing Json column, so a new key here needs NO migration.
 *
 * Typed explicitly rather than accepted as a free-form object: the global
 * ValidationPipe does not whitelist, so an untyped `rawData` would let any
 * caller write arbitrary JSON into the column. scanIngestPostToRawPost re-picks
 * the known keys on top of this validation, so an unknown property that slips
 * through still never reaches the database.
 *
 * This is an ARCHIVE, not a client payload: the opportunities list/detail
 * responses deliberately omit rawData (see engage.repository's _merge), so
 * nothing stored here is returned to the frontend as-is.
 */
/**
 * How many archived media URLs one post's `rawData` keeps. A CLAMP applied by
 * pickIngestRawData, deliberately NOT a validator that rejects.
 *
 * It was `@ArrayMaxSize(4)` on the field — X's platform limit ("at most 4
 * photos or 1 video") — until the extension started archiving a Medium
 * article's inline images, where a dozen is ordinary. Raising that number
 * would have missed the actual defect: `posts` is validated with
 * `@ValidateNested({ each: true })`, so ONE over-long list failed the whole
 * `POST /engage/scan-tasks/ingest` body — up to 500 posts and their cursor —
 * and made a manual import fail outright rather than import without its
 * pictures. A bigger ceiling only moves that cliff; it does not remove it.
 *
 * mediaUrls is an OPTIONAL ARCHIVE. Nothing the ingest exists to do — score
 * the post, persist it, advance the cursor — depends on it, so its length is
 * not a reason to refuse any of that. Clamping keeps the column bounded, which
 * is all the old validator actually bought, while an over-eager client loses
 * at most its surplus URLs. Request SIZE stays bounded by the body limit in
 * main.ts, which is the layer for that.
 *
 * The extension self-caps at the same number (MEDIUM_MAX_IMAGES in
 * scan.medium.ts) to keep the payload small on the wire. Equal is safe
 * precisely because this clamps: the two repos cannot share a constant, and
 * with no cliff a client that drifts past it is no longer a broken batch.
 */
export const INGEST_MAX_MEDIA_URLS = 20;

export class ScanIngestRawDataDto {
  /**
   * Direct URLs of the pictures a reader sees on the post, in the order they
   * appear. Set on X and Medium — the two platforms whose postContent is text
   * that cannot carry an image.
   *
   * X: the body carries only a t.co placeholder, which postContent strips —
   * x.com renders them as an attachment, not as text — so the real URLs would
   * otherwise be lost. A tweet carries at most 4 photos or 1 video.
   *
   * Medium: the article's inline images, so index 0 is the hero it opens with.
   * The extension's body reader returns paragraph text only, which dropped
   * them entirely (the URL is not even on the `<img>` — see
   * readMediumImagesInPage).
   */
  // No @ArrayMaxSize: see INGEST_MAX_MEDIA_URLS. An over-long list is clamped
  // by pickIngestRawData, not turned into a 400 that takes the batch with it.
  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  mediaUrls?: string[];

  /**
   * X only: marks this post as an X Article (long-form) rather than a plain
   * tweet. X's search timeline mixes the two in with no separate shape, so the
   * extension flags it here — code that treats postContent as a full tweet
   * body should know it is instead an article preview.
   */
  @IsOptional()
  @IsIn(['article'])
  postContentType?: 'article';
}

/**
 * One post the extension fetched (with the user's session) and NORMALISED to the
 * backend RawPost shape. The backend never sees raw platform JSON — the
 * extension owns parsing — so this mirrors `RawPost` (engage-scorer) field for
 * field. Metrics are optional and default to 0 server-side; only identity +
 * content + author + publish time are required to score and persist.
 */
export class ScanIngestPostDto {
  @IsString() platform: string;
  @IsString() externalPostId: string;
  @IsString() externalPostUrl: string;
  @IsString() authorUsername: string;
  /**
   * The post's own title where the platform has one (Quora question, Reddit /
   * HN / dev.to / Medium headline). Optional: X and LinkedIn have no title, and
   * an older extension build sends none — it folded the title into postContent
   * instead, which stays valid (postSearchText treats both shapes alike).
   */
  @IsOptional() @IsString() title?: string;
  @IsString() postContent: string;
  @IsDateString() postPublishedAt: string;

  @IsOptional() @IsString() channelId?: string;
  @IsOptional() @IsString() channelName?: string;
  @IsOptional() @IsString() authorDisplayName?: string;
  @IsOptional() @IsString() authorAvatarUrl?: string;
  @IsOptional() @IsInt() @Min(0) authorFollowers?: number;
  @IsOptional() @IsInt() @Min(0) channelFollowers?: number;

  @IsOptional() @IsInt() @Min(0) metricLikes?: number;
  @IsOptional() @IsInt() @Min(0) metricReplies?: number;
  @IsOptional() @IsInt() @Min(0) metricRetweets?: number;
  @IsOptional() @IsInt() @Min(0) metricQuotes?: number;
  @IsOptional() @IsInt() @Min(0) metricBookmarks?: number;
  @IsOptional() @IsInt() @Min(0) metricViews?: number;
  @IsOptional() @IsInt() @Min(0) metricShares?: number;
  @IsOptional() @IsInt() @Min(0) metricSaves?: number;
  @IsOptional() @IsInt() metricScore?: number; // Reddit score may be negative
  @IsOptional() @IsNumber() metricUpvoteRatio?: number;
  @IsOptional() @IsInt() @Min(0) metricComments?: number;

  @IsOptional()
  @ValidateNested()
  @Type(() => ScanIngestRawDataDto)
  rawData?: ScanIngestRawDataDto;
}

/** Where the extension stopped — persisted as the unit's advanced cursor. */
export class ScanIngestCursorDto {
  @IsOptional() @IsString() lastSeenExternalId?: string;
  @IsOptional() @IsDateString() lastSeenAt?: string;
}

/**
 * Extension → backend write-back for one claimed scan unit. `taskId` is the
 * EngageScanCursor id from the instruction (the lease handle); the backend
 * scores + persists the normalised posts (two-table), advances the cursor, and
 * releases the lease. Capped to keep one ingest aligned with one paged run.
 */
export class EngageScanIngestDto {
  @IsString() taskId: string;

  @IsArray()
  @ArrayMaxSize(500)
  @ValidateNested({ each: true })
  @Type(() => ScanIngestPostDto)
  posts: ScanIngestPostDto[];

  @IsOptional()
  @ValidateNested()
  @Type(() => ScanIngestCursorDto)
  nextCursor?: ScanIngestCursorDto;

  /** True when the extension reached the end / hit maxPages (no backlog left). */
  @IsOptional() @IsBoolean() exhausted?: boolean;
}

/**
 * Request body for POST /engage/scan-posts/ingest — posts the extension collected
 * OUTSIDE a claimed scan task (no lease, no cursor to advance).
 *
 * Typed for the same reason the task-bound ingest is: the route used to take a
 * bare `any[]`, so nothing validated the shape and nothing bounded the length.
 * The per-org hourly quota bounds the RATE, but a single request still has to be
 * bounded on its own — and this route is not in the 5mb body allowlist that
 * `/scan-tasks/ingest` gets, so it was relying on the default body limit alone.
 *
 * Capped lower than the task-bound ingest (500): that one mirrors one full paged
 * run of a claimed unit, while this is an opportunistic side-channel with no
 * unit behind it.
 */
export class EngageScanPostsIngestDto {
  @IsArray()
  @ArrayMaxSize(200)
  @ValidateNested({ each: true })
  @Type(() => ScanIngestPostDto)
  posts: ScanIngestPostDto[];
}

/**
 * Request body for POST /engage/opportunities/manual-import — ONE post the
 * user explicitly pasted a URL for (as opposed to something a scan
 * discovered). Field-for-field identical to ScanIngestPostDto — the extension
 * normalises a manually-fetched post the exact same way it normalises a
 * scanned one — plus an optional `projectId` so a project-scoped org
 * attributes the resulting EngageOpportunityState to the right project (the
 * same project the caller will pass to the follow-up
 * /opportunities/:id/generate-post call).
 */
export class ManualOpportunityImportDto extends ScanIngestPostDto {
  @IsOptional() @IsString() projectId?: string;
}

export class EngageScanResumeDto {
  @IsString()
  @Matches(/^[0-9a-f]{48}$/)
  taskId: string;
}

export class ScanUnitSelectorDto {
  @IsIn(SCANNABLE_PLATFORMS)
  platform: ScanTaskPlatform;
  @IsIn(['keyword', 'channel', 'tracked']) scanType: 'keyword' | 'channel' | 'tracked';
  @IsString() scanKey: string;
}

/**
 * Request body for POST /engage/scan-tasks/ingest. `completed` is the unit just
 * scanned (absent on the first/bootstrap call); `want` caps how many next units
 * to claim back. An empty `selectedUnits` list only submits the completion.
 */
export class EngageScanSyncDto {
  @IsOptional()
  @ValidateNested()
  @Type(() => EngageScanIngestDto)
  completed?: EngageScanIngestDto;

  @IsOptional() @IsInt() @Min(1) @Max(5) want?: number;

  /** Debug/admin: bypass the cadence gate and claim units that are still in cooldown. */
  @IsOptional() @IsBoolean() force?: boolean;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(100)
  @ValidateNested({ each: true })
  @Type(() => ScanUnitSelectorDto)
  selectedUnits?: ScanUnitSelectorDto[];
}

/**
 * Re-pick the keys the extension is allowed to archive on rawData. Validation
 * alone is not enough — the global ValidationPipe keeps unknown properties — so
 * the column only ever receives what is listed here. Returns undefined when
 * there is nothing to archive, leaving rawData null as before.
 */
function pickIngestRawData(
  raw?: ScanIngestRawDataDto
): Record<string, unknown> | undefined {
  const mediaUrls = (raw?.mediaUrls ?? [])
    .filter((u): u is string => typeof u === 'string' && !!u.trim())
    // The ONLY bound on this list, by design — see INGEST_MAX_MEDIA_URLS. This
    // function is the layer that decides what the column receives, so the
    // archive stays finite without a validator that would reject the request.
    .slice(0, INGEST_MAX_MEDIA_URLS);
  const picked: Record<string, unknown> = {};
  if (mediaUrls.length) picked.mediaUrls = mediaUrls;
  if (raw?.postContentType === 'article') picked.postContentType = 'article';
  return Object.keys(picked).length ? picked : undefined;
}

/** Map one normalised ingest post to the scorer's RawPost (metrics default 0). */
export function scanIngestPostToRawPost(p: ScanIngestPostDto): RawPost {
  if (p.platform === 'xiaohongshu' && !hasControlledReplyTarget(p.platform, {
    replyToId: p.externalPostId, replyUrl: p.externalPostUrl,
  })) {
    throw new BadRequestException('XIAOHONGSHU_NOTE_TARGET_INVALID');
  }
  return {
    id: p.externalPostId,
    platform: p.platform,
    externalPostId: p.externalPostId,
    externalPostUrl: p.externalPostUrl,
    channelId: p.channelId,
    channelName: p.channelName,
    authorUsername: p.authorUsername,
    authorDisplayName: p.authorDisplayName,
    authorFollowers: p.authorFollowers,
    channelFollowers: p.channelFollowers,
    authorAvatarUrl: p.authorAvatarUrl,
    title: p.title,
    postContent: p.postContent,
    postPublishedAt: new Date(p.postPublishedAt),
    metricLikes: p.metricLikes ?? 0,
    metricReplies: p.metricReplies ?? 0,
    metricRetweets: p.metricRetweets ?? 0,
    metricQuotes: p.metricQuotes ?? 0,
    metricBookmarks: p.metricBookmarks ?? 0,
    metricViews: p.metricViews ?? 0,
    metricShares: p.metricShares ?? 0,
    metricSaves: p.metricSaves ?? 0,
    metricScore: p.metricScore ?? 0,
    metricUpvoteRatio: p.metricUpvoteRatio,
    metricComments: p.metricComments ?? 0,
    rawData: pickIngestRawData(p.rawData),
  };
}
