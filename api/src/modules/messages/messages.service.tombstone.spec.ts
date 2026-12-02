import { MessagesService } from './messages.service';
import { toLastMessageDto } from '../dm/dm-last-message.util';

/**
 * C84 §1.1: silinmiş mesajın izi. DM/grup DM'de silinmişler gövdesiz döner; ortam kanalında hiç dönmez.
 */
const prismaMock = {
  message: { findMany: jest.fn(), findUnique: jest.fn(), update: jest.fn() },
  channelMember: { findUnique: jest.fn() },
  groupDmPastPeriod: { findMany: jest.fn() },
  guildMemberRole: { findMany: jest.fn() },
  hiddenMessageTrace: { upsert: jest.fn() },
};
const membershipMock = { requireChannelAccess: jest.fn() };

function makeService() {
  return new MessagesService(
    prismaMock as never,
    membershipMock as never,
    {} as never,
    {} as never,
    { get: jest.fn() } as never,
    {} as never,
    {} as never,
  );
}

const DELETED_AT = new Date('2026-12-02T10:05:00Z');

/** Silinmiş ama DB'de gövdesi duran (yumuşak silme) şifreli + ekli + tepkili + yanıtlı bir mesaj. */
function deletedRow() {
  return {
    id: 'm1',
    channelId: 'dm1',
    authorId: 'a1',
    content: 'gizli kalmasi gereken metin',
    replyToId: 'r1',
    replyTo: {
      id: 'r1',
      content: 'alinti',
      encrypted: false,
      createdAt: new Date('2026-12-02T09:00:00Z'),
      deletedAt: null,
      webhookId: null,
      webhookName: null,
      author: { username: 'b' },
      attachments: [],
    },
    createdAt: new Date('2026-12-02T10:00:00Z'),
    editedAt: new Date('2026-12-02T10:01:00Z'),
    deletedAt: DELETED_AT,
    pinnedAt: new Date('2026-12-02T10:02:00Z'),
    mentions: ['u2'],
    mentionsEveryone: true,
    mentionRoles: ['r9'],
    webhookId: null,
    embeds: null,
    encrypted: true,
    ciphertext: Buffer.from('opak'),
    senderDeviceId: 'dev1',
    frankingTag: Buffer.from('etiket'),
    author: { id: 'a1', username: 'kanka', avatarUrl: null },
    attachments: [
      {
        id: 'at1',
        filename: 'x.pdf',
        contentType: 'application/pdf',
        size: 10,
        scanStatus: 'CLEAN',
      },
    ],
    reactions: [{ userId: 'u2', emoji: '👍' }],
  };
}

describe('C84: silinmiş mesajın izi', () => {
  let service: MessagesService;

  beforeEach(() => {
    jest.resetAllMocks();
    prismaMock.guildMemberRole.findMany.mockResolvedValue([]);
    prismaMock.channelMember.findUnique.mockResolvedValue({ clearedAt: null });
    service = makeService();
  });

  it('DM: silinmiş mesaj gövdesiz döner; içerik, ek, tepki, alıntı, şifreli yük HİÇBİR alanda yok', async () => {
    membershipMock.requireChannelAccess.mockResolvedValue({ id: 'dm1', type: 'DM', guildId: null });
    prismaMock.message.findMany.mockResolvedValue([deletedRow()]);

    const [dto] = await service.findMessages('u2', 'dm1');

    expect(dto).toMatchObject({
      id: 'm1',
      deleted: true,
      content: '',
      attachments: [],
      reactions: [],
      replyTo: null,
      replyToId: null,
      pinnedAt: null,
      editedAt: null,
      embeds: null,
      mentions: [],
      mentionsEveryone: false,
      mentionRoles: [],
      author: { id: 'a1', username: 'kanka' },
      createdAt: '2026-12-02T10:00:00.000Z',
    });
    expect(dto).not.toHaveProperty('encrypted');
    expect(dto).not.toHaveProperty('ciphertext');
    expect(dto).not.toHaveProperty('frankingTag');
    expect(JSON.stringify(dto)).not.toContain('gizli');
  });

  it('DM: sorgu silinmişleri dışlamaz', async () => {
    membershipMock.requireChannelAccess.mockResolvedValue({ id: 'dm1', type: 'DM', guildId: null });
    prismaMock.message.findMany.mockResolvedValue([]);
    await service.findMessages('u2', 'dm1');
    expect(prismaMock.message.findMany.mock.calls[0][0].where).not.toHaveProperty('deletedAt');
    // Rev.1: kendi kaldırdığım izler bana dönmez
    expect(prismaMock.message.findMany.mock.calls[0][0].where.hiddenTraces).toEqual({
      none: { userId: 'u2' },
    });
  });

  it('ortam kanalı: silinmişler sorguda dışlanır (iz yok)', async () => {
    membershipMock.requireChannelAccess.mockResolvedValue({
      id: 'c1',
      type: 'GUILD_TEXT',
      guildId: 'g1',
    });
    prismaMock.message.findMany.mockResolvedValue([]);
    await service.findMessages('u2', 'c1');
    expect(prismaMock.message.findMany.mock.calls[0][0].where.deletedAt).toBeNull();
  });

  it('silinmemiş mesajda `deleted` alanı YOK', async () => {
    membershipMock.requireChannelAccess.mockResolvedValue({ id: 'dm1', type: 'DM', guildId: null });
    prismaMock.message.findMany.mockResolvedValue([
      {
        ...deletedRow(),
        deletedAt: null,
        encrypted: false,
        ciphertext: null,
        frankingTag: null,
        replyTo: null,
        replyToId: null,
      },
    ]);
    const [dto] = await service.findMessages('u2', 'dm1');
    expect(dto).not.toHaveProperty('deleted');
    expect(dto.content).toBe('gizli kalmasi gereken metin');
  });

  it('silme: DM/grup DM → tombstone true, ortam → false', async () => {
    prismaMock.message.findUnique.mockResolvedValue({ id: 'm1', authorId: 'u1', deletedAt: null });
    membershipMock.requireChannelAccess.mockResolvedValue({ id: 'dm1', type: 'DM', guildId: null });
    await expect(service.deleteMessage('u1', 'dm1', 'm1')).resolves.toEqual({
      tombstone: true,
      authorId: 'u1',
    });
    membershipMock.requireChannelAccess.mockResolvedValue({
      id: 'g',
      type: 'GROUP_DM',
      guildId: null,
    });
    await expect(service.deleteMessage('u1', 'g', 'm1')).resolves.toEqual({
      tombstone: true,
      authorId: 'u1',
    });
    membershipMock.requireChannelAccess.mockResolvedValue({
      id: 'c1',
      type: 'GUILD_TEXT',
      guildId: 'g1',
    });
    await expect(service.deleteMessage('u1', 'c1', 'm1')).resolves.toEqual({
      tombstone: false,
      authorId: 'u1',
    });
  });
});

