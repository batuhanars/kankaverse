import { create } from 'zustand';

/**
 * Uygulama içi toast. Android'in kendi toast'ı dokunulamadığı için (eylem düğmesi koyulamıyor) aynı
 * görünümde kendi yüzeyimiz: altta ortalı, tek seferde tek toast; yenisi eskisinin yerine geçer.
 * Bileşen: `components/AppToast.tsx`, `(app)/_layout.tsx` içinde bir kez mount edilir.
 */
export interface ToastAction {
  label: string;
  run: () => void;
}

interface ToastItem {
  id: number;
  message: string;
  action?: ToastAction;
  /** null: süren işlem (dönen tekerlek), kendiliğinden kapanmaz; çağıran `hide` eder. */
  durationMs: number | null;
}

/** Android `ToastAndroid.LONG` ile aynı süre. */
const DEFAULT_MS = 3500;
/** Düğme varsa basmaya vakit kalsın. */
const WITH_ACTION_MS = 6000;

interface ToastState {
  current: ToastItem | null;
  show: (message: string, action?: ToastAction) => void;
  /** Süren işlem toast'ı; kapatmak için dönen kimlik `hide`a verilir (bkz. `utils/withProgress`). */
  showProgress: (message: string) => number;
  hide: (id: number) => void;
}

let counter = 0;

export const useToastStore = create<ToastState>((set) => ({
  current: null,
  show: (message, action) =>
    set({
      current: { id: ++counter, message, action, durationMs: action ? WITH_ACTION_MS : DEFAULT_MS },
    }),
  showProgress: (message) => {
    const id = ++counter;
    set({ current: { id, message, durationMs: null } });
    return id;
  },
  hide: (id) => set((s) => (s.current?.id === id ? { current: null } : s)),
}));

/** Bileşen dışından (soket dinleyicisi, effect temizliği) çağrı kolaylığı. */
export const showToast = (message: string, action?: ToastAction) =>
  useToastStore.getState().show(message, action);
