import test from "node:test";
import assert from "node:assert/strict";
import { delegation, parkedDeployments, parkedWatches, verifiedHead } from "./park.ts";
import { registerBabysitting, registerCrossRepo } from "./babysit.ts";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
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

test("#1279: cross-repository delegation requires confirmation and matching PR, target and revision", async () => {
  const url = "https://github.com/acme/other/pull/1279";
  const input = { url, cwd: "/other worktree", head: otherHead };
  const local = {
    root: input.cwd,
    repository: "acme/other",
    tree: "1",
    gitDir: "2",
    branch: "topic",
    head: otherHead,
  };
  const view = {
    url,
    number: 1279,
    state: "OPEN",
    viewerDidAuthor: true,
    isCrossRepository: false,
    headRefName: "topic",
    headRefOid: otherHead,
  };
  for (const mode of [
    "deny",
    "fork",
    "author",
    "changed",
    "branch",
    "url",
    "stale",
    "no listener",
    "ok",
  ]) {
    let tool,
      calls = 0,
      linked;
    const ctx = {
      mode: "tui",
      cwd: "/source",
      isProjectTrusted: () => true,
      sessionManager: {
        getSessionId: () => "session",
        getLeafId: () => "leaf",
        getBranch: () => [],
      },
      ui: { confirm: async () => mode !== "deny" },
    };
    const repo = { ...local };
    const pi = {
      registerTool: (t) => {
        tool = t;
      },
      on: (name, fn) => {
        if (name === "session_start") fn({}, ctx);
      },
      events: {
        on: () => () => {},
        emit: (name, r) => {
          assert.equal(name, "pi-prs:delegate:v1");
          calls++;
          r.accepted = mode !== "no listener";
        },
      },
      exec: async () => {
        if (mode === "changed") repo.tree = "3";
        const changes = {
          fork: { isCrossRepository: true },
          author: { viewerDidAuthor: false },
          branch: { headRefName: "wrong" },
          url: { url: target.url },
          stale: { headRefOid: "a".repeat(40) },
        };
        return { code: 0, stdout: JSON.stringify({ ...view, ...changes[mode] }) };
      },
    };
    registerCrossRepo(
      pi,
      (id) => {
        linked = id;
      },
      (cwd) => (cwd === ctx.cwd ? { repository: "sample/repo" } : { ...repo }),
    );
    const result = tool.execute("id", input, undefined, undefined, ctx);
    if (mode === "ok") {
      await result;
      assert.equal(linked, "acme/other#1279");
    } else {
      await assert.rejects(result, undefined, mode);
      assert.equal(linked, undefined);
    }
    assert.equal(calls, Number(["ok", "no listener"].includes(mode)), mode);
  }
});

