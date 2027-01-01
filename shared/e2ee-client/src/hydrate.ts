// Şifreli mesajları ekran için çözer. İlke (E1 §1.6): her mesaj BİR KEZ çözülür, sonuç yerel depoya yazılır,
// ekran oradan okur (MLS anahtarı kullanınca silinir; ikinci çözme zaten başarısız olur).
import { DecryptError, type Group } from '@kankaverse/e2ee-core'
import type { ArchivedGroup } from './archivedGroup'
import { advanceArchive, decryptArchived } from './archiveRead'
import { fromB64, toB64 } from './b64'
import type { ChannelView } from './commitSync'
import { catchUp, guardUntrusted } from './commitSync'
import { readLimit, syncGroup } from './channelSync'
import type { E2eeContext } from './context'
import { digestOf, type StoredMessage } from './localStore'
import { parseMlsHeader, type MlsHeader } from './mlsHeader'
import type { E2eeChannelState } from './ports'
import { devicesOf } from './registry'
import { settleLocalGroup } from './staleGroup'
import { processWelcomes } from './welcomes'
import { decryptToRecord, frankingHolds } from './decryptRecord'

export interface WireMessage {
  id: string
  channelId: string
  createdAt: string
  encrypted?: boolean
  ciphertext?: string
  senderDeviceId?: string | null
  /** E4: gönderenin mesaj taahhüdü (base64); v2 yükü doğrulamak için. */
  frankingTag?: string | null
}

/** Ekranda gösterilecek karar: kayıt (gösterilir), 'hidden' (iptal cihazdan, gösterilmez) ya da henüz yok. */
type Resolution =
  /** `fresh`: bu çağrıda MLS ile çözüldü (depodan okunmadı); ağır iş, ölçülür ve arayüze nefes verilir. */
  | { kind: 'record'; record: StoredMessage; fresh?: boolean }
  | { kind: 'hidden' }
  /** Şimdilik çözülemedi ama kalıcı yazılmadı (grup yok / kendi mesajımız): sonra çözülebilir. */
  | { kind: 'unavailable' }
  | { kind: 'pending' }

/** Kendi mesajımızın düz bilgisi: yük metni, gönderim zamanı ve (v2 ise) parmak izi anahtarı. */
export interface OwnEntry {
  body: string
  sentAt: number
  fk?: string
}

/** Gönderilen/düzenlenen kendi mesajlarımız: ciphertext özeti → bilgi (kendi mesajını çözemezsin). */
export type OwnPlain = Map<string, OwnEntry>

export class Hydrator {
  private group: Group | null | undefined
  private view: ChannelView | undefined
  private ownDeviceId: string | null = null
  private joinedAt: number | null = null
  /** E9: sunucunun güncel grubu; bu gruba ait mesaj yerelde grup yokken kalıcı "çözülemedi" yazılmaz. */
  private serverGroupId: string | null = null
  private archives = new Map<string, ArchivedGroup | null>()
  private ctx: E2eeContext
  private channelId: string
  private own: OwnPlain
  /** Geçmiş çözme: sohbetin mesajları sırayla elimizde. Değilse (tek canlı mesaj) grup sınırı aşamaz. */
  private history: boolean
  /** Çözme yarıda kesildi: okuma noktası ilerletilmez. Motor işaretler. */
  failed = false
  /**
   * Çevrimdışı mod (E3 §9): ağa HİÇ çıkılmaz; görünüm önbellekten gelir, commit senkronu ve bayat grup
   * kontrolü yok. Çözülemeyen mesaj `unavailable` döner ve ASLA kalıcı başarısızlık yazılmaz (eksik
   * commit olabilir; karar çevrimiçi yolun).
   */
  private offline: boolean // kanal durumu 403 dönerse (eski üye) çalışma anında true olur, bkz. onlineState

  constructor(ctx: E2eeContext, channelId: string, own: OwnPlain, offline = false, history = false) {
    this.ctx = ctx
    this.channelId = channelId
    this.own = own
    this.offline = offline
    this.history = history
  }

  private async init() {
    if (this.group !== undefined) return
    const state = this.offline ? null : await this.onlineState()
    if (state) await this.settle(state) // bayat grupla çözme denenmez (§6.4)
    this.group = await this.step('group-load', () => this.ctx.store.loadGroup(this.channelId))
    this.joinedAt = await this.ctx.store.loadJoinedAt(this.channelId)
    this.ownDeviceId = (await this.step('device-load', () => this.ctx.getDevice())).deviceId
    const snapshot = state ?? (await this.step('view-load', () => this.ctx.store.loadView(this.channelId)))
    this.view = snapshot ? { devices: devicesOf(snapshot) } : undefined
  }

