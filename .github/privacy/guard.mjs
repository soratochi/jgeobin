// Node 22+, no dependencies. Never include offending content, refs or paths in diagnostics.
import fs from "node:fs";
import { execFileSync } from "node:child_process";
import { gunzipSync, brotliDecompressSync, inflateRawSync } from "node:zlib";
import { join, basename } from "node:path";
import { homedir, tmpdir } from "node:os";

import { createHash } from "node:crypto";
const bot = "soratochi-bot <367395496+soratochi-bot@users.noreply.github.com>";
const service = [
  "GitHub <noreply@github.com>",
  "dependabot[bot] <49699333+dependabot[bot]@users.noreply.github.com>",
  "github-actions[bot] <41898282+github-actions[bot]@users.noreply.github.com>",
];
const historical = [
  "soratochi-bot <github@soratochi.com>",
  bot,
  ...service,
  "soratochi <noreply@soratochi.com>",
  "soratochi-bot <noreply@soratochi.com>",
];
const allowed = new Set([
  "contact@soratochi.com",
  "support@github.com",
  ...historical.map((s) => s.split("<")[1].slice(0, -1)),
  "noreply@anthropic.com",
  "npm-oidc-no-reply@github.com",
]);
const max = 64 * 1024 * 1024;
const opts = {
  stdio: ["ignore", "pipe", "pipe"],
  maxBuffer: max,
  windowsHide: true,
};
function git(...args) {
  return execFileSync(
    "git",
    ["--no-replace-objects", ...args],
    opts,
  ).toString();
}
function refuse(category) {
  throw Object.assign(new Error(), { category });
}
const normalize = (s) =>
  s
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\u200b-\u200f\ufeff]/gu, "");
let terms = [];
function decode(raw) {
  let s = normalize(raw);
  for (let n = 0; n < 2; n++)
    s = s
      .replace(/(?:%[a-f0-9]{2})+/g, (a) => {
        try {
          return decodeURIComponent(a).toLowerCase();
        } catch {
          return a;
        }
      })
      .replace(/\\u([a-f0-9]{4})/g, (_, h) =>
        String.fromCharCode(parseInt(h, 16)),
      )
      .replaceAll("\\", "/");
  return s;
}
function scan(value) {
  const raw = String(value);
  const s = decode(raw);
  // In a scoped regex, a word boundary plus a counted digit class can
  // resemble a drive after slash normalization. Mask only the flag for
  // the path check, before decoding. Keep all other checks unchanged.
  const pathText = raw.includes("(?i:")
    ? decode(raw.replace(/\(\?i:(?=\\b[a-z]+\\d\{\d+\}\\b)/gi, "(?:"))
    : s;
  if (terms.some((t) => s.includes(t))) refuse("private identity");
  if (
    /(?:\b[a-z]:\/+(?!program files\/)[a-z0-9_. -]{2,}\/|file:\/{2,}[a-z]|(?:^|[\s"'=(])\/+(?:home|users|root|private|volumes|mnt|tmp|var)\/+|(?:\.gemini|\.codex|\.ssh)\/+)/im.test(
      pathText,
    )
  )
    refuse("local path");
  if (
    /(?:gh[pousr]_|github_pat_|npm_(?!config_update_notifier\b))[a-z0-9_]{20,}|-----begin (?:rsa |openssh |ec )?private key-----|AKIA[A-Z0-9]{16}/i.test(
      s,
    )
  )
    refuse("credential");
  for (const m of s.matchAll(
    /[a-z0-9_.+%-]+(?:\[bot\])?@[a-z0-9.-]+\.[a-z]{2,}/g,
  )) {
    if (!allowed.has(m[0]) && !/@example\.(?:com|net|org)$/.test(m[0]))
      refuse("unapproved email");
  }
}
function bytes(b, name = "", depth = 0) {
  if (depth > 3 || b.length > max) refuse("size or nesting limit");
  scan(name);
  if (
    /(?:^|\/)(?:\.env(?:\..*)?|\.npmrc|id_rsa|id_ed25519|private-terms\.json)$/i.test(
      name,
    ) &&
    !name.endsWith(".example")
  )
    refuse("private file");
  const limit = { maxOutputLength: max };
  if (b[0] === 31 && b[1] === 139)
    return bytes(gunzipSync(b, limit), "", depth + 1);
  if (/\.br$/i.test(name))
    return bytes(brotliDecompressSync(b, limit), "", depth + 1);
  if (b.length > 4 && b.readUInt32LE() === 0x04034b50) {
    const end = b.lastIndexOf(Buffer.from([80, 75, 5, 6]));
    if (end < 0) refuse("ZIP format");
    let p = b.readUInt32LE(end + 16);
    for (let i = 0; i < b.readUInt16LE(end + 10); i++) {
      if (b.readUInt32LE(p) !== 0x02014b50 || b.readUInt16LE(p + 8) & 1)
        refuse("ZIP member");
      const z = b.readUInt16LE(p + 10),
        l = b.readUInt16LE(p + 28),
        off = b.readUInt32LE(p + 42);
      const start =
        off + 30 + b.readUInt16LE(off + 26) + b.readUInt16LE(off + 28);
      const body = b.subarray(start, start + b.readUInt32LE(p + 20));
      if (z !== 0 && z !== 8) refuse("ZIP method");
      bytes(
        z === 8 ? inflateRawSync(body, limit) : body,
        b.toString("utf8", p + 46, p + 46 + l),
        depth + 1,
      );
      p += 46 + l + b.readUInt16LE(p + 30) + b.readUInt16LE(p + 32);
    }
    return;
  }
  if (b.length >= 512 && b.toString("ascii", 257, 262) === "ustar") {
    for (let i = 0; i + 512 <= b.length && b[i]; ) {
      const len = parseInt(b.toString("ascii", i + 124, i + 136), 8);
      if (!Number.isSafeInteger(len) || len < 0 || i + 512 + len > b.length)
        refuse("tar format");
      scan(b.toString("utf8", i, i + 512));
      bytes(
        b.subarray(i + 512, i + 512 + len),
        b.toString("utf8", i, i + 100).split("\0")[0],
        depth + 1,
      );
      i += 512 + Math.ceil(len / 512) * 512;
    }
    return;
  }
  if (b.includes(0)) {
    // Decode printable runs instead of treating arbitrary numeric fields as text.
    // Short surnames can be substrings of legitimate town names in the two national dictionaries.
    const dictionary = ["JGEO", "JREV"].includes(b.toString("latin1", 0, 4));
    const binaryTerms = dictionary
      ? terms.filter((t) => !/^\p{Script=Han}{1,2}$/u.test(t))
      : terms;
    for (const enc of ["latin1", "utf16le"]) {
      const text = b.toString(enc);
      for (const m of text.matchAll(/[\x20-\x7e]{6,}/g)) scan(m[0]);
      const lower = normalize(text);
      if (binaryTerms.some((t) => lower.includes(t))) refuse("binary identity");
    }
    const u = b.toString();
    for (const m of u.matchAll(/[\x20-\x7e\p{L}]{5,}/gu))
      if (binaryTerms.some((t) => normalize(m[0]).includes(t)))
        refuse("binary identity");
  } else scan(b.toString());
}
const seen = new Set();
const queue = [];
function flush() {
  for (let i = 0; i < queue.length; i += 512) {
    const group = queue.slice(i, i + 512);
    const rows = execFileSync("git", ["--no-replace-objects", "cat-file", "--batch-check"], {
      ...opts, stdio: ["pipe", "pipe", "pipe"],
      input: group.map(x => x.id).join("\n") + "\n",
    }).toString().trimEnd().split("\n");
    let chunk = [], total = 0;
    for (const [index, item] of group.entries()) {
      const [oid, kind, length] = (rows[index] || "").split(" ");
      const size = Number(length);
      if (oid !== item.id || kind !== "blob" || !Number.isSafeInteger(size) || size < 0)
        refuse("blob metadata");
      if (size > max) refuse("blob size limit");
      if (chunk.length && (total + size > max || chunk.length === 30)) {
        readChunk(chunk);
        chunk = [];
        total = 0;
      }
      chunk.push(item);
      total += size;
    }
    if (chunk.length) readChunk(chunk);
  }
  queue.length = 0;
}
function readChunk(chunk) {
    const buf = execFileSync(
      "git",
      ["--no-replace-objects", "cat-file", "--batch"],
      {
        ...opts,
        stdio: ["pipe", "pipe", "pipe"],
        maxBuffer: max + chunk.length * 128, // response headers and newlines
        input: chunk.map((x) => x.id).join("\n") + "\n",
      },
    );
    let p = 0;
    for (const { id, path } of chunk) {
      const end = buf.indexOf(10, p);
      const [oid, kind, size] = buf.toString("ascii", p, end).split(" ");
      p = end + 1;
      if (
        oid !== id ||
        kind !== "blob" ||
        !(+size >= 0) ||
        p + Number(size) >= buf.length
      )
        refuse("blob read");
      bytes(buf.subarray(p, p + Number(size)), path);
      p += Number(size) + 1;
    }
}
function blob(id, path) {
  scan(path);
  const key = id + ":" + path;
  if (seen.has(key)) return;
  seen.add(key);
  queue.push({ id, path });
}
function tree(ref) {
  const list = ref
    ? git("ls-tree", "-r", "-z", ref)
    : git("ls-files", "--stage", "-z");
  for (const row of list.split("\0").filter(Boolean)) {
    const tab = row.indexOf("\t"),
      name = row.slice(tab + 1),
      fields = row.slice(0, tab).split(" ");
    if (fields[0] === "160000") {
      scan(name);
      continue;
    }
    blob(fields[ref ? 2 : 1], name);
  }
}
function history(id) {
  if (!/^[a-f0-9]{40,64}$/.test(id)) refuse("object id");
  if (git("rev-parse", "--is-shallow-repository").trim() === "true")
    refuse("full history required");
  while (git("cat-file", "-t", id).trim() === "tag") {
    const tag = git("cat-file", "tag", id);
    scan(tag);
    if (!tag.includes("\ntagger " + bot + " ")) refuse("tagger");
    id = tag.split("\n")[0].slice(7);
  }
  if (git("cat-file", "-t", id).trim() !== "commit")
    refuse("non-commit target");
  for (const sha of git("rev-list", id).trim().split("\n")) {
    if (seen.has(sha)) continue;
    seen.add(sha);
    const [a, c, ...body] = git(
      "show",
      "-s",
      "--format=%an <%ae>%n%cn <%ce>%n%B",
      sha,
    ).split("\n");
    if (!historical.includes(a) || !historical.includes(c))
      refuse("history identity");
    scan(body.join("\n"));
    tree(sha);
  }
}
function current() {
  for (const role of ["AUTHOR", "COMMITTER"])
    if (!git("var", "GIT_" + role + "_IDENT").startsWith(bot + " "))
      refuse("bot identity required");
}
function manifest(pkg) {
  scan(JSON.stringify(pkg));
  if (pkg._resolved || pkg._from) refuse("npm source metadata");
  if (pkg.author && (pkg.author.name || pkg.author) !== "soratochi")
    refuse("npm author");
}
const readJSON = (p) => JSON.parse(fs.readFileSync(p, "utf8"));
// Handle both array output and npm's keyed workspace output. Never guess
// which archive belongs to a multi-package response.
function packResult(value, pkg) {
  const items = Array.isArray(value) ? value
    : value?.filename ? [value] : Object.values(value ?? {});
  const matches = items.filter(item => item && item.name === pkg.name && item.version === pkg.version);
  const item = matches.length === 1 ? matches[0] : items.length === 1 ? items[0] : null;
  if (!item || (item.name != null && item.name !== pkg.name) ||
      (item.version != null && item.version !== pkg.version) ||
      !Array.isArray(item.files) || typeof item.filename !== "string" ||
      !/^[a-z0-9._-]+\.tgz$/i.test(item.filename))
    refuse("npm pack output");
  return item;
}

async function registryBytes(url, deadline, limit) {
  let delay = 2000;
  while (Date.now() < deadline) {
    let wait = delay;
    try {
      const signal = AbortSignal.timeout(Math.max(1, Math.min(20000, deadline - Date.now())));
      const response = await fetch(url, { signal, redirect: "manual", cache: "no-store" });
      if (response.status === 200) {
        const chunks = [];
        let size = 0;
        for await (const chunk of response.body) {
          size += chunk.length;
          if (size > limit) refuse("registry size");
          chunks.push(chunk);
        }
        return Buffer.concat(chunks);
      }
      const status = response.status;
      if (![404, 408, 429, 500, 502, 503, 504].includes(status))
        refuse("registry response");
      const retry = response.headers.get("retry-after");
      if (retry) {
        const ms = /^\d+$/.test(retry) ? 1000 * Number(retry) : Date.parse(retry) - Date.now();
        if (ms > wait) wait = ms;
      }
      await response.body?.cancel();
    } catch (err) {
      if (err.category || !(err.name === "TimeoutError" || err instanceof TypeError))
        throw err;
    }
    const remaining = deadline - Date.now();
    if (wait >= remaining) break;
    await new Promise(resolve => setTimeout(resolve, wait));
    delay = Math.min(15000, delay * 2);
  }
  refuse("registry timeout; retry public audit only");
}

async function auditPublic(pkg) {
  if (typeof pkg.name !== "string" || !/^(?:@[a-z0-9_-][a-z0-9._-]*\/)?[a-z0-9_-][a-z0-9._-]*$/i.test(pkg.name) ||
      typeof pkg.version !== "string" || !/^\d+\.\d+\.\d+(?:-[\w.-]+)?(?:\+[\w.-]+)?$/.test(pkg.version))
    refuse("npm coordinates");
  const registry = "https://registry.npmjs.org/";
  const url = registry + encodeURIComponent(pkg.name) + "/" + encodeURIComponent(pkg.version);
  const deadline = Date.now() + 300000;
  const meta = JSON.parse(await registryBytes(url, deadline, 4 * 1024 * 1024));
  manifest(meta);
  if (meta.name !== pkg.name || meta.version !== pkg.version ||
      typeof meta.dist?.tarball !== "string" || !meta.dist.tarball.startsWith(registry))
    refuse("registry package");
  const b = await registryBytes(meta.dist.tarball, deadline, max);
  if (meta.dist.integrity !== "sha512-" + createHash("sha512").update(b).digest("base64"))
    refuse("archive integrity");
  bytes(b);
}
async function main() {
  const [mode, ...args] = process.argv.slice(2);
  const privateFile = join(
    homedir(),
    ".soratochi",
    "privacy-v1",
    "private-terms.json",
  );
  if (
    ["pre-commit", "commit-msg", "pre-push"].includes(mode) &&
    !fs.existsSync(privateFile)
  )
    refuse("missing private policy");
  if (fs.existsSync(privateFile))
    terms = readJSON(privateFile).filter(Boolean).map(normalize);
  switch (mode) {
    case "pre-commit":
      current();
      scan(git("symbolic-ref", "--short", "HEAD"));
      tree();
      break;
    case "commit-msg":
      current();
      scan(fs.readFileSync(args[0], "utf8"));
      break;
    case "pre-push":
      for (const line of fs
        .readFileSync(0, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)) {
        const [local, sha, remote] = line.split(" ");
        scan(local);
        scan(remote);
        if (!/^0+$/.test(sha)) history(sha);
      }
      break;
    case "history":
      scan(process.env.GITHUB_REF || "");
      scan(process.env.GITHUB_HEAD_REF || "");
      history(git("rev-parse", "HEAD").trim());
      if (process.env.GITHUB_REF?.startsWith("refs/tags/"))
        history(git("rev-parse", process.env.GITHUB_REF).trim());
      break;
    case "files":
      for (const p of args) bytes(fs.readFileSync(p), basename(p));
      break;
    case "stdin":
      scan(fs.readFileSync(0, "utf8"));
      break;
    case "pack": {
      const pkg = readJSON("package.json");
      manifest(pkg);
      const dir = fs.mkdtempSync(join(tmpdir(), "soratochi-pack-"));
      try {
        const packed = JSON.parse(
          execFileSync(
            process.execPath,
            [
              process.env.npm_execpath,
              "pack",
              "--ignore-scripts",
              "--silent",
              "--json",
              "--dry-run=false",
              "--pack-destination",
              dir,
            ],
            opts,
          ),
        );
        const info = packResult(packed, pkg);
        if (!info.files.some((f) => f.path.startsWith("dist/")))
          refuse("build first");
        bytes(fs.readFileSync(join(dir, basename(info.filename))));
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
      break;
    }
    case "publish":
      if (
        process.env.GITHUB_ACTIONS !== "true" ||
        !process.env.ACTIONS_ID_TOKEN_REQUEST_URL ||
        !process.env.GITHUB_REPOSITORY?.startsWith("soratochi/")
      )
        refuse("use trusted publishing workflow");
      break;
    case "public":
      await auditPublic(readJSON("package.json"));
      break;
    default:
      refuse("unknown mode");
  }
  flush();
  console.log("Privacy check passed");
}
main().catch((e) => {
  console.error(
    "Privacy check blocked: " + (e.category || "unable to verify safely"),
  );
  process.exitCode = 1;
});
