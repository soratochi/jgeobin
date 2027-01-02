import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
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
  const hookPath = () => spawnSync("git", ["config", "core.hooksPath"], { cwd, env, encoding: "utf8" }).stdout.trim();
  const pinned = hookPath();
  assert.match(pinned, /hooks\/[0-9a-f]{64}$/);
  run(false, process.execPath, install);
  assert.equal(hookPath(), pinned);
  const other = join(home, "other");
  fs.mkdirSync(other);
  fs.copyFileSync(install, join(other, "install.mjs"));
  const original = fs.readFileSync(guard, "utf8");
  fs.writeFileSync(join(other, "guard.mjs"), original + "\n// fixture");
  run(false, process.execPath, join(other, "install.mjs"));
  assert.notEqual(hookPath(), pinned);
  assert.equal(fs.readFileSync(join(pinned, "guard.mjs"), "utf8"), original);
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
  stage(["npm", "config", "update", "notifier"].join("_"));
  run(false, process.execPath, guard, "pre-commit");
  stage(["npm", "X".repeat(36)].join("_"));
  run(true, process.execPath, guard, "pre-commit");
  stage(Buffer.from(["a", "b.co"].join("@") + "\0"));
  run(true, process.execPath, guard, "pre-commit");
  fs.writeFileSync(join(cwd, "package.json"), JSON.stringify({name:"@fixture/a/b",version:"1.0.0"}));
  run(true, process.execPath, guard, "public");
  const pattern = ["(?i:", "\\bic", "\\d{4}", "\\b)"].join("");
  stage(pattern);
  run(false, process.execPath, guard, "pre-commit");
  for (const unsafe of [pattern + " " + path, ["I:", "bic", "data"].join("\\"), pattern + " " + mail]) {
    stage(unsafe);
    run(true, process.execPath, guard, "pre-commit");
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
  for (const name of ["large-a", "large-b"]) {
    const file = join(cwd, name);
    fs.writeFileSync(file, name);
    fs.truncateSync(file, 34 * 1024 * 1024);
    git("add", name);
  }
  run(false, process.execPath, guard, "pre-commit");
  fs.truncateSync(join(cwd, "large-a"), 65 * 1024 * 1024);
  git("add", "large-a");
  run(true, process.execPath, guard, "pre-commit");
  // Keep the downstream npm audit regression check when that script exists.
  const downstream = fileURLToPath(new URL("../../scripts/check-npm-privacy.mjs", import.meta.url));
  if (fs.existsSync(downstream)) {
    const src = fs.readFileSync(downstream, "utf8");
    assert(!/\.replace\(\s*["']\/["']\s*,\s*["']%2f["']\s*\)/i.test(src));
    assert(src.includes("encodeURIComponent("));
  }
  const fixture = (name, text) => {
    const path = join(home, name + ".mjs");
    fs.writeFileSync(path, text);
    return path;
  };
  const pkg = {name:"@fixture/probe",version:"1.0.0+test"};
  fs.writeFileSync(join(cwd,"package.json"),JSON.stringify(pkg));
  env.npm_execpath = fixture("pack", `
    import fs from "node:fs";
    import {join} from "node:path";
    const info={name:"@fixture/probe",version:"1.0.0+test",filename:"fixture.tgz",files:[{path:"dist/index.js"}]};
    fs.writeFileSync(join(process.argv.at(-1),info.filename),"safe");
    const other={...info,name:"unrelated"};
    const forms=[[info],info,{probe:info},{other,probe:info},[],[other],[info,info],{probe:{...info,files:[]}}];
    console.log(JSON.stringify(forms[Number(process.env.FORM)]));
  `);
  for (let i=0;i<8;i++) {
    env.FORM=String(i);
    run(i>=4,process.execPath,guard,"pack");
  }
  const mock = fixture("registry", `
    import {createHash} from "node:crypto";
    const registry="https://registry.npmjs.org/";
    const archive=registry+"fixture.tgz";
    const meta=registry+"%40fixture%2Fprobe/1.0.0%2Btest";
    const integrity="sha512-"+createHash("sha512").update("safe").digest("base64");
    let time=0, calls=0;
    Date.now=()=>time;
    globalThis.setTimeout=(fn,ms)=>{time+=ms;fn()};
    globalThis.fetch=async url=>{
      const step=calls++;
      if(process.env.SCENARIO==="timeout") return new Response("",{status:404});
      if(step===0) return new Response("",{status:429,headers:{"Retry-After":"130"}});
      if(step===1 && url===meta && time>=130000)
        return Response.json({name:"@fixture/probe",version:"1.0.0+test",dist:{tarball:archive,integrity}});
      if(step===2 && url===archive) return new Response("",{status:404});
      if(step===3 && url===archive) return new Response(process.env.SCENARIO==="tamper"?"changed":"safe");
      throw Error("unexpected request");
    };
  `);
  for (const scenario of ["delayed","timeout","tamper"]) {
    env.SCENARIO=scenario;
    run(scenario!=="delayed",process.execPath,"--import",pathToFileURL(mock).href,guard,"public");
  }
  console.log("Privacy fixtures passed");
} finally {
  fs.rmSync(home, { recursive: true, force: true });
}
