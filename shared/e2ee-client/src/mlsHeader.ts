// E9: MLSMessage'in DÜZ METİN başlığından group_id ve epoch (RFC 9420 §6). Çözmede hangi grubun (güncel ya da
// arşiv) kullanılacağını seçer; şifreli bölüme dokunulmaz. api `e2ee-mls-header.util` okumasının eşi + epoch.
const HEADER_BYTES = 4
const EPOCH_BYTES = 8

export interface MlsHeader {
  groupId: Uint8Array
  epoch: number
}

/** Biçim: uint16 sürüm (1), uint16 wireformat (1|2), varint önekli group_id, uint64 epoch. Bozuk girdi null. */
export function parseMlsHeader(bytes: Uint8Array): MlsHeader | null {
  if (bytes.length <= HEADER_BYTES) return null
  const [versionHi, versionLo, formatHi, formatLo, first] = bytes
  if (versionHi !== 0 || versionLo !== 1) return null
  if (formatHi !== 0 || (formatLo !== 1 && formatLo !== 2)) return null
  const prefix = first >> 6
  if (prefix === 3) return null
  const start = HEADER_BYTES + (1 << prefix)
  if (start > bytes.length) return null
  let length = first & 0x3f
  for (let i = HEADER_BYTES + 1; i < start; i++) length = length * 256 + bytes[i]
  const end = start + length
  if (end + EPOCH_BYTES > bytes.length) return null
  let epoch = 0
  for (let i = end; i < end + EPOCH_BYTES; i++) epoch = epoch * 256 + bytes[i]
  return { groupId: bytes.subarray(start, end), epoch }
}
