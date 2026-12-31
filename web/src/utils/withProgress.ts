import { useToastStore } from '@/stores/toast'

/** Hızlı ağda toast yanıp sönmesin: işlem bu süreden uzun sürerse gösterilir. */
export const PROGRESS_DELAY_MS = 400

/**
 * Düğmesi ekranda kalmayan işlemler (menüden kaydet, sesli oda moderasyonu) için: yavaş ağda dönen tekerlekli
 * toast gösterir, iş bitince (başarı ya da hata) kaldırır. Sonucu/hatayı çağırana aynen iletir.
 */
export async function withProgress<T>(message: string, run: () => Promise<T>): Promise<T> {
  const toast = useToastStore()
  let id: number | null = null
  const timer = setTimeout(() => {
    id = toast.progress(message)
  }, PROGRESS_DELAY_MS)
  try {
    return await run()
  } finally {
    clearTimeout(timer)
    if (id !== null) toast.dismiss(id)
  }
}
