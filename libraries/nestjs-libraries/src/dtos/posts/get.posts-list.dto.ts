import { ArrayMaxSize, IsArray, IsBoolean, IsEnum, IsIn, IsInt, IsOptional, IsString, Max, Min } from 'class-validator';
import { Transform, Type } from 'class-transformer';
import { ApiPropertyOptional } from '@nestjs/swagger';
import { State } from '@prisma/client';
import { VALID_POST_SOURCES, PostSource } from '@gitroom/nestjs-libraries/dtos/posts/post-source';

export const VALID_CHANNELS = [
  'x', 'reddit', 'linkedin', 'linkedin-page', 'instagram',
  'instagram-standalone', 'facebook', 'youtube', 'tiktok',
  'pinterest', 'threads', 'mastodon', 'bluesky', 'medium',
  'devto', 'hashnode', 'wordpress', 'discord', 'slack',
  'telegram', 'dribbble', 'kick', 'twitch', 'lemmy',
  // NOTE: values must equal the provider `identifier` strings registered in
  // integration.manager.ts (they are matched against Post.providerIdentifier).
  // 'hackernews' has no hyphen there.
  'listmonk', 'gmb', 'wrapcast', 'nostr', 'vk', 'quora', 'hackernews', 'toutiao', 'douyin', 'xiaohongshu'
] as const;

export type Channel = (typeof VALID_CHANNELS)[number];

export class GetPostsListDto {
  @ApiPropertyOptional({ minimum: 1, default: 1 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number = 1;

  @ApiPropertyOptional({ minimum: 1, maximum: 100, default: 20 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  pageSize?: number = 20;

  @ApiPropertyOptional({ enum: State })
  @IsOptional()
  @IsEnum(State)
  state?: State;

  @ApiPropertyOptional({ type: [String] })
  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  @Transform(({ value }) =>
    (Array.isArray(value) ? value : [value]).flatMap((v: string) =>
      v.includes(',') ? v.split(',') : [v]
    )
  )
  integrationId?: string[];

  @ApiPropertyOptional({ type: [String], description: 'Filter by provider type (e.g. x, reddit, linkedin)', enum: VALID_CHANNELS })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(30)
  @IsString({ each: true })
  @IsIn(VALID_CHANNELS as unknown as string[], { each: true })
  @Transform(({ value }) =>
    (Array.isArray(value) ? value : [value]).flatMap((v: string) =>
      v.includes(',') ? v.split(',') : [v]
    )
  )
  channel?: Channel[];

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  sourcePostId?: string;

  // Opaque aisee-core products.id. Omitting it returns every post the caller
  // can already see (legacy, non-project behavior preserved during migration
  // — project-scoped-post-engage-design.md §8/§11).
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  projectId?: string;

  // Filter to only the posts generated under one OperationPlan.
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  operationPlanId?: string;

  // Presence filter on Post.operationPlanId: `true` keeps only plan-generated
  // posts, `false` keeps only posts with no plan. Omitting it returns both.
  // Ignored when `operationPlanId` is also given (the explicit id wins).
  @ApiPropertyOptional({
    description:
      'true = only posts that belong to an OperationPlan; false = only posts without one. Ignored when operationPlanId is set.',
  })
  @IsOptional()
  @Transform(({ value }) => value === 'true' || value === true)
  @IsBoolean()
  hasOperationPlan?: boolean;

  // Filter to only the posts generated from ONE EngageOpportunity. Mirrors
  // GetPostsDto — unguarded by design, see the note there.
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  referenceOpportunityId?: string;

  // Presence filter for reference-posts — the AI originals produced by
  // POST /engage/opportunities/:id/generate-post
  // (docs/engage/reference-post-generation.md). Mirrors GetPostsDto: `true`
  // keeps only them, `false` keeps everything else, omitting it returns both,
  // and an explicit `referenceOpportunityId` wins over it.
  @ApiPropertyOptional({
    description:
      'true = only AI posts generated from an engage opportunity; false = only posts that are not. Ignored when referenceOpportunityId is set.',
  })
  @IsOptional()
  @Transform(({ value }) => value === 'true' || value === true)
  @IsBoolean()
  isReferencePost?: boolean;

  // Filter by Post.source. Single value ('engage') or comma-separated list
  // ('calendar,chat'); omitting it returns all sources. Mirrors GetPostsDto.
  @ApiPropertyOptional({ enum: VALID_POST_SOURCES, isArray: true })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(VALID_POST_SOURCES.length)
  @IsString({ each: true })
  @IsIn(VALID_POST_SOURCES as unknown as string[], { each: true })
  @Transform(({ value }) =>
    (Array.isArray(value) ? value : [value]).flatMap((v: string) =>
      v.includes(',') ? v.split(',') : [v]
    )
  )
  source?: PostSource[];

  @ApiPropertyOptional({ enum: ['templates', 'timeline'], default: 'timeline' })
  @IsOptional()
  @IsIn(['templates', 'timeline'])
  view?: 'templates' | 'timeline' = 'timeline';

  @ApiPropertyOptional({ enum: ['publishDate', 'createdAt', 'updatedAt', 'state'], default: 'publishDate' })
  @IsOptional()
  @IsIn(['publishDate', 'createdAt', 'updatedAt', 'state'])
  sortBy?: 'publishDate' | 'createdAt' | 'updatedAt' | 'state' = 'publishDate';

  @ApiPropertyOptional({ enum: ['asc', 'desc'], default: 'desc' })
  @IsOptional()
  @IsIn(['asc', 'desc'])
  sortOrder?: 'asc' | 'desc' = 'desc';
}
