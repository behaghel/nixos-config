import test from "node:test";
import assert from "node:assert/strict";
import { delegation, parkedDeployments, parkedWatches, loadAttention } from "./park.ts";
import { registerCheckoutConflicts } from "./babysit.ts";
import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, writeFileSync, rmSync, realpathSync, symlinkSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { check, fresh, loadPrs } from "./wake.mjs";
const target = {
  host: "github.com",
  owner: "sample",
  name: "repo",
  number: 10,
  url: "https://github.com/sample/repo/pull/10",
};
const watch = { type: "custom", customType: "pi-prs-watch-state", data: { version: 1, target } };
const babysit = { type: "custom_message", customType: "pi-prs-babysit" };
const review = {
  type: "custom_message",
  customType: "pi-prs-review-feedback",
  details: { target, feedback: [{ id: "one" }] },
};
const ci = {
  type: "custom_message",
  customType: "pi-prs-ci-failure",
  details: { target, failures: [{ id: "two" }] },
};
const ticket = {
  ...delegation([watch, babysit, review, ci]),
  head: "abc",
  file: "/sessions/work/one.jsonl",
  cwd: "/work",
  branch: "feature",
};
test("portable decisions respect occupancy, claims and independent deployment waits", async () => {
  const task = {attention:{opaque:true}, cwd:"/work"};
  let starts = 0;
  const ops = {
    unchanged: () => true, matching: () => true, occupied: () => false,
    observe: assert.fail, observeWatch: assert.fail,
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
  assert.equal(await check({...task,common:"/nonexistent",deployments:["sample/repo#10"]},
    {...ops, attention: async () => "closed"}), "waiting");
  let calls = 0;
  assert.equal(await check(task, {...ops, occupied: () => ++calls === 2}), "cancelled");
  assert.equal(await check(task, {...ops, matching: () => false, attention: assert.fail}), "changed");
  assert.equal(await check(task, ops), "launched");
  assert.equal(await check(task, ops), "cancelled");
  assert.equal(starts, 1);
});

test("portable quit to launch: hold, manual resume, occupancy and one claim for an external merge", {
  skip: !process.env.PI_PR_WAKE_SMOKE || !process.env.PI_PRS_TEST_DIR,
}, t => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "portable-quit-")));
  t.after(() => rmSync(home, {recursive:true, force:true}));
  const agent = join(home, ".pi/agent");
  const dir = join(agent, "git/github.com/behaghel");
  mkdirSync(dir, {recursive:true});
  symlinkSync(realpathSync(process.env.PI_PRS_TEST_DIR), join(dir,"pi-prs"));
  mkdirSync(join(agent,"sessions"));
  const file = join(agent,"sessions/saved.jsonl");
  writeFileSync(file, "");
  const cwd = join(home,"checkout");
  const env = {...process.env, HOME:home, HERDR_ENV:"1", HERDR_SOCKET_PATH:file, HERDR_WORKSPACE_ID:"fixture"};
  execFileSync("git", ["clone","--quiet","--shared","--no-checkout",process.cwd(),cwd], {env});
  execFileSync("git", ["symbolic-ref","HEAD","refs/heads/portable-fixture"], {env,cwd});
  execFileSync("git", ["update-ref","HEAD",execFileSync("git",["rev-parse","HEAD"],{encoding:"utf8"}).trim()], {env,cwd});
  execFileSync("git", ["remote","set-url","origin","https://github.com/sample/repo.git"], {env,cwd});
  execFileSync("git", ["sparse-checkout","set","--no-cone","/README.md"], {env,cwd});
  execFileSync("git", ["read-tree","-mu","HEAD"], {env,cwd});
  const bin = join(home, "bin");
  mkdirSync(bin);
  symlinkSync(execFileSync("which", ["git"], {encoding:"utf8"}).trim(), join(bin,"git"));
  // Exercise the real child process boundary without access to gh, Herdr or Pi.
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
    assert.deepEqual(ticket.watches,[]);
    events.session_start({},ctx);
    assert.deepEqual(tickets(),[]);
    events.session_shutdown({reason:"quit"},ctx);
  `], {env,cwd});
  // The ticket writer has exited. Use separate worker processes just like launchd.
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

test("portable fork wakes once on an independent merged PR without consulting the local PR", {
  skip: !process.env.PI_PR_WAKE_SMOKE || !process.env.PI_PRS_TEST_DIR,
}, async () => {
  const provider = loadAttention(process.env.PI_PRS_TEST_DIR);
  assert.ok(provider);
  const url = "https://github.com/other/project/pull/10";
  const entries = [{type:"custom",customType:"pi-prs-deferred-watches",data:[{url,babysit:true,independent:true}]}];
  const attention = provider.captureAttention(entries,{repository:"sample/repo", branch:"topic", head:"a".repeat(40)});
  assert.ok(attention);
  const task = JSON.parse(JSON.stringify({attention, cwd:"/work"}));
  let starts = 0;
  const result = await check(task, {
    unchanged: () => true, matching: () => true, occupied: () => false,
    attention: (value,cwd) => provider.checkAttention(value,cwd,async (cmd,args) => {
      assert.equal(cmd, "gh");
      assert.deepEqual(args.slice(0,3),["pr","view",url]);
      return {code:0,stderr:"",stdout:JSON.stringify({number:10,url,state:"MERGED",headRefOid:"b".repeat(40)})};
    }),
    claim: () => true, launch: () => { starts++; },
  });
  assert.equal(result,"launched");
  assert.equal(starts,1);
});

test("park only active undelivered waits from this session and origin", () => {
  const wait = (n, action = "wait") => ({
    type: "custom",
    customType: "deployment-follow-up",
    id: `w${n}`,
    data: { action, session: "current", pr: `sample/repo#${n}`, background: true },
  });
  const legacy = wait(9);
  delete legacy.data.background;
  const entries = [
    legacy,
    wait(10),
    wait(11),
    wait(11, "cancel"),
    wait(12),
    { type: "custom_message", customType: "production-deployed", details: { waits: ["w12"] } },
    wait(13),
  ];
  assert.deepEqual(parkedDeployments(entries, "current", "sample/repo"), [
    "sample/repo#10",
    "sample/repo#13",
  ]);
  assert.deepEqual(parkedDeployments(entries, "fork", "sample/repo"), []);
  assert.deepEqual(parkedDeployments(entries, "current", "sample/other"), []);
});
test("closed review leaves a live deployment wait; one matching release reopens once without GitHub", async (t) => {
  const common = mkdtempSync(join(tmpdir(), "parked-"));
  t.after(() => rmSync(common, { recursive: true, force: true }));
  const task = {
    ...ticket,
    deployments: ["sample/repo#10", "sample/repo#11"],
    repository: "sample/repo",
    common,
  };
  let launches = 0,
    claimed = false;
  const ops = {
    unchanged: () => true,
    matching: () => true,
    occupied: () => false,
    observe: async () => ({ ci: { open: false } }),
    samePR: assert.fail,
    claim: () => {
      if (claimed) return false;
      claimed = true;
      return true;
    },
    launch: async () => {
      launches++;
    },
  };
  assert.equal(await check(task, ops), "waiting");
  const parked = { ...task, target: undefined };
  ops.observe = assert.fail;
  assert.equal(await check(parked, ops), "waiting");
  const dir = join(common, "deployment-events/v1/production");
  mkdirSync(dir, { recursive: true });
  const revision = "d".repeat(40);
  const publish = (repository) =>
    writeFileSync(
      join(dir, `${revision}.json`),
      JSON.stringify({
        repository,
        revision,
        environment: "production",
        pullRequests: [10, 11],
        deployedAt: new Date().toISOString(),
      }),
    );
  publish("another/repo");
  assert.equal(await check(parked, ops), "waiting");
  publish("sample/repo");
  assert.equal(await check(parked, { ...ops, matching: () => false }), "changed");
  assert.equal(await check(parked, { ...ops, occupied: () => true }), "busy");
  assert.equal(await check(parked, ops), "launched");
  await check(task, ops);
  assert.equal(launches, 1);
});
const deferred = (...rows) => ({
  type: "custom",
  customType: "pi-prs-deferred-watches",
  data: rows.map((n) => ({ url: target.url.replace(/10$/, String(Math.abs(n))), babysit: n > 0 })),
});
const watches = parkedWatches([deferred(11, 12)], "sample/repo");
const multi = { ...ticket, repository: "sample/repo", watches };
const otherHead = "b".repeat(40);

