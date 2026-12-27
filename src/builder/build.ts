import fs from "node:fs";
import { parseKanjiNumber } from "../core/chome-parser.ts";
import { computeJGeoBinCrc32 } from "../core/crc32.ts";
import { DEFAULT_FOLD, applyFold } from "../core/fold.ts";
import { preprocessLayer1 } from "../core/normalize.ts";
import { formatLgCode6 } from "../core/pref.ts";
import { isValidYmd } from "./sources.ts";
import {
  CSV_COLUMN_ALIASES,
  type PosField,
  type SupplementPosField,
  type TownField,
  buildHeaderIndex,
  collectCsvAndZipFiles,
  getField,
  parseCsvRows,
  readCsvEntriesFromZip,
} from "./zip-csv.ts";

export interface BuildOptions {
  readonly inputDir: string;
  readonly allowlistPath?: string;
  readonly supplementPosDir?: string;
  readonly dataDate: number;
  readonly logger?: (msg: string) => void;
}

export interface BuildResult {
  readonly binary: Buffer;
  readonly stats: {
    readonly muniCount: number;
    readonly oazaCount: number;
    readonly coordCount: number;
    readonly extCoordCount: number;
    readonly strPoolUnits: number;
    readonly totalBytes: number;
    readonly checksum: number;
    readonly noCoordCount: number;
    readonly supplementedCount: number;
    readonly puaWarnings: readonly string[];
  };
}

interface RawTownRow {
  readonly lgCode: string;
  readonly lgCode5: number;
  readonly machiazaIdStr: string;
  readonly machiazaIdNum: number | null;
  readonly pref: string;
  readonly city: string;
  readonly ward: string;
  readonly oazaCho: string;
  readonly chome: string;
  readonly chomeNumberStr: string;
  readonly koaza: string;
  readonly rsdtAddrFlg: string;
}

interface PosCoord {
  readonly qLat: number;
  readonly qLon: number;
}

interface SlotBuild {
  readonly chomeNum: number;
  readonly machiazaId: number;
  readonly qLat: number | null;
  readonly qLon: number | null;
}

interface OazaBuild {
  readonly lgCode: string;
  readonly lgCode5: number;
  readonly oazaCode4: string;
  readonly rawName: string;
  readonly nameWithoutPrefix: string;
  readonly layer1NoPrefix: string;
  readonly searchKey: string;
  readonly suffixType: number;
  readonly syntheticPoint: boolean;
  readonly slots: SlotBuild[];
  keySpan: number;
  nameSpan: number;
  parentRel: number;
}

interface MuniBuild {
  readonly lgCode: string;
  readonly lgCode5: number;
  readonly prefIdx: number;
  readonly prefName: string;
  readonly cityName: string;
  readonly wardName: string;
  readonly displayName: string;
  readonly searchKey: string;
  isParentCity: boolean;
  readonly isWard: boolean;
  readonly isSpecialWard: boolean;
  readonly parentLgCode5: number | null;
  parentMuniIdx: number;
  wardStart: number;
  wardCount: number;
  baseLat: number;
  baseLon: number;
  allCoordsMissing: boolean;
  readonly oazas: OazaBuild[];
  keySpan: number;
  nameSpan: number;
  parentRel: number;
}

const align8 = (x: number): number => Math.ceil(x / 8) * 8;
const KOAZA_CHIWARI_RE = /^第?[0-9０-９〇零一二三四五六七八九十百]+地割$/;

function compareUtf16(a: string, b: string): number {
  const limit = Math.min(a.length, b.length);
  for (let i = 0; i < limit; i++) {
    const diff = a.charCodeAt(i) - b.charCodeAt(i);
    if (diff !== 0) return diff;
  }
  return a.length - b.length;
}

function stripOazaPrefix(name: string): string {
  if (name.startsWith("大字") && name.length > 2) return name.slice(2);
  if (name.startsWith("字") && name.length > 1) return name.slice(1);
  return name;
}

