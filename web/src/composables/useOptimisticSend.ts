import { useI18n } from 'vue-i18n'
import { useAuthStore } from '@/stores/auth'
import { useMessagesStore } from '@/stores/messages'
import { useE2eeStore } from '@/stores/e2ee'
import { useDmStore } from '@/stores/dm'
import {
  DeviceRemovedError,
  GroupNotReadyError,
  PeerNoDeviceError,
  SendAbortedError,
  type WaitInfo,
} from '@kankaverse/e2ee-client'
import type { MessageDto } from '@/types'

/**
 * C29 — iyimser metin gönderimi (kanal ve DM aynı kuralı paylaşır).
 *
 * Gönder'e basınca geçici mesaj ANINDA listeye girer (`id = 'pending:' + nonce`), HTTP cevabı
 * beklenmez. Gerçek mesaj (HTTP cevabı ya da WS yayını, hangisi önce gelirse) aynı `nonce` ile
 * geçici mesajın yerine store'da geçer (`appendMessage`). Reddedilirse geçici mesaj `failed`
 * olur; "Tekrar dene" AYNI nonce ile yeniden gönderir, "Sil" yalnız yerelden kaldırır.
 *
 * R7-nötr: gönderim kapıları (ban, susturma, yavaş mod, blok, istek, automod) sunucuda kalır;
 * geçici mesaj yalnız gönderenin ekranında durur. Kapsam yalnız metin (+ yanıt); ekli gönderim
 * bu hattan geçmez.
 */

// Aynı kanaldaki gönderimler sırayla sunucuya gider (art arda hızlı yazınca sıra bozulmasın).
// Bir mesajın başarısızlığı sıradakini bloklamaz: her halka kendi hatasını yutar.
const queues = new Map<string, Promise<void>>()
// E9: nonce → iptal kolu ("Sil" bekleyen ya da sırasını bekleyen gönderimi durdurur).
const aborts = new Map<string, AbortController>()

function newNonce(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`
}

export function useOptimisticSend() {
  const i18n = useI18n()
  const t = i18n.t
  const authStore = useAuthStore()
  const messagesStore = useMessagesStore()
  const e2eeStore = useE2eeStore()

  const dmStore = useDmStore()

  /** E9: 1-1'de sohbet başlığındaki ad; ad yoksa ve grupta genel cümle. */
  function peerText(channelId: string): string {
    const dm = dmStore.channels.find((c) => c.id === channelId)
    if (dm?.type === 'GROUP_DM') return t('e2ee.wait.peerGroup')
    const name = dm?.type === 'DM' ? dm.otherUser.username : null
    return name ? t('e2ee.wait.peer', { name }) : t('e2ee.wait.peerUnknown')
  }

  function waitText(channelId: string, wait: WaitInfo | null): string | undefined {
    if (!wait) return undefined
    return wait.kind === 'preparing' ? t('e2ee.wait.preparing') : peerText(channelId)
  }

  /** Sunucu/ağ hatasını kullanıcıya gösterilecek Türkçe metne çevirir. */
  function errorText(
    channelId: string,
    e: unknown,
    onSlowMode?: (seconds: number | null) => void,
  ): string {
    // E1: yerel şifreleme hataları (ağ hatası değil): kullanıcıya doğru sebep, "tekrar dene" çalışır.
    if (e instanceof PeerNoDeviceError) return peerText(channelId)
    if (e instanceof GroupNotReadyError) return t('e2ee.errors.notReady')
    if (e instanceof DeviceRemovedError) return t('e2ee.errors.deviceRemoved')
    const data = (
      e as { response?: { data?: { error?: string; message?: string; retryAfter?: number } } }
    ).response?.data
    if (!data) return t('message.local.offline')
    if (data.error === 'SLOW_MODE') {
      const seconds = typeof data.retryAfter === 'number' ? data.retryAfter : null
      onSlowMode?.(seconds)
      return seconds !== null
        ? t('message.errors.SLOW_MODE_RETRY', { seconds })
        : t('message.errors.SLOW_MODE')
    }
    const key = `message.errors.${data.error}`
    if (data.error && i18n.te(key)) return t(key)
    return data.message ?? t('common.error')
  }

  function transmit(
    channelId: string,
    nonce: string,
    text: string,
    replyToId: string | undefined,
    onSlowMode?: (seconds: number | null) => void,
  ) {
    const abort = new AbortController()
    aborts.set(nonce, abort)
    const run = async () => {
      try {
        if (abort.signal.aborted) return // sırası gelmeden silindi
        // E1: şifreli DM'de burada şifrelenir; çözülmüş (düz metinli) mesaj döner.
        const data = await e2eeStore.send(channelId, text, replyToId, undefined, nonce, {
          signal: abort.signal,
          onWait: (wait) =>
            messagesStore.patchPending(channelId, nonce, { localWait: waitText(channelId, wait) }),
        })
        // Eşleştirme store'da (appendMessage): WS yayını önce geldiyse id dedup'a takılır.
        messagesStore.appendMessage(data)
      } catch (e: unknown) {
        if (e instanceof SendAbortedError) return // kullanıcı sildi ya da oturum kapandı: hata değil
        messagesStore.patchPending(channelId, nonce, {
          localStatus: 'failed',
          localWait: undefined,
          localError: errorText(channelId, e, onSlowMode),
        })
      } finally {
        if (aborts.get(nonce) === abort) aborts.delete(nonce)
      }
    }
    const next = (queues.get(channelId) ?? Promise.resolve()).then(run)
    queues.set(channelId, next)
    return next
  }

  /** `text`: bahsetme token'ları uygulanmış, sunucuya gidecek hali. */
  function sendText(
    channelId: string,
    text: string,
    replyTo: MessageDto | null,
    onSlowMode?: (seconds: number | null) => void,
  ) {
    const me = authStore.user
    if (!me) return
    const nonce = newNonce()
    messagesStore.addPending({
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
      author: {
        id: me.id,
        username: me.username,
        avatarUrl: me.avatarUrl,
        avatarAnimatedUrl: me.avatarAnimatedUrl ?? null,
      },
      createdAt: new Date().toISOString(),
      editedAt: null,
      pinnedAt: null,
      attachments: [],
      reactions: [],
      localStatus: 'sending',
    })
    void transmit(channelId, nonce, text, replyTo?.id, onSlowMode)
  }

  /** Başarısız mesajı AYNI nonce ile yeniden gönderir. */
  function retry(msg: MessageDto, onSlowMode?: (seconds: number | null) => void) {
    if (!msg.nonce) return
    messagesStore.patchPending(msg.channelId, msg.nonce, {
      localStatus: 'sending',
      localError: undefined,
    })
    void transmit(msg.channelId, msg.nonce, msg.content, msg.replyToId ?? undefined, onSlowMode)
  }

  /** Yalnız yerelden kaldırır (sunucuya hiçbir şey gitmez). */
  function discard(msg: MessageDto) {
    if (!msg.nonce) return
    aborts.get(msg.nonce)?.abort()
    messagesStore.removePending(msg.channelId, msg.nonce)
  }

  return { sendText, retry, discard }
}
