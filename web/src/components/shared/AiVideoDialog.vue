<script setup lang="ts">
/**
 * AiVideoDialog (Sprint C14b §3.1): model/çözünürlük/süre + istem (+ isteğe bağlı görsel) → video üretir.
 * İki görünüm, aynı anda biri: `form` (seçici/istem/ilerleme/son üretimler, düğmesiz) ve `preview` (tek videonun
 * düğmeleri, §4b). Önizlenen satır açık `previewRow`da tutulur. Akış mantığı `useAiVideo`/`useAiVideoForm`da; burası yalnız görünüm. Sonuç düğmeleri bağlama göre:
 * mode=chat → `send` (attachmentId, çağıran mevcut mesaj yoluna verir) · mode=media → `use` (File) ·
 * mode=view (C49, bildirimden; `initialId` o satırı açar) → Kaydet ve gönder: hedef seçici (DM/grup DM) → seçilene ek'li mesaj.
 * Kapı yalnız arayüz; sunucu otorite.
 */
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { useRouter } from 'vue-router'
import KvModal from '@/components/ui/KvModal.vue'
import KvButton from '@/components/ui/KvButton.vue'
import AiVideoOptions from '@/components/shared/AiVideoOptions.vue'
import AiVideoRefStrip from '@/components/shared/AiVideoRefStrip.vue'
import AiVideoPromptBox from '@/components/shared/AiVideoPromptBox.vue'
import AiVideoCostBar from '@/components/shared/AiVideoCostBar.vue'
import AiVideoRecentList from '@/components/shared/AiVideoRecentList.vue'
import AiVideoPreviewModal from '@/components/shared/AiVideoPreviewModal.vue'
import AiVideoSendTargetModal from '@/components/shared/AiVideoSendTargetModal.vue'
import { useAiVideo } from '@/composables/useAiVideo'
import { useAiVideoViewer } from '@/composables/useAiVideoViewer'
import { aiVideoApi, type AiVideoDto } from '@/api/aiVideo'
import { useE2eeStore } from '@/stores/e2ee'
import { useToastStore } from '@/stores/toast'
import { useAuthStore } from '@/stores/auth'
import { authApi } from '@/api/auth'

const props = defineProps<{ mode: 'chat' | 'media' | 'view'; initialId?: string }>()
const emit = defineEmits<{ close: []; use: [file: File]; send: [attachmentId: string] }>()
const router = useRouter()
const toast = useToastStore()

// C39: kilitli kullanıcı davet ekranına gider (mevcut /invite/:code akışı), pencere kapanır
function joinAccessGuild() {
  const code = form.options.value?.accessInviteCode
  if (!code) return
  emit('close')
  void router.push(`/invite/${code}`)
}

const { t } = useI18n()

// C86: doğrulanmamış kullanıcı pencereden doğrulama e-postası ister (hediye kredi metniyle)
const authStore = useAuthStore()
const unverified = computed(() => authStore.user?.emailVerified === false)
const verifyBusy = ref(false)
const verifySent = ref(false)
async function sendVerification() {
  verifyBusy.value = true
  try {
    await authApi.resendVerification()
    verifySent.value = true
  } catch (e: unknown) {
    const data = (e as { response?: { data?: { error?: string; message?: string } } }).response?.data
    if (data?.error === 'EMAIL_ALREADY_VERIFIED') verifySent.value = true
    else toast.error(data?.message ?? t('common.error'))
  } finally {
    verifyBusy.value = false
  }
}

const ai = useAiVideo()
const form = ai.form
const refs = ai.refs

const view = ref<'form' | 'preview'>('form')
const previewRow = ref<AiVideoDto | null>(null)
const picking = ref(false) // C49 R1: view kipinde hedef seçici açık
const sendingTo = ref<string | null>(null) // seçicide dönen satır
let previewOpenedAt = 0
// 2026-11-22: önizleme "Son üretimler"den açıldıysa kapatınca arkadaki forma dönülür (tüm diyalog kapanmaz)
const previewFromList = ref(false)
const STALE_MS = 10 * 60 * 1000 // presigned adres 15 dk; 10 dk sonra tazele

