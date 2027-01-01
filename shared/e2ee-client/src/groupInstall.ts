// Bir grubu "güncel grup" yapmanın tek yolu (kurma, yeniden kurma, Welcome, bekleyen grubu alma) ve E9
// "bekleyen grup": sunucuya giden grup önce yerelde saklanır.
import type { Group } from '@kankaverse/e2ee-core'
import { toB64 } from './b64'
import type { E2eeContext } from './context'
import { observeLeaves } from './deviceNotices'
import { httpStatusOf } from './errors'
import type { E2eeChannelState } from './ports'
import { devicesOf, type ChannelDevices } from './registry'

/** Yeni ağacı gözler. Önceki grubun yaprakları saklıysa satırlar onunla karşılaştırılır (ilke 3). */
export async function observeNewTree(ctx: E2eeContext, channelId: string, group: Group, devices: ChannelDevices) {
  const previous = await ctx.store.recovery.loadPrevLeaves(channelId)
  await observeLeaves(ctx, channelId, group, devices, previous ? new Set(previous) : undefined)
  if (previous) await ctx.store.recovery.deletePrevLeaves(channelId)
}

export interface NewGroup {
  group: Group
  devices: ChannelDevices
  generation: number | null
}

/**
 * `afterSave`: grup diske indikten hemen sonra (Welcome yolunda cihaz kaydı). Sıra önemli: anahtar paketi
 * silinmiş cihaz grupsuz kalmasın.
 */
export async function installGroup(
  ctx: E2eeContext,
  channelId: string,
  { group, devices, generation }: NewGroup,
  afterSave?: () => Promise<void>,
) {
  await ctx.store.saveGroup(channelId, group)
  await afterSave?.()
  await ctx.store.saveJoinedAt(channelId, Date.now())
  await ctx.store.saveReadEpoch(channelId, group.epoch) // E9: hiç okunmadan ileri sarma sınırı buradan sayılır
  await ctx.store.saveBehind(channelId, false)
  await ctx.store.recovery.saveGeneration(channelId, generation)
  await observeNewTree(ctx, channelId, group, devices)
}

/**
 * 🔴 R7: sunucu kabul edip cevap kaybolursa cihaz üye sayılır ama grubu olmazdı (kalıcı kilit). Bu yüzden grup
 * önce bekleyen olarak yazılır. Kesin ret (4xx) bekleyeni siler; ağ/5xx belirsizdir, bekleyen kalır.
 */
export async function submitNewGroup(
  ctx: E2eeContext,
  channelId: string,
  fresh: NewGroup,
  post: () => Promise<unknown>,
) {
  await ctx.store.recovery.addPending(channelId, fresh.group, fresh.generation)
  try {
    await post()
  } catch (e) {
    const status = httpStatusOf(e)
    if (status !== undefined && status >= 400 && status < 500) {
      await ctx.store.recovery.removePending(channelId, toB64(fresh.group.groupId))
    }
    throw e
  }
  await installGroup(ctx, channelId, fresh)
  await ctx.store.recovery.clearPending(channelId)
}

/**
 * Sunucunun güncel grubu bekleyenlerden biriyse onu alır. Eşleşmeyen bekleyen kalır (istek hâlâ yolda olabilir);
 * hepsi ancak güncel grupta ETKİN olunca silinir. Pasif (çıkarılmış) eski grup yeterli değildir.
 */
export async function adoptPending(ctx: E2eeContext, channelId: string, state: E2eeChannelState) {
  const pending = await ctx.store.recovery.listPending(channelId)
  if (pending.length === 0) return
  const local = await ctx.store.loadGroup(channelId)
  if (!local?.isActive || toB64(local.groupId) !== state.groupId) {
    const match = pending.find((p) => toB64(p.group.groupId) === state.groupId)
    if (!match) return
    const generation = state.generation ?? match.generation
    await installGroup(ctx, channelId, { group: match.group, devices: devicesOf(state), generation })
  }
  await ctx.store.recovery.clearPending(channelId)
}
