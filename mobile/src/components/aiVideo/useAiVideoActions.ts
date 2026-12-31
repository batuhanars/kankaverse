import { useRef, useState } from 'react';
import * as FileSystem from 'expo-file-system/legacy';
import { getVideoMetaData } from 'react-native-compressor';
import { aiVideoApi, type AiVideoDto } from '@/api/aiVideo';
import { sendMessage } from '@/stores/e2ee';
import { t } from '@/i18n';
import type { PickedProfileMedia } from '@/utils/animatedMedia';
import { useGalleryDownload } from '../message/useSaveToGallery';
import { aiVideoFailText } from './aiVideoErrors';

/** Presigned adres 15 dk; 10 dk sonra satırı tazele (web ile aynı). */
const STALE_MS = 10 * 60 * 1000;

/** Süren eylem; önizleme düğmesi ve hedef seçici buna göre döner ve metnini değiştirir (web ile aynı). */
export type AiVideoPhase = 'saving' | 'sending' | 'preparing';

type UsedVideo = Extract<PickedProfileMedia, { kind: 'video' }>;

interface Options {
  mode: 'chat' | 'media' | 'view';
  setBusy: (busy: boolean) => void;
  setError: (message: string) => void;
  /** chat: oluşturulan bekleyen ekin kimliği; çağıran mevcut mesaj gönderme yoluna verir. */
  onSend: (attachmentId: string) => void;
  /** media: indirilen videonun yerel hâli; çağıran mevcut hareketli kesit akışına verir. */
  onUse: (media: UsedVideo) => void;
}

/** 16:9 varsayımı yalnız meta veri okunamazsa yedek (çözünürlük "720p" gibi yüksekliği söyler). */
function fallbackSize(resolution: string): { width: number; height: number } {
  const height = parseInt(resolution, 10) || 720;
  return { width: Math.round((height * 16) / 9), height };
}

async function downloadForClip(row: AiVideoDto): Promise<UsedVideo> {
  const dir = FileSystem.cacheDirectory;
  if (!dir || !row.videoUrl) throw new Error('no source');
  const dest = `${dir}kv-ai-use-${row.id}.mp4`;
  const res = await FileSystem.downloadAsync(row.videoUrl, dest);
  if (res.status < 200 || res.status >= 300) throw new Error(`download ${res.status}`);
  const info = await FileSystem.getInfoAsync(dest);
  const size = info.exists && 'size' in info ? info.size : 0;
  const meta = await getVideoMetaData(dest).catch(() => null);
  const fb = fallbackSize(row.resolution);
  return {
    kind: 'video',
    uri: dest,
    contentType: 'video/mp4',
    size,
    // Süre sunucudan bilinir; kesit paneli gerçek süreyi oynatıcıdan zaten günceller.
    durationMs: row.durationS * 1000,
    width: meta?.width || fb.width,
    height: meta?.height || fb.height,
  };
}

/**
 * Sprint C14d: önizlenen satırın eylemleri. Eylemden hemen önce önizleme 10 dk'dan eskiyse satır sunucudan
 * tazelenir (presigned adresler). Galeri: C15'in ortak indirme kancası (`useGalleryDownload`), izin reddi
 * mevcut davranışla ("Galeriye kaydetmek için izin gerekiyor").
 */
export function useAiVideoActions({ mode, setBusy, setError, onSend, onUse }: Options) {
  const [row, setRow] = useState<AiVideoDto | null>(null);
  const openedAt = useRef(0);
  const gallery = useGalleryDownload();
  const [phase, setPhase] = useState<AiVideoPhase | null>(null);
  const running = useRef(false);

  /** Eylemi adıyla çalıştırır; biri sürerken ikincisi başlamaz (yavaş ağda çift gönderim olmaz). */
  async function withPhase(first: AiVideoPhase, run: () => Promise<void>) {
    if (running.current) return;
    running.current = true;
    setBusy(true);
    setPhase(first);
    try {
      await run();
    } finally {
      running.current = false;
      setBusy(false);
      setPhase(null);
    }
  }

  function show(next: AiVideoDto | null) {
    setRow(next);
    openedAt.current = Date.now();
  }

  /** Tamamlanan satırı sunucudan çekip önizler (adresler taze); olmazsa eldeki satır yedek. */
  async function showFresh(base: AiVideoDto) {
    try {
      show(await aiVideoApi.get(base.id));
    } catch {
      show(base);
    }
  }

  async function currentRow(): Promise<AiVideoDto | null> {
    if (!row) return null;
    if (Date.now() - openedAt.current < STALE_MS) return row;
    try {
      const fresh = await aiVideoApi.get(row.id);
      show(fresh);
      return fresh;
    } catch {
      return row;
    }
  }

  const saveRow = (r: AiVideoDto) =>
    r.downloadUrl ? gallery.run(async () => r.downloadUrl!, `kv-ai-${r.id}.mp4`) : Promise.resolve(false);

  function save() {
    return withPhase('saving', async () => {
      const r = await currentRow();
      if (r) await saveRow(r);
    });
  }

  async function primary() {
    if (mode === 'view') return; // C49 R1: view'da birincil düğme hedef seçiciyi açar (SheetBody), gönderim `sendTo`
    setError('');
    await withPhase(mode === 'media' ? 'preparing' : 'saving', async () => {
      try {
        const r = await currentRow();
        if (!r) return;
        if (mode === 'media') {
          onUse(await downloadForClip(r));
          return;
        }
        const { attachmentId } = await aiVideoApi.createAttachment(r.id);
        await saveRow(r); // galeri kaydı gönderimi engellemez (izin reddi ya da hata olsa da ek gider)
        onSend(attachmentId); // buradan sonrası mesaj kutusunun kendi "gönderiliyor" durumu
      } catch (e) {
        setError(mode === 'media' ? t('aiVideo.errors.download') : aiVideoFailText(e));
      }
    });
  }

  /**
   * C49 R1: view kipinde seçilen hedefe gönderim. Chat kipiyle aynı iki adım (ek oluştur + galeriye kaydet),
   * sonra mesaj gönderme çağrısı hedef kanal kimliğiyle (`sendMessage` (şifreli DM'de şifreler), yeni uç yok).
   * Başarıda `onSent`, hatada `onFail(metin)`.
   */
  function sendTo(channelId: string, onSent: () => void, onFail: (message: string) => void) {
    return withPhase('saving', async () => {
      try {
        const r = await currentRow();
        if (!r) return;
        const { attachmentId } = await aiVideoApi.createAttachment(r.id);
        await saveRow(r);
        setPhase('sending');
        await sendMessage(channelId, '', undefined, [attachmentId]);
        onSent();
      } catch (e) {
        onFail(aiVideoFailText(e));
      }
    });
  }

  return { row, show, showFresh, save, primary, sendTo, phase };
}
