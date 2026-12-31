/**
 * E9 §3 `needs-sync` sorgusu gerçek Postgres'e karşı. Varsayılan KAPALI:
 *   E2EE_DB_TESTS=1 npx jest src/modules/e2ee/e2ee-needs-sync.db.spec.ts
 * Yerel geliştirme DB'sine yazar, kendi satırlarını (rastgele ek) temizler.
 */
import 'dotenv/config';
import { randomBytes } from 'crypto';
import { PrismaService } from '../../prisma/prisma.service';
import { E2eeDevicesService } from './e2ee-devices.service';
import { E2eeNeedsSyncService } from './e2ee-needs-sync.service';

const run = process.env.E2EE_DB_TESTS === '1' ? describe : describe.skip;

run('E2EE needs-sync gerçek DB', () => {
  const tag = randomBytes(4).toString('hex');
  const prisma = new PrismaService();
  const userIds: string[] = [];
  const channelIds: string[] = [];
  const devices = new E2eeDevicesService(prisma, null as never, null as never);
  const svc = new E2eeNeedsSyncService(prisma, devices);
  const joined = new Date('2026-11-01');
  let seq = 0;

  async function makeUser() {
    const name = `ns_${tag}_${++seq}`;
    const u = await prisma.user.create({
      data: {
        username: name,
        email: `${name}@test.invalid`,
        passwordHash: 'x',
        birthDate: new Date('1990-01-01'),
        isMinor: false,
        friendCode: `N${tag}${seq}`,
      },
    });
    userIds.push(u.id);
    return u;
  }

  async function makeDevice(userId: string, opts: { pack?: boolean; revoked?: boolean } = {}) {
    const family = `fam_${tag}_${++seq}`;
    const device = await prisma.e2eeDevice.create({
      data: {
        userId,
        tokenFamily: family,
        platform: 'web',
        signatureKey: randomBytes(32),
        revokedAt: opts.revoked ? new Date() : null,
      },
    });
    if (opts.pack !== false) {
      await prisma.e2eeKeyPackage.create({ data: { deviceId: device.id, data: randomBytes(4) } });
    }
    return { id: device.id, user: { id: userId, tokenFamily: family } as never };
  }

  function welcome(
    channelId: string,
    targetDeviceId: string,
    opts: { delivered?: boolean; at?: Date } = {},
  ) {
    return prisma.e2eeWelcome.create({
      data: {
        channelId,
        epoch: 1,
        targetDeviceId,
        welcome: randomBytes(4),
        createdAt: opts.at ?? new Date(),
        deliveredAt: opts.delivered === false ? null : new Date(),
      },
    });
  }

  /** İki üyeli DM; grubu `a` üyesinin cihazı kurmuş. */
  async function makeDm() {
    const [a, b] = [await makeUser(), await makeUser()];
    const ch = await prisma.channel.create({ data: { type: 'DM' } });
    channelIds.push(ch.id);
    await prisma.channelMember.createMany({
      data: [a, b].map((u) => ({ channelId: ch.id, userId: u.id, createdAt: joined })),
    });
    const creator = await makeDevice(a.id);
    await prisma.e2eeGroup.create({
      data: { channelId: ch.id, groupId: randomBytes(32), epoch: 1, createdById: creator.id },
    });
    return { ch, a, b, creator };
  }

  const listed = async (user: never) => (await svc.list(user)).channelIds;

  afterAll(async () => {
    await prisma.e2eeWelcome.deleteMany({ where: { channelId: { in: channelIds } } });
    await prisma.e2eeGroup.deleteMany({ where: { channelId: { in: channelIds } } });
    await prisma.channelMember.deleteMany({ where: { channelId: { in: channelIds } } });
    await prisma.channel.deleteMany({ where: { id: { in: channelIds } } });
    await prisma.user.deleteMany({ where: { id: { in: userIds } } }); // cihaz + paket cascade
    await prisma.$disconnect();
  });

  it('eksik cihaz varsa kanal döner; herkes gruptaysa boş', async () => {
    const { ch, b, creator } = await makeDm();
    const phone = await makeDevice(b.id);
    expect(await listed(creator.user)).toEqual([ch.id]);
    await welcome(ch.id, phone.id);
    expect(await listed(creator.user)).toEqual([]);
  });

  it('çağıranın cihazı grupta değilse ya da Welcome teslim alınmadıysa dönmez', async () => {
    const { ch, b } = await makeDm();
    const phone = await makeDevice(b.id);
    await makeDevice(b.id); // eksik üçüncü cihaz
    expect(await listed(phone.user)).toEqual([]);
    await welcome(ch.id, phone.id, { delivered: false });
    expect(await listed(phone.user)).toEqual([]);
    await prisma.e2eeWelcome.updateMany({
      where: { targetDeviceId: phone.id },
      data: { deliveredAt: new Date() },
    });
    expect(await listed(phone.user)).toEqual([ch.id]);
  });

  it('paketi olmayan ve iptal edilmiş cihaz eksik sayılmaz', async () => {
    const { b, creator } = await makeDm();
    await makeDevice(b.id, { pack: false });
    await makeDevice(b.id, { revoked: true });
    expect(await listed(creator.user)).toEqual([]);
  });

  it('çıkarılıp geri eklenen üyenin eski Welcome kaydı sayılmaz', async () => {
    const { ch, b, creator } = await makeDm();
    const phone = await makeDevice(b.id);
    await welcome(ch.id, phone.id, { at: new Date('2026-10-01') }); // üyelikten ÖNCE
    expect(await listed(creator.user)).toEqual([ch.id]); // eksik sayılır
    await makeDevice(b.id);
    expect(await listed(phone.user)).toEqual([]); // çağıran olarak da grupta sayılmaz
  });

  it('silinmiş kanal ve üye olunmayan kanal dönmez', async () => {
    const { ch, a, b, creator } = await makeDm();
    await makeDevice(b.id);
    await prisma.channel.update({ where: { id: ch.id }, data: { deletedAt: new Date() } });
    expect(await listed(creator.user)).toEqual([]);
    await prisma.channel.update({ where: { id: ch.id }, data: { deletedAt: null } });
    await prisma.channelMember.deleteMany({ where: { channelId: ch.id, userId: a.id } });
    expect(await listed(creator.user)).toEqual([]);
  });
});
