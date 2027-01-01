import { E2eeFlagService } from './e2ee-flag.service';
import { E2eeRebuildService } from './e2ee-rebuild.service';
import { toB64 } from './e2ee.util';

const USER = { id: 'u1', username: 'a', sessionId: 's', tokenFamily: 'fam-1' } as never;
const OLD_ID = new Uint8Array(32).fill(1);
const NEW_ID = new Uint8Array(32).fill(2);
const BLOB = toB64(new Uint8Array([9, 9]));
/** Yeni grubun commit'i: yalnız düz metin başlığı anlamlı. */
const commitOf = (groupId: Uint8Array) => toB64(new Uint8Array([0, 1, 0, 2, 32, ...groupId, 0]));

const DTO = {
  groupId: toB64(NEW_ID),
  commit: commitOf(NEW_ID),
  welcomes: [{ deviceId: 'dev-2', welcome: BLOB }],
  expectedGroupId: toB64(OLD_ID),
  expectedEpoch: 7,
};

const ago = (ms: number) => new Date(Date.now() - ms);

function setup() {
  const tx = {
    e2eeGroup: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
    e2eeHandshake: { create: jest.fn() },
    e2eeWelcome: { createMany: jest.fn(), deleteMany: jest.fn() },
    e2eeJoinRequest: { deleteMany: jest.fn() },
    auditLog: { count: jest.fn().mockResolvedValue(0), create: jest.fn() },
  };
  const prisma = {
    e2eeGroup: {
      findUnique: jest.fn().mockResolvedValue({
        channelId: 'ch',
        groupId: OLD_ID,
        epoch: 7,
        generation: 1,
        createdById: 'dead-device',
      }),
    },
    channelMember: { findUnique: jest.fn().mockResolvedValue({ createdAt: ago(86_400_000) }) },
    e2eeDevice: {
      findMany: jest
        .fn()
        .mockImplementation((args: { distinct?: string[] }) =>
          Promise.resolve(
            args.distinct ? [{ userId: 'u1' }, { userId: 'u2' }] : [{ id: 'dev-2', userId: 'u2' }],
          ),
        ),
    },
    e2eeWelcome: { count: jest.fn().mockResolvedValue(0) },
    e2eeHandshake: { count: jest.fn().mockResolvedValue(0) },
    e2eeJoinRequest: {
      createMany: jest.fn().mockResolvedValue({ count: 1 }),
      updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      findUnique: jest.fn().mockResolvedValue({ createdAt: ago(30_000) }),
      deleteMany: jest.fn(),
    },
    $transaction: jest.fn((fn: (t: typeof tx) => unknown) => fn(tx)),
  };
  const channels = {
    requireDmMembers: jest.fn().mockResolvedValue(['u1', 'u2']),
    assertAllEligible: jest.fn(),
  };
  const devices = { requireActiveDevice: jest.fn().mockResolvedValue({ id: 'dev-1' }) };
  const notify = { welcome: jest.fn(), deviceChangedInChannel: jest.fn() };
  const flag = { rebuildAllowedFor: jest.fn().mockReturnValue(true) };
  const svc = new E2eeRebuildService(
    prisma as never,
    channels as never,
    devices as never,
    notify as never,
    flag as never,
  );
  return { prisma, tx, channels, devices, notify, flag, svc };
}

const notAllowed = { status: 409, response: { error: 'E2EE_REBUILD_NOT_ALLOWED' } };

describe('E2eeFlagService.rebuildAllowedFor (E9 §4.6)', () => {
  const flagOf = (values: Record<string, unknown>) =>
    new E2eeFlagService({ get: (k: string) => values[k] } as never);

  it('E2EE kapalı ya da E2EE_REBUILD kapalı → false', () => {
    expect(flagOf({ e2eeEnabled: false, e2eeRebuild: true }).rebuildAllowedFor(['u1'])).toBe(false);
    expect(flagOf({ e2eeEnabled: true }).rebuildAllowedFor(['u1'])).toBe(false);
  });

  it('liste boş → true; doluysa kanalın TÜM üyeleri listede olmalı', () => {
    const base = { e2eeEnabled: true, e2eeRebuild: true };
    expect(flagOf(base).rebuildAllowedFor(['u1', 'u2'])).toBe(true);
    const listed = flagOf({ ...base, e2eeRebuildUserIds: ['u1', 'u2'] });
    expect(listed.rebuildAllowedFor(['u1', 'u2'])).toBe(true);
    expect(listed.rebuildAllowedFor(['u1', 'u3'])).toBe(false);
  });
});

