<script setup lang="ts">
/**
 * AiVideoCostBar (Sprint C14b §3.1-5): canlı teklif + hak (kullanılan/tanımlanan kredi) + "Oluştur".
 * Yüklenirken eski tutar soluk; teklif kalan krediyi aşıyorsa düğme kapalı + neden yazılı (C43: günlük tavan yok). Tutarlar kredi (C33).
 */
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import KvButton from '@/components/ui/KvButton.vue'
import type { AiVideoGrantInfo } from '@/api/aiVideo'

const props = defineProps<{
  durationS: number
  estimateCredits: number | null
  estimating: boolean
  estimateFailed: boolean
  canSubmit: boolean
  busy: boolean
  locked?: boolean // C33: pasif tanıtım, Oluştur kapalı + "yakında" notu
  inviteCode?: string | null // C39: doluysa not davet metnine döner + "Ortama katıl" düğmesi
  grant?: AiVideoGrantInfo | null // C40/C43: hakla erişene kullanılan/tanımlanan kredi satırı (hak yoksa satır yok)
  inProgress?: boolean // C43: etkin üretim varken Oluştur kapalı + not
  hasVideo?: boolean // C42: girdi videosu da ücretlendirilir notu
  unverified?: boolean // C86: e-posta doğrulanmamış; not doğrulamaya (ve varsa hediyeye) çağırır
  welcomeCredits?: number // C86: doğrulayınca kazanılacak hediye kredi; 0 ise düz doğrulama notu
  verifyBusy?: boolean
  verifySent?: boolean
}>()
const emit = defineEmits<{ submit: []; join: []; verify: [] }>()

const { t, n } = useI18n()
const num = (v: number) => n(v, { maximumFractionDigits: 0 })
const credits = (v: number) => t('aiVideo.credits', { amount: num(v) })
const grantExpiry = computed(() =>
  props.grant?.expiresAt
    ? new Date(props.grant.expiresAt).toLocaleDateString('tr-TR', {
        day: 'numeric',
        month: 'long',
        year: 'numeric',
      })
    : null,
)
// Erken uyarı; sunucu yine 403 verir.
const notEnough = computed(
  () =>
    !!props.grant && props.estimateCredits !== null && props.estimateCredits > props.grant.remainingCredits,
)
const disabled = computed(
  () =>
    props.locked ||
    props.inProgress ||
    !props.canSubmit ||
    props.estimating ||
    props.estimateCredits === null ||
    notEnough.value,
)
</script>

<template>
  <div class="flex flex-col gap-1.5 min-w-0">
    <div class="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
      <div v-if="!locked" class="min-w-0">
        <p class="text-[13px]" style="color: var(--kv-text-secondary);">
          {{ t('aiVideo.estimate', { sec: durationS }) }}
        </p>
        <p
          class="text-[18px] font-semibold tabular-nums transition-opacity"
          :class="estimating ? 'opacity-40' : ''"
          style="color: var(--kv-text-primary);"
        >
          <template v-if="estimateCredits !== null">{{ credits(estimateCredits) }}</template>
          <template v-else-if="estimateFailed"><span class="text-[13px] font-normal" style="color: var(--kv-danger);">{{ t('aiVideo.estimateFailed') }}</span></template>
          <template v-else>...</template>
        </p>
      </div>
      <KvButton :disabled="disabled" :loading="busy" @click="emit('submit')">{{ t('aiVideo.generate') }}</KvButton>
    </div>
    <p v-if="hasVideo && !locked" class="text-[12px]" style="color: var(--kv-text-muted);">{{ t('aiVideo.refs.videoCostNote') }}</p>
    <p v-if="grant && !locked" class="text-[12px]" style="color: var(--kv-text-muted);">
      {{ t('aiVideo.grantLine', { used: num(grant.usedCredits), budget: num(grant.budgetCredits) }) }}
      <template v-if="grantExpiry"> · {{ t('aiVideo.grantExpiry', { date: grantExpiry }) }}</template>
    </p>
    <template v-if="locked && unverified">
      <p class="text-[13px]" style="color: var(--kv-text-secondary);">
        {{ welcomeCredits ? t('aiVideo.verifyEmailWelcome', { credits: num(welcomeCredits) }) : t('aiVideo.verifyEmailNote') }}
      </p>
      <p v-if="verifySent" class="text-[13px]" style="color: var(--kv-text-muted);">{{ t('emailVerification.resendSuccess') }}</p>
      <div v-else class="pt-1">
        <KvButton size="sm" :loading="verifyBusy" @click="emit('verify')">{{ t('aiVideo.verifyEmailSend') }}</KvButton>
      </div>
    </template>
    <template v-else-if="locked">
      <p class="text-[13px]" style="color: var(--kv-text-secondary);">
        {{ inviteCode ? t('aiVideo.lockedNoteInvite') : t('aiVideo.lockedNote') }}
      </p>
      <div v-if="inviteCode" class="pt-1">
        <KvButton size="sm" variant="ghost" class="border border-[var(--kv-border-subtle)]" @click="emit('join')">
          {{ t('aiVideo.joinGuild') }}
        </KvButton>
      </div>
    </template>
    <p v-if="inProgress && !locked" class="text-[12px]" style="color: var(--kv-text-muted);">{{ t('aiVideo.inProgress') }}</p>
    <p v-if="notEnough && !locked" class="text-[12px]" style="color: var(--kv-danger);">{{ t('aiVideo.grantNotEnough') }}</p>
  </div>
</template>
