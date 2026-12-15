#!/usr/bin/env node
/**
 * JGeoBin v1.0 — デジタル庁 アドレス・ベース・レジストリ（ABR）実データ監査スクリプト
 *
 * 実行例:
 *   node --experimental-strip-types scripts/audit-abr.ts
 *   node --experimental-strip-types scripts/audit-abr.ts --input ./data/raw --output ./docs/abr-audit-report.md
 */

import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";

// ============================================================================
// 1. CSV ヘッダマッピング定義（日本語・英語・将来変更を1箇所に集約）
// ============================================================================

const CSV_COLUMN_ALIASES = {
  town: {
    lgCode: ["lg_code", "全国地方公共団体コード"],
    machiazaId: ["machiaza_id", "町字ID", "町字id"],
    machiazaType: ["machiaza_type", "町字区分コード"],
    pref: ["pref", "都道府県名"],
    county: ["county", "郡名"],
    city: ["city", "市区町村名"],
    ward: ["ward", "政令市区名", "行政区名"],
    oazaCho: ["oaza_cho", "大字・町名", "大字町名"],
    chome: ["chome", "丁目名"],
    chomeNumber: ["chome_number", "丁目番号", "丁目名数字"],
    koaza: ["koaza", "小字名"],
    rsdtAddrFlg: ["rsdt_addr_flg", "住居表示フラグ"],
    statusFlg: ["status_flg", "状態フラグ"],
    abltDate: ["ablt_date", "廃止日"],
    oazaChoAkaFlg: ["oaza_cho_aka_flg", "大字・町名通称フラグ"],
    koazaAkaCode: ["koaza_aka_code", "小字通称コード"],
    remarks: ["remarks", "備考"],
  },
  pos: {
    lgCode: ["lg_code", "全国地方公共団体コード"],
    machiazaId: ["machiaza_id", "町字ID", "町字id"],
    rsdtAddrFlg: ["rsdt_addr_flg", "住居表示フラグ"],
    repLon: ["rep_lon", "代表点経度"],
    repLat: ["rep_lat", "代表点緯度"],
    repSrid: ["rep_srid", "代表点座標参照系"],
  },
} as const;

type TownField = keyof typeof CSV_COLUMN_ALIASES.town;
type PosField = keyof typeof CSV_COLUMN_ALIASES.pos;

// 北方領土 6 村の JIS X 0402 上位5桁コード
const NORTHERN_TERRITORIES_LG5 = new Set<number>([1695, 1696, 1697, 1698, 1699, 1700]);

// ============================================================================
// 2. ゼロ依存 ZIP パーサ（Store / Deflate 対応）
// ============================================================================

interface ZipCsvEntry {
  readonly entryName: string;
  readonly content: string;
}

function readCsvEntriesFromZip(zipPath: string): ZipCsvEntry[] {
  const buf = fs.readFileSync(zipPath);
  const len = buf.byteLength;
  if (len < 22) {
    throw new Error(`ZIP ファイルが短すぎます: ${zipPath}`);
  }

  // End of Central Directory (0x06054b50) を末尾から探索
  const searchStart = Math.max(0, len - 65557);
  let eocdOffset = -1;
  for (let i = len - 22; i >= searchStart; i--) {
    if (
      buf[i] === 0x50 &&
      buf[i + 1] === 0x4b &&
      buf[i + 2] === 0x05 &&
      buf[i + 3] === 0x06
    ) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) {
    throw new Error(`ZIP EOCD が見つかりません: ${zipPath}`);
  }

  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const cdEntryCount = dv.getUint16(eocdOffset + 10, true);
  const cdOffset = dv.getUint32(eocdOffset + 16, true);

  const results: ZipCsvEntry[] = [];
  let ptr = cdOffset;
  for (let e = 0; e < cdEntryCount; e++) {
    if (ptr + 46 > len || dv.getUint32(ptr, true) !== 0x02014b50) {
      throw new Error(`ZIP Central Directory が不正です: ${zipPath}`);
    }
    const method = dv.getUint16(ptr + 10, true);
    const compSize = dv.getUint32(ptr + 20, true);
    const nameLen = dv.getUint16(ptr + 28, true);
    const extraLen = dv.getUint16(ptr + 30, true);
    const commentLen = dv.getUint16(ptr + 32, true);
    const localHeaderOffset = dv.getUint32(ptr + 42, true);

    const entryName = buf.subarray(ptr + 46, ptr + 46 + nameLen).toString("utf8");
    ptr += 46 + nameLen + extraLen + commentLen;

    if (!entryName.toLowerCase().endsWith(".csv") || entryName.startsWith("__MACOSX/")) {
      continue;
    }
    if (localHeaderOffset + 30 > len || dv.getUint32(localHeaderOffset, true) !== 0x04034b50) {
      throw new Error(`ZIP Local File Header が不正です: ${zipPath} (${entryName})`);
    }
    const lNameLen = dv.getUint16(localHeaderOffset + 26, true);
    const lExtraLen = dv.getUint16(localHeaderOffset + 28, true);
    const dataStart = localHeaderOffset + 30 + lNameLen + lExtraLen;
    const compSlice = buf.subarray(dataStart, dataStart + compSize);

    let rawBytes: Buffer;
    if (method === 0) {
      rawBytes = compSlice;
    } else if (method === 8) {
      rawBytes = zlib.inflateRawSync(compSlice);
    } else {
      throw new Error(`未対応の ZIP 圧縮方式 (${method}): ${zipPath} (${entryName})`);
    }
    results.push({ entryName, content: rawBytes.toString("utf8") });
  }
  return results;
}

// ============================================================================
// 3. RFC 4180 CSV パーサ
// ============================================================================

function parseCsvRows(text: string, onRow: (fields: string[], rowIndex: number) => void): void {
  const len = text.length;
  let i = len > 0 && text.charCodeAt(0) === 0xfeff ? 1 : 0; // BOM 除去
  let rowIndex = 0;
  let fields: string[] = [];
  let field = "";
  let inQuotes = false;

  while (i < len) {
    const ch = text[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (i + 1 < len && text[i + 1] === '"') {
          field += '"';
          i += 2;
        } else {
          inQuotes = false;
          i++;
        }
      } else {
        field += ch;
        i++;
      }
    } else {
      if (ch === '"') {
        inQuotes = true;
        i++;
      } else if (ch === ",") {
        fields.push(field);
        field = "";
        i++;
      } else if (ch === "\r" || ch === "\n") {
        fields.push(field);
        field = "";
        if (ch === "\r" && i + 1 < len && text[i + 1] === "\n") i += 2;
        else i++;
        if (fields.length > 1 || (fields.length === 1 && fields[0] !== "")) {
          onRow(fields, rowIndex++);
        }
        fields = [];
      } else {
        field += ch;
        i++;
      }
    }
  }
  if (field.length > 0 || fields.length > 0) {
    fields.push(field);
    if (fields.length > 1 || (fields.length === 1 && fields[0] !== "")) {
      onRow(fields, rowIndex++);
    }
  }
}

function buildHeaderIndex<K extends string>(
  header: readonly string[],
  aliases: Readonly<Record<K, readonly string[]>>,
): Record<K, number> {
  const normHeader = header.map((h) => h.trim().toLowerCase());
  const out = {} as Record<K, number>;
  for (const key of Object.keys(aliases) as K[]) {
    let found = -1;
    for (const alias of aliases[key]) {
      const idx = normHeader.indexOf(alias.toLowerCase());
      if (idx >= 0) {
        found = idx;
        break;
      }
    }
    out[key] = found;
  }
  return out;
}

function getField(row: readonly string[], idx: number): string {
  if (idx < 0 || idx >= row.length) return "";
  return (row[idx] ?? "").trim();
}

// ============================================================================
// 4. 2層正規化（第1層前処理 + 第2層 FOLD 初期表）
// ============================================================================

const KANJI_DIGITS: Readonly<Record<string, number>> = {
  "〇": 0,
  "零": 0,
  "一": 1,
  "二": 2,
  "三": 3,
  "四": 4,
  "五": 5,
  "六": 6,
  "七": 7,
  "八": 8,
  "九": 9,
};

function parseKanjiNumber(str: string): number | null {
  if (str.length === 0) return null;
  // 位取り（十・百）を含むか
  if (str.includes("十") || str.includes("百")) {
    let total = 0;
    let cur = 0;
    for (let i = 0; i < str.length; i++) {
      const ch = str[i]!;
      if (ch === "百") {
        total += (cur === 0 ? 1 : cur) * 100;
        cur = 0;
      } else if (ch === "十") {
        total += (cur === 0 ? 1 : cur) * 10;
        cur = 0;
      } else {
        const d = KANJI_DIGITS[ch];
        if (d === undefined) return null;
        cur = cur * 10 + d;
      }
    }
    return total + cur;
  }
  // 単純連番（例：一二 -> 12、〇 -> 0）
  let val = 0;
  for (let i = 0; i < str.length; i++) {
    const d = KANJI_DIGITS[str[i]!];
    if (d === undefined) return null;
    val = val * 10 + d;
  }
  return val;
}

function isKanjiNumChar(ch: string): boolean {
  return ch === "十" || ch === "百" || KANJI_DIGITS[ch] !== undefined;
}

const CONTEXT_SUFFIXES = ["丁目", "番町", "地割", "条", "丁", "線", "号"] as const;

function startsWithContextSuffix(s: string, pos: number): boolean {
  for (const suf of CONTEXT_SUFFIXES) {
    if (s.startsWith(suf, pos)) return true;
  }
  return false;
}

function isAsciiDigitCode(c: number): boolean {
  return c >= 0x30 && c <= 0x39;
}

function isHyphenLikeCode(c: number): boolean {
  return (
    c === 0x30fc || // ー
    c === 0xff0d || // －
    c === 0x2212 || // −
    c === 0x2010 || // ‐
    c === 0x2015 || // ―
    c === 0x2014 || // —
    c === 0x2013 || // –
    c === 0x2012 || // ‒
    c === 0x2500    // ─
  );
}

/**
 * 第1層前処理（最終監査補正ルール準拠）:
 *   1. IVS 除去（U+FE00..U+FE0F の 1 単位、0xDB40 + 0xDD00..0xDDEF の 2 単位）
 *   2. 数字正規化（全角アラビア数字 ０..９ の無条件半角化 ＋ 対象接尾辞前の位取り漢数字変換）
 *   3. 数字間ハイフン類統一（ー / － / − / ‐ / ― 等 → -）
 */
