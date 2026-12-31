<script setup lang="ts">
/**
 * MessageRequestsView — C9 Mesaj İstekleri (arkadaş-olmayan DM onay süzgeci).
 * Orta panel: bana gelen bekleyen istekler listesi + seçili isteğin mesaj detayı.
 * Kabul → mesajlaşma başlar (DM'e geçer). Reddet/Engelle → istek kutusundan düşer.
 * Kanka isteğinden AYRIDIR (kankalar paneli "Bekleyen" ile karıştırılmaz).
 */
import { ref, computed, onMounted, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { useRoute, useRouter } from 'vue-router'
import { useDmStore } from '@/stores/dm'
import { useRequestPreviews } from '@/composables/useRequestPreviews'
import { useToastStore } from '@/stores/toast'
import KvButton from '@/components/ui/KvButton.vue'
import ConfirmDialog from '@/components/shared/ConfirmDialog.vue'
import HomeTopBar from './components/HomeTopBar.vue'

const { t } = useI18n()
const router = useRouter()
const route = useRoute()
const dmStore = useDmStore()
const toast = useToastStore()

const loading = ref(true)
const selectedChannelId = ref<string | null>(null)
const acting = ref(false)
const showBlockConfirm = ref(false)
/** C75 Rev.7: "Tümünü reddet" onayı açıkken ekranda görülen kimlikler (null = diyalog kapalı). */
const rejectAllIds = ref<string[] | null>(null)

const requests = computed(() => dmStore.requests)
const selected = computed(() => requests.value.find((r) => r.channelId === selectedChannelId.value) ?? null)
const unseenCount = computed(() => dmStore.unseenRequestCount)
// C75 §3.3: şifreli ilk mesaj burada çözülür; çözülemezse genel "Şifreli mesaj" metni kalır.
const { textOf } = useRequestPreviews(() => requests.value, () => t('e2ee.preview'))

onMounted(async () => {
  try {
    await dmStore.fetchRequests()
  } finally {
    loading.value = false
    // C75 Rev.7: sayfa açılması "görüldü" sayılmaz ve ilk istek otomatik seçilmez (seçmek = görmek).
    // Bildirimden gelindiyse (?channel=) kullanıcı zaten o isteğe tıklamıştır: o seçilir.
    const wanted = typeof route.query.channel === 'string' ? route.query.channel : null
    if (wanted && requests.value.some((r) => r.channelId === wanted)) selectedChannelId.value = wanted
  }
})

// C75 Rev.7: bir istek seçilince (tıklama ya da ?channel=) yalnız o istek görüldü olur.
watch(selectedChannelId, (id) => {
  if (id) void dmStore.markRequestSeen(id)
})

// Sayfadayken zilden başka bir isteğe tıklanırsa (aynı rota, yeni sorgu) seçim o isteğe geçer.
watch(
  () => route.query.channel,
  (id) => {
    if (typeof id === 'string' && requests.value.some((r) => r.channelId === id)) selectedChannelId.value = id
  },
)

// C75 §2.7: seçili istek başka cihazda çözülüp listeden düştüyse seçim boşalır. Sıradakine otomatik
// geçilmez (Rev.7): o istek kullanıcı açmadan görülmüş sayılırdı.
watch(requests, (list) => {
  if (loading.value || !selectedChannelId.value) return
  if (!list.some((r) => r.channelId === selectedChannelId.value)) selectedChannelId.value = null
})

function formatTime(iso: string): string {
  const d = new Date(iso)
  return d.toLocaleDateString('tr-TR', { day: 'numeric', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit' })
}

const accepting = ref(false)
async function accept() {
  const ch = selected.value
  if (!ch || acting.value) return
  acting.value = true
  accepting.value = true
  try {
    const channel = await dmStore.acceptRequest(ch.channelId)
    toast.success(t('messageRequests.accepted'))
    void router.push({ name: 'dm', params: { channelId: channel.id } })
  } catch (e: unknown) {
    const err = e as { response?: { data?: { message?: string } } }
    toast.error(err.response?.data?.message ?? t('common.error'))
  } finally {
    acting.value = false
    accepting.value = false
  }
}

const rejecting = ref(false)
async function reject(block: boolean) {
  const ch = selected.value
  if (!ch || acting.value) return
  acting.value = true
  // "Reddet ve engelle" onay penceresinden gelir; orada pencerenin düğmesi döner.
  rejecting.value = !block
  try {
    await dmStore.rejectRequest(ch.channelId, block)
    toast.success(block ? t('messageRequests.blocked') : t('messageRequests.rejected'))
    showBlockConfirm.value = false
    selectedChannelId.value = null // sıradakine otomatik geçilmez (Rev.7: seçmek = görmek)
  } catch (e: unknown) {
    const err = e as { response?: { data?: { message?: string } } }
    toast.error(err.response?.data?.message ?? t('common.error'))
  } finally {
    acting.value = false
    rejecting.value = false
    showBlockConfirm.value = false
  }
}

/** C75 Rev.7: onay penceresi açıldığı andaki liste dondurulur; arada gelen istek bu ret'e girmez. */
function openRejectAll() {
  rejectAllIds.value = requests.value.map((r) => r.channelId)
}

async function rejectAll() {
  const ids = rejectAllIds.value
  if (!ids || acting.value) return
  acting.value = true
  try {
    const n = await dmStore.rejectRequestsBatch(ids)
    selectedChannelId.value = null
    toast.success(t('messageRequests.rejectedAll', { n }))
  } catch (e: unknown) {
    const err = e as { response?: { data?: { message?: string } } }
    toast.error(err.response?.data?.message ?? t('common.error'))
  } finally {
    acting.value = false
    rejectAllIds.value = null
  }
}
</script>

<template>
  <div class="flex flex-col flex-1 min-w-0 h-full overflow-hidden">
    <HomeTopBar @select-dm="(id: string) => router.push({ name: 'dm', params: { channelId: id } })" />
    <div class="flex flex-1 min-w-0 overflow-hidden">
      <!-- Yüzen içerik kartı (DmConversation deseni: mb-4 + rounded + ≥1280 sağ boşluk) -->
      <div
        class="flex-1 min-w-0 flex flex-col mb-4 xl:mr-4 rounded-[var(--kv-radius-lg)] overflow-hidden"
        style="background-color: var(--kv-bg-content);"
      >
    <!-- Başlık -->
    <div class="shrink-0 flex items-center px-6 border-b" style="height: var(--kv-header-height); border-color: var(--kv-border-subtle);">
      <h1 class="text-[16px] font-semibold" style="color: var(--kv-text-primary);">{{ t('messageRequests.title') }}</h1>
      <!-- Rev.7: rozet yalnız görülmemiş istekleri sayar; hepsi görülünce kaybolur (sahip turu) -->
      <span
        v-if="unseenCount > 0"
        class="ml-2 min-w-[20px] h-[20px] px-1.5 flex items-center justify-center rounded-full text-[12px] font-bold text-white"
        style="background-color: var(--kv-accent-500);"
      >{{ unseenCount }}</span>
      <KvButton
        v-if="requests.length >= 2"
        variant="ghost"
        size="sm"
        class="ml-auto"
        :disabled="acting"
        @click="openRejectAll"
      >{{ t('messageRequests.rejectAll') }}</KvButton>
    </div>

    <!-- Açıklama şeridi -->
    <p class="shrink-0 px-6 py-2.5 text-[12px] border-b" style="color: var(--kv-text-muted); border-color: var(--kv-border-subtle);">
      {{ t('messageRequests.subtitle') }}
    </p>

    <!-- Yükleniyor -->
    <div v-if="loading" class="flex-1 flex items-center justify-center text-[14px]" style="color: var(--kv-text-muted);">
      {{ t('common.loading') }}
    </div>

    <!-- Boş durum -->
    <div v-else-if="requests.length === 0" class="flex-1 flex flex-col items-center justify-center gap-3 px-6 text-center">
      <svg width="48" height="48" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" style="color: var(--kv-text-muted);">
        <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
      </svg>
      <p class="text-[15px] font-medium" style="color: var(--kv-text-secondary);">{{ t('messageRequests.emptyTitle') }}</p>
      <p class="text-[13px] max-w-sm" style="color: var(--kv-text-muted);">{{ t('messageRequests.emptyHint') }}</p>
    </div>

    <!-- Liste + detay -->
    <div v-else class="flex-1 flex min-h-0">
      <!-- Sol: istek listesi -->
      <div class="w-[280px] shrink-0 overflow-y-auto border-r py-2" style="border-color: var(--kv-border-subtle);">
        <button
          v-for="req in requests"
          :key="req.channelId"
          class="w-full flex items-center gap-3 px-3 py-2.5 text-left cursor-pointer transition-colors"
          :class="selectedChannelId === req.channelId ? 'bg-[var(--kv-bg-elevated)]' : 'hover:bg-[var(--kv-bg-elevated)]'"
          :style="selectedChannelId === req.channelId ? 'box-shadow: inset 2px 0 0 var(--kv-accent-500);' : ''"
          @click="selectedChannelId = req.channelId"
        >
          <div
            class="w-9 h-9 rounded-full shrink-0 overflow-hidden flex items-center justify-center text-[14px] font-bold text-white"
            style="background-color: var(--kv-accent-500);"
          >
            <img v-if="req.requester?.avatarUrl" :src="req.requester.avatarUrl" :alt="req.requester.username" class="w-full h-full object-cover" />
            <span v-else>{{ (req.requester?.username ?? '?')[0].toUpperCase() }}</span>
          </div>
          <div class="flex-1 min-w-0">
            <!-- Rev.7: görülmemiş = kalın ad + parlak önizleme + Kor nokta (okunmamış e-posta dili) -->
            <p
              class="text-[14px] truncate"
              :class="req.unseen ? 'font-bold' : 'font-medium'"
              style="color: var(--kv-text-primary);"
            >{{ req.requester?.username ?? '—' }}</p>
            <p
              class="text-[12px] truncate"
              :style="{ color: req.unseen ? 'var(--kv-text-secondary)' : 'var(--kv-text-muted)' }"
            >{{ textOf(req) }}</p>
          </div>
          <span
            v-if="req.unseen"
            class="w-2 h-2 rounded-full shrink-0"
            style="background-color: var(--kv-accent-500);"
            role="img"
            :aria-label="t('messageRequests.unseenLabel')"
          />
        </button>
      </div>

      <!-- Sağ: seçili istek detayı -->
      <div v-if="selected" class="flex-1 min-w-0 flex flex-col p-6">
        <div class="flex items-center gap-3 mb-5">
          <div
            class="w-14 h-14 rounded-full shrink-0 overflow-hidden flex items-center justify-center text-[20px] font-bold text-white"
            style="background-color: var(--kv-accent-500);"
          >
            <img v-if="selected.requester?.avatarUrl" :src="selected.requester.avatarUrl" :alt="selected.requester.username" class="w-full h-full object-cover" />
            <span v-else>{{ (selected.requester?.username ?? '?')[0].toUpperCase() }}</span>
          </div>
          <div class="min-w-0">
            <p class="text-[18px] font-semibold truncate" style="color: var(--kv-text-primary);">{{ selected.requester?.username ?? '—' }}</p>
            <p class="text-[12px]" style="color: var(--kv-text-muted);">{{ formatTime(selected.createdAt) }}</p>
          </div>
        </div>

        <!-- Mesaj detayı -->
        <div class="rounded-[var(--kv-radius-md)] border px-4 py-3 mb-6" style="border-color: var(--kv-border-subtle); background-color: var(--kv-bg-elevated);">
          <p class="text-[11px] font-semibold uppercase tracking-widest mb-1.5" style="color: var(--kv-text-muted);">{{ t('messageRequests.messageLabel') }}</p>
          <p class="text-[14px] whitespace-pre-wrap break-words" style="color: var(--kv-text-primary);">{{ textOf(selected) }}</p>
        </div>

        <!-- Aksiyonlar -->
        <div class="flex flex-wrap items-center gap-2.5">
          <KvButton :disabled="acting" :loading="accepting" @click="accept">{{ t('messageRequests.accept') }}</KvButton>
          <KvButton variant="ghost" :disabled="acting" :loading="rejecting" @click="reject(false)">{{ t('messageRequests.reject') }}</KvButton>
          <button
            class="text-[14px] font-medium cursor-pointer transition-colors"
            style="color: var(--kv-danger);"
            :disabled="acting"
            @click="showBlockConfirm = true"
          >{{ t('messageRequests.rejectBlock') }}</button>
        </div>
        <p class="text-[12px] mt-4" style="color: var(--kv-text-muted);">{{ t('messageRequests.privacyNote') }}</p>
      </div>
      <div v-else class="flex-1 min-w-0 flex items-center justify-center px-6 text-center text-[14px]" style="color: var(--kv-text-muted);">
        {{ t('messageRequests.selectHint') }}
      </div>
    </div>

      </div><!-- /yüzen kart -->
    </div><!-- /iç flex -->

    <!-- Reddet + Engelle onayı -->
    <ConfirmDialog
      v-if="showBlockConfirm"
      :title="t('messageRequests.blockConfirmTitle')"
      :message="t('messageRequests.blockConfirmMessage', { name: selected?.requester?.username ?? '' })"
      :confirm-label="t('messageRequests.rejectBlock')"
      :loading="acting"
      @confirm="reject(true)"
      @cancel="showBlockConfirm = false"
    />

    <!-- Rev.7: Tümünü reddet onayı (engelleme yok; kabul toplu yapılmaz) -->
    <ConfirmDialog
      v-if="rejectAllIds"
      :title="t('messageRequests.rejectAllConfirmTitle')"
      :message="t('messageRequests.rejectAllConfirmMessage', { n: rejectAllIds.length })"
      :confirm-label="t('messageRequests.rejectAll')"
      :loading="acting"
      @confirm="rejectAll"
      @cancel="rejectAllIds = null"
    />
  </div>
</template>
