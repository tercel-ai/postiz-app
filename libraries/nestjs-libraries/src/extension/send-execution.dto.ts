import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  Matches,
  Min,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
  ValidateNested,
} from 'class-validator';
import { Type } from 'class-transformer';
export class ClaimSendDto {
  @IsOptional() @IsIn(['NATIVE_FLOW_V1']) authorizationMode?: 'NATIVE_FLOW_V1';
  @IsString() @MaxLength(128) requestId: string;
  @IsIn(['POST', 'REPLY']) action: 'POST' | 'REPLY';
  @IsOptional() @IsString() @Matches(/\S/) @MaxLength(128) rootPostId?: string;
  @IsOptional() @IsIn([true]) youtubeDraftRetry?: true;
  @IsOptional() @IsIn([true]) tiktokPhotoPost?: true;
  @IsOptional() @IsIn([true]) xiaohongshuArticle?: true;
  @IsOptional() @IsIn([true]) xiaohongshuMedia?: true;
  @IsOptional() @IsIn([true]) douyinPhotoPost?: true;
  @IsOptional() @IsIn([true]) xLocalVideo?: true;
}
export class ReleaseLocalVideosDto {
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(32) @IsUUID('4', { each: true })
  assetIds: string[];
}
export class ReleaseSelectedLocalVideosDto extends ReleaseLocalVideosDto {
  @IsArray() @ArrayMinSize(1) @IsString({ each: true }) @Matches(/\S/, { each: true }) @MaxLength(128, { each: true })
  postIds: string[];
}
export class StartSendDto {
  @IsOptional() @IsIn(['NATIVE_FLOW_V1']) authorizationMode?: 'NATIVE_FLOW_V1';
  @IsOptional() @IsBoolean() localVideoDraftResume?: boolean;
  @IsOptional() @IsBoolean() xLocalVideoRenewal?: boolean;
}
export class SendOutcomeDto {
  @IsString() @MaxLength(200) eventId: string;
  @IsIn(['confirmed', 'unknown', 'definitely_not_submitted']) status:
    | 'confirmed'
    | 'unknown'
    | 'definitely_not_submitted';
  @IsOptional() @IsString() @MaxLength(2048) platformId?: string;
  @IsOptional() @IsString() @MaxLength(2048) url?: string;
  @IsOptional() @IsBoolean() stopped?: boolean;
  @IsOptional() @IsString() @MaxLength(4096) evidence?: string;
  @IsOptional() @IsIn(['removed', 'gone']) removal?: 'removed' | 'gone';
}
export class EnqueueSendDto {
  @IsString() @Matches(/\S/) @MaxLength(128) rootPostId: string;
  @IsOptional() @IsIn(['API', 'EXTENSION']) publishMethod?: 'API' | 'EXTENSION';
}
class YouTubeStopDto {
  @IsIn(['verified_draft', 'upload_not_dispatched']) kind: 'verified_draft' | 'upload_not_dispatched';
  @IsInt() @Min(1) fencingVersion: number;
  @IsOptional() @IsString() @Matches(/^[A-Za-z0-9_-]{11}$/) videoId?: string;
}

class TikTokStopDto {
  @IsInt() @Min(1) fencingVersion: number;
}

class DouyinStopDto {
  @IsInt() @Min(1) fencingVersion: number;
}

export class StopSendDto {
  @IsOptional() @IsIn(['LOCAL_MEDIA_MISSING', 'CONTROLLED_REDDIT_FLAIR_SELECTION_REQUIRED', 'YOUTUBE_PRE_SAVE_STOPPED', 'TIKTOK_PRE_PUBLISH_STOPPED', 'DOUYIN_PRE_PUBLISH_STOPPED'])
  failureCode?: 'LOCAL_MEDIA_MISSING' | 'CONTROLLED_REDDIT_FLAIR_SELECTION_REQUIRED' | 'YOUTUBE_PRE_SAVE_STOPPED' | 'TIKTOK_PRE_PUBLISH_STOPPED' | 'DOUYIN_PRE_PUBLISH_STOPPED';
  @IsString() @MaxLength(200) eventId: string;
  @IsString() @MaxLength(64) journalDigest: string;
  @IsString() @MaxLength(64) permitHash: string;
  @IsIn(['PREPARED', 'CANCELLED_BEFORE_SUBMIT']) lastPhase: string;
  @IsIn([true]) noPendingSubmit: true;
  @IsString() @MaxLength(40) executorStoppedAt: string;
  @IsOptional() @ValidateNested() @Type(() => YouTubeStopDto) youtubeStop?: YouTubeStopDto;
  @IsOptional() @ValidateNested() @Type(() => TikTokStopDto) tiktokStop?: TikTokStopDto;
  @IsOptional() @ValidateNested() @Type(() => DouyinStopDto) douyinStop?: DouyinStopDto;
}

