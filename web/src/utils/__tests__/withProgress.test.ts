import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { useToastStore } from '@/stores/toast'
import { PROGRESS_DELAY_MS, withProgress } from '../withProgress'

describe('withProgress', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.useFakeTimers()
  })
  afterEach(() => vi.useRealTimers())

  it('hizli iste toast hic gorunmez', async () => {
    const toast = useToastStore()
    await expect(withProgress('Kaydediliyor...', () => Promise.resolve(7))).resolves.toBe(7)
    await vi.advanceTimersByTimeAsync(PROGRESS_DELAY_MS * 2)
    expect(toast.toasts).toEqual([])
  })

  it('yavas iste is bitene kadar durur, bitince kalkar', async () => {
    const toast = useToastStore()
    let finish: () => void = () => undefined
    const p = withProgress('Kaydediliyor...', () => new Promise<void>((r) => (finish = r)))
    await vi.advanceTimersByTimeAsync(60_000)
    expect(toast.toasts).toMatchObject([{ type: 'progress', message: 'Kaydediliyor...' }])
    finish()
    await p
    expect(toast.toasts).toEqual([])
  })

  it('hata cagirana iletilir ve toast kalkar', async () => {
    const toast = useToastStore()
    let fail: (e: Error) => void = () => undefined
    const p = withProgress('x', () => new Promise<void>((...[, rej]) => (fail = rej)))
    const seen = expect(p).rejects.toThrow('ag')
    await vi.advanceTimersByTimeAsync(PROGRESS_DELAY_MS)
    expect(toast.toasts).toHaveLength(1)
    fail(new Error('ag'))
    await seen
    expect(toast.toasts).toEqual([])
  })
})
