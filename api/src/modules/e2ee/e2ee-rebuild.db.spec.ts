/**
 * E9 §4 yeniden kurma, gerçek Postgres'e karşı (yarışlar ve transaction). Varsayılan KAPALI:
 *   E2EE_DB_TESTS=1 npx jest src/modules/e2ee/e2ee-rebuild.db.spec.ts
 * Yerel geliştirme DB'sine yazar, yalnız kendi satırlarını (denetim kaydı dahil) temizler.
 * 20 sn beklenmez: katılma isteğinin `createdAt`'i geri çekilir.
 */
import 'dotenv/config';
import { randomBytes } from 'crypto';
import { MembershipService } from '../../shared/membership/membership.service';
import { PrismaService } from '../../prisma/prisma.service';
import { E2eeChannelService } from './e2ee-channel.service';
import { E2eeDevicesService } from './e2ee-devices.service';
import { E2eeFlagService } from './e2ee-flag.service';
import { E2eeGroupsService } from './e2ee-groups.service';
import { E2eeNeedsSyncService } from './e2ee-needs-sync.service';
import { E2eeRebuildService } from './e2ee-rebuild.service';
import { toB64 } from './e2ee.util';

const run = process.env.E2EE_DB_TESTS === '1' ? describe : describe.skip;

type Caller = { id: string; user: never };

