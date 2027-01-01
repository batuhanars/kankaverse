// E9 §4.4: yeniden kurmadan önceki grup. YALNIZ mesaj çözer: `Group` dışarı verilmez, böylece arşivle
// şifreleme, commit üretme ve arama anahtarı türetme derlenmez.
import type { DecryptResult, ExpectedDevice, Group, ProcessCommitResult } from '@kankaverse/e2ee-core'

export interface ArchiveEntry {
  groupId: string
  /** null = nesli bilinmiyor: arşiv çözer ama commit çekip ilerleyemez. */
  generation: number | null
  joinedAt: number | null
  /** Arşivlenme zamanı (ms): 30 gün sonra silinir. */
  at: number
}

export class ArchivedGroup {
  readonly entry: ArchiveEntry
  private group: Group

  constructor(entry: ArchiveEntry, group: Group) {
    this.entry = entry
    this.group = group
  }

  get epoch(): number {
    return this.group.epoch
  }

  get isActive(): boolean {
    return this.group.isActive
  }

  decrypt(ciphertext: Uint8Array, senderDeviceId: string): Promise<DecryptResult> {
    return this.group.decrypt(ciphertext, senderDeviceId)
  }

  /** Yalnız eski neslin commit'i (eski mesaja ulaşmak için). */
  processCommit(commit: Uint8Array, expected: readonly ExpectedDevice[]): Promise<ProcessCommitResult> {
    return this.group.processCommit(commit, expected)
  }

  serialize(): Uint8Array {
    return this.group.serialize()
  }
}
