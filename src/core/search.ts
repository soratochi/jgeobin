import { formatChomeLabel, parseChomeToken } from "./chome-parser.ts";
import {
  commonPrefixLen,
  decodeCoordInto,
  decodeSpan,
  findNoChomeAreaSlot,
  longestPrefixMatch,
  previousPrefix,
  rangeLo,
  resolveChomeSlot,
} from "./hotpath.ts";
import { type JGeoBinDatabase, loadJGeoBin } from "./loader.ts";
import { preprocessLayer1 } from "./normalize.ts";
import { PREF_NAMES, formatLgCode6, matchPrefecture } from "./pref.ts";
import type { GeocodeCandidate, GeocodeResult, MatchLevel } from "./types.ts";

const LEVEL_RANK: Readonly<Record<MatchLevel, number>> = {
  none: 0,
  pref: 1,
  muni: 2,
  ward: 3,
  oaza: 4,
  chome: 5,
};

export function endsWithChomeSuffix(pool: Uint16Array, span: number): boolean {
  const len = span >>> 24;
  if (len < 2) return false;
  const off = span & 0x00ff_ffff;
  const last = pool[off + len - 1]!;
  // '目' (0x76EE) preceded by '丁' (0x4E01) -> "丁目"
  if (last === 0x76ee && pool[off + len - 2] === 0x4e01) return true;
  // '割' (0x5272) preceded by '地' (0x5730) -> "地割"
  if (last === 0x5272 && pool[off + len - 2] === 0x5730) return true;
  // '丁' (0x4E01)
  if (last === 0x4e01) return true;
  return false;
}

export function isOrphanedSuffix(rem: string): boolean {
  if (rem.length === 0) return false;
  if (
    rem.startsWith("丁目") ||
    rem.startsWith("地割") ||
    rem.startsWith("番地") ||
    rem.startsWith("番") ||
    rem.startsWith("号")
  ) {
    return true;
  }
  if (rem.startsWith("丁")) {
    if (rem.length === 1) return true;
    const c = rem.charCodeAt(1);
    if (c <= 0x20 || c === 0x3000) return true; // 空白
    if (c >= 0x30 && c <= 0x39) return true; // ASCII 数字
    if (
      c === 0x2d ||
      c === 0x30fc ||
      c === 0xff0d ||
      c === 0x2212 ||
      c === 0x2010 ||
      c === 0x2015 ||
      c === 0x2014 ||
      c === 0x2013 ||
      c === 0x2012 ||
      c === 0x2500
    ) {
      return true;
    }
  }
  return false;
}

function minRestLength(candidates: readonly GeocodeCandidate[]): number {
  let min = Infinity;
  for (let i = 0; i < candidates.length; i++) {
    const len = candidates[i]!.rest.length;
    if (len < min) min = len;
  }
  return min;
}

function isDisallowedCountyChar(c: number): boolean {
  // ASCII 数字・ハイフン・空白・記号を禁止（番地・ビル名中の「郡」への誤ワープ防止）
  if (c <= 0x20 || c === 0x3000) return true;
  if (c >= 0x21 && c <= 0x7e) return true;
  if (c >= 0xff01 && c <= 0xff0f) return true;
  if (c >= 0xff10 && c <= 0xff19) return true;
  return false;
}

function makeNoneResult(rest: string): GeocodeResult {
  return {
    matchLevel: "none",
    pref: null,
    muni: null,
    ward: null,
    oaza: null,
    chome: null,
    lgCode: null,
    machiazaId: null,
    lat: null,
    lon: null,
    syntheticPoint: false,
    rest,
    ambiguous: false,
    candidates: [],
  };
}

function finalizeResult(candidates: GeocodeCandidate[], fallbackRest: string): GeocodeResult {
  if (candidates.length === 0) {
    return makeNoneResult(fallbackRest);
  }
  const first = candidates[0]!;
  return {
    matchLevel: first.matchLevel,
    pref: first.pref,
    muni: first.muni,
    ward: first.ward,
    oaza: first.oaza,
    chome: first.chome,
    lgCode: first.lgCode,
    machiazaId: first.machiazaId,
    lat: first.lat,
    lon: first.lon,
    syntheticPoint: first.syntheticPoint,
    rest: first.rest,
    ambiguous: candidates.length > 1,
    candidates,
  };
}

