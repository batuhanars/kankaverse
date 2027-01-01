// E9 §6: ölü grubun yeniden kurulması, istemci yarısı. Gerçek çekirdek (MLS) + sahte sunucu; sunucu ve sağlayıcı
// flowSuite beforeEach'inden gelir. "Kaybolan cihaz": sunucuda kayıtlı ama bir daha kullanılmayan cihaz.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DeviceRemovedError } from '../src/channelSync'
import { GroupNotReadyError, PeerNoDeviceError } from '../src/context'
import type { WaitInfo } from '../src/engine'
import { CallKeyUnavailableError, SendAbortedError } from '../src/errors'
import { LocalStore } from '../src/localStore'
import { fail } from './fakeServer'
import { as, CH, login, provider, restart, send, server, show, type Msg, type Profile } from './flowSuite'

const EARLY = '2026-11-10T09:00:00.000Z'
const TIMINGS = { minGapMs: 5, deadlineMs: 5000, peerRecheckMs: 30, jitterMs: 0, retryMs: 5 }
const noDelay = { delayMs: 0 }

const enter = (userId: string, timings = TIMINGS) => login(userId, { joinTimings: timings })
const storeOf = (p: Profile) => new LocalStore(p.vault, provider)
const generation = () => server.groups.get(CH)!.generation
const contents = async (p: Profile, msgs: Msg[]) => (await show(p, msgs)).map((m) => m.content)
const read = (p: Profile, asc: Msg[]) => as(p, (e) => e.hydrateHistory(CH, [...asc].reverse(), async () => []))
const until = async (ok: () => boolean) => vi.waitFor(() => expect(ok()).toBe(true), { interval: 2, timeout: 3000 })

/** Her kullanıcının bir cihazı, grup kurulu ve ilk mesaj herkeste çözülmüş. */
async function group(users: string[]): Promise<{ first: Profile[]; m1: Msg }> {
  if (users.length > 2) server.makeGroup(CH, users, EARLY)
  const first: Profile[] = []
  for (const u of users) first.push(await enter(u))
  const m1 = await send(first[0], 'm1', 'ilk')
  for (const p of first.slice(1)) {
    await as(p, (e) => e.onWelcome())
    await show(p, [m1])
  }
  return { first, m1 }
}

/** A tarafında bir cihaz daha: A1 ekler, epoch 1 ilerler. */
async function epochUp(A1: Profile): Promise<void> {
  await enter('A')
  await as(A1, (e) => e.syncReadChannel(CH))
}

/** Yeni bir A cihazı yazar: kimse eklemediği için grup yeniden kurulur. */
async function rebuildBy(userId = 'A', id = 'n1'): Promise<{ device: Profile; msg: Msg }> {
  server.rebuild = true
  const device = await enter(userId)
  return { device, msg: await send(device, id, `yeni grup ${id}`) }
}

/** C gruptan çıkarıldı (commit işlendi) ve geri eklendi; henüz kimse onu yeniden gruba katmadı. */
let readder: Profile
async function readdedC(): Promise<Profile> {
  const { first } = await group(['A', 'B', 'C'])
  const [A1, , C1] = first
  readder = A1
  server.removeMember(CH, 'C', new Date().toISOString())
  await as(A1, (e) => e.onGroupChanged(CH))
  server.addMember(CH, 'C', new Date().toISOString())
  await as(C1, (e) => e.onGroupChanged(CH))
  return C1
}

function waitLog() {
  const seen: (WaitInfo | null)[] = []
  return { seen, onWait: (w: WaitInfo | null) => void seen.push(w) }
}

export function recoverySuite(label: string) {
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })
  for (const users of [
    ['A', 'B'],
    ['A', 'B', 'C'],
  ])
    recoveryFlows(`${label}, ${users.length} kullanıcı`, users)
  pendingGroupTests(label)
  readingTests(label)
  waitingTests(label)
  sendAndCallTests(label)
}

