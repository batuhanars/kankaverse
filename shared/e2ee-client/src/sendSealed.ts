// E9 §11: sunucu "eski grup" derse (E2EE_GROUP_STALE) yeni grupla yeniden şifrele. Gönderme ve düzenleme aynı yol.
import { GroupNotReadyError } from './context'
import { e2eeErrorCode, SendAbortedError } from './errors'

const MAX_STALE_RETRIES = 2

/** null = DM şifresiz (çağıran düz yolu kullanır). STALE sonrası şifresize ASLA düşülmez. */
export async function postSealed<C, T>(
  encrypt: () => Promise<C | null>,
  post: (cipher: C) => Promise<T>,
  signal?: AbortSignal,
): Promise<T | null> {
  for (let retry = 0; ; retry++) {
    const cipher = await encrypt()
    if (cipher === null) {
      if (retry > 0) throw new GroupNotReadyError()
      return null
    }
    if (signal?.aborted) throw new SendAbortedError()
    try {
      return await post(cipher)
    } catch (e) {
      if (retry >= MAX_STALE_RETRIES || e2eeErrorCode(e) !== 'E2EE_GROUP_STALE') throw e
    }
  }
}
