import { onScopeDispose, watch } from 'vue'
import { windowActive } from '@/utils/activeDevice'

/** Pencereye dönünce okundu yazmadan önceki bekleme: başka sohbetin bildirimine tıklandıysa rota önce değişsin. */
const RETURN_DELAY_MS = 500

/**
 * Açık sohbetin okundu bilgisini yalnız pencere aktifken yazar (`windowActive`: sunucunun telefona push'u
 * susturduğu ölçünün aynısı). Pencere tepside/arkadayken ya da başında kimse yokken istek BEKLER, dönünce
 * yazılır. Eskiden bu an atlanıyor ve bir daha denenmiyordu: telefondaki bildirim sohbet değiştirilene dek kalıyordu.
 *
 * @param delayMs art arda mesajları tek isteğe toplar (kalabalık ortam kanalı); 0 = hemen.
 */
export function useReadWhenActive(
  channelId: () => string | null | undefined,
  markRead: (channelId: string) => void,
  delayMs = 0,
) {
  let pendingId: string | null = null
  let timer: ReturnType<typeof setTimeout> | null = null

  function cancelTimer() {
    if (timer) clearTimeout(timer)
    timer = null
  }

  function flush() {
    timer = null
    const id = pendingId
    if (!id || !windowActive.value || id !== channelId()) return
    pendingId = null
    markRead(id)
  }

  function schedule(ms: number) {
    if (!pendingId || !windowActive.value || timer) return
    if (ms === 0) flush()
    else timer = setTimeout(flush, ms)
  }

  /** Açık sohbette okunacak yeni bir şey var. */
  function requestRead() {
    pendingId = channelId() ?? null
    schedule(delayMs)
  }

  watch(windowActive, (active) => (active ? schedule(RETURN_DELAY_MS) : cancelTimer()))
  watch(channelId, () => {
    cancelTimer()
    pendingId = null
  })
  onScopeDispose(cancelTimer)

  return { requestRead }
}