describe('E2eeRebuildService.joinRequest (§4.2, Rev.2)', () => {
  it('yeni istek: {generation, waitMs}, devices-changed yayını, eski nesil istekleri silinir', async () => {
    const { prisma, notify, svc } = setup();
    prisma.e2eeJoinRequest.findUnique.mockResolvedValue({ createdAt: new Date() });
    const res = await svc.joinRequest(USER, 'ch');
    expect(res.generation).toBe(1);
    expect(res.waitMs).toBeGreaterThan(19_000);
    expect(res.waitMs).toBeLessThanOrEqual(20_000);
    expect(notify.deviceChangedInChannel).toHaveBeenCalledWith('ch', 'u1');
    expect(prisma.e2eeJoinRequest.deleteMany).toHaveBeenCalledWith({
      where: { channelId: 'ch', deviceId: 'dev-1', generation: { lt: 1 } },
    });
  });

  it('10 dk dan genç istek: süre korunur, yayın yok; 30 sn olmuşsa waitMs 0', async () => {
    const { prisma, notify, svc } = setup();
    prisma.e2eeJoinRequest.createMany.mockResolvedValue({ count: 0 });
    await expect(svc.joinRequest(USER, 'ch')).resolves.toEqual({ generation: 1, waitMs: 0 });
    expect(notify.deviceChangedInChannel).not.toHaveBeenCalled();
  });

  it('bayat istek tazelenir ve yeniden yayınlanır', async () => {
    const { prisma, notify, svc } = setup();
    prisma.e2eeJoinRequest.createMany.mockResolvedValue({ count: 0 });
    prisma.e2eeJoinRequest.updateMany.mockResolvedValue({ count: 1 });
    await svc.joinRequest(USER, 'ch');
    const where = prisma.e2eeJoinRequest.updateMany.mock.calls[0][0].where;
    expect(Date.now() - where.createdAt.lt.getTime()).toBeGreaterThanOrEqual(600_000);
    expect(notify.deviceChangedInChannel).toHaveBeenCalled();
  });

  it('bayrak kapalı → 409, hiçbir şey yazılmaz', async () => {
    const { prisma, flag, svc } = setup();
    flag.rebuildAllowedFor.mockReturnValue(false);
    await expect(svc.joinRequest(USER, 'ch')).rejects.toMatchObject(notAllowed);
    expect(prisma.e2eeJoinRequest.createMany).not.toHaveBeenCalled();
  });

  it('grup yok → 404', async () => {
    const { prisma, svc } = setup();
    prisma.e2eeGroup.findUnique.mockResolvedValue(null);
    await expect(svc.joinRequest(USER, 'ch')).rejects.toMatchObject({
      status: 404,
      response: { error: 'E2EE_GROUP_NOT_FOUND' },
    });
  });

  it('grubu kuran cihaz ve güncel nesil Welcome ı olan cihaz → 409', async () => {
    const { prisma, devices, svc } = setup();
    prisma.e2eeWelcome.count.mockResolvedValue(1);
    await expect(svc.joinRequest(USER, 'ch')).rejects.toMatchObject(notAllowed);
    expect(prisma.e2eeWelcome.count.mock.calls[0][0].where).toMatchObject({
      channelId: 'ch',
      targetDeviceId: 'dev-1',
      generation: 1,
    });
    prisma.e2eeWelcome.count.mockResolvedValue(0);
    devices.requireActiveDevice.mockResolvedValue({ id: 'dead-device' });
    await expect(svc.joinRequest(USER, 'ch')).rejects.toMatchObject(notAllowed);
    expect(prisma.e2eeJoinRequest.createMany).not.toHaveBeenCalled();
  });
});

