import test from "node:test";
import assert from "node:assert/strict";
import { delegation } from "./park.ts";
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
test("installed pi-prs can be loaded by the unattended runtime", { skip: !process.env.PI_PR_WAKE_SMOKE }, () => {
  const p = loadPrs();
  for (const k of ["fetchFeedback", "fetchCiSnapshot", "discoverPullRequest"])
    assert.equal(typeof p[k], "function");
});
