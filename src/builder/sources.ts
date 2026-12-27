/**
 * Provenance of the ABR input files (SOURCES.json) and the header dataDate
 * derived from it.
 *
 * dataDate (§3.1) is the data reference date, not the build date: it is the
 * latest Last-Modified (JST calendar date) of the town master files
 * (mt_town*.csv.zip). Position-extension files are recorded but do not
 * move dataDate.
 */

export interface SourceFileRecord {
  readonly file: string;
  readonly url: string | null;
  readonly lastModified: string | null;
  readonly etag: string | null;
  readonly bytes: number;
  readonly sha256: string;
}

export interface SourcesManifest {
  readonly publisher: string;
  readonly catalog: string;
  readonly terms: string;
  readonly fetchedAt: string | null;
  readonly dataDate: number | null;
  /** CI run that fetched the files, when recorded in GitHub Actions. */
  readonly workflowRun?: string;
  readonly files: readonly SourceFileRecord[];
}

export const ABR_BASE_URL = "https://data.address-br.digital.go.jp";

/** Official URL for an ABR town file name, or null for unknown names. */
export function abrUrlFor(file: string): string | null {
  if (/^mt_town_pos_pref\d{2}\.csv\.zip$/.test(file)) return `${ABR_BASE_URL}/mt_town_pos/pref/${file}`;
  if (/^mt_town_pref\d{2}\.csv\.zip$/.test(file)) return `${ABR_BASE_URL}/mt_town/pref/${file}`;
  if (file === "mt_town_all.csv.zip") return `${ABR_BASE_URL}/mt_town/${file}`;
  return null;
}

/** True for town-master files (names), which define dataDate. */
export function isTownMasterFile(file: string): boolean {
  const base = file.replaceAll("\\", "/").split("/").pop() ?? file;
  return /^mt_town(_all|_pref\d{2})\.csv(\.zip)?$/.test(base);
}

/** RFC 7231 HTTP date -> YYYYMMDD in JST (UTC+9), or null. */
export function httpDateToJstYmd(httpDate: string | null | undefined): number | null {
  if (!httpDate) return null;
  const t = Date.parse(httpDate);
  if (!Number.isFinite(t)) return null;
  const d = new Date(t + 9 * 3600 * 1000);
  return d.getUTCFullYear() * 10000 + (d.getUTCMonth() + 1) * 100 + d.getUTCDate();
}

/** Validate a YYYYMMDD integer (calendar-valid). */
export function isValidYmd(v: number): boolean {
  if (!Number.isInteger(v) || v < 19000101 || v > 99991231) return false;
  const y = Math.floor(v / 10000);
  const m = Math.floor(v / 100) % 100;
  const d = v % 100;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

/** Latest town-master Last-Modified (JST) among the manifest files, or null. */
export function dataDateFromFiles(files: readonly SourceFileRecord[]): number | null {
  let best: number | null = null;
  for (const f of files) {
    if (!isTownMasterFile(f.file)) continue;
    const ymd = httpDateToJstYmd(f.lastModified);
    if (ymd !== null && (best === null || ymd > best)) best = ymd;
  }
  return best;
}
