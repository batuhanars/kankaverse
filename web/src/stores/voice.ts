import { defineStore } from 'pinia'
import { ref, watch } from 'vue'
import {
  Room,
  RoomEvent,
  ParticipantEvent,
  Track,
  type RemoteTrack,
  type LocalVideoTrack,
  type LocalTrackPublication,
  type RemoteTrackPublication,
  type Participant,
  type RemoteParticipant,
} from 'livekit-client'
// D52 (R17 §4) — `TrackSource` protobuf'un SAYISAL enum'ı (`@livekit/protocol`, livekit-client'ın
// kendi bağımlılığı — yeni paket eklenmedi); `Track.Source` (livekit-client) STRING enum'dur
// ("camera") ve `ParticipantPermission.canPublishSources`in taşıdığı değerlerle EŞLEŞMEZ. Aynı
// tuzak mobile/src/stores/voice.ts'de not edildi (M4f §3.2) — burada da aynı ayrımı koru.
import { TrackSource } from '@livekit/protocol'
import { voiceApi, type VoiceParticipantDto } from '@/api/voice'
import { useToastStore } from '@/stores/toast'
import { useAuthStore } from '@/stores/auth'
import { useCallStore } from '@/stores/call'
import { useCallSounds } from '@/composables/useCallSounds'
import { i18n } from '@/i18n'
import { recordRecentVoiceChannel } from '@/utils/recentVoiceChannels'
import { useDmStore } from '@/stores/dm'
import {
  CALL_E2EE_UPDATE_REQUIRED,
  CallE2eeError,
  callE2eeSupported,
  prepareCallCrypto,
  updateRequiredKey,
  watchDecryptErrors,
  type CallCrypto,
} from '@/utils/callE2ee'

export interface VoiceParticipant {
  userId: string
  username: string
  avatarUrl: string | null
}

export interface RoomMember extends VoiceParticipant {
  isLocal: boolean
}

// C4 — aktif video track girişi (kamera veya ekran; bir katılımcı her ikisine de sahip olabilir)
export interface VideoTrackEntry {
  participantId: string
  username: string
  avatarUrl: string | null
  isLocal: boolean
  trackKind: 'camera' | 'screen'
  track: RemoteTrack | LocalVideoTrack
}

// D39 §5 — bekleyen katılımcı (biz odadayız, o henüz katılmadı): gerçek bir RoomMember değil,
// DM kanalından bilinen ad/avatar. Yalnız DmCallPanel üretir.
// M4z §E — artık ÇOĞUL kullanılır: 1-1'de tek karşı taraf, grup DM'de odada olmayan her üye.
// `ringing` yalnız 1-1'de true (davet çalıyor); grup üyesi için "Çalıyor…" iddia edilmez — bilgi yok.
// 🔴 D71 kozmetik (2026-09-21) — `noAnswer` yalnız 1-1'de, zil susup 30 sn dolduğunda true: kutucuk
// kalır, "Çalıyor…" yerine "Cevap vermedi." basar. Grup dalı hiç doldurmaz (opsiyonel, undefined=false).
export interface PendingPeer {
  username: string
  avatarUrl: string | null
  ringing: boolean
  noAnswer?: boolean
}

// Kart ızgarası/sahnesi için kutucuk: video track'i olan tile video, olmayan avatar, katılmamış
// olan (ring) pending. VoiceRoomView/DmCallPanel (ızgara/sahne/şerit) ve VoiceTile arasında
// paylaşılan tip. Her varyant `member`/`entry`/`peer`'ı (opsiyonel-undefined dahil) taşır ki
// tüketiciler union'ı daraltmadan optional-chaining ile okuyabilsin.
export type VoiceTileData =
  | {
      key: string
      kind: 'video'
      member: RoomMember | null
      entry: VideoTrackEntry
      peer?: undefined
    }
  | { key: string; kind: 'avatar'; member: RoomMember; entry?: undefined; peer?: undefined }
  | { key: string; kind: 'pending'; member?: undefined; entry?: undefined; peer: PendingPeer }

// D39 §2/§11 — leave() sırasında hâlâ çalıyorsak karşı tarafa call_cancel bildirmek için enjekte
// edilen kanca. useSocket.ts (zaten bu store'u import ediyor) bunu bağlar — tersi yönde bir import
// (voice.ts → useSocket.ts) döngüsel bağımlılık olurdu, o yüzden çağrı burada değil dışarıdan gelir.
// 🔴 M4z §F — `kind` parametresi: grup çağrısında 1-1'in `voice:call_cancel`i KULLANILAMAZ
// (sunucuda `otherDmMember` tek bir "karşı taraf" bulur, grup kanalında rastgele bir üyeye
// giderdi). Hangi event'in gideceğine useSocket.ts karar verir; kapanış noktası burada TEK kalır.
let onLeaveWhileRinging: ((channelId: string, kind: 'dm' | 'group') => void) | null = null
export function setLeaveWhileRingingHandler(fn: (channelId: string, kind: 'dm' | 'group') => void) {
  onLeaveWhileRinging = fn
}

/**
 * Voice store — LiveKit ses kanalları (audio-only v1).
 * İki katman:
 *  - participantsByChannel: ChannelPanel'de "kanalda kim var" (WS + ilk GET ile beslenir) — herkes görür.
 *  - Yerel bağlantı: connectedChannelId + Room (yalnız bağlı kullanıcı; mute/konuşan göstergesi).
 * Sözleşme: contracts/SPRINT_V2_LIVEKIT_CONTRACT.md.
 */
