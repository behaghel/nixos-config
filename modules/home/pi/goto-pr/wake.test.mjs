import test from "node:test";
import assert from "node:assert/strict";
import { delegation, parkedDeployments } from "./park.ts";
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
      samePR: async () => true,
      claim: () => change !== "lost",
      launch: async (t) => launched.push(t.file),
    });
    assert.deepEqual(launched, change === "none" ? [ticket.file] : [], `${change}: ${result}`);
  }
});
test("installed pi-prs can be loaded by the unattended runtime", {
  skip: !process.env.PI_PR_WAKE_SMOKE,
}, () => {
  const p = loadPrs();
  for (const k of ["fetchFeedback", "fetchCiSnapshot", "discoverPullRequest"])
    assert.equal(typeof p[k], "function");
});