function recoveryFlows(label: string, users: string[]) {
  describe(`[${label}] ölü grup yeniden kurulur (E9)`, () => {
    it('🔴 eski cihazların hepsi kayboldu: yazan bekler, yeniden kurar, herkes okur ve cevaplar', async () => {
      const { m1 } = await group(users)
      server.rebuild = true
      server.joinWaitMs = 40
      const next: Profile[] = []
      for (const u of users) next.push(await enter(u))
      const log = waitLog()
      const cipher = await as(next[0], (e) => e.encrypt(CH, 'geri döndüm', { onWait: log.onWait }))
      expect(cipher).not.toBeNull()
      expect(log.seen).toEqual([{ kind: 'preparing' }, null])
      expect([generation(), server.rebuildCalls]).toEqual([2, 1])
      const m2 = await send(next[0], 'm2', 'ikinci')
      for (const p of next.slice(1)) {
        expect(await as(p, (e) => e.onWelcome())).toEqual([CH])
        expect(await contents(p, [m2])).toEqual(['ikinci'])
        expect((await show(p, [m1]))[0]).toMatchObject({ content: '', e2eeStatus: 'undecryptable' })
      }
      const reply = await send(next[1], 'm3', 'hoş geldin')
      expect(await contents(next[0], [reply])).toEqual(['hoş geldin'])
    })

    it('aynı anda yeniden kurma: biri kazanır, diğerleri Welcome ile katılır, tüm mesajlar gider', async () => {
      await group(users)
      server.rebuild = true
      const next: Profile[] = []
      for (const u of users) next.push(await enter(u))
      const msgs = await Promise.all(next.map((p, i) => send(p, `r${i}`, `yarış ${i}`)))
      expect(generation()).toBe(2)
      for (const p of next) {
        await as(p, (e) => e.onWelcome())
        expect(await contents(p, msgs)).toEqual(users.map((_, i) => `yarış ${i}`))
      }
    })

    it('🔴 çevrimdışı kalan üye: eski gruptaki okunmamışı da yenisini de çözer', async () => {
      const { first } = await group(users)
      const [A1, B1] = first
      const old = await send(A1, 'u1', 'okunmamış')
      await epochUp(A1)
      const later = await send(A1, 'u2', 'sonraki epoch')
      const { msg } = await rebuildBy()
      const again: Profile = { ...B1, engine: (await restart('B', B1.family, B1.vault))! }
      await as(again, (e) => e.onWelcome())
      expect((await read(again, [old, later, msg])).map((m) => m.content).reverse()).toEqual([
        'okunmamış',
        'sonraki epoch',
        'yeni grup n1',
      ])
      expect(again.warnings).toEqual([])
      expect(await as(again, (e) => e.encrypt(CH, 'yazabiliyorum'))).not.toBeNull()
    })
  })
}

