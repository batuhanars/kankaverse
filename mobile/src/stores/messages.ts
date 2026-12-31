import { create } from 'zustand';
import { reachedDeviceBoundary, visibleMessages } from '@kankaverse/e2ee-client';
import { messagesApi, type MessageDto } from '@/api/messages';
import { hydratePage, openE2eeChannel, syncReadE2eeChannel } from '@/stores/e2ee';

// web/src/stores/messages.ts deseni birebir taşındı — backend `desc` (yeni→eski) döner, store
// ASC (eski→yeni) tutar; ekranlar kendi render sırasına göre çevirir. `setMessages` ilk sayfa,
// `prependOlder` yukarı-kaydır sayfalaması, `appendMessage` WS + optimistik kendi mesajı (id
// bazlı mükerrer önleme — gönderdikten hemen sonra `message.created` WS echo'su da gelir).
interface ChannelMessageState {
  messages: MessageDto[];
  hasMore: boolean;
  /** E5b Parça C: bu sohbette cihaz öncesi (gizlenen) şifreli mesaj var; listenin başında tek satır bilgi. */
  hiddenBefore?: boolean;
}

interface MessagesState {
  byChannel: Record<string, ChannelMessageState>;
  // Mention gösterimi (contract §4.4) — kanal başına bilinen userId -> username. Kesin bir üye
  // listesi ucu contract §3 tablosunda yok; bilinen yazarlardan best-effort inşa edilir (web'in
  // DmList `lastMsgResolver` deseniyle aynı "bilinmeyen'e düş" mantığı).
  knownUsers: Record<string, Record<string, string>>; // channelId -> userId -> username

  fetchInitial: (channelId: string) => Promise<void>;
  fetchOlder: (channelId: string) => Promise<void>;
  appendMessage: (message: MessageDto) => void;
  /** C29 — geçici (iyimser) mesaj yaşam döngüsü; yalnız bellekte. */
  addPending: (message: MessageDto) => void;
  patchPending: (channelId: string, nonce: string, patch: Partial<MessageDto>) => void;
  removePending: (channelId: string, nonce: string) => void;
  updateMessage: (message: MessageDto) => void;
  /** WS tepki olayının yansıması — sunucu yalnız delta yayar, toplamı istemci tutar. */
  /** M1h — sabitleme durumu (soket deltası). `pinnedAt` null ise sabitleme kalkmış demektir. */
  applyPin: (channelId: string, messageId: string, pinnedAt: string | null) => void;
  applyReaction: (
    channelId: string,
    messageId: string,
    emoji: string,
    added: boolean,
    mine: boolean,
  ) => void;
  removeMessage: (channelId: string, messageId: string) => void;
  /** C84: `tombstone` → mesaj yerinde kalır, gövdesi soyulur; değilse (ortam kanalı) listeden çıkar. */
  applyDelete: (channelId: string, messageId: string, tombstone: boolean) => void;
  seedKnownUser: (channelId: string, userId: string, username: string) => void;
  resolveUsername: (channelId: string, userId: string) => string | undefined;
}

/** Şifreli sayfa için daha eski sayfa yükleyici (motor MLS sırası için gerekirse geriye gider). */
const olderLoader = (channelId: string) => (before: string) => messagesApi.list(channelId, before);

function learnAuthors(channelId: string, messages: MessageDto[], known: Record<string, Record<string, string>>) {
  const map = { ...(known[channelId] ?? {}) };
  for (const m of messages) {
    map[m.author.id] = m.author.username;
  }
  return { ...known, [channelId]: map };
}

/** C84: yerelde iz hâline çevirme; sunucunun `stripDeleted`'ı ile aynı alanlar boşalır. */
function toTombstone(m: MessageDto): MessageDto {
  return {
    ...m,
    deleted: true,
    content: '',
    attachments: [],
    reactions: [],
    embeds: null,
    mentions: [],
    mentionsEveryone: false,
    replyTo: null,
    replyToId: null,
    pinnedAt: null,
    editedAt: null,
    encrypted: undefined,
    ciphertext: undefined,
    frankingTag: undefined,
    e2eeStatus: undefined,
  };
}