run('E2EE yeniden kurma gerçek DB', () => {
  const tag = randomBytes(4).toString('hex');
  const prisma = new PrismaService();
  const userIds: string[] = [];
  const channelIds: string[] = [];
  const flag = new E2eeFlagService({
    get: (key: string) => ({ e2eeEnabled: true, e2eeRebuild: true })[key as 'e2eeEnabled'],
  } as never);
  const membership = {
    requireChannelAccess: async (userId: string, channelId: string) => {
      const row = await prisma.channelMember.findUniqueOrThrow({
        where: { channelId_userId: { channelId, userId } },
        include: { channel: true },
      });
      return row.channel;
    },
  } as unknown as MembershipService;
  const channels = new E2eeChannelService(prisma, membership, flag);
  const devices = new E2eeDevicesService(prisma, null as never, null as never);
  const notify = { welcome: jest.fn(), commit: jest.fn(), deviceChangedInChannel: jest.fn() };
  const svc = new E2eeRebuildService(prisma, channels, devices, notify as never, flag);
  const groups = new E2eeGroupsService(prisma, channels, devices, notify as never, flag);
  const needsSync = new E2eeNeedsSyncService(prisma, devices);
  const joined = new Date('2026-11-01');
  const created = new Date('2026-11-10T08:00:00.000Z');
  let seq = 0;

  async function makeUser() {
    const name = `rb_${tag}_${++seq}`;
    const u = await prisma.user.create({
      data: {
        username: name,
        email: `${name}@test.invalid`,
        passwordHash: 'x',
        birthDate: new Date('1990-01-01'),
        isMinor: false,
        friendCode: `R${tag}${seq}`,
      },
    });
    userIds.push(u.id);
    return u;
  }

  async function makeDevice(userId: string): Promise<Caller> {
    const family = `fam_${tag}_${++seq}`;
    const device = await prisma.e2eeDevice.create({
      data: { userId, tokenFamily: family, platform: 'web', signatureKey: randomBytes(32) },
    });
    await prisma.e2eeKeyPackage.create({ data: { deviceId: device.id, data: randomBytes(4) } });
    return { id: device.id, user: { id: userId, tokenFamily: family } as never };
  }

  /** Ölü grup: kuran ve tek alıcı eski cihazlar; her üyenin bir yeni cihazı var. */
  async function makeDead(size = 2) {
    const users: Awaited<ReturnType<typeof makeUser>>[] = [];
    for (let i = 0; i < size; i++) users.push(await makeUser());
    const ch = await prisma.channel.create({
      data:
        size === 2 ? { type: 'DM' } : { type: 'GROUP_DM', ownerId: users[0].id, name: `rb_${tag}` },
    });
    channelIds.push(ch.id);
    await prisma.channelMember.createMany({
      data: users.map((u) => ({ channelId: ch.id, userId: u.id, createdAt: joined })),
    });
    const oldA = await makeDevice(users[0].id);
    const oldB = await makeDevice(users[1].id);
    const groupId = randomBytes(32);
    await prisma.e2eeGroup.create({
      data: { channelId: ch.id, groupId, epoch: 3, createdById: oldA.id, createdAt: created },
    });
    for (let epoch = 0; epoch < 3; epoch++) {
      await prisma.e2eeHandshake.create({
        data: { channelId: ch.id, epoch, senderDeviceId: oldA.id, commit: randomBytes(4) },
      });
    }
    await prisma.e2eeWelcome.create({
      data: { channelId: ch.id, epoch: 1, targetDeviceId: oldB.id, welcome: randomBytes(4) },
    });
    const fresh: Caller[] = [];
    for (const u of users) fresh.push(await makeDevice(u.id));
    return { ch, users, oldA, oldB, fresh, groupId };
  }

  const commitOf = (groupId: Uint8Array) => toB64(new Uint8Array([0, 1, 0, 2, 32, ...groupId, 0]));

  function dtoFor(oldId: Uint8Array, targets: Caller[], epoch = 3) {
    const groupId = randomBytes(32);
    return {
      groupId: toB64(groupId),
      commit: commitOf(groupId),
      welcomes: targets.map((t) => ({ deviceId: t.id, welcome: toB64(randomBytes(4)) })),
      expectedGroupId: toB64(oldId),
      expectedEpoch: epoch,
    };
  }

  /** Katılma isteği açar ve süresini geçmişe çeker. */
  async function requestAndAge(channelId: string, who: Caller, ageMs = 30_000) {
    await svc.joinRequest(who.user, channelId);
    await prisma.e2eeJoinRequest.updateMany({
      where: { channelId, deviceId: who.id },
      data: { createdAt: new Date(Date.now() - ageMs) },
    });
  }

  const groupOf = (channelId: string) =>
    prisma.e2eeGroup.findUniqueOrThrow({ where: { channelId } });
  const handshakes = (channelId: string, generation: number) =>
    prisma.e2eeHandshake.count({ where: { channelId, generation } });
  const requests = (channelId: string) => prisma.e2eeJoinRequest.count({ where: { channelId } });

  beforeEach(() => jest.clearAllMocks());

  afterAll(async () => {
    await prisma.auditLog.deleteMany({ where: { actorId: { in: userIds } } });
    const where = { channelId: { in: channelIds } };
    await prisma.e2eeWelcome.deleteMany({ where });
    await prisma.e2eeHandshake.deleteMany({ where });
    await prisma.e2eeJoinRequest.deleteMany({ where });
    await prisma.e2eeGroup.deleteMany({ where });
    await prisma.channelMember.deleteMany({ where });
    await prisma.channel.deleteMany({ where: { id: { in: channelIds } } });
    await prisma.user.deleteMany({ where: { id: { in: userIds } } }); // cihaz + paket cascade
    await prisma.$disconnect();
  });

  it('başarı: nesil 2, createdAt aynı, eski handshake ler durur, eski bekleyen Welcome silinir', async () => {
    const { ch, fresh, groupId, oldB } = await makeDead();
    const [a2, b2] = fresh;
    await requestAndAge(ch.id, a2);
    await requestAndAge(ch.id, b2);
    const dto = dtoFor(groupId, [b2]);
    await expect(svc.rebuild(a2.user, ch.id, dto)).resolves.toEqual({ epoch: 1, generation: 2 });
    const group = await groupOf(ch.id);
    expect(group).toMatchObject({ epoch: 1, generation: 2, createdById: a2.id });
    expect(toB64(group.groupId)).toBe(dto.groupId);
    expect(group.createdAt).toEqual(created);
    expect(await handshakes(ch.id, 1)).toBe(3);
    expect(await handshakes(ch.id, 2)).toBe(1);
    const welcomes = await prisma.e2eeWelcome.findMany({ where: { channelId: ch.id } });
    expect(welcomes.map((w) => [w.targetDeviceId, w.generation])).toEqual([[b2.id, 2]]);
    expect(welcomes.some((w) => w.targetDeviceId === oldB.id)).toBe(false);
    expect(await requests(ch.id)).toBe(0);
    const audit = await prisma.auditLog.findMany({ where: { entityId: ch.id } });
    expect(audit).toHaveLength(1);
    expect(audit[0].metadata).toEqual({ deviceId: a2.id, fromGeneration: 1, toGeneration: 2 });
    // Varsayılan commits güncel nesil; eski nesil istenirse eskisi.
    expect((await groups.listCommits(a2.user['id'], ch.id, 0)).map((c) => c.generation)).toEqual([
      2,
    ]);
    expect(await groups.listCommits(a2.user['id'], ch.id, 0, 1)).toHaveLength(3);
  });

  it('iki cihaz AYNI ANDA yeniden kurar: tam biri kazanır, kaybeden 409', async () => {
    for (let round = 0; round < 3; round++) {
      const { ch, fresh, groupId } = await makeDead();
      const [a2, b2] = fresh;
      await requestAndAge(ch.id, a2);
      await requestAndAge(ch.id, b2);
      const results = await Promise.allSettled([
        svc.rebuild(a2.user, ch.id, dtoFor(groupId, [b2])),
        svc.rebuild(b2.user, ch.id, dtoFor(groupId, [a2])),
      ]);
      const lost = results.filter((r) => r.status === 'rejected');
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      expect(lost).toHaveLength(1);
      expect(lost[0].reason).toMatchObject({ status: 409 });
      expect((await groupOf(ch.id)).generation).toBe(2);
      expect(await handshakes(ch.id, 2)).toBe(1);
      expect(await prisma.e2eeWelcome.count({ where: { channelId: ch.id } })).toBe(1);
    }
  });

  it('yeniden kurma ile eski grup commit i yarışır: tam biri kazanır', async () => {
    for (let round = 0; round < 3; round++) {
      const { ch, oldA, fresh, groupId } = await makeDead();
      const [a2, b2] = fresh;
      await requestAndAge(ch.id, a2);
      const results = await Promise.allSettled([
        svc.rebuild(a2.user, ch.id, dtoFor(groupId, [b2])),
        groups.postCommit(oldA.user, ch.id, { epoch: 3, commit: commitOf(groupId) }),
      ]);
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      const group = await groupOf(ch.id);
      if (results[0].status === 'fulfilled') {
        expect(group).toMatchObject({ generation: 2, epoch: 1 });
        expect(await handshakes(ch.id, 1)).toBe(3);
      } else {
        expect(group).toMatchObject({ generation: 1, epoch: 4 });
        expect(await handshakes(ch.id, 2)).toBe(0);
        expect(await handshakes(ch.id, 1)).toBe(4);
      }
    }
  });

  it('nesil 2: aynı epoch sayılı eski grup commit i reddedilir, doğru grubunki kabul', async () => {
    const { ch, oldA, fresh, groupId } = await makeDead();
    const [a2, b2] = fresh;
    await requestAndAge(ch.id, a2);
    const dto = dtoFor(groupId, [b2]);
    await svc.rebuild(a2.user, ch.id, dto);
    await expect(
      groups.postCommit(oldA.user, ch.id, { epoch: 1, commit: commitOf(groupId) }),
    ).rejects.toMatchObject({ status: 409, response: { error: 'E2EE_EPOCH_CONFLICT' } });
    expect((await groupOf(ch.id)).epoch).toBe(1);
    await expect(
      groups.postCommit(a2.user, ch.id, { epoch: 1, commit: dto.commit }),
    ).resolves.toEqual({ epoch: 2 });
    expect(await handshakes(ch.id, 2)).toBe(2);
  });

  it('transaction ortasında hata: eski grup aynen yerinde', async () => {
    const { ch, fresh, groupId } = await makeDead();
    const [a2, b2] = fresh;
    await requestAndAge(ch.id, a2);
    // Yeni neslin epoch 0 satırını önceden koy: UPDATE geçer, handshake INSERT'i P2002 ile düşer.
    await prisma.e2eeHandshake.create({
      data: {
        channelId: ch.id,
        generation: 2,
        epoch: 0,
        senderDeviceId: 'x',
        commit: randomBytes(4),
      },
    });
    await expect(svc.rebuild(a2.user, ch.id, dtoFor(groupId, [b2]))).rejects.toBeDefined();
    const group = await groupOf(ch.id);
    expect(group).toMatchObject({ epoch: 3, generation: 1 });
    expect(toB64(group.groupId)).toBe(toB64(groupId));
    expect(await prisma.e2eeWelcome.count({ where: { channelId: ch.id } })).toBe(1);
    expect(await requests(ch.id)).toBe(1);
    expect(await prisma.auditLog.count({ where: { entityId: ch.id } })).toBe(0);
    expect(notify.welcome).not.toHaveBeenCalled();
  });

  it('erken ve bayat istek reddedilir', async () => {
    const { ch, fresh, groupId } = await makeDead();
    const [a2, b2] = fresh;
    const denied = { status: 409, response: { error: 'E2EE_REBUILD_NOT_ALLOWED' } };
    await expect(svc.rebuild(a2.user, ch.id, dtoFor(groupId, [b2]))).rejects.toMatchObject(denied);
    await requestAndAge(ch.id, a2, 5_000);
    await expect(svc.rebuild(a2.user, ch.id, dtoFor(groupId, [b2]))).rejects.toMatchObject(denied);
    await requestAndAge(ch.id, a2, 11 * 60_000);
    await expect(svc.rebuild(a2.user, ch.id, dtoFor(groupId, [b2]))).rejects.toMatchObject(denied);
    expect((await groupOf(ch.id)).generation).toBe(1);
  });

  it('üye cihaz ve bekleyen Welcome: join-request de rebuild de reddedilir', async () => {
    const { ch, oldA, oldB, fresh, groupId } = await makeDead();
    for (const who of [oldA, oldB]) {
      await expect(svc.joinRequest(who.user, ch.id)).rejects.toMatchObject({ status: 409 });
      await expect(svc.rebuild(who.user, ch.id, dtoFor(groupId, [fresh[1]]))).rejects.toMatchObject(
        { status: 409 },
      );
    }
  });

  it('eşzamanlı join-request: hata yok, tek satır, süre uzamaz', async () => {
    const { ch, fresh } = await makeDead();
    const [a2] = fresh;
    const both = await Promise.all([
      svc.joinRequest(a2.user, ch.id),
      svc.joinRequest(a2.user, ch.id),
    ]);
    expect(both.map((r) => r.generation)).toEqual([1, 1]);
    expect(await requests(ch.id)).toBe(1);
    expect(notify.deviceChangedInChannel).toHaveBeenCalledTimes(1);
    await prisma.e2eeJoinRequest.updateMany({
      where: { channelId: ch.id },
      data: { createdAt: new Date(Date.now() - 15_000) },
    });
    const again = await svc.joinRequest(a2.user, ch.id);
    expect(again.waitMs).toBeLessThanOrEqual(5_000);
  });

  it('kanal sınırı: saatte 3 başarılı kurulum, 4. 429 ve grup değişmez', async () => {
    const { ch, fresh, groupId } = await makeDead();
    const [a2, b2] = fresh;
    let current: Uint8Array = groupId;
    let epoch = 3;
    let caller = a2;
    for (let i = 0; i < 3; i++) {
      await requestAndAge(ch.id, caller);
      // Yalnız kuran cihaz grupta kalsın diye hedef hep yeni bir cihaz.
      const next = await makeDevice(caller === a2 ? b2.user['id'] : a2.user['id']);
      const dto = dtoFor(current, [next], epoch);
      await svc.rebuild(caller.user, ch.id, dto);
      current = new Uint8Array(Buffer.from(dto.groupId, 'base64'));
      epoch = 1;
      caller = await makeDevice(a2.user['id']);
    }
    await requestAndAge(ch.id, caller);
    await expect(svc.rebuild(caller.user, ch.id, dtoFor(current, [b2], 1))).rejects.toMatchObject({
      status: 429,
      response: { error: 'E2EE_REBUILD_LIMIT' },
    });
    const group = await groupOf(ch.id);
    expect(group).toMatchObject({ generation: 4, epoch: 1 });
    expect(toB64(group.groupId)).toBe(toB64(current));
  });

  it('needs-sync eski neslin Welcome ını saymaz', async () => {
    const { ch, oldB, fresh, groupId } = await makeDead();
    const [a2, b2] = fresh;
    await prisma.e2eeWelcome.updateMany({
      where: { targetDeviceId: oldB.id },
      data: { deliveredAt: new Date() },
    });
    const listed = async (who: Caller) => (await needsSync.list(who.user)).channelIds;
    expect(await listed(oldB)).toEqual([ch.id]);
    await requestAndAge(ch.id, a2);
    await svc.rebuild(a2.user, ch.id, dtoFor(groupId, [b2]));
    // Eski üye artık grupta sayılmaz; kuran için eski neslin cihazları eksiktir.
    expect(await listed(oldB)).toEqual([]);
    expect(await listed(a2)).toEqual([ch.id]);
  });

  it('çıkarılıp geri eklenen kurucu cihaz üye sayılmaz: needs-sync eksik görür, kendisi yeniden kurabilir', async () => {
    const { ch, users, oldA, oldB, fresh, groupId } = await makeDead(3);
    await prisma.e2eeWelcome.updateMany({
      where: { targetDeviceId: oldB.id },
      data: { deliveredAt: new Date() },
    });
    // Diğer cihazlar gruptaymış gibi: tek eksik, geri eklenen kurucu olsun.
    await prisma.e2eeWelcome.createMany({
      data: fresh.map((d) => ({
        channelId: ch.id,
        epoch: 2,
        targetDeviceId: d.id,
        welcome: randomBytes(4),
        deliveredAt: new Date(),
      })),
    });
    const listed = async (who: Caller) => (await needsSync.list(who.user)).channelIds;
    expect(await listed(oldB)).toEqual([]);
    await prisma.channelMember.update({
      where: { channelId_userId: { channelId: ch.id, userId: users[0].id } },
      data: { createdAt: new Date(Date.now() + 1_000) },
    });
    expect(await listed(oldB)).toEqual([ch.id]);
    expect(await listed(oldA)).toEqual([]);
    await requestAndAge(ch.id, oldA);
    await expect(svc.rebuild(oldA.user, ch.id, dtoFor(groupId, [fresh[1]]))).resolves.toEqual({
      epoch: 1,
      generation: 2,
    });
  });

  it('grup DM (3 kullanıcı): yeniden kurma, sonra diğerleri üye sayılır', async () => {
    const { ch, fresh, groupId } = await makeDead(3);
    const [a2, b2, c2] = fresh;
    await requestAndAge(ch.id, c2);
    await expect(svc.rebuild(c2.user, ch.id, dtoFor(groupId, [a2, b2]))).resolves.toEqual({
      epoch: 1,
      generation: 2,
    });
    expect(await prisma.e2eeWelcome.count({ where: { channelId: ch.id, generation: 2 } })).toBe(2);
    expect(notify.welcome.mock.calls[0][0]).toHaveLength(2);
    await expect(svc.joinRequest(a2.user, ch.id)).rejects.toMatchObject({ status: 409 });
  });
});
