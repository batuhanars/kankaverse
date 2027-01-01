// E8/E9: açık aramada anahtar nesil VEYA epoch değişince yuvaya yeniden yazılır.
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { useE2eeStore } from '@/stores/e2ee'
import { prepareCallCrypto } from '@/utils/callE2ee'

const setKey = vi.fn()
vi.mock('livekit-client', () => ({
  isE2EESupported: () => true,
  ExternalE2EEKeyProvider: class {
    setKey = setKey
  },
}))

const reply = (byte: number, epoch: number, generation: number) => ({
  key: new Uint8Array([byte]),
  epoch,
  generation,
})

describe('arama anahtarı (E9)', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    setKey.mockReset()
    vi.stubGlobal(
      'Worker',
      class {
        terminate() {}
      },
    )
  })

  it('sunucu neslini motora verir; aynı epochta yeni nesil anahtarı değiştirir', async () => {
    const callKey = vi.fn().mockResolvedValueOnce(reply(1, 1, 1))
    useE2eeStore().callKey = callKey as never
    const crypto = await prepareCallCrypto('c', 1, 1)
    expect(callKey).toHaveBeenLastCalledWith('c', 1, 1)

    callKey.mockResolvedValueOnce(reply(1, 1, 1))
    await crypto.refresh()
    expect(setKey).toHaveBeenCalledTimes(1) // değişmedi

    callKey.mockResolvedValueOnce(reply(2, 1, 2))
    await crypto.refresh()
    expect(setKey).toHaveBeenCalledTimes(2)

    callKey.mockResolvedValueOnce(reply(2, 1, 2))
    await crypto.refresh()
    expect(callKey).toHaveBeenLastCalledWith('c', 1, 2)
    expect(setKey).toHaveBeenCalledTimes(2)
  })
})
