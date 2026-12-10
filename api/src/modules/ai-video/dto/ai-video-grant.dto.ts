import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import {
  IsBoolean,
  IsInt,
  IsISO8601,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
  NotEquals,
  ValidateIf,
} from 'class-validator';

export const AI_GRANT_MAX_CREDITS = 100_000;
export const AI_GRANT_NOTE_MAX = 200;

/** `PUT /admin/ai-video/grants/:userId`: oluştur ya da yenile (yeni dönem başlatır). */
export class UpsertAiVideoGrantDto {
  @ApiProperty({ minimum: 1, maximum: AI_GRANT_MAX_CREDITS, description: 'Kredi bütçesi' })
  @IsInt()
  @Min(1)
  @Max(AI_GRANT_MAX_CREDITS)
  budgetCredits!: number;

  @ApiPropertyOptional({ nullable: true, description: 'ISO bitiş; yok/null = süresiz' })
  @ValidateIf((o: UpsertAiVideoGrantDto) => o.expiresAt !== undefined && o.expiresAt !== null)
  @IsISO8601()
  expiresAt?: string | null;

  @ApiPropertyOptional({ maxLength: AI_GRANT_NOTE_MAX, description: 'Yalnız admin içindir' })
  @IsOptional()
  @Transform(({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @MaxLength(AI_GRANT_NOTE_MAX)
  note?: string;

  @ApiPropertyOptional({
    description:
      "Reşit olmayan istisnası: yalnız 18'e en fazla 6 ay kalmış minöre; yalnız metin + ses",
  })
  @IsOptional()
  @IsBoolean()
  minorException?: boolean;
}

/** `POST /admin/ai-video/grants/:userId/adjust`: etkin hakta bütçeyi göreli değiştirir (dönem açmaz). */
export class AdjustAiVideoGrantDto {
  @ApiProperty({
    minimum: -AI_GRANT_MAX_CREDITS,
    maximum: AI_GRANT_MAX_CREDITS,
    description: 'Artı = ekle, eksi = düş; 0 geçersiz',
  })
  @IsInt()
  @Min(-AI_GRANT_MAX_CREDITS)
  @Max(AI_GRANT_MAX_CREDITS)
  @NotEquals(0)
  deltaCredits!: number;

  @ApiPropertyOptional({ maxLength: AI_GRANT_NOTE_MAX, description: 'Yalnız admin içindir' })
  @IsOptional()
  @Transform(({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @MaxLength(AI_GRANT_NOTE_MAX)
  note?: string;
}

export class AiVideoGrantRowDto {
  @ApiProperty() user!: { id: string; username: string };
  @ApiProperty() budgetCredits!: number;
  @ApiProperty() spentCredits!: number;
  @ApiProperty({ description: 'max(0, bütçe - kullanılan); yenilemede devredilecek kredi' })
  remainingCredits!: number;
  @ApiProperty() startsAt!: string;
  @ApiProperty({ nullable: true }) expiresAt!: string | null;
  @ApiProperty({ nullable: true }) revokedAt!: string | null;
  @ApiProperty({ enum: ['ACTIVE', 'EXPIRED', 'EXHAUSTED', 'REVOKED'] })
  status!: 'ACTIVE' | 'EXPIRED' | 'EXHAUSTED' | 'REVOKED';
  @ApiProperty({ nullable: true }) note!: string | null;
  @ApiProperty({ description: 'Reşit olmayan istisnası tanındı mı' }) minorException!: boolean;
  @ApiProperty() grantedBy!: { id: string; username: string };
}
