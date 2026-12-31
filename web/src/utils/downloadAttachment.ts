// C15: sohbet ekini gerçekten indir. Sunucu `download=1` adresine Content-Disposition: attachment
// koyar; gizli <a href> aynı sekmede tıklanır, sayfa terk edilmez. `download` özniteliği kullanılmaz
// (farklı alan adındaki imzalı adreste tarayıcılar yok sayar).
import { attachmentsApi } from '@/api/attachments'
import { ScanStatus, type AttachmentDto } from '@/types'
import { i18n } from '@/i18n'
import { useToastStore } from '@/stores/toast'
import { withProgress } from '@/utils/withProgress'

/** Yavaş ağda "Kaydediliyor..." görünsün: menüden/kısayoldan başlatılan kayıtta düğme ekranda kalmıyor. */
const saving = <T>(run: () => Promise<T>) => withProgress(i18n.global.t('select.saving'), run)

/**
 * Masaüstü kabuğunda (köprü varsa ve ad biliniyorsa) klasör seçtirilerek kaydedilir: kabuğun gezinme koruması
 * (C83 D80) imzalı adrese tıklamayı dış bağlantı sayıp sistem tarayıcısında açıyordu (2026-11-29 sahip bulgusu).
 */
export async function downloadAttachment(id: string, filename?: string): Promise<void> {
  if (filename && window.kankaverse?.saveFilesToFolder)
    return downloadAttachments([{ id, filename }])
  await saving(() => clickDownload(id))
}

async function clickDownload(id: string): Promise<void> {
  const res = await attachmentsApi.getDownloadUrl(id, { download: true })
  const a = document.createElement('a')
  a.href = res.data.url
  a.rel = 'noopener noreferrer'
  a.style.display = 'none'
  document.body.appendChild(a)
  a.click()
  a.remove()
}

/** C82: bekleyen (taranıyor) ya da engelli ek indirilemez; menü/çubuk yalnız indirilebilenleri sayar. */
export function isDownloadable(a: Pick<AttachmentDto, 'scanStatus'>): boolean {
  return a.scanStatus !== ScanStatus.PENDING && a.scanStatus !== ScanStatus.FLAGGED
}

/** C83: toplu indirme girdisi; masaüstünde dosya adı klasöre kaydederken gerekir. */
export interface DownloadableRef {
  id: string
  filename: string
}

/**
 * Sırayla indirir. Tarayıcı ilk çoklu indirmede site başına bir kez "birden çok dosya indirilsin mi"
 * izni ister; izin verilene kadar ilkinden sonrakiler bekler (sahip turu 2026-11-27, beklenen).
 *
 * C83 §3: masaüstü kabuğunda (köprüde `saveFilesToFolder` varsa) klasör seçtirilir, hepsi oraya iner.
 * 2026-11-29: tek ek de bu yoldan (tarayıcıya düşmesin). Tarayıcı ve eski 1.3.x kabuk bugünkü akışla sürer.
 */
export async function downloadAttachments(atts: DownloadableRef[]): Promise<void> {
  if (atts.length === 0) return
  await saving(async () => {
    if (!window.kankaverse?.saveFilesToFolder) {
      for (const a of atts) await clickDownload(a.id)
      return
    }
    const files = await Promise.all(
      atts.map(async (a) => ({
        url: (await attachmentsApi.getDownloadUrl(a.id, { download: true })).data.url,
        filename: a.filename,
      })),
    )
    await saveViaShell(files)
  })
}

/**
 * Masaüstü kabuğunda imzalı adresleri klasör seçtirerek kaydeder, sonucu toast'la söyler. Köprü yoksa (tarayıcı,
 * eski kabuk) false döner, çağıran kendi yoluna düşer. Adresler kabuğun izinli indirme ana bilgisayarında olmalı.
 */
export async function saveUrlsToFolder(
  files: { url: string; filename: string }[],
): Promise<boolean> {
  if (!window.kankaverse?.saveFileAs && !window.kankaverse?.saveFilesToFolder) return false
  return saving(() => saveViaShell(files))
}

async function saveViaShell(files: { url: string; filename: string }[]): Promise<boolean> {
  const { t } = i18n.global
  // Tek dosya: 1.5.0+ kabukta Windows "Farklı kaydet" penceresi (ad hazır, klasördeki dosyalar görünür).
  const saveAs = window.kankaverse?.saveFileAs
  if (files.length === 1 && saveAs) {
    const one = await saveAs(files[0].url, files[0].filename)
    if (one.saved) useToastStore().success(t('select.savedCount', { n: 1 }))
    else if (!one.canceled) useToastStore().error(t('toast.saveError'))
    return true
  }
  const save = window.kankaverse?.saveFilesToFolder
  if (!save) return false
  const result = await save(files, t('select.folderTitle'))
  if (result.canceled) return true
  const toast = useToastStore()
  if (result.failed > 0)
    toast.error(t('select.savedPartial', { n: result.saved, total: files.length }))
  else if (result.saved > 0) toast.success(t('select.savedCount', { n: result.saved }))
  return true
}