function selectBestCandidates(candidates: GeocodeCandidate[]): GeocodeCandidate[] {
  if (candidates.length <= 1) return candidates;
  let bestRank = -1;
  let bestRestLen = Infinity;
  for (let i = 0; i < candidates.length; i++) {
    const c = candidates[i]!;
    const rank = LEVEL_RANK[c.matchLevel];
    const restLen = c.rest.length;
    if (rank > bestRank || (rank === bestRank && restLen < bestRestLen)) {
      bestRank = rank;
      bestRestLen = restLen;
    }
  }
  const out: GeocodeCandidate[] = [];
  for (let i = 0; i < candidates.length; i++) {
    const c = candidates[i]!;
    if (LEVEL_RANK[c.matchLevel] === bestRank && c.rest.length === bestRestLen) {
      out.push(c);
    }
  }
  return out;
}

export class JGeoBinGeocoder {
  readonly db: JGeoBinDatabase;
  private readonly coordScratch = new Float64Array(2);

  constructor(db: JGeoBinDatabase) {
    this.db = db;
  }

  geocode(address: string): GeocodeResult {
    const trimmed = address.trim();
    if (trimmed.length === 0) return makeNoneResult("");
    const input = preprocessLayer1(trimmed);

    const prefIdx = matchPrefecture(input, 0, this.db.fold);
    if (prefIdx >= 0) {
      const prefName = PREF_NAMES[prefIdx]!;
      const posAfterPref = prefName.length;
      const candidates = this.resolveWithinPref(prefIdx, input, posAfterPref);
      return finalizeResult(candidates, input);
    }

    // §5.2-5: 県名省略時の自治体解決（非行政区のみの先頭コード単位逆引き Map）
    const firstFolded = this.db.fold[input.charCodeAt(0)]!;
    const muniList = this.db.nonWardByFirstChar.get(firstFolded);
    if (muniList === undefined || muniList.length === 0) {
      return makeNoneResult(input);
    }

    const collected: GeocodeCandidate[] = [];
    for (let i = 0; i < muniList.length; i++) {
      const m = muniList[i]!;
      const keySpan = this.db.muni.keySpan[m]!;
      const keyLen = keySpan >>> 24;
      if (commonPrefixLen(this.db.pool, keySpan, this.db.fold, input, 0) !== keyLen) {
        continue;
      }
      const hits = this.resolveFromNonWardMuni(m, input, keyLen);
      for (let h = 0; h < hits.length; h++) {
        collected.push(hits[h]!);
      }
    }

    const best = selectBestCandidates(collected);
    return finalizeResult(best, input);
  }

  private resolveWithinPref(
    prefIdx: number,
    input: string,
    pos: number,
  ): GeocodeCandidate[] {
    const prefName = PREF_NAMES[prefIdx]!;
    const nwStart = this.db.muniStart[prefIdx]!;
    const nwEnd = this.db.nonWardEnd[prefIdx]!;

    let muniIdx = -1;
    let muniStartPos = pos;

    if (pos < input.length && nwStart < nwEnd) {
      muniIdx = longestPrefixMatch(
        this.db.pool,
        this.db.muni.keySpan,
        this.db.muni.parentRel,
        this.db.fold,
        nwStart,
        nwEnd,
        input,
        pos,
      );

      // §5.2-3: 未一致時のみ最大 8 UTF-16 単位以内の郡名スキップ
      if (muniIdx < 0) {
        const skipped = this.tryCountySkip(nwStart, nwEnd, input, pos);
        if (skipped !== null) {
          muniIdx = skipped.muniIdx;
          muniStartPos = skipped.afterCountyPos;
        }
      }
    }

    if (muniIdx < 0) {
      return [
        {
          matchLevel: "pref",
          pref: prefName,
          muni: null,
          ward: null,
          oaza: null,
          chome: null,
          lgCode: null,
          machiazaId: null,
          lat: null,
          lon: null,
          syntheticPoint: false,
          rest: input.slice(pos),
        },
      ];
    }

    const keyLen = this.db.muni.keySpan[muniIdx]! >>> 24;
    return this.resolveFromNonWardMuni(muniIdx, input, muniStartPos + keyLen);
  }

