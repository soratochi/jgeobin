import { computeJGeoBinCrc32 } from "../../src/core/crc32.ts";
import { DEFAULT_FOLD, applyFold } from "../../src/core/fold.ts";
import { preprocessLayer1 } from "../../src/core/normalize.ts";

export interface MiniSlot {
  readonly dLat: number;
  readonly dLon: number;
  readonly chomeNum: number;
  readonly machiazaId: number;
}

export interface MiniOaza {
  readonly key: string;
  readonly name: string;
  readonly suffixType: number;
  readonly syntheticPoint?: boolean;
  readonly slots: readonly MiniSlot[];
}

export interface MiniMuni {
  readonly key: string;
  readonly name: string;
  readonly prefIdx: number;
  readonly lgCode5: number;
  readonly baseLat: number;
  readonly baseLon: number;
  readonly flags: number;
  readonly parentMuni?: number;
  readonly wardStart?: number;
  readonly wardCount?: number;
  readonly oazas: readonly MiniOaza[];
}

export interface MiniBuildInput {
  readonly munis: readonly MiniMuni[];
  readonly extCoords?: readonly (readonly [number, number])[];
  readonly extraOptionalSection?: { readonly logicalId: number; readonly bytes: Uint8Array };
}

const align8 = (x: number): number => Math.ceil(x / 8) * 8;