test("only current babysat origin watches qualify; seen items belong to one PR", () => {
  const latest = deferred(10, -11, 12, 12);
  latest.data.push({ url: "https://github.com/other/repo/pull/13", babysit: true });
  const items = parkedWatches([deferred(9), latest, review, ci], "sample/repo");
  assert.deepEqual(
    items.map((i) => [i.target.number, i.seen]),
    [
      [10, ["one", "two"]],
      [12, []],
    ],
  );
  assert.deepEqual(parkedWatches([latest, deferred()], "sample/repo"), []);
});

test("one session launch for multiple babysat findings even after the checkout PR closes", async () => {
  let claimed = false,
    launches = 0;
  const ops = {
    unchanged: () => true,
    matching: () => true,
    occupied: () => false,
    observe: async () => ({ ci: { open: false } }),
    samePR: assert.fail,
    observeWatch: async (t) => ({
      ci: { open: true, headRefOid: otherHead, failures: [{ id: `failure-${t.number}` }] },
      feedback: { lifecycle: "open", openFeedback: [] },
    }),
    claim: () => {
      if (claimed) return false;
      claimed = true;
      return true;
    },
    launch: async (t) => {
      assert.equal(t.file, ticket.file);
      launches++;
    },
  };
  assert.equal(await check(ticket, { ...ops, observeWatch: assert.fail }), "closed");
  assert.equal(await check(multi, ops), "launched");
  assert.equal(await check(multi, ops), "cancelled");
  assert.equal(launches, 1);
});

