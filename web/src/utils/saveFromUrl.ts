import { saveUrlsToFolder } from '@/utils/downloadAttachment'

/**
 * Sunucunun Content-Disposition: attachment adresini cihaza indirir (fetch yok, CORS gerekmez).
 * Masaüstünde `<a download>` kabuğun gezinme korumasına takılıp tarayıcıda açılıyordu (2026-11-29): orada klasör
 * seçtirilerek köprüden kaydedilir; `filename` yalnız bu yolda kullanılır.
 */
export async function saveFromUrl(url: string, filename: string): Promise<void> {
  if (await saveUrlsToFolder([{ url, filename }])) return
  const a = document.createElement('a')
  a.href = url
  a.download = ''
  a.rel = 'noopener'
  document.body.appendChild(a)
  a.click()
  a.remove()
}