export const useMessagesStore = create<MessagesState>((set, get) => ({
  byChannel: {},
  knownUsers: {},

  async fetchInitial(channelId) {
    // E1: şifreli DM'de önce Welcome'lar işlenir ki mesajlar doğru epoch'ta çözülsün (şifresizde no-op).
    await openE2eeChannel(channelId);
    const raw = await messagesApi.list(channelId);
    const fetched = await hydratePage(channelId, raw, olderLoader(channelId));
    void syncReadE2eeChannel(channelId); // mesajlar çözüldükten SONRA commit senkronu (sıra önemli)
    // E5b Parça C: cihaz öncesi, yerelde çözümü olmayan şifreli mesaj HİÇ çizilmez (kural e2ee-client'ta).
    const visible = visibleMessages(fetched);
    const ascending = [...visible].reverse();
    set((s) => ({
      byChannel: {
        ...s.byChannel,
        [channelId]: {
          // C29: yerel geçici/başarısız mesajlar sunucu listesinde yok; yenilemede kaybolmasın.
          messages: [...ascending, ...(s.byChannel[channelId]?.messages ?? []).filter((m) => m.localStatus)],
          // Sayfanın tamamı cihaz öncesiyse daha eskisi istenmez (sonsuz yükleme olmasın).
          hasMore: raw.length === 50 && !reachedDeviceBoundary(fetched),
          hiddenBefore: visible.length !== fetched.length,
        },
      },
      knownUsers: learnAuthors(channelId, fetched, s.knownUsers),
    }));
  },

  async fetchOlder(channelId) {
    const current = get().byChannel[channelId];
    const oldest = current?.messages[0];
    if (!oldest) return;
    const raw = await messagesApi.list(channelId, oldest.id);
    const fetched = await hydratePage(channelId, raw, olderLoader(channelId));
    const visible = visibleMessages(fetched);
    const ascending = [...visible].reverse();
    set((s) => {
      const prev = s.byChannel[channelId];
      const existing = prev?.messages ?? [];
      return {
        byChannel: {
          ...s.byChannel,
          [channelId]: {
            messages: [...ascending, ...existing],
            hasMore: raw.length === 50 && !reachedDeviceBoundary(fetched),
            hiddenBefore: !!prev?.hiddenBefore || visible.length !== fetched.length,
          },
        },
        knownUsers: learnAuthors(channelId, fetched, s.knownUsers),
      };
    });
  },

  appendMessage(message) {
    set((s) => {
      const current = s.byChannel[message.channelId]?.messages ?? [];
      // C29: aynı nonce'lu geçici mesaj varsa YERİNDE gerçeğiyle değiştir (sıra kaymaz). HTTP cevabı
      // ve WS yayını hangisi önce gelirse gelsin tek mesaj kalır: ikincisi aşağıdaki id dedup'a takılır.
      if (message.nonce) {
        const pendingIdx = current.findIndex((m) => m.localStatus && m.nonce === message.nonce);
        if (pendingIdx !== -1) {
          const next = [...current];
          if (current.some((m) => m.id === message.id)) next.splice(pendingIdx, 1);
          else next[pendingIdx] = message;
          return {
            byChannel: {
              ...s.byChannel,
              [message.channelId]: { ...s.byChannel[message.channelId], messages: next },
            },
            knownUsers: learnAuthors(message.channelId, [message], s.knownUsers),
          };
        }
      }
      if (current.find((m) => m.id === message.id)) {
        return s; // mükerrer (kendi gönderdiğim + WS echo)
      }
      return {
        byChannel: {
          ...s.byChannel,
          [message.channelId]: {
            messages: [...current, message],
            hasMore: s.byChannel[message.channelId]?.hasMore ?? false,
          },
        },
        knownUsers: learnAuthors(message.channelId, [message], s.knownUsers),
      };
    });
  },

  addPending(message) {
    set((s) => {
      const state = s.byChannel[message.channelId];
      return {
        byChannel: {
          ...s.byChannel,
          [message.channelId]: {
            messages: [...(state?.messages ?? []), message],
            hasMore: state?.hasMore ?? false,
          },
        },
      };
    });
  },

  patchPending(channelId, nonce, patch) {
    set((s) => {
      const current = s.byChannel[channelId]?.messages;
      const idx = current?.findIndex((m) => m.localStatus && m.nonce === nonce) ?? -1;
      if (!current || idx === -1) return s;
      const next = [...current];
      next[idx] = { ...current[idx], ...patch };
      return { byChannel: { ...s.byChannel, [channelId]: { ...s.byChannel[channelId], messages: next } } };
    });
  },

  removePending(channelId, nonce) {
    set((s) => {
      const current = s.byChannel[channelId]?.messages;
      if (!current) return s;
      return {
        byChannel: {
          ...s.byChannel,
          [channelId]: {
            ...s.byChannel[channelId],
            messages: current.filter((m) => !(m.localStatus && m.nonce === nonce)),
          },
        },
      };
    });
  },

  updateMessage(message) {
    set((s) => {
      const current = s.byChannel[message.channelId]?.messages;
      if (!current) return s;
      const idx = current.findIndex((m) => m.id === message.id);
      if (idx === -1) return s;
      const next = [...current];
      next[idx] = message;
      return {
        byChannel: { ...s.byChannel, [message.channelId]: { ...s.byChannel[message.channelId], messages: next } },
      };
    });
  },

  /**
   * M1d-C — WS `reaction.added` / `reaction.removed` yansıması.
   *
   * Sunucu tepki olayında **mesajın tamamını değil**, yalnız `{ messageId, emoji, userId }` yayar
   * (`messages.controller.ts` `broadcastReaction`) — yani toplamı istemci güncelliyor. Bu yüzden
   * `updateMessage` kullanılamaz; sayaç burada elle artırılıp azaltılıyor.
   *
   * `mine` = olayın sahibi ben miyim: `reactedByMe` yalnız o zaman değişir, başkasının tepkisi
   * benim vurgumu bozmamalı.
   */
  applyReaction(channelId, messageId, emoji, added, mine) {
    set((s) => {
      const current = s.byChannel[channelId]?.messages;
      if (!current) return s;
      const idx = current.findIndex((m) => m.id === messageId);
      if (idx === -1) return s;

      const message = current[idx];
      const reactions = [...(message.reactions ?? [])];
      const rIdx = reactions.findIndex((r) => r.emoji === emoji);

      if (added) {
        if (rIdx === -1) reactions.push({ emoji, count: 1, reactedByMe: mine });
        else
          reactions[rIdx] = {
            ...reactions[rIdx],
            count: reactions[rIdx].count + 1,
            reactedByMe: reactions[rIdx].reactedByMe || mine,
          };
      } else if (rIdx !== -1) {
        const next = reactions[rIdx].count - 1;
        // Son tepki de kalkınca pill'i tamamen kaldır — "0" gösteren rozet bırakma.
        if (next <= 0) reactions.splice(rIdx, 1);
        else
          reactions[rIdx] = {
            ...reactions[rIdx],
            count: next,
            reactedByMe: mine ? false : reactions[rIdx].reactedByMe,
          };
      }

      const messages = [...current];
      messages[idx] = { ...message, reactions };
      return { byChannel: { ...s.byChannel, [channelId]: { ...s.byChannel[channelId], messages } } };
    });
  },

  applyPin(channelId, messageId, pinnedAt) {
    set((s) => {
      const current = s.byChannel[channelId]?.messages;
      if (!current) return s;
      const idx = current.findIndex((m) => m.id === messageId);
      // Mesaj yüklü sayfada değilse yapacak bir şey yok — sabitlenenler ekranı listeyi zaten
      // sunucudan çekiyor, store'a hayalet kayıt eklenmez.
      if (idx === -1) return s;
      const messages = [...current];
      messages[idx] = { ...current[idx], pinnedAt };
      return { byChannel: { ...s.byChannel, [channelId]: { ...s.byChannel[channelId], messages } } };
    });
  },

  applyDelete(channelId, messageId, tombstone) {
    if (!tombstone) {
      get().removeMessage(channelId, messageId);
      return;
    }
    set((s) => {
      const current = s.byChannel[channelId]?.messages;
      if (!current || !current.some((m) => m.id === messageId)) return s;
      const messages = current.map((m) => (m.id === messageId ? toTombstone(m) : m));
      return { byChannel: { ...s.byChannel, [channelId]: { ...s.byChannel[channelId], messages } } };
    });
  },

  removeMessage(channelId, messageId) {
    set((s) => {
      const current = s.byChannel[channelId]?.messages;
      if (!current) return s;
      return {
        byChannel: {
          ...s.byChannel,
          [channelId]: { ...s.byChannel[channelId], messages: current.filter((m) => m.id !== messageId) },
        },
      };
    });
  },

  seedKnownUser(channelId, userId, username) {
    set((s) => ({
      knownUsers: { ...s.knownUsers, [channelId]: { ...(s.knownUsers[channelId] ?? {}), [userId]: username } },
    }));
  },

  resolveUsername(channelId, userId) {
    return get().knownUsers[channelId]?.[userId];
  },
}));
