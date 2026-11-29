/** Önizleme için gereken ek alanları. filename/waveform yalnız ses ekinde sesli mesajı ses dosyasından ayırır. */
export interface PreviewAttachment {
  contentType: string;
  filename?: string | null;
  waveform?: string | null;
}

/**
 * Sesli mesaj mı, yüklenen ses dosyası mı? Sesli mesaj dalga formu taşır ve adı `sesli-mesaj-` ile başlar
 * (dalgasız ilk M6b kayıtları için ad). İstemcilerdeki kural (web `attachmentType.ts`, mobil `attachmentUpload.ts`)
 * ile aynı; biri değişirse üçü birlikte değişir.
 */
export function isVoiceNote(a: PreviewAttachment): boolean {
  return (
    a.contentType.startsWith('audio/') &&
    (!!a.waveform || (a.filename ?? '').startsWith('sesli-mesaj-'))
  );
}

/**
 * Ek-yalnız mesajın önizleme metni (DM push gövdesi, DM listesi önizlemesi).
 * İçerik doluysa AYNEN döner; boşsa eklerden üretilir. Öncelik: sesli mesaj > video > görsel > ses dosyası > dosya.
 * Ek de yoksa boş string.
 */
export function previewFromAttachments(
  content: string | null | undefined,
  attachments: ReadonlyArray<PreviewAttachment> | null | undefined,
): string {
  if (content && content.trim().length > 0) return content;
  if (!attachments || attachments.length === 0) return '';
  if (attachments.some(isVoiceNote)) return '🎤 Sesli mesaj';
  if (attachments.some((a) => a.contentType.startsWith('video/'))) return '🎥 Video';
  if (attachments.some((a) => a.contentType.startsWith('image/'))) return '📷 Görsel';
  if (attachments.some((a) => a.contentType.startsWith('audio/'))) return '🎵 Ses dosyası';
  return '📎 Dosya';
}