// Boş istem yalnız tek görsel (inputKey) kipinde serbest; referans kipinde sunucu 400 döner (C42)
const canSubmit = computed(
  () =>
    !ai.busy.value &&
    !refs.uploading.value &&
    refs.allReady.value &&
    !form.needsVisual.value &&
    (!ai.needsVoiceConsent.value || ai.voiceConsent.value) &&
    (ai.prompt.value.trim().length > 0 || ai.firstFrame.value),
)
const statusText = computed(() => {
  if (ai.saving.value) return t('aiVideo.saving')
  return ai.job.value?.status === 'QUEUED' ? t('aiVideo.queued') : t('aiVideo.running', { sec: ai.elapsedSec.value })
})
const failed = computed(() => ai.job.value?.status === 'FAILED')
const otherRecent = computed(() => ai.recent.value.filter((r) => r.id !== ai.job.value?.id))

// C42 §2: tek model açıkken model adı gösterilmez
const modelLabel = computed(() =>
  (form.options.value?.models.length ?? 0) > 1
    ? form.options.value?.models.find((m) => m.key === previewRow.value?.model)?.label
    : undefined,
)

function showPreview(row: AiVideoDto, fromList = false) {
  ai.error.value = ''
  previewFromList.value = fromList
  previewRow.value = row
  previewOpenedAt = Date.now()
  view.value = 'preview'
}

/** Presigned adresler tazelensin diye satırı sunucudan çeker; olmazsa eldeki satır yedek. */
async function refreshed(row: AiVideoDto): Promise<AiVideoDto> {
  try {
    return (await aiVideoApi.get(row.id)).data
  } catch {
    return row
  }
}

/** Eylemden hemen önce: önizleme 10 dk'dan eskiyse satırı tazele. */
async function currentRow(): Promise<AiVideoDto | null> {
  const row = previewRow.value
  if (!row) return null
  if (Date.now() - previewOpenedAt < STALE_MS) return row
  const fresh = await refreshed(row)
  previewRow.value = fresh
  previewOpenedAt = Date.now()
  return fresh
}

function onSave() {
  return ai.withPhase('saving', async () => {
    const row = await currentRow()
    if (row) await ai.save(row)
  })
}

// C49: açık diyalog sayacı (AI_VIDEO_* masaüstü bildirimi açıkken bastırılır) + bildirimden gelen satırı aç.
const { openCount, activeId } = useAiVideoViewer()
onMounted(async () => {
  openCount.value++
  if (!props.initialId) return
  // Tamamlanmışsa önizleme açık gelir; başarısız/bulunamadı/silinmiş ise normal form + Son üretimler.
  try {
    const row = (await aiVideoApi.get(props.initialId)).data
    if (row.status === 'COMPLETED' && row.videoUrl) showPreview(row)
  } catch {
    /* bulunamadı: normal form */
  }
})
onUnmounted(() => {
  openCount.value--
  // C49 R3: etkin üretim varken kapatılırsa üretimin sürdüğü söylenir (bitmişse activeId zaten boş)
  if (activeId.value) toast.info(t('aiVideo.backgroundNote'))
})

// Yoklamayla biten üretim önizlemeye geçer (form kapanır).
watch(
  () => ai.job.value?.status,
  (s) => {
    const row = ai.job.value
    if (s === 'COMPLETED' && row?.videoUrl) showPreview(row)
  },
)

function newOne() {
  ai.reset()
  previewRow.value = null
  view.value = 'form'
}

/** Satır tıklaması: biten → önizleme; süren → formda ilerleme. Başarısız satır tıklanmaz. */
async function onRecent(r: AiVideoDto) {
  if (r.status === 'COMPLETED' && r.videoUrl) showPreview(await refreshed(r), true)
  else if (r.status === 'QUEUED' || r.status === 'RUNNING') ai.open(r)
}

/** Önizleme kapatma: listeden açıldıysa forma dön, aksi halde (bildirim, yeni biten üretim) diyalog kapanır. */
function closePreview() {
  if (!previewFromList.value) return emit('close')
  previewRow.value = null
  previewFromList.value = false
  view.value = 'form'
}

/** Silinen satır önizlemedeyse önizleme kapanır, forma dönülür. */
async function onRemove(id: string) {
  await ai.remove(id)
  if (previewRow.value?.id === id && !ai.recent.value.some((r) => r.id === id)) newOne()
}

async function onClear() {
  await ai.clearAll()
  newOne()
}

