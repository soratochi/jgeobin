#!/usr/bin/env node
/**
 * JGeoBin v1.0 公開 API 実測ベンチマーク
 *
 * 実行:
 *   npm run bench
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import {
  PREF_NAMES,
  createGeocoder,
  decodeSpan,
  formatChomeLabel,
  loadJGeoBin,
} from "../src/index.ts";

const BIN_PATH = path.resolve("./dist/jgeobin-jp-town.bin");
const BR_PATH = `${BIN_PATH}.br`;
const REPORT_PATH = path.resolve("./docs/benchmark-report.md");

function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * p));
  return sorted[idx]!;
}

function fmt(n: number, digits = 2): string {
  return n.toFixed(digits);
}

function main(): void {
  const brBuf = fs.readFileSync(BR_PATH);
  const rawBuf = fs.readFileSync(BIN_PATH);

  // --------------------------------------------------------------------------
  // 1. コールドスタート内訳 & メモリ増分
  // --------------------------------------------------------------------------
  const decompressTimes: number[] = [];
  let decompressed: Buffer = rawBuf;
  for (let i = 0; i < 5; i++) {
    const t0 = performance.now();
    decompressed = zlib.brotliDecompressSync(brBuf);
    decompressTimes.push(performance.now() - t0);
  }
  const decompressMedian = percentile([...decompressTimes].sort((a, b) => a - b), 0.5);

  const memBefore = process.memoryUsage();
  const tLoad0 = performance.now();
  const db = loadJGeoBin(decompressed);
  const loadNormalFirstMs = performance.now() - tLoad0;
  const memAfter = process.memoryUsage();

  const loadNormalTimes: number[] = [loadNormalFirstMs];
  for (let i = 0; i < 4; i++) {
    const t0 = performance.now();
    loadJGeoBin(decompressed);
    loadNormalTimes.push(performance.now() - t0);
  }
  const loadNormalMedian = percentile([...loadNormalTimes].sort((a, b) => a - b), 0.5);

  const loadStrictTimes: number[] = [];
  for (let i = 0; i < 3; i++) {
    const t0 = performance.now();
    loadJGeoBin(decompressed, { strictVerify: true, verifyChecksum: true });
    loadStrictTimes.push(performance.now() - t0);
  }
  const loadStrictMedian = percentile([...loadStrictTimes].sort((a, b) => a - b), 0.5);

  const heapDeltaMiB = (memAfter.heapUsed - memBefore.heapUsed) / 1048576;
  const rssDeltaMiB = (memAfter.rss - memBefore.rss) / 1048576;

  const geocoder = createGeocoder(db);

  // --------------------------------------------------------------------------
  // 2. 単発検索レイテンシ（初回 + ウォームアップ後 p50/p95/p99）
  // --------------------------------------------------------------------------
  const singlePatterns: ReadonlyArray<{ readonly label: string; readonly query: string }> = [
    { label: "標準住所（丁目一致）", query: "東京都千代田区霞が関1丁目2-1" },
    { label: "全角数字・漢数字", query: "東京都千代田区霞が関一丁目２－１" },
    { label: "政令市・区省略横断", query: "神奈川県横浜市みなとみらい2丁目" },
    { label: "県名省略", query: "千代田区霞が関1丁目" },
    { label: "不一致（存在しない丁目→降格）", query: "東京都千代田区霞が関99丁目1-1" },
  ];

  // 単発初回（コールド）
  const coldFirstResults = singlePatterns.map((p) => {
    const t0 = performance.now();
    const res = geocoder.geocode(p.query);
    const us = (performance.now() - t0) * 1000;
    return { label: p.label, query: p.query, coldUs: us, level: res.matchLevel };
  });

  // ウォームアップ（各パターン 2,000 回）
  for (let w = 0; w < 2000; w++) {
    for (const p of singlePatterns) geocoder.geocode(p.query);
  }

  // 本計測（各パターン 5,000 回）
  const singleStats = singlePatterns.map((p, idx) => {
    const samples: number[] = new Array<number>(5000);
    let sum = 0;
    for (let i = 0; i < 5000; i++) {
      const t0 = performance.now();
      geocoder.geocode(p.query);
      const us = (performance.now() - t0) * 1000;
      samples[i] = us;
      sum += us;
    }
    samples.sort((a, b) => a - b);
    return {
      label: p.label,
      query: p.query,
      coldUs: coldFirstResults[idx]!.coldUs,
      avgUs: sum / samples.length,
      p50Us: percentile(samples, 0.5),
      p95Us: percentile(samples, 0.95),
      p99Us: percentile(samples, 0.99),
    };
  });

  // --------------------------------------------------------------------------
  // 3. 10 万件混合バッチスループット
  // --------------------------------------------------------------------------
  const batchQueries: string[] = [];
  const M = db.header.muniCount;

  // 実データから決定論的に 10 万件をサンプリング（標準 60% / 表記ゆれ 15% / 区省略 10% / 県省略 10% / 不一致 5%）
  let cursor = 0;
  for (let m = 0; m < M && batchQueries.length < 100_000; m++) {
    const oStart = db.muni.oazaStart[m]!;
    const oEnd = db.muni.oazaStart[m + 1]!;
    if (oStart >= oEnd) continue;
    const pref = PREF_NAMES[db.muni.prefIdx[m]!]!;
    const isWard = (db.muni.flags[m]! & 0x02) !== 0;
    const parentName = isWard ? db.muniNames[db.muni.parentMuni[m]!]! : "";
    const muniName = db.muniNames[m]!;
    const fullPrefix = isWard ? `${pref}${parentName}${muniName}` : `${pref}${muniName}`;

    for (let g = oStart; g < oEnd && batchQueries.length < 100_000; g++) {
      const oaza = decodeSpan(db.pool, db.oaza.nameSpan[g]!);
      const st = db.oaza.suffixType[g]!;
      const sStart = db.oaza.slotStart[g]!;
      const sEnd = db.oaza.slotStart[g + 1]!;
      const slotIdx = sEnd > sStart + 1 ? sStart + 1 : sStart;
      const chomeNum = db.slot.chomeNum[slotIdx]!;
      const suffix =
        chomeNum <= 0xfffd ? formatChomeLabel(st, chomeNum) : "";

      const bucket = cursor % 20;
      cursor++;
      if (bucket < 12) {
        // 標準 (60%)
        batchQueries.push(`${fullPrefix}${oaza}${suffix}1-2`);
      } else if (bucket < 15) {
        // 表記ゆれ・全角数字 (15%)
        batchQueries.push(`${fullPrefix}${oaza}${suffix}１－２`);
      } else if (bucket < 17) {
        // 区省略（行政区のみ、それ以外は標準）(10%)
        batchQueries.push(isWard ? `${pref}${parentName}${oaza}${suffix}` : `${fullPrefix}${oaza}${suffix}`);
      } else if (bucket < 19) {
        // 県名省略 (10%)
        batchQueries.push(isWard ? `${parentName}${muniName}${oaza}${suffix}` : `${muniName}${oaza}${suffix}`);
      } else {
        // 不一致・存在しない丁目 (5%)
        batchQueries.push(`${fullPrefix}${oaza}99丁目`);
      }
    }
  }
  // 念のため 100,000 件に満たない場合は先頭から循環補完
  let padIdx = 0;
  while (batchQueries.length < 100_000) {
    batchQueries.push(batchQueries[padIdx++]!);
  }

  const batchRuns: number[] = [];
  for (let run = 0; run < 5; run++) {
    let matched = 0;
    const t0 = performance.now();
    for (let i = 0; i < batchQueries.length; i++) {
      if (geocoder.geocode(batchQueries[i]!).matchLevel !== "none") matched++;
    }
    const ms = performance.now() - t0;
    if (matched === 0) throw new Error("unexpected 0 matches");
    batchRuns.push(ms);
  }
  const batchFirstMs = batchRuns[0]!;
  const batchWarmRuns = batchRuns.slice(1).sort((a, b) => a - b);
  const batchMedianMs = percentile(batchWarmRuns, 0.5);
  const batchAvgUs = (batchMedianMs * 1000) / batchQueries.length;
  const batchThroughput = Math.round((batchQueries.length / batchMedianMs) * 1000);

  // --------------------------------------------------------------------------
  // 4. Markdown レポート出力
  // --------------------------------------------------------------------------
  const cpuModel = os.cpus()[0]?.model ?? "Unknown CPU";
  const md = [
    "# JGeoBin v1.0 公開 API ベンチマークレポート",
    "",
    `- 計測日時: ${new Date().toISOString()}`,
    `- 実行環境: Node.js ${process.version} / ${os.platform()} ${os.arch()} / ${cpuModel}`,
    `- 対象バイナリ: \`dist/jgeobin-jp-town.bin\` (${rawBuf.byteLength.toLocaleString("en-US")} B) / \`.bin.br\` (${brBuf.byteLength.toLocaleString("en-US")} B)`,
    `- 収録規模: 47 都道府県 / M=${db.header.muniCount.toLocaleString("en-US")} / O=${db.header.oazaCount.toLocaleString("en-US")} / S=${db.header.coordCount.toLocaleString("en-US")}`,
    "",
    "## 1. コールドスタート内訳・メモリ使用量",
    "",
    "| フェーズ | 実測値 | 備考 |",
    "| :--- | ---: | :--- |",
    `| Brotli 展開（\`.bin.br\` → \`Buffer\`） | **${fmt(decompressMedian)} ms** | 5 回中央値（1.554 MiB → 5.291 MiB） |`,
    `| \`loadJGeoBin\`（通常ロード＋§6.2 必須検証＋逆引き Map） | **${fmt(loadNormalMedian)} ms** | 初回 ${fmt(loadNormalFirstMs)} ms、5 回中央値 |`,
    `| \`loadJGeoBin\`（\`strictVerify: true\` + \`verifyChecksum: true\`） | **${fmt(loadStrictMedian)} ms** | CRC-32＋SLOT 全件＋parentRel 最長性検証 |`,
    `| ロード後メモリ増分（\`heapUsed\` / \`rss\`） | **+${fmt(heapDeltaMiB)} MiB / +${fmt(rssDeltaMiB)} MiB** | ゼロコピービュー＋自治体キャッシュ＋逆引き Map |`,
    "",
    "## 2. 単発検索レイテンシ（公開 API `geocoder.geocode()`）",
    "",
    "| パターン | クエリ例 | 初回 (μs) | 平均 (μs) | p50 (μs) | p95 (μs) | p99 (μs) |",
    "| :--- | :--- | ---: | ---: | ---: | ---: | ---: |",
    ...singleStats.map(
      (s) =>
        `| ${s.label} | \`${s.query}\` | ${fmt(s.coldUs, 1)} | ${fmt(s.avgUs, 2)} | ${fmt(s.p50Us, 2)} | ${fmt(s.p95Us, 2)} | ${fmt(s.p99Us, 2)} |`,
    ),
    "",
    "※ウォームアップ 2,000 回後に各 5,000 回計測。",
    "",
    "## 3. 10 万件混合バッチスループット",
    "",
    "構成：全国実データ由来 100,000 件（標準 60% / 全角表記ゆれ 15% / 区省略 10% / 県名省略 10% / 不一致 5%）。",
    "",
    "| 指標 | 実測値 |",
    "| :--- | ---: |",
    `| 初回（10 万件合計） | ${fmt(batchFirstMs, 1)} ms |`,
    `| ウォームアップ後中央値（10 万件合計） | **${fmt(batchMedianMs, 1)} ms** |`,
    `| 1 件あたり平均時間 | **${fmt(batchAvgUs, 2)} μs / 件** |`,
    `| スループット | **${batchThroughput.toLocaleString("en-US")} 件 / 秒** |`,
    "",
  ].join("\n");

  fs.writeFileSync(REPORT_PATH, md, "utf8");
  console.log(`[JGeoBin Bench] 完了 -> ${REPORT_PATH}`);
  console.log(
    `  ColdStart: br=${fmt(decompressMedian)}ms, load=${fmt(loadNormalMedian)}ms, strict=${fmt(loadStrictMedian)}ms, heap=+${fmt(heapDeltaMiB)}MiB`,
  );
  console.log(
    `  Batch(100k): median=${fmt(batchMedianMs, 1)}ms (${fmt(batchAvgUs, 2)} us/query, ${batchThroughput.toLocaleString("en-US")} qps)`,
  );
}

main();