  /**
   * Kanal durumu. C62 (sahip bulgusu 2026-11-13): gruptan ayrılmış/çıkarılmış eski üyeye sunucu 403 döner; bu hata
   * yukarı çıkarsa TÜM sayfa (yerelde çözülmüş kayıtlar dahil) "çözülemedi" sayılıp gizleniyordu. 403'te ağsız yola
   * düşülür: önbellekteki görünüm, commit senkronu yok, kalıcı başarısızlık yazımı yok. İstemcinin kanalı "eski"
   * bilmesine gerek kalmaz (sayfa yenilemede liste yüklenmeden önce de doğru çalışır). Diğer hatalar aynen çıkar.
   */
  private async onlineState() {
    try {
      return (await this.ctx.api.channelState(this.channelId)).data
    } catch (e) {
      if ((e as { response?: { status?: number } }).response?.status !== 403) throw e
      this.offline = true
      return null
    }
  }

  /** E9: yeniden kurulmuşsa eski grup arşive gider ve bekleyen Welcome ile katılınır. true = grup düştü. */
  private async settle(state: E2eeChannelState): Promise<boolean> {
    this.serverGroupId = state.groupId
    const dropped = await settleLocalGroup(this.ctx, this.channelId, state)
    if (dropped && state.encrypted) await processWelcomes(this.ctx)
    return dropped
  }

  private get groupId(): string | null {
    return this.group ? toB64(this.group.groupId) : null
  }

  /** Mesaj güncel yerel gruptan mı. Başlık okunamazsa bugünkü yol (evet). */
  private isCurrentGroup(m: WireMessage): boolean {
    const header = parseMlsHeader(fromB64(m.ciphertext!))
    return !header || toB64(header.groupId) === this.groupId
  }

  /** Çevrimdışı (bildirim) yolunda adım süresi ölçümü (E3 Rev.3 k.5): yalnız ad + süre, içerik yok. */
  private async step<T>(name: string, fn: () => Promise<T>): Promise<T> {
    if (!this.offline || !this.ctx.metric) return fn()
    const t0 = Date.now()
    try {
      return await fn()
    } finally {
      this.ctx.metric(`push-step ${name}`, Date.now() - t0, 1)
    }
  }

  /** Kayıtta ve özeti aynıysa çözülmüş sayılır (liste sayfalama durma koşulu bunu kullanır). */
  async isResolved(m: WireMessage): Promise<boolean> {
    if (!m.encrypted || !m.ciphertext) return true
    const stored = await this.ctx.store.loadMessage(m.id)
    return stored?.digest === digestOf(fromB64(m.ciphertext))
  }

  private isHidden(m: WireMessage): boolean {
    const devices = this.view?.devices
    if (!m.senderDeviceId || !devices) return false
    // Gönderen cihaz iptal edildikten ya da sahibi gruptan çıktıktan SONRA oluşan mesaj gösterilmez
    // (§3.3, E2 §3.2); öncesi meşrudur, kalır.
    const cutoff = Math.min(
      devices.revokedAt.get(m.senderDeviceId) ?? Infinity,
      devices.former.get(m.senderDeviceId) ?? Infinity,
    )
    return Date.parse(m.createdAt) >= cutoff
  }

  private async resolveOne(m: WireMessage, final: boolean): Promise<Resolution> {
    const ct = fromB64(m.ciphertext!)
    const digest = digestOf(ct)
    const stored = await this.ctx.store.loadMessage(m.id)
    if (stored?.digest === digest) return { kind: 'record', record: await this.promoteIfVerified(m, stored) }
    await this.init()
    if (this.offline && !this.view) return { kind: 'unavailable' } // önbellek görünümü yok: iptal kuralı uygulanamaz
    if (this.isHidden(m)) return { kind: 'hidden' }
    const own = this.own.get(digest)
    if (own !== undefined) return this.save(m, digest, 'ok', own.body, own.fk, own.sentAt)
    // Kendi cihazımızın gönderdiği ama düz metni elimizde olmayan mesaj çözülemez (anahtar kullanıldı).
    if (m.senderDeviceId === this.ownDeviceId) return this.offline ? { kind: 'unavailable' } : pending(final)
    const header = parseMlsHeader(ct)
    if (header && toB64(header.groupId) !== this.groupId) return this.resolveOtherGroup(m, ct, digest, header, final)
    if (!this.group) return this.offline ? { kind: 'unavailable' } : pending(final)
    return this.decrypt(m, ct, digest, final)
  }

