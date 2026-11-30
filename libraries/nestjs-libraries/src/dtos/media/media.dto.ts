import { IsDefined, IsIn, IsInt, IsOptional, IsString, IsUrl, IsUUID, Max, MaxLength, Min, ValidateIf, Validate } from 'class-validator';
import { ValidUrlExtension, ValidUrlPath } from '@gitroom/helpers/utils/valid.url.path';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

export class MediaDto {
  @ApiProperty()
  @IsString()
  @IsDefined()
  id: string;

  @ApiProperty()
  @IsString()
  @IsDefined()
  @Validate(ValidUrlPath)
  @Validate(ValidUrlExtension)
  path: string;

  @ApiPropertyOptional()
  @ValidateIf((o) => o.alt)
  @IsString()
  alt?: string;

  @ApiPropertyOptional()
  @ValidateIf((o) => o.thumbnail)
  @IsUrl()
  thumbnail?: string;
}

export class PostMediaDto extends MediaDto {
  @ValidateIf(o => o.storageType !== 'local_opfs')
  declare id: string;

  @ValidateIf(o => o.storageType !== 'local_opfs')
  declare path: string;

  @IsOptional() @IsIn(['remote', 'local_opfs'])
  storageType?: 'remote' | 'local_opfs';

  @ValidateIf(o => o.storageType === 'local_opfs') @IsUUID('4')
  localAssetId?: string;

  @ValidateIf(o => o.storageType === 'local_opfs') @IsString() @MaxLength(128)
  ownerNodeId?: string;

  @ValidateIf(o => o.storageType === 'local_opfs') @IsString() @MaxLength(255)
  fileName?: string;

  @ValidateIf(o => o.storageType === 'local_opfs') @IsString() @MaxLength(128)
  mimeType?: string;

  @ValidateIf(o => o.storageType === 'local_opfs') @IsInt() @Min(1) @Max(Number.MAX_SAFE_INTEGER)
  fileSize?: number;

  @IsOptional() @IsUrl({ protocols: ['https'], require_protocol: true })
  coverUrl?: string;

  @IsOptional() @Min(0)
  durationSec?: number;

  @IsOptional() @IsInt() @Min(1)
  width?: number;

  @IsOptional() @IsInt() @Min(1)
  height?: number;

}