export class ResumeXThreadDto {
  @IsInt() @Min(0) expectedResolutionRevision: number;
  @IsIn([true]) reviewedRemainingAbsent: true;
}

class RevisionedSendOutcomeDto extends SendOutcomeDto {
  @IsInt() @Min(0) expectedResolutionRevision: number;
}

export class ReconcileSendDto extends RevisionedSendOutcomeDto {
  // Required for an administrator to confirm an X write that had no submit permit.
  @IsOptional() @IsString() @Matches(/^[1-9][0-9]{0,19}$/) verifiedAccountId?: string;
}

export class QueueStoredReplyDto {
  @IsUUID() sentReplyId: string;
  @IsOptional() @IsString() @MaxLength(128) integrationId?: string | null;
  // Optional legacy optimistic-concurrency metadata; simple callers only send the reply and account IDs.
  @IsOptional() @IsInt() @Min(0) expectedRouteRevision?: number;
  @IsOptional() @IsInt() @Min(0) expectedContentRevision?: number;
  @IsOptional() @IsString() @MaxLength(128) requestId?: string;
}

/** Full original reply scope plus an explicit review for a negative lookup. */
export class VerifySavedReplyDto extends RevisionedSendOutcomeDto {
  @IsOptional() @IsString() @MaxLength(256) verifiedAccountId?: string;
  @IsString() @MaxLength(100000) text: string;
  @IsString() @MaxLength(2048) targetUrl: string;
  @IsOptional() @IsBoolean() reviewedNotSent?: boolean;
}

/** Explicit attendance acknowledgments for the original single-post attempt only. */
export class ReviewPostNotSentDto {
  @IsString() @Matches(/\S/) @MaxLength(128) eventId: string;
  @IsInt() @Min(0) expectedResolutionRevision: number;
  @IsIn([true]) reviewedNotSent: true;
  @IsIn([true]) draftsClosed: true;
}

/** An owner asks for another attempt without asserting the original was unsent. */
class RetryUnconfirmedSendDto {
  @IsString() @Matches(/\S/) @MaxLength(128) requestId: string;
  @IsInt() @Min(0) expectedResolutionRevision: number;
}

export class ExpectedRedditFlairDto {
  @IsString() @MaxLength(128) id: string;
  @IsString() @MaxLength(128) name: string;
  @IsString() @MaxLength(128) label: string;
}

export class RetryRedditFlairDto {
  @IsString() @Matches(/^[a-z0-9_]{2,21}$/i) subreddit: string;
  @IsOptional() @IsString() @Matches(/\S/) @MaxLength(128) flairLabel: string | null;
  @IsBoolean() flairRequired: boolean;
  @IsOptional() @IsString() @Matches(/^[a-z0-9-]{1,36}$/i) flairId?: string;
  @IsOptional() @ValidateNested() @Type(() => ExpectedRedditFlairDto) expectedFlair?: ExpectedRedditFlairDto;
  @IsIn([true]) reviewedNotSent: true;
  @IsOptional() @IsIn([true]) selectionConfirmed?: true;
  @IsOptional() @IsIn([true]) selectionRequired?: true;
}

class YouTubeDraftRetryDto {
  @IsUUID() executionId: string;
  @IsString() @Matches(/^[A-Za-z0-9_-]{11}$/) videoId: string;
}

export class RetryUnconfirmedPostDto extends RetryUnconfirmedSendDto {
  @IsOptional() @IsString() @Matches(/\S/) @MaxLength(128) confirmedIntegrationId?: string;
  @IsOptional() @IsBoolean() confirmDuplicateRisk?: boolean;
  @IsOptional() @ValidateNested() @Type(() => RetryRedditFlairDto) redditFlair?: RetryRedditFlairDto;
  @IsOptional() @ValidateNested() @Type(() => YouTubeDraftRetryDto) youtubeDraft?: YouTubeDraftRetryDto;
  @IsOptional() @IsIn(['now', 'youtube-draft']) type?: 'now' | 'youtube-draft';
}

export class RetryUnconfirmedReplyDto extends RetryUnconfirmedSendDto {
  @IsOptional() @IsBoolean() confirmDuplicateRisk?: boolean;
}
