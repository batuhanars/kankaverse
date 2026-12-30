import { describe, expect, it, vi } from 'vitest'
import { effectScope, nextTick, ref } from 'vue'
import type { AiVideoRefKind } from '@/api/aiVideo'

const ratios = { text: ['16:9'], image: [] }
const refs = { aspectRatios: ['16:9'], durations: [5], resolutions: ['480p'] }
vi.mock('@/api/aiVideo', () => ({
  aiVideoApi: {
    options: () =>
      Promise.resolve({
        data: {
          models: [
            {
              key: 'kling-4.5',
              durations: [5, 45],
              resolutions: ['480p', '1080p'],
              aspectRatios: ratios,
              references: refs,
            },
            {
              key: 'wan-3.0',
              durations: [5],
              resolutions: ['480p', '720p'],
              aspectRatios: ratios,
              references: { ...refs, resolutions: null },
            },
          ],
        },
      }),
    estimate: () => Promise.resolve({ data: { estimateCredits: 1 } }),
  },
}))
import { useAiVideoForm } from '../useAiVideoForm'

describe('useAiVideoForm cozunurluk', () => {
  it('referans kipinde modelin referans cozunurluklerine daralir', async () => {
    const kinds = ref<AiVideoRefKind[] | null>(null)
    const scope = effectScope()
    // locked: teklif istegi atilmaz, yalniz secim mantigi sinanir
    const form = scope.run(() => useAiVideoForm(ref(false), kinds, ref(true)))!
    await vi.waitFor(() => expect(form.model.value).toBe('kling-4.5'))
    form.resolution.value = '1080p'
    form.durationS.value = 45
    kinds.value = ['image']
    await nextTick()
    expect(form.resolutions.value).toEqual(['480p'])
    expect(form.resolution.value).toBe('480p')
    expect(form.durationS.value).toBe(5)
    form.pickModel('wan-3.0')
    expect(form.resolutions.value).toEqual(['480p', '720p'])
    scope.stop()
  })
})