function preprocessLayer1(input: string): string {
  // Step 1: IVS 除去 + 全角アラビア数字の無条件半角化
  let s1 = "";
  for (let i = 0; i < input.length; i++) {
    const c = input.charCodeAt(i);
    if (c >= 0xfe00 && c <= 0xfe0f) continue;
    if (c === 0xdb40 && i + 1 < input.length) {
      const lo = input.charCodeAt(i + 1);
      if (lo >= 0xdd00 && lo <= 0xddef) {
        i++;
        continue;
      }
    }
    if (c >= 0xff10 && c <= 0xff19) {
      s1 += String.fromCharCode(c - 0xff10 + 0x30);
    } else {
      s1 += input[i]!;
    }
  }

  // Step 2: 対象接尾辞直前の漢数字列を位取り変換
  let s2 = "";
  let i = 0;
  while (i < s1.length) {
    if (isKanjiNumChar(s1[i]!)) {
      let j = i;
      while (j < s1.length && isKanjiNumChar(s1[j]!)) j++;
      if (startsWithContextSuffix(s1, j)) {
        const parsed = parseKanjiNumber(s1.slice(i, j));
        if (parsed !== null) {
          s2 += String(parsed);
          i = j;
          continue;
        }
      }
      s2 += s1.slice(i, j);
      i = j;
    } else {
      s2 += s1[i]!;
      i++;
    }
  }

  // Step 3: ASCII 数字に挟まれた長音・全角ハイフン類を '-' へ統一
  let s3 = "";
  for (let k = 0; k < s2.length; k++) {
    const c = s2.charCodeAt(k);
    if (
      isHyphenLikeCode(c) &&
      k > 0 &&
      k + 1 < s2.length &&
      isAsciiDigitCode(s2.charCodeAt(k - 1)) &&
      isAsciiDigitCode(s2.charCodeAt(k + 1))
    ) {
      s3 += "-";
    } else {
      s3 += s2[k]!;
    }
  }
  return s3;
}

/**
 * 第2層 FOLD 初期表（Uint16Array(65536)）
 * 推奨既定案（§4.1）準拠：
 *  - 英字全角・半角小文字 → 半角大文字
 *  - 全角数字 ０..９ → 半角 0..9（第1層と整合）
 *  - ヶ/ヵ/ｹ → ケ、の → ノ、ッ/っ → ツ
 *  - CJK互換漢字（U+F900..U+FAFF）の BMP 単一 NFC 正規化 + 代表異体字
 *  - ひらがな「が」「け」、漢数字、サロゲート領域（0xD800..0xDFFF）は恒等写像
 */
function buildFoldTable(): Uint16Array {
  const fold = new Uint16Array(65536);
  for (let i = 0; i < 65536; i++) fold[i] = i;

  // ASCII a..z -> A..Z
  for (let c = 0x61; c <= 0x7a; c++) fold[c] = c - 0x20;
  // Fullwidth A..Z -> ASCII A..Z
  for (let c = 0xff21; c <= 0xff3a; c++) fold[c] = c - 0xff21 + 0x41;
  // Fullwidth a..z -> ASCII A..Z
  for (let c = 0xff41; c <= 0xff5a; c++) fold[c] = c - 0xff41 + 0x41;
  // Fullwidth 0..9 -> ASCII 0..9
  for (let c = 0xff10; c <= 0xff19; c++) fold[c] = c - 0xff10 + 0x30;

  // CJK Compatibility Ideographs (U+F900..U+FAFF) -> NFC 1-unit BMP
  for (let c = 0xf900; c <= 0xfaff; c++) {
    const ch = String.fromCharCode(c);
    const nfc = ch.normalize("NFC");
    if (nfc.length === 1) {
      fold[c] = nfc.charCodeAt(0);
    }
  }

  const pairs: readonly [string, string][] = [
    ["ヶ", "ケ"],
    ["ヵ", "ケ"],
    ["ｹ", "ケ"],
    ["の", "ノ"],
    ["ッ", "ツ"],
    ["っ", "ツ"],
    ["﨑", "崎"],
    ["髙", "高"],
    ["邊", "辺"],
    ["邉", "辺"],
    ["齋", "斎"],
    ["齊", "斎"],
    ["澤", "沢"],
    ["濱", "浜"],
    ["櫻", "桜"],
    ["國", "国"],
    ["德", "徳"],
    ["冨", "富"],
  ];
  for (const [from, to] of pairs) {
    fold[from.charCodeAt(0)] = to.charCodeAt(0);
  }

  // 安全アサーション: ひらがな「が」「け」・サロゲート領域は恒等写像
  fold["が".charCodeAt(0)] = "が".charCodeAt(0);
  fold["け".charCodeAt(0)] = "け".charCodeAt(0);
  for (let c = 0xd800; c <= 0xdfff; c++) fold[c] = c;

  return fold;
}

function applyFold(s: string, fold: Uint16Array): string {
  let out = "";
  for (let i = 0; i < s.length; i++) {
    out += String.fromCharCode(fold[s.charCodeAt(i)]!);
  }
  return out;
}

function stripOazaPrefix(name: string): { stripped: string; hadPrefix: boolean } {
  if (name.startsWith("大字") && name.length > 2) {
    return { stripped: name.slice(2), hadPrefix: true };
  }
  if (name.startsWith("字") && name.length > 1) {
    return { stripped: name.slice(1), hadPrefix: true };
  }
  return { stripped: name, hadPrefix: false };
}

// ============================================================================
// 5. JIS X 0402 検査数字（モジュラス 11）
// ============================================================================

function computeLgCodeCheckDigit(lgCode5: string): number {
  const weights = [6, 5, 4, 3, 2] as const;
  let sum = 0;
  for (let i = 0; i < 5; i++) {
    sum += (lgCode5.charCodeAt(i) - 0x30) * weights[i]!;
  }
  const rem = sum % 11;
  return (11 - rem) % 10;
}

// ============================================================================
// 6. データ型定義
// ============================================================================

interface RawTownRow {
  lgCode: string;
  lgCode5: number;
  machiazaIdStr: string;
  machiazaIdNum: number | null;
  machiazaType: number;
  pref: string;
  county: string;
  city: string;
  ward: string;
  oazaCho: string;
  chome: string;
  chomeNumberStr: string;
  koaza: string;
  rsdtAddrFlg: string;
  statusFlg: string;
  abltDate: string;
  remarks: string;
}

interface PosCoord {
  lat: number;
  lon: number;
  qLat: number;
  qLon: number;
  srid: string;
}

interface SlotBuild {
  chomeNum: number; // 0..65533, 0xFFFE, 0xFFFF
  machiazaId: number;
  qLat: number | null;
  qLon: number | null;
}

interface OazaBuild {
  lgCode: string;
  lgCode5: number;
  oazaCode4: string;
  rawName: string;          // 原典表示名（大字・町名、または小字のみ時の小字名）
  nameWithoutPrefix: string; // 大字/字除去後（第1層前処理前）
  hadOazaPrefix: boolean;
  layer1NoPrefix: string;   // 第1層前処理後（FOLD前）
  searchKey: string;        // 第1層 + FOLD 後
  suffixType: number;       // 0:なし / 1:丁目 / 2:丁 / 3:地割
  suffixTypesSeen: Set<number>;
  syntheticPoint: boolean;  // OAZA.flags.bit0
  isStandalone: boolean;    // 単独大字（1スロット 0xFFFF のみ）
  hasChome: boolean;        // 実丁目スロット（0..65533）を持つか
  hasNoChomeArea: boolean;  // 0xFFFE スロットを持つか
  fromKoazaOnly: boolean;   // 小字レコード群のみから大字代表点を合成したか
  slots: SlotBuild[];
  keySpan: number;
  nameSpan: number;
  parentRel: number;
}

interface MuniBuild {
  lgCode: string;
  lgCode5: number;
  prefIdx: number;
  prefName: string;
  cityName: string;
  wardName: string;
  displayName: string; // 非行政区は市区町村名、行政区は区名単体
  searchKey: string;
  isParentCity: boolean;  // bit0
  isWard: boolean;        // bit1
  isSpecialWard: boolean; // bit2
  parentLgCode5: number | null;
  parentMuniIdx: number;  // 0xFFFF if non-ward
  wardStart: number;
  wardCount: number;
  baseLat: number;
  baseLon: number;
  allCoordsMissing: boolean;
  oazas: OazaBuild[];
  keySpan: number;
  nameSpan: number;
  parentRel: number;
}

// ============================================================================
// 7. ヘルパー（整列・UTF-16 比較・medoid・中央値・丁目/地割解析）
// ============================================================================

const align8 = (x: number): number => Math.ceil(x / 8) * 8;

function compareUtf16(a: string, b: string): number {
  const limit = Math.min(a.length, b.length);
  for (let i = 0; i < limit; i++) {
    const diff = a.charCodeAt(i) - b.charCodeAt(i);
    if (diff !== 0) return diff;
  }
  return a.length - b.length;
}

function medianInt(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const n = sorted.length;
  if (n === 0) return 0;
  if (n % 2 === 1) return sorted[(n - 1) / 2]!;
  return Math.round((sorted[n / 2 - 1]! + sorted[n / 2]!) / 2);
}

/**
 * 合成代表点（medoid）算出（循環依存回避版）：
 * 配下有効スロットの平均緯度 meanLat を基準とした cosLat で平面二乗距離を最小化。
 * タイブレーク：chomeNum 昇順 -> machiazaId 昇順 -> qLat 昇順 -> qLon 昇順
 */
function computeMedoid(slots: readonly SlotBuild[]): { qLat: number; qLon: number } | null {
  const valid = slots.filter(
    (s): s is SlotBuild & { qLat: number; qLon: number } => s.qLat !== null && s.qLon !== null,
  );
  if (valid.length === 0) return null;
  if (valid.length === 1) return { qLat: valid[0]!.qLat, qLon: valid[0]!.qLon };

  let sumLat = 0;
  let sumLon = 0;
  for (const s of valid) {
    sumLat += s.qLat;
    sumLon += s.qLon;
  }
  const meanLat = sumLat / valid.length;
  const meanLon = sumLon / valid.length;
  const cosLat = Math.cos(((meanLat / 10000) * Math.PI) / 180);

  let best = valid[0]!;
  let bestDist2 = Infinity;

  for (const s of valid) {
    const dLat = s.qLat - meanLat;
    const dLon = (s.qLon - meanLon) * cosLat;
    const dist2 = dLat * dLat + dLon * dLon;
    if (
      dist2 < bestDist2 ||
      (dist2 === bestDist2 &&
        (s.chomeNum < best.chomeNum ||
          (s.chomeNum === best.chomeNum &&
            (s.machiazaId < best.machiazaId ||
              (s.machiazaId === best.machiazaId &&
                (s.qLat < best.qLat || (s.qLat === best.qLat && s.qLon < best.qLon)))))))
    ) {
      bestDist2 = dist2;
      best = s;
    }
  }
  return { qLat: best.qLat, qLon: best.qLon };
}

function parseNumberToken(raw: string): number | null {
  const norm = preprocessLayer1(raw).replace(/^第/, "").replace(/(丁目|地割|丁)$/, "");
  if (/^\d+$/.test(norm)) {
    const n = Number(norm);
    return Number.isInteger(n) && n >= 0 && n <= 0xfffd ? n : null;
  }
  const k = parseKanjiNumber(norm);
  if (k !== null && k >= 0 && k <= 0xfffd) return k;
  return null;
}

const KOAZA_CHIWARI_RE = /^第?[0-9０-９〇零一二三四五六七八九十百]+地割$/;