export const useVoiceStore = defineStore('voice', () => {
  // Panel görünümü: kanal → katılımcılar (bağlı olmasak da)
  const participantsByChannel = ref<Record<string, VoiceParticipant[]>>({})

  // Yerel bağlantı durumu
  const connectedChannelId = ref<string | null>(null)
  const connecting = ref(false)
  // REV-8: bağlanılan kanal (connect tamamlanana dek UI "bağlanıyor" kartı göstersin)
  const connectingChannelId = ref<string | null>(null)
  // REV-13: bağlanma anı (görüşme süresi sayacı için)
  const connectedAt = ref<number | null>(null)
  // REV-12: DM/grup çağrısında tek kişi kalınca otomatik bitir
  let autoEndWhenAlone = false
  let aloneTimer: ReturnType<typeof setTimeout> | null = null
  // D39 §4 — oda-önce modelde arayan odaya hemen girip yalnız başlar (klasik modelde hiç
  // yalnız kalmıyordu). Tek sabit bunu sessizce "cevapsız arama süresi"ne çevirirdi (60sn'de
  // düşerdi). İkiye ayrılır — referans: mobile/src/stores/voice.ts §3.3.
  const ALONE_TIMEOUT_NEVER_JOINED_MS = 3 * 60_000 // hiç kimse katılmadı (arayan bekliyor)
  const ALONE_TIMEOUT_LEFT_MS = 60_000 // biri katılıp sonra çıktı (eski davranış)
  // D39 §4 — karşı taraf bu oturumda BİR KEZ bile odaya katıldı mı (hangi zaman aşımının
  // uygulanacağını belirler). join() başında sıfırlanır, refreshRoomParticipants'ta 2+ katılımcı
  // görülünce set edilir.
  let peerEverJoined = false
  const isMuted = ref(false)
  const canPublish = ref(false)
  // C4 — video yetenek bayrakları (build-dark: false; sunucu açınca true olur → UI belirir)
  const canPublishCamera = ref(false)
  const canPublishScreen = ref(false)
  // C4 — yerel video yayın durumları
  const isCameraOn = ref(false)
  const isScreenSharing = ref(false)
  // C4 — aktif video track'leri (kamera + ekran); her giriş bir katılımcı × track-tipi satırı
  const videoTracks = ref<VideoTrackEntry[]>([])
  const error = ref('')
  // Varsayılan tercih: seste olmasak da mikrofon/sağırlık durumu (kalıcı). Bir kanala/aramaya
  // katılınca uygulanır; seste değilken alt bardaki düğmeler bu tercihi değiştirir.
  const preferMuted = ref(localStorage.getItem('kv.voice.preferMuted') === '1')
  const preferDeafened = ref(localStorage.getItem('kv.voice.preferDeafened') === '1')
  // Cihaz tercihleri (kalıcı): giriş (mikrofon) + çıkış (hoparlör) deviceId + çıkış sesi (0–1).
  const inputDeviceId = ref(localStorage.getItem('kv.voice.inputDevice') || 'default')
  const outputDeviceId = ref(localStorage.getItem('kv.voice.outputDevice') || 'default')
  const outputVolume = ref(clampVol(Number(localStorage.getItem('kv.voice.outputVolume') ?? '1')))
  // ActiveSpeakers (yalnız bağlı oda) — userId seti
  const speakingUserIds = ref<Set<string>>(new Set())
  // Kendini sağırlaştır: tüm gelen sesi + kendi mikrofonunu kapatır
  const isDeafened = ref(false)
  // Mikrofon açılamadı nedeni: 'insecure' (güvenli olmayan bağlam, getUserMedia yok) | 'denied' (izin/cihaz) | ''
  const micError = ref<'' | 'insecure' | 'denied'>('')
  // Bağlı odanın CANLI katılımcıları (LiveKit Room'dan; webhook'tan bağımsız, güvenilir)
  const roomParticipants = ref<RoomMember[]>([])
  // Mikrofonu kapalı uzak katılımcılar (TrackMuted/Unmuted)
  const mutedUserIds = ref<Set<string>>(new Set())
  // R11: moderatör (server) susturması — self/track mute'tan AYRI. WS ile beslenir.
  // R16 §3.1 — kanal-scoped: participantsByChannel/broadcastingByChannel ile AYNI desen. Flat tek
  // Set olsaydı, ChannelPanel'de aynı anda render edilen BİRDEN FAZLA VoiceParticipantList (her
  // GUILD_VOICE kanalı kendi bileşenini açar) hidrasyonda birbirinin susturma kaydını ezerdi —
  // moderatör bağlı olmadığı bir kanalın listesini açtığında yanlış kanalın mute kaydı sızardı.
  const serverMutedUserIdsByChannel = ref<Record<string, Set<string>>>({})
  // #1 — Yayın durumu: kanal → yayın yapan userId'ler (WS voice.broadcast_started/stopped ile beslenir)
  const broadcastingByChannel = ref<Record<string, Set<string>>>({})

  // LiveKit Room — reaktif değil (kompleks nesne)
  let room: Room | null = null
  // E8 — bu arama uçtan uca şifreli mi (rozet) + çözme hatası kesintisiz sürüyor mu (§6 decryptFailing)
  const callEncrypted = ref(false)
  const callDecryptFailing = ref(false)
  // E8 — şifreli aramanın anahtar düzeni ve ait olduğu kanal (bağlanırken de dolu: commit o arada gelebilir)
  let callCrypto: CallCrypto | null = null
  let callCryptoChannelId: string | null = null
  // Görüntülü arama niyeti: join() sonrası kamera açılacaksa true (tek seferlik)
  let pendingCameraStart = false
  // D52 (R17 §4) — `LocalTrackUnpublished` (kaynak Camera) SDK'nın BİZDEN mi (toggleCamera) yoksa
  // SUNUCUDAN mı (moderatör stopBroadcast / mute → izin düşer) geldiğini AYIRT ETMEZ; ikisi de aynı
  // olayı ateşler (referans: mobile/src/stores/voice.ts `localCameraStopping` — mantık taşındı, kod
  // kopyalanmadı). Bu bayrak true iken gelen olay "zaten bizim işimiz", tekrar iş yapılmaz.
  let localCameraStopping = false
  // Bağlı uzak ses elementleri (sağırlaştırma için muted toggle'lanır)
  const remoteAudioEls = new Set<HTMLMediaElement>()
  // Sağırlaştırma öncesi mute durumu (kaldırınca geri yükle)
  let muteBeforeDeafen = false

  /** E8 — şifrelenebilen arama: 1-1 DM ya da grup DM (ortam ses kanalı değil). */
  function isDmCall(channelId: string): boolean {
    return useDmStore().channels.some(
      (c) => c.id === channelId && (c.type === 'DM' || c.type === 'GROUP_DM'),
    )
  }

  /** Kanalın arama durumunu sıfırlar (gruptan ayrılınca/çıkarılınca güncelleme gelmez, eski görüntü kalmasın). */
  function clearChannelPresence(channelId: string) {
    participantsByChannel.value[channelId] = []
    channelStartedAt.value[channelId] = null
  }

  /** E8 §4.2 — kanalın MLS grubu değişti (commit/cihaz/Welcome): o kanalda şifreli arama varsa anahtarı tazele. */
  function refreshCallKey(channelId: string) {
    if (callCrypto && callCryptoChannelId === channelId) void callCrypto.refresh()
  }

  function isConnectedTo(channelId: string): boolean {
    return connectedChannelId.value === channelId
  }

  function clearError() {
    error.value = ''
  }

  function participantsFor(channelId: string): VoiceParticipant[] {
    return participantsByChannel.value[channelId] ?? []
  }

  // REV-13b: kanal aktif-başlangıcı (ms epoch) → sidebar süre sayacı
  const channelStartedAt = ref<Record<string, number | null>>({})
  function startedAtFor(channelId: string): number | null {
    return channelStartedAt.value[channelId] ?? null
  }

  // ── Panel listesi (WS + ilk yük) ────────────────────────────────────────────
  async function loadParticipants(channelId: string) {
    try {
      const res = await voiceApi.getParticipants(channelId)
      participantsByChannel.value[channelId] = res.data.participants.map(toParticipant)
      channelStartedAt.value[channelId] = res.data.startedAt // REV-13b
      // R16 §3.1 — kalıcı susturma hidrasyonu: sayfa yenilense de, moderatör bu kanala hiç
      // bağlanmamış olsa da liste doğru gelir. addServerMute/removeServerMute'in bağlı-oda kapısına
      // TAKILMAZ (kasıtlı — DUR/bildir maddesi bu ayrımı netleştirmek içindi); WS olayları bu
      // girdiyi güncellemeye devam eder (kanal ID aynı map anahtarını hedefler).
      serverMutedUserIdsByChannel.value = {
        ...serverMutedUserIdsByChannel.value,
        [channelId]: new Set(res.data.mutedUserIds),
      }
    } catch {
      participantsByChannel.value[channelId] = []
      channelStartedAt.value[channelId] = null
    }
  }

  function addParticipant(channelId: string, p: VoiceParticipant) {
    const list = participantsByChannel.value[channelId] ?? []
    if (!list.some((x) => x.userId === p.userId)) {
      participantsByChannel.value[channelId] = [...list, p]
    }
    // REV-13b: ilk katılımcı gözlemlendiğinde başlangıç yoksa şimdi (yaklaşık)
    if (!channelStartedAt.value[channelId]) {
      channelStartedAt.value[channelId] = Date.now()
    }
  }

  // ── R11: moderatör (server) susturması ────────────────────────────────────
  // WS voice.participant_muted/unmuted — CANLI güncelleme. connectedChannelId !== channelId erken
  // dönüşü KORUNUR (R16 §3.1 sözleşmesi): bu iki fonksiyon yalnız o an bağlı olduğumuz kanal için WS
  // olaylarını uygular — anlamı DEĞİŞMEDİ. Hidrasyon (loadParticipants, aşağıda) bu kapıya TAKILMAZ,
  // ayrı bir yol olarak kanal-scoped map'e doğrudan yazar (bağlı olunmayan kanal için de geçerli).
  function addServerMute(channelId: string, userId: string) {
    if (connectedChannelId.value !== channelId) return
    const s = new Set(serverMutedUserIdsByChannel.value[channelId] ?? [])
    s.add(userId)
    serverMutedUserIdsByChannel.value = { ...serverMutedUserIdsByChannel.value, [channelId]: s }
  }
  function removeServerMute(channelId: string, userId: string) {
    if (connectedChannelId.value !== channelId) return
    const s = new Set(serverMutedUserIdsByChannel.value[channelId] ?? [])
    s.delete(userId)
    serverMutedUserIdsByChannel.value = { ...serverMutedUserIdsByChannel.value, [channelId]: s }
  }
  function serverMutedUserIdsFor(channelId: string): Set<string> {
    return serverMutedUserIdsByChannel.value[channelId] ?? new Set()
  }
  function isServerMuted(userId: string): boolean {
    return connectedChannelId.value
      ? serverMutedUserIdsFor(connectedChannelId.value).has(userId)
      : false
  }

  // ── #1: Yayın durumu (WS voice.broadcast_started/stopped) ───────────────────
  function addBroadcast(channelId: string, userId: string) {
    const existing = broadcastingByChannel.value[channelId] ?? new Set<string>()
    const next = new Set(existing)
    next.add(userId)
    broadcastingByChannel.value = { ...broadcastingByChannel.value, [channelId]: next }
  }
  function removeBroadcast(channelId: string, userId: string) {
    const existing = broadcastingByChannel.value[channelId]
    if (!existing) return
    const next = new Set(existing)
    next.delete(userId)
    broadcastingByChannel.value = { ...broadcastingByChannel.value, [channelId]: next }
  }
  function isBroadcasting(channelId: string, userId: string): boolean {
    return broadcastingByChannel.value[channelId]?.has(userId) ?? false
  }
  function clearBroadcasts(channelId: string) {
    const copy = { ...broadcastingByChannel.value }
    delete copy[channelId]
    broadcastingByChannel.value = copy
  }

  function removeParticipant(channelId: string, userId: string) {
    const list = participantsByChannel.value[channelId]
    if (list) {
      const next = list.filter((x) => x.userId !== userId)
      participantsByChannel.value[channelId] = next
      if (next.length === 0) channelStartedAt.value[channelId] = null // REV-13b: boş → sıfırla
    }
  }

  // ── Yerel bağlantı ──────────────────────────────────────────────────────────
  async function join(
    channelId: string,
    opts?: { autoEndWhenAlone?: boolean; startWithCamera?: boolean },
  ) {
    if (connectedChannelId.value === channelId || connecting.value) return
    if (room) await leave()

    autoEndWhenAlone = opts?.autoEndWhenAlone ?? false
    pendingCameraStart = opts?.startWithCamera ?? false
    peerEverJoined = false // D39 §4 — yeni oturum, henüz kimse katılmadı
    connecting.value = true
    connectingChannelId.value = channelId
    error.value = ''
    try {
      // E8 §5.1 — DM/grup aramasında tarayıcı destekliyorsa "şifreleyebilirim" denir. Desteklemiyorsa
      // denmez: arama şifreliyse sunucu 426 döner (tarayıcı mesajı), şifresizse bugünkü gibi bağlanılır.
      const canEncrypt = isDmCall(channelId) && callE2eeSupported()
      const { data } = await voiceApi.getToken(
        channelId,
        canEncrypt ? { callE2ee: true } : undefined,
      )
      canPublish.value = data.canPublish
      canPublishCamera.value = data.canPublishCamera ?? false
      canPublishScreen.value = data.canPublishScreen ?? false

      // 🔴 E8 §4.3 (R7) — şifreli arama: anahtar türetilip yuvaya yazılır, Room şifreleme işçisiyle kurulur,
      // şifreleme connect'ten ÖNCE açılır. Herhangi biri tutmazsa fırlar → catch → bağlanılmaz (geri düşme yok).
      if (data.e2ee) {
        callCryptoChannelId = channelId
        callCrypto = await prepareCallCrypto(channelId, data.e2eeEpoch ?? 0, data.e2eeGeneration)
      }

      // Bit hızı: kanal ayarı publish varsayılanına uygulanır (audio-only maxBitrate, kbps→bps)
      room = new Room({
        publishDefaults: { audioPreset: { maxBitrate: (data.bitrate ?? 64) * 1000 } },
        ...callCrypto?.roomOptions,
      })
      wireRoom(room)
      if (callCrypto) {
        const onFailing = (failing: boolean) => (callDecryptFailing.value = failing)
        room.on(RoomEvent.EncryptionError, watchDecryptErrors(channelId, callCrypto, onFailing))
        await room.setE2EEEnabled(true)
        callEncrypted.value = true
      }
      await room.connect(data.url, data.token)
      // Tarayıcı autoplay kilidini katılım jesti açar; yine de garantiye al
      try {
        await room.startAudio()
      } catch {
        /* jest gerektirebilir; ses ilk etkileşimde açılır */
      }

      connectedChannelId.value = channelId
      connectedAt.value = Date.now() // REV-13: süre sayacı başlangıcı
      recordRecentVoiceChannel(channelId) // C31c: yayın penceresinin "Son kanallar" listesi
      useCallSounds().playConnect() // bağlandı blibi (her ses kanalına katılımda — Discord gibi)

      // İyimser self-add: sunucu mintToken'da emit yapar ama WS gecikmesi veya
      // dev'de webhook eksikliği olsa da panel listesi anında güncellenir.
      // addParticipant idempotent — sunucu emiti ile çakışmaz.
      const authStore = useAuthStore()
      const selfUser = authStore.user
      if (selfUser) {
        addParticipant(channelId, {
          userId: selfUser.id,
          username: selfUser.username ?? selfUser.id,
          avatarUrl: selfUser.avatarUrl ?? null,
        })
      }

      refreshRoomParticipants()
      // Konuşma dinleyicilerini bağla (yerel + mevcut uzaklar)
      attachSpeaking(room.localParticipant)
      for (const p of room.remoteParticipants.values()) attachSpeaking(p)

      // Varsayılan susturulmuş tercih → mikrofonu açma (sustur ile katıl)
      if (data.canPublish && !preferMuted.value) {
        try {
          // getUserMedia yalnız güvenli bağlamda (localhost/HTTPS) var; yoksa Firefox hiç sormaz
          if (!navigator.mediaDevices?.getUserMedia) throw new Error('insecure')
          await room.localParticipant.setMicrophoneEnabled(true, micCaptureOpts())
          isMuted.value = false
          micError.value = ''
        } catch (e) {
          // Mikrofon açılamadı → dinleyici kal + NEDENİ görünür yap (sessiz yutma yok)
          isMuted.value = true
          micError.value =
            !window.isSecureContext || (e as Error)?.message === 'insecure' ? 'insecure' : 'denied'
        }
      } else {
        // Karantina VEYA varsayılan-sustur: dinleyici modu
        isMuted.value = true
      }

      // Varsayılan sağırlık tercihi → katılınca uygula (gelen sesi de sustur)
      if (preferDeafened.value) {
        await applyDeafen(true)
      }

      // Görüntülü arama niyeti: kamera yetkisi varsa kamerayı aç (cihaz yoksa sessizce atla)
      if (pendingCameraStart && canPublishCamera.value && room) {
        pendingCameraStart = false
        try {
          const pub = await room.localParticipant.setCameraEnabled(true)
          // D51 — sunucu grant vermediğinde SDK publication DÖNDÜRMEYEBİLİR (aynı kontrol
          // toggleCamera'da da var). `pub` yoksa `isCameraOn` true YAZILMAZ — düğme "açık" derken
          // karşı tarafta hiçbir track olmaması bu satırla engellenir.
          if (pub) {
            isCameraOn.value = true
            if (pub.track) _addVideoTrack(room.localParticipant, pub.track as LocalVideoTrack)
          }
        } catch {
          // Kamera cihazı yok veya izin reddedildi — sessizce atla
        }
      } else {
        pendingCameraStart = false
      }
    } catch (e: unknown) {
      const err = e as { response?: { data?: { message?: string; error?: string } } }
      const code = err.response?.data?.error
      // E8 §6 — şifreli aramaya girilemedi: metin istemcide (web ve mobil aynı), toast ile görünür.
      const e2eeKey =
        e instanceof CallE2eeError
          ? e.i18nKey
          : code === CALL_E2EE_UPDATE_REQUIRED
            ? updateRequiredKey()
            : null
      if (e2eeKey) useToastStore().error(i18n.global.t(e2eeKey))
      // R10 — ses kanalı dolu: toast ile bildir (token-mint 403 CHANNEL_FULL).
      if (code === 'CHANNEL_FULL') {
        useToastStore().error(err.response?.data?.message ?? i18n.global.t('voice.channelFull'))
      }
      error.value = e2eeKey
        ? i18n.global.t(e2eeKey)
        : (err.response?.data?.message ?? 'Ses kanalına bağlanılamadı.')
      await leave()
    } finally {
      connecting.value = false
      connectingChannelId.value = null
    }
  }

  // D39 §2/§11 — kapanış tek nokta: hâlâ "çalıyor" durumundaysak (arayan kabul gelmeden ayrılıyor
  // — iptal düğmesi, "Bağlantıyı Kes", sekme kapama) karşı tarafın zilini de kesmemiz gerekir.
  // Guild ses kanalında outgoing hiç set olmadığından bu no-op'tur. `leave()` VE beklenmedik
  // `RoomEvent.Disconnected` yolu — her ikisi de buradan geçer, çağrı noktalarına serpilmez.
  function cancelRingingIfNeeded(channelId: string | null) {
    if (!channelId) return
    const callStore = useCallStore()
    // 🔴 D71 kozmetik (2026-09-21) — "cevap vermedi" bekleyen-kutucuk bilgisi de kapanış tek
    // noktasında temizlenir: zil çoktan sustuysa (`isRinging` zaten false) aşağıdaki erken çıkış
    // bunu atlardı, kutucuk bir sonraki DM açılışına kadar "Cevap vermedi." göstermeye devam ederdi.
    if (callStore.noAnswerChannelId === channelId) callStore.clearNoAnswer()
    if (!callStore.isRinging(channelId)) return
    // 🔴 M4z §F — grup dalı da BURADAN geçer (yeni bir kapanış noktası açılmadı). Grupta koşul
    // "kimse katılmamışsa" DEĞİL: üç kişilik grupta biri katılmışken bir başkası hâlâ çalıyor
    // olabilir; başlatan çıkarken onun da zili susmalı. Katılmış olan etkilenmez (iptal alıcıda
    // yalnız çalma sunumunu kapatır). Guild ses kanalında `outgoing` hiç set olmaz → no-op.
    onLeaveWhileRinging?.(channelId, callStore.outgoing?.kind ?? 'dm')
    callStore.clearOutgoing()
  }

  async function leave() {
    // İyimser: kendini panel listesinden hemen çıkar — webhook participant_left
    // gecikse de çıkan kişinin KENDİ sidebar'ı + süre sayacı anında düzelir.
    // Gözlemciler webhook → voice:<id> ile (presence aboneliği) canlı güncellenir.
    const leftChannelId = connectedChannelId.value
    // D39 blocker fix (PM 2026-08-07) — join() başarısız olursa (CHANNEL_FULL/ağ/LiveKit hatası)
    // room.connect() hiç tamamlanmadığından connectedChannelId hâlâ null'dur; join'in catch bloğu
    // yine de leave()'i çağırır. O yolda "çalıyor" durumu connectedChannelId'ye bakarak asla
    // temizlenmez → geri-zil sonsuza kadar çalar, iptal düğmesi no-op'a düşer (isConnectedTo false).
    // connectingChannelId join'in finally'sinde null'lanır ama BU satır finally'den ÖNCE (catch
    // içinden) çalışır, yani hedef kanalı hâlâ taşır — yalnız "çalıyor"u kapatmak için ona da bakıyoruz.
    // Geri kalan temizlik (katılımcı listesi/ayrılma sesi/voiceApi.leave) BİLEREK yalnız
    // leftChannelId'ye bağlı kalır: gerçekten bağlanmadıysak bunlar tetiklenmemeli (aşağıdaki
    // playDisconnect yorumu zaten bu niyeti koruyor).
    cancelRingingIfNeeded(leftChannelId ?? connectingChannelId.value)
    const selfId = useAuthStore().user?.id
    if (leftChannelId && selfId) {
      removeParticipant(leftChannelId, selfId)
      // #1: ayrılınca kendi yayın rozeti düşsün
      removeBroadcast(leftChannelId, selfId)
    }
    // Ayrıldı blibi — yalnız gerçekten bağlıydıysak (başarısız join'in catch→leave'inde çalmaz)
    if (leftChannelId) useCallSounds().playDisconnect()

    if (room) {
      try {
        await room.disconnect()
      } catch {
        /* yoksay */
      }
      room = null
    }

    // Dev-fix: LiveKit webhook localhost'a ulaşamadığında diğer istemcilerin presence
    // listelerini günceller. Best-effort — hata yutulur (bağlantı zaten kesildi).
    if (leftChannelId) {
      voiceApi.leave(leftChannelId).catch(() => {})
    }

    resetLocalState()
  }

  function resetLocalState() {
    connectedChannelId.value = null
    // E8 — şifreleme işçisi kapanır; anahtar yalnız onun belleğindeydi
    callCrypto?.dispose()
    callCrypto = null
    callCryptoChannelId = null
    callEncrypted.value = false
    callDecryptFailing.value = false
    connectedAt.value = null // REV-13
    autoEndWhenAlone = false // REV-12
    pendingCameraStart = false
    peerEverJoined = false // D39 §4
    if (aloneTimer) {
      clearTimeout(aloneTimer)
      aloneTimer = null
    }
    isMuted.value = false
    canPublish.value = false
    canPublishCamera.value = false
    canPublishScreen.value = false
    isCameraOn.value = false
    isScreenSharing.value = false
    videoTracks.value = []
    isDeafened.value = false
    micError.value = ''
    speakingUserIds.value = new Set()
    roomParticipants.value = []
    mutedUserIds.value = new Set()
    // R16 §3.1: serverMutedUserIdsByChannel BURADA sıfırlanmaz — artık kanal-scoped, ChannelPanel'de
    // hâlâ görünen DİĞER kanalların hidrate edilmiş susturma listelerini taşır. Ayrıldığımız kanalın
    // kendi girdisi zaten doğru kalır (son WS/hidrasyon durumunu yansıtır); bir sonraki loadParticipants
    // tazeler.
    remoteAudioEls.clear()
  }

  // LiveKit Participant → RoomMember (metadata'dan avatar)
  function toRoomMember(p: Participant, localId: string | undefined): RoomMember {
    let avatarUrl: string | null = null
    try {
      if (p.metadata) avatarUrl = JSON.parse(p.metadata)?.avatarUrl ?? null
    } catch {
      /* yoksay */
    }
    return {
      userId: p.identity,
      username: p.name || p.identity,
      avatarUrl,
      isLocal: p.identity === localId,
    }
  }

  function refreshRoomParticipants() {
    if (!room) {
      roomParticipants.value = []
      return
    }
    const localId = room.localParticipant?.identity
    const list: RoomMember[] = [toRoomMember(room.localParticipant, localId)]
    for (const p of room.remoteParticipants.values()) list.push(toRoomMember(p, localId))
    roomParticipants.value = list
    if (list.length >= 2) peerEverJoined = true // D39 §4 — mobile pariteti
  }

  // Konuşan setini tüm katılımcıların isSpeaking'inden yeniden kur (mute/unmute dayanıklı)
  function recomputeSpeaking() {
    if (!room) {
      speakingUserIds.value = new Set()
      return
    }
    const s = new Set<string>()
    if (room.localParticipant?.isSpeaking) s.add(room.localParticipant.identity)
    for (const p of room.remoteParticipants.values()) if (p.isSpeaking) s.add(p.identity)
    speakingUserIds.value = s
  }

  // Bir katılımcının konuşma değişimini dinle (çift bağlamayı önlemek için önce kaldır)
  function attachSpeaking(p: Participant) {
    p.off(ParticipantEvent.IsSpeakingChanged, recomputeSpeaking)
    p.on(ParticipantEvent.IsSpeakingChanged, recomputeSpeaking)
  }

  function setPreferMuted(v: boolean) {
    preferMuted.value = v
    localStorage.setItem('kv.voice.preferMuted', v ? '1' : '0')
  }
  function setPreferDeafened(v: boolean) {
    preferDeafened.value = v
    localStorage.setItem('kv.voice.preferDeafened', v ? '1' : '0')
  }

  async function toggleMute() {
    // Seste değilken: yalnız varsayılan tercihi çevir (sonraki katılışta uygulanır)
    if (!room) {
      setPreferMuted(!preferMuted.value)
      return
    }
    if (!canPublish.value) return
    const next = !isMuted.value
    try {
      await room.localParticipant.setMicrophoneEnabled(!next, next ? undefined : micCaptureOpts())
      isMuted.value = next
      setPreferMuted(next) // tercih son seçimi izler
      // Sağırken mikrofonu açmak sağırlığı da kaldırır (Discord deseni)
      if (!next && isDeafened.value) applyDeafen(false)
    } catch {
      // izin yoksa değiştirme
    }
  }

  // Kendini sağırlaştır: gelen tüm sesi sustur + mikrofonu kapat
  async function toggleDeafen() {
    // Seste değilken: yalnız varsayılan tercihi çevir
    if (!room) {
      setPreferDeafened(!preferDeafened.value)
      return
    }
    await applyDeafen(!isDeafened.value)
    setPreferDeafened(isDeafened.value)
  }

  // ── Cihaz seçimi (mikrofon/hoparlör) + çıkış sesi ──
  function micCaptureOpts(): { deviceId: string } | undefined {
    return inputDeviceId.value && inputDeviceId.value !== 'default'
      ? { deviceId: inputDeviceId.value }
      : undefined
  }
  function applySinkId(el: HTMLMediaElement) {
    const anyEl = el as HTMLMediaElement & { setSinkId?: (id: string) => Promise<void> }
    if (typeof anyEl.setSinkId !== 'function') return
    anyEl.setSinkId(outputDeviceId.value === 'default' ? '' : outputDeviceId.value).catch(() => {})
  }
  async function setInputDevice(id: string) {
    inputDeviceId.value = id
    localStorage.setItem('kv.voice.inputDevice', id)
    // Canlı: bağlı + mikrofon açıksa cihazı anında değiştir
    if (room && canPublish.value && !isMuted.value) {
      try {
        await room.switchActiveDevice('audioinput', id)
      } catch {
        /* yoksay */
      }
    }
  }
  function setOutputDevice(id: string) {
    outputDeviceId.value = id
    localStorage.setItem('kv.voice.outputDevice', id)
    for (const el of remoteAudioEls) applySinkId(el)
  }
  function setOutputVolume(v: number) {
    const vol = clampVol(v)
    outputVolume.value = vol
    localStorage.setItem('kv.voice.outputVolume', String(vol))
    for (const el of remoteAudioEls) el.volume = vol
  }

  async function applyDeafen(next: boolean) {
    isDeafened.value = next
    for (const el of remoteAudioEls) el.muted = next
    if (!room) return
    if (next) {
      // Sağırlaştır → mikrofonu kapat (önceki durumu hatırla)
      muteBeforeDeafen = isMuted.value
      if (canPublish.value && !isMuted.value) {
        try {
          await room.localParticipant.setMicrophoneEnabled(false)
          isMuted.value = true
        } catch {
          /* yoksay */
        }
      }
    } else {
      // Sağırlığı kaldır → mikrofonu sağırlık öncesi haline getir
      if (canPublish.value && !muteBeforeDeafen && isMuted.value) {
        try {
          await room.localParticipant.setMicrophoneEnabled(true)
          isMuted.value = false
        } catch {
          /* yoksay */
        }
      }
    }
  }

  // ── C4: video track listesi güncelleme yardımcıları ──────────────────────────
  function _participantMeta(p: Participant): { username: string; avatarUrl: string | null } {
    let avatarUrl: string | null = null
    try {
      if (p.metadata) avatarUrl = JSON.parse(p.metadata)?.avatarUrl ?? null
    } catch {
      /* yoksay */
    }
    return { username: p.name || p.identity, avatarUrl }
  }

  function _addVideoTrack(p: Participant, track: RemoteTrack | LocalVideoTrack) {
    const isLocal = p.identity === room?.localParticipant?.identity
    const trackKind: 'camera' | 'screen' =
      track.source === Track.Source.Camera ? 'camera' : 'screen'
    const { username, avatarUrl } = _participantMeta(p)
    // Aynı katılımcı + kind zaten varsa güncelle, yoksa ekle
    const existing = videoTracks.value.findIndex(
      (e) => e.participantId === p.identity && e.trackKind === trackKind,
    )
    const entry: VideoTrackEntry = {
      participantId: p.identity,
      username,
      avatarUrl,
      isLocal,
      trackKind,
      track,
    }
    if (existing >= 0) {
      videoTracks.value = videoTracks.value.map((e, i) => (i === existing ? entry : e))
    } else {
      videoTracks.value = [...videoTracks.value, entry]
    }
  }

  function _removeVideoTrack(participantId: string, trackKind: 'camera' | 'screen') {
    videoTracks.value = videoTracks.value.filter(
      (e) => !(e.participantId === participantId && e.trackKind === trackKind),
    )
  }

  // ── LiveKit Room olayları ─────────────────────────────────────────────────────
  function wireRoom(r: Room) {
    r.on(
      RoomEvent.TrackSubscribed,
      (track: RemoteTrack, _pub: RemoteTrackPublication, p: RemoteParticipant) => {
        if (track.kind === Track.Kind.Audio) {
          const el = track.attach() // <audio autoplay>
          el.style.display = 'none'
          el.muted = isDeafened.value // sağırsa yeni gelen sesi de sustur
          el.volume = outputVolume.value // çıkış sesi tercihi
          // Çıkış cihazı (hoparlör) tercihi — setSinkId destekleyen tarayıcılarda
          applySinkId(el)
          document.body.appendChild(el)
          remoteAudioEls.add(el)
        } else if (track.kind === Track.Kind.Video) {
          // C4: uzak video track geldi → listeye ekle
          _addVideoTrack(p, track)
        }
      },
    )
    r.on(
      RoomEvent.TrackUnsubscribed,
      (track: RemoteTrack, _pub: RemoteTrackPublication, p: RemoteParticipant) => {
        if (track.kind === Track.Kind.Audio) {
          track.detach().forEach((el) => {
            remoteAudioEls.delete(el)
            el.remove()
          })
        } else if (track.kind === Track.Kind.Video) {
          // C4: uzak video track düştü
          const trackKind = track.source === Track.Source.Camera ? 'camera' : 'screen'
          _removeVideoTrack(p.identity, trackKind)
        }
      },
    )
    // Konuşma algısı: per-participant IsSpeakingChanged (mute/unmute'a dayanıklı).
    // ActiveSpeakersChanged aggregate'ı mute/unmute döngüsünde kaçabiliyor; her
    // katılımcının isSpeaking'ini tarayıp seti yeniden kuruyoruz.
    r.on(RoomEvent.ActiveSpeakersChanged, recomputeSpeaking)
    // Odadaki canlı katılımcılar (bağlı kullanıcı için güvenilir kaynak)
    r.on(RoomEvent.ParticipantConnected, (p: Participant) => {
      attachSpeaking(p)
      refreshRoomParticipants()
      useCallSounds().playPeerJoin() // başkası kanala girdi (Discord gibi); self-join'de tetiklenmez
    })
    r.on(RoomEvent.ParticipantDisconnected, (p: Participant) => {
      // C4: ayrılan katılımcının video track'lerini temizle
      _removeVideoTrack(p.identity, 'camera')
      _removeVideoTrack(p.identity, 'screen')
      refreshRoomParticipants()
      recomputeSpeaking()
      useCallSounds().playPeerLeave() // başkası kanaldan çıktı
    })
    // Track mute/unmute. Mikrofon (audio) → mute göstergesi. Kamera/ekran (video) → LiveKit
    // bazı yollarda track'i unpublish etmek yerine MUTE eder (TrackUnsubscribed gelmez); o
    // durumda tile siyah kalmasın diye video girişini listeden çıkar/geri ekle (avatar dönsün).
    r.on(RoomEvent.TrackMuted, (pub, p: Participant) => {
      if (pub.kind === Track.Kind.Video) {
        _removeVideoTrack(p.identity, pub.source === Track.Source.Camera ? 'camera' : 'screen')
        return
      }
      const s = new Set(mutedUserIds.value)
      s.add(p.identity)
      mutedUserIds.value = s
    })
    r.on(RoomEvent.TrackUnmuted, (pub, p: Participant) => {
      if (pub.kind === Track.Kind.Video) {
        if (pub.track) _addVideoTrack(p, pub.track as RemoteTrack | LocalVideoTrack)
        return
      }
      const s = new Set(mutedUserIds.value)
      s.delete(p.identity)
      mutedUserIds.value = s
    })
    // D52 (R17 §4) 🔴 — yerel kamera track'i unpublish olduğunda (kaynak Camera) bunun BİZDEN
    // (toggleCamera) mi yoksa SUNUCUDAN mı (R11 stopBroadcast/mute → canPublishSources düşer, LiveKit
    // izni zorla düşürür) geldiğini SDK ayırt etmez — ikisi de aynı olayı ateşler. `localCameraStopping`
    // true iken bu bizim az önceki kapanışımız (toggleCamera zaten kendi state'ini yazdı, burada ikinci
    // kez iş yapılmaz). false iken gelen olay sunucu kaynaklı: R16 §3.2'nin video karşılığı — moderatör
    // yayını durdurunca (`stopBroadcast`) veya susturunca web kullanıcısının kamera düğmesi eskiden
    // "açık" göstermeye devam ediyordu (D52 kusuru). Kullanıcı gerekçe söylenmeden bilgilendirilir.
    r.on(RoomEvent.LocalTrackUnpublished, (pub: LocalTrackPublication) => {
      if (pub.source !== Track.Source.Camera) return
      if (localCameraStopping) return
      isCameraOn.value = false
      _removeVideoTrack(r.localParticipant.identity, 'camera')
      useToastStore().info(i18n.global.t('voice.cameraStoppedToast'))
    })
    // R16 §3.2 🔴 — server-mute/unmute'in ses karşılığı (mobile M4f'te kamera için yazılanın aynı
    // deseni: `mobile/src/stores/voice.ts` `ParticipantPermissionsChanged` bloğu — mantık taşındı,
    // kod kopyalanmadı). Bugüne dek `canPublish` yalnız join()'de mint yanıtından bir kez okunuyordu;
    // bağlıyken sunucu izni geri verse de istemci hiç haberdar olmuyordu (mikrofon düğmesi pasif
    // kalıyordu, susturma kalkınca yeniden bağlanmak GEREKİYORDU — bu sprintin asıl kusuru).
    // Yalnız YEREL katılımcı ilgimizi çeker; uzak katılımcıların izin değişimi burada görünür bir
    // şey değiştirmez (onların "susturuldu" rozeti serverMutedUserIdsByChannel + WS'ten gelir).
    r.on(RoomEvent.ParticipantPermissionsChanged, (_prev, participant: Participant) => {
      if (participant.identity !== r.localParticipant.identity) return
      // D52 §4 🔴 — kamera izninin CANLI karşılığı. `canPublishSources` boş/eksik gelirse LiveKit'te
      // "hepsi serbest" anlamına gelir (§0, R17 sözleşmesi) — ama istemci bunu ASLA "kamera izni var"
      // diye OKUMAZ (permissive default'u burada benimsemiyoruz, savunma derinliği): yalnız dizi
      // AÇIKÇA CAMERA içeriyorsa true. Boş dizi → false (fail-closed) — sunucu tarafı (§2) zaten
      // canPublish:true olan her çağrıda kaynak listesini doğru yazıyor; bu satır ikinci bir kilit.
      const nextCanPublishCamera =
        participant.permissions?.canPublishSources?.includes(TrackSource.CAMERA) ?? false
      canPublishCamera.value = nextCanPublishCamera
      const nextCanPublish = participant.permissions?.canPublish ?? false
      const wasCanPublish = canPublish.value
      canPublish.value = nextCanPublish
      if (nextCanPublish && !wasCanPublish) {
        // İzin geri geldi (susturma kaldırıldı). 🔴 `isMuted` BURADA yalnız OKUNUR — susturulmadan
        // önceki kendi tercihi budur (susturma sırasında bu değere hiç dokunulmadı, aşağıdaki `else`
        // dalına bakınız). preferMuted/isMuted true ise (kullanıcı zaten kendi isteğiyle kapalıydı)
        // mikrofon AÇILMAZ — sunucu izni geri vermek "mikrofonunu aç" demek değildir.
        if (!isMuted.value) {
          void (async () => {
            try {
              if (!navigator.mediaDevices?.getUserMedia) throw new Error('insecure')
              await room?.localParticipant.setMicrophoneEnabled(true, micCaptureOpts())
              micError.value = ''
            } catch (e) {
              // Cihaz/izin sorunu — dinleyici kal, nedeni göster (join()'deki aynı davranış)
              isMuted.value = true
              micError.value =
                !window.isSecureContext || (e as Error)?.message === 'insecure'
                  ? 'insecure'
                  : 'denied'
            }
          })()
        }
      }
      // else (izin düştü / susturuldu): `isMuted` KASITLI olarak değiştirilmez — kullanıcının kendi
      // mikrofon tercihini bu anda dondurmuş oluruz, izin geri gelince yukarıdaki dal onu okur.
      // LiveKit SFU izni düşünce zaten yerel track'i zorla unpublish eder (sustuktan sonra ses
      // gitmez); `canPublish=false` mikrofon düğmesini gizler (VoiceControlBar `v-if`).
    })
    r.on(RoomEvent.Disconnected, (reason?: unknown) => {
      // REV-7 teşhisi: kendiliğinden düşmenin NEDENİ konsola (DUPLICATE_IDENTITY,
      // SERVER_SHUTDOWN, ağ vb. — runtime'da görünür). Tekrar üreten kullanıcı paylaşır.
      console.warn('[voice] LiveKit Disconnected — reason:', reason)
      // Sunucu/ağ kaynaklı kopma (A4 acil pull dahil) → SİDEBAR presence'ı da temizle.
      // Yoksa removeParticipant ile atılan kullanıcı kanalda hayalet + sayaç olarak kalır
      // (resetLocalState yalnız bağlı-oda görünümünü temizler, kanal-presence map'ini DEĞİL).
      const leftChannelId = connectedChannelId.value
      cancelRingingIfNeeded(leftChannelId) // D39 §11 — beklenmedik kopma da "çalıyor"u susturmalı
      const selfId = useAuthStore().user?.id
      if (leftChannelId && selfId) {
        removeParticipant(leftChannelId, selfId)
        removeBroadcast(leftChannelId, selfId)
        voiceApi.leave(leftChannelId).catch(() => {}) // diğer istemcilere participant_left
      }
      room = null
      resetLocalState()
    })
  }

  // ── C4: kamera / ekran paylaşımı toggle ──────────────────────────────────────
  async function toggleCamera() {
    if (!room || !canPublishCamera.value) return
    const next = !isCameraOn.value
    if (!next) {
      // D52 — bu unpublish BİZDEN: aşağıdaki `LocalTrackUnpublished` dinleyicisi aynı olayı sunucu
      // kaynaklı unpublish (moderatör yayın-durdur/sustur) ile AYIRT EDEMEZ; bayrak "zaten
      // hallettik" der, dinleyici tekrar iş yapmaz (referans: mobile aynı deseni kullanıyor).
      localCameraStopping = true
    }
    try {
      const pub = await room.localParticipant.setCameraEnabled(next)
      if (next) {
        // D51 — sunucu grant vermediğinde SDK publication döndürmez; `pub` yoksa `isCameraOn` true
        // YAZILMAZ (düğme "kamera açık" der, karşı tarafta hiçbir track olmaz durumu engellenir).
        if (!pub) return
        isCameraOn.value = true
        if (pub.track) _addVideoTrack(room.localParticipant, pub.track as LocalVideoTrack)
      } else {
        isCameraOn.value = false
        _removeVideoTrack(room.localParticipant.identity, 'camera')
      }
    } catch {
      // izin reddedildi veya cihaz yok; durumu değiştirme
    } finally {
      localCameraStopping = false
    }
  }

  async function toggleScreen() {
    if (!room || !canPublishScreen.value) return
    const next = !isScreenSharing.value
    try {
      // D-web-1 (§3.5 addendum): ekran sesini de iste. Kullanıcı tarayıcının paylaşım
      // penceresinde ses kutusunu işaretlemezse `getDisplayMedia` ses track'i döndürmez —
      // livekit-client bunu sessizce atlar (hata FIRLATMAZ), paylaşım sessiz sürer (fail-soft).
      // Durdururken (next=false) SDK zaten hem ScreenShare hem ScreenShareAudio track'ini
      // birlikte unpublish ediyor (LocalParticipant.setTrackEnabled), ayrı kod gerekmiyor.
      const pub = await room.localParticipant.setScreenShareEnabled(
        next,
        next ? { audio: true } : undefined,
      )
      isScreenSharing.value = next
      // Yerel ekran track'ini de listeye yansıt
      if (next && pub?.track) {
        _addVideoTrack(room.localParticipant, pub.track as LocalVideoTrack)
      } else {
        _removeVideoTrack(room.localParticipant.identity, 'screen')
      }
    } catch {
      // Kullanıcı ekran seçimi iptal etti; durumu değiştirme
      isScreenSharing.value = false
      _removeVideoTrack(room?.localParticipant?.identity ?? '', 'screen')
    }
  }

  // REV-12/D39 §4: DM/grup çağrısında tek kişi (yalnız ben) kalınca otomatik bitir. Süre
  // `peerEverJoined`e göre ayrılır: karşı taraf hiç katılmadıysa (arayan çalıyor bekliyor) 3dk,
  // katılıp çıktıysa (eski davranış) 60sn. Biri katılırsa (length>1) sayaç iptal. Guild ses
  // kanalında uygulanmaz (autoEndWhenAlone=false).
  watch(
    () => roomParticipants.value.length,
    (len) => {
      if (aloneTimer) {
        clearTimeout(aloneTimer)
        aloneTimer = null
      }
      if (!autoEndWhenAlone || !connectedChannelId.value) return
      if (len === 1) {
        const timeoutMs = peerEverJoined ? ALONE_TIMEOUT_LEFT_MS : ALONE_TIMEOUT_NEVER_JOINED_MS
        aloneTimer = setTimeout(() => {
          if (autoEndWhenAlone && roomParticipants.value.length === 1) leave()
        }, timeoutMs)
      }
    },
  )

  return {
    callEncrypted,
    callDecryptFailing,
    refreshCallKey,
    clearChannelPresence,
    participantsByChannel,
    connectedChannelId,
    connecting,
    connectingChannelId,
    connectedAt,
    isMuted,
    canPublish,
    canPublishCamera,
    canPublishScreen,
    isCameraOn,
    isScreenSharing,
    videoTracks,
    error,
    preferMuted,
    preferDeafened,
    inputDeviceId,
    outputDeviceId,
    outputVolume,
    setInputDevice,
    setOutputDevice,
    setOutputVolume,
    speakingUserIds,
    isDeafened,
    micError,
    roomParticipants,
    mutedUserIds,
    serverMutedUserIdsByChannel,
    broadcastingByChannel,
    isConnectedTo,
    clearError,
    participantsFor,
    startedAtFor,
    loadParticipants,
    addParticipant,
    removeParticipant,
    addServerMute,
    removeServerMute,
    serverMutedUserIdsFor,
    isServerMuted,
    addBroadcast,
    removeBroadcast,
    isBroadcasting,
    join,
    leave,
    toggleMute,
    toggleDeafen,
    toggleCamera,
    toggleScreen,
  }
})

function toParticipant(p: VoiceParticipantDto): VoiceParticipant {
  return { userId: p.userId, username: p.username, avatarUrl: p.avatarUrl }
}

// Çıkış sesi 0–1 aralığına sıkıştır (geçersiz/NaN → 1).
function clampVol(v: number): number {
  if (!Number.isFinite(v)) return 1
  return Math.min(1, Math.max(0, v))
}
