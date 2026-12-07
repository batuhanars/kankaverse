import { Prisma } from '@prisma/client';
import {
  grantWelcomeAiVideoCredits,
  welcomeCreditsHint,
  WELCOME_GRANT_NOTE,
} from './ai-video-welcome';

function setup(opts: { enabled?: boolean; welcome?: number; existing?: boolean } = {}) {
  const prisma = {
    aiVideoGrant: {
      findUnique: jest.fn().mockResolvedValue(opts.existing ? { id: 'g0' } : null),
      create: jest.fn().mockReturnValue('createOp'),
    },
    auditLog: { create: jest.fn().mockReturnValue('auditOp') },
    $transaction: jest.fn().mockResolvedValue([]),
  };
  const values: Record<string, unknown> = {
    'aiVideo.enabled': opts.enabled ?? true,
    'aiVideo.welcomeCredits': opts.welcome ?? 50,
  };
  const config = { get: (k: string) => values[k] };
  return { prisma, config };
}

const ADULT = { id: 'u1', isMinor: false, deletedAt: null };

describe('grantWelcomeAiVideoCredits (C86)', () => {
  it('ilk dogrulamada 50 kredi (500000 mikro-USD) hak + audit yazar', async () => {
    const { prisma, config } = setup();
    const granted = await grantWelcomeAiVideoCredits(prisma as any, config as any, ADULT);
    expect(granted).toBe(true);
    expect(prisma.aiVideoGrant.create).toHaveBeenCalledWith({
      data: {
        userId: 'u1',
        budgetMicroUsd: 500_000,
        grantedById: 'u1',
        note: WELCOME_GRANT_NOTE,
      },
    });
    expect(prisma.auditLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        actorId: 'u1',
        action: 'ai_video.welcome_grant',
        entityId: 'u1',
        metadata: { budgetCredits: 50 },
      }),
    });
    expect(prisma.$transaction).toHaveBeenCalledWith(['createOp', 'auditOp']);
  });

  it('daha once hak kaydi varsa (iptal edilmis olsa bile) vermez', async () => {
    const { prisma, config } = setup({ existing: true });
    expect(await grantWelcomeAiVideoCredits(prisma as any, config as any, ADULT)).toBe(false);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('resit olmayana vermez', async () => {
    const { prisma, config } = setup();
    const minor = { ...ADULT, isMinor: true };
    expect(await grantWelcomeAiVideoCredits(prisma as any, config as any, minor)).toBe(false);
    expect(prisma.aiVideoGrant.findUnique).not.toHaveBeenCalled();
  });

  it('silinmis hesaba vermez', async () => {
    const { prisma, config } = setup();
    const deleted = { ...ADULT, deletedAt: new Date() };
    expect(await grantWelcomeAiVideoCredits(prisma as any, config as any, deleted)).toBe(false);
  });

  it('ozellik kapaliysa ya da miktar 0 ise vermez', async () => {
    for (const opts of [{ enabled: false }, { welcome: 0 }]) {
      const { prisma, config } = setup(opts);
      expect(await grantWelcomeAiVideoCredits(prisma as any, config as any, ADULT)).toBe(false);
      expect(prisma.$transaction).not.toHaveBeenCalled();
    }
  });

  it('eszamanli ikinci istek P2002 ile duserse false doner, hata firlatmaz', async () => {
    const { prisma, config } = setup();
    prisma.$transaction.mockRejectedValue(
      new Prisma.PrismaClientKnownRequestError('dup', { code: 'P2002', clientVersion: 'x' }),
    );
    expect(await grantWelcomeAiVideoCredits(prisma as any, config as any, ADULT)).toBe(false);
  });
});

describe('welcomeCreditsHint (C86 arayuz ipucu)', () => {
  it('dogrulanmamis + uygun: hediye miktari', async () => {
    const { prisma, config } = setup();
    const user = { ...ADULT, emailVerifiedAt: null };
    expect(await welcomeCreditsHint(prisma as any, config as any, user)).toBe(50);
  });

  it('dogrulanmis: 0 ve sorgu atilmaz', async () => {
    const { prisma, config } = setup();
    const user = { ...ADULT, emailVerifiedAt: new Date() };
    expect(await welcomeCreditsHint(prisma as any, config as any, user)).toBe(0);
    expect(prisma.aiVideoGrant.findUnique).not.toHaveBeenCalled();
  });

  it('dogrulanmamis ama hak kaydi var ya da resit degil: 0', async () => {
    const withGrant = setup({ existing: true });
    const unverified = { ...ADULT, emailVerifiedAt: null };
    expect(
      await welcomeCreditsHint(withGrant.prisma as any, withGrant.config as any, unverified),
    ).toBe(0);
    const minor = setup();
    const minorUser = { ...unverified, isMinor: true };
    expect(await welcomeCreditsHint(minor.prisma as any, minor.config as any, minorUser)).toBe(0);
  });
});