function detectSuffixAndNumber(row: RawTownRow): {
  suffixType: number;
  chomeNum: number | null;
  fromKoazaChiwari: boolean;
} {
  if (row.chome !== "" || row.chomeNumberStr !== "") {
    let suffixType = 0;
    if (row.chome.endsWith("丁目")) suffixType = 1;
    else if (row.chome.endsWith("地割")) suffixType = 3;
    else if (row.chome.endsWith("丁")) suffixType = 2;

    let num: number | null = null;
    if (row.chomeNumberStr !== "" && /^\d+$/.test(row.chomeNumberStr)) {
      const parsed = Number(row.chomeNumberStr);
      if (parsed >= 0 && parsed <= 0xfffd) num = parsed;
    }
    if (num === null && row.chome !== "") {
      num = parseNumberToken(row.chome);
    }
    return { suffixType, chomeNum: num, fromKoazaChiwari: false };
  }

  // 岩手県等：小字欄に「第1地割」「1地割」が入るケース
  if (row.koaza !== "" && KOAZA_CHIWARI_RE.test(row.koaza)) {
    const num = parseNumberToken(row.koaza);
    if (num !== null) {
      return { suffixType: 3, chomeNum: num, fromKoazaChiwari: true };
    }
  }
  return { suffixType: 0, chomeNum: null, fromKoazaChiwari: false };
}

// ============================================================================
// 8. ファイル探索・未配置案内
// ============================================================================

interface DiscoveredFile {
  readonly filePath: string;
  readonly sourceLabel: string;
  readonly csvBaseName: string;
  readonly isZip: boolean;
}

function collectInputFiles(inputDir: string): DiscoveredFile[] {
  if (!fs.existsSync(inputDir)) return [];

  const csvFiles: DiscoveredFile[] = [];
  const zipFiles: DiscoveredFile[] = [];

  const walk = (dir: string): void => {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        walk(full);
      } else if (ent.isFile()) {
        const lower = ent.name.toLowerCase();
        if (lower.endsWith(".csv")) {
          csvFiles.push({
            filePath: full,
            sourceLabel: path.relative(inputDir, full),
            csvBaseName: lower,
            isZip: false,
          });
        } else if (lower.endsWith(".zip")) {
          const base = lower.endsWith(".csv.zip") ? lower.slice(0, -4) : lower;
          zipFiles.push({
            filePath: full,
            sourceLabel: path.relative(inputDir, full),
            csvBaseName: base,
            isZip: true,
          });
        }
      }
    }
  };
  walk(inputDir);

  // 展開済み CSV が存在する場合は同名の .csv.zip を重複読み込みしない
  const seenCsvNames = new Set(csvFiles.map((f) => f.csvBaseName));
  const combined: DiscoveredFile[] = [...csvFiles];
  for (const zf of zipFiles) {
    if (!seenCsvNames.has(zf.csvBaseName)) {
      combined.push(zf);
    }
  }
  combined.sort((a, b) => a.sourceLabel.localeCompare(b.sourceLabel));
  return combined;
}

function printMissingDataGuide(inputDir: string, outputPath: string): void {
  const absIn = path.resolve(inputDir);
  console.log("====================================================================");
  console.log("[JGeoBin ABR 実データ監査] 入力データが見つかりませんでした。");
  console.log("====================================================================");
  console.log(`参照した入力ディレクトリ: ${absIn}`);
  console.log("");
  console.log("■ 必要なファイル種別（デジタル庁 アドレス・ベース・レジストリ）:");
  console.log("  1. 町字マスター          （例: mt_town_all.csv / mt_town_pref01.csv または .csv.zip）");
  console.log("  2. 町字マスター位置参照拡張（例: mt_town_pos_all.csv / mt_town_pos_pref01.csv または .csv.zip）");
  console.log("  ※ 全国一括版・都道府県別分割版のいずれも自動結合して読み込みます。");
  console.log("  ※ ZIP 圧縮状態・展開済み CSV の両方に対応しています。");
  console.log("");
  console.log("■ 配置先と実行コマンド:");
  console.log(`  1. 上記ファイルを ${absIn} へ配置してください。`);
  console.log("  2. 次のコマンドを実行してください:");
  console.log(`     node --experimental-strip-types scripts/audit-abr.ts --input "${inputDir}" --output "${outputPath}"`);
  console.log("  （別の配置先を使う場合は --input または環境変数 JGEOBIN_ABR_DIR で指定できます）");
  console.log("====================================================================");
}

// ============================================================================
// 9. CLI 引数パース
// ============================================================================

interface CliOptions {
  inputDir: string;
  outputPath: string;
  allowlistPath: string;
  includeAbolished: boolean;
}

function parseCliArgs(argv: readonly string[]): CliOptions {
  let inputDir = process.env["JGEOBIN_ABR_DIR"] ?? "./data/raw/abr";
  let outputPath = process.env["JGEOBIN_ABR_OUT"] ?? "./docs/abr-audit-report.md";
  let allowlistPath = "./config/approved-collisions.json";
  let includeAbolished = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if ((arg === "--input" || arg === "-i") && i + 1 < argv.length) {
      inputDir = argv[++i]!;
    } else if ((arg === "--output" || arg === "-o") && i + 1 < argv.length) {
      outputPath = argv[++i]!;
    } else if (arg === "--allowlist" && i + 1 < argv.length) {
      allowlistPath = argv[++i]!;
    } else if (arg === "--include-abolished") {
      includeAbolished = true;
    }
  }
  return { inputDir, outputPath, allowlistPath, includeAbolished };
}

// ============================================================================
// 10. メイン監査処理
// ============================================================================