/** Kullan (media): önizlenen satırın videosu → File → çağıran. Kaydet ve gönder (chat): ek üret → çağıran gönderir. */
function onPrimary() {
  if (props.mode === 'view') {
    picking.value = true // C49 R1: önce hedef seçilir; gönderim onPickTarget'ta
    return
  }
  return ai.withPhase(props.mode === 'media' ? 'preparing' : 'sending', async () => {
    const row = await currentRow()
    if (!row) return
    if (props.mode === 'media') {
      const file = await ai.toFile(row)
      if (file) emit('use', file)
      return
    }
    const id = await ai.saveAndAttach(row)
    if (id) emit('send', id)
  })
}

/**
 * C49 R1 (view): seçilen DM/gruba, chat kipindeki yolla aynı: ek üret + kaydet → normal mesaj gönderimi (attachmentIds).
 * Kapılar sunucuda; ret mesajı toast'ta, seçici açık kalır.
 */
async function onPickTarget(channelId: string) {
  if (ai.busy.value) return
  sendingTo.value = channelId
  // Mesaj gönderimi de aynı kilidin içinde: yavaş ağda ikinci tıklama videoyu iki kez göndermesin.
  await ai.withPhase('sending', () => sendToTarget(channelId))
  sendingTo.value = null
}

async function sendToTarget(channelId: string) {
  const row = await currentRow()
  if (!row) return
  const attachmentId = await ai.saveAndAttach(row)
  if (!attachmentId) {
    if (ai.error.value) toast.error(ai.error.value)
    return
  }
  try {
    await useE2eeStore().send(channelId, '', undefined, [attachmentId])
    toast.success(t('aiVideo.sent'))
    emit('close')
  } catch (e: unknown) {
    const msg = (e as { response?: { data?: { message?: string } } }).response?.data?.message
    toast.error(msg ?? t('toast.saveError'))
  }
}
</script>

