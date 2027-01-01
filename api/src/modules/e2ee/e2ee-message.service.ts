import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { RequestUser } from '../../common/types/request-user';
import { E2eeDevicesService } from './e2ee-devices.service';
import { mlsGroupIdOf } from './e2ee-mls-header.util';
import { bytesEqual, E2EE_ERRORS, fromB64 } from './e2ee.util';

export type E2eeSendPlan =
  | { encrypted: false }
  | {
      encrypted: true;
      senderDeviceId: string;
      ciphertext: Uint8Array<ArrayBuffer>;
      /** E4: yoksa null (v1 istemci; düzenlemede verilmezse eski tag silinir, yeni içerikle uyuşmaz). */
      frankingTag: Uint8Array<ArrayBuffer> | null;
    };

type CallerRef = Pick<RequestUser, 'id' | 'tokenFamily'>;
type Payload = {
  content?: string;
  ciphertext?: string;
  frankingTag?: string;
  mentionUserIds?: string[];
};

/** Yalnız şifreli gönderimde anlamlı alanlar: şifresiz kanalda/mesajda gelirse 422. */
const hasE2eeOnlyField = (dto: Payload): boolean =>
  dto.ciphertext !== undefined || dto.frankingTag !== undefined || dto.mentionUserIds !== undefined;

/**
 * Mesaj uçlarının E2EE kuralları (§2.5). Kanal şifreli ⇔ `E2eeGroup` satırı var (bayrağa BAKILMAZ:
 * bir DM bir kez şifreli olduysa düz metne dönmez). MessagesService yalnız bu planı uygular.
 */
@Injectable()
export class E2eeMessageService {
  constructor(
    private prisma: PrismaService,
    private devices: E2eeDevicesService,
  ) {}

  /** POST /channels/:id/messages kuralları. Şifreli kanalda düz içerik 409, şifresizde ciphertext 422. */
  async planSend(
    caller: CallerRef | undefined,
    channelId: string,
    dto: Payload,
  ): Promise<E2eeSendPlan> {
    const group = await this.findGroup(channelId);
    if (!group) {
      if (hasE2eeOnlyField(dto)) throw E2EE_ERRORS.notEncrypted();
      return { encrypted: false };
    }
    return this.currentGroupPlan(await this.encryptedPlan(caller, dto), group);
  }

  /** PATCH kuralları: şifreli mesajda `ciphertext`, şifresizde `content`. */
  async planEdit(
    caller: CallerRef | undefined,
    message: { encrypted: boolean; channelId: string },
    dto: Payload,
  ): Promise<E2eeSendPlan> {
    if (!message.encrypted) {
      if (hasE2eeOnlyField(dto)) throw E2EE_ERRORS.notEncrypted();
      return { encrypted: false };
    }
    const plan = await this.encryptedPlan(caller, dto);
    return this.currentGroupPlan(plan, await this.findGroup(message.channelId));
  }

  private findGroup(channelId: string) {
    return this.prisma.e2eeGroup.findUnique({
      where: { channelId },
      select: { groupId: true, generation: true },
    });
  }

  /** E9 Rev.2: grup yeniden kurulduysa eski gruba şifrelenmiş ileti kabul edilmez (kimse çözemez). */
  private currentGroupPlan(
    plan: Extract<E2eeSendPlan, { encrypted: true }>,
    group: { groupId: Uint8Array; generation: number } | null,
  ) {
    if (group && group.generation > 1) {
      const sent = mlsGroupIdOf(plan.ciphertext);
      if (!sent || !bytesEqual(sent, group.groupId)) throw E2EE_ERRORS.groupStale();
    }
    return plan;
  }

  private async encryptedPlan(
    caller: CallerRef | undefined,
    dto: Payload,
  ): Promise<Extract<E2eeSendPlan, { encrypted: true }>> {
    if (dto.content !== undefined || dto.ciphertext === undefined) throw E2EE_ERRORS.required();
    if (!caller) throw E2EE_ERRORS.deviceRequired();
    const device = await this.devices.requireActiveDevice(caller);
    return {
      encrypted: true,
      senderDeviceId: device.id,
      ciphertext: fromB64(dto.ciphertext),
      frankingTag: dto.frankingTag === undefined ? null : fromB64(dto.frankingTag),
    };
  }
}
