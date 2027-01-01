import { Injectable } from '@nestjs/common';
import { E2eeGroup, Prisma } from '@prisma/client';
import { RequestUser } from '../../common/types/request-user';
import { PrismaService } from '../../prisma/prisma.service';
import { RebuildGroupDto } from './dto/e2ee.dto';
import { E2eeChannelService } from './e2ee-channel.service';
import { E2eeDevicesService } from './e2ee-devices.service';
import { E2eeFlagService } from './e2ee-flag.service';
import {
  assertEnoughMembersHaveDevice,
  resolveWelcomeTargets,
  welcomeRows,
} from './e2ee-group-write.util';
import { mlsGroupIdOf } from './e2ee-mls-header.util';
import { E2eeNotifyService } from './e2ee-notify.service';
import {
  E2EE_GROUP_ID_BYTES,
  E2EE_JOIN_TTL_MS,
  E2EE_JOIN_WAIT_MS,
  E2EE_REBUILD_PER_CHANNEL_HOUR,
  E2EE_REBUILD_PER_USER_DAY,
} from './e2ee.constants';
import { bytesEqual, E2EE_ERRORS, fromB64 } from './e2ee.util';

const HOUR_MS = 60 * 60 * 1000;
const AUDIT_ACTION = 'e2ee.group.rebuild';

type Rebuild = {
  channelId: string;
  userId: string;
  deviceId: string;
  group: E2eeGroup;
  groupId: Uint8Array<ArrayBuffer>;
  dto: RebuildGroupDto;
};

/**
 * 🔴 R7 — E9 §4: üye cihazlarının hepsi devreden çıkmış (ölü) grubu yeniden kurma. Son çaredir: cihaz önce
 * katılma isteği açar, canlı bir üyenin eklemesini bekler. Şifresize düşme yok: eski grup silinmez, satır tek
 * transaction'da yeni gruba geçer.
 */
@Injectable()
export class E2eeRebuildService {
  constructor(
    private prisma: PrismaService,
    private channels: E2eeChannelService,
    private devices: E2eeDevicesService,
    private notify: E2eeNotifyService,
    private flag: E2eeFlagService,
  ) {}

  /** Katılma isteği. Süreyi sunucu sayar; genç istek tekrarlanınca süre baştan başlamaz, yayın yinelenmez. */
  async joinRequest(user: RequestUser, channelId: string) {
    const memberIds = await this.channels.requireDmMembers(user.id, channelId);
    const device = await this.devices.requireActiveDevice(user);
    if (!this.flag.rebuildAllowedFor(memberIds)) throw E2EE_ERRORS.rebuildNotAllowed();
    const group = await this.requireGroup(channelId);
    await this.assertOutsideGroup(group, device.id, user.id);

    const { generation } = group;
    const key = { channelId, deviceId: device.id, generation };
    const now = new Date();
    // `skipDuplicates` + koşullu UPDATE: eşzamanlı iki çağrıdan yalnız biri satırı yazar.
    let written = await this.prisma.e2eeJoinRequest.createMany({
      data: [{ ...key, createdAt: now }],
      skipDuplicates: true,
    });
    if (written.count === 0) {
      written = await this.prisma.e2eeJoinRequest.updateMany({
        where: { ...key, createdAt: { lt: new Date(now.getTime() - E2EE_JOIN_TTL_MS) } },
        data: { createdAt: now },
      });
    }
    await this.prisma.e2eeJoinRequest.deleteMany({
      where: { channelId, deviceId: device.id, generation: { lt: generation } },
    });
    const createdAt = (await this.findRequest(key))?.createdAt ?? now;
    if (written.count > 0) void this.notify.deviceChangedInChannel(channelId, user.id);
    return {
      generation,
      waitMs: Math.max(0, createdAt.getTime() + E2EE_JOIN_WAIT_MS - Date.now()),
    };
  }