function parseNumberToken(raw: string): number | null {
  const norm = preprocessLayer1(raw).replace(/^第/, "").replace(/(丁目|地割|丁)$/, "");
  if (/^\d+$/.test(norm)) {
    const n = Number(norm);
    return Number.isInteger(n) && n >= 0 && n <= 0xfffd ? n : null;
  }
  return parseKanjiNumber(norm);
}

function detectSuffixAndNumber(row: RawTownRow): {
  readonly suffixType: number;
  readonly chomeNum: number | null;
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
    return { suffixType, chomeNum: num };
  }
  if (row.koaza !== "" && KOAZA_CHIWARI_RE.test(row.koaza)) {
    const num = parseNumberToken(row.koaza);
    if (num !== null) return { suffixType: 3, chomeNum: num };
  }
  return { suffixType: 0, chomeNum: null };
}

function medianInt(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const n = sorted.length;
  if (n % 2 === 1) return sorted[(n - 1) / 2]!;
  return Math.round((sorted[n / 2 - 1]! + sorted[n / 2]!) / 2);
}

/**
 * §4.3 合成代表点（medoid）算出（循環依存なし）：
 * 配下有効スロットの平均緯度 meanLat 基準 cosLat で平面二乗距離を最小化。
 * タイブレーク：chomeNum -> machiazaId -> qLat -> qLon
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

function loadApprovedCollisions(allowlistPath?: string): Set<string> {
  const set = new Set<string>();
  if (!allowlistPath || !fs.existsSync(allowlistPath)) return set;
  const raw = JSON.parse(fs.readFileSync(allowlistPath, "utf8")) as {
    entries?: Array<{ lgCode5?: number; key?: string }>;
  };
  for (const e of raw.entries ?? []) {
    if (typeof e.lgCode5 === "number" && typeof e.key === "string") {
      set.add(`${e.lgCode5}:${e.key}`);
    }
  }
  return set;
}

function loadSupplementPos(dir?: string): Map<string, PosCoord> {
  const map = new Map<string, PosCoord>();
  if (!dir || !fs.existsSync(dir)) return map;
  const files = collectCsvAndZipFiles(dir);
  const ingest = (text: string): void => {
    let idx: Record<SupplementPosField, number> | null = null;
    parseCsvRows(text, (fields, rowIndex) => {
      if (rowIndex === 0) {
        const mapped = buildHeaderIndex(fields, CSV_COLUMN_ALIASES.supplementPos);
        if (mapped.pref >= 0 && mapped.city >= 0 && mapped.oazaCho >= 0 && mapped.lat >= 0 && mapped.lon >= 0) {
          idx = mapped;
        }
        return;
      }
      if (idx === null) return;
      const pref = getField(fields, idx.pref);
      const city = getField(fields, idx.city);
      const oaza = getField(fields, idx.oazaCho);
      const lat = Number(getField(fields, idx.lat));
      const lon = Number(getField(fields, idx.lon));
      if (!pref || !city || !oaza || !Number.isFinite(lat) || !Number.isFinite(lon)) return;
      const key = `${pref}|${city}|${applyFold(preprocessLayer1(stripOazaPrefix(oaza)), DEFAULT_FOLD)}`;
      if (!map.has(key)) {
        map.set(key, { qLat: Math.round(lat * 10000), qLon: Math.round(lon * 10000) });
      }
    });
  };
  for (const f of files) {
    if (f.isZip) {
      for (const ent of readCsvEntriesFromZip(f.filePath)) ingest(ent.content);
    } else {
      ingest(fs.readFileSync(f.filePath, "utf8"));
    }
  }
  return map;
}

export function buildJGeoBinFromAbr(options: BuildOptions): BuildResult {
  if (!isValidYmd(options.dataDate)) {
    throw new Error(`Invalid dataDate (expected YYYYMMDD): ${options.dataDate}`);
  }
  const log = options.logger ?? (() => {});
  const files = collectCsvAndZipFiles(options.inputDir);
  if (files.length === 0) {
    throw new Error(`No ABR CSV/ZIP files found in: ${options.inputDir}`);
  }

  const approvedKeys = loadApprovedCollisions(options.allowlistPath);
  const supplementPos = loadSupplementPos(options.supplementPosDir);

  const townRows: RawTownRow[] = [];
  const posByFullKey = new Map<string, PosCoord>();
  const posByShortKey = new Map<string, PosCoord>();
  const seenLgCodes = new Set<string>();
  const puaWarnings: string[] = [];
  const puaSeen = new Set<number>();

  const checkPua = (text: string, ctx: string): void => {
    for (let i = 0; i < text.length; i++) {
      const c = text.charCodeAt(i);
      if (c >= 0xe000 && c <= 0xf8ff && !puaSeen.has(c)) {
        puaSeen.add(c);
        const msg = `PUA character U+${c.toString(16).toUpperCase().padStart(4, "0")} detected (${ctx})`;
        puaWarnings.push(msg);
        log(`[WARN] ${msg}`);
      }
    }
  };

  const ingestCsv = (text: string): void => {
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
        } else if (tIdx.lgCode >= 0 && tIdx.machiazaId >= 0 && tIdx.oazaCho >= 0) {
          kind = "town";
          townIdx = tIdx;
        }
        return;
      }

      if (kind === "pos" && posIdx !== null) {
        const lgCode = getField(fields, posIdx.lgCode);
        const machiazaId = getField(fields, posIdx.machiazaId);
        const rsdt = getField(fields, posIdx.rsdtAddrFlg);
        const lat = Number(getField(fields, posIdx.repLat));
        const lon = Number(getField(fields, posIdx.repLon));
        if (!lgCode || !machiazaId || !Number.isFinite(lat) || !Number.isFinite(lon)) return;
        const coord: PosCoord = { qLat: Math.round(lat * 10000), qLon: Math.round(lon * 10000) };
        posByFullKey.set(`${lgCode}|${machiazaId}|${rsdt}`, coord);
        if (!posByShortKey.has(`${lgCode}|${machiazaId}`)) {
          posByShortKey.set(`${lgCode}|${machiazaId}`, coord);
        }
      } else if (kind === "town" && townIdx !== null) {
        if (getField(fields, townIdx.abltDate) !== "") return; // 廃止レコード除外
        const lgCode = getField(fields, townIdx.lgCode);
        if (!/^\d{6}$/.test(lgCode)) {
          throw new Error(`Invalid 6-digit lg_code: "${lgCode}"`);
        }
        const lgCode5 = Number(lgCode.slice(0, 5));
        if (!seenLgCodes.has(lgCode)) {
          seenLgCodes.add(lgCode);
          // §6.1: 全団体コードの 6 桁目検査数字検証
          if (formatLgCode6(lgCode5) !== lgCode) {
            throw new Error(`JIS X 0402 check digit mismatch: ${lgCode} !== ${formatLgCode6(lgCode5)}`);
          }
        }
        const machiazaIdStr = getField(fields, townIdx.machiazaId);
        const machiazaIdNum = /^\d+$/.test(machiazaIdStr) ? Number(machiazaIdStr) : null;
        const pref = getField(fields, townIdx.pref);
        const city = getField(fields, townIdx.city);
        const ward = getField(fields, townIdx.ward);
        const oazaCho = getField(fields, townIdx.oazaCho);
        const chome = getField(fields, townIdx.chome);
        const koaza = getField(fields, townIdx.koaza);

        checkPua(oazaCho, `${pref}${city}${ward}${oazaCho}`);
        checkPua(koaza, `${pref}${city}${ward}${oazaCho}${koaza}`);

        townRows.push({
          lgCode,
          lgCode5,
          machiazaIdStr,
          machiazaIdNum,
          pref,
          city,
          ward,
          oazaCho,
          chome,
          chomeNumberStr: getField(fields, townIdx.chomeNumber),
          koaza,
          rsdtAddrFlg: getField(fields, townIdx.rsdtAddrFlg),
        });
      }
    });
  };

  for (const f of files) {
    if (f.isZip) {
      for (const ent of readCsvEntriesFromZip(f.filePath)) ingestCsv(ent.content);
    } else {
      ingestCsv(fs.readFileSync(f.filePath, "utf8"));
    }
  }

  // 1) MUNI 登録（一般市区町村・特別区・行政区を登録後、(prefIdx, cityName) 単位で政令市親市を自動登録）
  const muniByLg5 = new Map<number, MuniBuild>();
  const wardGroupMinLg5 = new Map<string, { prefIdx: number; prefName: string; cityName: string; minLg5: number; wards: MuniBuild[] }>();

  for (const r of townRows) {
    const prefIdx = Math.floor(r.lgCode5 / 1000) - 1;
    if (prefIdx < 0 || prefIdx > 46) continue;
    if (!muniByLg5.has(r.lgCode5)) {
      const isWard = r.ward !== "";
      const isSpecialWard = !isWard && prefIdx === 12 && r.city.endsWith("区");
      const displayName = isWard ? r.ward : r.city;
      const entry: MuniBuild = {
        lgCode: r.lgCode,
        lgCode5: r.lgCode5,
        prefIdx,
        prefName: r.pref,
        cityName: r.city,
        wardName: r.ward,
        displayName,
        searchKey: applyFold(preprocessLayer1(displayName), DEFAULT_FOLD),
        isParentCity: false,
        isWard,
        isSpecialWard,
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
      };
      muniByLg5.set(r.lgCode5, entry);

      if (isWard) {
        const key = `${prefIdx}|${r.city}`;
        let grp = wardGroupMinLg5.get(key);
        if (!grp) {
          grp = { prefIdx, prefName: r.pref, cityName: r.city, minLg5: r.lgCode5, wards: [] };
          wardGroupMinLg5.set(key, grp);
        }
        if (r.lgCode5 < grp.minLg5) grp.minLg5 = r.lgCode5;
        grp.wards.push(entry);
      }
    }
  }

  // 全 20 政令市親市の登録（親市コード = 最小行政区コードの 10 の位切り捨て：例 27141->27140, 22138->22130）
  for (const grp of wardGroupMinLg5.values()) {
    const parentLg5 = Math.floor(grp.minLg5 / 10) * 10;
    for (const w of grp.wards) {
      (w as { parentLgCode5: number | null }).parentLgCode5 = parentLg5;
    }
    const existingParent = muniByLg5.get(parentLg5);
    if (existingParent) {
      existingParent.isParentCity = true;
    } else {
      muniByLg5.set(parentLg5, {
        lgCode: formatLgCode6(parentLg5),
        lgCode5: parentLg5,
        prefIdx: grp.prefIdx,
        prefName: grp.prefName,
        cityName: grp.cityName,
        wardName: "",
        displayName: grp.cityName,
        searchKey: applyFold(preprocessLayer1(grp.cityName), DEFAULT_FOLD),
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
    }
  }

  // 2) (lgCode5, oazaCode4, baseOaza) 単位で集約し、さらに suffixType ごとに分離（§4.2）
  interface RawGroup {
    readonly lgCode: string;
    readonly lgCode5: number;
    readonly oazaCode4: string;
    readonly rawName: string;
    readonly rows: RawTownRow[];
  }
  const groupsByMuni = new Map<number, Map<string, RawGroup>>();
  for (const r of townRows) {
    if (!muniByLg5.has(r.lgCode5)) continue;
    const baseName = r.oazaCho !== "" ? r.oazaCho : r.koaza;
    if (baseName === "") continue;
    const oazaCode4 = r.machiazaIdStr.length === 7 ? r.machiazaIdStr.slice(0, 4) : `_${baseName}`;
    const gKey = r.oazaCho !== "" ? `${oazaCode4}|${baseName}` : `K|${r.machiazaIdStr}|${baseName}`;

    let mMap = groupsByMuni.get(r.lgCode5);
    if (!mMap) {
      mMap = new Map<string, RawGroup>();
      groupsByMuni.set(r.lgCode5, mMap);
    }
    let grp = mMap.get(gKey);
    if (!grp) {
      grp = { lgCode: r.lgCode, lgCode5: r.lgCode5, oazaCode4, rawName: baseName, rows: [] };
      mMap.set(gKey, grp);
    }
    grp.rows.push(r);
  }

  let supplementedCount = 0;
  const lookupCoord = (muni: MuniBuild, r: RawTownRow, baseName: string): PosCoord | null => {
    const hit =
      posByFullKey.get(`${r.lgCode}|${r.machiazaIdStr}|${r.rsdtAddrFlg}`) ??
      posByShortKey.get(`${r.lgCode}|${r.machiazaIdStr}`);
    if (hit) return hit;
    if (supplementPos.size > 0) {
      const cityFull = muni.isWard ? `${muni.cityName}${muni.wardName}` : muni.cityName;
      const oazaFolded = applyFold(preprocessLayer1(stripOazaPrefix(baseName)), DEFAULT_FOLD);
      const sup =
        supplementPos.get(`${muni.prefName}|${cityFull}|${oazaFolded}`) ??
        supplementPos.get(`${muni.prefName}|${muni.displayName}|${oazaFolded}`);
      if (sup) {
        supplementedCount++;
        return sup;
      }
    }
    return null;
  };

  // 3) OAZA・SLOT 構築 & medoid 確定（Step ①）
  for (const [lg5, gMap] of groupsByMuni) {
    const muni = muniByLg5.get(lg5)!;
    for (const grp of gMap.values()) {
      const bySuffix = new Map<number, Map<number, SlotBuild>>();
      const noChomeDirect: Array<{ row: RawTownRow; coord: PosCoord | null }> = [];
      const koazaOnly: Array<{ row: RawTownRow; coord: PosCoord | null }> = [];

      for (const row of grp.rows) {
        const det = detectSuffixAndNumber(row);
        const coord = lookupCoord(muni, row, grp.rawName);
        if (det.chomeNum !== null && det.suffixType !== 0) {
          let sMap = bySuffix.get(det.suffixType);
          if (!sMap) {
            sMap = new Map<number, SlotBuild>();
            bySuffix.set(det.suffixType, sMap);
          }
          const prev = sMap.get(det.chomeNum);
          if (!prev || (prev.qLat === null && coord !== null)) {
            sMap.set(det.chomeNum, {
              chomeNum: det.chomeNum,
              machiazaId: row.machiazaIdNum ?? 0,
              qLat: coord ? coord.qLat : null,
              qLon: coord ? coord.qLon : null,
            });
          }
        } else if (row.oazaCho !== "" && row.koaza !== "") {
          koazaOnly.push({ row, coord });
        } else {
          noChomeDirect.push({ row, coord });
        }
      }

      const stripped = stripOazaPrefix(grp.rawName);
      const layer1NoPrefix = preprocessLayer1(stripped);
      const searchKey = applyFold(layer1NoPrefix, DEFAULT_FOLD);

      if (bySuffix.size === 0) {
        // 単独大字（1 スロット 0xFFFF のみ）
        const slots: SlotBuild[] = [];
        let syntheticPoint = false;
        if (noChomeDirect.length > 0) {
          const picked = noChomeDirect.find((x) => x.coord !== null) ?? noChomeDirect[0]!;
          slots.push({
            chomeNum: 0xffff,
            machiazaId: picked.row.machiazaIdNum ?? 0,
            qLat: picked.coord ? picked.coord.qLat : null,
            qLon: picked.coord ? picked.coord.qLon : null,
          });
        } else {
          const subSlots: SlotBuild[] = koazaOnly.map((x) => ({
            chomeNum: 0xfffe,
            machiazaId: x.row.machiazaIdNum ?? 0,
            qLat: x.coord ? x.coord.qLat : null,
            qLon: x.coord ? x.coord.qLon : null,
          }));
          const med = computeMedoid(subSlots);
          slots.push({
            chomeNum: 0xffff,
            machiazaId: 0,
            qLat: med ? med.qLat : null,
            qLon: med ? med.qLon : null,
          });
          syntheticPoint = true;
        }
        muni.oazas.push({
          lgCode: grp.lgCode,
          lgCode5: grp.lgCode5,
          oazaCode4: grp.oazaCode4,
          rawName: grp.rawName,
          nameWithoutPrefix: stripped,
          layer1NoPrefix,
          searchKey,
          suffixType: 0,
          syntheticPoint,
          slots,
          keySpan: 0,
          nameSpan: 0,
          parentRel: 0,
        });
      } else {
        // suffixType ごとに別 OAZA グループへ分離（岩手県 16 件の丁目/地割混在対応）
        const sortedSuffixes = [...bySuffix.keys()].sort((a, b) => a - b);
        for (let sIdx = 0; sIdx < sortedSuffixes.length; sIdx++) {
          const st = sortedSuffixes[sIdx]!;
          const numberedSlots = [...bySuffix.get(st)!.values()].sort(
            (a, b) => a.chomeNum - b.chomeNum,
          );
          const extraSubSlots: SlotBuild[] = [...numberedSlots];

          // 丁目なし区域（0xFFFE）は先頭 suffixType グループに紐づける
          if (sIdx === 0 && (noChomeDirect.length > 0 || koazaOnly.length > 0)) {
            if (noChomeDirect.length > 0) {
              const picked = noChomeDirect.find((x) => x.coord !== null) ?? noChomeDirect[0]!;
              extraSubSlots.push({
                chomeNum: 0xfffe,
                machiazaId: picked.row.machiazaIdNum ?? 0,
                qLat: picked.coord ? picked.coord.qLat : null,
                qLon: picked.coord ? picked.coord.qLon : null,
              });
            } else {
              const koazaSlots: SlotBuild[] = koazaOnly.map((x) => ({
                chomeNum: 0xfffe,
                machiazaId: x.row.machiazaIdNum ?? 0,
                qLat: x.coord ? x.coord.qLat : null,
                qLon: x.coord ? x.coord.qLon : null,
              }));
              const medK = computeMedoid(koazaSlots);
              extraSubSlots.push({
                chomeNum: 0xfffe,
                machiazaId: 0,
                qLat: medK ? medK.qLat : null,
                qLon: medK ? medK.qLon : null,
              });
            }
          }

          const med = computeMedoid(extraSubSlots);
          const slots: SlotBuild[] = [
            {
              chomeNum: 0xffff,
              machiazaId: 0, // 合成代表点は格納 0
              qLat: med ? med.qLat : null,
              qLon: med ? med.qLon : null,
            },
            ...extraSubSlots,
          ];
          muni.oazas.push({
            lgCode: grp.lgCode,
            lgCode5: grp.lgCode5,
            oazaCode4: grp.oazaCode4,
            rawName: grp.rawName,
            nameWithoutPrefix: stripped,
            layer1NoPrefix,
            searchKey,
            suffixType: st,
            syntheticPoint: true,
            slots,
            keySpan: 0,
            nameSpan: 0,
            parentRel: 0,
          });
        }
      }
    }
  }

  // 4) 自治体基準点（Step ② 一般自治体・行政区 -> Step ③ 政令市親市 -> 全欠損時の県内中央値）
  const prefBaseLats: number[][] = Array.from({ length: 47 }, () => []);
  const prefBaseLons: number[][] = Array.from({ length: 47 }, () => []);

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
    } else {
      m.baseLat = medianInt(lats);
      m.baseLon = medianInt(lons);
      prefBaseLats[m.prefIdx]!.push(m.baseLat);
      prefBaseLons[m.prefIdx]!.push(m.baseLon);
    }
  }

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
    } else {
      m.baseLat = medianInt(lats);
      m.baseLon = medianInt(lons);
    }
  }

  // 全欠損自治体は同一都道府県の有効自治体中央値（県も空なら 0, 0）を格納しつつ bit3=1
  for (const m of muniByLg5.values()) {
    if (!m.allCoordsMissing) continue;
    const pLats = prefBaseLats[m.prefIdx]!;
    const pLons = prefBaseLons[m.prefIdx]!;
    m.baseLat = pLats.length > 0 ? medianInt(pLats) : 0;
    m.baseLon = pLons.length > 0 ? medianInt(pLons) : 0;
  }

  // 5) MUNI 物理配置（県ごと非行政区ブロック -> 親市ごと行政区ブロック）
  const orderedMunis: MuniBuild[] = [];
  const muniSearchBlocks: Array<{ start: number; end: number }> = [];

  for (let p = 0; p < 47; p++) {
    const nonWards = [...muniByLg5.values()]
      .filter((m) => m.prefIdx === p && !m.isWard)
      .sort((a, b) => compareUtf16(a.searchKey, b.searchKey) || a.lgCode5 - b.lgCode5);
    const nwStart = orderedMunis.length;
    for (const m of nonWards) orderedMunis.push(m);
    const nwEnd = orderedMunis.length;
    if (nwEnd > nwStart) muniSearchBlocks.push({ start: nwStart, end: nwEnd });

    for (let idx = nwStart; idx < nwEnd; idx++) {
      const parent = orderedMunis[idx]!;
      if (!parent.isParentCity) continue;
      const wards = [...muniByLg5.values()]
        .filter((w) => w.isWard && w.parentLgCode5 === parent.lgCode5)
        .sort((a, b) => compareUtf16(a.searchKey, b.searchKey) || a.lgCode5 - b.lgCode5);
      if (wards.length > 255) {
        throw new RangeError(`wardCount exceeds 255 for ${parent.displayName}`);
      }
      const wStart = orderedMunis.length;
      for (const w of wards) {
        w.parentMuniIdx = idx;
        orderedMunis.push(w);
      }
      parent.wardStart = wStart;
      parent.wardCount = wards.length;
      if (wards.length > 0) {
        muniSearchBlocks.push({ start: wStart, end: wStart + wards.length });
      }
    }
  }

  // 6) STR_POOL インターン・OAZA ソート・未承認 FOLD 衝突検証・parentRel 算出
  const poolChars: number[] = [];
  const internMap = new Map<string, number>();

  const internString = (s: string): number => {
    const hit = internMap.get(s);
    if (hit !== undefined) return hit;
    if (s.length < 1 || s.length > 255) {
      throw new RangeError(`String length out of 1..255: "${s}" (${s.length})`);
    }
    const off = poolChars.length;
    if (off + s.length > 0x00ff_ffff) {
      throw new RangeError(`STR_POOL overflow (> 0x00FF_FFFF)`);
    }
    for (let i = 0; i < s.length; i++) poolChars.push(s.charCodeAt(i));
    const span = ((s.length << 24) | off) >>> 0;
    internMap.set(s, span);
    return span;
  };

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
        if (dist > 65535) throw new RangeError(`MUNI.parentRel overflow: ${dist}`);
        cur.parentRel = dist;
      }
    }
  }

  const unapprovedErrors: string[] = [];
  const allOazas: OazaBuild[] = [];
  const allSlots: Array<{ readonly muniIdx: number; readonly slot: SlotBuild }> = [];

  for (let mIdx = 0; mIdx < orderedMunis.length; mIdx++) {
    const m = orderedMunis[mIdx]!;
    m.oazas.sort(
      (a, b) =>
        compareUtf16(a.searchKey, b.searchKey) ||
        a.suffixType - b.suffixType ||
        compareUtf16(a.rawName, b.rawName) ||
        compareUtf16(a.oazaCode4, b.oazaCode4),
    );

    const byKey = new Map<string, OazaBuild[]>();
    for (const o of m.oazas) {
      o.keySpan = internString(o.searchKey);
      o.nameSpan = internString(o.rawName);
      let list = byKey.get(o.searchKey);
      if (!list) {
        list = [];
        byKey.set(o.searchKey, list);
      }
      list.push(o);
    }

    // §6.1: 未承認 FOLD 衝突検証
    for (const [key, list] of byKey) {
      if (list.length <= 1) continue;
      const distinctRaw = new Set(list.map((x) => x.rawName));
      const distinctNoPrefix = new Set(list.map((x) => x.nameWithoutPrefix));
      if (distinctRaw.size > 1 && distinctNoPrefix.size > 1) {
        if (!approvedKeys.has(`${m.lgCode5}:${key}`)) {
          unapprovedErrors.push(
            `${m.lgCode} ${m.prefName}${m.cityName}${m.wardName} key="${key}": ${[...distinctRaw].join(" / ")}`,
          );
        }
      }
    }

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
            bestP = p;
          }
        }
      }
      if (bestP >= 0) {
        const dist = i - bestP;
        if (dist > 65535) throw new RangeError(`OAZA.parentRel overflow: ${dist}`);
        cur.parentRel = dist;
      }
      for (const s of cur.slots) {
        allSlots.push({ muniIdx: mIdx, slot: s });
      }
    }
  }

  if (unapprovedErrors.length > 0) {
    throw new Error(
      `Unapproved FOLD collisions detected (${unapprovedErrors.length} cases):\n` +
        unapprovedErrors.slice(0, 20).join("\n"),
    );
  }

  // 7) 25 列 TypedArray 構築・座標差分符号化（Step ④）
  const M = orderedMunis.length;
  const O = allOazas.length;
  const S = allSlots.length;
  if (M > 65535) throw new RangeError(`muniCount overflow: ${M}`);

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
      (m.isSpecialWard ? 0x04 : 0) |
      (m.allCoordsMissing ? 0x08 : 0);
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
  let noCoordCount = 0;

  for (let i = 0; i < S; i++) {
    const entry = allSlots[i]!;
    const s = entry.slot;
    slotChomeNum[i] = s.chomeNum;
    slotMachiazaId[i] = s.machiazaId;

    if (s.qLat === null || s.qLon === null) {
      slotDLat[i] = -32768;
      slotDLon[i] = -1;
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
        if (extIdx >= 65535) throw new RangeError("COORD_EXT exceeds max 65,535 entries");
        extLatList.push(s.qLat);
        extLonList.push(s.qLon);
        slotDLat[i] = -32768;
        slotDLon[i] = (extIdx << 16) >> 16;
      }
    }
  }

  const E = extLatList.length;
  const extLat = Int32Array.from(extLatList);
  const extLon = Int32Array.from(extLonList);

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

  let cursor = align8(64 + 16 * sections.length);
  const layout = sections.map(([tId, cId, req, arr]) => {
    const id = (((req ? 0x8000_0000 : 0) | (tId << 8) | cId) >>> 0);
    const byteOffset = cursor;
    const byteLength = arr.byteLength;
    const elemCount = arr.length;
    cursor += align8(byteLength);
    return { id, byteOffset, byteLength, elemCount, arr };
  });

  const totalBytes = cursor;
  if (totalBytes > 0xffff_fff8) throw new RangeError(`totalBytes overflow: ${totalBytes}`);

  const binBuf = Buffer.alloc(totalBytes);
  const dv = new DataView(binBuf.buffer, binBuf.byteOffset, binBuf.byteLength);

  dv.setUint32(0x00, 0x4a47454f, false);
  dv.setUint16(0x04, 1, true);
  dv.setUint16(0x06, 0, true);
  dv.setUint32(0x08, (E > 0 ? 0x08 : 0x00) | 0x04, true); // bit2=CRC-32 valid
  dv.setUint32(0x0c, totalBytes, true);
  dv.setUint32(0x10, 10000, true);
  dv.setUint32(0x14, options.dataDate, true);
  dv.setUint16(0x18, layout.length, true);
  dv.setUint16(0x1a, 64, true);
  dv.setUint32(0x1c, 0, true);
  dv.setUint32(0x20, 0x01 | (supplementedCount > 0 ? 0x02 : 0), true);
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
    binBuf.set(
      new Uint8Array(sec.arr.buffer, sec.arr.byteOffset, sec.arr.byteLength),
      sec.byteOffset,
    );
  }

  const checksum = computeJGeoBinCrc32(binBuf);
  dv.setUint32(0x1c, checksum, true);

  return {
    binary: binBuf,
    stats: {
      muniCount: M,
      oazaCount: O,
      coordCount: S,
      extCoordCount: E,
      strPoolUnits: strPool.length,
      totalBytes,
      checksum,
      noCoordCount,
      supplementedCount,
      puaWarnings,
    },
  };
}
