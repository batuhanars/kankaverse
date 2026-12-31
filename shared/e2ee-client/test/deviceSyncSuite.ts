// E9 §3: yeni cihaz, sohbet ekranı açılmadan da gruba eklenir; açılış eşitlemesi okunmamış mesajı kaybettirmez.
import { describe, expect, it } from 'vitest'
import { LocalStore } from '../src/localStore'
import { as, CH, login, provider, restart, send, server, show, T0, type Msg, type Profile } from './flowSuite'

const noDelay = { delayMs: 0 }

/** A1-B1 grubu kurulu, ilk mesaj çözülmüş. */
async function pair(): Promise<{ A1: Profile; B1: Profile }> {
  const A1 = await login('A')
  const B1 = await login('B')
  const m1 = await send(A1, 'm1', 'ilk')
  await as(B1, (e) => e.onWelcome())
  await show(B1, [m1])
  return { A1, B1 }
}

/** A tarafında bir cihaz daha: A1 ekler, epoch 1 ilerler. */
async function epochUp(A1: Profile): Promise<void> {
  await login('A')
  await as(A1, (e) => e.syncReadChannel(CH)) // A1 sohbeti okumuş cihaz: sınıra takılmaz
}

/** Depodaki grubun epoch'u (yoksa null). */
const localEpoch = async (p: Profile) => (await new LocalStore(p.vault, provider).loadGroup(CH))?.epoch ?? null
const serverEpoch = () => server.groups.get(CH)!.epoch

/** Sunucudaki mesajlar: `log` eskiden yeniye, sayfa yeniden eskiye. */
const historyOf = (log: Msg[]) => ({ latest: async () => [...log].reverse(), older: async () => [] as Msg[] })

const readChat = (p: Profile, log: Msg[]) => as(p, (e) => e.hydrateHistory(CH, [...log].reverse(), async () => []))

async function bothWaysWork(A1: Profile, B1: Profile): Promise<void> {
  expect(await localEpoch(B1)).toBe(serverEpoch())
  expect((await show(A1, [await send(B1, 'bw1', 'B yazar')]))[0].content).toBe('B yazar')
  expect((await show(B1, [await send(A1, 'bw2', 'A yazar')]))[0].content).toBe('A yazar')
}

/** Kapalı sohbet: bir okunmamış mesaj, sonra her biri ardından mesaj gelen `times` canlı commit olayı. */
async function missLive(A1: Profile, B1: Profile, times: number): Promise<Msg[]> {
  const log = [await send(A1, 'u0', 'okunmamış')]
  for (let i = 1; i <= times; i++) {
    await epochUp(A1)
    log.push(await send(A1, `u${i}`, `mesaj ${i}`))
    await as(B1, (e) => e.onGroupChanged(CH))
  }
  return log
}

