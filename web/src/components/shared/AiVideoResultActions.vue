<script setup lang="ts">
/**
 * AiVideoResultActions (Sprint C14b §0-6): sonuç düğmeleri bağlama göre.
 * chat → Kaydet + Kaydet ve gönder · media → Kaydet + Kullan · view (C49, bildirimden) → Kaydet + Kaydet ve gönder (hedef seçici açılır).
 */
import { useI18n } from 'vue-i18n'
import KvButton from '@/components/ui/KvButton.vue'
import type { AiVideoPhase } from '@/composables/useAiVideo'

defineProps<{ mode: 'chat' | 'media' | 'view'; busy: boolean; phase: AiVideoPhase | null }>()
const emit = defineEmits<{ save: []; primary: [] }>()
const { t } = useI18n()
</script>

<template>
  <div class="flex flex-wrap gap-2">
    <KvButton variant="ghost" :disabled="busy" :loading="phase === 'saving'" @click="emit('save')">
      {{ phase === 'saving' ? t('aiVideo.saving') : t('aiVideo.save') }}
    </KvButton>
    <KvButton :disabled="busy" :loading="phase === 'sending' || phase === 'preparing'" @click="emit('primary')">
      <template v-if="phase === 'sending' || phase === 'preparing'">{{ t(`aiVideo.${phase}`) }}</template>
      <template v-else>{{ mode !== 'media' ? t('aiVideo.saveAndSend') : t('aiVideo.useAsMedia') }}</template>
    </KvButton>
  </div>
</template>
