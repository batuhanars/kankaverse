import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AiVideoGrant, Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { DEFAULT_CREDIT_MICRO_USD, floorCredits, fromCredits, toCredits } from './ai-video.mapper';
import { grantStatus, lockAiVideoUser, spentSinceMicro } from './ai-video-grant';
import { ACTIVE_STATUSES } from './ai-video.constants';
import { isWithinMinorExceptionWindow, MINOR_EXCEPTION_MAX_MONTHS } from './ai-video-access';
import {
  AdjustAiVideoGrantDto,
  AiVideoGrantRowDto,
  UpsertAiVideoGrantDto,
} from './dto/ai-video-grant.dto';

const INT4_MAX = 2_147_483_647;

/**
 * Minöre hak (2026-12-10 sahip kararı): yalnız admin istisnayı açıkça işaretlediyse VE 18'e en fazla
 * MINOR_EXCEPTION_MAX_MONTHS ay kaldıysa. Aksi halde eskisi gibi MINOR_NOT_ALLOWED.
 */
function assertMinorExceptionAllowed(birthDate: Date, exceptionRequested: boolean): void {
  if (!exceptionRequested) {
    throw new ForbiddenException({
      message:
        'Reşit olmayan kullanıcıya yapay zeka erişimi yalnız istisna işaretlenerek verilebilir.',
      error: 'MINOR_NOT_ALLOWED',
    });
  }
  if (!isWithinMinorExceptionWindow(birthDate)) {
    throw new ForbiddenException({
      message: `İstisna yalnız 18 yaşına en fazla ${MINOR_EXCEPTION_MAX_MONTHS} ay kalmış kullanıcıya tanınabilir.`,
      error: 'MINOR_EXCEPTION_WINDOW',
    });
  }
}

const USERS_INCLUDE = {
  user: { select: { id: true, username: true } },
  grantedBy: { select: { id: true, username: true } },
} as const;

type GrantWithUsers = AiVideoGrant & {
  user: { id: string; username: string };
  grantedBy: { id: string; username: string };
};

/**
 * C40 (R7) — admin hak yönetimi. Kapı `PlatformAdminGuard` (controller). Minöre hak verilemez.
 * Her yazma AuditLog. `note` yalnız admin yanıtlarında döner; kullanıcı yüzeylerine hiç girmez.
 */
@Injectable()
export class AiVideoGrantsService {
  constructor(
    private prisma: PrismaService,
    private config: ConfigService,
  ) {}

  private creditMicro(): number {
    return this.config.get<number>('aiVideo.creditMicroUsd') ?? DEFAULT_CREDIT_MICRO_USD;
  }

  async list(): Promise<AiVideoGrantRowDto[]> {
    const rows = await this.prisma.aiVideoGrant.findMany({
      orderBy: { updatedAt: 'desc' },
      include: USERS_INCLUDE,
    });
    return Promise.all(rows.map((r) => this.toRow(r)));
  }

  /** C45: etkin (iptal/süre dolumu/bitti hariç) hakların kalan bütçesi toplamı, mikro-USD. */
  async outstandingMicro(): Promise<number> {
    const now = new Date();
    const grants = await this.prisma.aiVideoGrant.findMany({
      where: { revokedAt: null },
      select: {
        userId: true,
        startsAt: true,
        expiresAt: true,
        revokedAt: true,
        budgetMicroUsd: true,
      },
    });
    const left = await Promise.all(
      grants.map(async (g) => {
        const spent = await spentSinceMicro(this.prisma, g.userId, g.startsAt);
        return grantStatus(g, spent, now) === 'ACTIVE' ? Math.max(0, g.budgetMicroUsd - spent) : 0;
      }),
    );
    return left.reduce((a, b) => a + b, 0);
  }

