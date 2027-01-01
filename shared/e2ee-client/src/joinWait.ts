// E9 §4.2: grupta olmayan cihaz gönderirken ne yapar: katılma isteği, bekleme, gerekirse yeniden kurma.
// Bekleme motor kilidinin DIŞINDADIR (Welcome ancak öyle işlenir). RN uyumu: AbortSignal.any/timeout yok.
import type { Group } from '@kankaverse/e2ee-core'
import { DeviceRemovedError, groupForSend } from './channelSync'
import { GroupNotReadyError, PeerNoDeviceError, type E2eeContext } from './context'
import { e2eeErrorCode, SendAbortedError } from './errors'
import { enoughMembersHaveDevice, rebuildChannelGroup } from './groupCreate'
import type { E2eeChannelState, JoinTimings } from './ports'

export type WaitInfo = { kind: 'preparing' } | { kind: 'peer'; userIds: string[] }

export interface SendOptions {
  /** Bekleme başlayınca/değişince durum, bitince null. Yoksa "karşı tarafın cihazı yok" hemen hata olur. */
  onWait?: (wait: WaitInfo | null) => void
  signal?: AbortSignal
}

export interface WaitStep {
  wait: WaitInfo
  ms: number
}

export const DEFAULT_JOIN_TIMINGS: JoinTimings = {
  minGapMs: 1000,
  deadlineMs: 90_000,
  peerRecheckMs: 60_000,
  jitterMs: 2000,
  retryMs: 2000,
}

const preparing = (ms: number): WaitStep => ({ wait: { kind: 'preparing' }, ms })

/** Tek deneme (kilit içinde). `group: null` = DM şifresiz kalacak. */
export async function prepareGroup(
  ctx: E2eeContext,
  channelId: string,
  timings: JoinTimings,
): Promise<{ group: Group | null } | WaitStep> {
  const found = await groupForSend(ctx, channelId)
  if (found === null || !('outside' in found)) return { group: found }
  return joinOrRebuild(ctx, channelId, found.outside, found.passive, timings)
}

async function joinOrRebuild(
  ctx: E2eeContext,
  channelId: string,
  state: E2eeChannelState,
  passive: boolean,
  timings: JoinTimings,
): Promise<{ group: Group | null } | WaitStep> {
  if (!enoughMembersHaveDevice(state)) return peerWait(ctx, state, timings)
  let reply
  try {
    reply = (await ctx.api.joinRequest(channelId)).data
  } catch (e) {
    if (e2eeErrorCode(e) !== 'E2EE_REBUILD_NOT_ALLOWED') throw e
    // Sunucu bizi üye sayıyor ama grubumuz pasif: Welcome tam şimdi gelmediyse gerçekten çıkarılmışız.
    const invited = passive && (await ctx.api.welcomes()).data.some((w) => w.channelId === channelId)
    if (passive && !invited) throw new DeviceRemovedError()
    return preparing(timings.retryMs) // bekleyen Welcome olabilir: baştan oku
  }
  if (reply.waitMs > 0) return preparing(reply.waitMs + Math.random() * timings.jitterMs)
  try {
    if ((await rebuildChannelGroup(ctx, channelId, state, reply.generation)) === 'ineligible') {
      return peerWait(ctx, state, timings)
    }
  } catch (e) {
    const code = e2eeErrorCode(e)
    if (code !== 'E2EE_EPOCH_CONFLICT' && code !== 'E2EE_REBUILD_NOT_ALLOWED') throw e
    return preparing(timings.retryMs) // grup canlıymış ya da başkası kurdu
  }
  return { group: await ctx.store.loadGroup(channelId) }
}