  private tryCountySkip(
    nwStart: number,
    nwEnd: number,
    input: string,
    pos: number,
  ): { readonly muniIdx: number; readonly afterCountyPos: number } | null {
    // offset = 1..7 の範囲で最初の '郡' を探索（郡名本体 1..7 単位 + '郡' 1 単位 = 最大 8 単位）
    const maxOffset = Math.min(7, input.length - pos - 1);
    let gunPos = -1;
    for (let off = 1; off <= maxOffset; off++) {
      const c = input.charCodeAt(pos + off);
      if (c === 0x90e1 /* 郡 */) {
        gunPos = pos + off;
        break;
      }
      if (isDisallowedCountyChar(c)) {
        return null;
      }
    }
    if (gunPos < 0) return null;
    // 先頭文字（off = 0）も禁止文字チェック
    if (isDisallowedCountyChar(input.charCodeAt(pos))) return null;

    const afterCountyPos = gunPos + 1;
    if (afterCountyPos >= input.length) return null;

    const cand = longestPrefixMatch(
      this.db.pool,
      this.db.muni.keySpan,
      this.db.muni.parentRel,
      this.db.fold,
      nwStart,
      nwEnd,
      input,
      afterCountyPos,
    );
    if (cand < 0) return null;

    // 受理条件：一致自治体が町村（表示名末尾が '町' または '村'）であること
    const name = this.db.muniNames[cand]!;
    if (!name.endsWith("町") && !name.endsWith("村")) {
      return null;
    }
    return { muniIdx: cand, afterCountyPos };
  }

  private resolveFromNonWardMuni(
    muniIdx: number,
    input: string,
    pos: number,
  ): GeocodeCandidate[] {
    const flags = this.db.muni.flags[muniIdx]!;
    const isParentCity = (flags & 0x01) !== 0;
    const wardCount = this.db.muni.wardCount[muniIdx]!;

    if (isParentCity && wardCount > 0) {
      const wStart = this.db.muni.wardStart[muniIdx]!;
      const wEnd = wStart + wardCount;

      if (pos < input.length) {
        const wardIdx = longestPrefixMatch(
          this.db.pool,
          this.db.muni.keySpan,
          this.db.muni.parentRel,
          this.db.fold,
          wStart,
          wEnd,
          input,
          pos,
        );
        if (wardIdx >= 0) {
          const wLen = this.db.muni.keySpan[wardIdx]! >>> 24;
          const oazaHits = this.resolveOazaInMuni(wardIdx, muniIdx, input, pos + wLen);
          if (oazaHits.length > 0) return oazaHits;
          return [this.buildMuniCandidate(wardIdx, muniIdx, "ward", input.slice(pos + wLen))];
        }

        // §5.2-4: 政令市の区省略横断探索
        const crossHits: GeocodeCandidate[] = [];
        for (let w = wStart; w < wEnd; w++) {
          const hits = this.resolveOazaInMuni(w, muniIdx, input, pos);
          for (let h = 0; h < hits.length; h++) {
            crossHits.push(hits[h]!);
          }
        }
        if (crossHits.length > 0) {
          return selectBestCandidates(crossHits);
        }
      }

      return [this.buildMuniCandidate(muniIdx, -1, "muni", input.slice(pos))];
    }

    // 一般市区町村・特別区
    if (pos < input.length) {
      const oazaHits = this.resolveOazaInMuni(muniIdx, -1, input, pos);
      if (oazaHits.length > 0) return oazaHits;
    }
    return [this.buildMuniCandidate(muniIdx, -1, "muni", input.slice(pos))];
  }

