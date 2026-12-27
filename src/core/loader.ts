import { computeJGeoBinCrc32 } from "./crc32.ts";
import { DEFAULT_FOLD } from "./fold.ts";
import { type CoordColumns, decodeSpan } from "./hotpath.ts";
import type { JGeoBinHeader, LoadOptions } from "./types.ts";

const MAGIC_JGEO = 0x4a47454f; // "JGEO"
const MAX_STR_POOL = 0x00ff_ffff;

const SEC_STR_POOL = 0x000100;
const SEC_MUNI_KEY_SPAN = 0x000200;
const SEC_MUNI_NAME_SPAN = 0x000201;
const SEC_MUNI_OAZA_START = 0x000202;
const SEC_MUNI_BASE_LAT = 0x000203;
const SEC_MUNI_BASE_LON = 0x000204;
const SEC_MUNI_LG_CODE5 = 0x000205;
const SEC_MUNI_PARENT_MUNI = 0x000206;
const SEC_MUNI_WARD_START = 0x000207;
const SEC_MUNI_PARENT_REL = 0x000208;
const SEC_MUNI_PREF_IDX = 0x000209;
const SEC_MUNI_WARD_COUNT = 0x00020a;
const SEC_MUNI_FLAGS = 0x00020b;

const SEC_OAZA_KEY_SPAN = 0x000300;
const SEC_OAZA_NAME_SPAN = 0x000301;
const SEC_OAZA_SLOT_START = 0x000302;
const SEC_OAZA_PARENT_REL = 0x000303;
const SEC_OAZA_SUFFIX_TYPE = 0x000304;
const SEC_OAZA_FLAGS = 0x000305;

const SEC_SLOT_D_LAT = 0x000400;
const SEC_SLOT_D_LON = 0x000401;
const SEC_SLOT_CHOME_NUM = 0x000402;
const SEC_SLOT_MACHIAZA_ID = 0x000403;

const SEC_COORD_EXT_LAT = 0x000500;
const SEC_COORD_EXT_LON = 0x000501;

const KNOWN_LOGICAL_IDS = new Set<number>([
  SEC_STR_POOL,
  SEC_MUNI_KEY_SPAN,
  SEC_MUNI_NAME_SPAN,
  SEC_MUNI_OAZA_START,
  SEC_MUNI_BASE_LAT,
  SEC_MUNI_BASE_LON,
  SEC_MUNI_LG_CODE5,
  SEC_MUNI_PARENT_MUNI,
  SEC_MUNI_WARD_START,
  SEC_MUNI_PARENT_REL,
  SEC_MUNI_PREF_IDX,
  SEC_MUNI_WARD_COUNT,
  SEC_MUNI_FLAGS,
  SEC_OAZA_KEY_SPAN,
  SEC_OAZA_NAME_SPAN,
  SEC_OAZA_SLOT_START,
  SEC_OAZA_PARENT_REL,
  SEC_OAZA_SUFFIX_TYPE,
  SEC_OAZA_FLAGS,
  SEC_SLOT_D_LAT,
  SEC_SLOT_D_LON,
  SEC_SLOT_CHOME_NUM,
  SEC_SLOT_MACHIAZA_ID,
  SEC_COORD_EXT_LAT,
  SEC_COORD_EXT_LON,
]);

function align8(x: number): number {
  return Math.ceil(x / 8) * 8;
}

function compareSpansInPool(pool: Uint16Array, spanA: number, spanB: number): number {
  const offA = spanA & 0x00ff_ffff;
  const lenA = spanA >>> 24;
  const offB = spanB & 0x00ff_ffff;
  const lenB = spanB >>> 24;
  const limit = Math.min(lenA, lenB);
  for (let k = 0; k < limit; k++) {
    const diff = pool[offA + k]! - pool[offB + k]!;
    if (diff !== 0) return diff;
  }
  return lenA - lenB;
}

