import {
  IsEnum,
  IsString,
  IsOptional,
  MaxLength,
  IsArray,
  ArrayMaxSize,
  ValidateNested,
  IsInt,
  Min,
  IsBase64,
  ValidateIf,
} from 'class-validator';
import { Type } from 'class-transformer';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { ReportTarget, ReportReason } from '@prisma/client';
import { MESSAGE_CONTENT_MAX } from '../../messages/messages.constants';
import { REPORT_EVIDENCE_MAX } from '../../e2ee/e2ee.constants';

/** E4 §3.3: şifreli sohbette şikâyetçinin cihazından iletilen çözülmüş mesaj. */
export class ReportEvidenceItemDto {
  @ApiProperty()
  @IsString()
  messageId: string;

  @ApiProperty({ maxLength: MESSAGE_CONTENT_MAX, description: 'Şikâyetçinin çözdüğü düz metin' })
  @IsString()
  @MaxLength(MESSAGE_CONTENT_MAX)
  body: string;

  @ApiProperty({ description: 'Yük içindeki `sentAt` (ms); parmak izi doğrulaması bunu kullanır' })
  @IsInt()
  @Min(0)
  sentAt: number;

  @ApiPropertyOptional({ description: 'Mesajın parmak izi anahtarı (base64, v2 yükten)' })
  @IsOptional()
  @IsString()
  @IsBase64()
  @MaxLength(64)
  fk?: string;
}

/** C85: hedefsiz bildirimde açıklama tek bilgidir; kırpılmış hâli en az bu kadar olmalı. */
export const REPORT_GENERAL_DESCRIPTION_MIN = 10;

const isGeneral = (o: CreateReportDto) => o.targetType === ReportTarget.GENERAL;

export class CreateReportDto {
  @ApiProperty({ enum: ReportTarget })
  @IsEnum(ReportTarget)
  targetType: ReportTarget;

  // C85: GENERAL'de istenmez (gelirse yok sayılır, sunucu bildireni yazar). Diğer hedeflerde zorunlu.
  @ApiPropertyOptional({ description: 'GENERAL dışındaki hedeflerde zorunlu' })
  @ValidateIf((o: CreateReportDto) => !isGeneral(o))
  @IsString()
  targetId?: string;

  @ApiProperty({ enum: ReportReason })
  @IsEnum(ReportReason)
  reason: ReportReason;

  // C85: GENERAL'de zorunlu. Kural serviste (`ReportsService.create`): class-validator'da birden fazla
  // `ValidateIf` alanın TÜM kurallarını birlikte atlar, 500 sınırı diğer hedeflerde sessizce düşerdi.
  @ApiPropertyOptional({
    maxLength: 500,
    description: `GENERAL hedefinde zorunlu (kırpılmış en az ${REPORT_GENERAL_DESCRIPTION_MIN} karakter)`,
  })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  description?: string;

  @ApiPropertyOptional({
    type: [ReportEvidenceItemDto],
    maxItems: REPORT_EVIDENCE_MAX,
    description:
      'E4: yalnız ŞİFRELİ mesaj hedefinde anlamlı (hedef + önceki 5, çözülmüş). Şifresiz mesajda yok sayılır; sunucu kendisi okur.',
  })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(REPORT_EVIDENCE_MAX, { message: 'En fazla 6 kanıt mesajı iletilebilir.' })
  @ValidateNested({ each: true })
  @Type(() => ReportEvidenceItemDto)
  evidence?: ReportEvidenceItemDto[];
}
