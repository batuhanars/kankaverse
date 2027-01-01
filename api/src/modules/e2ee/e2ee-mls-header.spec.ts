import { mlsGroupIdOf } from './e2ee-mls-header.util';

/**
 * E9 Rev.2: MLSMessage düz metin başlığı. Baytlar ts-mls çıktısının biçimi (ts-mls import edilmez):
 * uint16 sürüm, uint16 wireformat, <V> group_id, uint64 epoch, devamı.
 */
const GROUP_ID = Array.from({ length: 32 }, (_, i) => i + 1);
const EPOCH = [0, 0, 0, 0, 0, 0, 0, 5];
const PUBLIC = [0, 1, 0, 1];
const PRIVATE = [0, 1, 0, 2];
const bytes = (...parts: number[][]) => new Uint8Array(parts.flat());

describe('mlsGroupIdOf', () => {
  it('private message (uygulama mesajı): 1 baytlık uzunlukla group_id', () => {
    // content_type=1, authenticated_data<0>, encrypted_sender_data<4>, ciphertext<2>
    const msg = bytes(PRIVATE, [0x20], GROUP_ID, EPOCH, [1, 0, 4, 9, 9, 9, 9, 2, 7, 7]);
    expect(Array.from(mlsGroupIdOf(msg)!)).toEqual(GROUP_ID);
  });

  it('public message (commit): group_id FramedContent in başında', () => {
    // sender = member(1) + leaf_index
    const msg = bytes(PUBLIC, [0x20], GROUP_ID, EPOCH, [1, 0, 0, 0, 0, 0, 3]);
    expect(Array.from(mlsGroupIdOf(msg)!)).toEqual(GROUP_ID);
  });

  it('2 ve 4 baytlık uzunluk öneki (RFC 9420 §2.1.2)', () => {
    const long = Array.from({ length: 70 }, () => 3);
    expect(mlsGroupIdOf(bytes(PRIVATE, [0x40, 70], long, EPOCH))).toHaveLength(70);
    expect(mlsGroupIdOf(bytes(PRIVATE, [0x80, 0, 0, 32], GROUP_ID, EPOCH))).toHaveLength(32);
  });

  it('Buffer dilimi (byteOffset > 0) de doğru okunur', () => {
    const padded = Buffer.from([255, 255, ...PRIVATE, 2, 8, 9, ...EPOCH]);
    expect(Array.from(mlsGroupIdOf(padded.subarray(2))!)).toEqual([8, 9]);
  });

  it.each([
    ['boş girdi', []],
    ['başlık yarım', [0, 1, 0]],
    ['uzunluk öneki yok', [0, 1, 0, 2]],
    ['başka sürüm', [0, 2, 0, 2, 1, 5]],
    ['welcome (wireformat 3)', [0, 1, 0, 3, 1, 5]],
    ['bilinmeyen wireformat', [0, 1, 1, 1, 1, 5]],
    ['8 baytlık uzunluk öneki', [0, 1, 0, 2, 0xc0, 0, 0, 0, 0, 0, 0, 1, 5]],
    ['2 baytlık önek yarım', [0, 1, 0, 2, 0x40]],
    ['4 baytlık önek yarım', [0, 1, 0, 2, 0x80, 0, 0]],
    ['group_id kısa', [0, 1, 0, 2, 32, 1, 2, 3]],
    ['uzunluk taşkın', [0, 1, 0, 2, 0xbf, 0xff, 0xff, 0xff, 1]],
  ])('%s → null, fırlatmaz', (_name, input) => {
    expect(mlsGroupIdOf(new Uint8Array(input))).toBeNull();
  });
});
