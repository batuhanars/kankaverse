<script setup lang="ts">
/**
 * AiVideoAgeNotice: reşit olmayan kullanıcı yapay zeka girişine dokununca formun yerine açılan açıklama.
 * Hiçbir yapay zeka ucunu çağırmaz; kapı sunucuda (canUseAiVideo), bu yalnız "neden göremiyorum" sorusunu yanıtlar.
 */
import { useI18n } from 'vue-i18n'
import KvModal from '@/components/ui/KvModal.vue'
import KvButton from '@/components/ui/KvButton.vue'

const emit = defineEmits<{ close: [] }>()
const { t } = useI18n()
</script>

<template>
  <KvModal :title="t('aiVideo.title')" @close="emit('close')">
    <p class="text-[14px] leading-relaxed" style="color: var(--kv-text-secondary);">{{ t('aiVideo.ageLockedNote') }}</p>
    <div class="mt-5 flex justify-end">
      <KvButton @click="emit('close')">{{ t('common.close') }}</KvButton>
    </div>
  </KvModal>
</template>
