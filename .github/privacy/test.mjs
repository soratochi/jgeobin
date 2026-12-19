import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
const home = fs.mkdtempSync(join(tmpdir(), "privacy-test-"));
const cwd = join(home, "src"),
  remote = join(home, "remote.git");
const env = {
  ...process.env,
  HOME: home,
  USERPROFILE: home,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: join(home, "empty"),
};
for (const k of Object.keys(env))
  if (/^GIT_(?:AUTHOR|COMMITTER|DIR|INDEX|WORK_TREE)|^ACTIONS_ID_TOKEN/.test(k))
    delete env[k];
const guard = fileURLToPath(new URL("./guard.mjs", import.meta.url));
const install = fileURLToPath(new URL("./install.mjs", import.meta.url));
const secret = "DummySecretSurname",
  mail = ["fixture", "privacy.invalid"].join("@"),
  path = ["Z:", "Users", "dummy", "report"].join("\\");
function run(block, cmd, ...args) {
  const r = spawnSync(cmd, args, { cwd, env, encoding: "utf8" });
  if (block) {
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /Privacy check blocked/);
    for (const t of [secret, mail, path]) assert(!r.stderr.includes(t));
  } else assert.equal(r.status, 0, r.stderr);
}
const git = (...args) => run(false, "git", ...args);
const reject = (...args) => run(true, "git", ...args);
try {
  fs.mkdirSync(cwd);
  git("init", "-b", "main");
  git("init", "--bare", remote);
  const dir = join(home, ".soratochi", "privacy-v1");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(join(dir, "private-terms.json"), JSON.stringify([secret]));
  run(false, process.execPath, install);
  const stage = (s) => {
    fs.writeFileSync(join(cwd, "report"), s);
    git("add", "report");
  };
  for (const s of [
    secret,
    mail,
    path,
    encodeURIComponent(path),
    JSON.stringify(path),
  ]) {
    stage(s);
    reject("commit", "-m", "bad content");
  }
  stage("public");
  reject("commit", "--author=Fixture <" + mail + ">", "-m", "bad author");
  reject("-c", "user.name=Fixture", "commit", "-m", "bad committer");
  reject("commit", "-m", secret);
  git("commit", "-m", "safe");
  git("push", remote, "main");
  git("tag", "-a", "bad", "-m", secret);
  reject("push", remote, "bad");
  reject("push", remote, "main:refs/heads/" + secret);
  const clean = join(dir, "private-terms.json");
  fs.writeFileSync(clean, '["other"]');
  stage(secret);
  git("commit", "-m", "intermediate");
  stage("safe");
  git("commit", "-m", "cleanup");
  fs.writeFileSync(clean, JSON.stringify([secret]));
  reject("push", remote, "main");
  run(true, process.execPath, guard, "publish");
  console.log("Privacy fixtures passed");
} finally {
  fs.rmSync(home, { recursive: true, force: true });
}
