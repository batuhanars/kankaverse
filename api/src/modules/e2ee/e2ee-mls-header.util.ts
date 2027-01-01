/**
 * E9 Rev.2: MLSMessage'in DÜZ METİN başlığından group_id (RFC 9420 §6). Yalnız sürüm, tür ve group_id okunur;
 * şifreli bölüme dokunulmaz. Biçim: uint16 sürüm (1), uint16 wireformat (1 = public, 2 = private), ardından
 * değişken uzunluk önekli (§2.1.2: 1/2/4 bayt) group_id. Tanınmayan ya da bozuk girdi null, asla fırlatmaz.
 */
const HEADER_BYTES = 4;

export function mlsGroupIdOf(bytes: Uint8Array): Uint8Array | null {
  if (bytes.length <= HEADER_BYTES) return null;
  const [versionHi, versionLo, formatHi, formatLo, first] = bytes;
  if (versionHi !== 0 || versionLo !== 1) return null;
  if (formatHi !== 0 || (formatLo !== 1 && formatLo !== 2)) return null;
  // İlk iki bit öneki: 0, 1, 2 → 1, 2, 4 baytlık uzunluk; 3 (8 bayt) MLS'te yok.
  const prefix = first >> 6;
  if (prefix === 3) return null;
  const start = HEADER_BYTES + (1 << prefix);
  if (start > bytes.length) return null;
  let length = first & 0x3f;
  for (let i = HEADER_BYTES + 1; i < start; i++) length = length * 256 + bytes[i];
  const end = start + length;
  return end > bytes.length ? null : bytes.subarray(start, end);
}
