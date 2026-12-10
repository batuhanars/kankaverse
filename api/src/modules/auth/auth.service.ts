import {
  Injectable,
  ConflictException,
  UnauthorizedException,
  BadRequestException,
  ForbiddenException,
  NotFoundException,
  Logger,
  OnModuleInit,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import * as argon2 from 'argon2';
import {
  verifySync as totpVerifySync,
  generateSecret as totpGenerateSecret,
  generateURI as totpGenerateURI,
} from 'otplib';
import * as QRCode from 'qrcode';
import { AuthTokenType } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { EmailService } from '../../shared/email/email.service';
import { AnimatedMediaService } from '../../shared/media/animated-media.service';
import { RegisterDto } from './dto/register.dto';
import { LoginDto } from './dto/login.dto';
import { Login2faDto } from './dto/login-2fa.dto';
import { ForgotPasswordDto } from './dto/forgot-password.dto';
import { ResetPasswordDto } from './dto/reset-password.dto';
import { Setup2faDto } from './dto/setup-2fa.dto';
import { Enable2faDto } from './dto/enable-2fa.dto';
import { Disable2faDto } from './dto/disable-2fa.dto';
import { ChangePasswordDto } from './dto/change-password.dto';
import { ChangeEmailDto } from './dto/change-email.dto';
import { ChangeUsernameDto } from './dto/change-username.dto';
import { DeleteAccountDto } from './dto/delete-account.dto';
import { Prisma, User } from '@prisma/client';
import { E2eeRevocationService, RevokeScope } from '../e2ee/e2ee-revocation.service';
import { randomUUID } from 'crypto';
import {
  generateAuthToken,
  hashAuthToken,
  generateRecoveryCode,
  hashRecoveryCode,
  EMAIL_VERIFICATION_TTL_MS,
  PASSWORD_RESET_TTL_MS,
  EMAIL_CHANGE_TTL_MS,
} from './utils/auth-token.util';
import { validateBirthDate, calculateIsMinor } from './utils/birthdate.util';
import { toUserDto } from './utils/user-dto.util';
import { canPreviewAiVideo, canUseAiVideo, isAiVideoAgeLocked } from '../ai-video/ai-video-access';
import { grantWelcomeAiVideoCredits, welcomeCreditsHint } from '../ai-video/ai-video-welcome';
import { encryptSecret, decryptSecret } from '../../common/utils/crypto.util';
import { generateFriendCode } from './utils/friend-code.util';

const ARGON2_OPTIONS = { type: argon2.argon2id, memoryCost: 19456, timeCost: 2 } as const;
const RECOVERY_CODE_COUNT = 10;
// Eşzamanlı refresh yarışında iyi huylu çakışmayı reuse olarak saymamak için grace penceresi.
const REFRESH_RACE_GRACE_MS = 10_000;

const TOTP_OPTS = { algorithm: 'sha1' as const, digits: 6, period: 30 };
const TOTP_VERIFY_OPTS = { ...TOTP_OPTS, epochTolerance: 30 };

/** Refresh rotasyonunda eski oturumdan gereken alanlar. */
type RefreshableSession = {
  id: string;
  userId: string;
  tokenFamily: string;
  clientType: string | null;
  device: string | null;
};

// ─── Dönüş tipleri ──────────────────────────────────────────────────────────

type LoginResult =
  | {
      type: 'session';
      user: ReturnType<typeof toUserDto>;
      accessToken: string;
      refreshToken: string;
    }
  | { type: 'challenge'; challengeToken: string };

// ─── Service ────────────────────────────────────────────────────────────────

@Injectable()
export class AuthService implements OnModuleInit {
  private readonly logger = new Logger(AuthService.name);
  private dummyHash!: string;

  constructor(
    private prisma: PrismaService,
    private jwtService: JwtService,
    private config: ConfigService,
    private emailService: EmailService,
    private animatedMedia: AnimatedMediaService,
    private e2ee: E2eeRevocationService,
  ) {}

  /**
   * 🔴 R7 / E1 §2.6 — zinciri GERÇEKTEN bitiren her oturum iptali bu yardımcıdan geçer: oturum işlemi +
   * bağlı E2EE cihaz iptali (KeyPackage silme dahil) AYNI transaction; `e2ee:devices-changed` commit sonrası.
   * Refresh rotasyonu (`refresh()` içindeki `claim`) BİLEREK buradan geçmez: zincir sürer, cihaz kalır.
   */
  private async revokeWithDevices(
    scope: RevokeScope,
    ...sessionOps: Prisma.PrismaPromise<unknown>[]
  ): Promise<void> {
    await this.prisma.$transaction([...sessionOps, ...(await this.e2ee.revokeOps(scope))]);
    void this.e2ee.announce(scope);
  }

  /** C22/C14: UserDto + hareketli yükleme ve yapay zeka video kapıları (tek kaynak fonksiyonlar). */
  private async userDto(user: User) {
    return toUserDto(
      user,
      this.animatedMedia.canCreateAnimated(user),
      await canUseAiVideo(this.config, this.prisma, user),
      canPreviewAiVideo(this.config, user),
      await welcomeCreditsHint(this.prisma, this.config, user),
      isAiVideoAgeLocked(this.config, user),
    );
  }

  async onModuleInit() {
    this.dummyHash = await argon2.hash('dummy-timing-placeholder', ARGON2_OPTIONS);
  }

  // ── Temel auth ─────────────────────────────────────────────────────────────

  async register(
    dto: RegisterDto,
    ip?: string,
    clientType?: 'mobile' | null,
    device?: string | null,
  ) {
    const email = dto.email.toLowerCase().trim();
    const birthDate = validateBirthDate(dto.birthDate);

    // ── [R7] Kayıt modu kapısı — kullanıcı yaratmadan ÖNCE ───────────────────
    // Sıra: closed → invite-claim → open (fail-closed)
    const registrationMode =
      this.config.get<'open' | 'invite' | 'closed'>('registrationMode') ?? 'open';

    if (registrationMode === 'closed') {
      throw new ForbiddenException({
        message: 'Yeni kayıt şu anda kapalı.',
        error: 'REGISTRATION_CLOSED',
      });
    }

    // invite modunda geçerli davet kodu gerekli; open modunda yok sayılır
    if (registrationMode === 'invite' && !dto.inviteCode) {
      throw new BadRequestException({
        message: 'Davet kodu gerekli.',
        error: 'INVITE_CODE_REQUIRED',
      });
    }

    // ─────────────────────────────────────────────────────────────────────────

    const [existingUsername, existingEmail] = await Promise.all([
      this.prisma.user.findUnique({ where: { username: dto.username } }),
      this.prisma.user.findUnique({ where: { email } }),
    ]);

    if (existingUsername) {
      throw new ConflictException({
        message: 'Bu kullanıcı adı zaten kullanımda.',
        error: 'USERNAME_TAKEN',
      });
    }
    if (existingEmail) {
      throw new ConflictException({
        message: 'Bu e-posta adresi zaten kayıtlı.',
        error: 'EMAIL_TAKEN',
      });
    }

    const passwordHash = await argon2.hash(dto.password, ARGON2_OPTIONS);
    const isMinor = calculateIsMinor(birthDate);
    const friendCode = generateFriendCode();

    // ── [R7] User create — invite modunda atomik claim, open modunda standart ─
    let user: Awaited<ReturnType<typeof this.prisma.user.create>>;

    if (registrationMode === 'invite') {
      const code = dto.inviteCode!;

      // Davet kaydını önceden bul (id için); kod yoksa erken geçersiz-kodu at
      const invite = await this.prisma.platformInvite.findUnique({
        where: { code },
        select: { id: true },
      });
      if (!invite) {
        throw new BadRequestException({
          message: 'Davet kodu geçersiz veya süresi dolmuş.',
          error: 'INVITE_CODE_INVALID',
        });
      }

      // Atomik claim + user-create (TOCTOU-güvenli, D11 tekrarı yok)
      user = await this.registerWithInviteClaim(
        { dto, email, birthDate, passwordHash, isMinor, friendCode },
        invite.id,
      );
    } else {
      // open modu — standart user create (davet kodu yok sayılır)
      user = await this.prisma.user.create({
        data: {
          username: dto.username,
          email,
          passwordHash,
          birthDate,
          isMinor,
          friendCode,
          dmPolicy: isMinor ? 'NONE' : 'FRIENDS',
          mediaPolicy: isMinor ? 'NONE' : 'FRIENDS',
          profileDiscoverable: !isMinor,
        },
      });
    }

    this.sendVerificationEmailSilent(user.id, user.email);

    const { accessToken, refreshToken } = await this.createSession(
      user.id,
      ip,
      undefined,
      user.email,
      clientType,
      device,
    );
    return { user: await this.userDto(user), accessToken, refreshToken };
  }

  /**
   * [R7] Atomik davet-claim + user-create.
   *
   * $executeRawUnsafe yerine $executeRaw ile parametreli sorgu kullanılır (SQL-injection güvenli).
   * Prisma'nın column-column compare desteği olmaması nedeniyle raw UPDATE tercih edildi:
   *   UPDATE "PlatformInvite" SET uses = uses + 1
   *   WHERE id = $1 AND "disabledAt" IS NULL
   *     AND ("expiresAt" IS NULL OR "expiresAt" > now())
   *     AND ("maxUses" IS NULL OR uses < "maxUses")
   * Affected count !== 1 → INVITE_CODE_INVALID (jenerik).
   * User create hatası (dup) → Prisma transaction rollback → uses artışı geri alınır.
   */
  private async registerWithInviteClaim(
    params: {
      dto: RegisterDto;
      email: string;
      birthDate: Date;
      passwordHash: string;
      isMinor: boolean;
      friendCode: string;
    },
    inviteId: string,
  ) {
    const { dto, email, birthDate, passwordHash, isMinor, friendCode } = params;

    return this.prisma.$transaction(async (tx) => {
      // Atomik koşullu artım — uses < maxUses column-column compare için raw SQL
      const affected = await tx.$executeRaw`
        UPDATE "PlatformInvite"
        SET uses = uses + 1
        WHERE id = ${inviteId}
          AND "disabledAt" IS NULL
          AND ("expiresAt" IS NULL OR "expiresAt" > NOW())
          AND ("maxUses" IS NULL OR uses < "maxUses")
      `;

      if (affected !== 1) {
        // geçersiz / dolmuş / iptal / süre-geçmiş — jenerik (hangisi olduğunu sızdırma)
        throw new BadRequestException({
          message: 'Davet kodu geçersiz veya süresi dolmuş.',
          error: 'INVITE_CODE_INVALID',
        });
      }

      // Aynı transaction'da user create + platformInviteId set
      const newUser = await tx.user.create({
        data: {
          username: dto.username,
          email,
          passwordHash,
          birthDate,
          isMinor,
          friendCode,
          platformInviteId: inviteId,
          dmPolicy: isMinor ? 'NONE' : 'FRIENDS',
          mediaPolicy: isMinor ? 'NONE' : 'FRIENDS',
          profileDiscoverable: !isMinor,
        },
      });

      return newUser;
    });
  }

  async login(
    dto: LoginDto,
    ip?: string,
    clientType?: 'mobile' | null,
    device?: string | null,
  ): Promise<LoginResult> {
    // Tek alan: kullanıcı adı VEYA e-posta. E-posta '@' içerir (kullanıcı adı
    // pattern'i '@' içermez) → e-posta lowercase eşleşir, kullanıcı adı birebir.
    // Her ikisi de unique → findFirst OR güvenli (çakışma yok). Jenerik hata + dummy
    // hash timing savunması korunur (kullanıcı/e-posta var mı sızdırma).
    const id = dto.identifier.trim();
    const user = await this.prisma.user.findFirst({
      where: {
        deletedAt: null,
        OR: [{ email: id.toLowerCase() }, { username: id }],
      },
    });

    if (!user) {
      await argon2.verify(this.dummyHash, dto.password).catch(() => {});
      throw new UnauthorizedException({
        message: 'Kullanıcı adı/e-posta veya şifre hatalı.',
        error: 'INVALID_CREDENTIALS',
      });
    }

    const valid = await argon2.verify(user.passwordHash, dto.password);
    if (!valid) {
      throw new UnauthorizedException({
        message: 'Kullanıcı adı/e-posta veya şifre hatalı.',
        error: 'INVALID_CREDENTIALS',
      });
    }

    // 2FA etkinse challenge döndür, session açma. Silme iptali ancak tam giriş
    // tamamlanınca yapılır (login2fa) — başarısız 2FA bekleyen silmeyi iptal etmesin (#2).
    if (user.twoFactorEnabled) {
      const challengeToken = this.jwtService.sign(
        { sub: user.id, twoFactorChallenge: true },
        { secret: this.config.get<string>('jwt.accessSecret'), expiresIn: '5m' },
      );
      return { type: 'challenge', challengeToken };
    }

    // Tam giriş (2FA'sız) tamamlandı → bekleyen silme talebini iptal et
    await this.cancelPendingDeletionOnLogin(user);

    const { accessToken, refreshToken } = await this.createSession(
      user.id,
      ip,
      undefined,
      user.email,
      clientType,
      device,
    );
    return { type: 'session', user: await this.userDto(user), accessToken, refreshToken };
  }

  async login2fa(
    dto: Login2faDto,
    ip?: string,
    clientType?: 'mobile' | null,
    device?: string | null,
  ) {
    let payload: { sub: string; twoFactorChallenge: boolean };
    try {
      payload = this.jwtService.verify(dto.challengeToken, {
        secret: this.config.get<string>('jwt.accessSecret'),
      });
    } catch {
      throw new UnauthorizedException({
        message: 'Challenge süresi dolmuş veya geçersiz.',
        error: 'INVALID_REFRESH',
      });
    }

    if (!payload.twoFactorChallenge) {
      throw new UnauthorizedException({
        message: 'Geçersiz challenge token.',
        error: 'INVALID_REFRESH',
      });
    }

    const user = await this.prisma.user.findUnique({
      where: { id: payload.sub, deletedAt: null },
    });
    if (!user)
      throw new UnauthorizedException({
        message: 'Kullanıcı bulunamadı.',
        error: 'INVALID_CREDENTIALS',
      });

    // TOTP veya kurtarma kodu doğrula
    const codeValid = await this.verifyTotpOrRecoveryCode(user, dto.code);
    if (!codeValid) {
      throw new BadRequestException({
        message: 'Geçersiz 2FA kodu.',
        error: 'INVALID_TWO_FACTOR_CODE',
      });
    }

    // Tam giriş tamamlandı (şifre + 2FA) → bekleyen silme talebini iptal et
    await this.cancelPendingDeletionOnLogin(user);

    const { accessToken, refreshToken } = await this.createSession(
      user.id,
      ip,
      undefined,
      user.email,
      clientType,
      device,
    );
    return { user: await this.userDto(user), accessToken, refreshToken };
  }

  /**
   * [R7] `usingCookie` teslim kanalını bildirir (kontrolcü kararı: cookie var mı).
   * Cookie'liyken davranış birebir eskisi gibidir. Cookie yoksa (native istemci,
   * gövdeden gelen token) yalnız `clientType='mobile'` session'lar kabul edilir —
   * bir web session'ının refresh token'ı hiçbir koşulda gövdeden kabul edilmez
   * (Sprint M0 contract §2.3). Diğer tüm rotasyon/reuse-detection mantığı değişmez.
   */
  async refresh(rawRefreshToken: string, ip?: string, usingCookie = true, device?: string | null) {
    if (!rawRefreshToken) {
      throw new UnauthorizedException({
        message: 'Yenileme tokeni bulunamadı.',
        error: 'INVALID_REFRESH',
      });
    }

    let payload: { sub: string; sessionId: string; family: string };
    try {
      payload = this.jwtService.verify(rawRefreshToken, {
        secret: this.config.get<string>('jwt.refreshSecret'),
      });
    } catch {
      throw new UnauthorizedException({
        message: 'Geçersiz yenileme tokeni.',
        error: 'INVALID_REFRESH',
      });
    }

    const session = await this.prisma.session.findUnique({ where: { id: payload.sessionId } });

    if (!session) {
      await this.revokeWithDevices(
        { families: [payload.family] },
        this.prisma.session.updateMany({
          where: { tokenFamily: payload.family, revokedAt: null },
          data: { revokedAt: new Date() },
        }),
      );
      throw new UnauthorizedException({
        message: 'Yenileme tokeni yeniden kullanımı tespit edildi.',
        error: 'REFRESH_REUSE_DETECTED',
      });
    }

    // [R7] Bearer teslim kapısı — cookie yoksa yalnız mobile session gövdeden kabul edilir.
    if (!usingCookie && session.clientType !== 'mobile') {
      throw new UnauthorizedException({
        message: 'Bu oturum türü için yenileme kanalı geçersiz.',
        error: 'REFRESH_CHANNEL_MISMATCH',
      });
    }

    const tokenValid = await argon2.verify(session.refreshTokenHash, rawRefreshToken);

    if (session.revokedAt !== null) {
      const withinGrace = Date.now() - session.revokedAt.getTime() < REFRESH_RACE_GRACE_MS;
      if (tokenValid && withinGrace) return this.refreshInGrace(session, ip, device);
      await this.revokeWithDevices(
        { families: [session.tokenFamily] },
        this.prisma.session.updateMany({
          where: { tokenFamily: session.tokenFamily, revokedAt: null },
          data: { revokedAt: new Date() },
        }),
      );
      throw new UnauthorizedException({
        message: 'Yenileme tokeni yeniden kullanımı tespit edildi.',
        error: 'REFRESH_REUSE_DETECTED',
      });
    }

    if (!tokenValid) {
      await this.revokeWithDevices(
        { families: [session.tokenFamily] },
        this.prisma.session.update({ where: { id: session.id }, data: { revokedAt: new Date() } }),
      );
      throw new UnauthorizedException({
        message: 'Geçersiz yenileme tokeni.',
        error: 'INVALID_REFRESH',
      });
    }

    return this.rotateSession(session, ip, device);
  }

  /**
   * 🔴 R7 / D108 — normal rotasyon: eski oturumun kapatılması (claim) + yenisinin açılması TEK transaction.
   * Arada hata/süreç ölümü → claim geri alınır, eski oturum açık kalır (cevap yolda kaybolursa tekrar denenebilir).
   * Claim'i başka istek az önce aldıysa (eşzamanlı yarış) grace yoluna düşer.
   */
  private async rotateSession(
    session: RefreshableSession,
    ip: string | undefined,
    device: string | null | undefined,
  ) {
    const issued = await this.prepareSession(
      session.userId,
      session.tokenFamily,
      session,
      ip,
      device,
    );
    const claimed = await this.prisma.$transaction(async (tx) => {
      const claim = await tx.session.updateMany({
        where: { id: session.id, revokedAt: null },
        data: { revokedAt: new Date() },
      });
      if (claim.count === 0) return false;
      await tx.session.create({ data: issued.data });
      return true;
    });
    if (!claimed) return this.refreshInGrace(session, ip, device);
    return { accessToken: issued.accessToken, refreshToken: issued.refreshToken };
  }

  /**
   * 🔴 R7 / D108 — grace içi (geçerli imza + oturum son 10 sn içinde kapanmış) refresh: reddetmek yerine AYNI
   * aileye bağlı yeni çocuk oturum açılır. Güvenlik bedeli kabul edildi: çalınmış token pencere içinde ek oturum
   * açabilir; pencere dışı reuse tespiti zayıflamaz. Aile ölüyse (çıkış/iptal grace içinde olduysa) oturum
   * DİRİLTİLMEZ: eski davranış (401, ek iptal yok). Canlılık kontrolü ve create aynı transaction'da.
   */
  private async refreshInGrace(
    session: RefreshableSession,
    ip: string | undefined,
    device: string | null | undefined,
  ) {
    const issued = await this.prepareSession(
      session.userId,
      session.tokenFamily,
      session,
      ip,
      device,
    );
    const created = await this.prisma.$transaction(async (tx) => {
      const alive = await tx.session.findFirst({
        where: { tokenFamily: session.tokenFamily, revokedAt: null },
        select: { id: true },
      });
      if (!alive) return false;
      await tx.session.create({ data: issued.data });
      return true;
    });
    if (!created) {
      throw new UnauthorizedException({
        message: 'Oturum az önce yenilendi, tekrar dene.',
        error: 'INVALID_REFRESH',
      });
    }
    this.logger.warn(
      `Refresh grace kullanımı: yeni çocuk oturum açıldı (userId=${session.userId}, family=${session.tokenFamily})`,
    );
    return { accessToken: issued.accessToken, refreshToken: issued.refreshToken };
  }

  async logout(sessionId: string, keepE2eeDevice = false) {
    const family = await this.familyOf(sessionId);
    const sessionOp = this.prisma.session.updateMany({
      where: family ? { tokenFamily: family, revokedAt: null } : { id: sessionId },
      data: { revokedAt: new Date() },
    });
    // R7 / C69: YALNIZ istemci açıkça `keepE2eeDevice=true` derse (yerel depoyu silmeyen mobil/masaüstü) cihaz
    // park edilir (oturum + park AYNI transaction). Varsayılan (tarayıcı, eski istemciler) bugünkü davranış:
    // cihaz iptal + KeyPackage silme + yayın. Diğer iptal noktaları her zaman iptal eder.
    if (keepE2eeDevice && family) {
      await this.prisma.$transaction([sessionOp, ...this.e2ee.parkOps(family)]);
      return;
    }
    await this.revokeWithDevices({ sessionId }, sessionOp);
  }

  /**
   * D108: grace çocuk oturumu aynı aileyi paylaşır → çıkış/oturum kapatma E2EE cihazını (aile bazlı) zaten
   * düşürür; aynı ailenin canlı kardeş oturumu açık KALMASIN diye aile bazlı kapatılır. Tek oturumlu
   * ailede davranış eskisiyle aynı (yalnız o oturum kapanır).
   */
  private async familyOf(sessionId: string): Promise<string | null> {
    const row = await this.prisma.session.findUnique({
      where: { id: sessionId },
      select: { tokenFamily: true },
    });
    return row?.tokenFamily ?? null;
  }

  async me(userId: string) {
    const user = await this.prisma.user.findUnique({ where: { id: userId, deletedAt: null } });
    if (!user) throw new UnauthorizedException('Kullanıcı bulunamadı.');
    // Savunma-derinliği: normalde ulaşılamaz (deleteAccount tüm session'ları revoke eder + login
    // silme talebini login'den ÖNCE temizler) — yine de silinmeye-işaretli hesap normal görünmesin.
    if (user.deletionRequestedAt) {
      throw new ForbiddenException({
        message: 'Hesap silme talebi bekliyor.',
        error: 'ACCOUNT_DELETION_PENDING',
      });
    }
    return await this.userDto(user);
  }

  // ── E-posta doğrulama (2A) ─────────────────────────────────────────────────

  async verifyEmail(rawToken: string) {
    const token = await this.consumeAuthToken(rawToken, AuthTokenType.EMAIL_VERIFICATION);
    const user = await this.prisma.user.findUnique({ where: { id: token.userId } });
    if (!user) throw new UnauthorizedException('Kullanıcı bulunamadı.');

    if (user.emailVerifiedAt !== null) {
      throw new ConflictException({
        message: 'E-posta adresi zaten doğrulanmış.',
        error: 'EMAIL_ALREADY_VERIFIED',
      });
    }

    const updated = await this.prisma.user.update({
      where: { id: user.id },
      data: { emailVerifiedAt: new Date() },
    });
    // Hediye DTO'dan önce: yanıttaki aiVideoAllowed yeni hakkı hemen yansıtsın.
    await this.grantWelcomeCreditsSafe(updated);
    return { user: await this.userDto(updated) };
  }

  /**
   * C86: e-posta İLK KEZ doğrulandığında (emailVerifiedAt null → dolu) çağrılır. Hediye hatası doğrulamayı
   * asla bozmaz: yutulur ve loglanır (kullanıcıya hata dönmez, admin elle verebilir).
   */
  private async grantWelcomeCreditsSafe(user: {
    id: string;
    isMinor: boolean;
    deletedAt: Date | null;
  }): Promise<void> {
    try {
      await grantWelcomeAiVideoCredits(this.prisma, this.config, user);
    } catch (err) {
      this.logger.warn(`Hoş geldin kredisi yazılamadı (user=${user.id}): ${String(err)}`);
    }
  }

  async resendVerification(userId: string) {
    const user = await this.prisma.user.findUnique({ where: { id: userId, deletedAt: null } });
    if (!user) throw new UnauthorizedException('Kullanıcı bulunamadı.');

    if (user.emailVerifiedAt !== null) {
      throw new ConflictException({
        message: 'E-posta adresi zaten doğrulanmış.',
        error: 'EMAIL_ALREADY_VERIFIED',
      });
    }

    const rawToken = await this.createAuthToken(
      userId,
      AuthTokenType.EMAIL_VERIFICATION,
      EMAIL_VERIFICATION_TTL_MS,
    );
    await this.emailService.sendVerificationEmail(user.email, rawToken);
    return null;
  }

  async forgotPassword(dto: ForgotPasswordDto) {
    const email = dto.email.toLowerCase().trim();
    const user = await this.prisma.user.findUnique({ where: { email, deletedAt: null } });

    if (user) {
      this.sendPasswordResetEmailSilent(user.id, user.email);
    }
    return null;
  }

  async resetPassword(dto: ResetPasswordDto) {
    const token = await this.consumeAuthToken(dto.token, AuthTokenType.PASSWORD_RESET);
    const newHash = await argon2.hash(dto.newPassword, ARGON2_OPTIONS);
    // C86: sıfırlama bağlantısı da e-postayı kanıtlar; hediye yalnız ilk doğrulamada.
    const before = await this.prisma.user.findUnique({
      where: { id: token.userId },
      select: { id: true, isMinor: true, deletedAt: true, emailVerifiedAt: true },
    });

    await this.revokeWithDevices(
      { userId: token.userId },
      this.prisma.user.update({
        where: { id: token.userId },
        data: { passwordHash: newHash, emailVerifiedAt: new Date() },
      }),
      this.prisma.session.updateMany({
        where: { userId: token.userId, revokedAt: null },
        data: { revokedAt: new Date() },
      }),
    );
    if (before && before.emailVerifiedAt === null) await this.grantWelcomeCreditsSafe(before);
    return null;
  }

  // ── 2FA ────────────────────────────────────────────────────────────────────

  async setup2fa(userId: string, dto: Setup2faDto) {
    const user = await this.prisma.user.findUnique({ where: { id: userId, deletedAt: null } });
    if (!user) throw new UnauthorizedException('Kullanıcı bulunamadı.');

    if (user.twoFactorEnabled) {
      throw new ConflictException({
        message: '2FA zaten etkin.',
        error: 'TWO_FACTOR_ALREADY_ENABLED',
      });
    }

    await this.verifyReauth(user, dto.currentPassword, dto.totpCode);

    const secret = totpGenerateSecret({ length: 20 });
    const appName = this.config.get<string>('totp.appName') ?? 'Kankaverse';
    const otpauthUrl = totpGenerateURI({
      label: user.email,
      issuer: appName,
      secret,
      ...TOTP_OPTS,
    });
    const qrDataUrl = await QRCode.toDataURL(otpauthUrl);

    const encKey = this.getTotpEncKey();
    const encryptedSecret = encryptSecret(secret, encKey);

    await this.prisma.user.update({
      where: { id: userId },
      data: { totpSecret: encryptedSecret },
    });

    return { otpauthUrl, qrDataUrl, secret };
  }

  async enable2fa(userId: string, dto: Enable2faDto) {
    const user = await this.prisma.user.findUnique({ where: { id: userId, deletedAt: null } });
    if (!user) throw new UnauthorizedException('Kullanıcı bulunamadı.');

    if (user.twoFactorEnabled) {
      throw new ConflictException({
        message: '2FA zaten etkin.',
        error: 'TWO_FACTOR_ALREADY_ENABLED',
      });
    }
    if (!user.totpSecret) {
      throw new BadRequestException({
        message: 'Önce 2FA kurulumunu tamamla.',
        error: 'TWO_FACTOR_NOT_ENABLED',
      });
    }

    const encKey = this.getTotpEncKey();
    const secret = decryptSecret(user.totpSecret, encKey);
    const valid = totpVerifySync({ token: dto.code, secret, ...TOTP_VERIFY_OPTS }).valid;

    if (!valid) {
      throw new BadRequestException({
        message: 'Geçersiz 2FA kodu.',
        error: 'INVALID_TWO_FACTOR_CODE',
      });
    }

    // Önceki kurtarma kodlarını temizle + yenilerini üret
    const codes = Array.from({ length: RECOVERY_CODE_COUNT }, () => generateRecoveryCode());
    const codeHashes = codes.map(hashRecoveryCode);

    await this.prisma.$transaction([
      this.prisma.recoveryCode.deleteMany({ where: { userId } }),
      ...codeHashes.map((codeHash) =>
        this.prisma.recoveryCode.create({ data: { userId, codeHash } }),
      ),
      this.prisma.user.update({ where: { id: userId }, data: { twoFactorEnabled: true } }),
    ]);

    return { codes };
  }

  async disable2fa(userId: string, dto: Disable2faDto) {
    const user = await this.prisma.user.findUnique({ where: { id: userId, deletedAt: null } });
    if (!user) throw new UnauthorizedException('Kullanıcı bulunamadı.');

    if (!user.twoFactorEnabled) {
      throw new ConflictException({
        message: '2FA zaten kapalı.',
        error: 'TWO_FACTOR_NOT_ENABLED',
      });
    }

    await this.verifyReauth(user, dto.currentPassword, dto.totpCode);

    await this.prisma.$transaction([
      this.prisma.recoveryCode.deleteMany({ where: { userId } }),
      this.prisma.user.update({
        where: { id: userId },
        data: { twoFactorEnabled: false, totpSecret: null },
      }),
    ]);

    this.logger.log(`2FA devre dışı bırakıldı (kullanıcı: ${userId})`);
    return null;
  }

  // ── Oturumlar ──────────────────────────────────────────────────────────────

  async getSessions(userId: string, currentSessionId: string) {
    const sessions = await this.prisma.session.findMany({
      where: { userId, revokedAt: null },
      orderBy: { lastActiveAt: 'desc' },
    });

    return sessions.map((s) => ({
      id: s.id,
      device: s.device,
      ip: s.ip,
      lastActiveAt: s.lastActiveAt.toISOString(),
      createdAt: s.createdAt.toISOString(),
      current: s.id === currentSessionId,
    }));
  }

  async revokeSession(userId: string, sessionId: string) {
    const session = await this.prisma.session.findFirst({
      where: { id: sessionId, userId, revokedAt: null },
    });

    if (!session) {
      throw new NotFoundException({ message: 'Oturum bulunamadı.', error: 'SESSION_NOT_FOUND' });
    }

    await this.revokeWithDevices(
      { families: [session.tokenFamily] },
      this.prisma.session.updateMany({
        where: { tokenFamily: session.tokenFamily, revokedAt: null },
        data: { revokedAt: new Date() },
      }),
    );
    return null;
  }

  async revokeOtherSessions(userId: string, currentSessionId: string) {
    await this.revokeWithDevices(
      { userId, exceptSessionId: currentSessionId },
      this.prisma.session.updateMany({
        where: { userId, revokedAt: null, id: { not: currentSessionId } },
        data: { revokedAt: new Date() },
      }),
    );
    return null;
  }

  // ── Şifre / E-posta değişimi ───────────────────────────────────────────────

  async changePassword(userId: string, sessionId: string, dto: ChangePasswordDto) {
    const user = await this.prisma.user.findUnique({ where: { id: userId, deletedAt: null } });
    if (!user) throw new UnauthorizedException('Kullanıcı bulunamadı.');

    await this.verifyReauth(user, dto.currentPassword, dto.totpCode);

    const newHash = await argon2.hash(dto.newPassword, ARGON2_OPTIONS);

    await this.revokeWithDevices(
      { userId, exceptSessionId: sessionId },
      this.prisma.user.update({ where: { id: userId }, data: { passwordHash: newHash } }),
      // Mevcut oturum korunur, diğerleri düşer
      this.prisma.session.updateMany({
        where: { userId, revokedAt: null, id: { not: sessionId } },
        data: { revokedAt: new Date() },
      }),
    );
    return null;
  }

  /**
   * R7 — Kullanıcı adı değiştir. Kimlik değişimi → re-auth (mevcut şifre + opsiyonel TOTP).
   * Benzersizlik DB unique ile zorlanır; aynı ad/değişmemiş → 400. Anlık (token onayı yok),
   * e-posta gibi geri-al akışı GEREKMEZ (kullanıcı adı gizli/güvenlik-kritik tanımlayıcı değil).
   */
  async changeUsername(userId: string, dto: ChangeUsernameDto) {
    const user = await this.prisma.user.findUnique({ where: { id: userId, deletedAt: null } });
    if (!user) throw new UnauthorizedException('Kullanıcı bulunamadı.');

    await this.verifyReauth(user, dto.currentPassword, dto.totpCode);

    const newUsername = dto.newUsername.trim();
    if (newUsername === user.username) {
      throw new BadRequestException({
        message: 'Yeni kullanıcı adı mevcut adınızla aynı.',
        error: 'USERNAME_UNCHANGED',
      });
    }
    const taken = await this.prisma.user.findUnique({ where: { username: newUsername } });
    if (taken) {
      throw new ConflictException({
        message: 'Bu kullanıcı adı zaten kullanımda.',
        error: 'USERNAME_TAKEN',
      });
    }

    const updated = await this.prisma.user.update({
      where: { id: userId },
      data: { username: newUsername },
    });
    return { user: await this.userDto(updated) };
  }

  async changeEmail(userId: string, dto: ChangeEmailDto) {
    const user = await this.prisma.user.findUnique({ where: { id: userId, deletedAt: null } });
    if (!user) throw new UnauthorizedException('Kullanıcı bulunamadı.');

    await this.verifyReauth(user, dto.currentPassword, dto.totpCode);

    const newEmail = dto.newEmail.toLowerCase().trim();
    const taken = await this.prisma.user.findUnique({ where: { email: newEmail } });
    if (taken) {
      throw new ConflictException({
        message: 'Bu e-posta adresi zaten kullanımda.',
        error: 'EMAIL_TAKEN',
      });
    }

    // Yeni adrese doğrulama + eski adrese geri-al tokenleri oluştur (fire-and-forget)
    this.sendEmailChangeTokensSilent(userId, user.email, newEmail);
    return null;
  }

  async confirmEmailChange(rawToken: string) {
    const token = await this.consumeAuthToken(rawToken, AuthTokenType.EMAIL_CHANGE);

    if (!token.payload) {
      throw new BadRequestException({ message: 'Geçersiz token.', error: 'INVALID_TOKEN' });
    }

    const taken = await this.prisma.user.findFirst({
      where: { email: token.payload, id: { not: token.userId } },
    });
    if (taken) {
      throw new ConflictException({
        message: 'Bu e-posta adresi artık kullanımda.',
        error: 'EMAIL_TAKEN',
      });
    }

    const before = await this.prisma.user.findUnique({
      where: { id: token.userId },
      select: { emailVerifiedAt: true },
    });
    const updated = await this.prisma.user.update({
      where: { id: token.userId },
      data: { email: token.payload, emailVerifiedAt: new Date() },
    });
    // C86: doğrulanmamış hesap yeni adresini doğrularsa bu da ilk doğrulamadır.
    if (before && before.emailVerifiedAt === null) await this.grantWelcomeCreditsSafe(updated);
    return { user: await this.userDto(updated) };
  }

  async undoEmailChange(rawToken: string) {
    const token = await this.consumeAuthToken(rawToken, AuthTokenType.EMAIL_CHANGE_UNDO);

    if (!token.payload) {
      throw new BadRequestException({ message: 'Geçersiz token.', error: 'INVALID_TOKEN' });
    }

    await this.revokeWithDevices(
      { userId: token.userId },
      this.prisma.user.update({
        where: { id: token.userId },
        data: { email: token.payload },
      }),
      // Ele geçirme senaryosuna karşı tüm oturumları düşür
      this.prisma.session.updateMany({
        where: { userId: token.userId, revokedAt: null },
        data: { revokedAt: new Date() },
      }),
      // Bekleyen EMAIL_CHANGE tokenını da iptal et
      this.prisma.authToken.updateMany({
        where: { userId: token.userId, type: AuthTokenType.EMAIL_CHANGE, usedAt: null },
        data: { usedAt: new Date() },
      }),
    );
    return null;
  }

  // ── Hesap silme (gated) ────────────────────────────────────────────────────

  async deleteAccount(userId: string, dto: DeleteAccountDto) {
    const user = await this.prisma.user.findUnique({ where: { id: userId, deletedAt: null } });
    if (!user) throw new UnauthorizedException('Kullanıcı bulunamadı.');

    await this.verifyReauth(user, dto.currentPassword, dto.totpCode);

    await this.revokeWithDevices(
      { userId },
      this.prisma.user.update({
        where: { id: userId },
        // C31f: son oynanan oyunlar 30 günlük bekleme beklenmeden HEMEN silinir ve ayar kapanır
        // (gizlilik metni "hesabını silersen geçmişin hemen silinir" diyor; ayar kapalıyken yazım da durur).
        data: { deletionRequestedAt: new Date(), showRecentActivity: false },
      }),
      this.prisma.recentGame.deleteMany({ where: { userId } }),
      this.prisma.session.updateMany({
        where: { userId, revokedAt: null },
        data: { revokedAt: new Date() },
      }),
    );
    return null;
  }

  // ── Private helpers ────────────────────────────────────────────────────────

  /** Tam giriş tamamlandığında bekleyen hesap silme talebini iptal eder (brief §8: giriş = iptal). */
  private async cancelPendingDeletionOnLogin(user: User): Promise<void> {
    if (user.deletionRequestedAt !== null) {
      await this.prisma.user.update({
        where: { id: user.id },
        data: { deletionRequestedAt: null },
      });
      this.logger.log(`Hesap silme talebi login ile iptal edildi (kullanıcı: ${user.id})`);
    }
  }

  /** Hassas işlem reauth'u (şifre + 2FA varsa TOTP). E5a yedek sıfırla/sil de BUNU kullanır; ikinci kopya YOK. */
  async verifyReauth(user: User, password: string, totpCode?: string): Promise<void> {
    const valid = await argon2.verify(user.passwordHash, password);
    if (!valid) {
      throw new UnauthorizedException({ message: 'Şifre hatalı.', error: 'INVALID_CREDENTIALS' });
    }

    if (user.twoFactorEnabled) {
      if (!totpCode) {
        throw new UnauthorizedException({
          message: '2FA kodu gerekli.',
          error: 'INVALID_CREDENTIALS',
        });
      }
      const encKey = this.getTotpEncKey();
      const secret = decryptSecret(user.totpSecret!, encKey);
      const valid2fa = totpVerifySync({ token: totpCode, secret, ...TOTP_VERIFY_OPTS }).valid;
      if (!valid2fa) {
        throw new UnauthorizedException({
          message: 'Geçersiz 2FA kodu.',
          error: 'INVALID_CREDENTIALS',
        });
      }
    }
  }

  private async verifyTotpOrRecoveryCode(user: User, code: string): Promise<boolean> {
    // Kurtarma kodu formatı: XXXX-XXXX-XXXX-XXXX (dashes içerir veya 16 harf)
    const isRecoveryFormat =
      /^[A-Z2-7]{4}-[A-Z2-7]{4}-[A-Z2-7]{4}-[A-Z2-7]{4}$/i.test(code) ||
      /^[A-Z2-7]{16}$/i.test(code);

    if (!isRecoveryFormat && user.totpSecret) {
      const encKey = this.getTotpEncKey();
      const secret = decryptSecret(user.totpSecret, encKey);
      if (totpVerifySync({ token: code, secret, ...TOTP_VERIFY_OPTS }).valid) return true;
    }

    // Kurtarma kodu dene
    const hash = hashRecoveryCode(code);
    const rc = await this.prisma.recoveryCode.findFirst({
      where: { userId: user.id, codeHash: hash, usedAt: null },
    });
    if (!rc) return false;

    // Atomik tek-kullanım
    const claim = await this.prisma.recoveryCode.updateMany({
      where: { id: rc.id, usedAt: null },
      data: { usedAt: new Date() },
    });
    return claim.count > 0;
  }

  private getTotpEncKey(): string {
    const key = this.config.get<string>('totp.encKey');
    if (!key) throw new Error('TOTP_ENC_KEY tanımlı değil — 2FA kullanılamaz.');
    return key;
  }

  async createAuthToken(
    userId: string,
    type: AuthTokenType,
    ttlMs: number,
    payload?: string,
  ): Promise<string> {
    const { raw, hash } = generateAuthToken();
    const expiresAt = new Date(Date.now() + ttlMs);

    await this.prisma.authToken.updateMany({
      where: { userId, type, usedAt: null },
      data: { usedAt: new Date() },
    });

    await this.prisma.authToken.create({
      data: { userId, type, tokenHash: hash, expiresAt, payload },
    });

    return raw;
  }

  private async consumeAuthToken(rawToken: string, type: AuthTokenType) {
    const hash = hashAuthToken(rawToken);
    const token = await this.prisma.authToken.findFirst({ where: { tokenHash: hash, type } });

    if (!token || token.usedAt !== null || token.expiresAt < new Date()) {
      throw new BadRequestException({
        message: 'Geçersiz veya süresi dolmuş bağlantı.',
        error: 'INVALID_TOKEN',
      });
    }

    const claim = await this.prisma.authToken.updateMany({
      where: { id: token.id, usedAt: null },
      data: { usedAt: new Date() },
    });
    if (claim.count === 0) {
      throw new BadRequestException({
        message: 'Geçersiz veya süresi dolmuş bağlantı.',
        error: 'INVALID_TOKEN',
      });
    }

    return token;
  }

  private async createSession(
    userId: string,
    ip?: string,
    existingFamily?: string,
    userEmail?: string,
    clientType?: 'mobile' | null,
    device?: string | null,
  ) {
    // Yeni cihaz tespiti: kullanıcının ilk oturumu değilse ve bu IP daha önce görülmemişse bildir
    if (ip && userEmail) {
      const existingSessions = await this.prisma.session.findMany({
        where: { userId, revokedAt: null },
        select: { ip: true },
      });
      const isKnownIp = existingSessions.some((s) => s.ip === ip);
      if (existingSessions.length > 0 && !isKnownIp) {
        this.emailService.sendNewDeviceEmail(userEmail, ip).catch((err) => {
          this.logger.error(`Yeni cihaz bildirimi gönderilemedi: ${String(err)}`);
        });
      }
    }

    const issued = await this.prepareSession(
      userId,
      existingFamily ?? randomUUID(),
      { clientType: clientType ?? null },
      ip,
      device,
    );
    await this.prisma.session.create({ data: issued.data });
    return { accessToken: issued.accessToken, refreshToken: issued.refreshToken };
  }

  /** Token çiftini imzalar + Session satırını hazırlar; DB'ye YAZMAZ (çağıran tx içinde yazabilsin). */
  private async prepareSession(
    userId: string,
    family: string,
    prev: { clientType: string | null; device?: string | null },
    ip?: string,
    device?: string | null,
  ) {
    const sessionId = randomUUID();

    const accessToken = this.jwtService.sign(
      { sub: userId, sessionId },
      { secret: this.config.get<string>('jwt.accessSecret'), expiresIn: '15m' },
    );

    const refreshToken = this.jwtService.sign(
      { sub: userId, sessionId, family },
      { secret: this.config.get<string>('jwt.refreshSecret'), expiresIn: '30d' },
    );

    const refreshTokenHash = await argon2.hash(refreshToken, ARGON2_OPTIONS);

    const data: Prisma.SessionUncheckedCreateInput = {
      id: sessionId,
      userId,
      refreshTokenHash,
      tokenFamily: family,
      ip,
      clientType: prev.clientType ?? null,
      device: prev.device ?? device ?? null,
      lastActiveAt: new Date(),
    };
    return { accessToken, refreshToken, data };
  }

  private sendVerificationEmailSilent(userId: string, email: string): void {
    this.createAuthToken(userId, AuthTokenType.EMAIL_VERIFICATION, EMAIL_VERIFICATION_TTL_MS)
      .then((rawToken) => this.emailService.sendVerificationEmail(email, rawToken))
      .catch((err) => {
        this.logger.error(
          `Doğrulama e-postası gönderilemedi (kullanıcı: ${userId}): ${String(err)}`,
        );
      });
  }

  private sendPasswordResetEmailSilent(userId: string, email: string): void {
    this.createAuthToken(userId, AuthTokenType.PASSWORD_RESET, PASSWORD_RESET_TTL_MS)
      .then((rawToken) => this.emailService.sendPasswordResetEmail(email, rawToken))
      .catch((err) => {
        this.logger.error(
          `Şifre sıfırlama e-postası gönderilemedi (kullanıcı: ${userId}): ${String(err)}`,
        );
      });
  }

  private sendEmailChangeTokensSilent(userId: string, oldEmail: string, newEmail: string): void {
    Promise.all([
      this.createAuthToken(userId, AuthTokenType.EMAIL_CHANGE, EMAIL_CHANGE_TTL_MS, newEmail),
      this.createAuthToken(userId, AuthTokenType.EMAIL_CHANGE_UNDO, EMAIL_CHANGE_TTL_MS, oldEmail),
    ])
      .then(([changeToken, undoToken]) =>
        Promise.all([
          this.emailService.sendEmailChangeVerification(newEmail, changeToken),
          this.emailService.sendEmailChangeUndo(oldEmail, undoToken),
        ]),
      )
      .catch((err) => {
        this.logger.error(
          `E-posta değişim tokenleri gönderilemedi (kullanıcı: ${userId}): ${String(err)}`,
        );
      });
  }
}
