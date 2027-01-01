// E9: MLS düz metin başlığı gerçek ts-mls çıktısıyla sınanır (commit ve uygulama mesajı).
import { describe, expect, it } from 'vitest'
import { pureProvider } from '@kankaverse/e2ee-core'
import { fromB64, toB64 } from '../src/b64'
import { parseMlsHeader } from '../src/mlsHeader'
import { CH, flowSetup, login, send, server } from './flowSuite'

describe('MLS başlığı', () => {
  it('commit ve mesajdan group_id ile epoch okunur', async () => {
    flowSetup(pureProvider)
    const A1 = await login('A')
    await login('B')
    const m1 = await send(A1, 'm1', 'selam')
    const groupId = server.groups.get(CH)!.groupId
    const commit = parseMlsHeader(fromB64(server.handshakes[0].commit))!
    const message = parseMlsHeader(fromB64(m1.ciphertext!))!
    expect([toB64(commit.groupId), commit.epoch]).toEqual([groupId, 0])
    expect([toB64(message.groupId), message.epoch]).toEqual([groupId, 1])
  })

  it('bozuk ya da kısa girdi null döner, fırlatmaz', () => {
    const cases = [[], [0, 1, 0, 2], [0, 2, 0, 2, 1, 7], [0, 1, 0, 3, 1, 7], [0, 1, 0, 2, 0xc0, 0], [0, 1, 0, 2, 5, 1]]
    for (const c of cases) expect(parseMlsHeader(new Uint8Array(c))).toBeNull()
    // group_id tam ama epoch yarım
    expect(parseMlsHeader(new Uint8Array([0, 1, 0, 2, 1, 7, 0, 0, 0]))).toBeNull()
  })
})