  /** E9: mesaj güncel yerel gruptan değil: arşiv, henüz alınmamış güncel grup ya da cihaz öncesi eski grup. */
  private async resolveOtherGroup(
    m: WireMessage,
    ct: Uint8Array,
    digest: string,
    header: MlsHeader,
    final: boolean,
  ): Promise<Resolution> {
    if (this.offline) return { kind: 'unavailable' }
    const groupId = toB64(header.groupId)
    let archive = this.archives.get(groupId)
    if (archive === undefined) {
      archive = await this.ctx.store.recovery.loadArchive(this.channelId, groupId)
      this.archives.set(groupId, archive)
    }
    if (archive) return this.fromArchive(m, ct, digest, header, archive)
    // Güncel grup (Welcome henüz yok) ya da sunucuda grup yok: sonra çözülebilir.
    if (!this.serverGroupId || groupId === this.serverGroupId) return pending(final)
    return final ? this.save(m, digest, 'undecryptable', '') : { kind: 'pending' }
  }

  private async fromArchive(
    m: WireMessage,
    ct: Uint8Array,
    digest: string,
    header: MlsHeader,
    archive: ArchivedGroup,
  ): Promise<Resolution> {
    // Arşiv yalnız geçmiş okunurken ilerler: canlı tek mesaj eski okunmamışların anahtarını silmesin.
    if (this.history && header.epoch > archive.epoch) {
      const moved = await advanceArchive(this.ctx, this.channelId, archive, header.epoch, this.view!.devices)
      if (moved === 'untrusted') return { kind: 'unavailable' } // cihaz sonradan tanınabilir: kalıcı yazılmaz
    }
    const sender = m.senderDeviceId ?? ''
    const payload = await guardUntrusted(this.ctx, this.channelId, () => decryptArchived(archive, ct, sender))
    if (payload) {
      const ctx = { channelId: m.channelId, senderDeviceId: sender, frankingTag: m.frankingTag }
      const rec = decryptToRecord(payload, ctx)
      // Güncel gruptaki sıra: önce metin, sonra grup (anahtar).
      const resolution = await this.save(m, digest, rec.status, rec.body, rec.fk, rec.sentAt)
      await this.ctx.store.recovery.saveArchive(this.channelId, archive)
      return resolution
    }
    if (!this.history) return { kind: 'unavailable' }
    const { joinedAt } = archive.entry
    const afterJoin = joinedAt !== null && Date.parse(m.createdAt) >= joinedAt
    return this.save(m, digest, afterJoin ? 'failed' : 'undecryptable', '')
  }

  /**
   * `unverified` kayıt, mesaj şimdi (doğru) `frankingTag` ile geldiyse depodaki `fk`+gövde+`sentAt` ile yeniden
   * doğrulanır; tutarsa `ok`'a terfi eder (çözme gerekmez). Tag yoksa/yanlışsa `unverified` kalır.
   */
  private async promoteIfVerified(m: WireMessage, stored: StoredMessage): Promise<StoredMessage> {
    if (stored.status !== 'unverified' || stored.fk === undefined || stored.sentAt === undefined) return stored
    const claim = { fk: stored.fk, body: stored.body, sentAt: stored.sentAt }
    const ctx = { channelId: m.channelId, senderDeviceId: m.senderDeviceId ?? '', frankingTag: m.frankingTag }
    if (!frankingHolds(claim, ctx)) return stored
    const promoted: StoredMessage = { ...stored, status: 'ok' }
    await this.ctx.store.saveMessage(promoted)
    return promoted
  }

  private async decrypt(
    m: WireMessage,
    ct: Uint8Array,
    digest: string,
    final: boolean,
  ): Promise<Resolution> {
    try {
      return await this.step('decrypt', async () => {
        const result = await guardUntrusted(this.ctx, this.channelId, () =>
          this.group!.decrypt(ct, m.senderDeviceId ?? ''),
        )
        const rec = decryptToRecord(result.payload, {
          channelId: m.channelId,
          senderDeviceId: m.senderDeviceId ?? '',
          frankingTag: m.frankingTag,
        })
        // Önce metin, sonra grup: grup yazılınca anahtar diskten silinir. Arada kapanırsa kayıt özetten bulunur.
        const resolution = await this.save(m, digest, rec.status, rec.body, rec.fk, rec.sentAt)
        await this.ctx.store.saveGroup(this.channelId, this.group!)
        return resolution
      })
    } catch (e) {
      if (!(e instanceof DecryptError)) throw e
      if (this.offline) return { kind: 'unavailable' } // commit eksik olabilir: kalıcı yazma, çevrimiçi yol karar verir
      // Son turda hâlâ çözülemiyorsa kalıcı yaz, bir daha denenmez. Katılımdan ÖNCEKİ mesaj
      // "cihaz eklenmeden önce"; katılımdan sonrakiyse ayrı durum (zaman bilinmiyorsa eski davranış).
      return final ? this.save(m, digest, this.failureStatus(m), '') : { kind: 'pending' }
    }
  }

