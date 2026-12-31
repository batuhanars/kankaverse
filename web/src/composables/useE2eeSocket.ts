import type { Socket } from 'socket.io-client'
import { e2eeErrorTag } from '@kankaverse/e2ee-client'
import { useE2eeStore } from '@/stores/e2ee'
import { useE2eeNoticesStore } from '@/stores/e2eeNotices'
import { useE2eeTransferStore } from '@/stores/e2eeTransfer'
import { useVoiceStore } from '@/stores/voice'

/**
 * E1 §2.7 — şifreleme soket olayları. Hepsi motorun sıralı kuyruğundan geçer; olay sırası korunur
 * (Welcome, mesajdan önce işlenir). Motor yoksa (E2EE kapalı) olaylar zaten gelmez, gelirse yok sayılır.
 */
export function bindE2eeSocket(socket: Socket, openChatId: () => string | null): void {
  const store = useE2eeStore()
  const voice = useVoiceStore()
  const log = (e: unknown) => console.error('[e2ee] olay işlenemedi', e2eeErrorTag(e))

  // Yeni Welcome: gruba katıl; açık/yeni kanalın şifreli bilgisini (ayraç zamanı) tazele.
  socket.on('e2ee:welcome', () => {
    void store.engine
      ?.onWelcome()
      .then((joined) =>
        joined.forEach((id) => {
          void store.openChannel(id)
          voice.refreshCallKey(id) // E8 §4.2: aramadayken gruba (yeniden) katıldık
        }),
      )
      .catch(log)
  })

  // Başka cihaz commit gönderdi ya da kanaldaki bir cihaz eklendi/iptal edildi: eksikleri işle, farkı kapat.
  // İşlenen commit "yeni cihaz eklendi" satırı üretmiş olabilir (E2 §3.3): satırlar tazelenir.
  const notices = useE2eeNoticesStore()
  const follow = (channelId: string, work: Promise<void> | undefined) =>
    void work
      ?.then(() => {
        voice.refreshCallKey(channelId) // E8 §4.2: epoch ilerlediyse açık aramanın anahtarı yenilenir
        return notices.load(channelId)
      })
      .catch(log)
  // E9: olaylar okunmamış mesajı silecek kadar ilerlemez. Yalnız AÇIK sohbette motora geçmiş de verilir.
  const historyIfOpen = (channelId: string) =>
    channelId === openChatId() ? store.historyLoader(channelId) : undefined
  socket.on('e2ee:commit', ({ channelId }: { channelId: string }) =>
    follow(channelId, store.engine?.onGroupChanged(channelId, historyIfOpen(channelId))),
  )
  // E9 §3: bu haber tüm üye cihazlara aynı anda gider; motor rastgele bekleyip eşitler.
  socket.on('e2ee:devices-changed', ({ channelId }: { channelId: string }) =>
    follow(
      channelId,
      store.engine?.onDevicesChanged(channelId, { history: historyIfOpen(channelId) }),
    ),
  )
  // Bağlantı yokken kaçan haberler; açılıştaki ilk bağlanmada motorun 60 sn penceresi tekrarı yutar.
  socket.on('connect', () => {
    void store.syncPending().catch(log)
    const open = openChatId() // bağlantı yokken açık sohbette kaçan commit'ler
    if (open) follow(open, store.engine?.onGroupChanged(open, store.historyLoader(open)))
  })

  // E5b aktarım: olaylar yalnız kimlik taşır, malzeme HTTP ile çekilir. Kaçan olayı yoklama yakalar.
  const transfer = useE2eeTransferStore()
  socket.on('e2ee:transfer-requested', () => void transfer.checkPending())
  socket.on('e2ee:transfer-accepted', ({ id }: { id: string }) => void transfer.onAccepted(id))
  socket.on('e2ee:transfer-revealed', ({ id }: { id: string }) => void transfer.onRevealed(id))
  socket.on('e2ee:transfer-ready', ({ id }: { id: string }) => void transfer.onReady(id))
  socket.on('e2ee:transfer-closed', ({ id, status }: { id: string; status: string }) =>
    transfer.onClosed(id, status),
  )
}
