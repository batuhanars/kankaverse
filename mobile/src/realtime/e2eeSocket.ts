import type { Socket } from 'socket.io-client';
import { loadDeviceNotices } from '@/stores/e2eeNotices';
import { useDmStore } from '@/stores/dm';
import { historyLoader, openE2eeChannel, syncPendingE2ee, useE2eeStore } from '@/stores/e2ee';
import { refreshCallKey } from '@/stores/voice';
import {
  checkPendingTransfer,
  onTransferAccepted,
  onTransferClosed,
  onTransferReady,
  onTransferRevealed,
} from '@/stores/e2eeTransfer';
import { e2eeErrorTag } from '@/e2ee/errorTag';

/**
 * E1 §2.7 — şifreleme soket olayları. Hepsi motorun sıralı kuyruğundan geçer; olay sırası korunur
 * (Welcome, mesajdan önce işlenir). Motor yoksa (E2EE kapalı) olaylar zaten gelmez, gelirse yok sayılır.
 */
export function bindE2eeSocket(socket: Socket): void {
  const log = (e: unknown) => console.error('[E2EE] olay işlenemedi', e2eeErrorTag(e));

  // Yeni Welcome: gruba katıl; açık/yeni kanalın şifreli bilgisini (ayraç zamanı) tazele.
  socket.on('e2ee:welcome', () => {
    void useE2eeStore
      .getState()
      .engine?.onWelcome()
      .then((joined) =>
        joined.forEach((id) => {
          void openE2eeChannel(id);
          refreshCallKey(id); // E8 §4.2: aramadayken gruba (yeniden) katıldık
        }),
      )
      .catch(log);
  });

  // Başka cihaz commit gönderdi ya da kanaldaki bir cihaz eklendi/iptal edildi: eksikleri işle, farkı kapat.
  // İşlenen commit "yeni cihaz eklendi" satırı üretmiş olabilir (E2 §3.3): satırlar tazelenir.
  const follow = (channelId: string, work: Promise<void> | undefined) =>
    void work
      ?.then(() => {
        refreshCallKey(channelId); // E8 §4.2: epoch ilerlediyse açık aramanın anahtarı yenilenir
        return loadDeviceNotices(channelId);
      })
      .catch(log);
  // E9: olaylar okunmamış mesajı silecek kadar ilerlemez. Yalnız AÇIK sohbette motora geçmiş de verilir.
  const openChatId = () => useDmStore.getState().activeDmChannelId;
  const historyIfOpen = (channelId: string) => (channelId === openChatId() ? historyLoader(channelId) : undefined);
  socket.on('e2ee:commit', ({ channelId }: { channelId: string }) =>
    follow(channelId, useE2eeStore.getState().engine?.onGroupChanged(channelId, historyIfOpen(channelId))),
  );
  // E9 §3: bu haber tüm üye cihazlara aynı anda gider; motor rastgele bekleyip eşitler.
  socket.on('e2ee:devices-changed', ({ channelId }: { channelId: string }) =>
    follow(channelId, useE2eeStore.getState().engine?.onDevicesChanged(channelId, { history: historyIfOpen(channelId) })),
  );
  // Bağlantı yokken kaçan haberler; açılıştaki ilk bağlanmada motorun 60 sn penceresi tekrarı yutar.
  socket.on('connect', () => {
    void syncPendingE2ee().catch(log);
    const open = openChatId(); // bağlantı yokken açık sohbette kaçan commit'ler
    if (open) follow(open, useE2eeStore.getState().engine?.onGroupChanged(open, historyLoader(open)));
  });

  // E5b aktarım: olaylar yalnız kimlik taşır, malzeme HTTP ile çekilir. Kaçan olayı yoklama yakalar.
  socket.on('e2ee:transfer-requested', () => void checkPendingTransfer());
  socket.on('e2ee:transfer-accepted', ({ id }: { id: string }) => void onTransferAccepted(id));
  socket.on('e2ee:transfer-revealed', ({ id }: { id: string }) => void onTransferRevealed(id));
  socket.on('e2ee:transfer-ready', ({ id }: { id: string }) => void onTransferReady(id));
  socket.on('e2ee:transfer-closed', ({ id, status }: { id: string; status: string }) =>
    onTransferClosed(id, status),
  );
}
