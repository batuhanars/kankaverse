// E9 §4.4: arşivdeki (yeniden kurma öncesi) gruptan mesaj çözme.
import { DecryptError } from '@kankaverse/e2ee-core'
import type { ArchivedGroup } from './archivedGroup'
import { fromB64 } from './b64'
import { isUntrusted } from './commitSync'
import type { E2eeContext } from './context'
import { e2eeErrorTag } from './errors'
import type { E2eeCommitRow } from './ports'
import { devicesOf, type ChannelDevices } from './registry'

export type AdvanceResult = 'ok' | 'untrusted'
type RowResult = 'applied' | 'broken' | 'untrusted'

/**
 * Tanınmayan cihazın commit'i UYGULANMAZ ama fırlatmaz da: kapanmış bir grup yüzünden güncel sohbet okunamaz olmasın.
 * "Mesajlaşma durduruldu" bandı da verilmez, güncel grup sağlamdır.
 */
async function applyRow(
  ctx: E2eeContext,
  channelId: string,
  archive: ArchivedGroup,
  row: E2eeCommitRow,
  devices: ChannelDevices,
): Promise<RowResult> {
  const commit = fromB64(row.commit)
  try {
    await archive.processCommit(commit, devices.registered)
    return 'applied'
  } catch (e) {
    if (!isUntrusted(e)) return 'broken'
  }
  const { data } = await ctx.api.channelState(channelId) // yeni kayıt olabilir: bir kez tazele
  try {
    await archive.processCommit(commit, devicesOf(data).registered)
    return 'applied'
  } catch (e) {
    if (!isUntrusted(e)) return 'broken'
    ctx.log?.(`[e2ee] arşiv ilerlemedi: ${e2eeErrorTag(e)}`)
    return 'untrusted'
  }
}

/**
 * Arşivi eski neslin commit'leriyle TAM `target` epoch'una kadar ilerletir (fazlası ara mesajların anahtarını
 * silerdi). Her adım sonrası yazılır. Ağ hatası fırlar: kalıcı sonuç yazılmaz.
 */
export async function advanceArchive(
  ctx: E2eeContext,
  channelId: string,
  archive: ArchivedGroup,
  target: number,
  devices: ChannelDevices,
): Promise<AdvanceResult> {
  const generation = archive.entry.generation
  if (generation === null) return 'ok'
  while (archive.isActive && archive.epoch < target) {
    const { data } = await ctx.api.commits(channelId, archive.epoch, generation)
    if (data[0]?.epoch !== archive.epoch) return 'ok'
    for (const row of data) {
      if (row.epoch !== archive.epoch || archive.epoch >= target) break
      const result = await applyRow(ctx, channelId, archive, row, devices)
      if (result !== 'applied') return result === 'untrusted' ? 'untrusted' : 'ok'
      await ctx.store.recovery.saveArchive(channelId, archive)
    }
  }
  return 'ok'
}

/** Çözülen yük ya da null (arşiv bu epoch'ta değil ya da anahtar yok). */
export async function decryptArchived(archive: ArchivedGroup, ciphertext: Uint8Array, senderDeviceId: string) {
  try {
    return (await archive.decrypt(ciphertext, senderDeviceId)).payload
  } catch (e) {
    if (e instanceof DecryptError) return null
    throw e
  }
}
