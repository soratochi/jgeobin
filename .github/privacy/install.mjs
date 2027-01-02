import fs from "node:fs";
import { execFileSync } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
const git = (...a) => execFileSync("git", a, { encoding: "utf8" }).trim();
import { createHash } from "node:crypto";
const root = join(homedir(), ".soratochi", "privacy-v1").replaceAll("\\", "/");
const guard = fs.readFileSync(fileURLToPath(new URL("./guard.mjs", import.meta.url)));
const wrapper = mode => '#!/bin/sh\nexec node "$(dirname "$0")/guard.mjs" ' + mode + ' "$@"\n';
const files = new Map([["guard.mjs", guard]]);
for (const mode of ["pre-commit", "commit-msg", "pre-push"])
  files.set(mode, Buffer.from(wrapper(mode)));
const digest = createHash("sha256");
for (const data of files.values()) digest.update(data);
const prefix = root + "/hooks/";
const dir = prefix + digest.digest("hex");
const old = git("config", "--default", "", "--get", "core.hooksPath");
if (
  old &&
  old !== root && !(old.startsWith(prefix) && /^[0-9a-f]{64}$/.test(old.slice(prefix.length))) &&
  !(
    process.argv.includes("--replace-legacy") &&
    old === join(homedir(), ".git-hooks-soratochi").replaceAll("\\", "/")
  )
)
  throw Error("Review existing hook configuration first");
if (
  !old &&
  fs
    .readdirSync(git("rev-parse", "--git-path", "hooks"))
    .some((x) => !x.endsWith(".sample"))
)
  throw Error("Review existing Git hooks first");
fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
const policy = join(root, "private-terms.json");
if (
  !fs.existsSync(policy) ||
  !JSON.parse(fs.readFileSync(policy, "utf8")).some((t) => t.trim())
)
  throw Error("Configure private terms outside Git first");
for (const [name, data] of files) {
  const file = join(dir, name);
  if (!fs.existsSync(file))
    fs.writeFileSync(file, data, { flag: "wx", mode: 0o755 });
  if (!fs.lstatSync(file).isFile() || !fs.readFileSync(file).equals(data))
    throw Error("Installed privacy hook differs from expected content");
  fs.accessSync(file, fs.constants.X_OK);
}
for (const [key, val] of Object.entries({
  "user.name": "soratochi-bot",
  "user.email": "367395496+soratochi-bot@users.noreply.github.com",
  "user.useConfigOnly": "true",
  "core.hooksPath": dir,
}))
  git("config", "--local", key, val);
console.log("Local privacy hooks configured");
