// DM listesi önizlemesinin arka plan çözme denemeleri (web ve mobil ortak kural). Eskiden her mesaj için TEK deneme
// vardı: uygulama öne gelirken ağ hazır değilse deneme boşa gidiyor, önizleme sohbet açılana dek gelmiyordu.
// Sonuçlanan mesaj bir daha denenmez; geçici hatada bekleme uzayarak yeniden denenir (döngü ve ağ yükü sınırlı).

/** Art arda geçici hatalardan sonraki bekleme (ms); liste bitince kendiliğinden deneme durur. */
const RETRY_DELAYS_MS = [3_000, 10_000, 30_000]

export class PreviewAttempts {
  private settled = new Set<string>()
  private running = new Set<string>()
  private failures = new Map<string, { count: number; retryAt: number }>()
  private now: () => number

  constructor(now: () => number = Date.now) {
    this.now = now
  }

  canTry(messageId: string): boolean {
    if (this.settled.has(messageId) || this.running.has(messageId)) return false
    return this.now() >= (this.failures.get(messageId)?.retryAt ?? 0)
  }

  begin(messageId: string): void {
    this.running.add(messageId)
  }

  /** Mesajın yerel depoda kalıcı sonucu var (çözüldü ya da kesin çözülemez). */
  settle(messageId: string): void {
    this.running.delete(messageId)
    this.failures.delete(messageId)
    this.settled.add(messageId)
  }

  /** Geçici hata. Dönen süre sonunda çağıran yeniden denemeli; `null` = kendiliğinden deneme bitti, yeni tetikleme beklenir. */
  fail(messageId: string): number | null {
    this.running.delete(messageId)
    const count = (this.failures.get(messageId)?.count ?? 0) + 1
    const delay = RETRY_DELAYS_MS[Math.min(count, RETRY_DELAYS_MS.length) - 1]
    this.failures.set(messageId, { count, retryAt: this.now() + delay })
    return count <= RETRY_DELAYS_MS.length ? delay : null
  }
}
