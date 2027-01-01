import type { MessageDto } from '@/api/messages';
import {
  DeviceRemovedError,
  GroupNotReadyError,
  PeerNoDeviceError,
  SendAbortedError,
  type WaitInfo,
} from '@kankaverse/e2ee-client';
import { useDmStore } from '@/stores/dm';
import { sendMessage } from '@/stores/e2ee';
import { useAuthStore } from '@/stores/auth';
import { useMessagesStore } from '@/stores/messages';
import { t } from '@/i18n';

/**
 * C29 - iyimser metin gonderimi (web `useOptimisticSend.ts` ile ayni kural).
 *
 * Gonder'e basinca gecici mesaj ANINDA listeye girer (`id = 'pending:' + nonce`), HTTP cevabi
 * beklenmez. Gercek mesaj (HTTP cevabi ya da WS yayini, hangisi once gelirse) ayni `nonce` ile
 * gecici mesajin yerine store'da gecer (`appendMessage`). Reddedilirse gecici mesaj `failed`
 * olur; "Tekrar dene" AYNI nonce ile yeniden gonderir, "Sil" yalniz yerelden kaldirir.
 *
 * R7-notr: gonderim kapilari sunucuda kalir; gecici mesaj yalniz gonderenin ekraninda durur.
 * Kapsam yalniz metin (+ yanit); ekli gonderim bu hattan gecmez.
 */

// Ayni kanaldaki gonderimler sirayla sunucuya gider (art arda hizli yazinca sira bozulmasin).
// Bir mesajin basarisizligi siradakini bloklamaz: her halka kendi hatasini yutar.
const queues = new Map<string, Promise<void>>();
// E9: nonce -> iptal kolu ("Sil" bekleyen ya da sirasini bekleyen gonderimi durdurur).
const aborts = new Map<string, AbortController>();

/** E9: 1-1'de sohbet basligindaki ad; ad yoksa ve grupta genel cumle. */
function peerText(channelId: string): string {
  const dm = useDmStore.getState().channels.find((c) => c.id === channelId);
  if (dm?.type === 'GROUP_DM') return t('e2ee.wait.peerGroup');
  const name = dm?.type === 'DM' ? dm.otherUser.username : null;
  return name ? t('e2ee.wait.peer', { name }) : t('e2ee.wait.peerUnknown');
}

function waitText(channelId: string, wait: WaitInfo | null): string | undefined {
  if (!wait) return undefined;
  return wait.kind === 'preparing' ? t('e2ee.wait.preparing') : peerText(channelId);
}

// Yeni bagimlilik eklenmez (expo-crypto kurulu degil): zaman + rastgelelik yeterli, nonce yalniz
// bu oturumda gecici mesaji eslemek icin var, guvenlik anahtari degil.
function newNonce(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}

/** Sunucu `message`'i (Turkce) varsa o; cevap hic gelmediyse (ag) "Baglanti yok" metni. */
function errorText(channelId: string, e: unknown): string {
  // E1: yerel şifreleme hataları (ağ hatası değil): kullanıcıya doğru sebep, "Tekrar dene" çalışır.
  if (e instanceof PeerNoDeviceError) return peerText(channelId);
  if (e instanceof GroupNotReadyError) return t('e2ee.errors.notReady');
  if (e instanceof DeviceRemovedError) return t('e2ee.errors.deviceRemoved');
  const response = (e as { response?: { data?: { message?: string } } }).response;
  if (!response) return t('message.local.offline');
  return response.data?.message ?? t('common.error');
}

function transmit(channelId: string, nonce: string, text: string, replyToId: string | undefined) {
  const abort = new AbortController();
  aborts.set(nonce, abort);
  const run = async () => {
    const store = useMessagesStore.getState();
    try {
      if (abort.signal.aborted) return; // sirasi gelmeden silindi
      const message = await sendMessage(channelId, text, replyToId, undefined, nonce, {
        signal: abort.signal,
        onWait: (wait) => store.patchPending(channelId, nonce, { localWait: waitText(channelId, wait) }),
      });
      // Eslestirme store'da (appendMessage): WS yayini once geldiyse id dedup'a takilir.
      store.appendMessage(message);
    } catch (e) {
      if (e instanceof SendAbortedError) return; // kullanici sildi ya da oturum kapandi: hata degil
      store.patchPending(channelId, nonce, {
        localStatus: 'failed',
        localWait: undefined,
        localError: errorText(channelId, e),
      });
    } finally {
      if (aborts.get(nonce) === abort) aborts.delete(nonce);
    }
  };
  const next = (queues.get(channelId) ?? Promise.resolve()).then(run);
  queues.set(channelId, next);
  return next;
}

/** `text`: bahsetme token'lari uygulanmis, sunucuya gidecek hali. */
export function sendOptimisticText(channelId: string, text: string, replyTo: MessageDto | null) {
  const me = useAuthStore.getState().user;
  if (!me) return;
  const nonce = newNonce();
  useMessagesStore.getState().addPending({
    id: `pending:${nonce}`,
    nonce,
    channelId,
    content: text,
    replyToId: replyTo?.id ?? null,
    replyTo: replyTo
      ? {
          id: replyTo.id,
          content: replyTo.content.trim() ? replyTo.content.slice(0, 300) : '[dosya]',
          authorUsername: replyTo.author.username,
          attachment: replyTo.attachments?.[0] ?? null,
        }
      : null,
    author: { id: me.id, username: me.username, avatarUrl: me.avatarUrl },
    createdAt: new Date().toISOString(),
    editedAt: null,
    pinnedAt: null,
    attachments: [],
    reactions: [],
    localStatus: 'sending',
  });
  void transmit(channelId, nonce, text, replyTo?.id);
}

/** Basarisiz mesaji AYNI nonce ile yeniden gonderir. */
export function retryOptimistic(message: MessageDto) {
  if (!message.nonce) return;
  useMessagesStore
    .getState()
    .patchPending(message.channelId, message.nonce, { localStatus: 'sending', localError: undefined });
  void transmit(message.channelId, message.nonce, message.content, message.replyToId ?? undefined);
}

/** Yalniz yerelden kaldirir (sunucuya hicbir sey gitmez). */
export function discardOptimistic(message: MessageDto) {
  if (!message.nonce) return;
  aborts.get(message.nonce)?.abort();
  useMessagesStore.getState().removePending(message.channelId, message.nonce);
}
