import { E2eeNotifyService } from './e2ee-notify.service';

describe('E2eeNotifyService.devicesChanged (E2 §2.4)', () => {
  it('1-1 DM ve GROUP_DM kanallarını kapsar; yalnız grubu kurulmuş kanallara, sohbeti kapalı üyelere de yayar (E9 §3)', async () => {
    const prisma = {
      channelMember: {
        findMany: jest
          .fn()
          .mockResolvedValueOnce([{ channelId: 'dm1' }, { channelId: 'g1' }, { channelId: 'g2' }])
          .mockResolvedValueOnce([
            { channelId: 'dm1', userId: 'u1' },
            { channelId: 'dm1', userId: 'u2' },
            { channelId: 'g1', userId: 'u1' },
            { channelId: 'g1', userId: 'u3' },
          ]),
      },
      e2eeGroup: {
        findMany: jest.fn().mockResolvedValue([{ channelId: 'dm1' }, { channelId: 'g1' }]),
      },
    };
    const realtime = { emitToRoomAndUsers: jest.fn(), emitToRoom: jest.fn() };
    const svc = new E2eeNotifyService(prisma as never, realtime as never);

    await svc.devicesChanged('u1');

    expect(prisma.channelMember.findMany.mock.calls[0][0].where).toEqual({
      userId: 'u1',
      channel: { type: { in: ['DM', 'GROUP_DM'] }, guildId: null, deletedAt: null },
    });
    expect(realtime.emitToRoomAndUsers.mock.calls).toEqual([
      ['dm1', ['u1', 'u2'], 'e2ee:devices-changed', { channelId: 'dm1', userId: 'u1' }],
      ['g1', ['u1', 'u3'], 'e2ee:devices-changed', { channelId: 'g1', userId: 'u1' }],
    ]);
  });

  it('tek kanal (üyelik değişimi): oda ve şimdiki üyeler; üyeler okunamazsa yine odaya', async () => {
    const findMany = jest
      .fn()
      .mockResolvedValueOnce([{ userId: 'u1' }, { userId: 'u2' }])
      .mockRejectedValueOnce(new Error('db'));
    const realtime = { emitToRoomAndUsers: jest.fn(), emitToRoom: jest.fn() };
    const svc = new E2eeNotifyService({ channelMember: { findMany } } as never, realtime as never);
    const payload = { channelId: 'g1', userId: 'u9' };

    await svc.deviceChangedInChannel('g1', 'u9');
    expect(realtime.emitToRoomAndUsers).toHaveBeenCalledWith(
      'g1',
      ['u1', 'u2'],
      'e2ee:devices-changed',
      payload,
    );

    await svc.deviceChangedInChannel('g1', 'u9');
    expect(realtime.emitToRoom).toHaveBeenCalledWith('g1', 'e2ee:devices-changed', payload);
  });
});

describe('E2eeNotifyService.commit (E8 §9)', () => {
  it('kanal odasina ve simdiki uyelerin kisisel odalarina tek yayin', async () => {
    const prisma = {
      channelMember: {
        findMany: jest.fn().mockResolvedValue([{ userId: 'u1' }, { userId: 'u2' }]),
      },
    };
    const realtime = { emitToRoomAndUsers: jest.fn(), emitToRoom: jest.fn() };
    const svc = new E2eeNotifyService(prisma as never, realtime as never);

    await svc.commit('g1', 4);

    expect(prisma.channelMember.findMany.mock.calls[0][0].where).toEqual({ channelId: 'g1' });
    expect(realtime.emitToRoomAndUsers).toHaveBeenCalledWith('g1', ['u1', 'u2'], 'e2ee:commit', {
      channelId: 'g1',
      epoch: 4,
    });
    expect(realtime.emitToRoom).not.toHaveBeenCalled();
  });

  it('uyeler okunamazsa yine kanal odasina gider', async () => {
    const prisma = { channelMember: { findMany: jest.fn().mockRejectedValue(new Error('db')) } };
    const realtime = { emitToRoomAndUsers: jest.fn(), emitToRoom: jest.fn() };
    const svc = new E2eeNotifyService(prisma as never, realtime as never);

    await svc.commit('g1', 4);

    expect(realtime.emitToRoom).toHaveBeenCalledWith('g1', 'e2ee:commit', {
      channelId: 'g1',
      epoch: 4,
    });
  });
});
