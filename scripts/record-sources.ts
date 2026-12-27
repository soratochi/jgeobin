#!/usr/bin/env node
/**
 * Writes SOURCES.json for the ABR input files (URL, Last-Modified, ETag, size, SHA-256)
 * and the derived header dataDate.
 *
 * Last-Modified / ETag come from, in order:
 *   1. <input>/_headers/<file>.txt   (curl -D output, as in release-assets.yml)
 *   2. --head: an HTTP HEAD request to the official ABR URL (run where the host is reachable)
 *
 *   node --experimental-strip-types scripts/record-sources.ts --input ./data/raw/abr_all --output ./dist/SOURCES.json [--head]
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { abrUrlFor, dataDateFromFiles, type SourceFileRecord, type SourcesManifest } from "../src/builder/sources.ts";
import { collectCsvAndZipFiles } from "../src/builder/zip-csv.ts";

function rejectUnknownArgs(unknown: readonly string[], script: string): void {
  if (unknown.length === 0) return;
  throw new Error(
    `unknown arguments: ${unknown.join(" ")}\n` +
      `The --flags were probably consumed by npm (PowerShell's npm.ps1 drops "--"). Run node directly:\n` +
      `  node --experimental-strip-types ${script} --input ... --output ...\n` +
      `or use "npm run <script> -- -- --input ..." / npm.cmd.`,
  );
}

function parseArgs(argv: readonly string[]): { input: string; output: string; head: boolean } {
  let input = "./data/raw/abr_all";
  let output = "./dist/SOURCES.json";
  let head = false;
  const unknown: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--input" && i + 1 < argv.length) input = argv[++i]!;
    else if (a === "--output" && i + 1 < argv.length) output = argv[++i]!;
    else if (a === "--head") head = true;
    else unknown.push(a!);
  }
  rejectUnknownArgs(unknown, "scripts/record-sources.ts");
  return { input, output, head };
}

function headerValue(raw: string, name: string): string | null {
  // curl -D may contain several responses (redirects); the last value wins.
  let v: string | null = null;
  for (const line of raw.split(/\r?\n/)) {
    const m = /^([^:]+):\s*(.*)$/.exec(line);
    if (m && m[1]!.trim().toLowerCase() === name) v = m[2]!.trim();
  }
  return v;
}

async function main(): Promise<void> {
  const { input, output, head } = parseArgs(process.argv.slice(2));
  const discovered = collectCsvAndZipFiles(input);
  if (discovered.length === 0) throw new Error(`no ABR CSV/ZIP files in ${input}`);

  const files: SourceFileRecord[] = [];
  for (const entry of discovered) {
    const buf = fs.readFileSync(entry.filePath);
    const file = entry.sourceLabel.replaceAll("\\", "/");
    const baseName = path.basename(entry.filePath);
    const url = abrUrlFor(baseName);
    let lastModified: string | null = null;
    let etag: string | null = null;
    const rootHdrPath = path.join(input, "_headers", `${baseName}.txt`);
    const siblingHdrPath = path.join(path.dirname(entry.filePath), "_headers", `${baseName}.txt`);
    const hdrPath = fs.existsSync(rootHdrPath) ? rootHdrPath : fs.existsSync(siblingHdrPath) ? siblingHdrPath : null;
    if (hdrPath !== null) {
      const raw = fs.readFileSync(hdrPath, "utf8");
      lastModified = headerValue(raw, "last-modified");
      etag = headerValue(raw, "etag");
    } else if (head && url !== null) {
      const res = await fetch(url, { method: "HEAD", redirect: "follow" });
      if (!res.ok) throw new Error(`HEAD ${url}: HTTP ${res.status}`);
      lastModified = res.headers.get("last-modified");
      etag = res.headers.get("etag");
      const len = Number(res.headers.get("content-length"));
      if (Number.isFinite(len) && len > 0 && len !== buf.length) {
        console.warn(`[record-sources] WARNING ${file}: local ${buf.length} B != remote ${len} B (remote file changed since download?)`);
      }
    }
    files.push({ file, url, lastModified, etag, bytes: buf.length, sha256: crypto.createHash("sha256").update(buf).digest("hex") });
  }

  const manifest: SourcesManifest = {
    publisher: "デジタル庁 アドレス・ベース・レジストリ",
    catalog: "https://dataset.address-br.digital.go.jp/",
    terms: "https://www.digital.go.jp/policies/base_registry_address_tos",
    fetchedAt: new Date().toISOString(),
    dataDate: dataDateFromFiles(files),
    ...(process.env.GITHUB_RUN_ID
      ? { workflowRun: `${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}` }
      : {}),
    files,
  };
  fs.mkdirSync(path.dirname(path.resolve(output)), { recursive: true });
  fs.writeFileSync(output, JSON.stringify(manifest, null, 2) + "\n");
  const missing = files.filter((f) => f.lastModified === null).length;
  console.log(`[record-sources] ${files.length} files, dataDate=${manifest.dataDate ?? "unknown"}, missing Last-Modified=${missing} -> ${output}`);
  if (manifest.dataDate === null) {
    console.warn("[record-sources] dataDate unknown: no Last-Modified for any mt_town*.csv.zip (use --head or curl -D headers)");
    process.exitCode = 2;
  }
}

main().catch((err: unknown) => {
  console.error(err);
  process.exitCode = 1;
});
