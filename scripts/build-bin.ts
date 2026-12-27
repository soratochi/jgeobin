#!/usr/bin/env node
/**
 * JGeoBin v1.0 本番バイナリビルダー CLI
 *
 * 実行例:
 *   node --experimental-strip-types scripts/build-bin.ts \
 *     --input ./data/raw/abr_all \
 *     --output ./dist/jgeobin-jp-town.bin \
 *     --allowlist ./config/approved-collisions.json \
 *     --brotli \
 *     --sources ./dist/SOURCES.json      # or --data-date YYYYMMDD
 *
 * dataDate (header 0x14) is the ABR data reference date. Priority:
 *   --data-date > --sources (SOURCES.json from scripts/record-sources.ts) > <input>/SOURCES.json.
 * The build fails when none is available (the build date is never used).
 */

import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { buildJGeoBinFromAbr } from "../src/builder/build.ts";
import { loadJGeoBin } from "../src/index.ts";
import { isValidYmd, type SourcesManifest } from "../src/builder/sources.ts";

function rejectUnknownArgs(unknown: readonly string[], script: string): void {
  if (unknown.length === 0) return;
  throw new Error(
    `unknown arguments: ${unknown.join(" ")}\n` +
      `The --flags were probably consumed by npm (PowerShell's npm.ps1 drops "--"). Run node directly:\n` +
      `  node --experimental-strip-types ${script} --input ... --output ...\n` +
      `or use "npm run <script> -- -- --input ..." / npm.cmd.`,
  );
}

function parseArgs(argv: readonly string[]): {
  inputDir: string;
  outputPath: string;
  allowlistPath: string;
  supplementPosDir?: string;
  emitBrotli: boolean;
  dataDate?: number;
  sourcesPath?: string;
} {
  let inputDir = process.env["JGEOBIN_ABR_DIR"] ?? "./data/raw/abr_all";
  let outputPath = "./dist/jgeobin-jp-town.bin";
  let allowlistPath = "./config/approved-collisions.json";
  let supplementPosDir: string | undefined;
  let emitBrotli = false;
  let dataDate: number | undefined;
  let sourcesPath: string | undefined;
  const unknown: string[] = [];

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if ((a === "--input" || a === "-i") && i + 1 < argv.length) inputDir = argv[++i]!;
    else if ((a === "--output" || a === "-o") && i + 1 < argv.length) outputPath = argv[++i]!;
    else if (a === "--allowlist" && i + 1 < argv.length) allowlistPath = argv[++i]!;
    else if (a === "--supplement-pos" && i + 1 < argv.length) supplementPosDir = argv[++i]!;
    else if (a === "--brotli") emitBrotli = true;
    else if (a === "--data-date" && i + 1 < argv.length) dataDate = Number(argv[++i]);
    else if (a === "--sources" && i + 1 < argv.length) sourcesPath = argv[++i]!;
    else unknown.push(a!);
  }
  rejectUnknownArgs(unknown, "scripts/build-bin.ts");
  return { inputDir, outputPath, allowlistPath, supplementPosDir, emitBrotli, dataDate, sourcesPath };
}

/** Resolve the header dataDate (ABR data reference date, YYYYMMDD). */
function resolveDataDate(opts: { inputDir: string; dataDate?: number; sourcesPath?: string }): { value: number; from: string } {
  if (opts.dataDate !== undefined) {
    if (!isValidYmd(opts.dataDate)) throw new Error(`--data-date must be YYYYMMDD: ${opts.dataDate}`);
    return { value: opts.dataDate, from: "--data-date" };
  }
  const candidates = opts.sourcesPath !== undefined ? [opts.sourcesPath] : [path.join(opts.inputDir, "SOURCES.json")];
  for (const p of candidates) {
    if (!fs.existsSync(p)) continue;
    const m = JSON.parse(fs.readFileSync(p, "utf8")) as SourcesManifest;
    if (m.dataDate !== null && isValidYmd(m.dataDate)) return { value: m.dataDate, from: p };
    throw new Error(`${p} has no valid dataDate (re-run scripts/record-sources.ts with --head)`);
  }
  throw new Error(
    "dataDate unknown: pass --data-date YYYYMMDD, or --sources <SOURCES.json> written by scripts/record-sources.ts",
  );
}

function main(): void {
  const opts = parseArgs(process.argv.slice(2));
  const t0 = Date.now();
  const dataDate = resolveDataDate(opts);
  console.log(`[JGeoBin Build] dataDate=${dataDate.value} (from ${dataDate.from})`);

  const { binary, stats } = buildJGeoBinFromAbr({
    inputDir: opts.inputDir,
    allowlistPath: opts.allowlistPath,
    supplementPosDir: opts.supplementPosDir,
    dataDate: dataDate.value,
    logger: (msg) => console.warn(msg),
  });

  // ビルド直後に strictVerify + verifyChecksum で自己検証
  loadJGeoBin(binary, { strictVerify: true, verifyChecksum: true });

  const absOut = path.resolve(opts.outputPath);
  fs.mkdirSync(path.dirname(absOut), { recursive: true });
  fs.writeFileSync(absOut, binary);

  const elapsed = ((Date.now() - t0) / 1000).toFixed(2);
  console.log(`[JGeoBin Build] OK (${elapsed}s) -> ${opts.outputPath}`);
  console.log(
    `  M=${stats.muniCount}, O=${stats.oazaCount}, S=${stats.coordCount}, E=${stats.extCoordCount}, P=${stats.strPoolUnits}`,
  );
  console.log(
    `  Size=${stats.totalBytes} B (${(stats.totalBytes / 1048576).toFixed(3)} MiB), CRC32=0x${stats.checksum
      .toString(16)
      .padStart(8, "0")}, NO_COORD=${stats.noCoordCount}`,
  );

  if (opts.emitBrotli) {
    const br = zlib.brotliCompressSync(binary, {
      params: {
        [zlib.constants.BROTLI_PARAM_QUALITY]: 11,
        [zlib.constants.BROTLI_PARAM_LGWIN]: 22,
      },
    });
    const brPath = `${absOut}.br`;
    fs.writeFileSync(brPath, br);
    console.log(
      `  Brotli(q11)=${br.byteLength} B (${(br.byteLength / 1048576).toFixed(3)} MiB, ${(
        (br.byteLength / binary.byteLength) *
        100
      ).toFixed(2)}%) -> ${opts.outputPath}.br`,
    );
  }
}

main();