function pendingGroupTests(label: string) {
  describe(`[${label}] bekleyen grup ve yarıda kalma (E9)`, () => {
    it.each(['createGroup', 'rebuild'] as const)(
      '🔴 %s kabul edildi ama cevap kayboldu: cihaz bekleyen grubu alır ve yazar',
      async (call) => {
        let writer: Profile
        let other: Profile
        if (call === 'createGroup') {
          writer = await enter('A')
          other = await enter('B')
        } else {
          other = (await group(['A', 'B'])).first[1]
          server.rebuild = true
          writer = await enter('A')
        }
        server.loseResponse = call
        await expect(as(writer, (e) => e.encrypt(CH, 'kayıp'))).rejects.toThrow('cevap kayboldu')
        expect(await storeOf(writer).recovery.listPending(CH)).toHaveLength(1)
        const msg = await send(writer, 'p1', 'sonunda')
        expect(await storeOf(writer).recovery.listPending(CH)).toEqual([])
        await as(other, (e) => e.onWelcome())
        expect(await contents(other, [msg])).toEqual(['sonunda'])
        expect(generation()).toBe(call === 'rebuild' ? 2 : 1)
      },
    )

    it('uygulama yeniden açılınca bekleyen grup sohbet açılışında alınır', async () => {
      const A1 = await enter('A')
      await enter('B')
      server.loseResponse = 'createGroup'
      await expect(as(A1, (e) => e.encrypt(CH, 'kayıp'))).rejects.toThrow()
      const again = (await restart('A', A1.family, A1.vault))!
      await again.open(CH)
      expect(await storeOf(A1).loadGroup(CH)).not.toBeNull()
      expect(await again.encryptOffline(CH, 'ağsız')).not.toBeNull()
    })

    it.each([
      ['createGroup', fail(429, 'THROTTLED'), true],
      ['createGroup', fail(503, 'INTERNAL'), false],
      ['rebuild', fail(429, 'E2EE_REBUILD_LIMIT'), true],
      ['rebuild', fail(503, 'INTERNAL'), false],
    ] as const)('%s reddi (%o): yalnız kesin ret bekleyeni siler', async (call, error, removed) => {
      if (call === 'rebuild') {
        await group(['A', 'B'])
        server.rebuild = true
      } else await enter('B')
      const A2 = await enter('A')
      server.reject[call] = error
      await expect(as(A2, (e) => e.encrypt(CH, 'x'))).rejects.toThrow(error.message)
      expect((await storeOf(A2).recovery.listPending(CH)).length === 0).toBe(removed)
    })

    it('🔴 yolda kalan ilk istek ikinci denemeden sonra ulaşırsa cihaz grupsuz kalmaz', async () => {
      await group(['A', 'B'])
      server.rebuild = true
      const A2 = await enter('A', { ...TIMINGS, deadlineMs: 300 })
      server.deferRebuild = true
      await expect(as(A2, (e) => e.encrypt(CH, 'x'))).rejects.toThrow('zaman aşımı')
      server.reject.rebuild = fail(503, 'INTERNAL')
      await expect(as(A2, (e) => e.encrypt(CH, 'x'))).rejects.toThrow('INTERNAL')
      server.reject = {}
      await server.late!()
      expect(await as(A2, (e) => e.encrypt(CH, 'sonunda'))).not.toBeNull()
      expect(generation()).toBe(2)
    })

    it('🔴 çıkarılıp geri eklenen cihaz: eski pasif grup, yoldaki isteğin bekleyen grubunu sildirmez', async () => {
      const C1 = await readdedC()
      server.welcomes = server.welcomes.filter((w) => w.target !== C1.deviceId()) // önceki üyeliğe ait, sayılmaz
      server.rebuild = true
      server.deferRebuild = true
      await expect(as(C1, (e) => e.encrypt(CH, 'x'))).rejects.toThrow('zaman aşımı')
      await as(C1, (e) => e.open(CH))
      await server.late!()
      expect(await as(C1, (e) => e.encrypt(CH, 'sonunda'))).not.toBeNull()
      expect(generation()).toBe(2)
    })

    it('🔴 Welcome işlenirken grup yazıldı, cihaz yazılamadan kapandı: sonraki işlemede toparlanır', async () => {
      const A1 = await enter('A')
      const B1 = await enter('B')
      const m1 = await send(A1, 'm1', 'ilk')
      const spy = vi.spyOn(LocalStore.prototype, 'saveDevice').mockRejectedValueOnce(new Error('kapandı'))
      await as(B1, (e) => e.onWelcome())
      expect(spy).toHaveBeenCalled()
      expect(await storeOf(B1).loadGroup(CH)).not.toBeNull()
      expect(server.welcomes[0].done).toBe(false)
      spy.mockRestore()
      const again = (await restart('B', B1.family, B1.vault))!
      await again.onWelcome()
      expect(server.welcomes[0].done).toBe(true)
      expect((await again.hydrate(CH, [m1]))[0].content).toBe('ilk')
      expect(await again.encrypt(CH, 'cevap')).not.toBeNull()
    })

    it('🔴 durum okuma ile commit okuma arasında yeniden kurulursa yabancı commit işlenmez, uyarı çıkmaz', async () => {
      const { first } = await group(['A', 'B'])
      const [A1, B1] = first
      await epochUp(A1)
      server.beforeCommits = async () => void (await rebuildBy())
      await as(B1, (e) => e.onGroupChanged(CH))
      expect(generation()).toBe(2)
      expect(B1.warnings).toEqual([])
      await as(B1, (e) => e.onWelcome())
      expect(await as(B1, (e) => e.encrypt(CH, 'yeni grupta'))).not.toBeNull()
    })

    it('cihaz satırı: yeniden kurulan grupta yeni cihaz görünür, kendi hesabım görünmez', async () => {
      const { first } = await group(['A', 'B'])
      const [A1, B1] = first
      const { device } = await rebuildBy()
      await as(A1, (e) => e.onWelcome())
      await as(B1, (e) => e.onWelcome())
      expect(await as(B1, (e) => e.deviceNotices(CH))).toMatchObject([{ userId: 'A', kind: 'new', count: 1 }])
      expect(await as(A1, (e) => e.deviceNotices(CH))).toEqual([])
      expect(await as(device, (e) => e.deviceNotices(CH))).toEqual([])
    })

    it('🔴 kimliği olan kişinin imzasız cihazı yeniden kurmada "doğrulanmamış" satırı üretir', async () => {
      server.identity.enabled = true
      const { first } = await group(['A', 'B'])
      for (const p of first) await p.engine.identitySynced
      for (const p of first) await as(p, (e) => e.onGroupChanged(CH))
      const { device } = await rebuildBy()
      expect(server.identity.sigs.has(device.deviceId())).toBe(false)
      await as(first[1], (e) => e.onWelcome())
      expect(await as(first[1], (e) => e.deviceNotices(CH))).toMatchObject([{ userId: 'A', kind: 'unverified' }])
    })
  })
}

