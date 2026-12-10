import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  SetMetadata,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../../prisma/prisma.service';
import { AuthenticatedRequest } from '../../common/types/request-user';
import { canSeeAiVideo, canUseAiVideo } from './ai-video-access';

/** C33 ek: işaretli uç kilitli tanıtım gören yetişkine de açılır (yalnız `options`; para harcamaz, Pika'yı çağırmaz). */
export const AI_VIDEO_PREVIEW_OK = 'aiVideoPreviewOk';
export const AiVideoPreviewOk = () => SetMetadata(AI_VIDEO_PREVIEW_OK, true);

/**
 * C44: işaretli uç hak (grant) istemez; yalnız oturum + e-posta + reşit olma (ya da istisna) + bayrak (`canSeeAiVideo`).
 * Yalnız kullanıcının KENDİ ürettiklerine dokunan, para harcamayan uçlar işaretlenir (liste/oku/ek/sil);
 * sahiplik serviste zorunlu. Varsayılan KATI: işaretsiz uç hak ister (yeni uç kendiliğinden açılmaz).
 */
export const AI_VIDEO_OWN_DATA = 'aiVideoOwnData';
export const AiVideoOwnData = () => SetMetadata(AI_VIDEO_OWN_DATA, true);

/** Guard'ın isteğe bıraktığı bayrak: kullanıcı gerçekten `canUseAiVideo` mi (tutar alanlarını sıfırlamak için). */
export type AiVideoRequest = AuthenticatedRequest & {
  aiVideoAllowed?: boolean;
  /** Minör (yalnız istisnayla buraya gelir): görsel/video girdisi yok, yalnız metin + ses. */
  aiVideoMinor?: boolean;
};

/**
 * AiVideoAccessGuard (R7 — insan incelemesi zorunlu). JwtAuthGuard + VerifiedEmailGuard sonrası.
 * Kapı mantığı `canUseAiVideo`'da; burada yalnız isMinor'u DB'den okuyup uygular (JWT kullanıcısında yok).
 * Jenerik 403: yüzeyin varlığını sızdırma (PlatformAdminGuard deseni).
 */
@Injectable()
export class AiVideoAccessGuard implements CanActivate {
  constructor(
    private config: ConfigService,
    private prisma: PrismaService,
    private reflector: Reflector,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<AiVideoRequest>();
    const reqUser = req.user;
    const user = reqUser
      ? await this.prisma.user.findUnique({
          where: { id: reqUser.id },
          select: { id: true, isMinor: true, birthDate: true },
        })
      : null;
    const ownData = this.reflector.get<boolean>(AI_VIDEO_OWN_DATA, context.getHandler()) === true;
    if (ownData) {
      if (!user || !(await canSeeAiVideo(this.config, this.prisma, user))) {
        throw new ForbiddenException({ message: 'Yetersiz yetki.', error: 'FORBIDDEN' });
      }
      return true;
    }
    const allowed = !!user && (await canUseAiVideo(this.config, this.prisma, user));
    const previewOk =
      !!user &&
      this.reflector.get<boolean>(AI_VIDEO_PREVIEW_OK, context.getHandler()) === true &&
      (await canSeeAiVideo(this.config, this.prisma, user));
    if (!user || (!allowed && !previewOk)) {
      throw new ForbiddenException({ message: 'Yetersiz yetki.', error: 'FORBIDDEN' });
    }
    req.aiVideoAllowed = allowed;
    req.aiVideoMinor = user.isMinor;
    return true;
  }
}
