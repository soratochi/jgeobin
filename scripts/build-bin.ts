#!/usr/bin/env node
/**
 * JGeoBin v1.0 本番バイナリビルダー CLI
 *
 * 実行例:
 *   node --experimental-strip-types scripts/build-bin.ts \
 *     --input ./data/raw/abr_all \
 *     --output ./dist/jgeobin-jp-town.bin \
 *     --allowlist ./config/approved-collisions.json \
 *     --brotli
 */

import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { buildJGeoBinFromAbr } from "../src/builder/build.ts";
import { loadJGeoBin } from "../src/index.ts";

function parseArgs(argv: readonly string[]): {
  inputDir: string;
  outputPath: string;
  allowlistPath: string;
  supplementPosDir?: string;
  emitBrotli: boolean;
} {
  let inputDir = process.env["JGEOBIN_ABR_DIR"] ?? "./data/raw/abr_all";
  let outputPath = "./dist/jgeobin-jp-town.bin";
  let allowlistPath = "./config/approved-collisions.json";
  let supplementPosDir: string | undefined;
  let emitBrotli = false;

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if ((a === "--input" || a === "-i") && i + 1 < argv.length) inputDir = argv[++i]!;
    else if ((a === "--output" || a === "-o") && i + 1 < argv.length) outputPath = argv[++i]!;
    else if (a === "--allowlist" && i + 1 < argv.length) allowlistPath = argv[++i]!;
    else if (a === "--supplement-pos" && i + 1 < argv.length) supplementPosDir = argv[++i]!;
    else if (a === "--brotli") emitBrotli = true;
  }
  return { inputDir, outputPath, allowlistPath, supplementPosDir, emitBrotli };
}

function main(): void {
  const opts = parseArgs(process.argv.slice(2));
  const t0 = Date.now();

  const { binary, stats } = buildJGeoBinFromAbr({
    inputDir: opts.inputDir,
    allowlistPath: opts.allowlistPath,
    supplementPosDir: opts.supplementPosDir,
    logger: (msg) => console.warn(msg),
  });

  // ビルド直後に strictVerify + verifyChecksum で自己検証
  loadJGeoBin(binary, { strictVerify: true, verifyChecksum: true });

  const absOut = path.resolve(opts.outputPath);
  fs.mkdirSync(path.dirname(absOut), { recursive: true });
  fs.writeFileSync(absOut, binary);

  const elapsed = ((Date.now() - t0) / 1000).toFixed(2);
  console.log(`[JGeoBin Build] OK (${elapsed}s) -> ${absOut}`);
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
      ).toFixed(2)}%) -> ${brPath}`,
    );
  }
}

main();
