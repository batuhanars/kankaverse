// Kanal düzeyi senkron: commit'leri işle + üyelik farkını kapat; kanal açılışı; gönderim öncesi grup.
import type { Group } from '@kankaverse/e2ee-core'
import { catchUp, guardUntrusted, type ChannelView } from './commitSync'
import { GroupNotReadyError, type E2eeContext } from './context'
import { observeIdentities } from './deviceNotices'
import { createChannelGroup, enoughMembersHaveDevice } from './groupCreate'
import { MAX_ADD_PER_COMMIT, plan, reconcile } from './reconcile'
import { devicesOf } from './registry'
import type { E2eeChannelState } from './ports'
import { e2eeErrorTag } from './errors'
import { isStaleGroup, settleLocalGroup } from './staleGroup'
import { processWelcomes } from './welcomes'

export interface ChannelInfo {
  encrypted: boolean
  /** Ayraç zamanı: şifreli bölümün başlangıcı (E2eeGroup.createdAt). */
  createdAt: string | null
}

/** Bu cihaz gruptan çıkarıldı: gönderemez, sohbette uyarı görünür. */
export class DeviceRemovedError extends Error {}

export async function syncGroup(
  ctx: E2eeContext,
  channelId: string,
  group: Group,
  view: ChannelView,
) {
  await guardUntrusted(ctx, channelId, async () => {
    await catchUp(ctx, channelId, group, view)
    await reconcile(ctx, channelId, group, view)
  })
  // E7 §4.2: kimlik sıfırlaması commit üretmez (yapraklar aynı kalır); değişim yalnız durum tazelenince görülür.
  // Pasif grupta (bu cihaz çıkarıldı) kendi yaprağımız yok: gözlem de yok.
  if (group.isActive) {
    await observeIdentities(ctx, channelId, view.devices, view.devices.owners.get(group.ownDeviceId))
  }
}

/**
 * ts-mls bir grubun yalnız son 4 epoch'unun anahtarını saklar (`retainKeysForEpochs`). Daha fazla ilerlersek
 * eski epoch'ta duran OKUNMAMIŞ mesaj bir daha çözülemez.
 */
const RETAINED_EPOCHS = 4

/** Okunmamış mesaj kaybetmeden çıkılabilecek en yüksek epoch: okuma noktası + saklanan geçmiş. */
export async function readLimit(ctx: E2eeContext, channelId: string, group: Group): Promise<number> {
  let readEpoch = await ctx.store.loadReadEpoch(channelId)
  if (readEpoch === null) {
    readEpoch = group.epoch
    await ctx.store.saveReadEpoch(channelId, readEpoch)
  }
  return readEpoch + RETAINED_EPOCHS
}

export type GuardedResult = 'synced' | 'skipped'

/**
 * 🔴 R7, E9: mesajlar okunmadan yapılan TEK eşitleme kuralı. İlerleme `readLimit`'i aşacaksa gruba dokunulmaz
 * ('skipped'); sohbet açılınca önce mesajlar çözülür, sonra `syncChannel` eşitler. Çıkarılmış olmak yine bildirilir.
 */
export async function advanceGuarded(
  ctx: E2eeContext,
  channelId: string,
  group: Group,
  state: E2eeChannelState,
): Promise<GuardedResult> {
  const maxEpoch = await readLimit(ctx, channelId, group)
  const view: ChannelView = { devices: devicesOf(state), maxEpoch }
  const { remove, add } = plan(group, view)
  const ownCommits = (remove.length > 0 ? 1 : 0) + Math.ceil(add.length / MAX_ADD_PER_COMMIT)
  const target = (state.epoch ?? group.epoch) + ownCommits
  if (target > group.epoch && target > maxEpoch) {
    const { revokedAt, former } = view.devices
    if (revokedAt.has(group.ownDeviceId) || former.has(group.ownDeviceId)) ctx.warn(channelId, 'removed')
    await ctx.store.saveBehind(channelId, (state.epoch ?? 0) > group.epoch)
    return 'skipped'
  }
  await syncGroup(ctx, channelId, group, view)
  await ctx.store.saveBehind(channelId, false)
  return 'synced'
}