function isStrictPrefixInPool(pool: Uint16Array, prefixSpan: number, targetSpan: number): boolean {
  const lenP = prefixSpan >>> 24;
  const lenT = targetSpan >>> 24;
  if (lenP >= lenT) return false;
  const offP = prefixSpan & 0x00ff_ffff;
  const offT = targetSpan & 0x00ff_ffff;
  for (let k = 0; k < lenP; k++) {
    if (pool[offP + k] !== pool[offT + k]) return false;
  }
  return true;
}

function validateSpan(span: number, poolLength: number, label: string): void {
  const len = span >>> 24;
  const off = span & 0x00ff_ffff;
  if (len < 1 || len > 255 || off + len > poolLength) {
    throw new RangeError(`Invalid ${label} span (off=${off}, len=${len}, pool=${poolLength})`);
  }
}

const MAX_ABS_LAT_Q = 900_000;
const MAX_ABS_LON_Q = 1_800_000;

function validateFoldedKeySpan(pool: Uint16Array, span: number, index: number): void {
  const off = span & 0x00ff_ffff;
  const len = span >>> 24;
  for (let k = 0; k < len; k++) {
    const c = pool[off + k]!;
    if (DEFAULT_FOLD[c] !== c) {
      throw new RangeError(`Unfolded character 0x${c.toString(16)} in keySpan at index ${index}`);
    }
    if (c >= 0xfe00 && c <= 0xfe0f) {
      throw new RangeError(`IVS selector 0x${c.toString(16)} in keySpan at index ${index}`);
    }
    if (c === 0xdb40 && k + 1 < len) {
      const lo = pool[off + k + 1]!;
      if (lo >= 0xdd00 && lo <= 0xddef) {
        throw new RangeError(`IVS surrogate sequence in keySpan at index ${index}`);
      }
    }
  }
}

function validateSearchBlock(
  pool: Uint16Array,
  spans: Uint32Array,
  rel: Uint16Array,
  start: number,
  end: number,
  strictVerify: boolean,
  allowDuplicates: boolean,
): void {
  const poolLen = pool.length;
  const prefixStack: number[] = [];
  for (let i = start; i < end; i++) {
    const curSpan = spans[i]!;
    validateSpan(curSpan, poolLen, "keySpan");
    const sameAsPrev = i > start && curSpan === spans[i - 1]!;

    if (i > start) {
      const prevSpan = spans[i - 1]!;
      const cmp = compareSpansInPool(pool, prevSpan, curSpan);
      const curRel = rel[i]!;
      const prevRel = rel[i - 1]!;
      if (cmp === 0 && !allowDuplicates) {
        throw new RangeError(`Duplicate keySpan in non-duplicate search block at index ${i}`);
      }
      const ok =
        cmp < 0 ||
        (allowDuplicates &&
          cmp === 0 &&
          prevSpan === curSpan &&
          ((curRel === 0 && prevRel === 0) ||
            (curRel > 0 && prevRel > 0 && i - curRel === i - 1 - prevRel)));
      if (!ok) {
        throw new RangeError(`Search block order/intern/parentRel violation at index ${i}`);
      }
    }

    const step = rel[i]!;
    if (step > 0) {
      const p = i - step;
      if (p < start || p >= i) {
        throw new RangeError(`parentRel out of block bounds at index ${i}`);
      }
      const pSpan = spans[p]!;
      if (!isStrictPrefixInPool(pool, pSpan, curSpan)) {
        throw new RangeError(`parentRel is not a strict prefix at index ${i}`);
      }
      // 末尾行参照（直後の行が同一 keySpan であってはならない）
      if (p + 1 < end && spans[p + 1] === pSpan) {
        throw new RangeError(`parentRel does not point to tail of duplicate group at index ${i}`);
      }
    }

    if (strictVerify) {
      if (!sameAsPrev) {
        validateFoldedKeySpan(pool, curSpan, i);
        // 単調スタックによる最長真接頭辞末尾の線形検証（O(N * L)）
        while (
          prefixStack.length > 0 &&
          !isStrictPrefixInPool(pool, spans[prefixStack[prefixStack.length - 1]!]!, curSpan)
        ) {
          prefixStack.pop();
        }
        const expectedP = prefixStack.length > 0 ? prefixStack[prefixStack.length - 1]! : -1;
        const actualP = step === 0 ? -1 : i - step;
        if (actualP !== expectedP) {
          throw new RangeError(
            `parentRel is not longest strict prefix tail at index ${i} (expected=${expectedP}, actual=${actualP})`,
          );
        }
        prefixStack.push(i);
      } else {
        prefixStack[prefixStack.length - 1] = i;
      }
    }
  }
}

