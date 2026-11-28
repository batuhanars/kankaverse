<!-- Yüklenen ses DOSYASI (müzik, kayıt) oynatıcısı. Sesli mesajdan (VoicePlayer, dalga formlu) ayrı
     görünüm: [▶] [ilerleme çubuğu + geçen/toplam süre] [Kor daire içinde kulaklık]. Aynı anda tek ses
     kuralına katılır (useExclusivePlayback) ama sesli mesaj sırasına girmez: bitince sıradakine geçmez. -->
<script setup lang="ts">
import { ref, computed, nextTick, watch, onBeforeUnmount } from 'vue'
import { useI18n } from 'vue-i18n'
import { attachmentsApi } from '@/api/attachments'
import { useExclusivePlayback } from '@/composables/useExclusivePlayback'
import { formatClock } from '@/utils/formatClock'
import type { AttachmentDto } from '@/types'

const props = defineProps<{ attachment: AttachmentDto }>()

const { t } = useI18n()
const { currentId, play, stop } = useExclusivePlayback()
const myId = props.attachment.id

// Presigned adres 300 sn ömürlü; 240 sn'den eskiyse çalmadan önce tazelenir (VoicePlayer ile aynı).
const URL_MAX_AGE_MS = 240_000

const audioEl = ref<HTMLAudioElement | null>(null)
const trackEl = ref<HTMLElement | null>(null)
const playing = ref(false)
const loading = ref(false)
const failed = ref(false)
const currentMs = ref(0)
const mediaDurationMs = ref(0)
const src = ref<string | undefined>(undefined)
let srcFetchedAt = 0

const totalMs = computed(() => props.attachment.durationMs ?? mediaDurationMs.value)
const progress = computed(() =>
  totalMs.value > 0 ? Math.min(1, currentMs.value / totalMs.value) : 0,
)

async function ensureFreshSrc(): Promise<boolean> {
  if (src.value && Date.now() - srcFetchedAt < URL_MAX_AGE_MS) return true
  loading.value = true
  try {
    const res = await attachmentsApi.getUrl(props.attachment.id)
    const keep = currentMs.value
    src.value = res.data.url
    srcFetchedAt = Date.now()
    await nextTick()
    await new Promise<void>((resolve) => {
      const el = audioEl.value
      if (!el) return resolve()
      const done = () => {
        clearTimeout(guard)
        el.removeEventListener('loadedmetadata', done)
        el.removeEventListener('error', done)
        if (keep > 0) el.currentTime = keep / 1000
        resolve()
      }
      const guard = setTimeout(done, 8000)
      el.addEventListener('loadedmetadata', done)
      el.addEventListener('error', done)
    })
    failed.value = false
    return true
  } catch {
    failed.value = true
    return false
  } finally {
    loading.value = false
  }
}

async function toggle() {
  const el = audioEl.value
  if (!el || loading.value) return
  if (playing.value) {
    el.pause()
    return
  }
  play(myId)
  if (!(await ensureFreshSrc())) return
  if (currentId.value !== myId) return
  try {
    await el.play()
  } catch {
    failed.value = true
  }
}

// Başka bir ses çalmaya başladıysa kendimi duraklat.
watch(currentId, (id) => {
  if (id !== myId && playing.value) audioEl.value?.pause()
})

function onPause() {
  playing.value = false
  stop(myId)
}
function onEnded() {
  const el = audioEl.value
  el?.pause()
  playing.value = false
  currentMs.value = 0
  if (el) el.currentTime = 0
  stop(myId)
}
function onTimeUpdate() {
  if (audioEl.value) currentMs.value = audioEl.value.currentTime * 1000
}
function onMeta() {
  const d = audioEl.value?.duration
  if (d && Number.isFinite(d)) mediaDurationMs.value = d * 1000
}

let dragging = false

function seekFromEvent(e: PointerEvent) {
  const track = trackEl.value
  if (!track || totalMs.value <= 0) return
  const rect = track.getBoundingClientRect()
  const ratio = Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width))
  currentMs.value = ratio * totalMs.value
  if (audioEl.value && src.value) audioEl.value.currentTime = currentMs.value / 1000
}

async function onPointerDown(e: PointerEvent) {
  if (loading.value) return
  dragging = true
  ;(e.currentTarget as HTMLElement).setPointerCapture(e.pointerId)
  // Toplam süre henüz bilinmiyorsa (durationMs yok, hiç yüklenmedi) önce üst veriyi al.
  if (totalMs.value <= 0) await ensureFreshSrc()
  seekFromEvent(e)
}
function onPointerMove(e: PointerEvent) {
  if (dragging) seekFromEvent(e)
}
async function onPointerUp(e: PointerEvent) {
  if (!dragging) return
  dragging = false
  if (!src.value) await ensureFreshSrc()
  seekFromEvent(e)
}

