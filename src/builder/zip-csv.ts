import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";

export const CSV_COLUMN_ALIASES = {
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
  },
  pos: {
    lgCode: ["lg_code", "全国地方公共団体コード"],
    machiazaId: ["machiaza_id", "町字ID", "町字id"],
    rsdtAddrFlg: ["rsdt_addr_flg", "住居表示フラグ"],
    repLon: ["rep_lon", "代表点経度"],
    repLat: ["rep_lat", "代表点緯度"],
    repSrid: ["rep_srid", "代表点座標参照系"],
  },
  supplementPos: {
    pref: ["都道府県名", "pref", "pref_name"],
    city: ["市区町村名", "city", "muni", "muni_name"],
    oazaCho: ["大字町丁目名", "大字・町丁目名", "大字・町名", "oaza_cho", "oaza"],
    lat: ["緯度", "lat", "rep_lat", "latitude"],
    lon: ["経度", "lon", "rep_lon", "longitude"],
  },
} as const;

export type TownField = keyof typeof CSV_COLUMN_ALIASES.town;
export type PosField = keyof typeof CSV_COLUMN_ALIASES.pos;
export type SupplementPosField = keyof typeof CSV_COLUMN_ALIASES.supplementPos;

export interface ZipCsvEntry {
  readonly entryName: string;
  readonly content: string;
}

export function readCsvEntriesFromZip(zipPath: string): ZipCsvEntry[] {
  const buf = fs.readFileSync(zipPath);
  const len = buf.byteLength;
  if (len < 22) throw new Error(`ZIP file too short: ${zipPath}`);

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
  if (eocdOffset < 0) throw new Error(`ZIP EOCD not found: ${zipPath}`);

  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const cdEntryCount = dv.getUint16(eocdOffset + 10, true);
  const cdOffset = dv.getUint32(eocdOffset + 16, true);

  const results: ZipCsvEntry[] = [];
  let ptr = cdOffset;
  for (let e = 0; e < cdEntryCount; e++) {
    if (ptr + 46 > len || dv.getUint32(ptr, true) !== 0x02014b50) {
      throw new Error(`Invalid ZIP Central Directory: ${zipPath}`);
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
      throw new Error(`Invalid ZIP Local File Header: ${zipPath} (${entryName})`);
    }
    const lNameLen = dv.getUint16(localHeaderOffset + 26, true);
    const lExtraLen = dv.getUint16(localHeaderOffset + 28, true);
    const dataStart = localHeaderOffset + 30 + lNameLen + lExtraLen;
    const compSlice = buf.subarray(dataStart, dataStart + compSize);

    let rawBytes: Buffer;
    if (method === 0) rawBytes = compSlice;
    else if (method === 8) rawBytes = zlib.inflateRawSync(compSlice);
    else throw new Error(`Unsupported ZIP method (${method}): ${zipPath}`);

    results.push({ entryName, content: rawBytes.toString("utf8") });
  }
  return results;
}

export function parseCsvRows(
  text: string,
  onRow: (fields: string[], rowIndex: number) => void,
): void {
  const len = text.length;
  let i = len > 0 && text.charCodeAt(0) === 0xfeff ? 1 : 0;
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

export function buildHeaderIndex<K extends string>(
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

export function getField(row: readonly string[], idx: number): string {
  if (idx < 0 || idx >= row.length) return "";
  return (row[idx] ?? "").trim();
}

export interface DiscoveredFile {
  readonly filePath: string;
  readonly sourceLabel: string;
  readonly csvBaseName: string;
  readonly isZip: boolean;
}

export function collectCsvAndZipFiles(inputDir: string): DiscoveredFile[] {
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

  const seenCsv = new Set(csvFiles.map((f) => f.csvBaseName));
  const combined: DiscoveredFile[] = [...csvFiles];
  for (const zf of zipFiles) {
    if (!seenCsv.has(zf.csvBaseName)) combined.push(zf);
  }
  combined.sort((a, b) => a.sourceLabel.localeCompare(b.sourceLabel));
  return combined;
}
