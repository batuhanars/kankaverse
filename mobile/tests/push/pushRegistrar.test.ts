import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPushRegistrar, REFRESH_AFTER_MS, RETRY_DELAYS_MS, withTimeout } from '../../src/notifications/pushRegistrar';

const TOKEN = 'ExponentPushToken[x]';
const setup = () => {
  const deps = {
    readToken: vi.fn(async (): Promise<string | null> => TOKEN),
    sendToken: vi.fn(async (_token: string, _renewed: boolean) => ({ renew: false })),
    dropToken: vi.fn(async () => {}),
    isForeground: vi.fn(() => true),
    log: vi.fn(),
  };
  return { deps, reg: createPushRegistrar(deps) };
};

describe('pushRegistrar', () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it('basarida kayitli olur, yeniden deneme kalmaz', async () => {
    const { deps, reg } = setup();
    await reg.sync();
    expect(reg.getState()).toEqual({ registered: true, busy: false, failures: 0 });
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(deps.readToken).toHaveBeenCalledOnce();
  });

  it('google anahtar vermezse gunluge yazar, artan araliklarla dener, sonra durur', async () => {
    const { deps, reg } = setup();
    deps.readToken.mockRejectedValue(new Error('SERVICE_NOT_AVAILABLE'));
    await reg.sync();
    expect(deps.log).toHaveBeenCalledWith('token', expect.any(Error));
    for (const [i, delay] of RETRY_DELAYS_MS.entries()) {
      await vi.advanceTimersByTimeAsync(delay - 1);
      expect(deps.readToken).toHaveBeenCalledTimes(i + 1);
      await vi.advanceTimersByTimeAsync(1);
      expect(deps.readToken).toHaveBeenCalledTimes(i + 2);
    }
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(deps.readToken).toHaveBeenCalledTimes(RETRY_DELAYS_MS.length + 1);
  });

  it('sunucu kaydi duserse kayitli SAYILMAZ, sonraki denemede duzelir', async () => {
    const { deps, reg } = setup();
    deps.sendToken.mockRejectedValueOnce(new Error('ag'));
    await reg.sync();
    expect(reg.getState()).toEqual({ registered: false, busy: false, failures: 1 });
    expect(deps.log).toHaveBeenCalledWith('server', expect.any(Error));
    await vi.advanceTimersByTimeAsync(RETRY_DELAYS_MS[0]);
    expect(reg.getState()).toEqual({ registered: true, busy: false, failures: 0 });
  });

  it('sunucu yaniti basarisiz olsa da cikista anahtar silinmek uzere doner', async () => {
    const { deps, reg } = setup();
    deps.sendToken.mockRejectedValue(new Error('zaman asimi'));
    await reg.sync();
    expect(reg.reset()).toBe(TOKEN);
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(deps.readToken).toHaveBeenCalledOnce();
  });

  it('izin yoksa hata sayilmaz', async () => {
    const { deps, reg } = setup();
    deps.readToken.mockResolvedValue(null);
    await reg.sync();
    expect(reg.getState()).toEqual({ registered: false, busy: false, failures: 0 });
    expect(deps.log).not.toHaveBeenCalled();
  });

  it('arka planda zamanlayici ag istegi atmaz', async () => {
    const { deps, reg } = setup();
    deps.readToken.mockRejectedValue(new Error('x'));
    await reg.sync();
    deps.isForeground.mockReturnValue(false);
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(deps.readToken).toHaveBeenCalledOnce();
  });

  it('anahtar beklenirken cikis yapilirsa eski oturum sunucuya kaydolmaz', async () => {
    const { deps, reg } = setup();
    let release: (v: string) => void = () => {};
    deps.readToken.mockReturnValueOnce(new Promise((r) => (release = r)));
    const first = reg.sync();
    reg.reset();
    await reg.sync(); // yeni oturum
    release('eski');
    await first;
    expect(deps.sendToken.mock.calls).toEqual([[TOKEN, false]]);
    expect(reg.getState().registered).toBe(true);
  });

  it('sunucu olu anahtar derse yenisini alip bir kez daha kaydolur', async () => {
    const { deps, reg } = setup();
    deps.sendToken.mockResolvedValue({ renew: true }); // hep renew dese de dongu yok
    deps.readToken.mockResolvedValueOnce('eski').mockResolvedValueOnce('yeni');
    await reg.sync();
    expect(deps.dropToken).toHaveBeenCalledOnce();
    expect(deps.sendToken.mock.calls).toEqual([['eski', false], ['yeni', true]]);
    expect(reg.getState()).toEqual({ registered: true, busy: false, failures: 0 });
  });

  it('yenileme duserse unutulmaz, sonraki denemede surer', async () => {
    const { deps, reg } = setup();
    deps.sendToken.mockResolvedValueOnce({ renew: true });
    deps.dropToken.mockRejectedValueOnce(new Error('SERVICE_NOT_AVAILABLE'));
    await reg.sync();
    expect(deps.log).toHaveBeenCalledWith('renew', expect.any(Error));
    expect(reg.getState().failures).toBe(1);
    await vi.advanceTimersByTimeAsync(RETRY_DELAYS_MS[0]);
    expect(deps.dropToken).toHaveBeenCalledTimes(2);
    expect(deps.sendToken).toHaveBeenLastCalledWith(TOKEN, true);
    expect(reg.getState().registered).toBe(true);
  });

  it('kayit eskiyince tazelenmesi istenir', async () => {
    const { reg } = setup();
    expect(reg.needsSync()).toBe(true);
    await reg.sync();
    expect(reg.needsSync()).toBe(false);
    vi.advanceTimersByTime(REFRESH_AFTER_MS);
    expect(reg.needsSync()).toBe(true);
  });

  it('yanit gelmeyen is zaman asimina ugrar', async () => {
    const hung = withTimeout(new Promise<string>(() => {}), 1000);
    const check = expect(hung).rejects.toThrow('TIMEOUT');
    await vi.advanceTimersByTimeAsync(1000);
    await check;
    await expect(withTimeout(Promise.resolve('ok'), 1000)).resolves.toBe('ok');
  });

  it('ayni anda ikinci deneme baslamaz', async () => {
    const { deps, reg } = setup();
    await Promise.all([reg.sync(), reg.sync()]);
    expect(deps.readToken).toHaveBeenCalledOnce();
  });
});
