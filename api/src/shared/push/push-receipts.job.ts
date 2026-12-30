import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Cron, CronExpression } from '@nestjs/schedule';
import { PrismaService } from '../../prisma/prisma.service';

const EXPO_RECEIPTS_URL = 'https://exp.host/--/api/v2/push/getReceipts';
const BATCH = 300; // Expo tavanı 1000
const MINUTE_MS = 60_000;
/** Makbuz gönderimden hemen sonra hazır olmaz. */
const MIN_AGE_MS = MINUTE_MS;
/** Bu süre içinde makbuz çıkmazsa beklenmez; sonraki gönderim yeni bilet yazar. */
const GIVE_UP_MS = 60 * MINUTE_MS;
/** Uygulaması bir daha açılmayan cihazın ölü kaydı bu kadar sonra silinir. */
const DEAD_KEEP_MS = 60 * 24 * 60 * MINUTE_MS;

interface ExpoReceipt {
  status: 'ok' | 'error';
  message?: string;
  details?: { error?: string };
}

/**
 * 2026-12-30: Expo'nun bileti yalnız "kuyruğa aldım" der; FCM'in reddi MAKBUZDA gelir. Makbuza bakılmadığı için
 * anahtarı ölmüş telefona aylarca boşa gönderilebiliyor, kimse fark etmiyordu. Ölü kayıt silinmez, işaretlenir:
 * cihaz bir sonraki kayıtta `renew: true` alır ve yeni anahtar ister (`registerPushToken`).
 */
@Injectable()
export class PushReceiptsJob {
  private readonly logger = new Logger(PushReceiptsJob.name);

  constructor(
    private prisma: PrismaService,
    private config: ConfigService,
  ) {}

  @Cron(CronExpression.EVERY_5_MINUTES)
  async run(): Promise<void> {
    if (this.config.get<boolean>('expoPushEnabled') !== true) return;
    try {
      await this.checkReceipts();
      await this.prisma.pushToken.deleteMany({
        where: { invalidatedAt: { lt: new Date(Date.now() - DEAD_KEEP_MS) } },
      });
    } catch (err) {
      this.logger.warn(`Push makbuzları okunamadı: ${(err as Error).message}`);
    }
  }

  private async checkReceipts(): Promise<void> {
    const now = Date.now();
    const rows = await this.prisma.pushToken.findMany({
      where: {
        receiptTicketId: { not: null },
        receiptTicketAt: { lt: new Date(now - MIN_AGE_MS) },
      },
      select: { id: true, receiptTicketId: true, receiptTicketAt: true },
      orderBy: { receiptTicketAt: 'asc' },
      take: BATCH,
    });
    if (rows.length === 0) return;

    const receipts = await this.fetchReceipts(rows.map((r) => r.receiptTicketId!));
    for (const row of rows) {
      const receipt = receipts[row.receiptTicketId!];
      if (!receipt && now - row.receiptTicketAt!.getTime() < GIVE_UP_MS) continue;
      const error = receipt?.status === 'error' ? (receipt.details?.error ?? 'bilinmiyor') : null;
      const dead = error === 'DeviceNotRegistered';
      if (error && !dead) {
        this.logger.warn(`Push teslim edilemedi: ${error} ${receipt?.message ?? ''}`.trim());
      }
      // Bilet koşulu: bu arada anahtarını yenileyen cihaz (bilet silinir) eski makbuzla ölü sayılmaz.
      await this.prisma.pushToken.updateMany({
        where: { id: row.id, receiptTicketId: row.receiptTicketId },
        data: {
          receiptTicketId: null,
          receiptTicketAt: null,
          ...(dead && { invalidatedAt: new Date() }),
        },
      });
    }
  }

  private async fetchReceipts(ids: string[]): Promise<Record<string, ExpoReceipt | undefined>> {
    const res = await fetch(EXPO_RECEIPTS_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ ids }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const json = (await res.json()) as { data?: Record<string, ExpoReceipt | undefined> };
    return json.data ?? {};
  }
}
