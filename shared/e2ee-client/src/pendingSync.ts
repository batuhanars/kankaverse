// E9 §3: sohbet ekranı açılmadan üyelik eşitleme. Kaçan `devices-changed` haberi uygulama açılınca yakalanır.
// Okunmamış mesaj koruması `syncGuarded`'dadır (soket olaylarıyla aynı kural).
import type { E2eeContext } from './context'
import { syncGuarded } from './channelSync'
import { e2eeErrorTag } from './errors'

/** Sunucunun "eksik cihaz var" dediği kanalları sırayla eşitler; birinin hatası diğerlerini durdurmaz (C77). */
export async function syncPendingChannels(ctx: E2eeContext): Promise<string[]> {
  const { data } = await ctx.api.needsSync()
  const synced: string[] = []
  for (const channelId of data.channelIds) {
    try {
      if ((await syncGuarded(ctx, channelId)) === 'synced') synced.push(channelId)
    } catch (e) {
      ctx.log?.(`[e2ee] açılış eşitlemesi: ${e2eeErrorTag(e)}`)
    }
    await ctx.yieldToUi?.()
  }
  return synced
}
