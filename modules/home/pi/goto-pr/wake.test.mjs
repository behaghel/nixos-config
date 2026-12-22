import test from "node:test";
import assert from "node:assert/strict";
import { parkedDeployments, loadAttention } from "./park.ts";
import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, writeFileSync, rmSync, realpathSync, symlinkSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { check } from "./wake.mjs";

const pkg = process.env.PI_PRS_TEST_DIR || join(homedir(), ".pi/agent/git/github.com/behaghel/pi-prs");
const task = {attention:{opaque:true}, cwd:"/work"};
const guards = {
  unchanged: () => true, matching: () => true, occupied: () => false,
  attention: assert.fail, claim: assert.fail, launch: assert.fail,
};

test("legacy review tickets never contact GitHub or launch and remain available for manual resume", async () => {
  const target = {url:"https://github.com/sample/repo/pull/10"};
  for (const old of [{target}, {watches:[{target}]}]) {
    assert.equal(await check(old, guards), "manual resume required");
  }
});

test("portable decisions respect occupancy, session version, checkout and claims", async () => {
  let starts = 0;
  const ops = {
    ...guards,
    attention: async (value, cwd) => {
      assert.equal(value, task.attention);
      assert.equal(cwd, task.cwd);
      return "ready";
    },
    claim: () => starts === 0, launch: () => { starts++; },
  };
  for (const status of ["waiting", "closed", "retry"]) {
    assert.equal(await check(task, {...ops, attention: async () => status}), status);
  }
  for (const key of ["unchanged", "matching", "occupied"]) {
    const busy = key === "occupied";
    assert.equal(await check(task, {...guards, [key]:()=>busy}), busy ? "busy" : "changed");
    let calls = 0;
    assert.equal(await check(task, {...ops, [key]:()=> ++calls === 1 ? !busy : busy}), "cancelled");
  }
  assert.equal(await check(task, ops), "launched");
  assert.equal(await check(task, ops), "cancelled");
  assert.equal(starts, 1);
});

test("portable quit to launch without npm: hold, manual resume, occupancy and one claim for an external merge", {
  skip: !process.env.PI_PR_WAKE_SMOKE,
}, t => {
  assert.equal(loadAttention(pkg)?.attentionProtocol, 1);
  const home = realpathSync(mkdtempSync(join(tmpdir(), "portable-quit-")));
  t.after(() => rmSync(home, {recursive:true, force:true}));
  const agent = join(home, ".pi/agent");
  const dir = join(agent, "git/github.com/behaghel");
  mkdirSync(dir, {recursive:true});
  symlinkSync(realpathSync(pkg), join(dir,"pi-prs"));
  mkdirSync(join(agent,"sessions"));
  const file = join(agent,"sessions/saved.jsonl");
  writeFileSync(file, "");
  const cwd = join(home,"checkout");
  const env = {PATH:process.env.PATH, HOME:home, HERDR_ENV:"1", HERDR_SOCKET_PATH:file, HERDR_WORKSPACE_ID:"fixture"};
  execFileSync("git", ["clone","--quiet","--shared","--no-checkout",process.cwd(),cwd], {env});
  execFileSync("git", ["symbolic-ref","HEAD","refs/heads/portable-fixture"], {env,cwd});
  execFileSync("git", ["update-ref","HEAD",execFileSync("git",["rev-parse","HEAD"],{encoding:"utf8"}).trim()], {env,cwd});
  execFileSync("git", ["remote","set-url","origin","https://github.com/sample/repo.git"], {env,cwd});
  execFileSync("git", ["sparse-checkout","set","--no-cone","/README.md"], {env,cwd});
  execFileSync("git", ["read-tree","-mu","HEAD"], {env,cwd});
  const bin = join(home, "bin");
  mkdirSync(bin);
  symlinkSync(execFileSync("which", ["git"], {encoding:"utf8"}).trim(), join(bin,"git"));
  env.PATH = bin;
  writeFileSync(join(bin,"gh"), `#!/bin/sh
[ "$1 $2 $3" = 'pr view https://github.com/other/project/pull/10' ] || exit 1
printf '%s\\n' '{"number":10,"url":"https://github.com/other/project/pull/10","state":"MERGED","headRefOid":"${"b".repeat(40)}"}'
`, {mode:0o700});
  writeFileSync(join(bin,"herdr"), `#!/bin/sh
case "$1 $2" in
  'agent list')
    if [ -f "$HOME/busy" ]; then
      printf '{"result":{"agents":[{"cwd":"%s"}]}}' "$FIXTURE_CWD"
    elif [ -f "$HOME/starts" ]; then
      printf '{"result":{"agents":[{"pane_id":"p1","agent_session":{"value":"%s"}}]}}' "$HERDR_SOCKET_PATH"
    else printf '{"result":{"agents":[]}}'; fi ;;
  'tab create') printf '{"result":{"root_pane":{"pane_id":"p1"}}}' ;;
  'agent start') printf '%s\\n' "$*" >> "$HOME/starts"; printf '{"result":{}}' ;;
  *) exit 1 ;;
esac
`, {mode:0o700});
  env.FIXTURE_CWD = cwd;
  execFileSync(process.execPath, ["--input-type=module", "-e", `
    import {registerWake,root} from ${JSON.stringify(new URL("./park.ts",import.meta.url).href)};
    import {existsSync,readdirSync,readFileSync} from "node:fs";
    import assert from "node:assert/strict";
    const events = {};
    const pi = {on:(name,fn)=>events[name]=fn,events:{on:()=>{}}};
    let held = true;
    registerWake(pi,()=>held);
    const entries = [{type:"custom",customType:"pi-prs-deferred-watches",data:[
      {url:"https://github.com/other/project/pull/10",babysit:true,independent:true},
      {url:"https://github.com/sample/repo/pull/10",babysit:true,independent:true},
    ]}];
    const ctx = {cwd:process.cwd(),mode:"tui",isProjectTrusted:()=>true,sessionManager:{
      getSessionFile:()=>process.env.HERDR_SOCKET_PATH,getSessionId:()=>"fixture",getBranch:()=>entries,
    }};
    const tickets = () => existsSync(root) ? readdirSync(root) : [];
    events.session_start({},ctx);
    events.session_shutdown({reason:"quit"},ctx);
    assert.deepEqual(tickets(),[]);
    held = false;
    events.session_shutdown({reason:"quit"},ctx);
    assert.equal(tickets().length,1);
    const ticket = JSON.parse(readFileSync(root+"/"+tickets()[0],"utf8"));
    assert.equal(ticket.attention.watches.length,2);
    assert.ok(!("watches" in ticket) && !("target" in ticket));
    events.session_start({},ctx);
    assert.deepEqual(tickets(),[]);
    events.session_shutdown({reason:"quit"},ctx);
  `], {env,cwd});
  const worker = () => execFileSync(process.execPath, [join(import.meta.dirname,"wake.mjs")], {env,cwd});
  const busy = join(home,"busy"), starts = join(home,"starts");
  writeFileSync(busy, "occupied");
  worker();
  assert.equal(existsSync(starts),false);
  rmSync(busy);
  worker();
  assert.ok(existsSync(starts), readFileSync(join(agent,"pr-wake/wake.log"),"utf8"));
  const launch = readFileSync(starts,"utf8").trim();
  assert.equal(launch.split("\n").length, 1);
  assert.ok(launch.endsWith(`--session ${file}`));
  worker();
  assert.equal(readFileSync(starts,"utf8").trim(),launch);
  assert.equal(readdirSync(join(agent,"pr-wake")).filter(n => n.endsWith(".starting")).length,1);
});