  async upsert(actorId: string, userId: string, dto: UpsertAiVideoGrantDto) {
    const target = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { id: true, isMinor: true, birthDate: true, deletedAt: true },
    });
    if (!target || target.deletedAt !== null) throw new NotFoundException('Kullanıcı bulunamadı.');
    // Reşit kullanıcıda bayrak anlamsız, hep false yazılır (yanlışlıkla taşınmasın).
    const minorException = target.isMinor;
    if (target.isMinor) assertMinorExceptionAllowed(target.birthDate, dto.minorException === true);
    const expiresAt = dto.expiresAt ? new Date(dto.expiresAt) : null;
    if (expiresAt && expiresAt.getTime() <= Date.now()) {
      throw new BadRequestException({
        message: 'Bitiş tarihi gelecekte olmalı.',
        error: 'AI_VIDEO_GRANT_EXPIRY_PAST',
      });
    }
    const enteredMicro = fromCredits(dto.budgetCredits, this.creditMicro());
    const note = dto.note ? dto.note : null;
    const { saved, carriedMicro } = await this.prisma.$transaction(async (tx) => {
      // C44: devir hesabı kullanıcıya özgü kilit altında (süren üretimin rezervi kaçmasın)
      await lockAiVideoUser(tx, userId);
      const existing = await tx.aiVideoGrant.findUnique({ where: { userId } });
      let carried = 0;
      if (existing) {
        const active = await tx.aiVideoGeneration.findFirst({
          where: { userId, status: { in: ACTIVE_STATUSES } },
          select: { id: true },
        });
        if (active) {
          throw new ConflictException({
            message: 'Kullanıcının süren bir üretimi var. Bitince yenile.',
            error: 'AI_VIDEO_GRANT_RENEW_BUSY',
          });
        }
        // Kalan = bütçe - kullanılan (`spentSinceMicro`, kapı ile aynı kural); iptal edilmiş hak devretmez.
        // Yalnız tam kredi devreder: gerçek ücretler küsuratlı, bütçe tam kredi kalsın (iki ekran aynı sayıyı göstersin).
        if (existing.revokedAt === null) {
          const spent = await spentSinceMicro(tx, userId, existing.startsAt);
          const credit = this.creditMicro();
          carried = fromCredits(
            floorCredits(Math.max(0, existing.budgetMicroUsd - spent), credit),
            credit,
          );
        }
      }
      const budgetMicroUsd = enteredMicro + carried;
      if (budgetMicroUsd > INT4_MAX) {
        throw new BadRequestException({
          message: 'Kredi çok büyük.',
          error: 'AI_VIDEO_GRANT_TOO_BIG',
        });
      }
      // Yeniden verme = yeni dönem: startsAt sıfırlanır (harcanan yeniden 0'dan sayılır), iptal kalkar.
      const data = {
        budgetMicroUsd,
        startsAt: new Date(),
        expiresAt,
        revokedAt: null,
        grantedById: actorId,
        note,
        minorException,
      };
      const row = await tx.aiVideoGrant.upsert({
        where: { userId },
        create: { userId, ...data },
        update: data,
        include: USERS_INCLUDE,
      });
      return { saved: row, carriedMicro: carried };
    });
    await this.audit(actorId, 'ai_video.grant', userId, {
      budgetCredits: dto.budgetCredits,
      carriedCredits: toCredits(carriedMicro, this.creditMicro()),
      expiresAt: expiresAt?.toISOString() ?? null,
      note,
      minorException,
    });
    return this.toRow(saved);
  }

  /**
   * C47 (R7): etkin hakta bütçeyi göreli değiştirir; dönem açmaz (startsAt/expiresAt/revokedAt/grantedBy sabit).
   * Düşürme her zaman serbest (kapatmak güvenli yön) ama bütçe harcananın altına inmez; artırma minöre kapalı.
   */
  async adjust(actorId: string, userId: string, dto: AdjustAiVideoGrantDto) {
    const credit = this.creditMicro();
    const deltaMicro = fromCredits(dto.deltaCredits, credit);
    const note = dto.note ? dto.note : null;
    const { saved, beforeMicro, afterMicro } = await this.prisma.$transaction(async (tx) => {
      await lockAiVideoUser(tx, userId);
      const existing = await tx.aiVideoGrant.findUnique({ where: { userId } });
      if (!existing) throw new NotFoundException('Erişim hakkı bulunamadı.');
      const now = new Date();
      if (existing.revokedAt !== null || (existing.expiresAt && existing.expiresAt <= now)) {
        throw new ConflictException({
          message: 'Bu hak için Yenile kullan.',
          error: 'AI_VIDEO_GRANT_NOT_ADJUSTABLE',
        });
      }
      const spent = await spentSinceMicro(tx, userId, existing.startsAt);
      const remaining = Math.max(0, existing.budgetMicroUsd - spent);
      if (deltaMicro > 0) {
        await this.assertCanGrow(tx, userId);
      } else if (-deltaMicro > remaining) {
        throw new BadRequestException({
          message: 'Kalan krediden fazlası düşülemez.',
          error: 'AI_VIDEO_GRANT_REDUCE_TOO_MUCH',
        });
      }
      const budgetMicroUsd = existing.budgetMicroUsd + deltaMicro;
      if (budgetMicroUsd > INT4_MAX) {
        throw new BadRequestException({
          message: 'Kredi çok büyük.',
          error: 'AI_VIDEO_GRANT_TOO_BIG',
        });
      }
      const row = await tx.aiVideoGrant.update({
        where: { userId },
        data: { budgetMicroUsd, ...(note !== null && { note }) },
        include: USERS_INCLUDE,
      });
      return {
        saved: row,
        beforeMicro: existing.budgetMicroUsd,
        afterMicro: budgetMicroUsd,
      };
    });
    await this.audit(actorId, 'ai_video.adjust', userId, {
      deltaCredits: dto.deltaCredits,
      beforeCredits: floorCredits(beforeMicro, credit),
      afterCredits: floorCredits(afterMicro, credit),
      note,
    });
    return this.toRow(saved);
  }

  /** Artırmada hedef silinmiş ya da istisnasız minörse reddeder (düşürmede çağrılmaz). */
  private async assertCanGrow(tx: Prisma.TransactionClient, userId: string): Promise<void> {
    const target = await tx.user.findUnique({
      where: { id: userId },
      select: { isMinor: true, birthDate: true, deletedAt: true },
    });
    if (!target || target.deletedAt !== null) throw new NotFoundException('Kullanıcı bulunamadı.');
    if (!target.isMinor) return;
    const grant = await tx.aiVideoGrant.findUnique({
      where: { userId },
      select: { minorException: true },
    });
    assertMinorExceptionAllowed(target.birthDate, grant?.minorException === true);
  }

  async revoke(actorId: string, userId: string): Promise<void> {
    const grant = await this.prisma.aiVideoGrant.findUnique({ where: { userId } });
    if (!grant) throw new NotFoundException('Erişim hakkı bulunamadı.');
    await this.prisma.aiVideoGrant.update({ where: { userId }, data: { revokedAt: new Date() } });
    await this.audit(actorId, 'ai_video.revoke', userId, {
      budgetCredits: toCredits(grant.budgetMicroUsd, this.creditMicro()),
      expiresAt: grant.expiresAt?.toISOString() ?? null,
      note: grant.note,
    });
  }

  private audit(actorId: string, action: string, userId: string, metadata: Prisma.InputJsonObject) {
    return this.prisma.auditLog.create({
      data: { actorId, action, entityType: 'user', entityId: userId, metadata: metadata },
    });
  }

  private async toRow(r: GrantWithUsers): Promise<AiVideoGrantRowDto> {
    const spentMicro = await spentSinceMicro(this.prisma, r.userId, r.startsAt);
    const credit = this.creditMicro();
    return {
      user: r.user,
      // Kullanıcı ekranıyla aynı yuvarlama: bütçe/kalan aşağı, kullanılan yukarı.
      budgetCredits: floorCredits(r.budgetMicroUsd, credit),
      spentCredits: toCredits(spentMicro, credit),
      remainingCredits: floorCredits(Math.max(0, r.budgetMicroUsd - spentMicro), credit),
      startsAt: r.startsAt.toISOString(),
      expiresAt: r.expiresAt?.toISOString() ?? null,
      revokedAt: r.revokedAt?.toISOString() ?? null,
      status: grantStatus(r, spentMicro, new Date()),
      note: r.note,
      minorException: r.minorException,
      grantedBy: r.grantedBy,
    };
  }
}
