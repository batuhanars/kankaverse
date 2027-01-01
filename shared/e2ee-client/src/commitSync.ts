// Başkalarının commit'lerini sırayla işler (geride kalmışsak eksikleri sunucudan çeker).
import {
  DeviceKeyMismatchError,
  SenderMismatchError,
  UnknownDeviceError,
  type Group,
} from '@kankaverse/e2ee-core'
import type { E2eeCommitRow } from './ports'
import { fromB64 } from './b64'
import type { E2eeContext } from './context'
import { observeLeaves } from './deviceNotices'
import { devicesOf, type ChannelDevices } from './registry'
import { isStaleGroup } from './staleGroup'

/** Çalışan işlemin elindeki kanal cihaz listesi; conflict/yenileme sonrası tazelenir. */
export interface ChannelView {
  devices: ChannelDevices
  /** Doluysa commit işleme ve üretme bu epoch'ta durur (okunmamış mesaj koruması, E9). */
  maxEpoch?: number
  /** E9: işlem sürerken grup yeniden kuruldu: eldeki grupla hiçbir şey yapılmaz, çağıran sonra baştan okur. */
  superseded?: boolean
}

export const isUntrusted = (e: unknown): boolean =>
  e instanceof UnknownDeviceError ||
  e instanceof DeviceKeyMismatchError ||
  e instanceof SenderMismatchError

export async function refreshView(ctx: E2eeContext, channelId: string, view: ChannelView, group: Group) {
  const { data } = await ctx.api.channelState(channelId)
  view.devices = devicesOf(data)
  if (isStaleGroup(group, data)) view.superseded = true
}

/**
 * Güvenlik kapısı: tanınmayan cihaz / anahtar uyuşmazlığı / gönderen uyuşmazlığı görülürse kullanıcıya
 * uyarı çıkar ve hatayı yukarı at. Mesajlaşma durur, "sessizce devam" yok (§3.3).
 */
export async function guardUntrusted<T>(
  ctx: E2eeContext,
  channelId: string,
  task: () => Promise<T>,
): Promise<T> {
  try {
    return await task()
  } catch (e) {
    if (isUntrusted(e)) ctx.warn(channelId, 'unknown-device')
    throw e
  }
}

/** Tek commit: tanınmayan cihaz hatasında kayıt listesini bir kez tazeleyip yeniden dener (yeni kayıt olabilir). */
async function applyRow(
  ctx: E2eeContext,
  channelId: string,
  group: Group,
  row: E2eeCommitRow,
  view: ChannelView,
) {
  const commit = fromB64(row.commit)
  try {
    return await group.processCommit(commit, view.devices.registered)
  } catch (e) {
    if (!isUntrusted(e)) throw e
    await refreshView(ctx, channelId, view, group)
    if (view.superseded) return null // başka grubun commit'i: sahte "tanınmayan cihaz" uyarısı yok
    return group.processCommit(commit, view.devices.registered)
  }
}

/** Commit'in sunucu saati (ms); eski sunucuda ya da bozuk değerde undefined (yerel saate düşülür). */
const serverTime = (row: E2eeCommitRow): number | undefined => {
  const t = row.createdAt ? Date.parse(row.createdAt) : NaN
  return Number.isNaN(t) ? undefined : t
}

/**
 * Grubu sunucunun epoch'una (ya da `view.maxEpoch`'a) getirir; her adım sonrası durum diske yazılır.
 * `afterRow`: her commit'ten sonra çağrılır (o epoch'un mesajları anahtar silinmeden çözülsün).
 */
export async function catchUp(
  ctx: E2eeContext,
  channelId: string,
  group: Group,
  view: ChannelView,
  afterRow?: () => Promise<void>,
) {
  const ceiling = view.maxEpoch ?? Infinity
  // Nesil açıkça söylenir: durum okuma ile bu istek arasında yeniden kurulursa yabancı commit gelmesin.
  const generation = (await ctx.store.recovery.loadGeneration(channelId)) ?? undefined
  while (group.isActive && group.epoch < ceiling && !view.superseded) {
    const { data } = await ctx.api.commits(channelId, group.epoch, generation)
    // İlk satır tam bizim epoch'umuz olmalı; boşluk varsa (geçmiş eksik) uydurma yapma, dur.
    if (data.length === 0 || data[0].epoch !== group.epoch) return
    for (const row of data) {
      if (row.epoch !== group.epoch || group.epoch >= ceiling) break
      const before = new Set(group.memberDeviceIds())
      const applied = await applyRow(ctx, channelId, group, row, view)
      if (!applied) return
      await ctx.store.saveGroup(channelId, group)
      if (applied.removed) return ctx.warn(channelId, 'removed')
      await observeLeaves(ctx, channelId, group, view.devices, before, serverTime(row)) // E2 §3.3 "yeni cihaz eklendi"
      await afterRow?.()
    }
  }
}
