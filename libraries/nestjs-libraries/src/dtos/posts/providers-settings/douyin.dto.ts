import { IsIn, IsOptional, IsString, MaxLength, ValidateIf } from 'class-validator';

export class DouyinDto {
  @IsOptional()
  @ValidateIf((p) => p.title !== undefined && p.title !== null && p.title !== '')
  @IsString()
  @MaxLength(30)
  title?: string;

  @IsIn(['PUBLIC_TO_EVERYONE', 'MUTUAL_FOLLOW_FRIENDS', 'SELF_ONLY'])
  @IsString()
  privacy_level: 'PUBLIC_TO_EVERYONE' | 'MUTUAL_FOLLOW_FRIENDS' | 'SELF_ONLY';
}