  async rebuild(user: RequestUser, channelId: string, dto: RebuildGroupDto) {
    const memberIds = await this.channels.requireDmMembers(user.id, channelId);
    if (!this.flag.rebuildAllowedFor(memberIds)) throw E2EE_ERRORS.rebuildNotAllowed();
    this.channels.assertAllEligible(memberIds);
    const device = await this.devices.requireActiveDevice(user);
    const groupId = this.newGroupId(dto);
    await assertEnoughMembersHaveDevice(this.prisma, memberIds);
    const targets = await resolveWelcomeTargets(this.prisma, dto.welcomes, memberIds, device.id);

    const group = await this.requireGroup(channelId);
    const input = { channelId, userId: user.id, deviceId: device.id, group, groupId, dto };
    await this.assertExpected(group, input);
    await this.assertOutsideGroup(group, device.id, user.id);
    await this.assertWaited(input);

    if (!(await this.prisma.$transaction((tx) => this.replaceGroup(tx, input)))) {
      throw await this.conflict(input);
    }
    this.notify.welcome([...targets.values()], channelId);
    return { epoch: 1, generation: group.generation + 1 };
  }

  /** Yeni kimlik 32 bayt, eskisinden farklı ve commit'in başlığındakiyle aynı olmalı. */
  private newGroupId(dto: RebuildGroupDto): Uint8Array<ArrayBuffer> {
    const groupId = fromB64(dto.groupId);
    if (groupId.length !== E2EE_GROUP_ID_BYTES) {
      throw E2EE_ERRORS.invalidPayload('Grup kimliği 32 bayt olmalı.');
    }
    if (bytesEqual(groupId, fromB64(dto.expectedGroupId))) {
      throw E2EE_ERRORS.invalidPayload('Yeni grup kimliği eskisinden farklı olmalı.');
    }
    const committed = mlsGroupIdOf(fromB64(dto.commit));
    if (!committed || !bytesEqual(committed, groupId)) {
      throw E2EE_ERRORS.invalidPayload('Commit bu gruba ait değil.');
    }
    return groupId;
  }

  private async requireGroup(channelId: string): Promise<E2eeGroup> {
    const group = await this.prisma.e2eeGroup.findUnique({ where: { channelId } });
    if (!group) throw E2EE_ERRORS.groupNotFound();
    return group;
  }

  /**
   * Güncel nesilde üye (bu üyelik döneminde grubu kuran ya da Welcome teslim alan) ve bekleyen Welcome'ı
   * olan cihaz yeniden kuramaz, katılma isteği de açamaz.
   */
  private async assertOutsideGroup(group: E2eeGroup, deviceId: string, userId: string) {
    const { channelId, generation } = group;
    const member = await this.prisma.channelMember.findUnique({
      where: { channelId_userId: { channelId, userId } },
      select: { createdAt: true },
    });
    if (!member) throw E2EE_ERRORS.rebuildNotAllowed();
    if (group.createdById === deviceId) {
      // Çıkarılıp geri eklenen kurucu grupta değildir: kuruluş commit'i şimdiki üyeliğinden eskiyse sayılmaz.
      const before = await this.prisma.e2eeHandshake.count({
        where: { channelId, generation, epoch: 0, createdAt: { lt: member.createdAt } },
      });
      if (before === 0) throw E2EE_ERRORS.rebuildNotAllowed();
    }
    const welcomes = await this.prisma.e2eeWelcome.count({
      where: {
        channelId,
        targetDeviceId: deviceId,
        generation,
        createdAt: { gte: member.createdAt },
      },
    });
    if (welcomes > 0) throw E2EE_ERRORS.rebuildNotAllowed();
  }

  private async assertExpected(group: E2eeGroup, input: Rebuild) {
    const { expectedGroupId, expectedEpoch } = input.dto;
    if (group.epoch !== expectedEpoch || !bytesEqual(group.groupId, fromB64(expectedGroupId))) {
      throw await this.conflict(input);
    }
  }

