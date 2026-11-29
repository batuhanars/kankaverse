import { useCallback, useRef, useState } from 'react';
import { Alert } from 'react-native';
import * as FileSystem from 'expo-file-system/legacy';
import * as MediaLibrary from 'expo-media-library';
import { attachmentsApi } from '@/api/attachments';
import { extractErrorMessage } from '@/api/errors';
import { t } from '@/i18n';

/** Kaydedilecek ekin görüntüleyiciye taşınan asgari bilgisi (`AttachmentDto`nun alt kümesi). */
export interface SaveTarget {
  id: string;
  filename: string;
  contentType: string;
}

const EXT_BY_TYPE: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'video/mp4': 'mp4',
  'video/webm': 'webm',
  'video/quicktime': 'mov',
};

/** Önbellek dosyasının uzantısı: MIME türü otorite (galeri türü uzantıdan çıkarır), yoksa dosya adından. */
function extensionFor(target: SaveTarget): string {
  const byType = EXT_BY_TYPE[target.contentType.toLowerCase()];
  if (byType) return byType;
  const match = /\.([a-z0-9]{1,5})$/i.exec(target.filename);
  return match ? match[1].toLowerCase() : 'bin';
}

/**
 * Sprint C15 §3 — adresi çözülen medyayı galeriye kaydet (çekirdek; C14d'de ortaklaştırıldı).
 *
 * Akış: izin (yalnız yazma) → TAZE adres → önbelleğe indir → `saveToLibraryAsync` → önbellek dosyasını sil.
 * `saving` bayrağı çift tetiklemeyi engeller (state gecikmeli olduğu için ref ile de korunur).
 * Dönüş: kaydedildi mi (çağıran, kaydın başarısına bağlı akış kurabilsin diye).
 */
export function useGalleryDownload() {
  const [saving, setSaving] = useState(false);
  const busyRef = useRef(false);

  const run = useCallback(async (resolveUrl: () => Promise<string>, cacheName: string): Promise<boolean> => {
    if (busyRef.current) return false;
    busyRef.current = true;
    setSaving(true);
    let localUri: string | null = null;
    try {
      const permission = await MediaLibrary.requestPermissionsAsync(true);
      if (!permission.granted) {
        Alert.alert(t('mobile.media.permissionDenied'));
        return false;
      }
      const url = await resolveUrl();
      localUri = cachePath(cacheName);
      await downloadToLibrary(url, localUri);
      Alert.alert(t('mobile.media.saved'));
      return true;
    } catch (e) {
      // Sunucu reddi (ATTACHMENT_BLOCKED vb.) Türkçe mesajıyla gelir; diğer hatalar genel metin.
      const message = extractErrorMessage(e);
      Alert.alert(message && message !== t('common.error') ? message : t('mobile.media.saveFailed'));
      return false;
    } finally {
      if (localUri) await FileSystem.deleteAsync(localUri, { idempotent: true }).catch(() => {});
      busyRef.current = false;
      setSaving(false);
    }
  }, []);

  return { run, saving };
}

/** Galeriye kaydedilebilen ek: görsel ya da video (galeri ses/belge tutmaz). */
export const isGalleryMedia = (contentType: string) =>
  contentType.startsWith('image/') || contentType.startsWith('video/');

function cachePath(cacheName: string): string {
  const dir = FileSystem.cacheDirectory;
  if (!dir) throw new Error('no cache dir');
  return `${dir}${cacheName}`;
}

/** Adresi önbelleğe indirir ve galeriye yazar; önbellek dosyasını çağıran siler. */
async function downloadToLibrary(url: string, dest: string): Promise<void> {
  const result = await FileSystem.downloadAsync(url, dest);
  if (result.status < 200 || result.status >= 300) throw new Error(`download ${result.status}`);
  await MediaLibrary.saveToLibraryAsync(dest);
}

/**
 * 2026-11-29: seçim modundan (tek ya da çok mesaj) ekleri galeriye kaydet. İzin bir kez istenir, ekler sırayla iner
 * (her biri taze adresle, kapılar sunucuda); sonuç tek bildirimle söylenir. Çağıran yalnız galeri medyasını verir.
 */
export function useSaveManyToGallery() {
  const busyRef = useRef(false);

  return useCallback(async (targets: SaveTarget[]) => {
    if (busyRef.current || targets.length === 0) return;
    busyRef.current = true;
    try {
      const permission = await MediaLibrary.requestPermissionsAsync(true);
      if (!permission.granted) {
        Alert.alert(t('mobile.media.permissionDenied'));
        return;
      }
      let saved = 0;
      for (const target of targets) {
        let dest: string | null = null;
        try {
          dest = cachePath(`kv-save-${target.id}.${extensionFor(target)}`);
          await downloadToLibrary((await attachmentsApi.getUrl(target.id)).url, dest);
          saved++;
        } catch {
          // Tek ekin hatası diğerlerini durdurmaz; sonuç sayıyla söylenir.
        } finally {
          if (dest) await FileSystem.deleteAsync(dest, { idempotent: true }).catch(() => {});
        }
      }
      if (targets.length === 1) Alert.alert(t(saved ? 'mobile.media.saved' : 'mobile.media.saveFailed'));
      else if (saved === targets.length) Alert.alert(t('select.savedCount', { n: saved }));
      else Alert.alert(t('select.savedPartial', { n: saved, total: targets.length }));
    } finally {
      busyRef.current = false;
    }
  }, []);
}

/**
 * Sohbet ekini galeriye kaydet. Adres her kayıtta `GET /attachments/:id`'den yeniden alınır: presigned GET
 * 300 sn ömürlü, görüntüleyici saatlerce açık kalabilir; ayrıca erişim ve tarama kapısı sunucuda ikinci
 * kez doğrulanır.
 */
export function useSaveToGallery(target: SaveTarget | undefined) {
  const { run, saving } = useGalleryDownload();

  const save = useCallback(async () => {
    if (!target) return;
    await run(
      async () => (await attachmentsApi.getUrl(target.id)).url,
      `kv-save-${target.id}.${extensionFor(target)}`,
    );
  }, [target, run]);

  return { save, saving };
}