/**
 * Soket olayları, Welcome sonrası ve açılış eşitlemesi: `syncChannel` gibi (bayat grup düşer, Welcome ile katılınır)
 * ama `advanceGuarded` sınırıyla. 'none' = eşitlenecek etkin grup yok.
 */
export async function syncGuarded(ctx: E2eeContext, channelId: string): Promise<GuardedResult | 'none'> {
  const current = await loadCurrent(ctx, channelId)
  if (!current?.group.isActive || current.state.epoch === null) return 'none'
  return advanceGuarded(ctx, channelId, current.group, current.state)
}

/** Yerel grup + sunucu durumu. Bayat grup düşülür, sunucuda yeni grup varsa bekleyen Welcome ile katılınır. */
async function loadCurrent(ctx: E2eeContext, channelId: string) {
  const known = (await ctx.store.loadGroup(channelId)) !== null
  if (!known && (await ctx.store.recovery.listPending(channelId)).length === 0) return null
  const { data: state } = await ctx.api.channelState(channelId)
  if (await settleLocalGroup(ctx, channelId, state)) {
    if (!state.encrypted) return null
    await processWelcomes(ctx)
  }
  const group = await ctx.store.loadGroup(channelId)
  return group ? { group, state } : null
}

/**
 * Yerel grubu yükler ve eşitler; grup yoksa null. Yerel grup bayatsa (§6.4) düşülür; sunucuda yeni grup
 * varsa bekleyen Welcome ile katılınır. Bayat grupla commit işlenmez.
 * 🔴 SINIRSIZ: yalnız sohbetin geçmişi çözüldükten sonra çağrılır; diğer her yol `syncGuarded`.
 */
export async function syncChannel(ctx: E2eeContext, channelId: string): Promise<Group | null> {
  const current = await loadCurrent(ctx, channelId)
  if (!current) return null
  const view = { devices: devicesOf(current.state) }
  await syncGroup(ctx, channelId, current.group, view)
  return current.group
}

/**
 * DM açılışı: şifreli mi öğren, şifreliyse bekleyen Welcome'ları işle. Commit senkronu BİLİNÇLİ burada
 * yok: gruptan çıkarılan bir cihazın henüz çözülmemiş mesajı, çıkarma commit'i işlendikten sonra
 * çözülemez (ts-mls: yaprak yok). Önce mesajlar çözülür, senkron arkasından gelir (`onGroupChanged`).
 */
export async function openChannel(ctx: E2eeContext, channelId: string): Promise<ChannelInfo> {
  const { data: state } = await ctx.api.channelState(channelId)
  const info = { encrypted: state.encrypted, createdAt: state.createdAt }
  await settleLocalGroup(ctx, channelId, state) // geri alma ya da yeniden kurma sonrası bayat grup (§6.4)
  if (!state.encrypted) return info
  const local = await ctx.store.loadGroup(channelId)
  if (!local || !local.isActive) {
    await processWelcomes(ctx) // pasif grup = yok (geri eklenmiş olabiliriz)
    await nudgeMembers(ctx, channelId, state)
  }
  return info
}

/**
 * E9 §12: açılış yalnız dürter (katılma isteği), yeniden kurma gönderimde yapılır. Bekleme süresi burada
 * başladığı için gönderimde kısalır. Hata açılışı düşürmez.
 */
async function nudgeMembers(ctx: E2eeContext, channelId: string, state: E2eeChannelState) {
  if (!state.rebuild || !enoughMembersHaveDevice(state)) return
  if ((await ctx.store.loadGroup(channelId))?.isActive) return
  await ctx.api.joinRequest(channelId).catch((e) => ctx.log?.(`[e2ee] katılma isteği: ${e2eeErrorTag(e)}`))
}

