import { onScopeDispose, ref, watch } from 'vue'
import { isBeforeDevice, PreviewAttempts } from '@kankaverse/e2ee-client'
import { useE2eeStore } from '@/stores/e2ee'
import type { DmChannelDto } from '@/types'

/** Arka planda çözülecek en çok sohbet (listenin en üstündekiler; ağ yükü sınırlı kalsın). */
const PREFETCH_LIMIT = 10

/** Önizleme gereken şifreli son mesaj kimlikleri. */
export function encryptedLastIds(channels: DmChannelDto[]): string[] {
  const ids: string[] = []
  for (const ch of channels) {
    const m = ch.lastMessage
    if (m?.encrypted && !m.editedAfterLeave && m.id) ids.push(m.id)
  }
  return ids
}

/**
 * DM listesi önizlemesi (E3 §4.1): şifreli son mesajın düz metni önce yerel depodan okunur.
 * İlk boyama beklemez: önce "Şifreli mesaj", okununca metin. Motor hazır olunca ve etkin sohbet
 * değişince (sohbette çözülmüş olabilir) ya da yeni düz metin yazılınca (`plainTick`) bulunamayanlar yeniden denenir.
 * 2026-11-12: depoda hâlâ yoksa (uygulama kapalıyken gelen mesaj) o sohbet arka planda bir kez çözülür
 * (`prefetchPreview`, sohbet açılışıyla aynı yol). 2026-12-23: geçici hatada (ağ hazır değil) yeniden denenir (`PreviewAttempts`).
 */
export function useEncryptedPreviews(channels: () => DmChannelDto[], trigger: () => unknown) {
  const e2ee = useE2eeStore()
  const previews = ref<Record<string, string>>({})
  const attempts = new PreviewAttempts()
  const retryTimers = new Set<ReturnType<typeof setTimeout>>()
  onScopeDispose(() => retryTimers.forEach(clearTimeout))

  function retryLater(delayMs: number) {
    const timer = setTimeout(() => {
      retryTimers.delete(timer)
      void load(channels())
    }, delayMs)
    retryTimers.add(timer)
  }

  async function load(list: DmChannelDto[]) {
    const missing: DmChannelDto[] = []
    await Promise.all(
      list
        .filter(
          (ch) =>
            ch.lastMessage?.encrypted &&
            !ch.lastMessage.editedAfterLeave && // C62: içeriksiz gelir, yerel depo kaydı gösterilmez
            ch.lastMessage.id &&
            !previews.value[ch.lastMessage.id], // '' (gizli) depodan yeniden okunur; ağ denemesini `attempts` sınırlar
        )
        .map(async (ch) => {
          const id = ch.lastMessage!.id
          const text = await e2ee.plainText(id)
          // Çözülen gövde boşsa (yalnız görsel/video vb.) sunucunun yedek metni ("📷 Görsel") gösterilir.
          const fallback = ch.lastMessage!.content?.trim()
          if (text?.trim()) previews.value[id] = text
          else if (text !== null && fallback) previews.value[id] = fallback
          else missing.push(ch)
        }),
    )
    if (!e2ee.engine) return
    // Depoda olmayanlar: sohbeti arka planda çöz (sırayla). Başarı `plainTick`'i artırır, watch yeniden okur.
    const toFetch = missing
      .filter((ch) => attempts.canTry(ch.lastMessage!.id))
      .slice(0, PREFETCH_LIMIT)
    for (const ch of toFetch) {
      const lastId = ch.lastMessage!.id
      if (!attempts.canTry(lastId)) continue // bu tur sürerken başka tur başlatmış olabilir
      attempts.begin(lastId)
      const out = (await e2ee.prefetchPreview(ch.id).catch(() => [])) ?? []
      const settled = await e2ee.hasRecord(lastId)
      const retryMs = settled ? null : attempts.fail(lastId)
      if (settled) attempts.settle(lastId)
      if (retryMs !== null) {
        retryLater(retryMs)
        continue // geçici hata: "cihaz öncesi" kararı verilmez, genel metin kalır
      }
      // E5b Parça C: son mesaj cihaz öncesiyse önizleme "Şifreli mesaj" demez, boş kalır ('' = gizli).
      const last = out.find((m) => m.id === lastId)
      if (last && isBeforeDevice(last)) previews.value[lastId] = ''
      else if (last?.e2eeStatus === 'ok' && !last.content?.trim()) {
        const fallback = ch.lastMessage!.content?.trim()
        if (fallback) previews.value[lastId] = fallback
      }
    }
  }

  watch(
    () => [encryptedLastIds(channels()).join(','), e2ee.engine, e2ee.plainTick, trigger()],
    () => void load(channels()),
    { immediate: true },
  )

  return { previews }
}