describe('E2eeRebuildService.rebuild — kapı (§4.3)', () => {
  it('başarı: koşullu UPDATE, handshake/welcome yeni nesilde, temizlik, denetim kaydı, welcome yayını', async () => {
    const { tx, notify, svc } = setup();
    await expect(svc.rebuild(USER, 'ch', DTO)).resolves.toEqual({ epoch: 1, generation: 2 });
    const update = tx.e2eeGroup.updateMany.mock.calls[0][0];
    expect(update.where).toMatchObject({ channelId: 'ch', epoch: 7, generation: 1 });
    expect(update.data).toMatchObject({ epoch: 1, generation: 2, createdById: 'dev-1' });
    expect(update.data).not.toHaveProperty('createdAt');
    expect(tx.e2eeHandshake.create.mock.calls[0][0].data).toMatchObject({
      epoch: 0,
      generation: 2,
    });
    expect(tx.e2eeWelcome.createMany.mock.calls[0][0].data[0]).toMatchObject({
      targetDeviceId: 'dev-2',
      epoch: 1,
      generation: 2,
    });
    expect(tx.e2eeWelcome.deleteMany).toHaveBeenCalledWith({
      where: { channelId: 'ch', generation: { lt: 2 }, deliveredAt: null },
    });
    expect(tx.e2eeJoinRequest.deleteMany).toHaveBeenCalledWith({ where: { channelId: 'ch' } });
    expect(tx.auditLog.create).toHaveBeenCalledWith({
      data: {
        actorId: 'u1',
        action: 'e2ee.group.rebuild',
        entityType: 'E2eeGroup',
        entityId: 'ch',
        metadata: { deviceId: 'dev-1', fromGeneration: 1, toGeneration: 2 },
      },
    });
    expect(notify.welcome).toHaveBeenCalledWith(['u2'], 'ch');
  });

  async function expectRejected(ctx: ReturnType<typeof setup>, expected: object, dto = DTO) {
    await expect(ctx.svc.rebuild(USER, 'ch', dto)).rejects.toMatchObject(expected);
    expect(ctx.prisma.$transaction).not.toHaveBeenCalled();
    expect(ctx.notify.welcome).not.toHaveBeenCalled();
  }

  it('üye olmayan / uygun olmayan / cihazsız çağıran', async () => {
    const a = setup();
    a.channels.requireDmMembers.mockRejectedValue({ status: 403 });
    await expectRejected(a, { status: 403 });
    const b = setup();
    b.channels.assertAllEligible.mockImplementation(() => {
      throw Object.assign(new Error('x'), { status: 422 });
    });
    await expectRejected(b, { status: 422 });
    const c = setup();
    c.devices.requireActiveDevice.mockRejectedValue({ status: 403 });
    await expectRejected(c, { status: 403 });
  });

  it('bayrak kapalı → 409', async () => {
    const ctx = setup();
    ctx.flag.rebuildAllowedFor.mockReturnValue(false);
    await expectRejected(ctx, notAllowed);
  });

  it.each([
    ['groupId 32 bayt değil', { groupId: toB64(new Uint8Array(3)) }],
    ['groupId eskisiyle aynı', { groupId: toB64(OLD_ID), commit: commitOf(OLD_ID) }],
    ['commit başka grubun', { commit: commitOf(OLD_ID) }],
    ['commit başlıksız', { commit: BLOB }],
  ])('%s → 400', async (_name, patch) => {
    await expectRejected(setup(), { status: 400 }, { ...DTO, ...patch });
  });

  it('tek üyenin etkin cihazı var → 422', async () => {
    const ctx = setup();
    ctx.prisma.e2eeDevice.findMany.mockResolvedValue([{ userId: 'u1' }]);
    await expectRejected(ctx, { status: 422 });
  });

  it('grup yok → 404', async () => {
    const ctx = setup();
    ctx.prisma.e2eeGroup.findUnique.mockResolvedValue(null);
    await expectRejected(ctx, { status: 404 });
  });

  it.each([
    ['epoch', { expectedEpoch: 6 }],
    ['groupId', { expectedGroupId: toB64(new Uint8Array(32).fill(8)) }],
  ])('expected %s güncel değil → 409 EPOCH_CONFLICT, istek silinir', async (_name, patch) => {
    const ctx = setup();
    await expectRejected(
      ctx,
      { status: 409, response: { error: 'E2EE_EPOCH_CONFLICT', currentEpoch: 7 } },
      { ...DTO, ...patch },
    );
    expect(ctx.prisma.e2eeJoinRequest.deleteMany).toHaveBeenCalledWith({
      where: { channelId: 'ch', deviceId: 'dev-1' },
    });
  });

  it('üye cihaz / bekleyen Welcome → 409', async () => {
    const ctx = setup();
    ctx.prisma.e2eeWelcome.count.mockResolvedValue(1);
    await expectRejected(ctx, notAllowed);
  });

  it.each([
    ['istek yok', null],
    ['erken (5 sn)', 5_000],
    ['bayat (11 dk)', 660_000],
  ])('katılma isteği: %s → 409', async (_name, age) => {
    const ctx = setup();
    ctx.prisma.e2eeJoinRequest.findUnique.mockResolvedValue(
      age === null ? null : { createdAt: ago(age) },
    );
    await expectRejected(ctx, notAllowed);
  });

  it('transaction içinde epoch kaybı → 409 EPOCH_CONFLICT, istek silinir, yayın yok', async () => {
    const { prisma, tx, notify, svc } = setup();
    tx.e2eeGroup.updateMany.mockResolvedValue({ count: 0 });
    await expect(svc.rebuild(USER, 'ch', DTO)).rejects.toMatchObject({
      status: 409,
      response: { error: 'E2EE_EPOCH_CONFLICT' },
    });
    expect(tx.e2eeHandshake.create).not.toHaveBeenCalled();
    expect(prisma.e2eeJoinRequest.deleteMany).toHaveBeenCalled();
    expect(notify.welcome).not.toHaveBeenCalled();
  });

  it.each([
    ['kanal saatte 3', 3, 0],
    ['kullanıcı günde 20', 0, 20],
  ])('sınır: %s → 429, yazılmaz', async (_name, perChannel, perUser) => {
    const { tx, notify, svc } = setup();
    tx.auditLog.count.mockResolvedValueOnce(perChannel).mockResolvedValueOnce(perUser);
    await expect(svc.rebuild(USER, 'ch', DTO)).rejects.toMatchObject({
      status: 429,
      response: { error: 'E2EE_REBUILD_LIMIT' },
    });
    expect(tx.e2eeHandshake.create).not.toHaveBeenCalled();
    expect(notify.welcome).not.toHaveBeenCalled();
  });
});
