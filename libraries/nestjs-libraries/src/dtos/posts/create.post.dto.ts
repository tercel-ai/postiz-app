import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsDateString,
  IsDefined,
  IsIn,
  IsNumber,
  IsInt,
  Min,
  Max,
  IsOptional,
  IsString,
  MinLength,
  MaxLength,
  Validate,
  ValidateIf,
  ValidateNested,
} from 'class-validator';
import { Type } from 'class-transformer';
import { PostMediaDto } from '@gitroom/nestjs-libraries/dtos/media/media.dto';
import {
  allProviders,
  type AllProvidersSettings,
  EmptySettings,
} from '@gitroom/nestjs-libraries/dtos/posts/providers-settings/all.providers.settings';
import { ValidContent } from '@gitroom/helpers/utils/valid.images';
import {
  VALID_POST_SOURCES,
  PostSource,
} from '@gitroom/nestjs-libraries/dtos/posts/post-source';

export class Integration {
  @IsDefined()
  @IsString()
  id: string;
}

export class PostContent {
  @IsDefined()
  @IsString()
  @Validate(ValidContent)
  content: string;

  @IsOptional()
  @IsString()
  id: string;

  @IsOptional()
  @IsNumber()
  delay: number;

  @IsArray()
  @Type(() => PostMediaDto)
  @ValidateNested({ each: true })
  image: PostMediaDto[];
}

export class Post {
  @IsOptional() @IsString() @MaxLength(128)
  itemKey?: string;

  @IsOptional() @IsIn(['EXPLICIT', 'INHERIT'])
  accountSelectionMode?: 'EXPLICIT' | 'INHERIT';

  @IsOptional() @IsString() @MaxLength(128) reviewedExecutionId?: string;

  // Explicit confirmation of a held original, separate from editor prefill.
  @IsOptional() @IsString() @MinLength(1) @MaxLength(128)
  confirmedIntegrationId?: string;

  @IsOptional() @IsInt() @Min(0) @Max(2147483646)
  expectedRouteRevision?: number;

  @IsOptional() @IsInt() @Min(0)
  expectedContentRevision?: number;

  // Optional: `Post.integrationId` is nullable, and operation-plan posts for a
  // platform the org has NOT connected are materialized without one — they are
  // published in-browser by the extension, which resolves the platform from
  // `settings.__type`. Editing such a post must not require inventing an
  // integration. Omitted on an update leaves the post's current integration
  // untouched; omitted on a create makes a post with no bound account.
  @IsOptional()
  @Type(() => Integration)
  @ValidateNested()
  integration?: Integration;

  // Explicit platform for a post with no bound account (extension-published,
  // e.g. operation-plan posts for a platform the org never connected). Optional:
  // when an `integration` is provided this is ignored and re-derived server-side
  // from the bound account (mapTypeToPost); when omitted here it falls back to
  // `settings.__type` for back-compat. Persisted as `Post.providerIdentifier`,
  // the source of truth for platform routing.
  @IsOptional()
  @IsString()
  providerIdentifier?: string;

  @IsDefined()
  @ArrayMinSize(1)
  @IsArray()
  @Type(() => PostContent)
  @ValidateNested({ each: true })
  value: PostContent[];

  @IsOptional()
  @IsString()
  group: string;

  // Explicit send-path choice for this post (extension vs backend API). Optional:
  // when omitted, routing falls back to the platform-capability check at publish
  // time (see PublishMethod / startWorkflow). Validated + resolved server-side
  // against the post's platform + bound account; an impossible choice is rejected.
  @IsOptional()
  @IsIn(['extension', 'api'])
  publishMethod?: 'extension' | 'api';

  @ValidateNested()
  @Type(() => EmptySettings, {
    keepDiscriminatorProperty: true,
    discriminator: {
      property: '__type',
      subTypes: allProviders(EmptySettings),
    },
  })
  settings: AllProvidersSettings;
}

class Tags {
  @IsDefined()
  @IsString()
  value: string;

  @IsDefined()
  @IsString()
  label: string;
}

export class CreatePostDto {
  @IsOptional() @IsString() @MaxLength(128)
  requestId?: string;

  @IsDefined()
  @IsIn(['draft', 'schedule', 'now'])
  type: 'draft' | 'schedule' | 'now';

  // Opaque aisee-core products.id. Omit for a legacy, non-project post
  // (project-scoped-post-engage-design.md §8/§11 — must keep working during
  // migration). ProjectAuthGuard has already authorized this value against
  // the caller's organization by the time this DTO is validated.
  @IsOptional()
  @IsString()
  projectId?: string;

  @IsOptional()
  @IsIn(VALID_POST_SOURCES as unknown as string[])
  source?: PostSource;

  @IsOptional()
  @IsString()
  order?: string;

  @IsDefined()
  @IsBoolean()
  shortLink: boolean;

  @IsOptional()
  @IsNumber()
  inter?: number;

  @IsDefined()
  @IsDateString()
  date: string;

  @IsArray()
  @IsDefined()
  @ValidateNested({ each: true })
  tags: Tags[];

  @ValidateIf((o) => o.type !== 'draft')
  @IsDefined()
  @Type(() => Post)
  @IsArray()
  @ValidateNested({ each: true })
  @ArrayMinSize(1)
  // Bounds ONE request. The draft ceiling and the send quota bound the total,
  // but neither stops a single body from carrying an unbounded array — which is
  // the cheapest way to make the server do a lot of work for one round trip.
  // Well above any real batch: the editor sends one post per connected channel.
  @ArrayMaxSize(100)
  posts: Post[];
}