function onKeydown(e: KeyboardEvent) {
  if (totalMs.value <= 0) return
  const step = e.key === 'ArrowRight' ? 5000 : e.key === 'ArrowLeft' ? -5000 : 0
  if (!step) return
  e.preventDefault()
  currentMs.value = Math.min(totalMs.value, Math.max(0, currentMs.value + step))
  if (audioEl.value && src.value) audioEl.value.currentTime = currentMs.value / 1000
}

onBeforeUnmount(() => {
  audioEl.value?.pause()
  stop(myId)
})
</script>

<template>
  <div
    class="mt-1.5 flex items-center gap-3 pl-2 pr-2 py-2 rounded-[var(--kv-radius-md)] w-full"
    style="background-color: var(--kv-bg-elevated); max-width: 360px;"
    role="group"
    :aria-label="attachment.filename"
    :title="attachment.filename"
  >
    <audio
      ref="audioEl"
      :src="src"
      preload="metadata"
      class="hidden"
      @play="playing = true"
      @pause="onPause"
      @ended="onEnded"
      @timeupdate="onTimeUpdate"
      @loadedmetadata="onMeta"
    />

    <button
      type="button"
      class="shrink-0 w-8 h-8 flex items-center justify-center cursor-pointer transition-opacity hover:opacity-80"
      :class="loading ? 'opacity-50' : ''"
      style="color: var(--kv-text-primary);"
      :aria-label="playing ? t('voiceMessage.pause') : t('voiceMessage.play')"
      :title="playing ? t('voiceMessage.pause') : t('voiceMessage.play')"
      @click="toggle"
    >
      <svg v-if="playing" width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
        <rect x="6" y="5" width="4" height="14" rx="1" />
        <rect x="14" y="5" width="4" height="14" rx="1" />
      </svg>
      <svg v-else width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
        <path d="M8 5.5v13a1 1 0 0 0 1.5.86l10.5-6.5a1 1 0 0 0 0-1.72L9.5 4.64A1 1 0 0 0 8 5.5z" />
      </svg>
    </button>

    <div class="flex-1 min-w-0 flex flex-col gap-1">
      <!-- Çubuk: dokun/sürükle/ok tuşları = konum. Yükseklik dokunma alanı, çizgi ortada. -->
      <div
        ref="trackEl"
        class="relative h-4 cursor-pointer touch-none"
        role="slider"
        tabindex="0"
        :aria-label="t('voiceMessage.seek')"
        aria-valuemin="0"
        :aria-valuemax="Math.round(totalMs / 1000)"
        :aria-valuenow="Math.round(currentMs / 1000)"
        @pointerdown="onPointerDown"
        @pointermove="onPointerMove"
        @pointerup="onPointerUp"
        @pointercancel="dragging = false"
        @keydown="onKeydown"
      >
        <div
          class="absolute left-0 right-0 top-1/2 -translate-y-1/2 h-[3px] rounded-full"
          style="background-color: var(--kv-border-strong);"
        />
        <div
          class="absolute left-0 top-1/2 -translate-y-1/2 h-[3px] rounded-full"
          :style="{ width: `${progress * 100}%`, backgroundColor: 'var(--kv-accent-500)' }"
        />
        <div
          class="absolute top-1/2 w-3 h-3 -translate-x-1/2 -translate-y-1/2 rounded-full"
          :style="{ left: `${progress * 100}%`, backgroundColor: 'var(--kv-accent-500)' }"
        />
      </div>
      <div class="flex justify-between text-[12px] tabular-nums" style="color: var(--kv-text-muted);">
        <span v-if="failed" style="color: var(--kv-danger);">{{ t('attachment.notReady') }}</span>
        <span v-else>{{ formatClock(currentMs) }}</span>
        <span>{{ totalMs > 0 ? formatClock(totalMs) : '' }}</span>
      </div>
    </div>

    <div
      class="shrink-0 w-11 h-11 rounded-full flex items-center justify-center"
      style="background-color: var(--kv-accent-500); color: #fff;"
      aria-hidden="true"
    >
      <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
        <path d="M3 18v-6a9 9 0 0 1 18 0v6" />
        <path d="M21 19a2 2 0 0 1-2 2h-1a2 2 0 0 1-2-2v-3a2 2 0 0 1 2-2h3zM3 19a2 2 0 0 0 2 2h1a2 2 0 0 0 2-2v-3a2 2 0 0 0-2-2H3z" />
      </svg>
    </div>
  </div>
</template>
