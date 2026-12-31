import { useCallback, useRef } from 'react';
import { Alert } from 'react-native';
import * as FileSystem from 'expo-file-system/legacy';
import * as MediaLibrary from 'expo-media-library';
import { attachmentsApi } from '@/api/attachments';
import { t } from '@/i18n';
import { withProgress } from '@/utils/withProgress';
import { cachePath, downloadToLibrary, type SaveTarget } from './useSaveToGallery';

/**
 * 2026-11-29: seçim modundan (tek ya da çok mesaj) TÜM ekleri cihaza kaydet. Yer türe göre:
 * - görsel/video → galeri; ses (mp3/m4a/aac/wav/ogg) → Music klasörü (ikisi de MediaStore, `saveToLibraryAsync`)
 * - geri kalan (belge, arşiv, webm ses) → Android klasör seçicisi (SAF), işlem başına bir kez sorulur.
 * webm ses MediaStore'a verilmez: uzantıdan video sanılıp galeriye düşerdi.
 * Her ek taze adresle iner (kapılar sunucuda); bir ekin hatası diğerlerini durdurmaz, sonuç tek bildirimle söylenir.
 */
const MEDIASTORE_AUDIO_EXT = new Set(['mp3', 'm4a', 'aac', 'wav', 'ogg']);

const TYPE_EXT: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'video/mp4': 'mp4',
  'video/webm': 'webm',
  'video/quicktime': 'mov',
  'audio/mpeg': 'mp3',
  'audio/mp4': 'm4a',
  'audio/aac': 'aac',
  'audio/wav': 'wav',
  'audio/ogg': 'ogg',
  'audio/webm': 'weba',
};

/** Diskte geçerli ad (yol ayıracı ve Windows/Android'de yasak karakterler `_`), uzantısı yoksa türden eklenir. */
export function fileNameOf(target: SaveTarget): { name: string; ext: string } {
  const clean = target.filename.replace(/[\/:*?"<>|\u0000-\u001f]/g, '_').trim() || 'dosya';
  const match = /\.([a-z0-9]{1,5})$/i.exec(clean);
  if (match) return { name: clean, ext: match[1].toLowerCase() };
  const ext = TYPE_EXT[target.contentType.toLowerCase()] ?? 'bin';
  return { name: `${clean}.${ext}`, ext };
}

type Place = 'library' | 'folder';

function placeOf(target: SaveTarget, ext: string): Place {
  const type = target.contentType.toLowerCase();
  if (type.startsWith('image/') || type.startsWith('video/')) return 'library';
  if (type.startsWith('audio/') && MEDIASTORE_AUDIO_EXT.has(ext)) return 'library';
  return 'folder';
}

/** Ek başına ayrı önbellek klasörü: gerçek adla iner (galeride/Music'te o adla görünür), adlar çakışmaz. */
async function download(target: SaveTarget, name: string): Promise<string> {
  const dir = cachePath(`kv-save-${target.id}/`);
  await FileSystem.makeDirectoryAsync(dir, { intermediates: true });
  return `${dir}${name}`;
}

async function saveToFolder(dirUri: string, local: string, url: string, name: string, type: string) {
  const result = await FileSystem.downloadAsync(url, local);
  if (result.status < 200 || result.status >= 300) throw new Error(`download ${result.status}`);
  const dot = name.lastIndexOf('.');
  const target = await FileSystem.StorageAccessFramework.createFileAsync(dirUri, dot > 0 ? name.slice(0, dot) : name, type);
  const data = await FileSystem.readAsStringAsync(local, { encoding: FileSystem.EncodingType.Base64 });
  await FileSystem.writeAsStringAsync(target, data, { encoding: FileSystem.EncodingType.Base64 });
}

interface PlannedSave {
  target: SaveTarget;
  name: string;
  place: Place;
}

/** Sırayla kaydeder, kaç tanesinin kaydedildiğini döner. */
async function saveEach(plan: PlannedSave[], folderUri: string | null): Promise<number> {
  let saved = 0;
  for (const { target, name, place } of plan) {
    if (place === 'folder' && !folderUri) continue; // klasör seçilmedi: bu ek kaydedilmedi sayılır
    let local: string | null = null;
    try {
      local = await download(target, name);
      const { url } = await attachmentsApi.getUrl(target.id);
      if (place === 'library') await downloadToLibrary(url, local);
      else await saveToFolder(folderUri!, local, url, name, target.contentType);
      saved++;
    } catch {
      // Tek ekin hatası diğerlerini durdurmaz; sonuç sayıyla söylenir.
    } finally {
      if (local) {
        await FileSystem.deleteAsync(local.slice(0, local.lastIndexOf('/') + 1), { idempotent: true }).catch(() => {});
      }
    }
  }
  return saved;
}

export function useSaveAttachments() {
  const busyRef = useRef(false);

  return useCallback(async (targets: SaveTarget[]) => {
    if (busyRef.current || targets.length === 0) return;
    busyRef.current = true;
    try {
      const plan = targets.map((target) => {
        const { name, ext } = fileNameOf(target);
        return { target, name, place: placeOf(target, ext) };
      });
      if (plan.some((p) => p.place === 'library')) {
        const permission = await MediaLibrary.requestPermissionsAsync(true);
        if (!permission.granted) {
          Alert.alert(t('mobile.media.permissionDenied'));
          return;
        }
      }
      let folderUri: string | null = null;
      if (plan.some((p) => p.place === 'folder')) {
        const picked = await FileSystem.StorageAccessFramework.requestDirectoryPermissionsAsync();
        if (picked.granted) folderUri = picked.directoryUri;
        else if (plan.every((p) => p.place === 'folder')) {
          Alert.alert(t('mobile.select.saveFolderDenied'));
          return;
        }
      }

      // Seçim modu kapandığı için ekranda düğme kalmıyor: sürdüğü toast'tan görünür.
      const saved = await withProgress(t('select.saving'), () => saveEach(plan, folderUri));
      if (saved === 0) Alert.alert(t('mobile.media.saveFailed'));
      else if (saved === targets.length) Alert.alert(t('select.savedCount', { n: saved }));
      else Alert.alert(t('select.savedPartial', { n: saved, total: targets.length }));
    } finally {
      busyRef.current = false;
    }
  }, []);
}
