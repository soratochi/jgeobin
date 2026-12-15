/**
 * §5.4 リファレンス実装（TypeScript・ホットパス）
 * strict: true / noUncheckedIndexedAccess: true 準拠。
 */

export function compareSpan(
  pool: Uint16Array,
  span: number,
  fold: Uint16Array,
  input: string,
  pos: number,
): number {
  const off = span & 0x00ff_ffff;
  const len = span >>> 24;
  const rem = input.length - pos;
  const limit = Math.min(len, rem);
  for (let k = 0; k < limit; k++) {
    const pCh = pool[off + k];
    const fCh = fold[input.charCodeAt(pos + k)];
    if (pCh === undefined || fCh === undefined) {
      throw new RangeError("span or fold");
    }
    const diff = pCh - fCh;
    if (diff !== 0) return diff;
  }
  return len - rem;
}

export function commonPrefixLen(
  pool: Uint16Array,
  span: number,
  fold: Uint16Array,
  input: string,
  pos: number,
): number {
  const off = span & 0x00ff_ffff;
  const limit = Math.min(span >>> 24, input.length - pos);
  let k = 0;
  while (k < limit && pool[off + k] === fold[input.charCodeAt(pos + k)]) k++;
  return k;
}

export function previousPrefix(
  spans: Uint32Array,
  rel: Uint16Array,
  start: number,
  cur: number,
): number {
  const step = rel[cur];
  const curSpan = spans[cur];
  if (step === undefined || curSpan === undefined) {
    throw new RangeError("parentRel");
  }
  if (step === 0) return -1;
  const p = cur - step;
  const pSpan = spans[p];
  if (p < start || !(p < cur) || pSpan === undefined || (pSpan >>> 24) >= (curSpan >>> 24)) {
    throw new RangeError("parentRel");
  }
  return p;
}

export function longestPrefixMatch(
  pool: Uint16Array,
  spans: Uint32Array,
  rel: Uint16Array,
  fold: Uint16Array,
  start: number,
  end: number,
  input: string,
  pos: number,
): number {
  if (!Number.isInteger(pos) || pos < 0 || pos >= input.length) return -1;
  let lo = start;
  let hi = end;
  while (lo < hi) {
    const mid = lo + Math.floor((hi - lo) / 2);
    const midSpan = spans[mid];
    if (midSpan === undefined) throw new RangeError("spans");
    if (compareSpan(pool, midSpan, fold, input, pos) <= 0) lo = mid + 1;
    else hi = mid;
  }
  let cur = lo - 1;
  if (cur < start) return -1;

  let curSpan = spans[cur];
  if (curSpan === undefined) throw new RangeError("spans");
  const lcp = commonPrefixLen(pool, curSpan, fold, input, pos);
  while ((curSpan >>> 24) > lcp) {
    cur = previousPrefix(spans, rel, start, cur);
    if (cur < start) return -1;
    curSpan = spans[cur];
    if (curSpan === undefined) throw new RangeError("spans");
  }
  return cur;
}

export function rangeLo(spans: Uint32Array, start: number, tail: number): number {
  let lo = tail;
  while (lo > start && spans[lo - 1] === spans[tail]) lo--;
  return lo;
}

export function resolveChomeSlot(
  starts: Uint32Array,
  nums: Uint16Array,
  group: number,
  chome: number | null,
): number {
  const start = starts[group];
  const end = starts[group + 1];
  if (start === undefined || end === undefined) {
    throw new RangeError("group");
  }
  if (chome === null) return start;
  if (!Number.isInteger(chome) || chome < 0 || chome > 0xfffd) return -1;
  for (let i = start + 1; i < end; i++) {
    if (nums[i] === chome) return i;
  }
  return -1;
}

export function findNoChomeAreaSlot(
  starts: Uint32Array,
  nums: Uint16Array,
  group: number,
): number {
  const start = starts[group];
  const end = starts[group + 1];
  if (start === undefined || end === undefined) {
    throw new RangeError("group");
  }
  for (let i = start + 1; i < end; i++) {
    if (nums[i] === 0xfffe) return i;
  }
  return -1;
}

export type CoordColumns = {
  baseLat: Int32Array;
  baseLon: Int32Array;
  dLat: Int16Array;
  dLon: Int16Array;
  extLat: Int32Array;
  extLon: Int32Array;
};

export function decodeCoordInto(
  c: CoordColumns,
  muni: number,
  slot: number,
  out: Float64Array,
): boolean {
  let y = c.dLat[slot];
  let x = c.dLon[slot];
  const bLat = c.baseLat[muni];
  const bLon = c.baseLon[muni];
  if (
    y === undefined ||
    x === undefined ||
    bLat === undefined ||
    bLon === undefined ||
    out.length < 2
  ) {
    throw new RangeError("coordinate index or output");
  }
  if (y === -32768) {
    const ext = x & 0xffff;
    if (ext === 0xffff) return false;
    const ey = c.extLat[ext];
    const ex = c.extLon[ext];
    if (ey === undefined || ex === undefined) throw new RangeError("COORD_EXT");
    y = ey;
    x = ex;
  } else {
    if (x === -32768) throw new RangeError("coordinate delta");
    y += bLat;
    x += bLon;
  }
  out[0] = y / 10000;
  out[1] = x / 10000;
  return true;
}

export function decodeSpan(pool: Uint16Array, span: number): string {
  const off = span & 0x00ff_ffff;
  const len = span >>> 24;
  let out = "";
  for (let i = 0; i < len; i++) {
    out += String.fromCharCode(pool[off + i]!);
  }
  return out;
}