describe('C84: DM listesi son mesaj', () => {
  const row = {
    id: 'm1',
    channelId: 'dm1',
    content: 'gizli',
    replyToId: 'r1',
    encrypted: true,
    deletedAt: null as Date | null,
    createdAt: new Date('2026-12-02T10:00:00Z'),
    author: { id: 'a1', username: 'kanka', avatarUrl: null },
    attachments: [],
  };

  it('silinmiş: içerik boş, deleted true, encrypted yok', () => {
    const dto = toLastMessageDto({ ...row, deletedAt: DELETED_AT });
    expect(dto).toEqual({
      id: 'm1',
      channelId: 'dm1',
      content: '',
      replyToId: null,
      deleted: true,
      author: { id: 'a1', username: 'kanka', avatarUrl: null },
      createdAt: '2026-12-02T10:00:00.000Z',
    });
  });

  it('silinmemiş: önizleme + encrypted, deleted alanı yok', () => {
    const dto = toLastMessageDto(row);
    expect(dto).toMatchObject({ content: 'gizli', encrypted: true, replyToId: 'r1' });
    expect(dto).not.toHaveProperty('deleted');
  });

  it('mesaj yoksa null', () => {
    expect(toLastMessageDto(null)).toBeNull();
  });
});

describe('C84 Rev.1: izi yalnız benden kaldır', () => {
  let service: MessagesService;

  beforeEach(() => {
    jest.resetAllMocks();
    service = makeService();
  });

  it('DM izi: kişi başı gizleme kaydı yazılır (tekrar zararsız)', async () => {
    membershipMock.requireChannelAccess.mockResolvedValue({ id: 'dm1', guildId: null, type: 'DM' });
    prismaMock.message.findUnique.mockResolvedValue({ channelId: 'dm1', deletedAt: DELETED_AT });

    await service.hideTrace('u2', 'dm1', 'm1');

    expect(prismaMock.hiddenMessageTrace.upsert).toHaveBeenCalledWith({
      where: { userId_messageId: { userId: 'u2', messageId: 'm1' } },
      create: { userId: 'u2', messageId: 'm1' },
      update: {},
    });
  });

  it.each([
    ['canlı mesaj ("Benden sil" normal mesajda yok)', null, 'dm1', null],
    ['başka kanalın mesajı', null, 'dm9', DELETED_AT],
    ['ortam kanalı', 'g1', 'c1', DELETED_AT],
  ])('%s → 404, kayıt yok', async (_ad, guildId, msgChannel, deletedAt) => {
    const channelId = guildId ? 'c1' : 'dm1';
    membershipMock.requireChannelAccess.mockResolvedValue({ id: channelId, guildId, type: 'DM' });
    prismaMock.message.findUnique.mockResolvedValue({ channelId: msgChannel, deletedAt });

    await expect(service.hideTrace('u2', channelId, 'm1')).rejects.toMatchObject({ status: 404 });
    expect(prismaMock.hiddenMessageTrace.upsert).not.toHaveBeenCalled();
  });
});