function main(): void {
  const opts = parseCliArgs(process.argv.slice(2));
  // Publish file names only, including ZIP members from either platform.
  const reportLabel = (label: string) => label.split("!").map(part => {
    const name = path.win32.basename(part);
    return /^[a-z0-9_.-]+$/i.test(name) ? name : "[file]";
  }).join("!");
  const files = collectInputFiles(opts.inputDir);

  if (files.length === 0) {
    printMissingDataGuide(opts.inputDir, opts.outputPath);
    return;
  }

  const startMs = Date.now();
  const fold = buildFoldTable();

  // 承認済み衝突リスト（任意）
  const approvedCollisionKeys = new Set<string>();
  if (fs.existsSync(opts.allowlistPath)) {
    try {
      const json = JSON.parse(fs.readFileSync(opts.allowlistPath, "utf8")) as {
        entries?: Array<{ lgCode5?: number; key?: string }>;
      };
      for (const e of json.entries ?? []) {
        if (typeof e.lgCode5 === "number" && typeof e.key === "string") {
          approvedCollisionKeys.add(`${e.lgCode5}:${e.key}`);
        }
      }
    } catch {
      // 読み込み失敗時は空扱い
    }
  }

  // CSV 読み込みバッファ
  const townRows: RawTownRow[] = [];
  const posByFullKey = new Map<string, PosCoord>(); // lgCode|machiazaId|rsdtAddrFlg
  const posByShortKey = new Map<string, PosCoord>(); // lgCode|machiazaId
  const sridCounts = new Map<string, number>();

  const loadedTownFiles: string[] = [];
  const loadedPosFiles: string[] = [];
  const skippedFiles: string[] = [];

  let totalRawTownRows = 0;
  let abolishedRowCount = 0;
  let emptyOazaAndKoazaCount = 0;
  let koazaChiwariRowCount = 0;
  const machiazaTypeCounts = new Map<number, number>();
  const statusFlgCounts = new Map<string, number>();

  const ingestCsvText = (label: string, text: string): void => {
    let kind: "town" | "pos" | "unknown" = "unknown";
    let townIdx: Record<TownField, number> | null = null;
    let posIdx: Record<PosField, number> | null = null;

    parseCsvRows(text, (fields, rowIndex) => {
      if (rowIndex === 0) {
        const tIdx = buildHeaderIndex(fields, CSV_COLUMN_ALIASES.town);
        const pIdx = buildHeaderIndex(fields, CSV_COLUMN_ALIASES.pos);
        if (pIdx.lgCode >= 0 && pIdx.machiazaId >= 0 && pIdx.repLat >= 0 && pIdx.repLon >= 0) {
          kind = "pos";
          posIdx = pIdx;
          loadedPosFiles.push(reportLabel(label));
        } else if (tIdx.lgCode >= 0 && tIdx.machiazaId >= 0 && tIdx.oazaCho >= 0) {
          kind = "town";
          townIdx = tIdx;
          loadedTownFiles.push(reportLabel(label));
        } else {
          skippedFiles.push(label);
        }
        return;
      }

      if (kind === "pos" && posIdx !== null) {
        const lgCode = getField(fields, posIdx.lgCode);
        const machiazaId = getField(fields, posIdx.machiazaId);
        const rsdt = getField(fields, posIdx.rsdtAddrFlg);
        const latStr = getField(fields, posIdx.repLat);
        const lonStr = getField(fields, posIdx.repLon);
        const srid = getField(fields, posIdx.repSrid);
        if (srid !== "") sridCounts.set(srid, (sridCounts.get(srid) ?? 0) + 1);
        if (lgCode === "" || machiazaId === "" || latStr === "" || lonStr === "") return;
        const lat = Number(latStr);
        const lon = Number(lonStr);
        if (!Number.isFinite(lat) || !Number.isFinite(lon)) return;
        const coord: PosCoord = {
          lat,
          lon,
          qLat: Math.round(lat * 10000),
          qLon: Math.round(lon * 10000),
          srid,
        };
        posByFullKey.set(`${lgCode}|${machiazaId}|${rsdt}`, coord);
        if (!posByShortKey.has(`${lgCode}|${machiazaId}`)) {
          posByShortKey.set(`${lgCode}|${machiazaId}`, coord);
        }
      } else if (kind === "town" && townIdx !== null) {
        totalRawTownRows++;
        const abltDate = getField(fields, townIdx.abltDate);
        const statusFlg = getField(fields, townIdx.statusFlg);
        statusFlgCounts.set(statusFlg || "(empty)", (statusFlgCounts.get(statusFlg || "(empty)") ?? 0) + 1);
        if (abltDate !== "") {
          abolishedRowCount++;
          if (!opts.includeAbolished) return;
        }
        const lgCode = getField(fields, townIdx.lgCode);
        const machiazaIdStr = getField(fields, townIdx.machiazaId);
        const typeNum = Number(getField(fields, townIdx.machiazaType)) || 0;
        machiazaTypeCounts.set(typeNum, (machiazaTypeCounts.get(typeNum) ?? 0) + 1);

        const lgCode5 = /^\d{5,6}$/.test(lgCode) ? Number(lgCode.slice(0, 5)) : -1;
        const machiazaIdNum = /^\d+$/.test(machiazaIdStr) ? Number(machiazaIdStr) : null;

        townRows.push({
          lgCode,
          lgCode5,
          machiazaIdStr,
          machiazaIdNum,
          machiazaType: typeNum,
          pref: getField(fields, townIdx.pref),
          county: getField(fields, townIdx.county),
          city: getField(fields, townIdx.city),
          ward: getField(fields, townIdx.ward),
          oazaCho: getField(fields, townIdx.oazaCho),
          chome: getField(fields, townIdx.chome),
          chomeNumberStr: getField(fields, townIdx.chomeNumber),
          koaza: getField(fields, townIdx.koaza),
          rsdtAddrFlg: getField(fields, townIdx.rsdtAddrFlg),
          statusFlg,
          abltDate,
          remarks: getField(fields, townIdx.remarks),
        });
      }
    });
  };

  for (const f of files) {
    if (f.isZip) {
      const entries = readCsvEntriesFromZip(f.filePath);
      for (const ent of entries) {
        ingestCsvText(`${f.sourceLabel}!${ent.entryName}`, ent.content);
      }
    } else {
      ingestCsvText(f.sourceLabel, fs.readFileSync(f.filePath, "utf8"));
    }
  }

  if (loadedTownFiles.length === 0) {
    printMissingDataGuide(opts.inputDir, opts.outputPath);
    return;
  }

  // --------------------------------------------------------------------------
  // 監査項目 2, 5, 6(郡名), 7(特殊地域・PUA・サロゲート) の原典スキャン
  // --------------------------------------------------------------------------
  const seenLgCodes = new Map<string, string>(); // lgCode -> "pref city ward"
  const jisMismatches: Array<{ lgCode: string; expected: number; actual: string; label: string }> = [];

  let machiazaZeroCount = 0;
  let machiazaMissingCount = 0;
  let machiazaOver7DigitsCount = 0;
  const machiazaOver7Samples: string[] = [];
  const machiazaZeroSamples: string[] = [];
  const machiazaInMuniSeen = new Map<string, number>(); // lgCode|machiazaId -> count
  const machiazaNationalSeen = new Map<string, Set<string>>(); // machiazaId -> set of lgCode

  const counties = new Set<string>();
  const northernTerritoriesFound = new Map<string, number>();
  const boundaryUndeterminedSamples: string[] = [];
  const puaChars = new Map<number, { char: string; count: number; sample: string }>();
  const surrogateChars = new Map<number, { char: string; count: number; sample: string }>();

  const scanSpecialChars = (text: string, sampleCtx: string): void => {
    for (let i = 0; i < text.length; i++) {
      const c = text.charCodeAt(i);
      if (c >= 0xe000 && c <= 0xf8ff) {
        const prev = puaChars.get(c);
        if (prev) prev.count++;
        else puaChars.set(c, { char: text[i]!, count: 1, sample: sampleCtx });
      } else if (c >= 0xd800 && c <= 0xdbff && i + 1 < text.length) {
        const lo = text.charCodeAt(i + 1);
        if (lo >= 0xdc00 && lo <= 0xdfff) {
          const cp = ((c - 0xd800) << 10) + (lo - 0xdc00) + 0x10000;
          const prev = surrogateChars.get(cp);
          if (prev) prev.count++;
          else surrogateChars.set(cp, { char: String.fromCodePoint(cp), count: 1, sample: sampleCtx });
          i++;
        }
      }
    }
  };

  for (const r of townRows) {
    const label = `${r.pref}${r.county}${r.city}${r.ward}`;
    if (!seenLgCodes.has(r.lgCode)) {
      seenLgCodes.set(r.lgCode, label);
      if (/^\d{6}$/.test(r.lgCode)) {
        const expected = computeLgCodeCheckDigit(r.lgCode.slice(0, 5));
        const actual = Number(r.lgCode[5]);
        if (expected !== actual) {
          jisMismatches.push({ lgCode: r.lgCode, expected, actual: r.lgCode[5]!, label });
        }
      } else {
        jisMismatches.push({ lgCode: r.lgCode, expected: -1, actual: "(non-6digit)", label });
      }
    }

    // machiaza_id 境界検査
    if (r.machiazaIdStr === "" || r.machiazaIdNum === null) {
      machiazaMissingCount++;
    } else {
      if (r.machiazaIdNum === 0) {
        machiazaZeroCount++;
        if (machiazaZeroSamples.length < 10) {
          machiazaZeroSamples.push(`${r.lgCode} ${label} ${r.oazaCho}${r.chome}${r.koaza} (id=${r.machiazaIdStr})`);
        }
      }
      if (r.machiazaIdStr.length > 7 || r.machiazaIdNum > 9_999_999) {
        machiazaOver7DigitsCount++;
        if (machiazaOver7Samples.length < 10) {
          machiazaOver7Samples.push(`${r.lgCode} id=${r.machiazaIdStr}`);
        }
      }
      const muniKey = `${r.lgCode}|${r.machiazaIdStr}`;
      machiazaInMuniSeen.set(muniKey, (machiazaInMuniSeen.get(muniKey) ?? 0) + 1);
      let natSet = machiazaNationalSeen.get(r.machiazaIdStr);
      if (!natSet) {
        natSet = new Set<string>();
        machiazaNationalSeen.set(r.machiazaIdStr, natSet);
      }
      natSet.add(r.lgCode);
    }

    if (r.county !== "") counties.add(r.county);
    if (NORTHERN_TERRITORIES_LG5.has(r.lgCode5)) {
      const k = `${r.lgCode} ${label}`;
      northernTerritoriesFound.set(k, (northernTerritoriesFound.get(k) ?? 0) + 1);
    }
    if (
      r.oazaCho.includes("境界未定") ||
      r.city.includes("境界未定") ||
      r.remarks.includes("境界未定")
    ) {
      if (boundaryUndeterminedSamples.length < 20) {
        boundaryUndeterminedSamples.push(`${r.lgCode} ${label} ${r.oazaCho} ${r.koaza} (${r.remarks})`);
      }
    }

    const sampleCtx = `${label}${r.oazaCho}${r.chome}${r.koaza}`;
    scanSpecialChars(r.county, sampleCtx);
    scanSpecialChars(r.city, sampleCtx);
    scanSpecialChars(r.ward, sampleCtx);
    scanSpecialChars(r.oazaCho, sampleCtx);
    scanSpecialChars(r.chome, sampleCtx);
    scanSpecialChars(r.koaza, sampleCtx);
  }

  let machiazaDupWithinMuni = 0;
  const machiazaDupWithinMuniSamples: string[] = [];
  for (const [k, cnt] of machiazaInMuniSeen) {
    if (cnt > 1) {
      machiazaDupWithinMuni++;
      if (machiazaDupWithinMuniSamples.length < 10) {
        machiazaDupWithinMuniSamples.push(`${k} (${cnt}件)`);
      }
    }
  }
  let machiazaDupNational = 0;
  for (const set of machiazaNationalSeen.values()) {
    if (set.size > 1) machiazaDupNational++;
  }

  // 郡名の最大 UTF-16 コード単位長
  let maxCountyLen = 0;
  const longestCounties: string[] = [];
  for (const c of counties) {
    if (c.length > maxCountyLen) {
      maxCountyLen = c.length;
      longestCounties.length = 0;
      longestCounties.push(c);
    } else if (c.length === maxCountyLen) {
      longestCounties.push(c);
    }
  }

  // --------------------------------------------------------------------------
  // MUNI / OAZA / SLOT モデル構築
  // --------------------------------------------------------------------------
  const muniByLg5 = new Map<number, MuniBuild>();
  const prefIdxSet = new Set<number>();

  // 1) 全自治体・行政区・政令市親市の登録
  for (const r of townRows) {
    if (r.lgCode5 < 1100 || r.lgCode5 > 47999) continue;
    const prefIdx = Math.floor(r.lgCode5 / 1000) - 1;
    if (prefIdx < 0 || prefIdx > 46) continue;
    prefIdxSet.add(prefIdx);

    if (!muniByLg5.has(r.lgCode5)) {
      const isWard = r.ward !== "";
      const isSpecialWard = !isWard && prefIdx === 12 && r.city.endsWith("区");
      const displayName = isWard ? r.ward : r.city;
      const parentLg5 = isWard ? Math.floor(r.lgCode5 / 100) * 100 : null;
      const searchKey = applyFold(preprocessLayer1(displayName), fold);

      muniByLg5.set(r.lgCode5, {
        lgCode: r.lgCode,
        lgCode5: r.lgCode5,
        prefIdx,
        prefName: r.pref,
        cityName: r.city,
        wardName: r.ward,
        displayName,
        searchKey,
        isParentCity: false,
        isWard,
        isSpecialWard,
        parentLgCode5: parentLg5,
        parentMuniIdx: 0xffff,
        wardStart: 0,
        wardCount: 0,
        baseLat: 0,
        baseLon: 0,
        allCoordsMissing: false,
        oazas: [],
        keySpan: 0,
        nameSpan: 0,
        parentRel: 0,
      });

      // 政令市親市を自動登録（ABR 町字マスターには親市単独行がないため）
      if (isWard && parentLg5 !== null && !muniByLg5.has(parentLg5)) {
        const parentLg5Str = String(parentLg5).padStart(5, "0");
        const parentCheck = computeLgCodeCheckDigit(parentLg5Str);
        muniByLg5.set(parentLg5, {
          lgCode: `${parentLg5Str}${parentCheck}`,
          lgCode5: parentLg5,
          prefIdx,
          prefName: r.pref,
          cityName: r.city,
          wardName: "",
          displayName: r.city,
          searchKey: applyFold(preprocessLayer1(r.city), fold),
          isParentCity: true,
          isWard: false,
          isSpecialWard: false,
          parentLgCode5: null,
          parentMuniIdx: 0xffff,
          wardStart: 0,
          wardCount: 0,
          baseLat: 0,
          baseLon: 0,
          allCoordsMissing: false,
          oazas: [],
          keySpan: 0,
          nameSpan: 0,
          parentRel: 0,
        });
      } else if (isWard && parentLg5 !== null) {
        muniByLg5.get(parentLg5)!.isParentCity = true;
      }
    }
  }

  // 2) 各自治体配下のレコードを (oazaCode4, baseOaza) でグルーピング
  interface RawGroupAcc {
    lgCode: string;
    lgCode5: number;
    oazaCode4: string;
    rawName: string;
    rows: RawTownRow[];
  }
  const groupMapByLg5 = new Map<number, Map<string, RawGroupAcc>>();

  for (const r of townRows) {
    if (!muniByLg5.has(r.lgCode5)) continue;
    const baseName = r.oazaCho !== "" ? r.oazaCho : r.koaza;
    if (baseName === "") {
      emptyOazaAndKoazaCount++;
      continue;
    }
    const oazaCode4 =
      r.machiazaIdStr.length === 7 ? r.machiazaIdStr.slice(0, 4) : `_${baseName}`;
    // 同一自治体で oaza_cho が空（type=4 小字のみ）の場合は小字名単位で別グループ
    const groupKey = r.oazaCho !== "" ? `${oazaCode4}|${baseName}` : `K|${r.machiazaIdStr}|${baseName}`;

    let mMap = groupMapByLg5.get(r.lgCode5);
    if (!mMap) {
      mMap = new Map<string, RawGroupAcc>();
      groupMapByLg5.set(r.lgCode5, mMap);
    }
    let acc = mMap.get(groupKey);
    if (!acc) {
      acc = {
        lgCode: r.lgCode,
        lgCode5: r.lgCode5,
        oazaCode4,
        rawName: baseName,
        rows: [],
      };
      mMap.set(groupKey, acc);
    }
    acc.rows.push(r);
  }

  const lookupPos = (r: RawTownRow): PosCoord | null => {
    return (
      posByFullKey.get(`${r.lgCode}|${r.machiazaIdStr}|${r.rsdtAddrFlg}`) ??
      posByShortKey.get(`${r.lgCode}|${r.machiazaIdStr}`) ??
      null
    );
  };

  // 3) OAZA グループと SLOT 構築 ＋ 各 OAZA medoid 確定（循環依存回避 Step 1）
  const multiSuffixGroups: Array<{ label: string; types: number[] }> = [];
  const trailingKanjiNumGroups: Array<{
    lgCode: string;
    muniLabel: string;
    oaza: string;
    suffixType: number;
    sampleChome: string;
  }> = [];

  for (const [lg5, gMap] of groupMapByLg5) {
    const muni = muniByLg5.get(lg5)!;
    for (const acc of gMap.values()) {
      const numberedByChome = new Map<number, SlotBuild>();
      const noChomeDirectRows: Array<{ row: RawTownRow; coord: PosCoord | null }> = [];
      const koazaOnlyRows: Array<{ row: RawTownRow; coord: PosCoord | null }> = [];
      const suffixTypesSeen = new Set<number>();
      let sampleChome = "";

      for (const row of acc.rows) {
        const det = detectSuffixAndNumber(row);
        if (det.fromKoazaChiwari) koazaChiwariRowCount++;
        const coord = lookupPos(row);

        if (det.chomeNum !== null) {
          if (det.suffixType !== 0) suffixTypesSeen.add(det.suffixType);
          if (sampleChome === "") sampleChome = row.chome || row.koaza;
          const existing = numberedByChome.get(det.chomeNum);
          if (!existing || (existing.qLat === null && coord !== null)) {
            numberedByChome.set(det.chomeNum, {
              chomeNum: det.chomeNum,
              machiazaId: row.machiazaIdNum ?? 0,
              qLat: coord ? coord.qLat : null,
              qLon: coord ? coord.qLon : null,
            });
          }
        } else if (row.oazaCho !== "" && row.koaza !== "") {
          koazaOnlyRows.push({ row, coord });
        } else {
          noChomeDirectRows.push({ row, coord });
        }
      }

      const numberedSlots = [...numberedByChome.values()].sort((a, b) => a.chomeNum - b.chomeNum);
      const hasChome = numberedSlots.length > 0;

      // suffixType 決定（混在時は記録しつつ最小の非ゼロ種別を代表値にする）
      let suffixType = 0;
      if (suffixTypesSeen.size === 1) {
        suffixType = [...suffixTypesSeen][0]!;
      } else if (suffixTypesSeen.size > 1) {
        const sortedTypes = [...suffixTypesSeen].sort((a, b) => a - b);
        suffixType = sortedTypes[0]!;
        multiSuffixGroups.push({
          label: `${muni.prefName}${muni.cityName}${muni.wardName} ${acc.rawName}`,
          types: sortedTypes,
        });
      }

      const slots: SlotBuild[] = [];
      let syntheticPoint = false;
      let isStandalone = false;
      let hasNoChomeArea = false;
      let fromKoazaOnly = false;

      if (!hasChome) {
        // 単独大字（1スロット 0xFFFF のみ）
        isStandalone = true;
        if (noChomeDirectRows.length > 0) {
          const picked =
            noChomeDirectRows.find((x) => x.coord !== null) ?? noChomeDirectRows[0]!;
          slots.push({
            chomeNum: 0xffff,
            machiazaId: picked.row.machiazaIdNum ?? 0,
            qLat: picked.coord ? picked.coord.qLat : null,
            qLon: picked.coord ? picked.coord.qLon : null,
          });
          syntheticPoint = false;
        } else {
          // 小字レコード群のみの大字 -> medoid で代表点合成
          fromKoazaOnly = true;
          const subSlots: SlotBuild[] = koazaOnlyRows.map((x) => ({
            chomeNum: 0xfffe,
            machiazaId: x.row.machiazaIdNum ?? 0,
            qLat: x.coord ? x.coord.qLat : null,
            qLon: x.coord ? x.coord.qLon : null,
          }));
          const med = computeMedoid(subSlots);
          slots.push({
            chomeNum: 0xffff,
            machiazaId: 0, // 合成代表点は 0 格納
            qLat: med ? med.qLat : null,
            qLon: med ? med.qLon : null,
          });
          syntheticPoint = true;
        }
      } else {
        // 丁目ありグループ：先頭 0xFFFF + 実番号スロット群 + (必要時 0xFFFE)
        const extraSubSlots: SlotBuild[] = [...numberedSlots];
        if (noChomeDirectRows.length > 0 || koazaOnlyRows.length > 0) {
          hasNoChomeArea = true;
          if (noChomeDirectRows.length > 0) {
            const picked =
              noChomeDirectRows.find((x) => x.coord !== null) ?? noChomeDirectRows[0]!;
            extraSubSlots.push({
              chomeNum: 0xfffe,
              machiazaId: picked.row.machiazaIdNum ?? 0,
              qLat: picked.coord ? picked.coord.qLat : null,
              qLon: picked.coord ? picked.coord.qLon : null,
            });
          } else {
            const koazaSlots: SlotBuild[] = koazaOnlyRows.map((x) => ({
              chomeNum: 0xfffe,
              machiazaId: x.row.machiazaIdNum ?? 0,
              qLat: x.coord ? x.coord.qLat : null,
              qLon: x.coord ? x.coord.qLon : null,
            }));
            const medKoaza = computeMedoid(koazaSlots);
            extraSubSlots.push({
              chomeNum: 0xfffe,
              machiazaId: 0,
              qLat: medKoaza ? medKoaza.qLat : null,
              qLon: medKoaza ? medKoaza.qLon : null,
            });
          }
        }

        // 先頭代表点 0xFFFF は配下全スロットの medoid で合成
        const med = computeMedoid(extraSubSlots);
        syntheticPoint = true;
        slots.push({
          chomeNum: 0xffff,
          machiazaId: 0, // 合成代表点は格納 0 / 公開 null
          qLat: med ? med.qLat : null,
          qLon: med ? med.qLon : null,
        });
        for (const s of extraSubSlots) slots.push(s);
      }

      const { stripped, hadPrefix } = stripOazaPrefix(acc.rawName);
      const layer1NoPrefix = preprocessLayer1(stripped);
      const searchKey = applyFold(layer1NoPrefix, fold);

      // 監査項目 4: 町字名末尾が漢数字かつ suffixType !== 0
      if (suffixType !== 0 && stripped.length > 0 && isKanjiNumChar(stripped[stripped.length - 1]!)) {
        trailingKanjiNumGroups.push({
          lgCode: acc.lgCode,
          muniLabel: `${muni.prefName}${muni.cityName}${muni.wardName}`,
          oaza: acc.rawName,
          suffixType,
          sampleChome,
        });
      }

      muni.oazas.push({
        lgCode: acc.lgCode,
        lgCode5: acc.lgCode5,
        oazaCode4: acc.oazaCode4,
        rawName: acc.rawName,
        nameWithoutPrefix: stripped,
        hadOazaPrefix: hadPrefix,
        layer1NoPrefix,
        searchKey,
        suffixType,
        suffixTypesSeen,
        syntheticPoint,
        isStandalone,
        hasChome,
        hasNoChomeArea,
        fromKoazaOnly,
        slots,
        keySpan: 0,
        nameSpan: 0,
        parentRel: 0,
      });
    }
  }

  // --------------------------------------------------------------------------
  // 自治体基準点算出（循環依存回避 Step 2 & Step 3）
  // --------------------------------------------------------------------------
  // Step 2: 非親市（一般市区町村・特別区・行政区）
  for (const m of muniByLg5.values()) {
    if (m.isParentCity) continue;
    const lats: number[] = [];
    const lons: number[] = [];
    for (const o of m.oazas) {
      const head = o.slots[0];
      if (head && head.qLat !== null && head.qLon !== null) {
        lats.push(head.qLat);
        lons.push(head.qLon);
      }
    }
    if (lats.length === 0) {
      m.allCoordsMissing = true;
      m.baseLat = 0;
      m.baseLon = 0;
    } else {
      m.baseLat = medianInt(lats);
      m.baseLon = medianInt(lons);
    }
  }

  // Step 3: 政令市親市（全子行政区配下の有効町字代表点の中央値）
  for (const m of muniByLg5.values()) {
    if (!m.isParentCity) continue;
    const lats: number[] = [];
    const lons: number[] = [];
    for (const w of muniByLg5.values()) {
      if (w.isWard && w.parentLgCode5 === m.lgCode5) {
        for (const o of w.oazas) {
          const head = o.slots[0];
          if (head && head.qLat !== null && head.qLon !== null) {
            lats.push(head.qLat);
            lons.push(head.qLon);
          }
        }
      }
    }
    if (lats.length === 0) {
      m.allCoordsMissing = true;
      m.baseLat = 0;
      m.baseLon = 0;
    } else {
      m.baseLat = medianInt(lats);
      m.baseLon = medianInt(lons);
    }
  }

  // --------------------------------------------------------------------------
  // MUNI 物理配置（県ごと非行政区ブロック → 親市ごとの行政区ブロック）とソート
  // --------------------------------------------------------------------------
  const orderedMunis: MuniBuild[] = [];
  const muniSearchBlocks: Array<{ start: number; end: number; label: string }> = [];

  for (let p = 0; p < 47; p++) {
    const nonWards = [...muniByLg5.values()]
      .filter((m) => m.prefIdx === p && !m.isWard)
      .sort((a, b) => compareUtf16(a.searchKey, b.searchKey) || a.lgCode5 - b.lgCode5);

    const nonWardStart = orderedMunis.length;
    for (const m of nonWards) orderedMunis.push(m);
    const nonWardEnd = orderedMunis.length;
    if (nonWardEnd > nonWardStart) {
      muniSearchBlocks.push({ start: nonWardStart, end: nonWardEnd, label: `pref${p + 1}:nonWard` });
    }

    // 親市ごとの行政区ブロックを直後に連続配置
    for (let idx = nonWardStart; idx < nonWardEnd; idx++) {
      const parent = orderedMunis[idx]!;
      if (!parent.isParentCity) continue;
      const wards = [...muniByLg5.values()]
        .filter((w) => w.isWard && w.parentLgCode5 === parent.lgCode5)
        .sort((a, b) => compareUtf16(a.searchKey, b.searchKey) || a.lgCode5 - b.lgCode5);

      const wStart = orderedMunis.length;
      for (const w of wards) {
        w.parentMuniIdx = idx;
        orderedMunis.push(w);
      }
      parent.wardStart = wStart;
      parent.wardCount = wards.length;
      if (wards.length > 0) {
        muniSearchBlocks.push({
          start: wStart,
          end: wStart + wards.length,
          label: `${parent.displayName}:wards`,
        });
      }
    }
  }

  // --------------------------------------------------------------------------
  // STR_POOL インターン & OAZA ソート & 衝突監査（項目 3） & parentRel（項目 6）
  // --------------------------------------------------------------------------
  const poolChars: number[] = [];
  const internMap = new Map<string, number>();

  const internString = (s: string): number => {
    const existing = internMap.get(s);
    if (existing !== undefined) return existing;
    if (s.length < 1 || s.length > 255) {
      throw new RangeError(`文字列長が範囲外 (1..255): "${s}" (len=${s.length})`);
    }
    const off = poolChars.length;
    for (let i = 0; i < s.length; i++) poolChars.push(s.charCodeAt(i));
    const span = ((s.length << 24) | off) >>> 0;
    internMap.set(s, span);
    return span;
  };

  // MUNI の文字列インターンと parentRel
  const muniTruePrefixPairs: Array<{ block: string; parent: string; child: string }> = [];
  let maxMuniParentRel = 0;

  for (const m of orderedMunis) {
    m.keySpan = internString(m.searchKey);
    m.nameSpan = internString(m.displayName);
  }
  for (const blk of muniSearchBlocks) {
    for (let i = blk.start; i < blk.end; i++) {
      const cur = orderedMunis[i]!;
      let bestP = -1;
      let bestLen = 0;
      for (let p = blk.start; p < i; p++) {
        const cand = orderedMunis[p]!;
        if (cand.searchKey.length < cur.searchKey.length && cur.searchKey.startsWith(cand.searchKey)) {
          if (cand.searchKey.length >= bestLen) {
            bestLen = cand.searchKey.length;
            bestP = p;
          }
        }
      }
      if (bestP >= 0) {
        const dist = i - bestP;
        cur.parentRel = dist;
        if (dist > maxMuniParentRel) maxMuniParentRel = dist;
        muniTruePrefixPairs.push({
          block: blk.label,
          parent: orderedMunis[bestP]!.displayName,
          child: cur.displayName,
        });
      }
    }
  }

  // OAZA のソート・インターン・衝突分類・parentRel
  interface CollisionRecord {
    lgCode: string;
    muniLabel: string;
    searchKey: string;
    names: string[];
    category: "official-homonym" | "oaza-prefix-strip" | "unapproved-fold";
    approved: boolean;
    foldDetail: string;
  }
  const collisions: CollisionRecord[] = [];
  let maxOazaParentRel = 0;
  let maxSlotsPerGroup = 0;
  let maxSlotsGroupLabel = "";

  const allOazas: OazaBuild[] = [];
  const allSlots: Array<{ muniIdx: number; slot: SlotBuild; label: string }> = [];

  for (let mIdx = 0; mIdx < orderedMunis.length; mIdx++) {
    const m = orderedMunis[mIdx]!;
    m.oazas.sort(
      (a, b) =>
        compareUtf16(a.searchKey, b.searchKey) ||
        compareUtf16(a.rawName, b.rawName) ||
        compareUtf16(a.oazaCode4, b.oazaCode4),
    );

    // 同一自治体内の同一 searchKey グループを検出・分類
    const byKey = new Map<string, OazaBuild[]>();
    for (const o of m.oazas) {
      o.keySpan = internString(o.searchKey);
      o.nameSpan = internString(o.rawName);
      let arr = byKey.get(o.searchKey);
      if (!arr) {
        arr = [];
        byKey.set(o.searchKey, arr);
      }
      arr.push(o);
    }

    for (const [key, list] of byKey) {
      if (list.length <= 1) continue;
      const distinctRaw = new Set(list.map((x) => x.rawName));
      const distinctNoPrefix = new Set(list.map((x) => x.nameWithoutPrefix));
      const distinctLayer1 = new Set(list.map((x) => x.layer1NoPrefix));

      let category: CollisionRecord["category"];
      let foldDetail = "";
      if (distinctRaw.size === 1) {
        category = "official-homonym";
      } else if (distinctNoPrefix.size === 1) {
        category = "oaza-prefix-strip";
      } else {
        category = "unapproved-fold";
        foldDetail = [...distinctLayer1].join(" vs ");
      }
      collisions.push({
        lgCode: m.lgCode,
        muniLabel: `${m.prefName}${m.cityName}${m.wardName}`,
        searchKey: key,
        names: list.map((x) => `${x.rawName}(${x.oazaCode4})`),
        category,
        approved: approvedCollisionKeys.has(`${m.lgCode5}:${key}`),
        foldDetail,
      });
    }

    // OAZA の parentRel 算出
    const blockStart = allOazas.length;
    for (const o of m.oazas) allOazas.push(o);
    const blockEnd = allOazas.length;

    for (let i = blockStart; i < blockEnd; i++) {
      const cur = allOazas[i]!;
      let bestP = -1;
      let bestLen = 0;
      for (let p = blockStart; p < i; p++) {
        const cand = allOazas[p]!;
        if (cand.searchKey.length < cur.searchKey.length && cur.searchKey.startsWith(cand.searchKey)) {
          if (cand.searchKey.length >= bestLen) {
            bestLen = cand.searchKey.length;
            bestP = p; // >= で同一キーグループの末尾行を参照
          }
        }
      }
      if (bestP >= 0) {
        const dist = i - bestP;
        cur.parentRel = dist;
        if (dist > maxOazaParentRel) maxOazaParentRel = dist;
      }

      if (cur.slots.length > maxSlotsPerGroup) {
        maxSlotsPerGroup = cur.slots.length;
        maxSlotsGroupLabel = `${m.prefName}${m.cityName}${m.wardName} ${cur.rawName} (${cur.slots.length}スロット)`;
      }
      for (const s of cur.slots) {
        allSlots.push({
          muniIdx: mIdx,
          slot: s,
          label: `${m.prefName}${m.cityName}${m.wardName} ${cur.rawName}${
            s.chomeNum === 0xffff ? "(代表)" : s.chomeNum === 0xfffe ? "(丁目なし)" : `#${s.chomeNum}`
          }`,
        });
      }
    }
  }

  // --------------------------------------------------------------------------
  // 座標差分・COORD_EXT・NO_COORD 構築（項目 7） & 25 列バイナリ生成（項目 8）
  // --------------------------------------------------------------------------
  const M = orderedMunis.length;
  const O = allOazas.length;
  const S = allSlots.length;
  const P = poolChars.length;

  const strPool = Uint16Array.from(poolChars);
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

  let oazaCursor = 0;
  for (let i = 0; i < M; i++) {
    const m = orderedMunis[i]!;
    muniKeySpan[i] = m.keySpan;
    muniNameSpan[i] = m.nameSpan;
    muniOazaStart[i] = oazaCursor;
    oazaCursor += m.oazas.length;
    muniBaseLat[i] = m.baseLat;
    muniBaseLon[i] = m.baseLon;
    muniLgCode5[i] = m.lgCode5;
    muniParentMuni[i] = m.parentMuniIdx;
    muniWardStart[i] = m.wardStart;
    muniParentRel[i] = m.parentRel;
    muniPrefIdx[i] = m.prefIdx;
    muniWardCount[i] = m.wardCount;
    muniFlags[i] =
      (m.isParentCity ? 0x01 : 0) |
      (m.isWard ? 0x02 : 0) |
      (m.isSpecialWard ? 0x04 : 0);
  }
  muniOazaStart[M] = oazaCursor;

  const oazaKeySpan = new Uint32Array(O);
  const oazaNameSpan = new Uint32Array(O);
  const oazaSlotStart = new Uint32Array(O + 1);
  const oazaParentRel = new Uint16Array(O);
  const oazaSuffixType = new Uint8Array(O);
  const oazaFlags = new Uint8Array(O);

  let slotCursor = 0;
  for (let i = 0; i < O; i++) {
    const o = allOazas[i]!;
    oazaKeySpan[i] = o.keySpan;
    oazaNameSpan[i] = o.nameSpan;
    oazaSlotStart[i] = slotCursor;
    slotCursor += o.slots.length;
    oazaParentRel[i] = o.parentRel;
    oazaSuffixType[i] = o.suffixType;
    oazaFlags[i] = o.syntheticPoint ? 0x01 : 0x00;
  }
  oazaSlotStart[O] = slotCursor;

  const slotDLat = new Int16Array(S);
  const slotDLon = new Int16Array(S);
  const slotChomeNum = new Uint16Array(S);
  const slotMachiazaId = new Uint32Array(S);

  const extLatList: number[] = [];
  const extLonList: number[] = [];
  const extOutliers: Array<{
    label: string;
    dy: number;
    dx: number;
    maxAbs: number;
    lat: number;
    lon: number;
  }> = [];
  let noCoordCount = 0;

  for (let i = 0; i < S; i++) {
    const entry = allSlots[i]!;
    const s = entry.slot;
    slotChomeNum[i] = s.chomeNum;
    slotMachiazaId[i] = s.machiazaId;

    if (s.qLat === null || s.qLon === null) {
      slotDLat[i] = -32768;
      slotDLon[i] = -1; // NO_COORD
      noCoordCount++;
    } else {
      const m = orderedMunis[entry.muniIdx]!;
      const dy = s.qLat - m.baseLat;
      const dx = s.qLon - m.baseLon;
      if (dy >= -32767 && dy <= 32767 && dx >= -32767 && dx <= 32767) {
        slotDLat[i] = dy;
        slotDLon[i] = dx;
      } else {
        const extIdx = extLatList.length;
        extLatList.push(s.qLat);
        extLonList.push(s.qLon);
        slotDLat[i] = -32768;
        slotDLon[i] = (extIdx << 16) >> 16; // Int16 bit representation of uint16 extIdx
        extOutliers.push({
          label: entry.label,
          dy,
          dx,
          maxAbs: Math.max(Math.abs(dy), Math.abs(dx)),
          lat: s.qLat / 10000,
          lon: s.qLon / 10000,
        });
      }
    }
  }

  const E = extLatList.length;
  const extLat = Int32Array.from(extLatList);
  const extLon = Int32Array.from(extLonList);
  extOutliers.sort((a, b) => b.maxAbs - a.maxAbs);

  // 25 列バイナリ構築
  const sections: Array<[number, number, boolean, ArrayBufferView & { length: number }]> = [
    [0x0001, 0x00, true, strPool],
    [0x0002, 0x00, true, muniKeySpan],
    [0x0002, 0x01, true, muniNameSpan],
    [0x0002, 0x02, true, muniOazaStart],
    [0x0002, 0x03, true, muniBaseLat],
    [0x0002, 0x04, true, muniBaseLon],
    [0x0002, 0x05, true, muniLgCode5],
    [0x0002, 0x06, true, muniParentMuni],
    [0x0002, 0x07, true, muniWardStart],
    [0x0002, 0x08, true, muniParentRel],
    [0x0002, 0x09, true, muniPrefIdx],
    [0x0002, 0x0a, true, muniWardCount],
    [0x0002, 0x0b, true, muniFlags],
    [0x0003, 0x00, true, oazaKeySpan],
    [0x0003, 0x01, true, oazaNameSpan],
    [0x0003, 0x02, true, oazaSlotStart],
    [0x0003, 0x03, true, oazaParentRel],
    [0x0003, 0x04, true, oazaSuffixType],
    [0x0003, 0x05, true, oazaFlags],
    [0x0004, 0x00, true, slotDLat],
    [0x0004, 0x01, true, slotDLon],
    [0x0004, 0x02, true, slotChomeNum],
    [0x0004, 0x03, true, slotMachiazaId],
  ];
  if (E > 0) {
    sections.push([0x0005, 0x00, true, extLat], [0x0005, 0x01, true, extLon]);
  }

  const headerAndDirBytes = 64 + 16 * sections.length;
  let totalRawBytes = headerAndDirBytes;
  let cursor = align8(headerAndDirBytes);
  const layout = sections.map(([tId, cId, req, arr]) => {
    const id = (((req ? 0x80000000 : 0) | (tId << 8) | cId) >>> 0);
    const byteOffset = cursor;
    const byteLength = arr.byteLength;
    const elemCount = arr.length;
    totalRawBytes += byteLength;
    cursor += align8(byteLength);
    return { id, byteOffset, byteLength, elemCount, arr };
  });

  const totalAlignedBytes = cursor;
  const binBuf = Buffer.alloc(totalAlignedBytes);
  const dv = new DataView(binBuf.buffer, binBuf.byteOffset, binBuf.byteLength);

  dv.setUint32(0x00, 0x4a47454f, false); // "JGEO"
  dv.setUint16(0x04, 1, true);
  dv.setUint16(0x06, 0, true);
  dv.setUint32(0x08, E > 0 ? 0x08 : 0x00, true);
  dv.setUint32(0x0c, totalAlignedBytes, true);
  dv.setUint32(0x10, 10000, true);
  dv.setUint32(0x14, 20261214, true);
  dv.setUint16(0x18, layout.length, true);
  dv.setUint16(0x1a, 64, true);
  dv.setUint32(0x1c, 0, true);
  dv.setUint32(0x20, 0x01, true); // bit0 = ABR
  dv.setUint32(0x24, 47, true);
  dv.setUint32(0x28, M, true);
  dv.setUint32(0x2c, O, true);
  dv.setUint32(0x30, S, true);
  dv.setUint32(0x34, E, true);

  for (let i = 0; i < layout.length; i++) {
    const sec = layout[i]!;
    const base = 0x40 + i * 16;
    dv.setUint32(base + 0x00, sec.id, true);
    dv.setUint32(base + 0x04, sec.byteOffset, true);
    dv.setUint32(base + 0x08, sec.byteLength, true);
    dv.setUint32(base + 0x0c, sec.elemCount, true);
    binBuf.set(
      new Uint8Array(sec.arr.buffer, sec.arr.byteOffset, sec.arr.byteLength),
      sec.byteOffset,
    );
  }

  // 圧縮計測（項目 8）
  const brotliQ6 = zlib.brotliCompressSync(binBuf, {
    params: {
      [zlib.constants.BROTLI_PARAM_QUALITY]: 6,
      [zlib.constants.BROTLI_PARAM_LGWIN]: 22,
    },
  });
  const brotliQ11 = zlib.brotliCompressSync(binBuf, {
    params: {
      [zlib.constants.BROTLI_PARAM_QUALITY]: 11,
      [zlib.constants.BROTLI_PARAM_LGWIN]: 22,
    },
  });
  const gzipL9 = zlib.gzipSync(binBuf, { level: 9 });

  // --------------------------------------------------------------------------
  // 各種集計値まとめ
  // --------------------------------------------------------------------------
  const parentCityCount = orderedMunis.filter((m) => m.isParentCity).length;
  const wardCountTotal = orderedMunis.filter((m) => m.isWard).length;
  const specialWardCount = orderedMunis.filter((m) => m.isSpecialWard).length;
  const generalMuniCount = M - parentCityCount - wardCountTotal - specialWardCount;

  const standaloneOazaCount = allOazas.filter((o) => o.isStandalone).length;
  const chomeOazaCount = allOazas.filter((o) => o.hasChome).length;
  const noChomeCoexistCount = allOazas.filter((o) => o.hasNoChomeArea).length;
  const syntheticPointCount = allOazas.filter((o) => o.syntheticPoint).length;
  const fromKoazaOnlyCount = allOazas.filter((o) => o.fromKoazaOnly).length;
  const allMissingMunis = orderedMunis.filter((m) => m.allCoordsMissing);

  const officialHomonyms = collisions.filter((c) => c.category === "official-homonym");
  const prefixStripCollisions = collisions.filter((c) => c.category === "oaza-prefix-strip");
  const unapprovedFoldCollisions = collisions.filter((c) => c.category === "unapproved-fold");

  const elapsedSec = ((Date.now() - startMs) / 1000).toFixed(2);
  const fmt = (n: number): string => n.toLocaleString("en-US");
  const pct = (part: number, whole: number): string =>
    whole === 0 ? "0.00%" : `${((part / whole) * 100).toFixed(2)}%`;

  // --------------------------------------------------------------------------
  // Markdown レポート生成
  // --------------------------------------------------------------------------
  const lines: string[] = [];
  lines.push("# JGeoBin v1.0 — デジタル庁 ABR 実データ監査レポート");
  lines.push("");
  lines.push(`- 実行日時: ${new Date().toISOString()}`);
  lines.push("- 入力元: ABR 入力ルート（ローカルパスは非掲載）");
  lines.push(`- 処理時間: ${elapsedSec} 秒`);
  lines.push(
    `- 読み込みファイル: 町字マスター ${loadedTownFiles.length} 件 / 位置参照拡張 ${loadedPosFiles.length} 件` +
      (skippedFiles.length > 0 ? ` / スキップ ${skippedFiles.length} 件` : ""),
  );
  lines.push(`- 対象都道府県数: **${prefIdxSet.size} / 47**`);
  lines.push(
    `- 原典町字マスター総行数: ${fmt(totalRawTownRows)} 行（うち廃止レコード ${fmt(abolishedRowCount)} 行は${
      opts.includeAbolished ? "含める" : "除外"
    }、大字・小字ともに空 ${fmt(emptyOazaAndKoazaCount)} 行、小字欄の地割検出 ${fmt(koazaChiwariRowCount)} 行）`,
  );
  lines.push("");

  // 1. 実件数と展開後メモリ試算
  lines.push("## 1. 実件数と展開後メモリ試算");
  lines.push("");
  lines.push("| 指標 | 実測値 | 備考 |");
  lines.push("| :--- | ---: | :--- |");
  lines.push(`| 都道府県数 | ${prefIdxSet.size} | 仕様上限 47（今回入力に含まれる県数） |`);
  lines.push(
    `| 自治体総数 \`M\` | ${fmt(M)} | 一般市区町村 ${fmt(generalMuniCount)} / 特別区 ${fmt(specialWardCount)} / 政令市親市 ${fmt(parentCityCount)} / 行政区 ${fmt(wardCountTotal)}（上限 65,535） |`,
  );
  lines.push(`| 町字グループ数 \`O\` | ${fmt(O)} | 単独大字 ${fmt(standaloneOazaCount)}（うち小字群のみ合成 ${fmt(fromKoazaOnlyCount)}）/ 丁目あり ${fmt(chomeOazaCount)} |`);
  lines.push(`| 丁目なし区域併存（\`0xFFFE\`） | ${fmt(noChomeCoexistCount)} | 同一町字内で丁目あり＋丁目なし区域が併存するグループ数 |`);
  lines.push(`| スロット総数 \`S\` | ${fmt(S)} | 先頭代表点 \`0xFFFF\` 含む（平均 ${(O > 0 ? S / O : 0).toFixed(2)} スロット/グループ） |`);
  lines.push(`| \`STR_POOL\` 総 UTF-16 単位数 \`P\` | ${fmt(P)} | 上限 16,777,215（ユニーク文字列 ${fmt(internMap.size)} 件） |`);
  lines.push(`| \`COORD_EXT\` 件数 \`E\` | ${fmt(E)} | 上限 65,535（セクション数 ${sections.length}） |`);
  lines.push(
    `| 展開後総バイト数（実 / 8B整列後） | ${fmt(totalRawBytes)} B / **${fmt(totalAlignedBytes)} B** | ${(totalAlignedBytes / (1024 * 1024)).toFixed(3)} MiB |`,
  );
  lines.push("");

  lines.push("### 原典 `machiaza_type` / `rep_srid` 分布");
  lines.push("");
  lines.push(
    `- \`machiaza_type\`: ${[...machiazaTypeCounts.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([k, v]) => `type=${k}: ${fmt(v)}行`)
      .join(" / ")}`,
  );
  lines.push(
    `- \`rep_srid\`: ${
      sridCounts.size > 0
        ? [...sridCounts.entries()].map(([k, v]) => `${k}: ${fmt(v)}行`).join(" / ")
        : "（位置参照拡張データなし）"
    }`,
  );
  lines.push("");

  // 2. JIS X 0402 検査数字の全件突合
  lines.push("## 2. JIS X 0402（6桁地方公共団体コード）検査数字の全件突合");
  lines.push("");
  lines.push(`- 検査対象ユニーク団体コード数: **${fmt(seenLgCodes.size)} 件**`);
  lines.push(`- モジュラス 11（重み \`6,5,4,3,2\`、\`(11 - sum % 11) % 10\`）不一致件数: **${fmt(jisMismatches.length)} 件**`);
  if (jisMismatches.length > 0) {
    lines.push("");
    lines.push("| lg_code | 算出検査数字 | 原典6桁目 | 自治体 |");
    lines.push("| :--- | :---: | :---: | :--- |");
    for (const m of jisMismatches.slice(0, 30)) {
      lines.push(`| \`${m.lgCode}\` | ${m.expected} | ${m.actual} | ${m.label} |`);
    }
  }
  lines.push("");

  // 3. 2層正規化＋FOLD 初期表での衝突監査
  lines.push("## 3. 2層正規化＋`FOLD` 初期表での衝突監査");
  lines.push("");
  lines.push("| 衝突区分 | 件数 | 説明 |");
  lines.push("| :--- | ---: | :--- |");
  lines.push(`| ① 正式な同名町字 | ${fmt(officialHomonyms.length)} | 原典表記自体が同一（大字コード4桁違い等） |`);
  lines.push(`| ② 「大字／字」除去のみによる衝突 | ${fmt(prefixStripCollisions.length)} | 先頭の「大字」「字」除去で同一化 |`);
  lines.push(`| ③ \`FOLD\` 写像に起因する未承認衝突 | **${fmt(unapprovedFoldCollisions.length)}** | \`FOLD\` 変換によって初めて同一化（承認済み ${fmt(unapprovedFoldCollisions.filter((c) => c.approved).length)} 件） |`);
  lines.push("");

  if (unapprovedFoldCollisions.length > 0) {
    lines.push("### ③ `FOLD` 写像に起因する衝突一覧（全件）");
    lines.push("");
    lines.push("| lg_code | 自治体 | 正規化キー | 衝突した表記（大字コード） | FOLD 前比較 | 承認済 |");
    lines.push("| :--- | :--- | :--- | :--- | :--- | :---: |");
    for (const c of unapprovedFoldCollisions) {
      lines.push(
        `| \`${c.lgCode}\` | ${c.muniLabel} | \`${c.searchKey}\` | ${c.names.join(" / ")} | ${c.foldDetail} | ${c.approved ? "Yes" : "No"} |`,
      );
    }
    lines.push("");
  }

  if (prefixStripCollisions.length > 0) {
    lines.push(`### ② 「大字／字」除去衝突（先頭最大 30 件 / 全 ${fmt(prefixStripCollisions.length)} 件）`);
    lines.push("");
    lines.push("| lg_code | 自治体 | 正規化キー | 衝突した表記（大字コード） |");
    lines.push("| :--- | :--- | :--- | :--- |");
    for (const c of prefixStripCollisions.slice(0, 30)) {
      lines.push(`| \`${c.lgCode}\` | ${c.muniLabel} | \`${c.searchKey}\` | ${c.names.join(" / ")} |`);
    }
    lines.push("");
  }

  if (officialHomonyms.length > 0) {
    lines.push(`### ① 正式な同名町字（先頭最大 30 件 / 全 ${fmt(officialHomonyms.length)} 件）`);
    lines.push("");
    lines.push("| lg_code | 自治体 | 正規化キー | 衝突した表記（大字コード） |");
    lines.push("| :--- | :--- | :--- | :--- |");
    for (const c of officialHomonyms.slice(0, 30)) {
      lines.push(`| \`${c.lgCode}\` | ${c.muniLabel} | \`${c.searchKey}\` | ${c.names.join(" / ")} |`);
    }
    lines.push("");
  }

  // 4. 町字名末尾の漢数字と suffixType の境界調査
  lines.push("## 4. 町字名末尾の漢数字と `suffixType` の境界調査");
  lines.push("");
  lines.push(`- 町字名末尾が漢数字（\`〇零一..九十百\`）かつ \`suffixType !== 0\` のグループ数: **${fmt(trailingKanjiNumGroups.length)} 件**`);
  lines.push(`- 同一グループ内で複数 \`suffixType\` が混在するグループ数: **${fmt(multiSuffixGroups.length)} 件**`);
  if (trailingKanjiNumGroups.length > 0) {
    lines.push("");
    lines.push("| lg_code | 自治体 | 町字名 | suffixType | 丁目/地割サンプル |");
    lines.push("| :--- | :--- | :--- | :---: | :--- |");
    for (const g of trailingKanjiNumGroups) {
      lines.push(`| \`${g.lgCode}\` | ${g.muniLabel} | \`${g.oaza}\` | ${g.suffixType} | \`${g.sampleChome}\` |`);
    }
  }
  if (multiSuffixGroups.length > 0) {
    lines.push("");
    lines.push("### 複数 `suffixType` 混在グループ一覧");
    for (const g of multiSuffixGroups.slice(0, 30)) {
      lines.push(`- ${g.label}: suffixTypes = [${g.types.join(", ")}]`);
    }
  }
  lines.push("");

  // 5. machiaza_id の境界検査
  lines.push("## 5. `machiaza_id` の境界検査");
  lines.push("");
  lines.push(`- \`0\`（\`0000000\`）の件数: **${fmt(machiazaZeroCount)} 件**`);
  if (machiazaZeroSamples.length > 0) {
    lines.push(`  - 例: ${machiazaZeroSamples.join(" / ")}`);
  }
  lines.push(`- 欠損または非数値の件数: **${fmt(machiazaMissingCount)} 件**`);
  lines.push(`- 7 桁超過（\`> 9,999,999\`）の件数: **${fmt(machiazaOver7DigitsCount)} 件**`);
  if (machiazaOver7Samples.length > 0) {
    lines.push(`  - 例: ${machiazaOver7Samples.join(" / ")}`);
  }
  lines.push(`- 同一自治体内の \`machiaza_id\` 重複キー数: **${fmt(machiazaDupWithinMuni)} 件**（住居表示あり/なし併存等）`);
  if (machiazaDupWithinMuniSamples.length > 0) {
    lines.push(`  - 例: ${machiazaDupWithinMuniSamples.join(", ")}`);
  }
  lines.push(`- 全国横断（複数自治体間）での \`machiaza_id\` 値重複数: **${fmt(machiazaDupNational)} 件**（自治体コードと組で一意）`);
  lines.push("");

  // 6. 探索・索引上限の検証
  lines.push("## 6. 探索・索引上限の検証");
  lines.push("");
  lines.push(`- \`MUNI\` 検索ブロック内の真接頭辞ペア数: **${fmt(muniTruePrefixPairs.length)} 件**`);
  if (muniTruePrefixPairs.length > 0) {
    for (const p of muniTruePrefixPairs.slice(0, 20)) {
      lines.push(`  - [${p.block}] \`${p.parent}\` → \`${p.child}\``);
    }
  }
  lines.push(`- \`MUNI.parentRel\` 最大距離: **${fmt(maxMuniParentRel)}**（上限 65,535 → ${maxMuniParentRel <= 65535 ? "OK" : "NG"}）`);
  lines.push(`- \`OAZA.parentRel\` 最大距離: **${fmt(maxOazaParentRel)}**（上限 65,535 → ${maxOazaParentRel <= 65535 ? "OK" : "NG"}）`);
  lines.push(`- 1 グループあたり最大スロット数: **${fmt(maxSlotsPerGroup)}**（${maxSlotsGroupLabel || "なし"}）`);
  lines.push(
    `- 実在郡名（ユニーク ${fmt(counties.size)} 件）の最大 UTF-16 コード単位長: **${maxCountyLen} 単位**（最大走査幅 8 単位 → ${
      maxCountyLen <= 8 ? "OK" : "要拡大"
    } / 最長例: ${longestCounties.slice(0, 10).join("、") || "なし"}）`,
  );
  lines.push("");

  // 7. 座標差分・COORD_EXT・NO_COORD・特殊地域の実測
  lines.push("## 7. 座標差分・`COORD_EXT`・`NO_COORD`・特殊地域の実測");
  lines.push("");
  lines.push(`- \`COORD_EXT\` 発生件数 \`E\`: **${fmt(E)} 件**（上限 65,535 → ${E <= 65535 ? "OK" : "NG"}、全スロット比 ${pct(E, S)}）`);
  lines.push(`- 座標欠損（\`NO_COORD\`）スロット数: **${fmt(noCoordCount)} 件**（全スロット比 ${pct(noCoordCount, S)}）`);
  lines.push(`- 合成代表点（\`OAZA.flags.bit0 = 1\`）グループ数: **${fmt(syntheticPointCount)} 件**（全 OAZA 比 ${pct(syntheticPointCount, O)}）`);
  lines.push(
    `- 全スロット座標欠損の自治体数: **${fmt(allMissingMunis.length)} 件**` +
      (allMissingMunis.length > 0
        ? `（例: ${allMissingMunis
            .slice(0, 10)
            .map((m) => `${m.prefName}${m.cityName}${m.wardName}`)
            .join("、")}）`
        : ""),
  );
  lines.push("");

  if (extOutliers.length > 0) {
    lines.push("### `COORD_EXT` 外れ値上位 15 件");
    lines.push("");
    lines.push("| 順位 | スロット | dy (×1e-4°) | dx (×1e-4°) | 緯度 | 経度 |");
    lines.push("| ---: | :--- | ---: | ---: | ---: | ---: |");
    for (let i = 0; i < Math.min(15, extOutliers.length); i++) {
      const o = extOutliers[i]!;
      lines.push(`| ${i + 1} | ${o.label} | ${o.dy} | ${o.dx} | ${o.lat.toFixed(4)} | ${o.lon.toFixed(4)} |`);
    }
    lines.push("");
  }

  lines.push("### 特殊地域・特殊文字");
  lines.push("");
  lines.push(
    `- 北方領土 6 村（\`01695..01700\`）レコード: **${
      northernTerritoriesFound.size > 0
        ? [...northernTerritoriesFound.entries()].map(([k, v]) => `${k}(${v}行)`).join(" / ")
        : "0 件"
    }**`,
  );
  lines.push(`- 境界未定地レコード: **${fmt(boundaryUndeterminedSamples.length)} 件**`);
  if (boundaryUndeterminedSamples.length > 0) {
    for (const s of boundaryUndeterminedSamples.slice(0, 10)) lines.push(`  - ${s}`);
  }
  lines.push(`- 私用領域（PUA: \`U+E000..U+F8FF\`）文字種数: **${fmt(puaChars.size)} 種**`);
  if (puaChars.size > 0) {
    for (const [cp, info] of puaChars) {
      lines.push(`  - \`U+${cp.toString(16).toUpperCase().padStart(4, "0")}\` (${info.count}回、例: ${info.sample})`);
    }
  }
  lines.push(`- サロゲートペア文字（BMP外）種数: **${fmt(surrogateChars.size)} 種**`);
  if (surrogateChars.size > 0) {
    for (const [cp, info] of [...surrogateChars.entries()].sort((a, b) => b[1].count - a[1].count).slice(0, 30)) {
      lines.push(
        `  - \`U+${cp.toString(16).toUpperCase().padStart(5, "0")}\`「${info.char}」 (${info.count}回、例: ${info.sample})`,
      );
    }
  }
  lines.push("");

  // 8. 実データ配列での圧縮サイズ試算
  lines.push("## 8. 実データ配列での圧縮サイズ試算");
  lines.push("");
  lines.push("| 形式 | サイズ (Bytes) | MiB | 非圧縮比 |");
  lines.push("| :--- | ---: | ---: | ---: |");
  lines.push(`| 非圧縮（${sections.length} 列・8B整列済） | ${fmt(totalAlignedBytes)} | ${(totalAlignedBytes / 1048576).toFixed(3)} | 100.00% |`);
  lines.push(`| Brotli q6 (lgwin=22) | ${fmt(brotliQ6.byteLength)} | ${(brotliQ6.byteLength / 1048576).toFixed(3)} | ${pct(brotliQ6.byteLength, totalAlignedBytes)} |`);
  lines.push(`| Brotli q11 (lgwin=22) | ${fmt(brotliQ11.byteLength)} | ${(brotliQ11.byteLength / 1048576).toFixed(3)} | ${pct(brotliQ11.byteLength, totalAlignedBytes)} |`);
  lines.push(`| gzip level 9 | ${fmt(gzipL9.byteLength)} | ${(gzipL9.byteLength / 1048576).toFixed(3)} | ${pct(gzipL9.byteLength, totalAlignedBytes)} |`);
  lines.push("");

  // 読み込みファイル一覧
  lines.push("## 付録: 読み込んだ入力ファイル一覧");
  lines.push("");
  lines.push("- 町字マスター: " + loadedTownFiles.map((f) => `\`${f}\``).join(", "));
  lines.push("- 位置参照拡張: " + (loadedPosFiles.length > 0 ? loadedPosFiles.map((f) => `\`${f}\``).join(", ") : "なし"));
  lines.push("");

  fs.mkdirSync(path.dirname(path.resolve(opts.outputPath)), { recursive: true });
  const report = lines.join("\n");
  if (/\b[a-z]:[\\/]|file:\/\/|\/(?:Users|home|tmp|private|var)\/|\\\\[^\\]+\\/i.test(report)) {
    throw new Error("Local path detected in audit report");
  }
  fs.writeFileSync(opts.outputPath, report, "utf8");

  console.log(`[JGeoBin ABR Audit] 完了 (${elapsedSec}s)`);
  console.log(
    `  Prefs=${prefIdxSet.size}, M=${M}, O=${O}, S=${S}, E=${E}, P=${P}, ` +
      `Raw=${totalAlignedBytes}B, Br(q6)=${brotliQ6.byteLength}B, Br(q11)=${brotliQ11.byteLength}B, Gz(9)=${gzipL9.byteLength}B`,
  );
  console.log(
    `  JIS不一致=${jisMismatches.length}, 未承認FOLD衝突=${unapprovedFoldCollisions.length}, ` +
      `末尾漢数字+suffix=${trailingKanjiNumGroups.length}, NO_COORD=${noCoordCount}`,
  );
}

main();