  private failureStatus(m: WireMessage): StoredMessage['status'] {
    // Pasif grup (bu cihaz çıkarılmış, henüz yeniden katılmadı): grubun içinde olmadığımız bir dönem, 'failed' değil cihaz öncesi.
    const sentAfterJoin = this.joinedAt !== null && Date.parse(m.createdAt) >= this.joinedAt && this.group?.isActive === true
    return sentAfterJoin ? 'failed' : 'undecryptable'
  }

  private async save(
    m: WireMessage,
    digest: string,
    status: StoredMessage['status'],
    body: string,
    fk?: string,
    sentAt?: number,
  ): Promise<Resolution> {
    const record: StoredMessage = { id: m.id, channelId: m.channelId, status, body, digest }
    if (fk !== undefined) record.fk = fk
    if (sentAt !== undefined) record.sentAt = sentAt
    await this.ctx.store.saveMessage(record)
    return { kind: 'record', record, fresh: true }
  }

  /** `msgs` eskiden yeniye sıralı olmalı: MLS aynı gönderenin mesajlarını sırayla çözmeyi bekler. */
  async resolveAll(msgs: WireMessage[]): Promise<Map<string, Resolution>> {
    const out = new Map<string, Resolution>()
    const todo = msgs.filter((m) => m.encrypted && m.ciphertext)
    const retry: WireMessage[] = []
    const t0 = Date.now()
    let fresh = 0
    for (const m of todo) {
      const r = await this.resolveOne(m, false)
      if (r.kind === 'pending') retry.push(m)
      else out.set(m.id, r)
      if (r.kind === 'record' && r.fresh) {
        fresh++
        if (fresh === 10) this.ctx.metric?.('hydrate-first-10', Date.now() - t0, fresh)
        // Çevrimdışı (bildirim) yolunda mola YOK: RN arka planda JS zamanlayıcılarını duraklatır, setTimeout
        // dönmez ve iş takılır (E3 Rev.2 cihaz turu). Tek mesaj çözüldüğü için arayüze nefes gerekmez.
        if (!this.offline) await this.ctx.yieldToUi?.()
      }
    }
    if (fresh > 0) this.ctx.metric?.('hydrate-total', Date.now() - t0, fresh)
    if (retry.length > 0) await this.catchUpThenFinalize(retry, out)
    return out
  }

  /**
   * İlk turda çözülemeyenler: belki mesaj yeni epoch'tan (commit eksik). Commit'ler TEK TEK işlenir ve her adımda
   * yeniden denenir (🔴 E9: hepsi birden işlenseydi ara epoch'ların anahtarı silinirdi), sonra son kez denenir.
   */
  private async catchUpThenFinalize(retry: WireMessage[], out: Map<string, Resolution>) {
    let pendingList = retry
    if (!this.offline) { // çevrimdışı modda 'pending' hiç üretilmez
      const { data: state } = await this.ctx.api.channelState(this.channelId)
      this.view!.devices = devicesOf(state)
      if ((await this.settle(state)) || !this.group) {
        this.group = await this.ctx.store.loadGroup(this.channelId)
        this.joinedAt = await this.ctx.store.loadJoinedAt(this.channelId)
        if (this.group) pendingList = await this.retryPending(pendingList, out)
      }
      // Commit yalnız güncel grubun mesajı bekliyorsa işlenir; başka grubunkiler için grup ilerletilmez.
      const current = this.groupId === state.groupId && pendingList.some((m) => this.isCurrentGroup(m))
      if (this.group && current) {
        const group = this.group
        const view = this.view!
        if (!this.history) {
          view.maxEpoch = await readLimit(this.ctx, this.channelId, group)
          // Canlı mesaj sınırın ötesinde: eski okunmamışlar için grup yerinde kalır, kalıcı sonuç yazılmaz.
          if ((state.epoch ?? 0) > view.maxEpoch) {
            for (const m of pendingList) out.set(m.id, { kind: 'unavailable' })
            return
          }
        }
        await guardUntrusted(this.ctx, this.channelId, () =>
          catchUp(this.ctx, this.channelId, group, view, async () => {
            pendingList = await this.retryPending(pendingList, out)
          }),
        )
        await syncGroup(this.ctx, this.channelId, group, view)
      }
    }
    for (const m of pendingList) out.set(m.id, await this.resolveOne(m, true))
  }

  private async retryPending(msgs: WireMessage[], out: Map<string, Resolution>): Promise<WireMessage[]> {
    const still: WireMessage[] = []
    for (const m of msgs) {
      const r = await this.resolveOne(m, false)
      if (r.kind === 'pending') still.push(m)
      else out.set(m.id, r)
    }
    return still
  }
}

const pending = (final: boolean): Resolution => ({
  kind: final ? 'unavailable' : 'pending',
})

export type { Resolution }
