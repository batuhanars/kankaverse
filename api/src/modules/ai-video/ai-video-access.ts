import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../../prisma/prisma.service';
import { AiVideoDb, findActiveAiVideoGrant } from './ai-video-grant';

/**
 * İstisna yalnız 18 yaşına en fazla bu kadar ay kalmış minöre tanınabilir (sahip kararı 2026-12-10).
 * Sınır sabitte durur, kaymasın diye admin formundan değiştirilemez.
 */
export const MINOR_EXCEPTION_MAX_MONTHS = 6;

/** Kapının okuduğu kullanıcı alanları. `birthDate` yoksa minör istisnası hiç değerlendirilmez. */
export type AiVideoUser = { id: string; isMinor: boolean; birthDate?: Date | null };

/**
 * R7 — yapay zeka video kapısının TEK noktası (para harcar, kullanıcı içeriği üçüncü tarafa gider).
 * Guard (sunucu otoritesi) ve oturum DTO'sundaki `aiVideoAllowed` (arayüz ipucu) AYNI fonksiyonu çağırır.
 * Bayrak + anahtar + etkin admin hakkı + reşit olmama kapısı (C40: async); isModerator BİLEREK yetmez (yetki kendiliğinden yayılmasın).
 */
export async function canUseAiVideo(
  config: ConfigService,
  prisma: PrismaService,
  user: AiVideoUser,
): Promise<boolean> {
  // Pika şartı 18+; minöre yalnız admin'in bilerek tanıdığı istisna ile (canSeeAiVideo).
  if (!(await canSeeAiVideo(config, prisma, user))) return false;
  if (!config.get<string>('aiVideo.apiKey')) return false;
  // C40/C43: tek erişim kaynağı panelden tanımlı hak (kredi bütçesi + isteğe bağlı bitiş).
  return (await findActiveAiVideoGrant(prisma, user.id)) !== null;
}

/**
 * Minör + özellik bayrağı kapısı: hem `canUseAiVideo`nun ilk iki adımı hem C33 tanıtımı hem de C44 "kendi
 * verim" uçları (hak istemez) bu TEK fonksiyona bağlı; kopyası yok.
 * C33 — pasif tanıtım (arayüz ipucu). Reşit olan herkes düğmeyi görür (kilitli modda); minör asla. Bayrak kapalıysa kimse görmez.
 * Kilitli istemci hiçbir yapay zeka ucunu çağırmaz; çağırırsa guard bugünkü gibi reddeder.
 * Hoş geldin kredisi de buna bağlı: minör istisnası hediye krediye uzanmaz.
 */
export function canPreviewAiVideo(config: ConfigService, user: { isMinor: boolean }): boolean {
  return !user.isMinor && config.get<boolean>('aiVideo.enabled') === true;
}

/**
 * Özelliği görebilir mi: reşit (canPreviewAiVideo) ya da istisnası olan minör. Guard'ın hak istemeyen uçları
 * (kendi verim, seçenekler) ve oturum ipuçları bunu kullanır.
 */
export async function canSeeAiVideo(
  config: ConfigService,
  prisma: AiVideoDb,
  user: AiVideoUser,
): Promise<boolean> {
  if (canPreviewAiVideo(config, user)) return true;
  return config.get<boolean>('aiVideo.enabled') === true && (await hasMinorException(prisma, user));
}

/** 18. doğum gününe en fazla MINOR_EXCEPTION_MAX_MONTHS ay kaldı mı (doğum tarihi yoksa hayır). */
export function isWithinMinorExceptionWindow(
  birthDate: Date | null | undefined,
  now = new Date(),
): boolean {
  if (!birthDate) return false;
  const windowStart = new Date(birthDate);
  windowStart.setFullYear(windowStart.getFullYear() + 18);
  windowStart.setMonth(windowStart.getMonth() - MINOR_EXCEPTION_MAX_MONTHS);
  return now.getTime() >= windowStart.getTime();
}

/**
 * Minör istisnası: hak kaydında `minorException` işaretli, hak iptal edilmemiş ve kullanıcı hâlâ pencere içinde.
 * Pencere her istekte yeniden sınanır (kayıt sonradan elle değiştirilse de sınır aşılamaz).
 */
export async function hasMinorException(prisma: AiVideoDb, user: AiVideoUser): Promise<boolean> {
  if (!user.isMinor || !isWithinMinorExceptionWindow(user.birthDate)) return false;
  const grant = await prisma.aiVideoGrant.findUnique({
    where: { userId: user.id },
    select: { minorException: true, revokedAt: true },
  });
  return grant?.minorException === true && grant.revokedAt === null;
}

/**
 * Oturum DTO'sunun üç ipucu tek yerde: izinli, görünür (pasif tanıtım dahil), yaş kilidi (minör + bayrak açık +
 * istisna yok → düğme görünür, tıklayınca yalnız 18+ açıklaması).
 */
export async function aiVideoUserHints(
  config: ConfigService,
  prisma: PrismaService,
  user: AiVideoUser,
): Promise<{ allowed: boolean; preview: boolean; ageLocked: boolean }> {
  const preview = await canSeeAiVideo(config, prisma, user);
  const enabled = config.get<boolean>('aiVideo.enabled') === true;
  return {
    allowed: preview && (await canUseAiVideo(config, prisma, user)),
    preview,
    ageLocked: user.isMinor && enabled && !preview,
  };
}