/** Beklenen kişiler: etkin cihazı olmayanlar; hepsinin varsa (paketi kalmamış) bizim dışımızdakiler. */
async function peerWait(ctx: E2eeContext, state: E2eeChannelState, timings: JoinTimings): Promise<WaitStep> {
  const own = (await ctx.getDevice()).deviceId
  const others = state.members.filter((m) => !m.devices.some((d) => d.deviceId === own))
  const without = others.filter((m) => !m.devices.some((d) => !d.revokedAt))
  const userIds = (without.length > 0 ? without : others).map((m) => m.userId)
  return { wait: { kind: 'peer', userIds }, ms: timings.peerRecheckMs }
}

interface Sleeper {
  channelId: string
  wake(): void
  stop(): void
}

/** Bekleyen gönderimler: kanal olayı erken uyandırır, iptal ve motor kapanışı reddeder. */
export class JoinWaiters {
  readonly timings: JoinTimings
  private sleepers = new Set<Sleeper>()
  /** Deneme sürerken gelen haber kaybolmasın diye kanal başına sayaç. */
  private versions = new Map<string, number>()
  private round = 0
  private closed = false

  constructor(timings?: Partial<JoinTimings>) {
    this.timings = { ...DEFAULT_JOIN_TIMINGS, ...timings }
  }

  check(signal?: AbortSignal): void {
    if (this.closed || signal?.aborted) throw new SendAbortedError()
  }

  /** `channelId` yoksa hepsi. */
  wake(channelId?: string): void {
    if (channelId === undefined) this.round++
    else this.versions.set(channelId, (this.versions.get(channelId) ?? 0) + 1)
    for (const s of [...this.sleepers]) if (channelId === undefined || s.channelId === channelId) s.wake()
  }

  close(): void {
    this.closed = true
    for (const s of [...this.sleepers]) s.stop()
  }

  /** `attempt` sonuç verene kadar dener. Hazırlık süre sınırlıdır, karşı tarafı bekleme değil. */
  async run<T>(
    channelId: string,
    opts: SendOptions,
    attempt: () => Promise<{ done: T } | WaitStep>,
  ): Promise<T> {
    let deadline: number | null = null
    let shown = ''
    try {
      for (;;) {
        this.check(opts.signal)
        const mark = this.version(channelId)
        const step = await attempt()
        if ('done' in step) return step.done
        if (step.wait.kind === 'peer') {
          if (!opts.onWait) throw new PeerNoDeviceError(step.wait.userIds)
          deadline = null
        } else {
          deadline ??= Date.now() + this.timings.deadlineMs
          if (Date.now() >= deadline) throw new GroupNotReadyError()
        }
        const key = JSON.stringify(step.wait)
        if (opts.onWait && key !== shown) {
          shown = key
          opts.onWait(step.wait)
        }
        const ms = deadline === null ? step.ms : Math.min(step.ms, deadline - Date.now())
        await this.sleep(channelId, mark, ms, opts.signal)
      }
    } finally {
      if (shown) opts.onWait?.(null)
    }
  }

  private version(channelId: string): string {
    return `${this.round}:${this.versions.get(channelId) ?? 0}`
  }

  private sleep(channelId: string, mark: string, ms: number, signal?: AbortSignal): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      if (this.closed || signal?.aborted) return reject(new SendAbortedError())
      const gap = Math.max(0, Math.min(this.timings.minGapMs, ms))
      let gapOver = false
      let timer: ReturnType<typeof setTimeout>
      const end = () => {
        clearTimeout(timer)
        this.sleepers.delete(sleeper)
        signal?.removeEventListener('abort', stop)
      }
      const finish = () => {
        end()
        resolve()
      }
      const stop = () => {
        end()
        reject(new SendAbortedError())
      }
      const sleeper: Sleeper = { channelId, wake: () => void (gapOver && finish()), stop }
      this.sleepers.add(sleeper)
      signal?.addEventListener('abort', stop)
      timer = setTimeout(() => {
        gapOver = true
        if (this.version(channelId) !== mark || ms <= gap) return finish()
        timer = setTimeout(finish, ms - gap)
      }, gap)
    })
  }
}