test("off-branch only: ignore seen and self feedback, isolate errors, recheck occupancy", async () => {
  const task = { ...multi, target: undefined };
  const ops = {
    unchanged: () => true,
    matching: () => true,
    occupied: () => false,
    observe: assert.fail,
    observeWatch: async () => ({
      ci: { open: true, headRefOid: otherHead, failures: [] },
      feedback: {
        lifecycle: "open",
        viewerLogin: "me",
        openFeedback: [{ id: "self", author: "me" }],
      },
    }),
    claim: () => true,
    launch: () => {},
  };
  assert.equal(await check(task, ops), "waiting");
  ops.observeWatch = async () => ({ ci: { open: false } });
  assert.equal(await check(task, ops), "closed");
  ops.observeWatch = async (t) => {
    if (t.number === 11) throw Error("unavailable");
    return {
      ci: { open: true, headRefOid: otherHead, failures: [] },
      feedback: { lifecycle: "open", openFeedback: [{ id: "new", author: "reviewer" }] },
    };
  };
  let calls = 0;
  assert.equal(
    await check(task, { ...ops, occupied: () => ++calls === 2, launch: assert.fail }),
    "cancelled",
  );
  assert.equal(await check(task, ops), "launched");
});

test("already delivered or stale session feedback cannot reopen the session", async () => {
  const task = {
    ...multi,
    target: undefined,
    watches: parkedWatches([deferred(10), review, ci], "sample/repo"),
  };
  for (const [head, lifecycle, id] of [
    [otherHead, "open", "one"],
    ["", "open", "new"],
    [otherHead, "merged", "new"],
  ]) {
    assert.equal(
      await check(task, {
        unchanged: () => true,
        matching: () => true,
        occupied: () => false,
        observeWatch: async () => ({
          ci: { open: true, headRefOid: head, failures: [] },
          feedback: { lifecycle, openFeedback: [{ id }] },
        }),
        launch: assert.fail,
      }),
      "waiting",
    );
  }
});