  private resolveOazaInMuni(
    muniIdx: number,
    parentMuniIdx: number,
    input: string,
    pos: number,
  ): GeocodeCandidate[] {
    const start = this.db.muni.oazaStart[muniIdx]!;
    const end = this.db.muni.oazaStart[muniIdx + 1]!;
    if (start >= end || pos >= input.length) return [];

    // まず現在位置で照合
    const direct = this.matchOazaRange(muniIdx, parentMuniIdx, start, end, input, pos);

    // 入力が「大字」「字」接頭辞で始まる場合はスキップ後も評価して消費文字数が長い方を採用
    let skipPos = -1;
    if (input.startsWith("大字", pos) && pos + 2 < input.length) {
      skipPos = pos + 2;
    } else if (input.startsWith("字", pos) && pos + 1 < input.length) {
      skipPos = pos + 1;
    }
    if (skipPos < 0) return direct;

    const skipped = this.matchOazaRange(muniIdx, parentMuniIdx, start, end, input, skipPos);
    if (direct.length === 0) return skipped;
    if (skipped.length === 0) return direct;

    // 消費文字数が長い（rest が短い）候補を採用（同率はスキップ前を優先）
    return minRestLength(skipped) < minRestLength(direct) ? skipped : direct;
  }

  private matchOazaRange(
    muniIdx: number,
    parentMuniIdx: number,
    start: number,
    end: number,
    input: string,
    pos: number,
  ): GeocodeCandidate[] {
    let tail = longestPrefixMatch(
      this.db.pool,
      this.db.oaza.keySpan,
      this.db.oaza.parentRel,
      this.db.fold,
      start,
      end,
      input,
      pos,
    );

    let orphanFallback: GeocodeCandidate[] | null = null;

    while (tail >= start) {
      const lo = rangeLo(this.db.oaza.keySpan, start, tail);
      const keyLen = this.db.oaza.keySpan[tail]! >>> 24;
      const rem = input.slice(pos + keyLen);
      const token = parseChomeToken(rem);

      const groupHits: GeocodeCandidate[] = [];
      const groupOrphans: GeocodeCandidate[] = [];
      const groupBanchiFallbacks: GeocodeCandidate[] = [];
      let hasExplicitNoChomeSlot = false;
      for (let g = lo; g <= tail; g++) {
        if (
          this.verifyOazaCandidate(
            muniIdx,
            parentMuniIdx,
            g,
            rem,
            token,
            groupHits,
            groupOrphans,
            groupBanchiFallbacks,
          )
        ) {
          hasExplicitNoChomeSlot = true;
        }
      }

      if (!hasExplicitNoChomeSlot && groupBanchiFallbacks.length > 0) {
        for (let b = 0; b < groupBanchiFallbacks.length; b++) {
          groupHits.push(groupBanchiFallbacks[b]!);
        }
      }

      // M1: 明示丁目トークンが chome として一致した場合、同一 keySpan 内の suffixType=0（未消費）候補を除外する
      // ※ X-Y ハイフン省略（0xFFFE 併記）および endsWithChomeSuffix 併記には適用しない
      if (token.kind === "explicit" && groupHits.some((c) => c.matchLevel === "chome")) {
        let write = 0;
        for (let h = 0; h < groupHits.length; h++) {
          const cand = groupHits[h]!;
          if (cand.matchLevel === "chome") {
            groupHits[write++] = cand;
          }
        }
        groupHits.length = write;
      }

      if (groupHits.length > 0) {
        // 原典 ABR に "中宿1丁目"(oaza) と "中宿"+"1丁目"(chome) が並存するケース:
        // OAZA キー末尾が 丁目/地割/丁 で一致した場合、真接頭辞に同消費長の chome 一致がないか確認し、あれば両方返す
        if (endsWithChomeSuffix(this.db.pool, this.db.oaza.keySpan[tail]!)) {
          const baseRestLen = minRestLength(groupHits);
          const chomeHits: GeocodeCandidate[] = [];
          let pTail = previousPrefix(this.db.oaza.keySpan, this.db.oaza.parentRel, start, tail);
          while (pTail >= start) {
            const pLo = rangeLo(this.db.oaza.keySpan, start, pTail);
            const pKeyLen = this.db.oaza.keySpan[pTail]! >>> 24;
            const pRem = input.slice(pos + pKeyLen);
            const pToken = parseChomeToken(pRem);
            const pHits: GeocodeCandidate[] = [];
            const pOrphans: GeocodeCandidate[] = [];
            const pBanchiFallbacks: GeocodeCandidate[] = [];
            for (let g = pLo; g <= pTail; g++) {
              this.verifyOazaCandidate(
                muniIdx,
                parentMuniIdx,
                g,
                pRem,
                pToken,
                pHits,
                pOrphans,
                pBanchiFallbacks,
              );
            }
            for (let h = 0; h < pHits.length; h++) {
              const cand = pHits[h]!;
              if (cand.matchLevel === "chome" && cand.rest.length === baseRestLen) {
                chomeHits.push(cand);
              }
            }
            if (chomeHits.length > 0) break;
            pTail = previousPrefix(this.db.oaza.keySpan, this.db.oaza.parentRel, start, pTail);
          }
          if (chomeHits.length > 0) {
            return [...chomeHits, ...groupHits];
          }
        }
        return groupHits;
      }
      if (orphanFallback === null && groupOrphans.length > 0) {
        orphanFallback = groupOrphans;
      }

      tail = previousPrefix(this.db.oaza.keySpan, this.db.oaza.parentRel, start, tail);
    }

    return orphanFallback ?? [];
  }