function livePathTests() {
  describe('canlı soket yolu (4 epoch sınırı)', () => {
    it('🔴 kapalı sohbet, 6 canlı commit: tüm okunmamışlar açınca çözülür, sonra iki yönde yazılır', async () => {
      const { A1, B1 } = await pair()
      const log = await missLive(A1, B1, 6)
      const shown = await readChat(B1, log)
      expect(shown.map((m) => m.content).reverse()).toEqual(['okunmamış', ...[1, 2, 3, 4, 5, 6].map((i) => `mesaj ${i}`)])
      await as(B1, (e) => e.syncReadChannel(CH))
      await bothWaysWork(A1, B1)
    })

    it('🔴 yeniden açılış + devices-changed: 5 kaçan epoch okunmamışı silmez', async () => {
      const { A1, B1 } = await pair()
      const unread = await send(A1, 'm2', 'okunmamış')
      for (let i = 0; i < 5; i++) await epochUp(A1)
      const again: Profile = { ...B1, engine: (await restart('B', B1.family, B1.vault))! }
      await as(again, (e) => e.onDevicesChanged(CH, noDelay))
      expect((await readChat(again, [unread]))[0].content).toBe('okunmamış')
      await as(again, (e) => e.syncReadChannel(CH))
      await bothWaysWork(A1, again)
    })

    it('açık sohbet: 4ten fazla commit, mesajlı ve mesajsız, eşitlenmeye devam eder ve yeni mesaj çözülür', async () => {
      const { A1, B1 } = await pair()
      const log: Msg[] = []
      for (let i = 0; i < 7; i++) {
        await epochUp(A1)
        await as(B1, (e) => e.onGroupChanged(CH, historyOf(log)))
        log.push(await send(A1, `a${i}`, `canlı ${i}`))
        expect((await show(B1, [log[i]]))[0].content).toBe(`canlı ${i}`)
      }
      for (let i = 0; i < 7; i++) {
        await epochUp(A1)
        await as(B1, (e) => e.onGroupChanged(CH, historyOf(log)))
      }
      await bothWaysWork(A1, B1)
    })

    it('🔴 kapalı sohbete gelen canlı mesaj okuma noktasını eski okunmamışın ötesine taşımaz', async () => {
      const { A1, B1 } = await pair()
      const log = await missLive(A1, B1, 6)
      const before = await localEpoch(B1)
      expect((await show(B1, [log[6]]))[0].content).toBe('') // şimdilik çözülmez, kalıcı yazılmaz
      expect(await localEpoch(B1)).toBe(before)
      const shown = await readChat(B1, log)
      expect(shown[shown.length - 1].content).toBe('okunmamış')
      expect(shown[0].content).toBe('mesaj 6')
    })

    it('geçmiş okunamadıysa okuma sonrası eşitleme grubu sınırın ötesine sarmaz', async () => {
      const { A1, B1 } = await pair()
      const log = await missLive(A1, B1, 6)
      const before = await localEpoch(B1)
      server.channelStateErrors.set(CH, new Error('geçici'))
      await readChat(B1, log)
      server.channelStateErrors.delete(CH)
      await as(B1, (e) => e.syncReadChannel(CH))
      expect(await localEpoch(B1)).toBe(before)
      expect((await readChat(B1, log))[6].content).toBe('okunmamış')
    })

    it('🔴 hiç olay almadan 7 epoch geride: geçmiş çözülürken ara epochların mesajları silinmez', async () => {
      const { A1, B1 } = await pair()
      const log: Msg[] = []
      for (let i = 0; i < 7; i++) {
        log.push(await send(A1, `g${i}`, `ara ${i}`))
        await epochUp(A1)
      }
      const shown = await readChat(B1, log)
      expect(shown.map((m) => m.content).reverse()).toEqual(log.map((_, i) => `ara ${i}`))
      await as(B1, (e) => e.syncReadChannel(CH))
      await bothWaysWork(A1, B1)
    })

    it('olay yolu bayat grubu yine düşürür', async () => {
      const { B1 } = await pair()
      server.groups.delete(CH)
      await as(B1, (e) => e.onGroupChanged(CH))
      expect(await localEpoch(B1)).toBeNull()
    })

    it.each([0, 6])('olay yolunda "çıkarıldı" uyarısı çıkar (%i epoch geride)', async (behind) => {
      const { A1, B1 } = await pair()
      for (let i = 0; i < behind; i++) {
        await epochUp(A1)
        if (i < 3) await as(B1, (e) => e.onGroupChanged(CH))
      }
      server.makeGroup(CH, ['A', 'B'], '2026-11-01T00:00:00.000Z')
      server.removeMember(CH, 'B', T0)
      await as(A1, (e) => e.onDevicesChanged(CH, noDelay))
      await as(B1, (e) => e.onGroupChanged(CH))
      expect(B1.warnings).toContainEqual([CH, 'removed'])
    })

    it('🔴 aramada sınır atlatsa da anahtar sunucunun epochuna gider, depodaki grup ilerlemez', async () => {
      const { A1, B1 } = await pair()
      const log = await missLive(A1, B1, 6)
      const before = await localEpoch(B1)
      const a = await as(A1, (e) => e.callKey(CH, serverEpoch()))
      const b = await as(B1, (e) => e.callKey(CH, serverEpoch()))
      expect(b.epoch).toBe(serverEpoch())
      expect(b.key).toEqual(a.key)
      expect(await localEpoch(B1)).toBe(before)
      expect((await readChat(B1, log))[6].content).toBe('okunmamış')
    })

    it('🔴 geride kalan kapalı sohbetten eski epochla mesaj gitmez; sohbet okununca gider', async () => {
      const { A1, B1 } = await pair()
      const log = await missLive(A1, B1, 6)
      await expect(as(B1, (e) => e.encrypt(CH, 'eski epoch'))).rejects.toThrow()
      await expect(as(B1, (e) => e.encryptOffline(CH, 'eski epoch'))).rejects.toThrow()
      await readChat(B1, log)
      await as(B1, (e) => e.syncReadChannel(CH))
      await bothWaysWork(A1, B1)
    })
  })
}