function readingTests(label: string) {
  describe(`[${label}] arşivden çözme (E9)`, () => {
    it('🔴 4ten fazla epoch geride: arşiv tek tek ilerler, hepsi okunur, son mesajın epochunda durur', async () => {
      const { first } = await group(['A', 'B'])
      const [A1, B1] = first
      const oldGroupId = server.groups.get(CH)!.groupId
      const log: Msg[] = []
      for (let i = 0; i < 7; i++) {
        await epochUp(A1)
        log.push(await send(A1, `g${i}`, `ara ${i}`))
      }
      const lastEpoch = server.groups.get(CH)!.epoch
      await epochUp(A1)
      await rebuildBy()
      await as(B1, (e) => e.onWelcome())
      // Canlı tek mesaj arşivi ilerletmez, kalıcı da yazmaz.
      expect(await contents(B1, [log[6]])).toEqual([''])
      expect((await storeOf(B1).recovery.loadArchive(CH, oldGroupId))!.epoch).toBe(1)
      expect(await storeOf(B1).loadMessage('g6')).toBeNull()
      expect((await read(B1, log)).map((m) => m.content).reverse()).toEqual(log.map((_, i) => `ara ${i}`))
      expect((await storeOf(B1).recovery.loadArchive(CH, oldGroupId))!.epoch).toBe(lastEpoch)
    })

    it('yeni grubun mesajı Welcome’dan önce gelirse kalıcı başarısız yazılmaz, sonra okunur', async () => {
      const { first } = await group(['A', 'B'])
      const B1 = first[1]
      const { msg } = await rebuildBy()
      server.holdWelcomes = true
      expect(await contents(B1, [msg])).toEqual([''])
      expect((await read(B1, [msg]))[0].content).toBe('')
      expect(await storeOf(B1).loadMessage(msg.id)).toBeNull()
      server.holdWelcomes = false
      expect(await as(B1, (e) => e.onWelcome())).toEqual([CH]) // e2ee:welcome olayı
      expect(await contents(B1, [msg])).toEqual(['yeni grup n1'])
    })

    it('arşivde eksik commit varsa yalnız geçmiş okumada kalıcı yazılır', async () => {
      const { first } = await group(['A', 'B'])
      const [A1, B1] = first
      await epochUp(A1)
      const lost = await send(A1, 'u1', 'kayıp commit')
      await rebuildBy()
      server.handshakes = server.handshakes.filter((h) => !(h.generation === 1 && h.epoch === 1))
      await as(B1, (e) => e.onWelcome())
      expect(await contents(B1, [lost])).toEqual([''])
      expect(await storeOf(B1).loadMessage('u1')).toBeNull()
      expect((await read(B1, [lost]))[0]).toMatchObject({ content: '', e2eeStatus: 'undecryptable' })
      expect(await storeOf(B1).loadMessage('u1')).not.toBeNull()
    })

    it('🔴 arşivde tanınmayan cihazın commit’i: yalnız arkasındaki eski mesaj kalır, güncel sohbet okunur', async () => {
      const { first } = await group(['A', 'B'])
      const [A1, B1] = first
      const early = await send(A1, 'e1', 'önceki')
      const gone = await enter('A')
      await as(A1, (e) => e.syncReadChannel(CH))
      const behind = await send(A1, 'e2', 'arkada')
      server.devices.delete(gone.deviceId())
      const { msg } = await rebuildBy()
      await as(B1, (e) => e.onWelcome())
      const out = (await read(B1, [early, behind, msg])).map((m) => m.content).reverse()
      expect(out).toEqual(['önceki', '', 'yeni grup n1'])
      expect(await storeOf(B1).loadMessage('e2')).toBeNull()
      expect(B1.warnings).toEqual([])
    })

    it('kanal başına en çok 2 arşiv; 30 günü geçen silinir', async () => {
      const { first } = await group(['A', 'B'])
      const B1 = first[1]
      const ids: string[] = []
      for (let i = 0; i < 3; i++) {
        ids.push(server.groups.get(CH)!.groupId)
        await rebuildBy('A', `n${i}`)
        await as(B1, (e) => e.onWelcome())
      }
      const list = async () => (await storeOf(B1).recovery.listArchives(CH)).map((a) => a.groupId)
      expect(await list()).toEqual(ids.slice(1))
      expect(await storeOf(B1).recovery.loadArchive(CH, ids[0])).toBeNull()
      vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 31 * 24 * 60 * 60 * 1000 })
      expect(await list()).toEqual([])
      expect((await B1.vault.keys('groups')).filter((k) => k.startsWith('archivedGroup:'))).toEqual([])
    })

    it('geri alma (encrypted:false) grubu bugünkü gibi siler, arşivlemez', async () => {
      const { first } = await group(['A', 'B'])
      server.rollback(CH)
      await as(first[0], (e) => e.open(CH))
      expect(await storeOf(first[0]).loadGroup(CH)).toBeNull()
      expect(await storeOf(first[0]).recovery.listArchives(CH)).toEqual([])
    })
  })
}