  private verifyOazaCandidate(
    muniIdx: number,
    parentMuniIdx: number,
    group: number,
    rem: string,
    token: ReturnType<typeof parseChomeToken>,
    out: GeocodeCandidate[],
    orphanOut: GeocodeCandidate[],
    banchiFallbackOut: GeocodeCandidate[],
  ): boolean {
    const suffixType = this.db.oaza.suffixType[group]!;
    const slotStart = this.db.oaza.slotStart[group]!;

    // suffixType === 0: 番号トークン消費を行わず先頭 0xFFFF で確定
    // ただし残余文字列先頭が孤立接尾辞なら一旦検証失敗としバックトラックへ進める（全滅時のみフォールバック）
    if (suffixType === 0) {
      const cand = this.buildSlotCandidate(
        muniIdx,
        parentMuniIdx,
        group,
        slotStart,
        "oaza",
        null,
        rem,
      );
      if (isOrphanedSuffix(rem)) {
        orphanOut.push(cand);
      } else {
        out.push(cand);
      }
      return false;
    }

    // suffixType !== 0 (1:丁目, 2:丁, 3:地割)
    switch (token.kind) {
      case "empty": {
        out.push(this.buildSlotCandidate(muniIdx, parentMuniIdx, group, slotStart, "oaza", null, ""));
        return false;
      }
      case "explicit": {
        if (token.suffixType !== suffixType) return false;
        const slotIdx = resolveChomeSlot(
          this.db.oaza.slotStart,
          this.db.slot.chomeNum,
          group,
          token.num,
        );
        if (slotIdx < 0) return false; // 明示番号不一致時は代表点へフォールバックしない
        out.push(
          this.buildSlotCandidate(
            muniIdx,
            parentMuniIdx,
            group,
            slotIdx,
            "chome",
            formatChomeLabel(suffixType, token.num),
            rem.slice(token.consumedLen),
          ),
        );
        return false;
      }
      case "banchi": {
        const noChomeSlot = findNoChomeAreaSlot(
          this.db.oaza.slotStart,
          this.db.slot.chomeNum,
          group,
        );
        if (noChomeSlot >= 0) {
          out.push(
            this.buildSlotCandidate(muniIdx, parentMuniIdx, group, noChomeSlot, "oaza", null, rem),
          );
          return true;
        }
        // R3: 同一 keySpan 内に実在する 0xFFFE がある場合は合成代表点 (0xFFFF) を混入させないよう退避する
        banchiFallbackOut.push(
          this.buildSlotCandidate(muniIdx, parentMuniIdx, group, slotStart, "oaza", null, rem),
        );
        return false;
      }
      case "hyphen": {
        const chomeSlot = resolveChomeSlot(
          this.db.oaza.slotStart,
          this.db.slot.chomeNum,
          group,
          token.num,
        );
        const noChomeSlot = findNoChomeAreaSlot(
          this.db.oaza.slotStart,
          this.db.slot.chomeNum,
          group,
        );
        if (chomeSlot >= 0) {
          out.push(
            this.buildSlotCandidate(
              muniIdx,
              parentMuniIdx,
              group,
              chomeSlot,
              "chome",
              formatChomeLabel(suffixType, token.num),
              rem.slice(token.afterHyphenPos),
            ),
          );
        }
        if (noChomeSlot >= 0) {
          out.push(
            this.buildSlotCandidate(muniIdx, parentMuniIdx, group, noChomeSlot, "oaza", null, rem),
          );
        }
        return false;
      }
      case "other": {
        out.push(this.buildSlotCandidate(muniIdx, parentMuniIdx, group, slotStart, "oaza", null, rem));
        return false;
      }
    }
  }

