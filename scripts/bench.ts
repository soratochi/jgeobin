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

const BIN_PATH = path.resolve(process.env["JGEOBIN_BIN_PATH"] ?? "./dist/jgeobin-jp-town.bin");
const BR_PATH = `${BIN_PATH}.br`;
const REPORT_REL = "./docs/benchmark-report.md";
const REPORT_PATH = path.resolve(REPORT_REL);

function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * p));
  return sorted[idx]!;
}

function fmt(n: number, digits = 2): string {
  return n.toFixed(digits);
}

interface BatchEntry {
  readonly prefIdx: number;
  readonly pref: string;
  readonly parentName: string;
  readonly muniName: string;
  readonly fullPrefix: string;
  readonly muniPrefixNoPref: string;
  readonly oaza: string;
  readonly st: number;
  readonly chomeNum: number;
  readonly suffix: string;
  readonly isWard: boolean;
  readonly hasZeroSibling: boolean;
}

const KANJI_DIGIT = ["〇", "一", "二", "三", "四", "五", "六", "七", "八", "九"] as const;

function toKanjiChome(n: number): string | null {
  if (!Number.isInteger(n) || n < 1 || n > 99) return null;
  if (n < 10) return KANJI_DIGIT[n]!;
  const tens = Math.floor(n / 10);
  const ones = n % 10;
  return `${tens === 1 ? "" : KANJI_DIGIT[tens]!}十${ones === 0 ? "" : KANJI_DIGIT[ones]!}`;
}

function roundRobinFlatten(groups: readonly (readonly BatchEntry[])[]): BatchEntry[] {
  const out: BatchEntry[] = [];
  let round = 0;
  while (true) {
    let added = false;
    for (let p = 0; p < groups.length; p++) {
      const list = groups[p]!;
      if (round < list.length) {
        out.push(list[round]!);
        added = true;
      }
    }
    if (!added) break;
    round++;
  }
  return out;
}

