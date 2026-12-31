// E8 §4.1: arama anahtarı. Kanalın MLS grubundan türetilir; anahtar ağa çıkmaz, hiçbir yere yazılmaz.
import type { Group } from '@kankaverse/e2ee-core'
import { fromB64 } from './b64'
import { openChannel, syncGuarded } from './channelSync'
import { guardUntrusted } from './commitSync'
import type { E2eeContext } from './context'
import { CallKeyUnavailableError } from './errors'
import { devicesOf } from './registry'

/**
 * Aramaya bağlanmadan önce: grubu sunucuyla eşitle, sonra bu epoch'un anahtarını türet.
 * - `openChannel`: bayat grubu düşer, bekleyen Welcome'ları işler (gruba yeni eklenmiş cihaz da katılabilsin).
 * - `syncGuarded`: bekleyen commit'leri işler (çıkarılmışsak grup pasif olur). Okunmamış mesaj sınırı yüzünden
 *   atlanırsa anahtar bellekteki kopyadan türetilir (`advancedCopy`), depodaki grup ilerlemez.
 * Grup yok ya da pasif → NOT_MEMBER. Eşitlemeden sonra hâlâ sunucunun epoch'unun gerisindeysek → STALE:
 * eski epoch'un anahtarıyla bağlanırsak kimseyi duyamayız. İleride olmak zararsız (sunucu cevabı bizden eski).
 */
export async function deriveCallKey(
  ctx: E2eeContext,
  channelId: string,
  serverEpoch: number,
): Promise<{ key: Uint8Array; epoch: number }> {
  await openChannel(ctx, channelId)
  const skipped = (await syncGuarded(ctx, channelId)) === 'skipped'
  const group = skipped ? await advancedCopy(ctx, channelId) : await ctx.store.loadGroup(channelId)
  if (!group || !group.isActive) throw new CallKeyUnavailableError('NOT_MEMBER')
  if (group.epoch < serverEpoch) throw new CallKeyUnavailableError('STALE')
  return group.exportCallKey(channelId)
}

/**
 * 🔴 R7: commit'leri yalnız BELLEKTEKİ taze grup kopyasına uygular (kimlikler her zamanki gibi doğrulanır). Depoya
 * hiçbir şey yazılmaz: arama güncel epoch'a gider, okunmamış mesajların anahtarı yerinde kalır.
 */
async function advancedCopy(ctx: E2eeContext, channelId: string): Promise<Group | null> {
  const group = await ctx.store.loadGroup(channelId)
  if (!group) return null
  const { data: state } = await ctx.api.channelState(channelId)
  const { registered } = devicesOf(state)
  await guardUntrusted(ctx, channelId, async () => {
    while (group.isActive) {
      const { data } = await ctx.api.commits(channelId, group.epoch)
      if (data.length === 0 || data[0].epoch !== group.epoch) return
      for (const row of data) {
        if (row.epoch !== group.epoch) break
        if ((await group.processCommit(fromB64(row.commit), registered)).removed) return
      }
    }
  })
  return group
}