  private buildMuniCandidate(
    muniIdx: number,
    parentMuniIdx: number,
    level: "muni" | "ward",
    rest: string,
  ): GeocodeCandidate {
    const prefIdx = this.db.muni.prefIdx[muniIdx]!;
    const pref = PREF_NAMES[prefIdx]!;
    const missingCoord = (this.db.muni.flags[muniIdx]! & 0x08) !== 0;
    const lat = missingCoord ? null : this.db.muni.baseLat[muniIdx]! / 10000;
    const lon = missingCoord ? null : this.db.muni.baseLon[muniIdx]! / 10000;

    return {
      matchLevel: level,
      pref,
      muni: parentMuniIdx >= 0 ? this.db.muniNames[parentMuniIdx]! : this.db.muniNames[muniIdx]!,
      ward: parentMuniIdx >= 0 ? this.db.muniNames[muniIdx]! : null,
      oaza: null,
      chome: null,
      lgCode: formatLgCode6(this.db.muni.lgCode5[muniIdx]!),
      machiazaId: null,
      lat,
      lon,
      syntheticPoint: false,
      rest,
    };
  }

  private buildSlotCandidate(
    muniIdx: number,
    parentMuniIdx: number,
    group: number,
    slotIdx: number,
    level: "oaza" | "chome",
    chomeLabel: string | null,
    rest: string,
  ): GeocodeCandidate {
    const prefIdx = this.db.muni.prefIdx[muniIdx]!;
    const pref = PREF_NAMES[prefIdx]!;
    const isSyntheticHead =
      slotIdx === this.db.oaza.slotStart[group]! && (this.db.oaza.flags[group]! & 0x01) !== 0;
    const rawMachiazaId = this.db.slot.machiazaId[slotIdx]!;
    const machiazaId = isSyntheticHead || rawMachiazaId === 0 ? null : rawMachiazaId;

    const hasCoord = decodeCoordInto(this.db.coords, muniIdx, slotIdx, this.coordScratch);
    const lat = hasCoord ? this.coordScratch[0]! : null;
    const lon = hasCoord ? this.coordScratch[1]! : null;

    return {
      matchLevel: level,
      pref,
      muni: parentMuniIdx >= 0 ? this.db.muniNames[parentMuniIdx]! : this.db.muniNames[muniIdx]!,
      ward: parentMuniIdx >= 0 ? this.db.muniNames[muniIdx]! : null,
      oaza: decodeSpan(this.db.pool, this.db.oaza.nameSpan[group]!),
      chome: chomeLabel,
      lgCode: formatLgCode6(this.db.muni.lgCode5[muniIdx]!),
      machiazaId,
      lat,
      lon,
      syntheticPoint: isSyntheticHead,
      rest,
    };
  }
}

export function createGeocoder(
  input: ArrayBuffer | ArrayBufferView,
  options?: Parameters<typeof loadJGeoBin>[1],
): JGeoBinGeocoder;
export function createGeocoder(db: JGeoBinDatabase): JGeoBinGeocoder;
export function createGeocoder(
  inputOrDb: ArrayBuffer | ArrayBufferView | JGeoBinDatabase,
  options?: Parameters<typeof loadJGeoBin>[1],
): JGeoBinGeocoder {
  if (inputOrDb instanceof ArrayBuffer || ArrayBuffer.isView(inputOrDb)) {
    return new JGeoBinGeocoder(loadJGeoBin(inputOrDb, options));
  }
  return new JGeoBinGeocoder(inputOrDb);
}
