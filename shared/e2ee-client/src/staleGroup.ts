// Sunucu durumu ile yerel grubu uzlaştıran tek yer (E1 §6.4, E9 §4.4): kanal açılışı, senkron, gönderim,
// Welcome işleme ve çözme hepsi aynı fonksiyonu çağırır.
import type { Group } from '@kankaverse/e2ee-core'
import { toB64 } from './b64'
import type { E2eeContext } from './context'
import { adoptPending } from './groupInstall'
import type { E2eeChannelState } from './ports'

/**
 * `encrypted: false` = sunucuda grup yok (geri alma): yerel grup da bayattır. Farklı groupId = yeni grup.
 */
export function isStaleGroup(local: Group, state: E2eeChannelState): boolean {
  return !state.encrypted || state.groupId !== toB64(local.groupId)
}

/**
 * Nesil değişimi: eski grup (etkinse) arşive taşınır, yaprakları saklanır. Görülen üyeler, sabitlemeler ve
 * cihaz satırları KALIR. Çıkarılmış (pasif) grup arşivlenmez.
 */
async function retireGroup(ctx: E2eeContext, channelId: string, local: Group, state: E2eeChannelState) {
  const { recovery } = ctx.store
  await recovery.savePrevLeaves(channelId, local.memberDeviceIds())
  if (local.isActive) {
    // Nesli kayıtlı değilse (E9 öncesi grup): sunucu 2. nesildeyse eski 1'dir, fazlasında bilinemez.
    const generation = (await recovery.loadGeneration(channelId)) ?? (state.generation === 2 ? 1 : null)
    await recovery.archive(channelId, local, { generation, joinedAt: await ctx.store.loadJoinedAt(channelId) })
  }
  await ctx.store.clearCurrentGroup(channelId)
}

/**
 * Sunucu durumu BAŞARIYLA okunduktan sonra çağrılır (ağ hatasında çağıran hata fırlatır, buraya gelinmez).
 * true = yerel grup düşüldü; çağıran bekleyen Welcome'ları işler.
 */
export async function settleLocalGroup(
  ctx: E2eeContext,
  channelId: string,
  state: E2eeChannelState,
): Promise<boolean> {
  const local = await ctx.store.loadGroup(channelId)
  if (!state.encrypted) {
    if (!local) return false
    await ctx.store.deleteGroup(channelId) // geri alma: bugünkü gibi, arşivsiz
    return true
  }
  const stale = !!local && isStaleGroup(local, state)
  if (local && stale) await retireGroup(ctx, channelId, local, state)
  await adoptPending(ctx, channelId, state)
  const generation = state.generation ?? null
  if (local && !stale && generation !== null && (await ctx.store.recovery.loadGeneration(channelId)) !== generation) {
    await ctx.store.recovery.saveGeneration(channelId, generation)
  }
  return stale
}
