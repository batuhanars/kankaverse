import { PrismaService } from '../../prisma/prisma.service';
import { WelcomeItemDto } from './dto/e2ee.dto';
import { E2EE_ERRORS, fromB64 } from './e2ee.util';

/** 🔴 R7 — grup kurma, commit ve yeniden kurma (E9) için ortak cihaz denetimleri ve Welcome satırları. */

export function welcomeRows(
  channelId: string,
  epoch: number,
  generation: number,
  welcomes: WelcomeItemDto[],
) {
  return welcomes.map((w) => ({
    channelId,
    epoch,
    generation,
    targetDeviceId: w.deviceId,
    welcome: fromB64(w.welcome),
  }));
}

/** Welcome hedefleri: tekrarsız, ETKİN, kanal üyelerine ait ve gönderenin kendisi değil. deviceId → userId. */
export async function resolveWelcomeTargets(
  prisma: PrismaService,
  welcomes: WelcomeItemDto[],
  memberIds: string[],
  senderDeviceId: string,
): Promise<Map<string, string>> {
  const ids = welcomes.map((w) => w.deviceId);
  const devices = await prisma.e2eeDevice.findMany({
    where: { id: { in: ids }, revokedAt: null, userId: { in: memberIds } },
    select: { id: true, userId: true },
  });
  if (new Set(ids).size !== ids.length || devices.length !== ids.length) {
    throw E2EE_ERRORS.invalidPayload('Welcome hedefleri geçersiz.');
  }
  if (ids.includes(senderDeviceId)) {
    throw E2EE_ERRORS.invalidPayload('Gönderen cihaza Welcome gönderilemez.');
  }
  return new Map(devices.map((d) => [d.id, d.userId]));
}

/**
 * §2.2 / E2 §0: grup en az İKİ üyenin (gönderen dahil) etkin cihazıyla kurulur. 1-1'de bu "iki üyenin de
 * cihazı var" demektir (E1 kuralı aynen); grupta cihazsız üye engel DEĞİL, cihaz kaydedince sonradan eklenir.
 * Gönderenin kendi etkin cihazı çağıran tarafta (`requireActiveDevice`) zaten doğrulanır.
 */
export async function assertEnoughMembersHaveDevice(
  prisma: PrismaService,
  memberIds: string[],
): Promise<void> {
  const active = await prisma.e2eeDevice.findMany({
    where: { userId: { in: memberIds }, revokedAt: null },
    select: { userId: true },
    distinct: ['userId'],
  });
  if (active.length < 2) throw E2EE_ERRORS.notEligible();
}