export function deviceSyncSuite(label: string) {
  describe(`[${label}] yeni cihaz eşitlemesi (E9 §3)`, () => {
    livePathTests()
    it('üye cihaz kapalıyken gelen yeni cihaz, üye açılınca sohbet açılmadan eklenir ve yazabilir', async () => {
      const { A1 } = await pair()
      const A2 = await login('A')
      await expect(as(A2, (e) => e.encrypt(CH, 'henüz değil'))).rejects.toThrow()

      const again = (await restart('A', A1.family, A1.vault))!
      expect(await again.syncPending()).toEqual([CH])

      expect(await as(A2, (e) => e.onWelcome())).toEqual([CH])
      const m2 = await send(A2, 'm2', 'yeni cihazdan')
      expect((await again.hydrate(CH, [m2]))[0].content).toBe('yeni cihazdan')
    })

    it('eksik cihaz yoksa eşitlenecek kanal da yok; kısa aralıkla ikinci çağrı ağa çıkmaz', async () => {
      const { A1 } = await pair()
      expect(await as(A1, (e) => e.syncPending())).toEqual([])
      await login('A')
      expect(await as(A1, (e) => e.syncPending())).toEqual([])
    })

    it('haberi aynı anda alan üyelerden biri ekler: tek commit, herkes çalışır', async () => {
      const { A1, B1 } = await pair()
      const A2 = await login('A')
      const before = server.groups.get(CH)!.epoch
      await Promise.all([A1, B1].map((p) => as(p, (e) => e.onDevicesChanged(CH, noDelay))))
      expect(server.groups.get(CH)!.epoch).toBe(before + 1)

      await as(A2, (e) => e.onWelcome())
      const m2 = await send(A2, 'm2', 'selam')
      expect((await show(B1, [m2]))[0].content).toBe('selam')
    })

    it('iptal edilmiş eski cihaz varken de yeni cihaz eklenir (yeniden kurulum)', async () => {
      const { A1, B1 } = await pair()
      server.revoke(A1.deviceId(), new Date(T0))
      const A2 = await login('A')
      await as(B1, (e) => e.onDevicesChanged(CH, noDelay))
      expect(await as(A2, (e) => e.onWelcome())).toEqual([CH])
      expect((await show(B1, [await send(A2, 'm2', 'döndüm')]))[0].content).toBe('döndüm')
    })

    it('🔴 okunmamış mesaj korunur: saklanan epoch sınırı aşılacaksa açılış eşitlemesi kanalı atlar', async () => {
      const { A1, B1 } = await pair()
      const unread = await send(A1, 'm2', 'okunmamış')
      // B1 kapalıyken grup 5 epoch ilerler (saklanan geçmiş 4), ardından bir cihaz daha eksik kalır.
      for (let i = 0; i < 5; i++) {
        await login('A')
        await as(A1, (e) => e.onDevicesChanged(CH, noDelay))
      }
      await login('A')

      const again = (await restart('B', B1.family, B1.vault))!
      expect(await again.syncPending()).toEqual([])
      expect((await again.hydrateHistory(CH, [unread], async () => []))[0].content).toBe('okunmamış')
    })

    it('🔴 sınır açılışlar boyunca birikir; sohbet okununca sıfırlanır', async () => {
      const { A1, B1 } = await pair()
      const unread = await send(A1, 'm2', 'okunmamış')
      const missed = async (times: number) => {
        for (let i = 0; i < times; i++) {
          await login('A')
          await as(A1, (e) => e.onDevicesChanged(CH, noDelay))
        }
        await login('A')
        return (await restart('B', B1.family, B1.vault))!
      }
      expect(await (await missed(1)).syncPending()).toEqual([CH]) // 2 epoch
      const second = await missed(2) // toplam 5 olurdu
      expect(await second.syncPending()).toEqual([])
      expect((await second.hydrateHistory(CH, [unread], async () => []))[0].content).toBe('okunmamış')
      await second.syncReadChannel(CH) // geçmiş okunduktan sonraki eşitleme (olay yolu artık sınırlı)
      await as(A1, (e) => e.syncReadChannel(CH)) // gönderen sohbeti açmış cihaz
      const m3 = await send(A1, 'm3', 'yeni', T0)
      await second.hydrateHistory(CH, [m3, unread], async () => [])

      expect(await (await missed(0)).syncPending()).toEqual([CH])
    })

    it('🔴 sınır katılımdan itibaren sayılır: hiç açılmamış sohbette canlı commit ilerlemesi de hesaba girer', async () => {
      const { A1, B1 } = await pair()
      const C1 = await login('A')
      await as(A1, (e) => e.onDevicesChanged(CH, noDelay))
      await as(C1, (e) => e.onWelcome())
      const fresh = (await restart('B', B1.family, B1.vault))!
      const unread = await send(A1, 'm2', 'okunmamış')
      for (let i = 0; i < 3; i++) {
        await login('A')
        await as(A1, (e) => e.onDevicesChanged(CH, noDelay))
        await fresh.onGroupChanged(CH) // canlı `e2ee:commit`: sohbet açık değil, mesaj okunmuyor
      }
      await login('A')
      expect(await fresh.syncPending()).toEqual([])
      expect((await fresh.hydrateHistory(CH, [unread], async () => []))[0].content).toBe('okunmamış')
    })

    it('🔴 sınırın tam üstünde değil, sınırda: 4 epoch ilerleme yapılır ve mesaj hâlâ çözülür', async () => {
      const { A1, B1 } = await pair()
      const unread = await send(A1, 'm2', 'okunmamış')
      for (let i = 0; i < 3; i++) {
        await login('A')
        await as(A1, (e) => e.onDevicesChanged(CH, noDelay))
      }
      await login('A')
      const again = (await restart('B', B1.family, B1.vault))!
      expect(await again.syncPending()).toEqual([CH])
      expect(server.groups.get(CH)!.epoch).toBe(5)
      expect((await again.hydrateHistory(CH, [unread], async () => []))[0].content).toBe('okunmamış')
    })

    it('bir kanalın hatası açılış eşitlemesini düşürmez; uç yoksa (eski sunucu) sessizce boş döner', async () => {
      const { A1 } = await pair()
      await login('A')
      server.channelStateErrors.set(CH, new Error('geçici'))
      expect(await as(A1, (e) => e.syncPending())).toEqual([])
      server.channelStateErrors.delete(CH)
      server.noNeedsSync = true
      const again = (await restart('A', A1.family, A1.vault))!
      expect(await again.syncPending()).toEqual([])
    })
  })
}
