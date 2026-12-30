import { BadRequestException, NotFoundException } from '@nestjs/common';
import { NotificationsService } from './notifications.service';

// ── Mock fabrikaları ──────────────────────────────────────────────────────────

const prismaMock = {
  notification: {
    create: jest.fn(),
    createManyAndReturn: jest.fn(),
    findMany: jest.fn(),
    findFirst: jest.fn(),
    findUnique: jest.fn(),
    update: jest.fn(),
    updateMany: jest.fn(),
    deleteMany: jest.fn(),
    count: jest.fn(),
  },
  notificationPref: {
    findMany: jest.fn(),
    upsert: jest.fn(),
  },
  pushToken: {
    upsert: jest.fn(),
    findUnique: jest.fn(),
    delete: jest.fn(),
  },
  user: {
    findUnique: jest.fn(),
    findMany: jest.fn(),
  },
  guild: {
    findUnique: jest.fn(),
    findMany: jest.fn(),
  },
  channel: { findUnique: jest.fn() },
};

const emitToUserMock = jest.fn();
const realtimeMock = { emitToUser: emitToUserMock };

const membershipMock = {
  requireGuildMembership: jest.fn(),
  requireChannelAccess: jest.fn(),
};

const pushSendToUsersMock = jest.fn();
const pushMock = { sendToUsers: pushSendToUsersMock };

function makeService() {
  return new NotificationsService(
    prismaMock as any,
    realtimeMock as any,
    membershipMock as any,
    pushMock as any,
  );
}

function resetMocks() {
  jest.resetAllMocks();
  prismaMock.user.findUnique.mockResolvedValue(null);
  prismaMock.user.findMany.mockResolvedValue([]);
  prismaMock.guild.findUnique.mockResolvedValue(null);
  prismaMock.guild.findMany.mockResolvedValue([]);
  prismaMock.notificationPref.findMany.mockResolvedValue([]);
  pushSendToUsersMock.mockResolvedValue(undefined);
}

const USER_ID = 'user-recipient';
const OTHER_ID = 'user-other';
const ACTOR_ID = 'user-actor';

function makeRow(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    id: 'notif-1',
    userId: USER_ID,
    type: 'MENTION',
    actorId: ACTOR_ID,
    guildId: 'guild-1',
    channelId: 'ch-1',
    messageId: 'msg-1',
    preview: '@kanka selam',
    readAt: null,
    createdAt: new Date('2026-06-16T10:00:00.000Z'),
    ...overrides,
  };
}

