import { IsBoolean, IsIn, IsOptional, IsString, MaxLength, ValidateIf } from 'class-validator';

export class XiaohongshuDto {
  @IsOptional()
  @ValidateIf((p) => p.title !== undefined && p.title !== null && p.title !== '')
  @IsString()
  @MaxLength(20)
  title?: string;

  @IsOptional()
  @IsBoolean()
  article?: boolean;

  @IsIn(['PUBLIC_TO_EVERYONE', 'SELF_ONLY'])
  @IsString()
  privacy_level: 'PUBLIC_TO_EVERYONE' | 'SELF_ONLY';
}
