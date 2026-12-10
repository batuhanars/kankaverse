<script setup lang="ts">
/**
 * AiVideoButton (Sprint C14 §3.2-1): mesaj kutusunun "Yapay zeka ile üret" girişi (kanal + DM ortak).
 * `aiVideoAllowed` ya da `aiVideoPreview` (C33 pasif tanıtım) iken render olur; minörde ikisi de false. C14b: "Kaydet ve gönder" bekleyen ek
 * üretir; `attachment` ile kimliği çıkar, çağıran MEVCUT mesaj gönderme yoluna (onAttachmentSent) verir.
 */
import { computed, onMounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { useAuthStore } from '@/stores/auth'
import AiVideoDialog from '@/components/shared/AiVideoDialog.vue'
import AiVideoActiveDot from '@/components/shared/AiVideoActiveDot.vue'
import AiVideoAgeNotice from '@/components/shared/AiVideoAgeNotice.vue'
import { restoreActive } from '@/composables/useAiVideoViewer'

const emit = defineEmits<{ attachment: [attachmentId: string] }>()
const { t } = useI18n()
const authStore = useAuthStore()
// C33: izinli ya da pasif tanıtım (reşit + bayrak açık). Kilitliyken pencere açılır ama hiç istek atılmaz.
const allowed = computed(
  () => authStore.user?.aiVideoAllowed === true || authStore.user?.aiVideoPreview === true,
)
// Reşit değilse düğme yine görünür ama form değil açıklama açılır ("düğmeyi göremiyorum" karışıklığı)
const ageLocked = computed(() => !allowed.value && authStore.user?.aiVideoAgeLocked === true)
const open = ref(false)

// C49 R3: açılışta süren üretim varsa gösterge yansın (kullanıcı başına bir kez, tek list çağrısı)
onMounted(() => {
  const id = authStore.user?.id
  if (allowed.value && id) void restoreActive(id)
})

function onSend(attachmentId: string) {
  open.value = false
  emit('attachment', attachmentId)
}
</script>

<template>
  <button
    v-if="allowed || ageLocked"
    type="button"
    class="emoji-btn ai-btn relative shrink-0 self-center py-1 px-1 cursor-pointer flex items-center"
    :aria-label="t('aiVideo.button')"
    :title="t('aiVideo.button')"
    @click="open = true"
  >
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <path d="m12 3 1.8 4.7L18.5 9.5l-4.7 1.8L12 16l-1.8-4.7L5.5 9.5l4.7-1.8z" />
      <path d="M19 15v4M17 17h4" />
    </svg>
    <AiVideoActiveDot v-if="allowed" class="absolute top-0 right-0" />
  </button>
  <AiVideoAgeNotice v-if="open && ageLocked" @close="open = false" />
  <AiVideoDialog v-else-if="open" mode="chat" @close="open = false" @send="onSend" />
</template>