function waitingTests(label: string) {
  /** B'nin hiç etkin cihazı yok, A'nın eski cihazı da yok: yeni A cihazı yazmak istiyor. */
  async function noPeer() {
    const { first } = await group(['A', 'B'])
    for (const p of first) server.revoke(p.deviceId(), new Date())
    server.rebuild = true
    return enter('A')
  }

  describe(`[${label}] bekleme (E9)`, () => {
    it('karşı tarafın cihazı yoksa bekler, cihaz gelince kendiliğinden gider (düz gönderim yok)', async () => {
      const A2 = await noPeer()
      const log = waitLog()
      let done = false
      const sent = as(A2, (e) => e.encrypt(CH, 'bekleyen', { onWait: log.onWait })).finally(() => (done = true))
      await until(() => log.seen.length > 0)
      expect([log.seen[0], done]).toEqual([{ kind: 'peer', userIds: ['B'] }, false])
      await enter('B')
      await as(A2, (e) => e.onDevicesChanged(CH, noDelay))
      expect(await sent).not.toBeNull()
      expect(log.seen.at(-1)).toBeNull()
      expect(generation()).toBe(2)
    })

    it('iptal: bekleyen gönderim SendAbortedError ile biter', async () => {
      const A2 = await noPeer()
      const log = waitLog()
      const abort = new AbortController()
      const sent = as(A2, (e) => e.encrypt(CH, 'sil', { onWait: log.onWait, signal: abort.signal }))
      const result = expect(sent).rejects.toThrow(SendAbortedError)
      await until(() => log.seen.length > 0)
      abort.abort()
      await result
      expect(log.seen.at(-1)).toBeNull()
    })

    it('release bekleyenleri uyandırıp reddeder', async () => {
      const A2 = await noPeer()
      const log = waitLog()
      const result = expect(as(A2, (e) => e.encrypt(CH, 'x', { onWait: log.onWait }))).rejects.toThrow(SendAbortedError)
      await until(() => log.seen.length > 0)
      A2.engine.release()
      await result
    })

    it('bekleme göstergesi olmayan yol hemen PeerNoDeviceError alır', async () => {
      const A2 = await noPeer()
      const error = await as(A2, (e) => e.encrypt(CH, 'x')).catch((e: unknown) => e)
      expect(error).toBeInstanceOf(PeerNoDeviceError)
      expect(error).toBeInstanceOf(GroupNotReadyError)
    })

    it('hazırlık süresi dolunca GroupNotReadyError; beklerken motor kilidi tutulmaz', async () => {
      await group(['A', 'B'])
      server.members.set('ch2', ['A', 'B'])
      server.rebuild = true
      server.joinWaitMs = 10_000
      const A2 = await enter('A', { ...TIMINGS, deadlineMs: 300 })
      const order: string[] = []
      const log = waitLog()
      const stuck = as(A2, (e) => e.encrypt(CH, 'x', { onWait: log.onWait })).catch((e: unknown) => {
        order.push('stuck')
        return e
      })
      await until(() => log.seen.length > 0)
      await as(A2, (e) => e.encrypt('ch2', 'öteki')).then(() => order.push('other'))
      expect(await stuck).toBeInstanceOf(GroupNotReadyError)
      expect(order).toEqual(['other', 'stuck'])
      expect(server.rebuildCalls).toBe(0)
    })

    it('süre dolmadan canlı üye eklerse yeniden kurulmaz', async () => {
      const { first } = await group(['A', 'B'])
      server.rebuild = true
      server.joinWaitMs = 2000
      const A2 = await enter('A')
      server.onJoinRequest = () =>
        void setTimeout(async () => {
          await as(first[0], (e) => e.onDevicesChanged(CH, noDelay))
          await as(A2, (e) => e.onWelcome())
        }, 0)
      expect(await as(A2, (e) => e.encrypt(CH, 'eklendim'))).not.toBeNull()
      expect([generation(), server.rebuildCalls]).toEqual([1, 0])
    })

    it('arada commit gelirse 409: istemci baştan okur ve Welcome ile katılır', async () => {
      const { first } = await group(['A', 'B'])
      server.rebuild = true
      const A2 = await enter('A')
      server.beforeRebuild = () => as(first[0], (e) => e.syncReadChannel(CH))
      expect(await as(A2, (e) => e.encrypt(CH, 'canlıymış'))).not.toBeNull()
      expect([generation(), server.rebuildCalls]).toEqual([1, 1])
    })

    it('açılış yalnız dürter: katılma isteği yollar, yeniden kurmaz', async () => {
      await group(['A', 'B'])
      server.rebuild = true
      const A2 = await enter('A')
      await as(A2, (e) => e.open(CH))
      expect([server.joinCalls, server.rebuildCalls]).toEqual([[CH], 0])
    })

    it('bayrak kapalıyken davranış bugünkü gibi: istek yok, hemen GroupNotReadyError', async () => {
      await group(['A', 'B'])
      const A2 = await enter('A')
      await as(A2, (e) => e.open(CH))
      const error = await as(A2, (e) => e.encrypt(CH, 'x', { onWait: () => {} })).catch((e: unknown) => e)
      expect(error).toBeInstanceOf(GroupNotReadyError)
      expect(error).not.toBeInstanceOf(PeerNoDeviceError)
      expect(server.joinCalls).toEqual([])
    })

    it('gruptan çıkarılmış pasif cihaz reddedilirse DeviceRemovedError', async () => {
      const C1 = await readdedC()
      server.rebuild = true
      await expect(as(C1, (e) => e.encrypt(CH, 'x'))).rejects.toThrow(DeviceRemovedError)
    })

    it('pasif cihaza Welcome tam katılma isteği sırasında gelirse "çıkarıldın" denmez, mesaj gider', async () => {
      const C1 = await readdedC()
      server.rebuild = true
      server.beforeJoin = () => as(readder, (e) => e.onGroupChanged(CH))
      expect(await as(C1, (e) => e.encrypt(CH, 'döndüm'))).not.toBeNull()
      expect(generation()).toBe(1)
    })
  })
}

