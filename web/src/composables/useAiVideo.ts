import { computed, onUnmounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { aiVideoApi, type AiVideoDto } from '@/api/aiVideo'
import { authApi } from '@/api/auth'
import { useAuthStore } from '@/stores/auth'
import { useAiVideoForm } from '@/composables/useAiVideoForm'
import { useAiVideoRefs } from '@/composables/useAiVideoRefs'
import { useAiVideoViewer, syncActiveFromRows } from '@/composables/useAiVideoViewer'
import { saveFromUrl } from '@/utils/saveFromUrl'

const POLL_MS = 4000
const KNOWN_ERRORS = [
  'AI_VIDEO_DAILY_CAP',
  'AI_VIDEO_BUDGET_EXCEEDED',
  'AI_VIDEO_IN_PROGRESS',
  'AI_VIDEO_INVALID_OPTION',
  'AI_VIDEO_NOT_READY',
  'UPLOADS_DISABLED',
  'AI_VIDEO_PROVIDER_ERROR',
  'AI_VIDEO_CONTENT_REJECTED',
  'AI_VIDEO_INSUFFICIENT_BALANCE',
  'AI_VIDEO_TIMEOUT',
  'AI_VIDEO_DOWNLOAD_FAILED',
  'AI_VIDEO_BUSY',
  'AI_VIDEO_PROMPT_REQUIRED',
  'AI_VIDEO_VOICE_CONSENT_REQUIRED',
]
const DOWNLOAD_PENDING = 'AI_VIDEO_DOWNLOAD_PENDING' // iç işaret: RUNNING satırda video kaydediliyor

/**
 * Yapay zeka video üretim akışı (Sprint C14 §3.1, C14b §3.1): oluştur (tek çağrı) → 4 sn yoklama → sonuç.
 * Yoklama bileşen sökülünce durur. Hata metni koda göre i18n'den, bilinmeyende sunucu mesajından.
 */
/** Önizlemede süren eylem; düğme bu ada göre döner ve metnini değiştirir. */
export type AiVideoPhase = 'saving' | 'sending' | 'preparing'

export function useAiVideo() {
  const { t } = useI18n()
  const prompt = ref('')
  const error = ref('')
  // C33: pasif tanıtım. Kilitliyken options + kendi üretimleri (liste/sil) çağrılır; estimate, oluşturma, yükleme atılmaz.
  const authStore = useAuthStore()
  // Reaktif: açılışta tazelenen kullanıcıda hak gelmişse form kilitten çıkar (kredi sayfa yenilemeden görünür).
  const locked = computed(() => authStore.user?.aiVideoAllowed !== true)
  // C42: ekler (görsel + video + ses). Sınırlar seçili modelin `references` bilgisinden; form daha sonra kurulur (tembel okuma).
  const refs = useAiVideoRefs(
    () => form.current.value?.references,
    prompt,
    () => form.current.value?.supportsImage !== false,
  )
  const withImage = refs.singleImage
  const referenceKinds = computed(() => (refs.referenceMode.value ? refs.kinds.value : null))
  const form = useAiVideoForm(withImage, referenceKinds, locked)
  /** Tek görsel ilk kare mi (ölçü seçilip referansa çevrilmediyse). */
  const firstFrame = computed(() => refs.singleImage.value && !form.asReference.value)
  /**
   * 2026-11-28: ses eklenince "bu sesi kullanma hakkım var" onayı (H3 Flex). Beyanı kullanıcı verir;
   * sunucu onaysız isteği reddeder ve onay anını satıra yazar. Ses kalkınca ya da model değişince sıfırlanır.
   */
  const voiceConsent = ref(false)
  const needsVoiceConsent = computed(
    () => !!form.current.value?.references?.voiceConsent && refs.counts.value.audio > 0,
  )
  watch(needsVoiceConsent, (need) => {
    if (!need) voiceConsent.value = false
  })
  const { setActive, clearActive } = useAiVideoViewer()
  const job = ref<AiVideoDto | null>(null)
  const recent = ref<AiVideoDto[]>([])
  const busy = ref(false)
  const phase = ref<AiVideoPhase | null>(null)
  const deletingId = ref<string | null>(null)
  const clearing = ref(false)
  const now = ref(Date.now())
  let pollTimer: ReturnType<typeof setInterval> | null = null
  let tickTimer: ReturnType<typeof setInterval> | null = null

  const working = computed(() => job.value?.status === 'QUEUED' || job.value?.status === 'RUNNING')
  // C43: kişi başı tek eşzamanlı üretim; sunucu yine 409 verir, bu yalnız erken uyarı.
  const inProgress = computed(
    () =>
      working.value || recent.value.some((r) => r.status === 'QUEUED' || r.status === 'RUNNING'),
  )
  const saving = computed(() => job.value?.errorCode === DOWNLOAD_PENDING)
  const elapsedSec = computed(() =>
    job.value
      ? Math.max(0, Math.floor((now.value - new Date(job.value.createdAt).getTime()) / 1000))
      : 0,
  )

  function errorText(code: string | null | undefined, fallback?: string): string {
    if (code && KNOWN_ERRORS.includes(code)) return t(`aiVideo.errors.${code}`)
    return fallback || t('aiVideo.errors.generic')
  }

  /** C40: kredi/süre bitmiş olabilir; kullanıcıyı yenile ki bir sonraki açılışta kilitli mod doğru gelsin. */
  async function refreshAccess() {
    try {
      authStore.updateUser((await authApi.me()).data)
    } catch {
      /* geçici hata: bir sonraki yenilemede düzelir */
    }
  }

  function fail(e: unknown) {
    const data = (e as { response?: { data?: { error?: string; message?: string } } }).response
      ?.data
    error.value = errorText(data?.error, data?.message)
    if (data?.error === 'AI_VIDEO_BUDGET_EXCEEDED') void refreshAccess()
  }

  function stop() {
    if (pollTimer) clearInterval(pollTimer)
    if (tickTimer) clearInterval(tickTimer)
    pollTimer = tickTimer = null
  }

  // C44: kendi üretimleri hak istemez; kilitli (hakkı biten) kullanıcı da Son üretimler'i görür
  async function refreshRecent() {
    try {
      recent.value = (await aiVideoApi.list()).data
      syncActiveFromRows(recent.value) // global "sürüyor" durumu aynı yanıttan (ek istek yok)
    } catch {
      /* son üretimler yardımcı bölüm; hata sessiz */
    }
  }

  async function poll() {
    if (!job.value) return
    try {
      job.value = (await aiVideoApi.get(job.value.id)).data
    } catch {
      return // geçici ağ hatası, sonraki turda yeniden dene
    }
    if (!working.value) {
      stop()
      clearActive(job.value.id)
      void refreshRecent()
    }
  }

  function track(row: AiVideoDto) {
    stop()
    job.value = row
    if (!working.value) {
      clearActive(row.id)
      return
    }
    setActive(row.id)
    now.value = Date.now()
    tickTimer = setInterval(() => (now.value = Date.now()), 1000)
    pollTimer = setInterval(() => void poll(), POLL_MS)
  }

  async function submit() {
    if (locked.value) return
    error.value = ''
    busy.value = true
    try {
      const uploaded = refs.uploaded()
      // Tek görsel → eski yol (inputKey); diğer her bileşim → references (§0 kip kuralı)
      const input = firstFrame.value
        ? { inputKey: uploaded[0].key }
        : uploaded.length
          ? { references: uploaded, voiceConsent: needsVoiceConsent.value && voiceConsent.value }
          : {}
      const sel = {
        model: form.model.value,
        resolution: form.resolution.value,
        durationS: form.durationS.value,
        ...(form.aspectRatio.value && { aspectRatio: form.aspectRatio.value }),
      }
      track((await aiVideoApi.create(sel, prompt.value, input)).data)
      void form.loadOptions() // bugünkü harcama ve kalan kredi güncellensin
      void refreshAccess() // bütçe bu üretimle bittiyse kilitli moda düşsün
    } catch (e) {
      fail(e)
    } finally {
      busy.value = false
    }
  }

  /**
   * Önizleme eylemini adıyla çalıştırır: yavaş ağda hangi düğmenin sürdüğü görünsün. Biri sürerken ikincisi
   * başlamaz (çift gönderim olmaz).
   */
  async function withPhase(next: AiVideoPhase, run: () => Promise<void>): Promise<void> {
    if (busy.value) return
    busy.value = true
    phase.value = next
    error.value = ''
    try {
      await run()
    } finally {
      busy.value = false
      phase.value = null
    }
  }

  /** Tek satırı siler (onaysız). Sohbete gönderilmiş ekler etkilenmez. */
  async function remove(id: string) {
    if (deletingId.value) return
    deletingId.value = id
    error.value = ''
    try {
      await aiVideoApi.remove(id)
      recent.value = recent.value.filter((r) => r.id !== id)
      clearActive(id)
      if (job.value?.id === id) reset()
    } catch (e) {
      fail(e)
    } finally {
      deletingId.value = null
    }
  }

  /** Son üretimlerin hepsini siler (çağıran onay alır). */
  async function clearAll() {
    clearing.value = true
    error.value = ''
    try {
      await aiVideoApi.removeAll()
      recent.value = []
      clearActive()
      reset()
    } catch (e) {
      fail(e)
    } finally {
      clearing.value = false
    }
  }

  /** Satır durum metni: kaydedilen RUNNING satır "Kaydediliyor". */
  function statusLabel(r: AiVideoDto): string {
    if (r.status === 'FAILED') return errorText(r.errorCode)
    if (r.errorCode === DOWNLOAD_PENDING) return t('aiVideo.saving')
    return t(`aiVideo.status.${r.status}`)
  }

  /** Bitmiş sonucu (bu oturumdan ya da "Son üretimler"den) diyalogda açar. */
  function open(row: AiVideoDto) {
    error.value = ''
    track(row)
  }

  /** Yeni üretime dön (form + teklif sıfırlanır). */
  function reset() {
    stop()
    job.value = null
    error.value = ''
  }

  /** Presigned adresten videoyu File'a çevirir (sözleşme §3.1). */
  async function toFile(row: AiVideoDto): Promise<File | null> {
    if (!row.videoUrl) return null
    try {
      const res = await fetch(row.videoUrl)
      if (!res.ok) throw new Error('download')
      const blob = await res.blob()
      return new File([blob], 'ai-video.mp4', { type: 'video/mp4' })
    } catch {
      error.value = t('aiVideo.errors.download')
      return null
    }
  }

  /** Kaydet: sunucunun indirme adresi (fetch yok). Ad sunucunun Content-Disposition adıyla aynı. */
  async function save(row: AiVideoDto): Promise<void> {
    if (!row.downloadUrl) return
    try {
      await saveFromUrl(row.downloadUrl, downloadName(row.createdAt))
    } catch {
      error.value = t('aiVideo.errors.download')
    }
  }

  /**
   * Okunur ad: "Kankaverse YZ 29 Kasım 2026 11.24.mp4" (Türkiye saati). Sunucudaki `aiVideoDownloadName` ile aynı
   * (tarayıcı indirmesi onu kullanır); biri değişirse ikisi birlikte değişir.
   */
  function downloadName(createdAt: string): string {
    const parts = new Intl.DateTimeFormat('tr-TR', {
      day: 'numeric',
      month: 'long',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
      timeZone: 'Europe/Istanbul',
    }).formatToParts(new Date(createdAt))
    const p = (type: Intl.DateTimeFormatPartTypes) =>
      parts.find((x) => x.type === type)?.value ?? ''
    return `Kankaverse YZ ${p('day')} ${p('month')} ${p('year')} ${p('hour')}.${p('minute')}.mp4`
  }

  /**
   * Kaydet ve gönder: indir + bekleyen ek üret. Dönen kimliği çağıran mevcut mesaj yoluna verir. Kayıt gönderimi
   * bekletmez; masaüstünde sürdüğü "Kaydediliyor..." toast'ından görünür.
   */
  async function saveAndAttach(row: AiVideoDto): Promise<string | null> {
    try {
      const { data } = await aiVideoApi.createAttachment(row.id)
      void save(row)
      return data.attachmentId
    } catch (e) {
      fail(e)
      return null
    }
  }

  // Açılışta süren üretim varsa seçili gelsin (ilerleme ekranı); kullanıcı başka satır açtıysa dokunulmaz
  void refreshRecent().then(() => {
    const running = recent.value.find((r) => r.status === 'QUEUED' || r.status === 'RUNNING')
    if (running && !job.value) track(running)
  })
  void refreshAccess() // admin kredi tanımlamış olabilir; oturum açılışındaki kullanıcı bayat kalmasın
  onUnmounted(stop)

  return {
    locked,
    prompt,
    refs,
    form,
    withImage,
    firstFrame,
    voiceConsent,
    needsVoiceConsent,
    job,
    recent,
    busy,
    phase,
    withPhase,
    deletingId,
    clearing,
    error,
    working,
    inProgress,
    saving,
    elapsedSec,
    errorText,
    submit,
    open,
    reset,
    remove,
    clearAll,
    statusLabel,
    toFile,
    save,
    saveAndAttach,
  }
}
