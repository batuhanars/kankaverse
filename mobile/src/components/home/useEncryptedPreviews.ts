import { useEffect, useRef, useState } from 'react';
import { AppState } from 'react-native';
import { isBeforeDevice, PreviewAttempts } from '@kankaverse/e2ee-client';
import { prefetchDmPreview, useE2eeStore } from '@/stores/e2ee';
import type { DmChannelDto } from '@/api/dm';

/** Arka planda çözülecek en çok sohbet (listenin en üstündekiler; ağ ve pil yükü sınırlı kalsın). */
const PREFETCH_LIMIT = 10;

/**
 * E3 §4.1: DM listesinde şifreli son mesajın önizlemesi. Önce yerel depodan okunur (`engine.quoteText`).
 * İlk boyama beklemez: önce genel "Şifreli mesaj", okununca metin gelir.
 * Anahtar mesaj kimliği; depoda olmayan (null) kimlik tekrar denenir (sohbet/bildirim sonradan çözmüş olabilir).
 * Bildirim görevi mesajı liste baktıktan SONRA çözebilir (E3 Rev.2 cihaz turu): uygulama ön plana her
 * geldiğinde eksikler yeniden okunur. Ön planda soket/push çözmesi `plainTick`'i artırır (E3 Rev.5), eksikler
 * o anda yeniden okunur.
 * 2026-11-12: depoda hâlâ yoksa (uygulama kapalıyken gelen mesaj) o sohbet arka planda bir kez çözülür
 * (`prefetchDmPreview`, sohbet açılışıyla aynı yol). 2026-12-23: geçici hatada (ağ hazır değil) yeniden denenir
 * (`PreviewAttempts`); arka planda hiç denenmez, çünkü süreç dondurulunca istek yarıda kalır.
 */
export function useEncryptedPreviews(channels: DmChannelDto[]): Record<string, string> {
  const engine = useE2eeStore((s) => s.engine);
  const plainTick = useE2eeStore((s) => s.plainTick);
  const [byMessageId, setById] = useState<Record<string, string>>({});
  const [activeTick, setActiveTick] = useState(0);
  const attempts = useRef(new PreviewAttempts());
  const retryTimers = useRef(new Set<ReturnType<typeof setTimeout>>());

  useEffect(() => {
    const sub = AppState.addEventListener('change', (state) => {
      if (state === 'active') setActiveTick((n) => n + 1);
    });
    const timers = retryTimers.current;
    return () => {
      sub.remove();
      timers.forEach(clearTimeout);
      timers.clear();
    };
  }, []);

  function retryLater(delayMs: number) {
    const timer = setTimeout(() => {
      retryTimers.current.delete(timer);
      setActiveTick((n) => n + 1);
    }, delayMs);
    retryTimers.current.add(timer);
  }

  useEffect(() => {
    if (!engine) return;
    const pending = channels.filter(
      // '' (gizli) depodan yeniden okunur: sonradan çözülmüş ya da yedekten gelmiş olabilir; ağ denemesini `attempts` sınırlar.
      (c) =>
        c.lastMessage?.encrypted &&
        !c.lastMessage.editedAfterLeave &&
        c.lastMessage.id &&
        !byMessageId[c.lastMessage.id],
    );
    if (pending.length === 0) return;
    let cancelled = false;
    void (async () => {
      const found: Record<string, string> = {};
      const missing: DmChannelDto[] = [];
      for (const c of pending) {
        const id = c.lastMessage!.id;
        const text = await engine.quoteText(id).catch(() => null);
        if (text) found[id] = text;
        else missing.push(c);
      }
      if (!cancelled && Object.keys(found).length > 0) setById((prev) => ({ ...prev, ...found }));
      // Depoda olmayanlar: sohbeti arka planda çöz (sırayla). Başarılı çözme `plainTick`'i artırır,
      // bu efekt yeniden koşar ve metni depodan okur.
      const toFetch = missing.filter((c) => attempts.current.canTry(c.lastMessage!.id)).slice(0, PREFETCH_LIMIT);
      for (const c of toFetch) {
        const lastId = c.lastMessage!.id;
        if (AppState.currentState !== 'active') return; // öne gelince `activeTick` yeniden dener
        if (!attempts.current.canTry(lastId)) continue; // bu tur sürerken başka tur başlatmış olabilir
        attempts.current.begin(lastId);
        const out = (await prefetchDmPreview(c.id).catch(() => [])) ?? [];
        const settled = await engine.hasRecord(lastId).catch(() => false);
        const retryMs = settled ? null : attempts.current.fail(lastId);
        if (settled) attempts.current.settle(lastId);
        if (retryMs !== null) {
          retryLater(retryMs);
          continue; // geçici hata: "cihaz öncesi" kararı verilmez, genel metin kalır
        }
        // E5b Parça C: son mesaj cihaz öncesiyse önizleme "Şifreli mesaj" demez, boş kalır ('' = gizli).
        const last = out.find((m) => m.id === lastId);
        // `cancelled` şartı YOK: bu tur başta setById ile yeniden tetiklenmiş olabilir, işaret yine yazılmalı
        // (sohbet bir daha denenmez). Kaldırılmış bileşene yazmak React 18'de zararsız.
        if (last && isBeforeDevice(last)) setById((prev) => (lastId in prev ? prev : { ...prev, [lastId]: '' }));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [engine, channels, byMessageId, activeTick, plainTick]);

  return byMessageId;
}