export function buildMiniBinary(spec: MiniBuildInput): Buffer {
  const poolChars: number[] = [];
  const internMap = new Map<string, number>();

  const intern = (raw: string, foldIt: boolean): number => {
    const s = foldIt ? applyFold(preprocessLayer1(raw), DEFAULT_FOLD) : raw;
    const hit = internMap.get(s);
    if (hit !== undefined) return hit;
    const off = poolChars.length;
    for (let i = 0; i < s.length; i++) poolChars.push(s.charCodeAt(i));
    const span = ((s.length << 24) | off) >>> 0;
    internMap.set(s, span);
    return span;
  };

  const M = spec.munis.length;
  const muniKeySpan = new Uint32Array(M);
  const muniNameSpan = new Uint32Array(M);
  const muniOazaStart = new Uint32Array(M + 1);
  const muniBaseLat = new Int32Array(M);
  const muniBaseLon = new Int32Array(M);
  const muniLgCode5 = new Uint16Array(M);
  const muniParentMuni = new Uint16Array(M);
  const muniWardStart = new Uint16Array(M);
  const muniParentRel = new Uint16Array(M);
  const muniPrefIdx = new Uint8Array(M);
  const muniWardCount = new Uint8Array(M);
  const muniFlags = new Uint8Array(M);

  const oazaKeyList: number[] = [];
  const oazaNameList: number[] = [];
  const oazaSlotStartList: number[] = [];
  const oazaParentRelList: number[] = [];
  const oazaSuffixList: number[] = [];
  const oazaFlagsList: number[] = [];

  const slotDLatList: number[] = [];
  const slotDLonList: number[] = [];
  const slotChomeList: number[] = [];
  const slotIdList: number[] = [];

  const decodeLocal = (span: number): string => {
    const off = span & 0x00ff_ffff;
    const len = span >>> 24;
    let s = "";
    for (let i = 0; i < len; i++) s += String.fromCharCode(poolChars[off + i]!);
    return s;
  };

  for (let m = 0; m < M; m++) {
    const mu = spec.munis[m]!;
    muniKeySpan[m] = intern(mu.key, true);
    muniNameSpan[m] = intern(mu.name, false);
    muniOazaStart[m] = oazaKeyList.length;
    muniBaseLat[m] = mu.baseLat;
    muniBaseLon[m] = mu.baseLon;
    muniLgCode5[m] = mu.lgCode5;
    muniParentMuni[m] = mu.parentMuni ?? 0xffff;
    muniWardStart[m] = mu.wardStart ?? 0;
    muniParentRel[m] = 0;
    muniPrefIdx[m] = mu.prefIdx;
    muniWardCount[m] = mu.wardCount ?? 0;
    muniFlags[m] = mu.flags;

    const blockStart = oazaKeyList.length;
    for (const o of mu.oazas) {
      oazaKeyList.push(intern(o.key, true));
      oazaNameList.push(intern(o.name, false));
      oazaSlotStartList.push(slotDLatList.length);
      oazaParentRelList.push(0);
      oazaSuffixList.push(o.suffixType);
      oazaFlagsList.push(o.syntheticPoint ? 1 : 0);
      for (const sl of o.slots) {
        slotDLatList.push(sl.dLat);
        slotDLonList.push(sl.dLon);
        slotChomeList.push(sl.chomeNum);
        slotIdList.push(sl.machiazaId);
      }
    }
    const blockEnd = oazaKeyList.length;
    for (let i = blockStart; i < blockEnd; i++) {
      const strI = decodeLocal(oazaKeyList[i]!);
      let bestP = -1;
      let bestLen = 0;
      for (let p = blockStart; p < i; p++) {
        const strP = decodeLocal(oazaKeyList[p]!);
        if (strP.length < strI.length && strI.startsWith(strP) && strP.length >= bestLen) {
          bestLen = strP.length;
          bestP = p;
        }
      }
      oazaParentRelList[i] = bestP >= 0 ? i - bestP : 0;
    }
  }
  muniOazaStart[M] = oazaKeyList.length;

  const O = oazaKeyList.length;
  const S = slotDLatList.length;
  const extCoords = spec.extCoords ?? [];
  const E = extCoords.length;

  const strPool = Uint16Array.from(poolChars);
  const oazaKeySpan = Uint32Array.from(oazaKeyList);
  const oazaNameSpan = Uint32Array.from(oazaNameList);
  const oazaSlotStart = new Uint32Array(O + 1);
  for (let i = 0; i < O; i++) oazaSlotStart[i] = oazaSlotStartList[i]!;
  oazaSlotStart[O] = S;
  const oazaParentRel = Uint16Array.from(oazaParentRelList);
  const oazaSuffixType = Uint8Array.from(oazaSuffixList);
  const oazaFlags = Uint8Array.from(oazaFlagsList);

  const slotDLat = Int16Array.from(slotDLatList);
  const slotDLon = Int16Array.from(slotDLonList);
  const slotChomeNum = Uint16Array.from(slotChomeList);
  const slotMachiazaId = Uint32Array.from(slotIdList);

  const extLat = Int32Array.from(extCoords.map((p) => p[0]));
  const extLon = Int32Array.from(extCoords.map((p) => p[1]));

  const sections: Array<[number, boolean, ArrayBufferView & { length: number }]> = [
    [0x000100, true, strPool],
    [0x000200, true, muniKeySpan],
    [0x000201, true, muniNameSpan],
    [0x000202, true, muniOazaStart],
    [0x000203, true, muniBaseLat],
    [0x000204, true, muniBaseLon],
    [0x000205, true, muniLgCode5],
    [0x000206, true, muniParentMuni],
    [0x000207, true, muniWardStart],
    [0x000208, true, muniParentRel],
    [0x000209, true, muniPrefIdx],
    [0x00020a, true, muniWardCount],
    [0x00020b, true, muniFlags],
    [0x000300, true, oazaKeySpan],
    [0x000301, true, oazaNameSpan],
    [0x000302, true, oazaSlotStart],
    [0x000303, true, oazaParentRel],
    [0x000304, true, oazaSuffixType],
    [0x000305, true, oazaFlags],
    [0x000400, true, slotDLat],
    [0x000401, true, slotDLon],
    [0x000402, true, slotChomeNum],
    [0x000403, true, slotMachiazaId],
  ];
  if (E > 0) {
    sections.push([0x000500, true, extLat], [0x000501, true, extLon]);
  }
  if (spec.extraOptionalSection) {
    sections.push([spec.extraOptionalSection.logicalId, false, spec.extraOptionalSection.bytes]);
  }

  let cursor = align8(64 + 16 * sections.length);
  const layout = sections.map(([logicalId, req, arr]) => {
    const id = (((req ? 0x8000_0000 : 0) | logicalId) >>> 0);
    const byteOffset = cursor;
    const byteLength = arr.byteLength;
    const elemCount = arr.length;
    cursor += align8(byteLength);
    return { id, byteOffset, byteLength, elemCount, arr };
  });

  const totalBytes = cursor;
  const buf = Buffer.alloc(totalBytes);
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);

  dv.setUint32(0x00, 0x4a47454f, false);
  dv.setUint16(0x04, 1, true);
  dv.setUint16(0x06, 0, true);
  dv.setUint32(0x08, (E > 0 ? 0x08 : 0x00) | 0x04, true); // bit2=CRC valid
  dv.setUint32(0x0c, totalBytes, true);
  dv.setUint32(0x10, 10000, true);
  dv.setUint32(0x14, 20261214, true);
  dv.setUint16(0x18, layout.length, true);
  dv.setUint16(0x1a, 64, true);
  dv.setUint32(0x1c, 0, true);
  dv.setUint32(0x20, 1, true);
  dv.setUint32(0x24, 47, true);
  dv.setUint32(0x28, M, true);
  dv.setUint32(0x2c, O, true);
  dv.setUint32(0x30, S, true);
  dv.setUint32(0x34, E, true);

  for (let i = 0; i < layout.length; i++) {
    const sec = layout[i]!;
    const off = 0x40 + i * 16;
    dv.setUint32(off + 0x00, sec.id, true);
    dv.setUint32(off + 0x04, sec.byteOffset, true);
    dv.setUint32(off + 0x08, sec.byteLength, true);
    dv.setUint32(off + 0x0c, sec.elemCount, true);
    buf.set(
      new Uint8Array(sec.arr.buffer, sec.arr.byteOffset, sec.arr.byteLength),
      sec.byteOffset,
    );
  }

  const crc = computeJGeoBinCrc32(buf);
  dv.setUint32(0x1c, crc, true);
  return buf;
}
