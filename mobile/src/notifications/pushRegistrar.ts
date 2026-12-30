/**
 * Push kaydının durumu ve yeniden denemesi (2026-12-30). Saf mantık: expo/native içe aktarmaz, Node'da sınanır.
 *
 * Neden var: kayıt hatası sessizce yutuluyordu. Google servisi cihaza anahtar vermeyince (`SERVICE_NOT_AVAILABLE`,
 * `FIS_AUTH_ERROR`) izinler açık görünüyor, kullanıcı hiç bildirim almıyor ve sebebini göremiyordu.
 */
export type PushStage = 'token' | 'renew' | 'server';

export interface PushRegistrationState {
  registered: boolean;
  busy: boolean;
  /** Üst üste başarısız deneme sayısı; başarıda ve oturum sonunda sıfırlanır. */
  failures: number;
}

export interface PushRegistrarDeps {
  /** null = kayıt beklenmiyor (izin yok, emülatör); hata sayılmaz. */
  readToken: () => Promise<string | null>;
  /** Sunucu anahtarın ölü olduğunu biliyorsa `renew` true döner. */
  sendToken: (token: string, renewed: boolean) => Promise<{ renew: boolean }>;
  /** Cihazdaki FCM anahtarını siler; sonraki `readToken` yenisini alır. */
  dropToken: () => Promise<void>;
  /** Arka planda ağ işi yapılmaz (MIUI süreci dondurur); ön plana dönüş yeniden denetir. */
  isForeground: () => boolean;
  log: (stage: PushStage, error: unknown) => void;
}

/** Artan aralıklar; bittikten sonra yalnız ön plana dönüş ya da "Tekrar dene" yeni deneme başlatır. */
export const RETRY_DELAYS_MS = [5_000, 30_000, 120_000, 600_000];
/** Süreç günlerce açık kalabilir: ön plana dönüşte bu kadar eskiyen kayıt tazelenir, ölü anahtar öğrenilir. */
export const REFRESH_AFTER_MS = 6 * 60 * 60 * 1000;
/** Açılıştaki tek seferlik ağ kopması uyarı göstermesin. */
export const WARN_AFTER_FAILURES = 2;

/** Google servisi hiç yanıt vermezse deneme sonsuza dek "sürüyor"da kalmasın. */
export const TOKEN_TIMEOUT_MS = 60_000;

export function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const limit = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error('TIMEOUT')), ms);
  });
  return Promise.race([work, limit]).finally(() => clearTimeout(timer));
}

const INITIAL: PushRegistrationState = { registered: false, busy: false, failures: 0 };

export function createPushRegistrar(deps: PushRegistrarDeps) {
  let state = INITIAL;
  // Sunucu yanıtı hiç gelmese de çıkışta silinebilsin diye anahtar, kayıt sonucundan AYRI tutulur.
  let token: string | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let registeredAt = 0;
  // Başarısız yenileme sonraki denemede sürer; sunucu işareti ilk kayıtta kaldırdığı için bir daha söylemez.
  let mustRenew = false;
  // Oturum kapanınca artar; önceki oturumun yarım kalan denemesi sonuç yazamaz, sunucuya kayıt gönderemez.
  let session = 0;
  const listeners = new Set<() => void>();

  const setState = (next: PushRegistrationState): void => {
    state = next;
    listeners.forEach((notify) => notify());
  };
  const clearTimer = (): void => {
    if (timer) clearTimeout(timer);
    timer = null;
  };

  function onFailure(stage: PushStage, error: unknown): void {
    deps.log(stage, error);
    const failures = state.failures + 1;
    setState({ registered: false, busy: false, failures });
    const delay = RETRY_DELAYS_MS[failures - 1];
    if (delay === undefined) return;
    timer = setTimeout(() => {
      timer = null;
      if (deps.isForeground()) void sync();
    }, delay);
  }

  async function sync(): Promise<void> {
    if (state.busy) return;
    clearTimer();
    const mine = session;
    let stage: PushStage = 'token';
    setState({ ...state, busy: true });
    try {
      let renewed = false;
      for (;;) {
        if (mustRenew) {
          stage = 'renew';
          await deps.dropToken();
          if (mine !== session) return;
          renewed = true;
        }
        stage = 'token';
        const next = await deps.readToken();
        if (mine !== session) return;
        if (!next) {
          setState(INITIAL);
          return;
        }
        token = next;
        stage = 'server';
        const { renew } = await deps.sendToken(next, renewed);
        if (mine !== session) return;
        mustRenew = renew && !renewed; // bir turda en çok bir yenileme
        if (!mustRenew) break;
      }
      registeredAt = Date.now();
      setState({ registered: true, busy: false, failures: 0 });
    } catch (error) {
      if (mine === session) onFailure(stage, error);
    }
  }

  /** Oturum sonu: bekleyen deneme düşer; silinmesi gereken anahtar (varsa) döner. */
  function reset(): string | null {
    session += 1;
    clearTimer();
    const last = token;
    token = null;
    mustRenew = false;
    setState(INITIAL);
    return last;
  }

  return {
    sync,
    reset,
    getState: () => state,
    needsSync: () => !state.registered || Date.now() - registeredAt >= REFRESH_AFTER_MS,
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
