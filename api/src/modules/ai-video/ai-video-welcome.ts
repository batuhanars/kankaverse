import { ConfigService } from '@nestjs/config';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { canPreviewAiVideo } from './ai-video-access';
import { DEFAULT_CREDIT_MICRO_USD, fromCredits } from './ai-video.mapper';

/** Admin panelinde bu hakkı elle verilenlerden ayıran not (kullanıcıya dönmez). */
export const WELCOME_GRANT_NOTE = 'Otomatik: e-posta doğrulama hediyesi';

type WelcomeUser = { id: string; isMinor: boolean; deletedAt: Date | null };

/**
 * C86: kullanıcı hoş geldin kredisine uygunsa miktar, değilse 0. Hediye yazımı ve arayüz ipucu AYNI kuralı kullanır.
 * Yalnız hiç hak kaydı olmamış kullanıcı uygundur: iptal edilen ya da biten hak bu yoldan geri gelmez.
 * Minör + özellik bayrağı kapısı `canPreviewAiVideo` ile ortak. Miktar 0 = kapalı.
 */
export async function eligibleWelcomeCredits(
  prisma: PrismaService,
  config: ConfigService,
  user: WelcomeUser,
): Promise<number> {
  const credits = config.get<number>('aiVideo.welcomeCredits') ?? 0;
  if (credits <= 0 || user.deletedAt !== null) return 0;
  if (!canPreviewAiVideo(config, user)) return 0;
  const existing = await prisma.aiVideoGrant.findUnique({
    where: { userId: user.id },
    select: { id: true },
  });
  return existing ? 0 : credits;
}

/**
 * C86 (R7 hafif): oturum DTO'su için ipucu. Doğrulanmış kullanıcıda her zaman 0 (hediye yalnız ilk doğrulamada);
 * böylece doğrulanmış kullanıcı için fazladan sorgu da atılmaz.
 */
export async function welcomeCreditsHint(
  prisma: PrismaService,
  config: ConfigService,
  user: WelcomeUser & { emailVerifiedAt: Date | null },
): Promise<number> {
  if (user.emailVerifiedAt !== null) return 0;
  return eligibleWelcomeCredits(prisma, config, user);
}

/**
 * C86 (R7): e-postasını İLK KEZ doğrulayan yetişkine tek seferlik hoş geldin kredisi (`eligibleWelcomeCredits`).
 * Veren alanı kullanıcının kendisi (sistem kullanıcısı yok); ayrım `note` ve audit `action` ile.
 * Döner: hak yazıldıysa true. Hata fırlatabilir; çağıran doğrulamayı bozmamak için yutar.
 */
export async function grantWelcomeAiVideoCredits(
  prisma: PrismaService,
  config: ConfigService,
  user: WelcomeUser,
): Promise<boolean> {
  const credits = await eligibleWelcomeCredits(prisma, config, user);
  if (credits === 0) return false;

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
