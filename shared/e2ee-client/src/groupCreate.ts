// İlk şifreli mesajda grubu kurma (E1 §2.4): claim → createGroup → POST group → confirmCommit.
import { createGroup, type Group } from '@kankaverse/e2ee-core'
import { e2eeErrorCode } from './errors'
import { fromB64, toB64 } from './b64'
import type { E2eeContext } from './context'
import type { E2eeChannelState, E2eeWelcomeItem } from './ports'
import { submitNewGroup } from './groupInstall'
import { MAX_ADD_PER_COMMIT } from './reconcile'
import { devicesOf, type ChannelDevices } from './registry'

export type CreateOutcome = 'created' | 'exists' | 'ineligible'

const GROUP_ID_BYTES = 32

const hasActiveDevice = (m: E2eeChannelState['members'][number]): boolean => m.devices.some((d) => !d.revokedAt)

/**
 * Uygunluk (E2 §2.2): 1-1'de (2 üye) iki üyenin de, grupta (3+) GÖNDEREN DAHİL en az iki üyenin etkin cihazı var.
 * Cihazsız üye grubu engellemez: cihaz kaydedince devices-changed ile eklenir, öncesini görmez (§0).
 */
export function enoughMembersHaveDevice(state: E2eeChannelState): boolean {
  const withDevice = state.members.filter(hasActiveDevice).length
  return state.members.length <= 2 ? withDevice > 0 && withDevice === state.members.length : withDevice >= 2
}

/** Hedef cihazlar üyeler arasında sırayla dizilir: tek claim 20 cihazı geçemez, her üyenin ilk cihazı önce girer. */
function claimTargets(state: E2eeChannelState, ownDeviceId: string | null): string[] {
  const lists = state.members.map((m) =>
    m.devices.filter((d) => !d.revokedAt && d.deviceId !== ownDeviceId).map((d) => d.deviceId),
  )
  const out: string[] = []
  for (let i = 0; out.length < MAX_ADD_PER_COMMIT && lists.some((l) => i < l.length); i++) {
    for (const l of lists) if (i < l.length && out.length < MAX_ADD_PER_COMMIT) out.push(l[i])
  }
  return out
}

interface BuiltGroup {
  group: Group
  devices: ChannelDevices
  groupId: string
  commit: string
  welcomes: E2eeWelcomeItem[]
}

/** Claim + createGroup: kurma ve yeniden kurma aynı kuralla üye seçer. Grup kurma commit'i bellekte uygulanır. */
async function buildGroup(ctx: E2eeContext, channelId: string, state: E2eeChannelState): Promise<BuiltGroup | null> {
  if (!enoughMembersHaveDevice(state)) return null
  const device = await ctx.getDevice()
  const devices = devicesOf(state)
  let claimed
  try {
    claimed = (await ctx.api.claim(channelId, claimTargets(state, device.deviceId))).data
  } catch (e) {
    // İzin listesi dönemi: listede olmayan üye varsa sunucu claim'de 422 atar; grup kurulmaz.
    if (e2eeErrorCode(e) === 'E2EE_NOT_ELIGIBLE') return null
    throw e
  }
  const claimedIds = claimed.map((c) => c.deviceId)
  if (!otherMembersCovered(state, claimedIds, device.deviceId)) return null

  const groupId = crypto.getRandomValues(new Uint8Array(GROUP_ID_BYTES))
  const { group, pending } = await createGroup(device, {
    groupId,
    members: devices.active,
    keyPackages: claimed.map((c) => fromB64(c.keyPackage)),
  })
  const welcomes = pending.welcomes.map((w) => ({
    deviceId: w.deviceId,
    welcome: toB64(w.welcome),
  }))
  const commit = toB64(pending.commit)
  group.confirmCommit(pending)
  return { group, devices, groupId: toB64(groupId), commit, welcomes }
}

/**
 * Grubu bu cihaz kurar. 'exists': yarışı başkası kazandı, onun Welcome'ı beklenir (bekleyen grup silinir).
 * 'ineligible': karşı tarafın KeyPackage'ı yok; DM şifresiz kalır, geri düşme DEĞİL çünkü grup hiç kurulmadı
 * (§1.5 yalnız bir kez şifreli olmuş DM için).
 */
export async function createChannelGroup(
  ctx: E2eeContext,
  channelId: string,
  state: E2eeChannelState,
): Promise<CreateOutcome> {
  const built = await buildGroup(ctx, channelId, state)
  if (!built) return 'ineligible'
  const { group, devices, groupId, commit, welcomes } = built
  // Yeni sunucu kurulan grubu 1. nesil sayar; eski sunucuda nesil yok.
  const generation = state.generation === undefined ? null : 1
  try {
    await submitNewGroup(ctx, channelId, { group, devices, generation }, () =>
      ctx.api.createGroup(channelId, groupId, commit, welcomes),
    )
  } catch (e) {
    const code = e2eeErrorCode(e)
    if (code === 'E2EE_GROUP_EXISTS') return 'exists'
    if (code === 'E2EE_NOT_ELIGIBLE') return 'ineligible'
    throw e
  }
  return 'created'
}

/**
 * 🔴 R7 (E9 §4): ölü grubu yeniden kurar. Kapıyı sunucu tutar; 409'lar çağırana fırlar (durum baştan okunur).
 * `state` bu denemede okunan durumdur: arada commit atıldıysa sunucu reddeder.
 */
export async function rebuildChannelGroup(
  ctx: E2eeContext,
  channelId: string,
  state: E2eeChannelState,
  currentGeneration: number,
): Promise<'rebuilt' | 'ineligible'> {
  const built = await buildGroup(ctx, channelId, state)
  if (!built) return 'ineligible'
  const { group, devices, groupId, commit, welcomes } = built
  const passive = await ctx.store.loadGroup(channelId) // çıkarılmış eski grup: yalnız yaprakları saklanır
  if (passive) await ctx.store.recovery.savePrevLeaves(channelId, passive.memberDeviceIds())
  const body = { groupId, commit, welcomes, expectedGroupId: state.groupId!, expectedEpoch: state.epoch! }
  try {
    await submitNewGroup(ctx, channelId, { group, devices, generation: currentGeneration + 1 }, () =>
      ctx.api.rebuildGroup(channelId, body),
    )
  } catch (e) {
    if (e2eeErrorCode(e) === 'E2EE_NOT_ELIGIBLE') return 'ineligible'
    throw e
  }
  return 'rebuilt'
}

/**
 * KeyPackage'ı alınan cihazlar yeterli mi: 1-1'de karşı tarafın, grupta kendimiz dışında en az bir üyenin
 * cihazı kapsandı. Kapsanamayan üye sonradan reconcile ile eklenir (o cihaz paket yükleyince).
 */
function otherMembersCovered(
  state: E2eeChannelState,
  claimedIds: string[],
  ownDeviceId: string | null,
): boolean {
  const got = new Set(claimedIds)
  const others = state.members.filter((m) => !m.devices.some((d) => d.deviceId === ownDeviceId))
  const covered = others.filter((m) => m.devices.some((d) => got.has(d.deviceId)))
  return state.members.length <= 2 ? covered.length === others.length : covered.length >= 1
}