test("only the uninterrupted babysat watch survives exit", () => {
  for (const branch of [
    [watch],
    [watch, babysit, { ...watch, data: { version: 1, target: null } }],
    [watch, babysit, watch],
    [babysit, watch],
  ])
    assert.equal(delegation(branch), undefined);
  assert.deepEqual(ticket.target, target);
});
test("resume catches only undelivered external unresolved feedback or fresh failures", () => {
  const feedback = {
    viewerLogin: "me",
    openFeedback: [
      { id: "one", author: "bot" },
      { id: "3", author: "me" },
    ],
  };
  const checks = { failures: [{ id: "two" }] };
  assert.equal(fresh(ticket, feedback, checks), false);
  assert.ok(fresh(ticket, feedback, { failures: [{ id: "rerun" }] }));
  assert.ok(fresh(ticket, { openFeedback: [{ id: "4", author: "copilot" }] }, checks));
});
test("guard against concurrent resumption, moved worktree and stale head before launch", async () => {
  for (const change of ["none", "live", "edited", "changed", "closed", "head", "lost"]) {
    const launched = [];
    let calls = 0;
    const result = await check(ticket, {
      unchanged: () => change !== "edited",
      matching: () => change !== "changed",
      occupied: () => ++calls === 2 && change === "live",
      observe: async () => ({
        ci: {
          open: change !== "closed",
          headRefOid: change === "head" ? "other" : "abc",
          failures: [{ id: "rerun" }],
        },
        feedback: { openFeedback: [] },
      }),
      samePR: async () => ({ matches: true }),
      claim: () => change !== "lost",
      launch: async (t) => launched.push(t.file),
    });
    assert.deepEqual(launched, change === "none" ? [ticket.file] : [], `${change}: ${result}`);
  }
});
function session() {
  const events = {},
    history = [],
    messages = [],
    warnings = [];
  const head = "a".repeat(40);
  const ctx = {
    cwd: "/work",
    mode: "tui",
    isProjectTrusted: () => true,
    isIdle: () => true,
    sessionManager: { getBranch: () => history, getSessionId: () => "saved" },
    ui: { notify: (text) => warnings.push(text) },
  };
  const on = (name, fn) => {
    events[name] = fn;
  };
  const pi = {
    on,
    events: { on },
    sendMessage: (msg, options) => {
      messages.push([msg, options]);
      history.push({ ...msg, type: "custom_message" });
    },
  };
  const repo = { branch: "feature", head, repository: "sample/repo", remotes: "origin" };
  function boot() {
    registerCheckoutConflicts(pi, () => true, () => ({ ...repo }));
    assert.equal(events.tool_call, undefined);
    assert.equal(events.tool_result, undefined);
    events.session_start({}, ctx);
  }
  boot();
  const state = (mergeState, watching = true, checkoutConflicts = false) =>
    events["pi-prs:state"]({
      source: "pi-prs",
      protocol: 1,
      checkoutConflicts,
      health: "ok",
      branch: repo.branch,
      pullRequest: { target, watching, mergeState, headRefOid: head, lifecycle: "open" },
    });
  return {
    ctx,
    history,
    messages,
    repo,
    boot,
    state,
    settle: () => events.agent_settled({}, ctx),
  };
}
test("a native checkout conflict provider suppresses even a cached legacy conflict", async () => {
  const s = session();
  s.history.push(watch, babysit);
  s.ctx.isIdle = () => false;
  await s.state("conflicting");
  await s.state("conflicting", true, true);
  s.ctx.isIdle = () => true;
  await s.settle();
  assert.deepEqual(s.messages, []);
});
test("only a confirmed babysat conflict starts one idle turn per head, including after reload", async () => {
  const s = session();
  s.history.push(watch);
  await s.state("conflicting");
  s.history.push(babysit);
  for (const merge of ["blocked", "unknown", "mergeable"]) await s.state(merge);
  s.ctx.isIdle = () => false;
  await s.state("conflicting");
  assert.equal(s.messages.length, 0);
  s.ctx.isIdle = () => true;
  await s.settle();
  assert.equal(s.messages.length, 1);
  assert.equal(s.messages[0][1].triggerTurn, true);
  assert.match(s.messages[0][0].content, /sample\/repo#10/);
  s.boot();
  await s.state("conflicting");
  assert.equal(s.messages.length, 1);
  assert.equal(delegation(s.history).conflictHead, s.repo.head);
});
test("a parked conflict wakes only the matching head and not an already delivered conflict", async () => {
  const ops = {
    unchanged: () => true,
    matching: () => true,
    occupied: () => false,
    claim: () => true,
    launch: () => {},
    observe: async () => ({
      ci: { open: true, headRefOid: ticket.head, failures: [] },
      feedback: { openFeedback: [] },
    }),
    samePR: async () => ({ matches: true, conflicting: true }),
  };
  assert.equal(await check(ticket, ops), "launched");
  assert.equal(await check({ ...ticket, conflictHead: ticket.head }, ops), "waiting");
  assert.equal(
    await check(ticket, { ...ops, samePR: async () => ({ matches: true, conflicting: false }) }),
    "waiting",
  );
  assert.notEqual(
    await check(ticket, { ...ops, samePR: async () => ({ matches: false, conflicting: true }) }),
    "launched",
  );
});

test(
  "installed pi-prs can be loaded by the unattended runtime",
  {
    skip: !process.env.PI_PR_WAKE_SMOKE,
  },
  () => {
    const p = loadPrs();
    for (const k of ["fetchFeedback", "fetchCiSnapshot", "discoverPullRequest"])
      assert.equal(typeof p[k], "function");
  },
);