function main(): void {
  const dryRun = process.argv.includes("--dry-run");
  const brBuf = fs.readFileSync(BR_PATH);
  const rawBuf = fs.readFileSync(BIN_PATH);
  const brMiB = fmt(brBuf.byteLength / 1048576, 3);
  const rawMiB = fmt(rawBuf.byteLength / 1048576, 3);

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
  //    全国 47 都道府県ラウンドロビン均等抽出（標準 60% / 表記ゆれ 15% / 実区省略 10% / 県名省略 10% / 実降格 5%）
  // --------------------------------------------------------------------------
  const M = db.header.muniCount;
  const allByPref: BatchEntry[][] = Array.from({ length: 47 }, () => []);
  const wardByPref: BatchEntry[][] = Array.from({ length: 47 }, () => []);
  const degradeByPref: BatchEntry[][] = Array.from({ length: 47 }, () => []);

  for (let m = 0; m < M; m++) {
    const oStart = db.muni.oazaStart[m]!;
    const oEnd = db.muni.oazaStart[m + 1]!;
    if (oStart >= oEnd) continue;
    const prefIdx = db.muni.prefIdx[m]!;
    const pref = PREF_NAMES[prefIdx]!;
    const isWard = (db.muni.flags[m]! & 0x02) !== 0;
    const parentName = isWard ? db.muniNames[db.muni.parentMuni[m]!]! : "";
    const muniName = db.muniNames[m]!;
    const fullPrefix = isWard ? `${pref}${parentName}${muniName}` : `${pref}${muniName}`;
    const muniPrefixNoPref = isWard ? `${parentName}${muniName}` : muniName;

    let g = oStart;
    while (g < oEnd) {
      const keySpan = db.oaza.keySpan[g]!;
      let gEnd = g + 1;
      while (gEnd < oEnd && db.oaza.keySpan[gEnd] === keySpan) gEnd++;
      let hasZeroSibling = false;
      for (let k = g; k < gEnd; k++) {
        if (db.oaza.suffixType[k] === 0) {
          hasZeroSibling = true;
          break;
        }
      }
      for (let k = g; k < gEnd; k++) {
        const oaza = decodeSpan(db.pool, db.oaza.nameSpan[k]!);
        const st = db.oaza.suffixType[k]!;
        const sStart = db.oaza.slotStart[k]!;
        const sEnd = db.oaza.slotStart[k + 1]!;
        const slotIdx = sEnd > sStart + 1 ? sStart + 1 : sStart;
        const chomeNum = db.slot.chomeNum[slotIdx]!;
        const suffix = chomeNum <= 0xfffd ? formatChomeLabel(st, chomeNum) : "";
        const entry: BatchEntry = {
          prefIdx,
          pref,
          parentName,
          muniName,
          fullPrefix,
          muniPrefixNoPref,
          oaza,
          st,
          chomeNum,
          suffix,
          isWard,
          hasZeroSibling,
        };
        allByPref[prefIdx]!.push(entry);
        if (isWard) wardByPref[prefIdx]!.push(entry);
        if (st !== 0 && !hasZeroSibling && db.oaza.parentRel[k] === 0 && !oaza.startsWith("大字") && !oaza.startsWith("字")) {
          degradeByPref[prefIdx]!.push(entry);
        }
      }
      g = gEnd;
    }
  }

  const allPool = roundRobinFlatten(allByPref);
  const wardPool = roundRobinFlatten(wardByPref);
  const degradePool = roundRobinFlatten(degradeByPref);
  if (allPool.length === 0 || wardPool.length === 0 || degradePool.length === 0) {
    throw new Error("Insufficient nationwide data to construct 100k mixed benchmark pools");
  }

  const TOTAL_QUERIES = 100_000;
  const batchQueries: string[] = new Array<string>(TOTAL_QUERIES);
  const queryKinds = new Uint8Array(TOTAL_QUERIES); // 0:std, 1:variant, 2:wardOmit, 3:prefOmit, 4:degrade
  const prefsCovered = new Set<number>();
  let allIdx = 0;
  let wardIdx = 0;
  let degradeIdx = 0;
  let stdCount = 0;
  let variantCount = 0;
  let wardOmitCount = 0;
  let prefOmitCount = 0;
  let degradeCount = 0;

  for (let i = 0; i < TOTAL_QUERIES; i++) {
    const bucket = i % 20;
    if (bucket < 12) {
      // 標準 (60%)
      const e = allPool[allIdx++ % allPool.length]!;
      prefsCovered.add(e.prefIdx);
      batchQueries[i] = `${e.fullPrefix}${e.oaza}${e.suffix}1-2`;
      queryKinds[i] = 0;
      stdCount++;
    } else if (bucket < 15) {
      // 表記ゆれ：全角数字・長音ハイフン・漢数字丁目/地割 (15%)
      const e = allPool[allIdx++ % allPool.length]!;
      prefsCovered.add(e.prefIdx);
      const kanji = e.chomeNum <= 0xfffd && variantCount % 3 === 0 ? toKanjiChome(e.chomeNum) : null;
      const variantSuffix =
        kanji !== null && e.st === 1
          ? `${kanji}丁目`
          : kanji !== null && e.st === 2
            ? `${kanji}丁`
            : kanji !== null && e.st === 3
              ? `第${kanji}地割`
              : e.suffix;
      const banchi = variantCount % 2 === 0 ? "１－２" : "１ー２";
      batchQueries[i] = `${e.fullPrefix}${e.oaza}${variantSuffix}${banchi}`;
      queryKinds[i] = 1;
      variantCount++;
    } else if (bucket < 17) {
      // 実区省略 (10%)
      const e = wardPool[wardIdx++ % wardPool.length]!;
      prefsCovered.add(e.prefIdx);
      batchQueries[i] = `${e.pref}${e.parentName}${e.oaza}${e.suffix}`;
      queryKinds[i] = 2;
      wardOmitCount++;
    } else if (bucket < 19) {
      // 県名省略 (10%)
      const e = allPool[allIdx++ % allPool.length]!;
      prefsCovered.add(e.prefIdx);
      batchQueries[i] = `${e.muniPrefixNoPref}${e.oaza}${e.suffix}`;
      queryKinds[i] = 3;
      prefOmitCount++;
    } else {
      // 不一致・存在しない丁目→実降格 (5%)
      const e = degradePool[degradeIdx++ % degradePool.length]!;
      prefsCovered.add(e.prefIdx);
      batchQueries[i] = `${e.fullPrefix}${e.oaza}${formatChomeLabel(e.st, 999)}`;
      queryKinds[i] = 4;
      degradeCount++;
    }
  }

  const batchRuns: number[] = [];
  let actualDegraded = 0;
  for (let run = 0; run < 5; run++) {
    let matched = 0;
    let degraded = 0;
    const t0 = performance.now();
    for (let i = 0; i < batchQueries.length; i++) {
      const res = geocoder.geocode(batchQueries[i]!);
      if (res.matchLevel !== "none") matched++;
      if (
        run === 0 &&
        queryKinds[i] === 4 &&
        (res.matchLevel === "none" || res.matchLevel === "muni" || res.matchLevel === "ward")
      ) {
        degraded++;
      }
    }
    const ms = performance.now() - t0;
    if (matched === 0) throw new Error("unexpected 0 matches");
    if (run === 0) actualDegraded = degraded;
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
    `| Brotli 展開（\`.bin.br\` → \`Buffer\`） | **${fmt(decompressMedian)} ms** | 5 回中央値（${brMiB} MiB → ${rawMiB} MiB） |`,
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
    `構成：全国 ${prefsCovered.size} 都道府県ラウンドロビン均等抽出 ${TOTAL_QUERIES.toLocaleString("en-US")} 件（標準 ${stdCount.toLocaleString("en-US")} / 表記ゆれ ${variantCount.toLocaleString("en-US")} / 実区省略 ${wardOmitCount.toLocaleString("en-US")} / 県名省略 ${prefOmitCount.toLocaleString("en-US")} / 実降格 ${actualDegraded.toLocaleString("en-US")} [${degradeCount.toLocaleString("en-US")} 件中]）。`,
    "",
    "| 指標 | 実測値 |",
    "| :--- | ---: |",
    `| 初回（10 万件合計） | ${fmt(batchFirstMs, 1)} ms |`,
    `| ウォームアップ後中央値（10 万件合計） | **${fmt(batchMedianMs, 1)} ms** |`,
    `| 1 件あたり平均時間 | **${fmt(batchAvgUs, 2)} μs / 件** |`,
    `| スループット | **${batchThroughput.toLocaleString("en-US")} 件 / 秒** |`,
    "",
  ].join("\n");

  if (!dryRun) {
    fs.writeFileSync(REPORT_PATH, md, "utf8");
    console.log(`[JGeoBin Bench] 完了 -> ${REPORT_REL}`);
  } else {
    console.log("[JGeoBin Bench] dry-run 完了（レポート未書き込み）");
  }
  console.log(
    `  Size: bin=${rawBuf.byteLength} B (${rawMiB} MiB), br=${brBuf.byteLength} B (${brMiB} MiB)`,
  );
  console.log(
    `  Pool: prefs=${prefsCovered.size}/47, std=${stdCount}, variant=${variantCount}, wardOmit=${wardOmitCount}, prefOmit=${prefOmitCount}, degrade=${degradeCount} (actualDegraded=${actualDegraded})`,
  );
  console.log(
    `  ColdStart: br=${fmt(decompressMedian)}ms, load=${fmt(loadNormalMedian)}ms, strict=${fmt(loadStrictMedian)}ms, heap=+${fmt(heapDeltaMiB)}MiB`,
  );
  console.log(
    `  Batch(100k): median=${fmt(batchMedianMs, 1)}ms (${fmt(batchAvgUs, 2)} us/query, ${batchThroughput.toLocaleString("en-US")} qps)`,
  );
}

main();
