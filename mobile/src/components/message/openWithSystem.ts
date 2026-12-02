import * as FileSystem from 'expo-file-system/legacy';
import * as IntentLauncher from 'expo-intent-launcher';
import { cachePath, type SaveTarget } from './useSaveToGallery';
import { fileNameOf } from './useSaveAttachments';

/** Android `Intent.FLAG_GRANT_READ_URI_PERMISSION`: açan uygulama content URI'yi okuyabilsin. */
const FLAG_GRANT_READ_URI_PERMISSION = 1;

/** Neden açılamadı: indirme mi düştü, yoksa cihazda bu türü açan uygulama mı yok. */
export class OpenFileError extends Error {
  constructor(readonly reason: 'download' | 'noApp') {
    super(reason);
  }
}

/**
 * C84 §2.2: dosyayı önbelleğe indirir ve Android'e "bunu aç" der (`ACTION_VIEW` + content URI). Varsayılan
 * uygulama yoksa Android kendi "Birlikte aç" panelini gösterir. Tarayıcı sekmesi (D36) bu yolda yok.
 *
 * `url` çağıranın o an sunucudan aldığı adrestir (erişim + tarama kapısı sunucuda, her açılışta yeniden).
 * Ek başına ayrı önbellek klasörü, gerçek adıyla: açan uygulama dosya adını doğru gösterir. Ekler
 * değişmediği için daha önce indirilmişse yeniden indirilmez.
 */
export async function openWithSystem(target: SaveTarget, url: string): Promise<void> {
  const { name } = fileNameOf(target);
  const dir = cachePath(`kv-open-${target.id}/`);
  const local = `${dir}${name}`;
  try {
    const info = await FileSystem.getInfoAsync(local);
    if (!info.exists) {
      await FileSystem.makeDirectoryAsync(dir, { intermediates: true });
      const result = await FileSystem.downloadAsync(url, local);
      if (result.status < 200 || result.status >= 300) {
        await FileSystem.deleteAsync(local, { idempotent: true });
        throw new Error(`download ${result.status}`);
      }
    }
  } catch {
    throw new OpenFileError('download');
  }
  const contentUri = await FileSystem.getContentUriAsync(local);
  try {
    await IntentLauncher.startActivityAsync('android.intent.action.VIEW', {
      data: contentUri,
      type: target.contentType || undefined,
      flags: FLAG_GRANT_READ_URI_PERMISSION,
    });
  } catch {
    throw new OpenFileError('noApp');
  }
}