export interface JGeoBinDatabase {
  readonly header: JGeoBinHeader;
  readonly fold: Uint16Array;
  readonly pool: Uint16Array;
  readonly muni: {
    readonly keySpan: Uint32Array;
    readonly nameSpan: Uint32Array;
    readonly oazaStart: Uint32Array;
    readonly baseLat: Int32Array;
    readonly baseLon: Int32Array;
    readonly lgCode5: Uint16Array;
    readonly parentMuni: Uint16Array;
    readonly wardStart: Uint16Array;
    readonly parentRel: Uint16Array;
    readonly prefIdx: Uint8Array;
    readonly wardCount: Uint8Array;
    readonly flags: Uint8Array;
  };
  readonly oaza: {
    readonly keySpan: Uint32Array;
    readonly nameSpan: Uint32Array;
    readonly slotStart: Uint32Array;
    readonly parentRel: Uint16Array;
    readonly suffixType: Uint8Array;
    readonly flags: Uint8Array;
  };
  readonly slot: {
    readonly dLat: Int16Array;
    readonly dLon: Int16Array;
    readonly chomeNum: Uint16Array;
    readonly machiazaId: Uint32Array;
  };
  readonly coords: CoordColumns;
  readonly muniStart: Uint32Array;
  readonly nonWardEnd: Uint32Array;
  readonly muniNames: readonly string[];
  readonly nonWardByFirstChar: ReadonlyMap<number, readonly number[]>;
}

interface SectionEntry {
  readonly required: boolean;
  readonly logicalId: number;
  readonly byteOffset: number;
  readonly byteLength: number;
  readonly elemCount: number;
}

/**
 * §2 部分ビュー・未整列スライス対策（view.slice() は禁止）
 */
function normalizeInputBuffer(input: ArrayBuffer | ArrayBufferView): {
  readonly buffer: ArrayBufferLike;
  readonly baseOffset: number;
  readonly baseLength: number;
} {
  if (input instanceof ArrayBuffer) {
    return { buffer: input, baseOffset: 0, baseLength: input.byteLength };
  }
  if (ArrayBuffer.isView(input)) {
    if (input.byteOffset % 8 !== 0) {
      const copy = new Uint8Array(input.byteLength);
      copy.set(new Uint8Array(input.buffer, input.byteOffset, input.byteLength));
      return { buffer: copy.buffer, baseOffset: 0, baseLength: copy.byteLength };
    }
    return {
      buffer: input.buffer,
      baseOffset: input.byteOffset,
      baseLength: input.byteLength,
    };
  }
  throw new TypeError("Input must be an ArrayBuffer or ArrayBufferView");
}

/**
 * JGeoBin v1.0 バイナリをロードし、§6.2 の必須検証およびロード時索引構築を行う。
 */
