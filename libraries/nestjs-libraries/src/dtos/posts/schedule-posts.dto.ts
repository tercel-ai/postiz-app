import { Type } from 'class-transformer';
import {
  ArrayNotEmpty,
  IsArray,
  IsDateString,
  Equals,
  Matches,
  IsIn,
  IsInt,
  Min,
  IsOptional,
  IsString,
  MaxLength,
  MinLength,
  ValidateNested,
} from 'class-validator';

/**
 * One post to commit to the send queue (DRAFT -> QUEUE). `id` is the ROOT post
 * of a channel's chain — its thread children are flipped with it. `publishMethod`
 * is the user's optional choice of send path; omit it to let the backend resolve
 * the only viable path (and, when both are viable, default to the extension).
 */
export class SchedulePostItemDto {
  @IsString()
  id!: string;

  @IsOptional()
  @IsIn(['now', 'schedule'])
  type?: 'now' | 'schedule';

  // Lowercase to match the public PublishMethod contract; the backend maps it to
  // the Prisma enum. A choice the post cannot honour (e.g. 'api' with no bound
  // account) fails that item individually, not the whole batch.
  @IsOptional()
  @IsIn(['extension', 'api'])
  publishMethod?: 'extension' | 'api';

  // Optional new schedule time for THIS post (ISO). Set per-post — a batch can
  // commit different posts at different times. Omit to keep the post's existing
  // (materialized) publishDate. Applies to the post's whole thread chain.
  @IsOptional()
  @IsDateString()
  date?: string;

  // An explicit account change is valid only for preauthorization controlled Post Now.
  @IsOptional() @IsString() @MinLength(1) @MaxLength(128) integrationId?: string;
  @IsOptional() @IsString() @MinLength(1) @MaxLength(128) requestId?: string;

  @IsOptional() @IsString() @MaxLength(128) reviewedExecutionId?: string;

  @IsOptional() @IsInt() @Min(0) expectedRouteRevision?: number;
  @IsOptional() @IsInt() @Min(0) expectedContentRevision?: number;
}

/**
 * Body for POST /posts/schedule — commit a batch of hand-picked DRAFT posts to
 * the send queue. The DB QUEUE state is the single source of truth; the send
 * path (extension vs API) is decided here, once per post, and both executors
 * read that decision so a post is never double-sent.
 *
 * Explicit ids only. This route used to accept a `planId` as an alternative way
 * to name the batch ("activate this plan"), which made it a project-scoped
 * action wearing an org-scoped body: it carried no projectId, so the global
 * ProjectAuthGuard never fired on it and nothing checked that the plan belonged
 * to a project the caller was acting on. Activating a plan now lives at
 * POST /projects/:projectId/automation/publishing, where the project is named
 * in the path and the plan is resolved server-side — so a client cannot name a
 * plan at all, let alone the wrong one.
 */
export class SchedulePostsDto {
  @IsArray()
  @ArrayNotEmpty()
  @ValidateNested({ each: true })
  @Type(() => SchedulePostItemDto)
  posts!: SchedulePostItemDto[];
}

export class LegacyPostRetryReviewDto {
  @IsString() @MinLength(1) @MaxLength(128) requestId!: string;
  @IsString() @MinLength(1) @MaxLength(128) integrationId!: string;
  @IsString() @Matches(/^[a-f0-9]{64}$/) expectedRecoveryRevision!: string;
  @Equals(true) reviewedNotSent!: true;
  @Equals(true) draftsClosed!: true;
}

/** Optional scheduling intent for the existing failed-post retry endpoint. */
export class RetryPostScheduleDto {
  @IsOptional()
  @IsIn(['now', 'schedule'])
  type?: 'now' | 'schedule';

  @IsOptional() @ValidateNested() @Type(() => LegacyPostRetryReviewDto)
  legacyReview?: LegacyPostRetryReviewDto;
}
