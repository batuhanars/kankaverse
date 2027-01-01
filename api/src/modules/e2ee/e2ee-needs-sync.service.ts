import { Injectable } from '@nestjs/common';
import { RequestUser } from '../../common/types/request-user';
import { PrismaService } from '../../prisma/prisma.service';
import { E2eeDevicesService } from './e2ee-devices.service';
import { E2EE_NEEDS_SYNC_MAX } from './e2ee.constants';

/**
 * E9 §3: çağıran cihazın grubunda olduğu ama bir üyenin etkin cihazının eksik kaldığı kanallar. `devices-changed`
 * haberini kaçıran cihaz açılışta bununla yakalar. Sunucu MLS ağacını göremez; üyelik kaydı yaklaşıktır: grubu kuran
 * ya da güncel nesilde (E9) Welcome'ı olan cihaz. Kesin farkı istemci kendi ağacından çıkarır, fazladan dönen kanal zararsızdır.
 */
@Injectable()
export class E2eeNeedsSyncService {
  constructor(
    private prisma: PrismaService,
    private devices: E2eeDevicesService,
  ) {}

  async list(user: RequestUser): Promise<{ channelIds: string[] }> {
    const device = await this.devices.requireActiveDevice(user);
    // "Gruba alınmış" = kuran ya da Welcome'ı bu üyelik döneminde yazılmış (çıkarılıp geri eklenen üyenin, kurucu
    // dahil, eski kaydı ve eski neslin Welcome'ı sayılmaz). Eksik cihazın claim edilebilir paketi olmalı, yoksa eklenemez.
    const rows = await this.prisma.$queryRaw<{ channelId: string }[]>`
      SELECT g."channelId"
      FROM "E2eeGroup" g
      JOIN "Channel" c ON c.id = g."channelId" AND c."deletedAt" IS NULL
      JOIN "ChannelMember" me ON me."channelId" = g."channelId" AND me."userId" = ${user.id}
      WHERE (
          (
            g."createdById" = ${device.id}
            AND NOT EXISTS (
              SELECT 1 FROM "E2eeHandshake" h
              WHERE h."channelId" = g."channelId" AND h."generation" = g."generation"
                AND h."epoch" = 0 AND h."createdAt" < me."createdAt"
            )
          )
          OR EXISTS (
            SELECT 1 FROM "E2eeWelcome" w
            WHERE w."channelId" = g."channelId" AND w."targetDeviceId" = ${device.id}
              AND w."generation" = g."generation"
              AND w."deliveredAt" IS NOT NULL AND w."createdAt" >= me."createdAt"
          )
        )
        AND EXISTS (
          SELECT 1
          FROM "ChannelMember" m
          JOIN "E2eeDevice" d ON d."userId" = m."userId" AND d."revokedAt" IS NULL
          WHERE m."channelId" = g."channelId"
            AND (
              d.id <> g."createdById"
              OR EXISTS (
                SELECT 1 FROM "E2eeHandshake" h2
                WHERE h2."channelId" = g."channelId" AND h2."generation" = g."generation"
                  AND h2."epoch" = 0 AND h2."createdAt" < m."createdAt"
              )
            )
            AND d.id <> ${device.id}
            AND EXISTS (
              SELECT 1 FROM "E2eeKeyPackage" k
              WHERE k."deviceId" = d.id AND (k."consumedAt" IS NULL OR k."lastResort")
            )
            AND NOT EXISTS (
              SELECT 1 FROM "E2eeWelcome" w2
              WHERE w2."channelId" = g."channelId" AND w2."targetDeviceId" = d.id
                AND w2."generation" = g."generation"
                AND w2."createdAt" >= m."createdAt"
            )
        )
      ORDER BY (
          SELECT msg."createdAt" FROM "Message" msg
          WHERE msg."channelId" = g."channelId"
          ORDER BY msg."createdAt" DESC
          LIMIT 1
        ) DESC NULLS LAST, g."createdAt" DESC, g."channelId"
      LIMIT ${E2EE_NEEDS_SYNC_MAX}`;
    return { channelIds: rows.map((r) => r.channelId) };
  }
}
