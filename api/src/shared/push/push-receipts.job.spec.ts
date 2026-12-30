import { PushReceiptsJob } from './push-receipts.job';

const MINUTE = 60_000;
const setup = (receipts: Record<string, unknown>, ageMs = 5 * MINUTE, enabled = true) => {
  const prisma = {
    pushToken: {
      findMany: jest
        .fn()
        .mockResolvedValue([
          { id: 'p1', receiptTicketId: 't1', receiptTicketAt: new Date(Date.now() - ageMs) },
        ]),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
    },
  };
  const fetchMock = jest.fn().mockResolvedValue({ ok: true, json: () => ({ data: receipts }) });
  (global as any).fetch = fetchMock;
  const job = new PushReceiptsJob(prisma as any, { get: () => enabled } as any);
  return { prisma, job, fetchMock };
};
const cleared = { receiptTicketId: null, receiptTicketAt: null };

describe('PushReceiptsJob', () => {
  it('DeviceNotRegistered: kayit silinmez, olu isaretlenir (yalniz ayni bilet icin)', async () => {
    const { prisma, job } = setup({
      t1: { status: 'error', details: { error: 'DeviceNotRegistered' } },
    });
    await job.run();
    expect(prisma.pushToken.updateMany).toHaveBeenCalledWith({
      where: { id: 'p1', receiptTicketId: 't1' },
      data: { ...cleared, invalidatedAt: expect.any(Date) },
    });
  });

  it.each([
    ['ok', { status: 'ok' }],
    ['baska hata', { status: 'error', details: { error: 'MessageRateExceeded' } }],
  ])('%s: bilet temizlenir, anahtar olu sayilmaz', async (_n, receipt) => {
    const { prisma, job } = setup({ t1: receipt });
    await job.run();
    expect(prisma.pushToken.updateMany.mock.calls[0][0].data).toEqual(cleared);
  });

  it('makbuz henuz yoksa bekler, bir saat sonra birakir', async () => {
    const fresh = setup({});
    await fresh.job.run();
    expect(fresh.prisma.pushToken.updateMany).not.toHaveBeenCalled();
    const old = setup({}, 61 * MINUTE);
    await old.job.run();
    expect(old.prisma.pushToken.updateMany.mock.calls[0][0].data).toEqual(cleared);
  });

  it('Expo hatasi firlatmaz, hicbir kayda dokunmaz', async () => {
    const { prisma, job, fetchMock } = setup({});
    fetchMock.mockResolvedValue({ ok: false, status: 500 });
    await expect(job.run()).resolves.toBeUndefined();
    expect(prisma.pushToken.updateMany).not.toHaveBeenCalled();
  });

  it('push kapaliyken calismaz', async () => {
    const { prisma, job } = setup({}, 5 * MINUTE, false);
    await job.run();
    expect(prisma.pushToken.findMany).not.toHaveBeenCalled();
  });
});