  private async assertWaited(input: Rebuild) {
    const { channelId, deviceId, group } = input;
    const request = await this.findRequest({ channelId, deviceId, generation: group.generation });
    const age = request ? Date.now() - request.createdAt.getTime() : -1;
    if (age >= E2EE_JOIN_WAIT_MS && age <= E2EE_JOIN_TTL_MS) return;
    // İstek, yarışı kazanan kurulumca silinmiş olabilir: o durumda cevap "grup canlı" olmalı.
    const current = await this.requireGroup(channelId);
    if (current.generation !== group.generation || current.epoch !== group.epoch) {
      throw await this.conflict(input);
    }
    throw E2EE_ERRORS.rebuildNotAllowed();
  }

  /** Epoch çakışması = grup canlı: isteği sil ki bir sonraki denemede 20 sn baştan sayılsın. */
  private async conflict({ channelId, deviceId, group }: Rebuild) {
    await this.prisma.e2eeJoinRequest.deleteMany({ where: { channelId, deviceId } });
    const current = await this.prisma.e2eeGroup.findUnique({ where: { channelId } });
    return E2EE_ERRORS.epochConflict(current?.epoch ?? group.epoch);
  }

  /** Tek transaction. false = arada biri grubu ilerletti ya da yeniden kurdu (hiçbir şey yazılmadı). */
  private async replaceGroup(tx: Prisma.TransactionClient, input: Rebuild): Promise<boolean> {
    const { channelId, userId, deviceId, group, groupId, dto } = input;
    const generation = group.generation + 1;
    // `createdAt` bilerek değişmez: sohbetteki şifreleme ayracının zamanı.
    const res = await tx.e2eeGroup.updateMany({
      where: {
        channelId,
        groupId: fromB64(dto.expectedGroupId),
        epoch: dto.expectedEpoch,
        generation: group.generation,
      },
      data: { groupId, epoch: 1, generation, createdById: deviceId },
    });
    if (res.count === 0) return false;
    await this.assertWithinLimits(tx, channelId, userId);

    await tx.e2eeHandshake.create({
      data: {
        channelId,
        generation,
        epoch: 0,
        senderDeviceId: deviceId,
        commit: fromB64(dto.commit),
      },
    });
    await tx.e2eeWelcome.createMany({ data: welcomeRows(channelId, 1, generation, dto.welcomes) });
    await tx.e2eeWelcome.deleteMany({
      where: { channelId, generation: { lt: generation }, deliveredAt: null },
    });
    await tx.e2eeJoinRequest.deleteMany({ where: { channelId } });
    await tx.auditLog.create({
      data: {
        actorId: userId,
        action: AUDIT_ACTION,
        entityType: 'E2eeGroup',
        entityId: channelId,
        metadata: { deviceId, fromGeneration: group.generation, toGeneration: generation },
      },
    });
    return true;
  }

  /** Yalnız başarılı kurulum sayılır. Kanal sınırı, grup satırı kilitliyken denetlendiği için kesindir. */
  private async assertWithinLimits(
    tx: Prisma.TransactionClient,
    channelId: string,
    userId: string,
  ) {
    const since = (ms: number) => ({ gte: new Date(Date.now() - ms) });
    const inChannel = await tx.auditLog.count({
      where: {
        action: AUDIT_ACTION,
        entityType: 'E2eeGroup',
        entityId: channelId,
        createdAt: since(HOUR_MS),
      },
    });
    const byUser = await tx.auditLog.count({
      where: { action: AUDIT_ACTION, actorId: userId, createdAt: since(24 * HOUR_MS) },
    });
    if (inChannel >= E2EE_REBUILD_PER_CHANNEL_HOUR || byUser >= E2EE_REBUILD_PER_USER_DAY) {
      throw E2EE_ERRORS.rebuildLimit();
    }
  }

  private findRequest(key: { channelId: string; deviceId: string; generation: number }) {
    return this.prisma.e2eeJoinRequest.findUnique({
      where: { channelId_deviceId_generation: key },
      select: { createdAt: true },
    });
  }
}
