// E9 istemci durumu: yerel grubun nesli, sunucu onayı bekleyen grup, arşivler ve önceki grubun yaprakları.
// Hepsi `groups` bölümünde: cihaz durumu sıfırlanınca birlikte gider, yeni vault bölümü gerekmez.
import { deserializeGroup, fromUtf8, utf8, type CryptoProvider, type Group } from '@kankaverse/e2ee-core'
import { ArchivedGroup, type ArchiveEntry } from './archivedGroup'
import { fromB64, toB64 } from './b64'
import type { Vault } from './ports'

const ARCHIVE_LIMIT = 2
const PENDING_LIMIT = 4
const ARCHIVE_TTL_MS = 30 * 24 * 60 * 60 * 1000

export interface PendingGroup {
  group: Group
  generation: number | null
}

interface PendingRow {
  groupId: string
  group: string
  generation: number | null
}

const blobKey = (channelId: string, groupId: string) => `archivedGroup:${channelId}:${groupId}`

export class RecoveryStore {
  private vault: Vault
  private provider: CryptoProvider

  constructor(vault: Vault, provider: CryptoProvider) {
    this.vault = vault
    this.provider = provider
  }

  private async read<T>(key: string): Promise<T | null> {
    const bytes = await this.vault.get('groups', key)
    return bytes ? (JSON.parse(fromUtf8(bytes)) as T) : null
  }

  private write(key: string, value: unknown): Promise<void> {
    return this.vault.put('groups', key, utf8(JSON.stringify(value)))
  }

  /** Yerel grubun nesli; eski sunucuda ya da E9 öncesi kayıtta null. */
  loadGeneration(channelId: string): Promise<number | null> {
    return this.read<number>(`${channelId}:generation`)
  }

  async saveGeneration(channelId: string, generation: number | null): Promise<void> {
    const key = `${channelId}:generation`
    if (generation === null) await this.vault.delete('groups', key)
    else await this.write(key, generation)
  }

  /**
   * Sunucu onayı bekleyen gruplar. Birden çok olabilir: yolda kalan istek, sonraki denemeden SONRA da kabul edilebilir;
   * tek kayıt tutulsa ikinci deneme ilkini ezer, cihaz üye sayılıp grupsuz kalırdı.
   */
  async listPending(channelId: string): Promise<PendingGroup[]> {
    const rows = await this.pendingRows(channelId)
    return rows.map((r) => ({ group: deserializeGroup(fromB64(r.group), this.provider), generation: r.generation }))
  }

  private async pendingRows(channelId: string): Promise<PendingRow[]> {
    return (await this.read<PendingRow[]>(`${channelId}:pending`)) ?? []
  }

  async addPending(channelId: string, group: Group, generation: number | null): Promise<void> {
    const row = { groupId: toB64(group.groupId), group: toB64(group.serialize()), generation }
    await this.write(`${channelId}:pending`, [...(await this.pendingRows(channelId)), row].slice(-PENDING_LIMIT))
  }

  /** Kesin reddedilen tek istek; yoldaki diğerleri kalır. */
  async removePending(channelId: string, groupId: string): Promise<void> {
    const rest = (await this.pendingRows(channelId)).filter((r) => r.groupId !== groupId)
    if (rest.length === 0) await this.clearPending(channelId)
    else await this.write(`${channelId}:pending`, rest)
  }

  clearPending(channelId: string): Promise<void> {
    return this.vault.delete('groups', `${channelId}:pending`)
  }

  /** Önceki grubun bilinen yaprakları: yeni grupta "yeni cihaz" satırı bununla karşılaştırılır. */
  loadPrevLeaves(channelId: string): Promise<string[] | null> {
    return this.read<string[]>(`${channelId}:prevLeaves`)
  }

  savePrevLeaves(channelId: string, deviceIds: string[]): Promise<void> {
    return this.write(`${channelId}:prevLeaves`, deviceIds)
  }

  deletePrevLeaves(channelId: string): Promise<void> {
    return this.vault.delete('groups', `${channelId}:prevLeaves`)
  }

  private async index(channelId: string): Promise<ArchiveEntry[]> {
    return (await this.read<ArchiveEntry[]>(`${channelId}:archives`)) ?? []
  }

  /** Dizini yazar, SONRA düşen arşivlerin baytlarını siler (dizin olmayan bayta işaret etmesin). */
  private async commitIndex(channelId: string, before: ArchiveEntry[], keep: ArchiveEntry[]) {
    await this.write(`${channelId}:archives`, keep)
    const kept = new Set(keep.map((e) => e.groupId))
    for (const e of before) {
      if (!kept.has(e.groupId)) await this.vault.delete('groups', blobKey(channelId, e.groupId))
    }
  }

  /** Süresi geçenler okurken de düşer. */
  async listArchives(channelId: string): Promise<ArchiveEntry[]> {
    const all = await this.index(channelId)
    const live = all.filter((e) => Date.now() - e.at < ARCHIVE_TTL_MS)
    if (live.length !== all.length) await this.commitIndex(channelId, all, live)
    return live
  }

  /**
   * 🔴 Sıra: baytlar, sonra dizin; güncel grubu çağıran EN SON siler. Arada kapanırsa hiçbir şey kaybolmaz.
   */
  async archive(channelId: string, group: Group, meta: { generation: number | null; joinedAt: number | null }) {
    const groupId = toB64(group.groupId)
    await this.vault.put('groups', blobKey(channelId, groupId), group.serialize())
    const before = await this.index(channelId)
    const others = before.filter((e) => e.groupId !== groupId && Date.now() - e.at < ARCHIVE_TTL_MS)
    const keep = [...others, { groupId, ...meta, at: Date.now() }].slice(-ARCHIVE_LIMIT)
    await this.commitIndex(channelId, before, keep)
  }

  async loadArchive(channelId: string, groupId: string): Promise<ArchivedGroup | null> {
    const entry = (await this.listArchives(channelId)).find((e) => e.groupId === groupId)
    if (!entry) return null
    const bytes = await this.vault.get('groups', blobKey(channelId, groupId))
    return bytes ? new ArchivedGroup(entry, deserializeGroup(bytes, this.provider)) : null
  }

  saveArchive(channelId: string, archive: ArchivedGroup): Promise<void> {
    return this.vault.put('groups', blobKey(channelId, archive.entry.groupId), archive.serialize())
  }
}