test("park only active undelivered waits from this session and origin", () => {
  const wait = (n, action = "wait") => ({
    type: "custom", customType: "deployment-follow-up", id: `w${n}`,
    data: { action, session: "current", pr: `sample/repo#${n}`, background: true },
  });
  const legacy = wait(9);
  delete legacy.data.background;
  const entries = [legacy, wait(10), wait(11), wait(11, "cancel"), wait(12),
    {type:"custom_message", customType:"production-deployed", details:{waits:["w12"]}}, wait(13)];
  assert.deepEqual(parkedDeployments(entries, "current", "sample/repo"), ["sample/repo#10", "sample/repo#13"]);
  assert.deepEqual(parkedDeployments(entries, "fork", "sample/repo"), []);
  assert.deepEqual(parkedDeployments(entries, "current", "sample/other"), []);
});

test("closed review and legacy tickets retain deployment waits; receipts need no provider", async t => {
  const common = mkdtempSync(join(tmpdir(), "parked-"));
  t.after(() => rmSync(common, {recursive:true, force:true}));
  const dir = join(common, "deployment-events/v1/production");
  mkdirSync(dir, {recursive:true});
  const revision = "d".repeat(40);
  const publish = repository => writeFileSync(join(dir, `${revision}.json`), JSON.stringify({
    repository, revision, environment:"production", pullRequests:[10,11], deployedAt:new Date().toISOString(),
  }));
  const parked = {common, deployments:["sample/repo#10"], repository:"sample/repo"};
  publish("another/repo");
  assert.equal(await check(parked, guards), "waiting");
  assert.equal(await check({...parked, ...task}, {...guards, attention:async()=>"closed"}), "waiting");
  assert.equal(await check({...parked, target:{}}, guards), "waiting");
  publish("sample/repo");
  for (const extra of [{},task,{target:{}}]) {
    let launches = 0;
    const ops = {...guards, claim:()=>!launches, launch:()=>{ launches++; }};
    assert.equal(await check({...parked,...extra}, ops), "launched");
    assert.equal(await check({...parked,...extra}, ops), "cancelled");
    assert.equal(launches,1);
  }
});