function sendAndCallTests(label: string) {
  /** A1-B1 grubu; ilk POST'tan hemen önce grup yeniden kurulur, sunucu kapısı eski mesajı reddeder. */
  async function staleOnce(id: string) {
    const { first } = await group(['A', 'B'])
    const accepted: Msg[] = []
    let rebuilt: Profile | null = null
    let posts = 0
    const result = await as(first[0], (e) =>
      e.sendSealed(CH, 'bir kez', async (cipher) => {
        posts++
        rebuilt ??= (await rebuildBy('B', 'r')).device
        server.messageGate(CH, cipher.ciphertext)
        const msg = { id, channelId: CH, content: '', createdAt: EARLY, encrypted: true, ...cipher }
        accepted.push({ ...msg, senderDeviceId: first[0].deviceId() })
        return msg
      }),
    )
    return { result, accepted, posts, rebuilt: rebuilt! }
  }

  describe(`[${label}] gönderim ve arama (E9)`, () => {
    it('🔴 E2EE_GROUP_STALE: yeni grupla bir kez daha şifrelenir, tek mesaj gider', async () => {
      const { result, accepted, posts, rebuilt } = await staleOnce('s1')
      expect(result).not.toBeNull()
      expect([accepted.length, posts]).toEqual([1, 2])
      expect(await contents(rebuilt, accepted)).toEqual(['bir kez'])
    })

    it('sürekli STALE en çok 2 kez daha denenir; şifresiz DM null döner', async () => {
      const { first } = await group(['A', 'B'])
      let posts = 0
      await expect(
        as(first[0], (e) =>
          e.sendSealed(CH, 'x', async () => {
            posts++
            throw fail(409, 'E2EE_GROUP_STALE')
          }),
        ),
      ).rejects.toThrow('E2EE_GROUP_STALE')
      expect(posts).toBe(3)
      server.members.set('plain', ['A', 'Z'])
      expect(await as(first[0], (e) => e.sendSealed('plain', 'x', async () => 'gitti'))).toBeNull()
    })

    it('🔴 arama: aynı epochta nesiller farklı anahtar verir, iki taraf yeni anahtarda buluşur', async () => {
      const { first } = await group(['A', 'B'])
      const [A1, B1] = first
      const old = await as(A1, (e) => e.callKey(CH, 1, 1))
      expect(old).toMatchObject({ epoch: 1, generation: 1 })
      const stale = await as(A1, (e) => e.callKey(CH, 1, 2)).catch((e: unknown) => e)
      expect((stale as CallKeyUnavailableError).reason).toBe('STALE')
      const { device } = await rebuildBy()
      const fresh = await as(device, (e) => e.callKey(CH, 1, 2))
      for (const p of [A1, B1]) {
        const key = await as(p, (e) => e.callKey(CH, 1, 2))
        expect(key).toMatchObject({ epoch: 1, generation: 2 })
        expect(key.key).toEqual(fresh.key)
      }
      expect(fresh.key).not.toEqual(old.key)
    })
  })
}
