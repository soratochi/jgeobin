import fs from "node:fs";
import { execFileSync } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
const git = (...a) => execFileSync("git", a, { encoding: "utf8" }).trim();
const dir = join(homedir(), ".soratochi", "privacy-v1").replaceAll("\\", "/");
const old = git("config", "--default", "", "--get", "core.hooksPath");
if (
  old &&
  old !== dir &&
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
const policy = join(dir, "private-terms.json");
if (
  !fs.existsSync(policy) ||
  !JSON.parse(fs.readFileSync(policy, "utf8")).some((t) => t.trim())
)
  throw Error("Configure private terms outside Git first");
fs.copyFileSync(
  fileURLToPath(new URL("./guard.mjs", import.meta.url)),
  join(dir, "guard.mjs"),
);
for (const mode of ["pre-commit", "commit-msg", "pre-push"]) {
  const file = join(dir, mode);
  fs.writeFileSync(
    file,
    '#!/bin/sh\nexec node "$(dirname "$0")/guard.mjs" ' + mode + ' "$@"\n',
    { mode: 0o755 },
  );
}
for (const [key, val] of Object.entries({
  "user.name": "soratochi-bot",
  "user.email": "367395496+soratochi-bot@users.noreply.github.com",
  "user.useConfigOnly": "true",
  "core.hooksPath": dir,
}))
  git("config", "--local", key, val);
console.log("Local privacy hooks configured");
