import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerDeployment } from "./deployment.ts";

const revision = "a".repeat(40);
function fixture(t) {
  const common = mkdtempSync(join(tmpdir(), "deploy-test-"));
  t.after(() => rmSync(common, { recursive: true, force: true }));
  const dir = join(common, "deployment-events/v1/production");
  mkdirSync(dir, { recursive: true });
  const publish = (fields = {}) =>
    writeFileSync(
      join(dir, `${revision}.json`),
      JSON.stringify({
        repository: "Org/Repo",
        environment: "production",
        revision,
        pullRequests: [11, 12, 13],
        deployedAt: new Date().toISOString(),
        ...fields,
      }),
    );
  function session(entries = [], sessionId = "session", allow = () => true) {
    const handlers = {},
      turns = [],
      links = new Set(["org/repo#11", "org/repo#12", "org/other#13"]);
    let tool: { execute: (...args: unknown[]) => Promise<{ content: { text: string }[] }> },
      idle = true;
    const pi = {
      on: (name, fn) => (handlers[name] = fn),
      registerTool: (def) => (tool = def),
      exec: async (_, args) => ({
        code: 0,
        stdout: args.includes("rev-parse") ? common : "git@github.com:org/repo.git",
      }),
      appendEntry: (customType, data) =>
        entries.push({ id: `id${entries.length}`, type: "custom", customType, data }),
      sendMessage: (msg, opts) => {
        turns.push({ msg, opts });
        entries.push({ ...msg, type: "custom_message" });
      },
    };
    const ctx = {
      mode: "tui",
      isIdle: () => idle,
      cwd: common,
      isProjectTrusted: () => true,
      sessionManager: {
        getBranch: () => entries,
        getSessionId: () => sessionId,
        getLeafId: () => String(entries.length),
      },
      ui: { notify: assert.fail, setStatus() {} },
    };
    const deployed = new Set();
    const poll = registerDeployment(
      pi,
      links,
      (ids) => {
        for (const id of ids) deployed.add(id);
      },
      (id) => links.add(id),
      allow,
    );
    t.after(() => handlers.session_shutdown({}, ctx));
    return {
      start: () => handlers.session_start({}, ctx),
      poll,
      entries,
      turns,
      deployed,
      busy: (v) => (idle = !v),
      wait: (pr, action = "wait") => tool.execute("call", { pr, action }, undefined, undefined, ctx),
    };
  }
  return { session, publish };
}

test("a held deployment is rechecked, not consumed, and cancellation wins", async t => {
  const {session, publish} = fixture(t);
  let available = false;
  const s = session([], "session", () => available);
  await s.start();
  await s.wait("org/repo#11");
  await s.wait("org/repo#12");
  publish();
  await s.poll();
  assert.equal(s.turns.length, 0);
  await s.wait("org/repo#11", "cancel");
  available = true;
  await s.poll();
  assert.deepEqual(s.turns[0].msg.details.ids, ["org/repo#12"]);
});

test("one deployment starts one continuation only for the session that owes work", async (t) => {
  const { session, publish } = fixture(t);
  const active = session(),
    done = session();
  await active.start();
  await done.start();
  await active.wait("org/repo#11");
  await active.wait("org/repo#12");
  publish();
  await active.poll();
  await done.poll();
  await active.poll();
  assert.equal(active.turns.length, 1);
  assert.equal(done.turns.length, 0);
  assert.deepEqual([...done.deployed], ["org/repo#11", "org/repo#12"]);
  const { msg, opts } = active.turns[0];
  assert.equal(opts.triggerTurn, true);
  assert.match(msg.content, /#11.*#12/);
  assert.doesNotMatch(msg.content, /#13/);
  assert.match(msg.content, /next agreed slice/);
  const resumed = session(active.entries);
  await resumed.start();
  await resumed.poll();
  assert.equal(resumed.turns.length, 0);
});
test("no wake on wrong repository, staging, mismatched revision, or cancelled commitment", async (t) => {
  const { session, publish } = fixture(t),
    s = session();
  await s.start();
  await s.wait("org/repo#11");
  for (const fields of [
    { repository: "org/other" },
    { environment: "staging" },
    { revision: "b".repeat(40) },
  ]) {
    publish(fields);
    await s.poll();
  }
  await s.wait("org/repo#11", "cancel");
  publish();
  await s.poll();
  assert.equal(s.turns.length, 0);
});
test("defer while busy, recheck outstanding work and never import a forked wait", async (t) => {
  const { session, publish } = fixture(t),
    s = session();
  await s.start();
  await s.wait("org/repo#11");
  const fork = session([...s.entries], "fork");
  await fork.start();
  s.busy(true);
  publish();
  await fork.poll();
  assert.equal(fork.turns.length, 0);
  await s.poll();
  assert.equal(s.turns.length, 0);
  s.busy(false);
  await s.poll();
  assert.equal(s.turns.length, 1);
});
test("already deployed PRs return the evidence without starting another turn", async (t) => {
  const { session, publish } = fixture(t),
    s = session();
  await s.start();
  publish();
  await assert.rejects(s.wait("org/other#13"), /this checkout/);
  const response = await s.wait("Org/Repo#13");
  assert.match(response.content[0].text, /already deployed/);
  await s.poll();
  assert.equal(s.turns.length, 0);
  assert.ok(s.deployed.has("org/repo#13"));
});
