// E9 §12: şifre hazırlanırken geçici mesaj 'sending' kalır, altında bekleme satırı; "Sil" beklemeyi iptal eder.
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { PeerNoDeviceError, SendAbortedError, type SendOptions } from '@kankaverse/e2ee-client'
import tr from '@/i18n/tr.json'
import { useOptimisticSend } from '@/composables/useOptimisticSend'
import { useAuthStore } from '@/stores/auth'
import { useDmStore } from '@/stores/dm'
import { useE2eeStore } from '@/stores/e2ee'
import { useMessagesStore } from '@/stores/messages'
import type { DmChannelDto, MessageDto } from '@/types'

vi.mock('vue-i18n', async (original) => {
  const actual = await original<typeof import('vue-i18n')>()
  const messages = (await import('@/i18n/tr.json')).default
  const i18n = actual.createI18n({ legacy: false, locale: 'tr', messages: { tr: messages } })
  return { ...actual, useI18n: () => i18n.global }
})

interface Call {
  opts: SendOptions
  resolve(m: MessageDto): void
  reject(e: unknown): void
}

const flush = () => new Promise((r) => setTimeout(r, 0))

// Gönderim kuyruğu modül düzeyinde: her deneme kendi kanalını kullanır.
let seq = 0

function setup(type: 'DM' | 'GROUP_DM' = 'DM') {
  const c = `c${++seq}`
  useAuthStore().user = { id: 'me', username: 'ben', avatarUrl: null } as never
  useDmStore().channels = [
    { id: c, type, otherUser: { id: 'u2', username: 'Ayşe' } },
  ] as unknown as DmChannelDto[]
  const calls: Call[] = []
  useE2eeStore().send = vi.fn(
    (...args: [string, string, unknown, unknown, string, SendOptions]) =>
      new Promise<MessageDto>((resolve, reject) => calls.push({ opts: args[5], resolve, reject })),
  ) as never
  const list = () => useMessagesStore().messagesByChannel[c] ?? []
  return { c, calls, list, optimistic: useOptimisticSend() }
}

describe('iyimser gönderim: bekleme durumu (E9)', () => {
  beforeEach(() => setActivePinia(createPinia()))

  it('hazırlanıyor satırı çıkar, bitince kalkar', async () => {
    const { c, calls, list, optimistic } = setup()
    optimistic.sendText(c, 'selam', null)
    await flush()
    calls[0].opts.onWait!({ kind: 'preparing' })
    expect(list()[0]).toMatchObject({ localStatus: 'sending', localWait: tr.e2ee.wait.preparing })
    calls[0].opts.onWait!(null)
    expect(list()[0].localWait).toBeUndefined()
  })

  it('1-1 beklemede karşı tarafın adı, grupta genel cümle', async () => {
    const one = setup()
    one.optimistic.sendText(one.c, 'selam', null)
    await flush()
    one.calls[0].opts.onWait!({ kind: 'peer', userIds: ['u2'] })
    expect(one.list()[0].localWait).toBe("Mesajın, Ayşe Kankaverse'i açınca gönderilebilecek.")

    setActivePinia(createPinia())
    const group = setup('GROUP_DM')
    group.optimistic.sendText(group.c, 'merhaba', null)
    await flush()
    group.calls[0].opts.onWait!({ kind: 'peer', userIds: ['u2', 'u3'] })
    expect(group.list()[0].localWait).toBe(tr.e2ee.wait.peerGroup)
  })

  it('Sil: beklemeyi iptal eder, mesaj kalkar, hata gösterilmez; sıradaki gider', async () => {
    const { c, calls, list, optimistic } = setup()
    optimistic.sendText(c, 'bir', null)
    optimistic.sendText(c, 'iki', null)
    await flush()
    expect(calls).toHaveLength(1) // sıra korunur
    optimistic.discard(list()[0])
    expect(calls[0].opts.signal!.aborted).toBe(true)
    calls[0].reject(new SendAbortedError())
    await flush()
    expect(list().map((m) => [m.content, m.localStatus])).toEqual([['iki', 'sending']])
    expect(calls).toHaveLength(2)
  })

  it('sırası gelmeden silinen mesaj hiç gönderilmez', async () => {
    const { c, calls, list, optimistic } = setup()
    optimistic.sendText(c, 'bir', null)
    optimistic.sendText(c, 'iki', null)
    await flush()
    optimistic.discard(list()[1])
    calls[0].resolve({ id: 'm1', channelId: c, nonce: list()[0].nonce } as MessageDto)
    await flush()
    expect(calls).toHaveLength(1)
  })

  it('PeerNoDeviceError başarısız satırında bekleme cümlesiyle görünür', async () => {
    const { c, calls, list, optimistic } = setup()
    optimistic.sendText(c, 'selam', null)
    await flush()
    calls[0].reject(new PeerNoDeviceError(['u2']))
    await flush()
    expect(list()[0]).toMatchObject({
      localStatus: 'failed',
      localError: "Mesajın, Ayşe Kankaverse'i açınca gönderilebilecek.",
    })
  })
})
