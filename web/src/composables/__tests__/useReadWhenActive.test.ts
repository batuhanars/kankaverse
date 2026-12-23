import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { effectScope, nextTick, ref, type EffectScope } from 'vue'
import { setWindowActive } from '@/utils/activeDevice'
import { useReadWhenActive } from '../useReadWhenActive'

describe('useReadWhenActive (okundu yalnız pencere aktifken)', () => {
  const channelId = ref<string | null>('a')
  const markRead = vi.fn()
  let scope: EffectScope

  function setup(delayMs?: number) {
    scope = effectScope()
    return scope.run(() => useReadWhenActive(() => channelId.value, markRead, delayMs))!
  }

  beforeEach(() => {
    vi.useFakeTimers()
    markRead.mockClear()
    channelId.value = 'a'
    setWindowActive(true)
  })
  afterEach(() => {
    scope.stop()
    vi.useRealTimers()
  })

  it('pencere aktifken hemen okundu yazar', () => {
    setup().requestRead()
    expect(markRead).toHaveBeenCalledExactlyOnceWith('a')
  })

  it('pencere arkadayken gelen mesaj, pencereye dönünce bir kez okundu olur', async () => {
    const { requestRead } = setup()
    setWindowActive(false)
    await nextTick()
    requestRead()
    requestRead()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(markRead).not.toHaveBeenCalled()

    setWindowActive(true)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(markRead).toHaveBeenCalledExactlyOnceWith('a')
  })

  it('bekleyen okuma yoksa pencereye dönmek istek göndermez', async () => {
    setup()
    setWindowActive(false)
    await nextTick()
    setWindowActive(true)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(markRead).not.toHaveBeenCalled()
  })

  it('başka sohbetin bildirimine tıklanıp dönülürse eski sohbet okundu sayılmaz', async () => {
    const { requestRead } = setup()
    setWindowActive(false)
    await nextTick()
    requestRead()
    setWindowActive(true)
    await nextTick()
    channelId.value = 'b'
    await vi.advanceTimersByTimeAsync(1_000)
    expect(markRead).not.toHaveBeenCalled()
  })

  it('gecikme verilirse art arda mesajlar tek istekte birleşir', async () => {
    const { requestRead } = setup(1_000)
    requestRead()
    requestRead()
    requestRead()
    await vi.advanceTimersByTimeAsync(1_000)
    expect(markRead).toHaveBeenCalledTimes(1)
  })
})
