import { ConfigService } from '@nestjs/config';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { canPreviewAiVideo } from './ai-video-access';
import { DEFAULT_CREDIT_MICRO_USD, fromCredits } from './ai-video.mapper';

/** Admin panelinde bu hakkı elle verilenlerden ayıran not (kullanıcıya dönmez). */
export const WELCOME_GRANT_NOTE = 'Otomatik: e-posta doğrulama hediyesi';

/**
 * C86 (R7): e-postasını İLK KEZ doğrulayan yetişkine tek seferlik hoş geldin kredisi.
 * Yalnız hiç hak kaydı olmamış kullanıcıya verilir: iptal edilen ya da biten hak bu yoldan geri gelmez.
 * Minör + özellik bayrağı kapısı `canPreviewAiVideo` ile ortak. Miktar 0 = kapalı.
 * Veren alanı kullanıcının kendisi (sistem kullanıcısı yok); ayrım `note` ve audit `action` ile.
 * Döner: hak yazıldıysa true. Hata fırlatabilir; çağıran doğrulamayı bozmamak için yutar.
 */
export async function grantWelcomeAiVideoCredits(
  prisma: PrismaService,
  config: ConfigService,
  user: { id: string; isMinor: boolean; deletedAt: Date | null },
): Promise<boolean> {
  const credits = config.get<number>('aiVideo.welcomeCredits') ?? 0;
  if (credits <= 0 || user.deletedAt !== null) return false;
  if (!canPreviewAiVideo(config, user)) return false;

  const existing = await prisma.aiVideoGrant.findUnique({
    where: { userId: user.id },
    select: { id: true },
  });
  if (existing) return false;

  const creditMicro = config.get<number>('aiVideo.creditMicroUsd') ?? DEFAULT_CREDIT_MICRO_USD;
  try {
    await prisma.$transaction([
      prisma.aiVideoGrant.create({
        data: {
          userId: user.id,
          budgetMicroUsd: fromCredits(credits, creditMicro),
          grantedById: user.id,
          note: WELCOME_GRANT_NOTE,
        },
      }),
      prisma.auditLog.create({
        data: {
          actorId: user.id,
          action: 'ai_video.welcome_grant',
          entityType: 'user',
          entityId: user.id,
          metadata: { budgetCredits: credits },
        },
      }),
    ]);
    return true;
  } catch (err) {
    // Eşzamanlı ikinci istek (userId tekil): hak zaten yazıldı, sessizce geç.
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') return false;
    throw err;
  }
}
