const CRC32_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let k = 0; k < 8; k++) {
    c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  CRC32_TABLE[i] = c >>> 0;
}

/**
 * IEEE 802.3 CRC-32 を計算する。
 * ヘッダの checksum フィールド（オフセット 0x1C..0x1F の 4 バイト）を 0 埋めした状態で算出する。
 */
export function computeJGeoBinCrc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  const len = bytes.length;
  for (let i = 0; i < len; i++) {
    const b = i >= 0x1c && i < 0x20 ? 0 : bytes[i]!;
    crc = CRC32_TABLE[(crc ^ b) & 0xff]! ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}