test("foreign watches need the original session, exact tree, Git directory, origin and branch", () => {
  const binding = { cwd: "/other", session: "s", branch: "topic", tree: "1", gitDir: "2" };
  const other = { url: "https://github.com/acme/other/pull/11", babysit: true, binding };
  const latest = deferred(11);
  latest.data.push(other);
  const local = { ...binding, repository: "acme/other", head: otherHead, root: "/other" };
  const verify = (change = {}) =>
    verifiedHead(binding, other.url, "s", () => ({ ...local, ...change }));
  assert.equal(verify(), otherHead);
  for (const change of [
    { repository: "other/repo" },
    { branch: "other" },
    { tree: "9" },
    { gitDir: "3" },
    { root: "/" },
  ])
    assert.equal(verify(change), undefined);
  assert.equal(
    verifiedHead(binding, other.url, "fork", () => local),
    undefined,
  );
  const all = parkedWatches([latest], "sample/repo", "s", () => local);
  assert.deepEqual(
    all.map((w) => w.target.url),
    [target.url.replace(/10$/, "11"), other.url],
  );
  assert.equal(parkedWatches([latest], "sample/repo", "fork", () => local).length, 1);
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

test("a foreign wake verifies target identity independently of the session checkout", async () => {
  const watch = {
    ...watches[0],
    binding: { cwd: "/other", session: "s", branch: "topic", tree: "1", gitDir: "2" },
  };
  const task = { ...multi, target: undefined, session: "s", watches: [watch] };
  let head;
  const ops = {
    unchanged: () => true,
    matching: () => true,
    occupied: () => false,
    claim: () => true,
    launch: () => {},
    boundHead: () => head,
    matchesPull: async () => true,
    observeWatch: async (target, cwd) => {
      assert.equal(cwd, watch.binding.cwd);
      return {
        ci: { open: true, headRefOid: otherHead, failures: [{ id: "failure" }] },
        feedback: { lifecycle: "open", openFeedback: [] },
      };
    },
  };
  assert.equal(await check(task, { ...ops, observeWatch: assert.fail }), "waiting");
  head = "c".repeat(40);
  assert.equal(await check(task, ops), "waiting");
  head = otherHead;
  assert.equal(await check(task, { ...ops, matchesPull: async () => false }), "waiting");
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
    commands = [],
    messages = [],
    links = [],
    warnings = [];
  const head = "a".repeat(40);
  const pull = {
    url: target.url,
    headRefOid: head,
    viewerDidAuthor: true,
    isCrossRepository: false,
  };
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
  let published = false;
  const pi = {
    on,
    events: { on },
    getCommands: () => [{ name: "pr", source: "extension" }],
    exec: async (name) => {
      if (name === "git") return { code: 0, stdout: repo.remotes };
      assert.equal(name, "gh");
      return {
        code: 0,
        stdout: JSON.stringify({
          data: { repository: { pullRequests: { nodes: published ? [pull] : [] } } },
        }),
      };
    },
    sendUserMessage: (...args) => commands.push(args),
    sendMessage: (msg, options) => {
      messages.push([msg, options]);
      history.push({ ...msg, type: "custom_message" });
    },
  };
  const repo = { branch: "feature", head, repository: "sample/repo", remotes: "origin" };
  function boot() {
    registerBabysitting(
      pi,
      (id) => links.push(id),
      () => ({ ...repo }),
    );
    events.session_start({}, ctx);
  }
  boot();
  const create = async (
    command = "devenv -q shell -- gh pr create --body-file - <<'EOF'\nbody\nEOF",
    isError = false,
  ) => {
    const event = { toolCallId: "id", toolName: "bash", input: { command } };
    await events.tool_call(event, ctx);
    published = true;
    await events.tool_result(
      { ...event, isError, content: [{ type: "text", text: `${target.url}\n` }] },
      ctx,
    );
  };
  const state = (mergeState, watching = true, additive = false) =>
    events["pi-prs:state"]({
      source: "pi-prs",
      protocol: 1,
      additive,
      health: "ok",
      branch: repo.branch,
      pullRequest: { target, watching, mergeState, headRefOid: head, lifecycle: "open" },
    });
  return {
    ctx,
    history,
    commands,
    messages,
    links,
    pull,
    repo,
    boot,
    create,
    state,
    settle: () => events.agent_settled({}, ctx),
    existing: () => {
      published = true;
    },
  };
}
test("a hold during creation keeps the navigation link but prevents automatic babysitting", async () => {
  const s = session();
  await s.create();
  s.history.push({ type: "custom", customType: "pi-availability-hold", data: true });
  await s.settle();
  assert.deepEqual(s.links, ["sample/repo#10"]);
  assert.equal(s.commands.length, 0);
});

test("an additive watcher accepts a new verified creation alongside an older watch", async () => {
  const s = session();
  s.history.push({
    ...watch,
    id: "old",
    data: { version: 1, target: { ...target, number: 9, url: target.url.replace(/10$/, "9") } },
  });
  await s.state("mergeable", false, true);
  await s.create();
  await s.settle();
  assert.deepEqual(s.commands, [
    [
      `/pr watch --babysit ${target.url}/commits/${s.pull.headRefOid}`,
      { expandPromptTemplates: true },
    ],
  ]);
});

test("a newly published local PR starts native babysitting once at idle; unwatch stays stopped", async () => {
  const s = session();
  await s.create();
  assert.equal(s.commands.length, 0);
  await s.settle();
  assert.deepEqual(s.commands, [
    [
      `/pr watch --babysit ${target.url}/commits/${s.pull.headRefOid}`,
      { expandPromptTemplates: true },
    ],
  ]);
  assert.deepEqual(s.links, ["sample/repo#10"]);
  s.history.push(watch, babysit, { ...watch, data: { version: 1, target: null } });
  s.boot();
  await s.state("conflicting", false);
  await s.settle();
  assert.equal(s.commands.length, 1);
  assert.equal(s.messages.length, 0);
});
test("inspection, failed creation, pre-existing or foreign PRs, concurrent unwatch and checkout changes never delegate", async () => {
  for (const mode of [
    "inspect",
    "error",
    "existing",
    "foreign",
    "fork",
    "head",
    "invalid head",
    "unwatch",
    "changed",
    "upstream",
    "untrusted",
    "other watch",
  ]) {
    const s = session();
    if (mode === "existing") s.existing();
    if (mode === "untrusted") s.ctx.isProjectTrusted = () => false;
    if (mode === "foreign") s.pull.viewerDidAuthor = false;
    if (mode === "fork") s.pull.isCrossRepository = true;
    if (mode === "head") s.pull.headRefOid = "b".repeat(40);
    if (mode === "invalid head") s.repo.head = s.pull.headRefOid = "abc";
    if (mode === "other watch") s.history.push(watch);
    await s.create(mode === "inspect" ? "echo 'gh pr create'" : undefined, mode === "error");
    if (mode === "changed") s.repo.branch = "other";
    if (mode === "upstream") s.repo.remotes = "origin\nupstream";
    if (mode === "unwatch")
      s.history.push({ ...watch, id: "stop", data: { version: 1, target: null } });
    await s.settle();
    assert.deepEqual(s.commands, [], mode);
  }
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