<template>
  <AiVideoPreviewModal
    v-if="view === 'preview' && previewRow"
    :row="previewRow"
    :mode="mode"
    :busy="ai.busy.value"
    :phase="ai.phase.value"
    :deleting="ai.deletingId.value === previewRow.id"
    :error="ai.error.value"
    :model-label="modelLabel"
    @close="closePreview"
    @save="onSave"
    @primary="onPrimary"
    @new="newOne"
    @delete="previewRow && onRemove(previewRow.id)"
  />
  <AiVideoSendTargetModal
    v-if="picking && view === 'preview' && previewRow"
    :busy="ai.busy.value"
    :sending-id="sendingTo"
    @close="picking = false"
    @pick="onPickTarget"
  />
  <KvModal v-else wide :title="t('aiVideo.title')" @close="emit('close')">
    <div class="flex flex-col gap-4 min-w-0 overflow-y-auto">
      <!-- İlerleme / hata -->
      <template v-if="ai.job.value">
        <template v-if="ai.working.value">
          <p class="text-[14px]" style="color: var(--kv-text-secondary);">{{ statusText }}</p>
          <p class="text-[12px]" style="color: var(--kv-text-muted);">{{ t('aiVideo.waitNote') }}</p>
        </template>
        <template v-else>
          <p v-if="failed" class="text-[13px]" style="color: var(--kv-danger);">
            {{ ai.errorText(ai.job.value.errorCode) }}
          </p>
          <div><KvButton variant="ghost" @click="newOne">{{ t('aiVideo.newOne') }}</KvButton></div>
        </template>
      </template>

      <!-- Form -->
      <template v-else>
        <AiVideoOptions
          :models="form.options.value?.models ?? []"
          :current="form.current.value"
          :model="form.model.value"
          :resolution="form.resolution.value"
          :duration-s="form.durationS.value"
          :aspect-ratio="form.aspectRatio.value"
          :aspect-ratios="form.aspectRatios.value"
          :durations="form.durations.value"
          :resolutions="form.resolutions.value"
          :with-image="ai.withImage.value"
          :ratio-makes-reference="form.ratioMakesReference.value"
          @update:model="form.pickModel"
          @update:resolution="form.resolution.value = $event"
          @update:duration-s="form.durationS.value = $event"
          @update:aspect-ratio="form.aspectRatio.value = $event"
        >
          <!-- Görselden üretimi de referansı da olmayan modelde (Veo) ek alanı yok; önceki modelden kalan ek
               varsa kaldırılabilsin diye görünür kalır (sunucu o kipi zaten reddeder). -->
          <AiVideoRefStrip
            v-if="
              refs.items.value.length > 0 ||
              form.current.value?.references ||
              form.current.value?.supportsImage !== false
            "
            :items="refs.items.value"
            :counts="refs.counts.value"
            :limits="refs.limits.value"
            :accept="refs.accept.value"
            :single-image="ai.firstFrame.value"
            :error="refs.addError.value"
            :locked="ai.locked.value"
            @add="refs.addFiles"
            @remove="refs.remove"
          />

          <!-- 2026-11-28 (H3 Flex): yalnız ses verilemez. 2026-11-29: formdaki tek engel bu, uyarı tonunda kutu
               (Oluştur'un neden kapalı olduğunu söyler). Ses beyanı alttaki sabit alanda (mobille aynı). -->
          <p
            v-if="form.needsVisual.value"
            role="alert"
            class="w-full flex items-start gap-2 rounded-[var(--kv-radius-sm)] px-3 py-2 text-[13px]"
            style="background-color: var(--kv-warning-subtle, #3D2E0E); color: var(--kv-warning, #E8A33D);"
          >
            <svg viewBox="0 0 24 24" class="h-4 w-4 mt-0.5 shrink-0" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path d="M12 3 2 20h20L12 3z" /><path d="M12 10v4" /><path d="M12 17h.01" />
            </svg>
            <span class="min-w-0">{{ t('aiVideo.needsVisual') }}</span>
          </p>

          <div class="w-full">
            <label class="block text-[13px] font-medium mb-1" style="color: var(--kv-text-secondary);" for="ai-video-prompt">
              {{ t('aiVideo.promptLabel') }}
            </label>
            <AiVideoPromptBox
              v-model="ai.prompt.value"
              :items="refs.items.value"
              :disabled="ai.locked.value"
              :placeholder="t(refs.items.value.length && !ai.firstFrame.value ? 'aiVideo.promptPlaceholderRefs' : 'aiVideo.promptPlaceholder')"
            />
          </div>
        </AiVideoOptions>
      </template>

      <!-- Form açıkken hata alttaki sabit alanda; ilerleme görünümünde o alan yok -->
      <p v-if="ai.job.value && ai.error.value" class="text-[13px]" style="color: var(--kv-danger);">{{ ai.error.value }}</p>

      <AiVideoRecentList
        :rows="otherRecent"
        :status-label="ai.statusLabel"
        :deleting-id="ai.deletingId.value"
        :clearing="ai.clearing.value"
        @open="onRecent"
        @remove="onRemove"
        @clear="onClear"
      />
    </div>

    <!-- 2026-11-29: fiyat + Oluştur kaydırmadan muaf (mobildeki sabit alt alan); ses beyanı Oluştur'un ön koşulu,
         hemen üstünde. İstemin üstündeyken metinler birbirine karışıyordu. -->
    <template v-if="!ai.job.value" #footer>
      <div class="flex flex-col gap-3 min-w-0">
        <!-- 2026-11-29: kural notu beyan bloğunda (ek varken); onay kutusu yalnız sesi kapsıyor, yüz kısmı burada kalır -->
        <p v-if="refs.items.value.length" class="text-[12px]" style="color: var(--kv-text-muted);">{{ t('aiVideo.refs.rule') }}</p>
        <label
          v-if="ai.needsVoiceConsent.value"
          class="flex items-start gap-2 text-[13px] cursor-pointer"
          style="color: var(--kv-text-primary);"
        >
          <input v-model="ai.voiceConsent.value" type="checkbox" class="mt-0.5 shrink-0" />
          <span class="min-w-0">{{ t('aiVideo.voiceConsent') }}</span>
        </label>
        <AiVideoCostBar
          :duration-s="form.durationS.value"
          :estimate-credits="form.estimateCredits.value"
          :estimating="form.estimating.value"
          :estimate-failed="form.estimateFailed.value"
          :can-submit="canSubmit"
          :in-progress="ai.inProgress.value"
          :busy="ai.busy.value && !ai.phase.value"
          :locked="ai.locked.value"
          :invite-code="form.options.value?.accessInviteCode ?? null"
          :grant="form.options.value?.grant ?? null"
          :has-video="refs.hasVideo.value"
          :unverified="unverified"
          :welcome-credits="authStore.user?.aiVideoWelcomeCredits ?? 0"
          :verify-busy="verifyBusy"
          :verify-sent="verifySent"
          @submit="ai.submit"
          @join="joinAccessGuild"
          @verify="sendVerification"
        />
        <p v-if="ai.error.value" class="text-[13px]" style="color: var(--kv-danger);">{{ ai.error.value }}</p>
      </div>
    </template>
  </KvModal>
</template>
