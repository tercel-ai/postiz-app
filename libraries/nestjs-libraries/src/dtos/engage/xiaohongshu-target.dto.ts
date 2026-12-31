import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize, ArrayNotEmpty, IsArray, IsBoolean, IsInt, IsNotEmpty, IsOptional, IsString, Matches,
  Max, Min, ValidateNested,
} from 'class-validator';

export class XhsTargetQueryDto {
  @IsOptional() @Matches(/^[a-f0-9]{24}$/)
  noteId?: string;

  @Type(() => Number) @IsInt() @Min(1) @Max(1000000)
  page = 1;

  @Type(() => Number) @IsInt() @Min(1) @Max(100)
  pageSize = 25;

  @Transform(({ value }) => value === 'true' ? true : value === 'false' ? false : value)
  @IsBoolean()
  onlyBrokenUrls = true;
}

class XhsTargetItemDto {
  @IsString() @IsNotEmpty() id: string;
  @IsString() @IsNotEmpty() previousUrl: string;
  @IsString() @IsNotEmpty() externalPostUrl: string;
}

export class XhsTargetRepairDto {
  @IsArray() @ArrayNotEmpty() @ArrayMaxSize(100)
  @ValidateNested({ each: true }) @Type(() => XhsTargetItemDto)
  items: XhsTargetItemDto[];
}