export function loadJGeoBin(
  input: ArrayBuffer | ArrayBufferView,
  options: LoadOptions = {},
): JGeoBinDatabase {
  const { buffer, baseOffset, baseLength } = normalizeInputBuffer(input);
  const strictVerify = options.strictVerify === true;
  const verifyChecksum = options.verifyChecksum === true;

  if (baseLength < 64) {
    throw new RangeError(`JGeoBin buffer too short: ${baseLength} bytes`);
  }

  const dv = new DataView(buffer, baseOffset, baseLength);
  if (dv.getUint32(0x00, false) !== MAGIC_JGEO) {
    throw new RangeError("Invalid JGeoBin magic");
  }
  const versionMajor = dv.getUint16(0x04, true);
  if (versionMajor !== 1) {
    throw new RangeError(`Unsupported JGeoBin versionMajor: ${versionMajor}`);
  }
  const versionMinor = dv.getUint16(0x06, true);
  const flags = dv.getUint32(0x08, true);
  const totalBytes = dv.getUint32(0x0c, true);
  const coordScale = dv.getUint32(0x10, true);
  const dataDate = dv.getUint32(0x14, true);
  const sectionCount = dv.getUint16(0x18, true);
  const headerSize = dv.getUint16(0x1a, true);
  const checksum = dv.getUint32(0x1c, true);
  const sourceId = dv.getUint32(0x20, true);
  const prefCount = dv.getUint32(0x24, true);
  const muniCount = dv.getUint32(0x28, true);
  const oazaCount = dv.getUint32(0x2c, true);
  const coordCount = dv.getUint32(0x30, true);
  const extCoordCount = dv.getUint32(0x34, true);

  if (headerSize !== 64) {
    throw new RangeError(`Invalid headerSize: ${headerSize}`);
  }
  if (totalBytes !== baseLength || totalBytes % 8 !== 0 || totalBytes > 0xffff_fff8) {
    throw new RangeError(`Invalid totalBytes: ${totalBytes} (input=${baseLength})`);
  }
  if (sectionCount < 23 || totalBytes < 64 + sectionCount * 16) {
    throw new RangeError(`Invalid sectionCount: ${sectionCount}`);
  }
  if (coordScale !== 10000) {
    throw new RangeError(`Unsupported coordScale: ${coordScale}`);
  }
  if (prefCount !== 47) {
    throw new RangeError(`Invalid prefCount: ${prefCount}`);
  }
  if (muniCount > 65535 || extCoordCount > 65535) {
    throw new RangeError(`Header count overflow: M=${muniCount}, E=${extCoordCount}`);
  }
  if ((flags & ~0x0c) !== 0) {
    throw new RangeError(`Unsupported or reserved header flags: 0x${flags.toString(16)}`);
  }
  if (((flags >>> 3) & 1) !== (extCoordCount > 0 ? 1 : 0)) {
    throw new RangeError("Header flags.bit3 does not match extCoordCount > 0");
  }
  if ((sourceId & ~0x07) !== 0) {
    throw new RangeError(`Unsupported or reserved header sourceId: 0x${sourceId.toString(16)}`);
  }
  for (let r = 0x38; r < 0x40; r++) {
    if (dv.getUint8(r) !== 0) {
      throw new RangeError(`Non-zero reserved header byte at 0x${r.toString(16)}`);
    }
  }

  if (verifyChecksum) {
    if ((flags & 0x04) === 0) {
      throw new RangeError("Checksum verification requested but header flags.bit2 is 0");
    }
    const actualCrc = computeJGeoBinCrc32(new Uint8Array(buffer, baseOffset, baseLength));
    if (actualCrc !== checksum) {
      throw new RangeError(
        `CRC-32 mismatch: expected=0x${checksum.toString(16)}, actual=0x${actualCrc.toString(16)}`,
      );
    }
  }

  // セクションディレクトリ検証
  const dirEnd = 64 + sectionCount * 16;
  const byLogical = new Map<number, SectionEntry>();
  const entries: SectionEntry[] = [];

  for (let i = 0; i < sectionCount; i++) {
    const off = 0x40 + i * 16;
    const rawId = dv.getUint32(off + 0x00, true);
    const required = (rawId & 0x8000_0000) !== 0;
    const logicalId = rawId & 0x7fff_ffff;
    const byteOffset = dv.getUint32(off + 0x04, true);
    const byteLength = dv.getUint32(off + 0x08, true);
    const elemCount = dv.getUint32(off + 0x0c, true);

    if (byLogical.has(logicalId)) {
      throw new RangeError(`Duplicate section logicalId: 0x${logicalId.toString(16)}`);
    }
    if (!KNOWN_LOGICAL_IDS.has(logicalId) && required) {
      throw new RangeError(`Unknown required section: 0x${logicalId.toString(16)}`);
    }
    if (byteOffset < dirEnd || byteOffset % 8 !== 0 || byteOffset + align8(byteLength) > totalBytes) {
      throw new RangeError(
        `Section 0x${logicalId.toString(16)} out of bounds (off=${byteOffset}, len=${byteLength})`,
      );
    }
    const entry: SectionEntry = { required, logicalId, byteOffset, byteLength, elemCount };
    byLogical.set(logicalId, entry);
    entries.push(entry);
  }

  // パディング込み区間非重複検証
  entries.sort((a, b) => a.byteOffset - b.byteOffset);
  for (let i = 1; i < entries.length; i++) {
    const prev = entries[i - 1]!;
    const cur = entries[i]!;
    if (prev.byteOffset + align8(prev.byteLength) > cur.byteOffset) {
      throw new RangeError(
        `Overlapping sections: 0x${prev.logicalId.toString(16)} and 0x${cur.logicalId.toString(16)}`,
      );
    }
  }

  // COORD_EXT 同時存在規則（§3.3）
  const extLatSec = byLogical.get(SEC_COORD_EXT_LAT);
  const extLonSec = byLogical.get(SEC_COORD_EXT_LON);
  if (extCoordCount > 0) {
    if (!extLatSec || !extLonSec || !extLatSec.required || !extLonSec.required) {
      throw new RangeError("COORD_EXT columns must both exist with required=1 when extCoordCount > 0");
    }
  } else {
    if (extLatSec !== undefined || extLonSec !== undefined) {
      throw new RangeError("COORD_EXT columns must both be omitted when extCoordCount === 0");
    }
  }

  const getColumn = <T extends ArrayBufferView>(
    logicalId: number,
    Ctor: new (buf: ArrayBufferLike, byteOffset: number, length: number) => T,
    elemWidth: number,
    expectedCount: number | null,
  ): T => {
    const sec = byLogical.get(logicalId);
    if (sec === undefined) {
      throw new RangeError(`Missing required section: 0x${logicalId.toString(16)}`);
    }
    if (!sec.required) {
      throw new RangeError(`Known section 0x${logicalId.toString(16)} must have required=1`);
    }
    if (expectedCount !== null && sec.elemCount !== expectedCount) {
      throw new RangeError(
        `Section 0x${logicalId.toString(16)} elemCount mismatch: ${sec.elemCount} !== ${expectedCount}`,
      );
    }
    if (sec.byteLength !== sec.elemCount * elemWidth) {
      throw new RangeError(
        `Section 0x${logicalId.toString(16)} byteLength mismatch: ${sec.byteLength} !== ${sec.elemCount * elemWidth}`,
      );
    }
    return new Ctor(buffer, baseOffset + sec.byteOffset, sec.elemCount);
  };

  const pool = getColumn(SEC_STR_POOL, Uint16Array, 2, null);
  if (pool.length > MAX_STR_POOL) {
    throw new RangeError(`STR_POOL exceeds max length: ${pool.length}`);
  }

  const M = muniCount;
  const O = oazaCount;
  const S = coordCount;
  const E = extCoordCount;

  const muni = {
    keySpan: getColumn(SEC_MUNI_KEY_SPAN, Uint32Array, 4, M),
    nameSpan: getColumn(SEC_MUNI_NAME_SPAN, Uint32Array, 4, M),
    oazaStart: getColumn(SEC_MUNI_OAZA_START, Uint32Array, 4, M + 1),
    baseLat: getColumn(SEC_MUNI_BASE_LAT, Int32Array, 4, M),
    baseLon: getColumn(SEC_MUNI_BASE_LON, Int32Array, 4, M),
    lgCode5: getColumn(SEC_MUNI_LG_CODE5, Uint16Array, 2, M),
    parentMuni: getColumn(SEC_MUNI_PARENT_MUNI, Uint16Array, 2, M),
    wardStart: getColumn(SEC_MUNI_WARD_START, Uint16Array, 2, M),
    parentRel: getColumn(SEC_MUNI_PARENT_REL, Uint16Array, 2, M),
    prefIdx: getColumn(SEC_MUNI_PREF_IDX, Uint8Array, 1, M),
    wardCount: getColumn(SEC_MUNI_WARD_COUNT, Uint8Array, 1, M),
    flags: getColumn(SEC_MUNI_FLAGS, Uint8Array, 1, M),
  };

  const oaza = {
    keySpan: getColumn(SEC_OAZA_KEY_SPAN, Uint32Array, 4, O),
    nameSpan: getColumn(SEC_OAZA_NAME_SPAN, Uint32Array, 4, O),
    slotStart: getColumn(SEC_OAZA_SLOT_START, Uint32Array, 4, O + 1),
    parentRel: getColumn(SEC_OAZA_PARENT_REL, Uint16Array, 2, O),
    suffixType: getColumn(SEC_OAZA_SUFFIX_TYPE, Uint8Array, 1, O),
    flags: getColumn(SEC_OAZA_FLAGS, Uint8Array, 1, O),
  };

  const slot = {
    dLat: getColumn(SEC_SLOT_D_LAT, Int16Array, 2, S),
    dLon: getColumn(SEC_SLOT_D_LON, Int16Array, 2, S),
    chomeNum: getColumn(SEC_SLOT_CHOME_NUM, Uint16Array, 2, S),
    machiazaId: getColumn(SEC_SLOT_MACHIAZA_ID, Uint32Array, 4, S),
  };

  const extLat = E > 0 ? getColumn(SEC_COORD_EXT_LAT, Int32Array, 4, E) : new Int32Array(0);
  const extLon = E > 0 ? getColumn(SEC_COORD_EXT_LON, Int32Array, 4, E) : new Int32Array(0);

  // MUNI.nameSpan・予約フラグ・県内ブロック構造（muniStart[48], nonWardEnd[47]）検証
  for (let m = 0; m < M; m++) {
    validateSpan(muni.nameSpan[m]!, pool.length, "MUNI.nameSpan");
    const mf = muni.flags[m]!;
    if ((mf & 0xf0) !== 0) {
      throw new RangeError(`Non-zero reserved MUNI.flags at ${m}: 0x${mf.toString(16)}`);
    }
    const isParent = (mf & 0x01) !== 0;
    const isWard = (mf & 0x02) !== 0;
    const isSpecial = (mf & 0x04) !== 0;
    if ((isParent ? 1 : 0) + (isWard ? 1 : 0) + (isSpecial ? 1 : 0) > 1) {
      throw new RangeError(`Conflicting MUNI.flags role bits at ${m}`);
    }
    if (!isWard && muni.parentMuni[m] !== 0xffff) {
      throw new RangeError(`Non-ward has parentMuni !== 0xFFFF at ${m}`);
    }
    if (!isParent && (muni.wardStart[m] !== 0 || muni.wardCount[m] !== 0)) {
      throw new RangeError(`Non-parent city has wardStart/wardCount at ${m}`);
    }
    if (strictVerify) {
      const lg5 = muni.lgCode5[m]!;
      const pIdx = muni.prefIdx[m]!;
      if (lg5 < 1000 || lg5 > 47999 || Math.floor(lg5 / 1000) !== pIdx + 1) {
        throw new RangeError(`MUNI.lgCode5 ${lg5} does not match prefIdx ${pIdx} at ${m}`);
      }
      const bLat = muni.baseLat[m]!;
      const bLon = muni.baseLon[m]!;
      if (bLat < -MAX_ABS_LAT_Q || bLat > MAX_ABS_LAT_Q || bLon < -MAX_ABS_LON_Q || bLon > MAX_ABS_LON_Q) {
        throw new RangeError(`MUNI base coordinate out of geographic range at ${m} (${bLat}, ${bLon})`);
      }
    }
  }

  if (strictVerify) {
    for (let e = 0; e < E; e++) {
      const ey = extLat[e]!;
      const ex = extLon[e]!;
      if (ey < -MAX_ABS_LAT_Q || ey > MAX_ABS_LAT_Q || ex < -MAX_ABS_LON_Q || ex > MAX_ABS_LON_Q) {
        throw new RangeError(`COORD_EXT coordinate out of geographic range at ${e} (${ey}, ${ex})`);
      }
    }
  }

  const muniStart = new Uint32Array(48);
  const nonWardEnd = new Uint32Array(47);
  let idx = 0;
  for (let p = 0; p < 47; p++) {
    muniStart[p] = idx;
    while (idx < M && muni.prefIdx[idx] === p && (muni.flags[idx]! & 0x02) === 0) {
      idx++;
    }
    nonWardEnd[p] = idx;
    while (idx < M && muni.prefIdx[idx] === p) {
      if ((muni.flags[idx]! & 0x02) === 0) {
        throw new RangeError(`Non-ward placed after ward in pref ${p} at index ${idx}`);
      }
      idx++;
    }
  }
  muniStart[47] = idx;
  if (idx !== M) {
    throw new RangeError(`MUNI.prefIdx is not non-decreasing within 0..46 (stopped at ${idx}/${M})`);
  }

  // 県内行政区範囲の非重複・完全被覆・同一県 parentMuni 整合・各検索ブロック検証
  for (let p = 0; p < 47; p++) {
    const pStart = muniStart[p]!;
    const nwEnd = nonWardEnd[p]!;
    const pEnd = muniStart[p + 1]!;

    validateSearchBlock(pool, muni.keySpan, muni.parentRel, pStart, nwEnd, strictVerify, false);

    const wardBlocks: Array<{ start: number; end: number; parent: number }> = [];
    for (let m = pStart; m < nwEnd; m++) {
      if ((muni.flags[m]! & 0x01) !== 0) {
        const wStart = muni.wardStart[m]!;
        const wCount = muni.wardCount[m]!;
        if (wCount === 0 || wStart < nwEnd || wStart + wCount > pEnd) {
          throw new RangeError(`Invalid ward range for parent city ${m}`);
        }
        wardBlocks.push({ start: wStart, end: wStart + wCount, parent: m });
      }
    }
    wardBlocks.sort((a, b) => a.start - b.start);
    let cursor = nwEnd;
    for (let b = 0; b < wardBlocks.length; b++) {
      const blk = wardBlocks[b]!;
      if (blk.start !== cursor) {
        throw new RangeError(`Gap or overlap in ward blocks of pref ${p}`);
      }
      for (let w = blk.start; w < blk.end; w++) {
        if (muni.parentMuni[w] !== blk.parent) {
          throw new RangeError(`Ward ${w} parentMuni mismatch (expected ${blk.parent})`);
        }
      }
      validateSearchBlock(pool, muni.keySpan, muni.parentRel, blk.start, blk.end, strictVerify, false);
      cursor = blk.end;
    }
    if (cursor !== pEnd) {
      throw new RangeError(`Uncovered ward rows in pref ${p}`);
    }
  }

  // MUNI.oazaStart CSR 単調非減少検証
  if (muni.oazaStart[0] !== 0 || muni.oazaStart[M] !== O) {
    throw new RangeError("Invalid MUNI.oazaStart boundary");
  }
  for (let m = 0; m < M; m++) {
    const s = muni.oazaStart[m]!;
    const e = muni.oazaStart[m + 1]!;
    if (s > e) {
      throw new RangeError(`MUNI.oazaStart not monotonic at ${m}`);
    }
    validateSearchBlock(pool, oaza.keySpan, oaza.parentRel, s, e, strictVerify, true);
  }

  // OAZA 列属性・slotStart CSR 狭義単調増加・先頭スロット 0xFFFF 検証
  if (oaza.slotStart[0] !== 0 || oaza.slotStart[O] !== S) {
    throw new RangeError("Invalid OAZA.slotStart boundary");
  }
  for (let g = 0; g < O; g++) {
    validateSpan(oaza.nameSpan[g]!, pool.length, "OAZA.nameSpan");
    if (oaza.suffixType[g]! > 3) {
      throw new RangeError(`Invalid OAZA.suffixType at ${g}: ${oaza.suffixType[g]}`);
    }
    if ((oaza.flags[g]! & 0xfe) !== 0) {
      throw new RangeError(`Non-zero reserved OAZA.flags at ${g}`);
    }
    const sStart = oaza.slotStart[g]!;
    const sEnd = oaza.slotStart[g + 1]!;
    if (sStart >= sEnd) {
      throw new RangeError(`Empty or non-monotonic OAZA.slotStart at ${g}`);
    }
    if (slot.chomeNum[sStart] !== 0xffff) {
      throw new RangeError(`First slot of OAZA ${g} is not 0xFFFF`);
    }
  }

  // strictVerify 時：SLOT 番号整合性・座標全件・地理範囲検証（単一 O(S) パス）
  if (strictVerify) {
    const seenChome = new Set<number>();
    for (let m = 0; m < M; m++) {
      const bLat = muni.baseLat[m]!;
      const bLon = muni.baseLon[m]!;
      const oStart = muni.oazaStart[m]!;
      const oEnd = muni.oazaStart[m + 1]!;
      for (let g = oStart; g < oEnd; g++) {
        const sStart = oaza.slotStart[g]!;
        const sEnd = oaza.slotStart[g + 1]!;
        if (oaza.suffixType[g]! === 0 && sEnd - sStart > 1) {
          throw new RangeError(`OAZA ${g} with suffixType=0 must have exactly 1 slot`);
        }
        if (sEnd - sStart > 1) {
          seenChome.clear();
          for (let i = sStart + 1; i < sEnd; i++) {
            const ch = slot.chomeNum[i]!;
            if (ch === 0xffff) {
              throw new RangeError(`Non-head slot ${i} has 0xFFFF chomeNum in OAZA ${g}`);
            }
            if (seenChome.has(ch)) {
              throw new RangeError(`Duplicate chomeNum ${ch} in OAZA ${g} at slot ${i}`);
            }
            seenChome.add(ch);
          }
        }
        for (let i = sStart; i < sEnd; i++) {
          const y = slot.dLat[i]!;
          const x = slot.dLon[i]!;
          if (y === -32768) {
            const ext = x & 0xffff;
            if (ext !== 0xffff && ext >= E) {
              throw new RangeError(`SLOT ${i} references out-of-range COORD_EXT index ${ext} (E=${E})`);
            }
          } else if (x === -32768) {
            throw new RangeError(`SLOT ${i} has invalid dLon === -32768 with non-sentinel dLat`);
          } else {
            const absLat = bLat + y;
            const absLon = bLon + x;
            if (
              absLat < -MAX_ABS_LAT_Q ||
              absLat > MAX_ABS_LAT_Q ||
              absLon < -MAX_ABS_LON_Q ||
              absLon > MAX_ABS_LON_Q
            ) {
              throw new RangeError(`SLOT ${i} decoded coordinate out of geographic range (${absLat}, ${absLon})`);
            }
          }
        }
      }
    }
  }

  // 自治体名キャッシュ・非行政区逆引き Map 構築（§5.2-5）
  const muniNames: string[] = new Array<string>(M);
  const nonWardByFirstChar = new Map<number, number[]>();
  for (let m = 0; m < M; m++) {
    muniNames[m] = decodeSpan(pool, muni.nameSpan[m]!);
    if ((muni.flags[m]! & 0x02) === 0) {
      const keyOff = muni.keySpan[m]! & 0x00ff_ffff;
      const firstUnit = pool[keyOff]!;
      let list = nonWardByFirstChar.get(firstUnit);
      if (list === undefined) {
        list = [];
        nonWardByFirstChar.set(firstUnit, list);
      }
      list.push(m);
    }
  }

  const header: JGeoBinHeader = {
    versionMajor,
    versionMinor,
    flags,
    totalBytes,
    coordScale,
    dataDate,
    sectionCount,
    headerSize,
    checksum,
    sourceId,
    prefCount,
    muniCount,
    oazaCount,
    coordCount,
    extCoordCount,
  };

  return {
    header,
    fold: DEFAULT_FOLD,
    pool,
    muni,
    oaza,
    slot,
    coords: {
      baseLat: muni.baseLat,
      baseLon: muni.baseLon,
      dLat: slot.dLat,
      dLon: slot.dLon,
      extLat,
      extLon,
    },
    muniStart,
    nonWardEnd,
    muniNames,
    nonWardByFirstChar,
  };
}