/** E9: grupta değiliz ve yeniden kurma açık: çağıran (joinWait) bekler ya da yeniden kurar. */
export interface OutsideGroup {
  outside: E2eeChannelState
  /** Yerelde çıkarılmış (pasif) grup duruyor. */
  passive: boolean
}

/**
 * Gönderim için grup: şifreliyse yerel grup (yoksa Welcome bekle), şifreli değilse kur. `null` = DM
 * şifresiz kalacak (karşı taraf uygun değil); o durumda istemci düz gönderir.
 */
export async function groupForSend(
  ctx: E2eeContext,
  channelId: string,
  retried = false,
): Promise<Group | OutsideGroup | null> {
  const { data: state } = await ctx.api.channelState(channelId)
  await settleLocalGroup(ctx, channelId, state) // bayat grupla şifreleme yok (§6.4)
  if (!state.encrypted) {
    const outcome = await createChannelGroup(ctx, channelId, state)
    if (outcome === 'ineligible') return null
    if (outcome === 'exists') await processWelcomes(ctx)
  }
  let group = await ctx.store.loadGroup(channelId)
  if (!group || !group.isActive) {
    // Pasif yerel grup (çıkarılmıştık) "yok" sayılır: geri eklendiysek bekleyen Welcome ile yeniden katılırız.
    await processWelcomes(ctx)
    group = await ctx.store.loadGroup(channelId)
  }
  if (state.rebuild && !group?.isActive) return { outside: state, passive: !!group }
  if (!group) throw new GroupNotReadyError()
  const ready = await closeGap(ctx, channelId, group, state)
  if (!ready) {
    // Eşitlerken grup yeniden kuruldu: bir kez baştan.
    if (retried) throw new GroupNotReadyError()
    return groupForSend(ctx, channelId, true)
  }
  if (!ready.isActive) throw new DeviceRemovedError()
  return ready
}

/**
 * 🔴 R7: gönderim kapısı (E2 §3.2, E9). Gruptaki iptal edilmiş ya da eski üyeye ait yaprak varsa, şifrelemeden ÖNCE
 * çıkarma commit'i senkronlanır; yerel grup sunucunun gerisindeyse de eşitlenir (eski epoch'la şifrelenen mesajı
 * alıcı çözemeyebilir). Eşitleme okunmamış mesajı silecekse ya da yaprak hâlâ duruyorsa mesaj ŞİFRELENMEZ; sohbet
 * açılıp okununca gider. Gerek yoksa ağa ek çağrı yok. null = bu arada grup yeniden kuruldu.
 */
async function closeGap(
  ctx: E2eeContext,
  channelId: string,
  group: Group,
  state: E2eeChannelState,
): Promise<Group | null> {
  if (!group.isActive) return group
  const view = { devices: devicesOf(state) }
  const behind = state.epoch !== null && group.epoch < state.epoch
  if (!behind && plan(group, view).remove.length === 0) return group
  if ((await advanceGuarded(ctx, channelId, group, state)) === 'skipped') throw new GroupNotReadyError()
  if (group.isActive) {
    const { data: fresh } = await ctx.api.channelState(channelId)
    if (isStaleGroup(group, fresh)) return null
    if (plan(group, { devices: devicesOf(fresh) }).remove.length > 0) throw new GroupNotReadyError()
  }
  return group
}

/**
 * Ağsız şifreleme (hızlı cevap) kapısı: ağa çıkılamadığı için yalnız ÖNBELLEKTEKİ görünüme bakılır. Çıkarılması
 * gereken yaprak biliniyorsa şifrelenmez (kullanıcı uygulamayı açıp senkron bekler); görünüm yoksa bilgi yok, geçer.
 */
export async function assertNoStaleLeavesOffline(ctx: E2eeContext, channelId: string, group: Group) {
  const snapshot = await ctx.store.loadView(channelId)
  if (snapshot && plan(group, { devices: devicesOf(snapshot) }).remove.length > 0) throw new GroupNotReadyError()
}