describe('NotificationsService', () => {
  let service: NotificationsService;

  beforeEach(() => {
    resetMocks();
    service = makeService();
  });

  // ── create → persist + emitToUser ───────────────────────────────────────────
  describe('create', () => {
    it('persist eder, sonra emitToUser(userId, "notification", dto) çağırır', async () => {
      prismaMock.notification.create.mockResolvedValue(makeRow());
      prismaMock.user.findUnique.mockResolvedValue({
        id: ACTOR_ID,
        username: 'aktor',
        avatarUrl: null,
      });

      const dto = await service.create(USER_ID, {
        type: 'MENTION',
        actorId: ACTOR_ID,
        guildId: 'guild-1',
        channelId: 'ch-1',
        messageId: 'msg-1',
        preview: '@kanka selam',
      });

      expect(prismaMock.notification.create).toHaveBeenCalledTimes(1);
      expect(emitToUserMock).toHaveBeenCalledTimes(1);
      const [target, event, payload] = emitToUserMock.mock.calls[0];
      expect(target).toBe(USER_ID);
      expect(event).toBe('notification');
      expect(payload).toBe(dto);
      // §5 şekli
      expect(dto.id).toBe('notif-1');
      expect(dto.type).toBe('MENTION');
      expect(dto.actor).toEqual({ id: ACTOR_ID, username: 'aktor', avatarUrl: null });
      expect(dto.channelId).toBe('ch-1');
      expect(dto.messageId).toBe('msg-1');
      expect(dto.preview).toBe('@kanka selam');
      expect(dto.readAt).toBeNull();
      expect(dto.createdAt).toBe('2026-06-16T10:00:00.000Z');
    });

    it('actorId yoksa actor null (User join yapılmaz)', async () => {
      prismaMock.notification.create.mockResolvedValue(
        makeRow({ actorId: null, type: 'FRIEND_ACCEPT' }),
      );

      const dto = await service.create(USER_ID, { type: 'FRIEND_ACCEPT' });

      expect(dto.actor).toBeNull();
      expect(prismaMock.user.findUnique).not.toHaveBeenCalled();
    });

    it('actor User silinmişse (SetNull → join null) actor null', async () => {
      prismaMock.notification.create.mockResolvedValue(makeRow());
      prismaMock.user.findUnique.mockResolvedValue(null);

      const dto = await service.create(USER_ID, { type: 'MENTION', actorId: ACTOR_ID });

      expect(dto.actor).toBeNull();
    });

    // ── C49 — yapay zeka video bildirimleri ────────────────────────────────────
    describe('AI_VIDEO_*', () => {
      it.each([
        ['AI_VIDEO_READY', 'Videon hazır: kedi', 'Videon hazır.'],
        [
          'AI_VIDEO_FAILED',
          'Videon üretilemedi, kredin düşülmedi: kedi',
          'Videon üretilemedi, kredin düşülmedi.',
        ],
      ])('%s: DTO aiVideoId, push başlığı/gövdesi/tag/data', async (type, withPrev, without) => {
        prismaMock.notification.create.mockResolvedValue(
          makeRow({
            type,
            actorId: null,
            guildId: null,
            channelId: null,
            messageId: null,
            preview: 'kedi',
            aiVideoId: 'v1',
          }),
        );
        const dto = await service.create(USER_ID, {
          type: type as any,
          aiVideoId: 'v1',
          preview: 'kedi',
        });
        expect(prismaMock.notification.create.mock.calls[0][0].data.aiVideoId).toBe('v1');
        expect(dto.aiVideoId).toBe('v1');
        const payload = pushSendToUsersMock.mock.calls[0][1];
        expect(payload.title).toBe('Yapay zeka video');
        expect(payload.body).toBe(withPrev);
        expect(payload.tag).toBe('v1');
        expect(payload.data).toMatchObject({ type, aiVideoId: 'v1' });
        expect(payload.androidChannelId).toBe('messages_v6');

        prismaMock.notification.create.mockResolvedValue(
          makeRow({
            type,
            actorId: null,
            guildId: null,
            channelId: null,
            messageId: null,
            preview: null,
            aiVideoId: 'v1',
          }),
        );
        await service.create(USER_ID, { type: type as any, aiVideoId: 'v1' });
        expect(pushSendToUsersMock.mock.calls[1][1].body).toBe(without);
      });

      it('diğer tiplerde aiVideoId null', async () => {
        prismaMock.notification.create.mockResolvedValue(makeRow({ aiVideoId: null }));
        const dto = await service.create(USER_ID, { type: 'MENTION' });
        expect(dto.aiVideoId).toBeNull();
      });
    });

    // ── M3 §2.4 — push, kalıcı bildirim üretilen noktaya takılı ────────────────
    it('persist sonrası push.sendToUsers([userId], payload) çağrılır (aynı alıcı, yeni süzgeç yok)', async () => {
      prismaMock.notification.create.mockResolvedValue(makeRow());
      prismaMock.user.findUnique.mockResolvedValue({
        id: ACTOR_ID,
        username: 'aktor',
        avatarUrl: null,
      });

      await service.create(USER_ID, {
        type: 'MENTION',
        actorId: ACTOR_ID,
        guildId: 'guild-1',
        channelId: 'ch-1',
        messageId: 'msg-1',
        preview: '@kanka selam',
      });

      // Fire-and-forget: microtask kuyruğunun boşalmasını bekle.
      await Promise.resolve();

      expect(pushSendToUsersMock).toHaveBeenCalledTimes(1);
      const [targets, payload] = pushSendToUsersMock.mock.calls[0];
      expect(targets).toEqual([USER_ID]);
      expect(payload.data).toEqual({
        type: 'MENTION',
        guildId: 'guild-1',
        channelId: 'ch-1',
        messageId: 'msg-1',
      });
      expect(payload.body).toContain('aktor');
      expect(payload.body).toContain('@kanka selam');
    });

    // ── C50: MENTION için veri-yalnız (v2) alanları ──
    describe('C50 v2 alanları', () => {
      afterEach(() => {
        delete (pushMock as any).v2Enabled;
      });

      const mentionInput = {
        type: 'MENTION' as const,
        actorId: ACTOR_ID,
        guildId: 'guild-1',
        channelId: 'ch-1',
        messageId: 'msg-1',
        preview: '@kanka selam',
      };

      beforeEach(() => {
        prismaMock.notification.create.mockResolvedValue(makeRow());
        prismaMock.user.findUnique.mockResolvedValue({
          id: ACTOR_ID,
          username: 'aktor',
          avatarUrl: 'https://cdn/a.png',
        });
      });

      async function flush() {
        for (let i = 0; i < 5; i++) await Promise.resolve();
      }

      it('bayrak kapalı → v2 yok, kanal sorgusu yok', async () => {
        await service.create(USER_ID, mentionInput);
        await flush();

        expect(pushSendToUsersMock.mock.calls[0][1].v2).toBeUndefined();
        expect(prismaMock.channel.findUnique).not.toHaveBeenCalled();
      });

      it('ortam kanalı bahsetmesi: başlık "#kanal · Ortam", ortam simgesi, isGroup true', async () => {
        (pushMock as any).v2Enabled = true;
        prismaMock.channel.findUnique.mockResolvedValue({
          type: 'GUILD_TEXT',
          name: 'genel',
          guild: { name: 'Ortam', iconUrl: 'https://cdn/g.png' },
        });

        await service.create(USER_ID, mentionInput);
        await flush();

        expect(pushSendToUsersMock.mock.calls[0][1].v2).toEqual({
          v: 2,
          kind: 'message',
          type: 'MENTION',
          conversationId: 'ch-1',
          guildId: 'guild-1',
          messageId: 'msg-1',
          senderId: ACTOR_ID,
          senderName: 'aktor',
          senderAvatarUrl: 'https://cdn/a.png',
          isGroup: true,
          conversationTitle: '#genel · Ortam',
          conversationIconUrl: 'https://cdn/g.png',
          text: '@kanka selam',
          timestamp: new Date('2026-06-16T10:00:00.000Z').getTime(),
        });
      });

      it('1-1 DM bahsetmesi: isGroup false, başlık ve simge null', async () => {
        (pushMock as any).v2Enabled = true;
        prismaMock.notification.create.mockResolvedValue(makeRow({ guildId: null }));
        prismaMock.channel.findUnique.mockResolvedValue({ type: 'DM', name: null, guild: null });

        await service.create(USER_ID, { ...mentionInput, guildId: undefined });
        await flush();

        expect(pushSendToUsersMock.mock.calls[0][1].v2).toMatchObject({
          guildId: null,
          isGroup: false,
          conversationTitle: null,
          conversationIconUrl: null,
        });
      });

      it('grup DM bahsetmesi: başlık grup adı, simge null', async () => {
        (pushMock as any).v2Enabled = true;
        prismaMock.notification.create.mockResolvedValue(makeRow({ guildId: null }));
        prismaMock.channel.findUnique.mockResolvedValue({
          type: 'GROUP_DM',
          name: 'Takım',
          guild: null,
        });

        await service.create(USER_ID, { ...mentionInput, guildId: undefined });
        await flush();

        expect(pushSendToUsersMock.mock.calls[0][1].v2).toMatchObject({
          isGroup: true,
          conversationTitle: 'Takım',
          conversationIconUrl: null,
        });
      });

      it('200 karakteri aşan önizleme … ile kısalır', async () => {
        (pushMock as any).v2Enabled = true;
        prismaMock.notification.create.mockResolvedValue(makeRow({ preview: 'a'.repeat(300) }));
        prismaMock.channel.findUnique.mockResolvedValue({
          type: 'GUILD_TEXT',
          name: 'g',
          guild: null,
        });

        await service.create(USER_ID, { ...mentionInput, preview: 'a'.repeat(300) });
        await flush();

        const text = pushSendToUsersMock.mock.calls[0][1].v2.text as string;
        expect(text.length).toBe(200);
        expect(text.endsWith('…')).toBe(true);
      });
    });

    it('push.sendToUsers reddederse bile create() normal dto döner (ana akış bozulmaz)', async () => {
      prismaMock.notification.create.mockResolvedValue(makeRow());
      pushSendToUsersMock.mockRejectedValue(new Error('expo kapalı'));

      const dto = await service.create(USER_ID, { type: 'MENTION', actorId: ACTOR_ID });

      expect(dto.id).toBe('notif-1');
    });

    it('preview yoksa (FRIEND_REQUEST) push body actor + sabit metin taşır', async () => {
      prismaMock.notification.create.mockResolvedValue(
        makeRow({
          type: 'FRIEND_REQUEST',
          preview: null,
          channelId: null,
          messageId: null,
          guildId: null,
        }),
      );
      prismaMock.user.findUnique.mockResolvedValue({
        id: ACTOR_ID,
        username: 'aktor',
        avatarUrl: null,
      });

      await service.create(USER_ID, { type: 'FRIEND_REQUEST', actorId: ACTOR_ID });
      await Promise.resolve();

      const [, payload] = pushSendToUsersMock.mock.calls[0];
      expect(payload.body).toBe('aktor sana kanka isteği gönderdi.');
    });
  });

  // ── C75 — mesaj isteği bildirimi ────────────────────────────────────────────
  describe('MESSAGE_REQUEST (C75)', () => {
    const CH = 'ch-dm-1';
    const msgReqRow = () =>
      makeRow({
        type: 'MESSAGE_REQUEST',
        preview: null,
        channelId: CH,
        messageId: null,
        guildId: null,
      });

    it('push gövdesi içeriksiz sabit metin + data.type/channelId taşır', async () => {
      prismaMock.notification.create.mockResolvedValue(msgReqRow());
      prismaMock.user.findUnique.mockResolvedValue({
        id: ACTOR_ID,
        username: 'aktor',
        avatarUrl: null,
      });

      await service.create(USER_ID, { type: 'MESSAGE_REQUEST', actorId: ACTOR_ID, channelId: CH });
      await Promise.resolve();

      const [, payload] = pushSendToUsersMock.mock.calls[0];
      expect(payload.body).toBe('aktor sana mesaj isteği gönderdi.');
      expect(payload.data.type).toBe('MESSAGE_REQUEST');
      expect(payload.data.channelId).toBe(CH);
      expect(payload.androidChannelId).toBe('messages_v6');
      expect(payload.v2).toBeUndefined();
    });

    it('notifyMessageRequest: son 24 saatte kayıt yoksa üretir (preview yok), true döner', async () => {
      prismaMock.notification.findFirst.mockResolvedValue(null);
      prismaMock.notification.create.mockResolvedValue(msgReqRow());

      const made = await service.notifyMessageRequest(USER_ID, ACTOR_ID, CH);

      expect(made).toBe(true);
      const where = prismaMock.notification.findFirst.mock.calls[0][0].where;
      expect(where).toMatchObject({ userId: USER_ID, actorId: ACTOR_ID, type: 'MESSAGE_REQUEST' });
      const since: Date = where.createdAt.gte;
      expect(Date.now() - since.getTime()).toBeGreaterThan(23.9 * 3600 * 1000);
      expect(Date.now() - since.getTime()).toBeLessThan(24.1 * 3600 * 1000);
      const data = prismaMock.notification.create.mock.calls[0][0].data;
      expect(data).toMatchObject({
        userId: USER_ID,
        type: 'MESSAGE_REQUEST',
        actorId: ACTOR_ID,
        channelId: CH,
        preview: null,
      });
    });

    it('notifyMessageRequest: 24 saat içinde kayıt varsa kayıt da push da YOK, false döner', async () => {
      prismaMock.notification.findFirst.mockResolvedValue({ id: 'old' });

      const made = await service.notifyMessageRequest(USER_ID, ACTOR_ID, CH);

      expect(made).toBe(false);
      expect(prismaMock.notification.create).not.toHaveBeenCalled();
      expect(pushSendToUsersMock).not.toHaveBeenCalled();
      expect(emitToUserMock).not.toHaveBeenCalled();
    });

    it('markAllMessageRequestsRead: kullanıcının tüm okunmamış MESSAGE_REQUEST kayıtlarını okundu işaretler (C75 Rev.6)', async () => {
      prismaMock.notification.updateMany.mockResolvedValue({ count: 2 });

      await service.markAllMessageRequestsRead(USER_ID);

      expect(prismaMock.notification.updateMany).toHaveBeenCalledWith({
        where: { userId: USER_ID, type: 'MESSAGE_REQUEST', readAt: null },
        data: { readAt: expect.any(Date) },
      });
    });

    it('markMessageRequestActioned: o kanalın okunmamış MESSAGE_REQUEST kayıtlarını okundu işaretler (silmez)', async () => {
      prismaMock.notification.updateMany.mockResolvedValue({ count: 1 });

      await service.markMessageRequestActioned(USER_ID, CH);

      expect(prismaMock.notification.updateMany).toHaveBeenCalledWith({
        where: { userId: USER_ID, channelId: CH, type: 'MESSAGE_REQUEST', readAt: null },
        data: { readAt: expect.any(Date) },
      });
      expect(prismaMock.notification.deleteMany).not.toHaveBeenCalled();
    });
  });

  // ── R14 — createMany: tek insert, actor/guild çözümü bir kez, emit kullanıcı başına ────
  describe('createMany', () => {
    it('tek createManyAndReturn + kullanıcı başına emit; actor/guild TEK sorguda çözülür', async () => {
      prismaMock.notification.createManyAndReturn.mockResolvedValue([
        makeRow({
          id: 'n1',
          userId: USER_ID,
          type: 'EVENT_CREATED',
          messageId: null,
          preview: 'Oyun Gecesi',
        }),
        makeRow({
          id: 'n2',
          userId: OTHER_ID,
          type: 'EVENT_CREATED',
          messageId: null,
          preview: 'Oyun Gecesi',
        }),
      ]);
      prismaMock.user.findMany.mockResolvedValue([
        { id: ACTOR_ID, username: 'aktor', avatarUrl: null },
      ]);
      prismaMock.guild.findMany.mockResolvedValue([{ id: 'guild-1', name: 'Ortam' }]);

      const dtos = await service.createMany([USER_ID, OTHER_ID], {
        type: 'EVENT_CREATED',
        actorId: ACTOR_ID,
        guildId: 'guild-1',
        preview: 'Oyun Gecesi',
      });

      expect(prismaMock.notification.createManyAndReturn).toHaveBeenCalledTimes(1);
      // N+1 yok: actor ve guild çözümü birer sorgu (alıcı başına DEĞİL)
      expect(prismaMock.user.findMany).toHaveBeenCalledTimes(1);
      expect(prismaMock.guild.findMany).toHaveBeenCalledTimes(1);
      expect(prismaMock.user.findUnique).not.toHaveBeenCalled();

      expect(dtos).toHaveLength(2);
      expect(dtos[0].type).toBe('EVENT_CREATED');
      expect(dtos[0].guildName).toBe('Ortam');
      expect(emitToUserMock).toHaveBeenCalledTimes(2);
      expect(emitToUserMock).toHaveBeenCalledWith(USER_ID, 'notification', dtos[0]);
      expect(emitToUserMock).toHaveBeenCalledWith(OTHER_ID, 'notification', dtos[1]);
    });

    it('boş alıcı listesi → insert de emit de yok', async () => {
      const dtos = await service.createMany([], { type: 'EVENT_CREATED' });

      expect(dtos).toEqual([]);
      expect(prismaMock.notification.createManyAndReturn).not.toHaveBeenCalled();
      expect(emitToUserMock).not.toHaveBeenCalled();
    });

    it('tekrarlı alıcı id tekilleştirilir', async () => {
      prismaMock.notification.createManyAndReturn.mockResolvedValue([]);

      await service.createMany([USER_ID, USER_ID], { type: 'EVENT_CREATED' });

      const call = prismaMock.notification.createManyAndReturn.mock.calls[0][0];
      expect(call.data).toHaveLength(1);
    });

    // ── M3 §2.4 — push TEK çağrıda tüm alıcılara (data ortak) ─────────────────
    it('push.sendToUsers(targets, payload) TEK kez, tüm alıcılarla çağrılır', async () => {
      prismaMock.notification.createManyAndReturn.mockResolvedValue([
        makeRow({
          id: 'n1',
          userId: USER_ID,
          type: 'EVENT_CREATED',
          messageId: null,
          preview: 'Oyun Gecesi',
        }),
        makeRow({
          id: 'n2',
          userId: OTHER_ID,
          type: 'EVENT_CREATED',
          messageId: null,
          preview: 'Oyun Gecesi',
        }),
      ]);
      prismaMock.user.findMany.mockResolvedValue([
        { id: ACTOR_ID, username: 'aktor', avatarUrl: null },
      ]);
      prismaMock.guild.findMany.mockResolvedValue([{ id: 'guild-1', name: 'Ortam' }]);

      await service.createMany([USER_ID, OTHER_ID], {
        type: 'EVENT_CREATED',
        actorId: ACTOR_ID,
        guildId: 'guild-1',
        preview: 'Oyun Gecesi',
      });

      expect(pushSendToUsersMock).toHaveBeenCalledTimes(1);
      const [targets, payload] = pushSendToUsersMock.mock.calls[0];
      expect(targets).toEqual([USER_ID, OTHER_ID]);
      expect(payload.data.type).toBe('EVENT_CREATED');
      expect(payload.body).toContain('Oyun Gecesi');
    });

    it('C46: REACTION push gövdesi emoji + önizleme taşır, tag verilmez', async () => {
      prismaMock.notification.createManyAndReturn.mockResolvedValue([
        makeRow({ id: 'n1', type: 'REACTION', preview: '❤️ selam millet' }),
      ]);
      prismaMock.user.findMany.mockResolvedValue([
        { id: ACTOR_ID, username: 'aktor', avatarUrl: null },
      ]);

      await service.createMany([USER_ID], { type: 'REACTION', preview: '❤️ selam millet' });

      const payload = pushSendToUsersMock.mock.calls[0][1];
      expect(payload.body).toBe('aktor mesajına ❤️ bıraktı: selam millet');
      expect(payload.data.type).toBe('REACTION');
      expect(payload.tag).toBeUndefined();
    });

    it('C46: REACTION önizlemesiz → kısa gövde', async () => {
      prismaMock.notification.createManyAndReturn.mockResolvedValue([
        makeRow({ id: 'n1', type: 'REACTION', preview: '👍' }),
      ]);
      prismaMock.user.findMany.mockResolvedValue([
        { id: ACTOR_ID, username: 'aktor', avatarUrl: null },
      ]);

      await service.createMany([USER_ID], { type: 'REACTION', preview: '👍' });

      expect(pushSendToUsersMock.mock.calls[0][1].body).toBe('aktor mesajına 👍 bıraktı.');
    });

    it('boş alıcı listesi → push.sendToUsers çağrılmaz', async () => {
      await service.createMany([], { type: 'EVENT_CREATED' });

      expect(pushSendToUsersMock).not.toHaveBeenCalled();
    });
  });

  // ── unreadCount ─────────────────────────────────────────────────────────────
  describe('unreadCount', () => {
    it('readAt null sayısını döner', async () => {
      prismaMock.notification.count.mockResolvedValue(7);

      const result = await service.unreadCount(USER_ID);

      expect(prismaMock.notification.count).toHaveBeenCalledWith({
        where: { userId: USER_ID, readAt: null },
      });
      expect(result).toEqual({ count: 7 });
    });
  });

  // ── markAll ─────────────────────────────────────────────────────────────────
  describe('markAll', () => {
    it('readAt null olanları now ile günceller, count döner', async () => {
      prismaMock.notification.updateMany.mockResolvedValue({ count: 3 });

      const result = await service.markAll(USER_ID);

      expect(prismaMock.notification.updateMany).toHaveBeenCalledWith({
        where: { userId: USER_ID, readAt: null },
        data: { readAt: expect.any(Date) },
      });
      expect(result).toEqual({ count: 3 });
    });
  });

  // ── clearAll ────────────────────────────────────────────────────────────────
  describe('clearAll', () => {
    it('yalnız kullanıcının kendi bildirimlerini siler, count döner', async () => {
      prismaMock.notification.deleteMany.mockResolvedValue({ count: 5 });

      const result = await service.clearAll(USER_ID);

      expect(prismaMock.notification.deleteMany).toHaveBeenCalledWith({
        where: { userId: USER_ID },
      });
      expect(result).toEqual({ count: 5 });
    });
  });

  // ── markOne sahiplik ────────────────────────────────────────────────────────
  describe('markOne', () => {
    it('kendi bildirimini okundu işaretler ve NotificationDto döner', async () => {
      prismaMock.notification.findUnique.mockResolvedValue(makeRow());
      prismaMock.notification.update.mockResolvedValue(
        makeRow({ readAt: new Date('2026-06-16T11:00:00.000Z') }),
      );

      const dto = await service.markOne(USER_ID, 'notif-1');

      expect(prismaMock.notification.update).toHaveBeenCalledWith({
        where: { id: 'notif-1' },
        data: { readAt: expect.any(Date) },
      });
      expect(dto.readAt).toBe('2026-06-16T11:00:00.000Z');
    });

    it('başkasının bildirimi → jenerik 404 (update çağrılmaz)', async () => {
      prismaMock.notification.findUnique.mockResolvedValue(makeRow({ userId: OTHER_ID }));

      await expect(service.markOne(USER_ID, 'notif-1')).rejects.toBeInstanceOf(NotFoundException);
      expect(prismaMock.notification.update).not.toHaveBeenCalled();
    });

    it('bildirim yok → jenerik 404', async () => {
      prismaMock.notification.findUnique.mockResolvedValue(null);

      await expect(service.markOne(USER_ID, 'yok')).rejects.toBeInstanceOf(NotFoundException);
    });

    it('zaten okunmuşsa update çağırmaz, mevcut readAt korunur', async () => {
      const already = makeRow({ readAt: new Date('2026-06-15T09:00:00.000Z') });
      prismaMock.notification.findUnique.mockResolvedValue(already);

      const dto = await service.markOne(USER_ID, 'notif-1');

      expect(prismaMock.notification.update).not.toHaveBeenCalled();
      expect(dto.readAt).toBe('2026-06-15T09:00:00.000Z');
    });
  });

  // ── list cursor ─────────────────────────────────────────────────────────────
  describe('list', () => {
    it('createdAt desc, limit ≤50, nextCursor hesaplar (take+1 fazlası varsa)', async () => {
      // limit 2 iste → take+1 = 3 satır döner → hasMore true
      const rows = [
        makeRow({ id: 'n1', actorId: null }),
        makeRow({ id: 'n2', actorId: null }),
        makeRow({ id: 'n3', actorId: null }),
      ];
      prismaMock.notification.findMany.mockResolvedValue(rows);

      const result = await service.list(USER_ID, undefined, 2);

      const call = prismaMock.notification.findMany.mock.calls[0][0];
      expect(call.where).toEqual({ userId: USER_ID });
      expect(call.orderBy).toEqual({ createdAt: 'desc' });
      expect(call.take).toBe(3); // take+1
      expect(result.items).toHaveLength(2);
      expect(result.nextCursor).toBe('n2');
    });

    it('cursor verilirse cursor+skip:1 uygular', async () => {
      prismaMock.notification.findMany.mockResolvedValue([]);

      await service.list(USER_ID, 'cursor-x', 10);

      const call = prismaMock.notification.findMany.mock.calls[0][0];
      expect(call.cursor).toEqual({ id: 'cursor-x' });
      expect(call.skip).toBe(1);
    });

    it('sayfa dolu değilse nextCursor null', async () => {
      prismaMock.notification.findMany.mockResolvedValue([makeRow({ id: 'n1', actorId: null })]);

      const result = await service.list(USER_ID, undefined, 10);

      expect(result.nextCursor).toBeNull();
      expect(result.items).toHaveLength(1);
    });

    it('limit 50 üstü cap edilir (take = 51)', async () => {
      prismaMock.notification.findMany.mockResolvedValue([]);

      await service.list(USER_ID, undefined, 999);

      expect(prismaMock.notification.findMany.mock.calls[0][0].take).toBe(51);
    });
  });

  // ── snapshot (§3) ───────────────────────────────────────────────────────────
  describe('snapshot', () => {
    it('okunmamışları (take 50, desc) + unreadCount döner', async () => {
      prismaMock.notification.findMany.mockResolvedValue([makeRow({ actorId: null })]);
      prismaMock.notification.count.mockResolvedValue(1);

      const result = await service.snapshot(USER_ID);

      const call = prismaMock.notification.findMany.mock.calls[0][0];
      expect(call.where).toEqual({ userId: USER_ID, readAt: null });
      expect(call.take).toBe(50);
      expect(call.orderBy).toEqual({ createdAt: 'desc' });
      expect(result.notifications).toHaveLength(1);
      expect(result.unreadCount).toBe(1);
    });
  });

  // ── R12 — setPref erişim + upsert ───────────────────────────────────────────
  describe('setPref', () => {
    it('GUILD hedefi → requireGuildMembership çağrılır, upsert yapılır', async () => {
      prismaMock.notificationPref.upsert.mockResolvedValue({
        targetType: 'GUILD',
        targetId: 'guild-1',
        muted: true,
        mutedUntil: null,
        level: 'ALL',
      });

      const dto = await service.setPref(USER_ID, {
        targetType: 'GUILD',
        targetId: 'guild-1',
        muted: true,
      });

      expect(membershipMock.requireGuildMembership).toHaveBeenCalledWith(USER_ID, 'guild-1');
      expect(membershipMock.requireChannelAccess).not.toHaveBeenCalled();
      expect(dto).toEqual({
        targetType: 'GUILD',
        targetId: 'guild-1',
        muted: true,
        mutedUntil: null,
        level: 'ALL',
      });
    });

    it('CHANNEL hedefi → requireChannelAccess çağrılır', async () => {
      prismaMock.notificationPref.upsert.mockResolvedValue({
        targetType: 'CHANNEL',
        targetId: 'ch-1',
        muted: false,
        level: 'NONE',
      });

      await service.setPref(USER_ID, {
        targetType: 'CHANNEL',
        targetId: 'ch-1',
        level: 'NONE',
      });

      expect(membershipMock.requireChannelAccess).toHaveBeenCalledWith(USER_ID, 'ch-1');
    });

    it("kısmi update: verilmeyen alan update payload'ına girmez", async () => {
      prismaMock.notificationPref.upsert.mockResolvedValue({
        targetType: 'CHANNEL',
        targetId: 'ch-1',
        muted: true,
        level: 'ALL',
      });

      await service.setPref(USER_ID, {
        targetType: 'CHANNEL',
        targetId: 'ch-1',
        muted: true,
      });

      const call = prismaMock.notificationPref.upsert.mock.calls[0][0];
      expect(call.update).toEqual({ muted: true }); // level yok
      expect(call.create).toEqual({
        userId: USER_ID,
        targetType: 'CHANNEL',
        targetId: 'ch-1',
        muted: true,
      });
    });

    // ── R14 §2.2 — bastırma bayrakları YALNIZ ortam düzeyinde ────────────────
    it("GUILD hedefi + suppressEveryone/suppressEvents → upsert payload'ına girer", async () => {
      prismaMock.notificationPref.upsert.mockResolvedValue({
        targetType: 'GUILD',
        targetId: 'guild-1',
        muted: false,
        mutedUntil: null,
        level: 'ALL',
        suppressEveryone: true,
        suppressEvents: true,
      });

      const dto = await service.setPref(USER_ID, {
        targetType: 'GUILD',
        targetId: 'guild-1',
        suppressEveryone: true,
        suppressEvents: true,
      });

      const call = prismaMock.notificationPref.upsert.mock.calls[0][0];
      expect(call.update).toEqual({ suppressEveryone: true, suppressEvents: true });
      expect(dto.suppressEveryone).toBe(true);
      expect(dto.suppressEvents).toBe(true);
    });

    it('CHANNEL hedefi + suppressEveryone → 400 INVALID_PREF_TARGET (upsert yapılmaz)', async () => {
      await expect(
        service.setPref(USER_ID, {
          targetType: 'CHANNEL' as any,
          targetId: 'ch-1',
          suppressEveryone: true,
        }),
      ).rejects.toBeInstanceOf(BadRequestException);
      await expect(
        service.setPref(USER_ID, {
          targetType: 'CHANNEL' as any,
          targetId: 'ch-1',
          suppressEveryone: true,
        }),
      ).rejects.toMatchObject({ response: { error: 'INVALID_PREF_TARGET' } });

      expect(prismaMock.notificationPref.upsert).not.toHaveBeenCalled();
      expect(membershipMock.requireChannelAccess).not.toHaveBeenCalled();
    });

    it('CHANNEL hedefi + suppressEvents=false (açıkça) → yine 400 (alan gönderildiyse yeter)', async () => {
      await expect(
        service.setPref(USER_ID, {
          targetType: 'CHANNEL' as any,
          targetId: 'ch-1',
          suppressEvents: false,
        }),
      ).rejects.toMatchObject({ response: { error: 'INVALID_PREF_TARGET' } });
    });

    it('CHANNEL hedefi + bayrak YOK → normal akış (mevcut davranış bozulmaz)', async () => {
      prismaMock.notificationPref.upsert.mockResolvedValue({
        targetType: 'CHANNEL',
        targetId: 'ch-1',
        muted: true,
        mutedUntil: null,
        level: 'ALL',
        suppressEveryone: false,
        suppressEvents: false,
      });

      await service.setPref(USER_ID, {
        targetType: 'CHANNEL',
        targetId: 'ch-1',
        muted: true,
      });

      expect(prismaMock.notificationPref.upsert).toHaveBeenCalledTimes(1);
    });
  });

  // ── R12 — shouldNotifyChannel suppression ───────────────────────────────────
  describe('shouldNotifyChannel', () => {
    it('tercih yoksa varsayılan → true', async () => {
      prismaMock.notificationPref.findMany.mockResolvedValue([]);
      expect(await service.shouldNotifyChannel(USER_ID, 'guild-1', 'ch-1')).toBe(true);
    });

    it("kanal muted → false (kanal guild'i geçersiz kılar)", async () => {
      prismaMock.notificationPref.findMany.mockResolvedValue([
        { targetType: 'CHANNEL', targetId: 'ch-1', muted: true, level: 'ALL' },
        { targetType: 'GUILD', targetId: 'guild-1', muted: false, level: 'ALL' },
      ]);
      expect(await service.shouldNotifyChannel(USER_ID, 'guild-1', 'ch-1')).toBe(false);
    });

    it('kanal level NONE → false', async () => {
      prismaMock.notificationPref.findMany.mockResolvedValue([
        { targetType: 'CHANNEL', targetId: 'ch-1', muted: false, level: 'NONE' },
      ]);
      expect(await service.shouldNotifyChannel(USER_ID, 'guild-1', 'ch-1')).toBe(false);
    });

    it('kanal tercihi yoksa guild tercihine düşer (guild muted → false)', async () => {
      prismaMock.notificationPref.findMany.mockResolvedValue([
        { targetType: 'GUILD', targetId: 'guild-1', muted: true, level: 'ALL' },
      ]);
      expect(await service.shouldNotifyChannel(USER_ID, 'guild-1', 'ch-1')).toBe(false);
    });

    it('etkin tercih ALL/unmuted → true', async () => {
      prismaMock.notificationPref.findMany.mockResolvedValue([
        { targetType: 'GUILD', targetId: 'guild-1', muted: false, level: 'ALL' },
      ]);
      expect(await service.shouldNotifyChannel(USER_ID, 'guild-1', 'ch-1')).toBe(true);
    });

    it('guildId null (DM-benzeri) → yalnız kanal tercihi sorgulanır', async () => {
      prismaMock.notificationPref.findMany.mockResolvedValue([]);
      await service.shouldNotifyChannel(USER_ID, null, 'ch-1');
      const call = prismaMock.notificationPref.findMany.mock.calls[0][0];
      expect(call.where.OR).toEqual([{ targetType: 'CHANNEL', targetId: 'ch-1' }]);
    });
  });

  // ── M3 §2.1/§2.2 — push token upsert (userId TAŞINIR) ───────────────────────
  describe('registerPushToken', () => {
    it('upsert çağrılır; update dalı da userId yazar (token devrinde eski kullanıcı sızmasın)', async () => {
      prismaMock.pushToken.upsert.mockResolvedValue({});

      await service.registerPushToken(USER_ID, 'fam-1', {
        token: 'ExponentPushToken[abc]',
        platform: 'android',
        deviceName: 'Pixel',
      });

      expect(prismaMock.pushToken.upsert).toHaveBeenCalledWith({
        where: { token: 'ExponentPushToken[abc]' },
        create: {
          userId: USER_ID,
          token: 'ExponentPushToken[abc]',
          platform: 'android',
          deviceName: 'Pixel',
          format: 1,
          tokenFamily: 'fam-1',
        },
        update: {
          userId: USER_ID,
          platform: 'android',
          deviceName: 'Pixel',
          format: 1,
          tokenFamily: 'fam-1',
          lastUsedAt: expect.any(Date),
          invalidatedAt: null,
        },
      });
    });

    it('ölü işaretli anahtarda renew döner; yenilenen kayıtta dönmez ve eski bilet düşer', async () => {
      prismaMock.pushToken.upsert.mockResolvedValue({});
      prismaMock.pushToken.findUnique.mockResolvedValue({ invalidatedAt: new Date() });
      const dto = { token: 'ExponentPushToken[abc]', platform: 'android' as const };

      await expect(service.registerPushToken(USER_ID, 'fam-1', dto)).resolves.toEqual({
        renew: true,
      });
      expect(prismaMock.pushToken.upsert.mock.calls[0][0].update).not.toHaveProperty(
        'receiptTicketId',
      );
      await expect(
        service.registerPushToken(USER_ID, 'fam-1', { ...dto, renewed: true }),
      ).resolves.toEqual({ renew: false });
      expect(prismaMock.pushToken.upsert.mock.calls[1][0].update).toMatchObject({
        invalidatedAt: null,
        receiptTicketId: null,
      });
    });

    it('C50: format 2 verilirse hem create hem update dalına yazılır', async () => {
      prismaMock.pushToken.upsert.mockResolvedValue({});

      await service.registerPushToken(USER_ID, 'fam-1', {
        token: 'ExponentPushToken[abc]',
        platform: 'android',
        format: 2,
      });

      const call = prismaMock.pushToken.upsert.mock.calls[0][0];
      expect(call.create.format).toBe(2);
      expect(call.update.format).toBe(2);
    });

    it('C70: tokenFamily hem create hem update dalına yazılır (yeni girişte token yeni aileye taşınır)', async () => {
      prismaMock.pushToken.upsert.mockResolvedValue({});

      await service.registerPushToken(USER_ID, 'fam-2', {
        token: 'ExponentPushToken[abc]',
        platform: 'android',
      });

      const call = prismaMock.pushToken.upsert.mock.calls[0][0];
      expect(call.create.tokenFamily).toBe('fam-2');
      expect(call.update.tokenFamily).toBe('fam-2');
    });

    it('deviceName verilmezse null yazılır', async () => {
      prismaMock.pushToken.upsert.mockResolvedValue({});

      await service.registerPushToken(USER_ID, 'fam-1', {
        token: 'ExponentPushToken[abc]',
        platform: 'android',
      });

      const call = prismaMock.pushToken.upsert.mock.calls[0][0];
      expect(call.create.deviceName).toBeNull();
      expect(call.update.deviceName).toBeNull();
    });
  });

  describe('deletePushToken', () => {
    it("kendi token'ını siler", async () => {
      prismaMock.pushToken.findUnique.mockResolvedValue({
        token: 'ExponentPushToken[abc]',
        userId: USER_ID,
      });

      await service.deletePushToken(USER_ID, 'ExponentPushToken[abc]');

      expect(prismaMock.pushToken.delete).toHaveBeenCalledWith({
        where: { token: 'ExponentPushToken[abc]' },
      });
    });

    it("başkasının token'ı → jenerik 404 (delete çağrılmaz, varlık sızdırılmaz)", async () => {
      prismaMock.pushToken.findUnique.mockResolvedValue({
        token: 'ExponentPushToken[abc]',
        userId: OTHER_ID,
      });

      await expect(
        service.deletePushToken(USER_ID, 'ExponentPushToken[abc]'),
      ).rejects.toBeInstanceOf(NotFoundException);
      expect(prismaMock.pushToken.delete).not.toHaveBeenCalled();
    });

    it('token yoksa → jenerik 404', async () => {
      prismaMock.pushToken.findUnique.mockResolvedValue(null);

      await expect(service.deletePushToken(USER_ID, 'yok')).rejects.toBeInstanceOf(
        NotFoundException,
      );
    });
  });
});
