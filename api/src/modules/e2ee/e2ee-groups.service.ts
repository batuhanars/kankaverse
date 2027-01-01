import { ConflictException, HttpException, HttpStatus, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { RequestUser } from '../../common/types/request-user';
import { E2eeChannelService } from './e2ee-channel.service';
import { E2eeDevicesService } from './e2ee-devices.service';
import { E2eeFlagService } from './e2ee-flag.service';
import {
  assertEnoughMembersHaveDevice,
  resolveWelcomeTargets,
  welcomeRows,
} from './e2ee-group-write.util';
import { identitySigView, identityView } from './e2ee-identity.util';
import { mlsGroupIdOf } from './e2ee-mls-header.util';
import { E2eeNotifyService } from './e2ee-notify.service';
import { CreateGroupDto, PostCommitDto } from './dto/e2ee.dto';
import { E2EE_COMMITS_PAGE, E2EE_GROUP_ID_BYTES } from './e2ee.constants';
import { bytesEqual, E2EE_ERRORS, fromB64, toB64 } from './e2ee.util';

/** MLS grubunun sunucu tarafı: sıra (epoch) ve opak yükler. E9: yalnız düz metin başlıktaki group_id okunur. */
@Injectable()
export class E2eeGroupsService {
  constructor(
    private prisma: PrismaService,
    private channels: E2eeChannelService,
    private devices: E2eeDevicesService,
    private notify: E2eeNotifyService,
    private flag: E2eeFlagService,
  ) {}

  /**
   * Kanal durumu. Cihazlar İPTAL EDİLMİŞLER DAHİL (Rev.1 §3.3 geçmiş commit kuralı). GROUP_DM'de (E2 §2.3)
   * ek olarak eski üyeler (`formerMembers`: ayrılma zamanı + kayıtlı TÜM cihazları; yaprakları grupta kalmış
   * olabilir, doğrulama onları tanımalı) ve üyelerin katılım zamanı (`joinedAt`) döner. 1-1'de `formerMembers` hep [].
   */
  async getState(userId: string, channelId: string) {
    const { isOneToOneDm, isGroupDm, memberIds, joinedAt } = await this.channels.access(
      userId,
      channelId,
    );
    const encryptable = isOneToOneDm || isGroupDm === true;
    const group = encryptable
      ? await this.prisma.e2eeGroup.findUnique({ where: { channelId } })
      : null;
    const former = isGroupDm === true ? await this.listFormerMembers(channelId) : [];
    const devices = encryptable
      ? await this.prisma.e2eeDevice.findMany({
          where: { userId: { in: [...memberIds, ...former.map((f) => f.userId)] } },
          orderBy: { createdAt: 'asc' },
        })
      : [];
    // E7 §3.2: üyelerin kimliği; bayrak kapalıyken hiç okunmaz, alanlar null döner.
    const showIdentity = encryptable && this.flag.identity;
    const identities = showIdentity
      ? await this.prisma.e2eeIdentity.findMany({ where: { userId: { in: memberIds } } })
      : [];
    return {
      encrypted: group !== null,
      epoch: group?.epoch ?? null,
      groupId: group ? toB64(group.groupId) : null,
      createdAt: group ? group.createdAt.toISOString() : null,
      generation: group?.generation ?? null,
      rebuild: group !== null && this.flag.rebuildAllowedFor(memberIds),
      members: encryptable
        ? memberIds.map((id) => ({
            userId: id,
            joinedAt: joinedAt?.get(id)?.toISOString() ?? null,
            identity: identityView(identities.find((i) => i.userId === id)),
            devices: this.deviceViews(devices, id, showIdentity),
          }))
        : [],
      formerMembers: former.map((f) => ({
        userId: f.userId,
        leftAt: f.leftAt.toISOString(),
        devices: this.deviceViews(devices, f.userId, showIdentity),
      })),
    };
  }

  private listFormerMembers(channelId: string) {
    return this.prisma.e2eeFormerMember.findMany({
      where: { channelId },
      orderBy: { leftAt: 'asc' },
    });
  }

  private deviceViews(
    devices: {
      id: string;
      userId: string;
      signatureKey: Uint8Array;
      revokedAt: Date | null;
      identitySig: Uint8Array | null;
      identityVersion: number | null;
    }[],
    userId: string,
    showIdentity: boolean,
  ) {
    return devices
      .filter((d) => d.userId === userId)
      .map((d) => ({
        deviceId: d.id,
        signatureKey: toB64(d.signatureKey),
        revokedAt: d.revokedAt ? d.revokedAt.toISOString() : null,
        ...identitySigView(d, showIdentity),
      }));
  }

  /** Grubu kurar (epoch 0 → 1). Yarışı kaybeden 409 E2EE_GROUP_EXISTS alır. Tek transaction. */
  async createGroup(user: RequestUser, channelId: string, dto: CreateGroupDto) {
    const memberIds = await this.channels.requireDmMembers(user.id, channelId);
    this.channels.assertAllEligible(memberIds);
    const device = await this.devices.requireActiveDevice(user);
    const groupId = fromB64(dto.groupId);
    if (groupId.length !== E2EE_GROUP_ID_BYTES) {
      throw E2EE_ERRORS.invalidPayload('Grup kimliği 32 bayt olmalı.');
    }
    await assertEnoughMembersHaveDevice(this.prisma, memberIds);
    const targets = await resolveWelcomeTargets(this.prisma, dto.welcomes, memberIds, device.id);
    if ((await this.prisma.e2eeGroup.count({ where: { channelId } })) > 0) throw this.groupExists();

    try {
      await this.prisma.$transaction(async (tx) => {
        await tx.e2eeGroup.create({
          data: { channelId, groupId, epoch: 1, createdById: device.id },
        });
        await tx.e2eeHandshake.create({
          data: { channelId, epoch: 0, senderDeviceId: device.id, commit: fromB64(dto.commit) },
        });
        await tx.e2eeWelcome.createMany({ data: welcomeRows(channelId, 1, 1, dto.welcomes) });
      });
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        throw this.groupExists();
      }
      throw err;
    }
    this.notify.welcome([...targets.values()], channelId);
    return { epoch: 1 };
  }

  /**
   * 🔴 R7 — epoch kapısı. Kabul ⇔ `epoch === group.epoch`, tek satır koşullu UPDATE (satır kilidi: eşzamanlı
   * iki commit'ten biri kazanır, diğeri 0 satır görür). Kabul + handshake + welcome TEK transaction.
   */
  async postCommit(user: RequestUser, channelId: string, dto: PostCommitDto) {
    const memberIds = await this.channels.requireDmMembers(user.id, channelId);
    const device = await this.devices.requireActiveDevice(user);
    const welcomes = dto.welcomes ?? [];
    const targets = await resolveWelcomeTargets(this.prisma, welcomes, memberIds, device.id);
    const group = await this.prisma.e2eeGroup.findUnique({ where: { channelId } });
    if (!group) throw E2EE_ERRORS.groupNotFound();
    const { groupId, generation } = group;
    // Yeniden kurulan grupta epoch baştan sayılır: eski grubun aynı sayılı commit'i yenisini kilitlerdi.
    if (generation > 1) {
      const sent = mlsGroupIdOf(fromB64(dto.commit));
      if (!sent || !bytesEqual(sent, groupId)) throw E2EE_ERRORS.epochConflict(group.epoch);
    }

    const accepted = await this.prisma.$transaction(async (tx) => {
      // `groupId` koşulda: okuma ile yazma arasında yeniden kurulduysa 0 satır.
      const res = await tx.e2eeGroup.updateMany({
        where: { channelId, groupId, epoch: dto.epoch },
        data: { epoch: { increment: 1 } },
      });
      if (res.count === 0) return false;
      await tx.e2eeHandshake.create({
        data: {
          channelId,
          generation,
          epoch: dto.epoch,
          senderDeviceId: device.id,
          commit: fromB64(dto.commit),
        },
      });
      await tx.e2eeWelcome.createMany({
        data: welcomeRows(channelId, dto.epoch + 1, generation, welcomes),
      });
      // Gruba alınan cihazın katılma isteği kapanır.
      if (targets.size > 0) {
        await tx.e2eeJoinRequest.deleteMany({
          where: { channelId, deviceId: { in: [...targets.keys()] } },
        });
      }
      return true;
    });
    if (!accepted) throw await this.epochConflict(channelId);

    void this.notify.commit(channelId, dto.epoch);
    if (targets.size > 0) this.notify.welcome([...targets.values()], channelId);
    return { epoch: dto.epoch + 1 };
  }

  /**
   * Epoch sırasıyla en çok 100; `since` dahil (cihazın bulunduğu epoch'tan itibaren). `generation` verilmezse
   * güncel nesil; geride kalan cihaz eski neslini isteyerek eski mesajını çözer.
   */
  async listCommits(userId: string, channelId: string, since: number, generation?: number) {
    await this.channels.access(userId, channelId);
    const wanted =
      generation ??
      (await this.prisma.e2eeGroup.findUnique({ where: { channelId } }))?.generation ??
      1;
    const rows = await this.prisma.e2eeHandshake.findMany({
      where: { channelId, generation: wanted, epoch: { gte: since } },
      orderBy: { epoch: 'asc' },
      take: E2EE_COMMITS_PAGE,
    });
    return rows.map((r) => ({
      epoch: r.epoch,
      generation: r.generation,
      commit: toB64(r.commit),
      senderDeviceId: r.senderDeviceId,
      createdAt: r.createdAt.toISOString(),
    }));
  }

  async listWelcomes(user: RequestUser) {
    const device = await this.devices.requireActiveDevice(user);
    const rows = await this.prisma.e2eeWelcome.findMany({
      where: { targetDeviceId: device.id, deliveredAt: null },
      orderBy: { createdAt: 'asc' },
    });
    // C77 §1 savunma: silinmiş (ya da artık olmayan) kanalın Welcome'ı dönmez; istemci onu işlerken 404 alıp
    // kuyruğu kilitliyordu. Kaynakta temizlik `channelSoftDeleteOps`; bu süzgeç eski/yarışta kalan kayıtlar için.
    const liveIds = await this.liveChannelIds(rows.map((w) => w.channelId));
    return rows
      .filter((w) => liveIds.has(w.channelId))
      .map((w) => ({
        id: w.id,
        channelId: w.channelId,
        epoch: w.epoch,
        generation: w.generation,
        welcome: toB64(w.welcome),
      }));
  }

  private async liveChannelIds(channelIds: string[]): Promise<Set<string>> {
    if (channelIds.length === 0) return new Set();
    const live = await this.prisma.channel.findMany({
      where: { id: { in: [...new Set(channelIds)] }, deletedAt: null },
      select: { id: true },
    });
    return new Set(live.map((c) => c.id));
  }

  async ackWelcome(user: RequestUser, welcomeId: string): Promise<null> {
    const device = await this.devices.requireActiveDevice(user);
    const res = await this.prisma.e2eeWelcome.updateMany({
      where: { id: welcomeId, targetDeviceId: device.id, deliveredAt: null },
      data: { deliveredAt: new Date() },
    });
    if (res.count === 0) {
      throw new HttpException(
        { message: 'Welcome bulunamadı.', error: 'E2EE_WELCOME_NOT_FOUND' },
        HttpStatus.NOT_FOUND,
      );
    }
    return null;
  }

  private groupExists() {
    return new ConflictException({
      message: 'Bu sohbetin şifreli grubu zaten kurulmuş.',
      error: 'E2EE_GROUP_EXISTS',
    });
  }

  private async epochConflict(channelId: string) {
    const group = await this.prisma.e2eeGroup.findUnique({ where: { channelId } });
    return group ? E2EE_ERRORS.epochConflict(group.epoch) : E2EE_ERRORS.groupNotFound();
  }
}
