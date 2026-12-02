import {
  previewFromAttachments,
  type PreviewAttachment,
} from '../../common/utils/attachment-preview.util';

/** DM listesi son mesaj satırı: liste sorgularının `include`'u bu şekli verir. */
export interface LastMessageRow {
  id: string;
  channelId: string;
  content: string;
  replyToId: string | null;
  encrypted: boolean;
  deletedAt: Date | null;
  createdAt: Date;
  author: { id: string; username: string; avatarUrl: string | null };
  attachments: PreviewAttachment[];
}

/**
 * DM/grup DM listesinin `lastMessage` alanı. Üç ayrı yerde aynen yazılıyordu (1-1 liste, grup
 * liste, tek kanal DTO'su); C84 dördüncü dalı (silinmiş) getirince tek yere çıktı.
 *
 * C84 §1.1: silinmiş son mesaj önizleme metni taşımaz; `deleted: true` gelir, istemci
 * "Bu mesaj silindi" yazar. `encrypted` verilmez ki istemci çözmeye kalkmasın.
 */
export function toLastMessageDto(m: LastMessageRow | null) {
  if (!m) return null;
  const author = { id: m.author.id, username: m.author.username, avatarUrl: m.author.avatarUrl };
  const createdAt = m.createdAt.toISOString();
  if (m.deletedAt) {
    return {
      id: m.id,
      channelId: m.channelId,
      content: '',
      replyToId: null,
      deleted: true as const,
      author,
      createdAt,
    };
  }
  return {
    id: m.id,
    channelId: m.channelId,
    content: previewFromAttachments(m.content, m.attachments),
    replyToId: m.replyToId,
    ...(m.encrypted ? { encrypted: true as const } : {}),
    author,
    createdAt,
  };
}
