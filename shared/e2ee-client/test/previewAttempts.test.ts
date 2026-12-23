import { describe, expect, it } from 'vitest'
import { PreviewAttempts } from '../src/previewAttempts'

describe('PreviewAttempts (DM listesi önizleme denemeleri)', () => {
  const setup = () => {
    let now = 0
    const attempts = new PreviewAttempts(() => now)
    return { attempts, advance: (ms: number) => (now += ms) }
  }

  it('sonuçlanan mesaj bir daha denenmez', () => {
    const { attempts, advance } = setup()
    attempts.begin('m1')
    attempts.settle('m1')
    advance(10 * 60_000)
    expect(attempts.canTry('m1')).toBe(false)
  })

  it('süren deneme varken ikincisi başlamaz', () => {
    const { attempts } = setup()
    attempts.begin('m1')
    expect(attempts.canTry('m1')).toBe(false)
    expect(attempts.canTry('m2')).toBe(true)
  })

  it('geçici hatadan sonra bekleme dolunca yeniden denenir, öncesinde denenmez', () => {
    const { attempts, advance } = setup()
    attempts.begin('m1')
    const delay = attempts.fail('m1')!
    expect(attempts.canTry('m1')).toBe(false)
    advance(delay)
    expect(attempts.canTry('m1')).toBe(true)
  })

  it('kendiliğinden deneme sınırlı: bekleme uzar, sonunda null; sonraki tetikleme yine deneyebilir', () => {
    const { attempts, advance } = setup()
    const delays: (number | null)[] = []
    for (let i = 0; i < 4; i++) {
      attempts.begin('m1')
      delays.push(attempts.fail('m1'))
      advance(60_000)
    }
    expect(delays).toEqual([3_000, 10_000, 30_000, null])
    expect(attempts.canTry('m1')).toBe(true)
  })
})
