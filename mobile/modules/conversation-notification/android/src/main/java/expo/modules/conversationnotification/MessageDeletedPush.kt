package expo.modules.conversationnotification

import android.content.Context
import java.util.Collections

/**
 * C84 §2.1: v2 `message_deleted` push'u. JS'i BEKLEMEDEN, `super.onMessageReceived`'dan ONCE islenir (C72 dersi:
 * dusuk bellekte JS ayaga kalkmadan surec olabiliyor). Ag yok, oturum yok, yalniz gorunen bildirim duzenlenir
 * (MIUI dondurma kurali). Icerik yok: yalniz sohbet ve mesaj kimligi gelir.
 */
internal object MessageDeletedPush {
  private const val RECENT_MAX = 64

  class Incoming(val conversationId: String, val messageId: String)

  /**
   * Son silinen mesaj kimlikleri (surec omru, en cok [RECENT_MAX]). Gonderen mesaji cok hizli silerse silme push'u,
   * sifre cozme penceresinde (PushHold, 8 sn) bekleyen asil bildirimden ONCE gelebilir; o durumda gec gelen cizim
   * [ConversationNotifier.show]'da atlanir.
   */
  private val recent: MutableSet<String> = Collections.synchronizedSet(
    Collections.newSetFromMap(object : LinkedHashMap<String, Boolean>() {
      override fun removeEldestEntry(eldest: MutableMap.MutableEntry<String, Boolean>?) = size > RECENT_MAX
    }),
  )

  fun parse(data: Map<String, String>): Incoming? {
    val p = PushHold.v2Payload(data) ?: return null
    if (p.optString("kind") != "message_deleted") return null
    val conversationId = PushHold.str(p, "conversationId") ?: return null
    val messageId = PushHold.str(p, "messageId") ?: return null
    return Incoming(conversationId, messageId)
  }

  fun handle(context: Context, incoming: Incoming) {
    recent.add(incoming.messageId)
    ConversationNotifier.removeMessage(context, incoming.conversationId, incoming.messageId)
  }

  fun wasDeleted(messageId: String?): Boolean = messageId != null && recent.contains(messageId)
}
