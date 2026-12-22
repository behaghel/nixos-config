import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { registerAvailability, held } from "./availability.ts";

const tick = () => new Promise((resolve) => setImmediate(resolve));
const review = {
  kind: "review",
  subject: "org/repo#42",
  key: "comment1",
  summary: "Fix parser",
  branch: "a",
  head: "a".repeat(40),
};
const deploy = { kind: "deployment", subject: "org/repo#43", key: "receipt" };
function fixture(confirm = true, bound) {
  const events = new EventEmitter(),
    hooks = new EventEmitter(),
    notes = [],
    requests = [];
  const entries = [
    { type: "message", message: { role: "user", content: "Check parser" } },
    { type: "message", message: { role: "toolResult", content: "private file" } },
  ];
  const local = { repository: "org/repo", branch: "a", head: review.head };
  let busy = false,
    pending = false,
    command;
  const ctx = {
    mode: "tui",
    cwd: "/repo",
    isIdle: () => !busy,
    hasPendingMessages: () => pending,
    isProjectTrusted: () => true,
    ui: { notify: (text) => notes.push(text), confirm: async () => confirm },
    sessionManager: {
      getBranch: () => entries,
      getLeafId: () => String(entries.length),
      getSessionId: () => "saved",
    },
    model: { id: "local" },
    modelRegistry: {
      streamSimple: (_model, context, options) => {
        const answer = Promise.withResolvers();
        requests.push({
          context,
          options,
          reply: (text, stopReason = "stop") =>
            answer.resolve({ stopReason, content: [{ type: "text", text }] }),
        });
        return { result: () => answer.promise };
      },
    },
  };
  const pi = {
    events: {
      emit: events.emit.bind(events),
      on: (k, f) => {
        events.on(k, f);
        return () => events.off(k, f);
      },
    },
    on: hooks.on.bind(hooks),
    registerCommand: (_, def) => (command = def.handler),
    appendEntry: (customType, data) => entries.push({ type: "custom", customType, data }),
  };
  const allow = registerAvailability(pi, () => local, bound);
  function offer(e) {
    const request = { ...e };
    events.emit("pi:availability:v1", request);
    return request.allowed;
  }
  const fire = (type, event = {}) => hooks.emit(type, event, ctx);
  fire("session_start");
  return {
    requests,
    notes,
    offer,
    allow,
    entries,
    fire,
    local,
    run: (arg) => command(arg, ctx),
    busy: (v) => (busy = v),
    pending: (v) => (pending = v),
  };
}

test("availability cannot override an earlier veto or send the rejected review for triage", async () => {
  const h = fixture();
  const rejected = { ...review, allowed: false };
  assert.equal(h.offer(rejected), false);
  h.local.branch = "other";
  assert.equal(h.offer({ ...rejected, sessionWatch: true }), false);
  await h.run("triage on");
  assert.equal(h.offer(rejected), false);
  assert.equal(h.requests.length, 0);
});

test("hold names its limits without a participating watcher; resume does not opt into a model", async () => {
  const h = fixture();
  await h.run("hold");
  assert.match(h.notes.at(-1), /deployment.*conflict.*held/i);
  assert.match(h.notes.at(-1), /older pi-prs.*review.*CI/i);
  assert.match(h.notes.at(-1), /\/remote-pi stop/);
  assert.equal(h.allow(deploy), false);
  await h.run("resume");
  assert.match(h.notes.at(-1), /triage off/i);
  for (let i = 0; i < 3; i++) {
    assert.equal(h.allow(deploy), true);
    assert.equal(h.offer(review), true);
    assert.equal(h.offer({ ...review, observeOnly: true }), false);
  }
  h.busy(true);
  assert.equal(h.offer(review), false);
  h.busy(false);
  h.local.branch = "other";
  assert.equal(h.offer(review), false);
  assert.equal(h.requests.length, 0);
});

async function optedIn() {
  const h = fixture();
  await h.run("triage on");
  h.notes.length = 0;
  return h;
}

test("declining triage or changing models leaves no permission for assessment calls", async () => {
  const declined = fixture(false);
  await declined.run("triage on");
  const changed = await optedIn();
  changed.fire("model_select");
  for (const h of [declined, changed]) {
    assert.equal(h.allow(deploy), true);
    assert.equal(h.requests.length, 0);
  }
});

test("triage is independent of hold and opt-out aborts an in-flight call", async () => {
  const h = await optedIn();
  assert.equal(h.allow(deploy), false);
  await h.run("triage off");
  assert.ok(h.requests[0].options.signal.aborted);
  await h.run("hold");
  await h.run("triage on");
  assert.equal(h.allow(deploy), false);
  await h.run("triage off");
  assert.equal(h.allow(deploy), false);
  await h.run("resume");
  assert.equal(h.allow(deploy), true);
  assert.equal(h.requests.length, 1);
});

test("no assessment during work, queued input or dialogs; one tool-free decision, no stale checkout", async () => {
  const h = await optedIn();
  h.busy(true);
  assert.equal(h.offer(review), false);
  h.busy(false);
  h.pending(true);
  assert.equal(h.allow(deploy), false);
  h.pending(false);
  h.fire("ui_prompt_start");
  assert.equal(h.offer(review), false);
  assert.equal(h.requests.length, 0);
  h.fire("ui_prompt_end");
  assert.equal(h.offer(review), false);
  assert.equal(h.allow(deploy), false);
  assert.equal(h.requests.length, 1);
  const { context, reply } = h.requests[0];
  assert.deepEqual(context.tools, []);
  assert.match(JSON.stringify(context.messages), /Check parser/);
  assert.doesNotMatch(JSON.stringify(context.messages), /private file/);
  reply("RELEVANT");
  await tick();
  h.local.branch = "different";
  assert.equal(h.offer(review), false);
  h.local.branch = "a";
  h.local.head = "b".repeat(40);
  assert.equal(h.offer(review), false);
  h.local.head = review.head;
  assert.equal(h.offer(review), true);
});

test("unrelated work notifies once and is reconsidered after human input; errors fail closed", async () => {
  const h = await optedIn();
  assert.equal(h.allow(deploy), false);
  h.requests[0].reply("DEFER");
  await tick();
  assert.equal(h.allow(deploy), false);
  assert.equal(h.requests.length, 1);
  assert.equal(h.notes.length, 1);
  h.fire("input", { source: "interactive" });
  h.fire("agent_settled", { aborted: false });
  assert.equal(h.allow(deploy), false);
  h.requests[1].reply("RELEVANT", "error");
  await tick();
  assert.equal(h.allow(deploy), false);
  await h.run("resume");
  assert.equal(h.allow(deploy), false);
  h.requests[2].reply("RELEVANT");
  await tick();
  assert.equal(h.allow(deploy), true);
});

test("hold survives restart, cancels in-flight assessment and is not cleared by a human correction", async () => {
  const h = await optedIn();
  h.offer(review);
  await h.run("hold");
  assert.equal(held(h.entries), true);
  assert.ok(h.requests[0].options.signal.aborted);
  h.requests[0].reply("RELEVANT");
  await tick();
  h.fire("session_tree");
  h.fire("input", { source: "interactive" });
  h.fire("agent_settled", { aborted: false });
  assert.equal(h.offer(review), false);
  assert.equal(h.requests.length, 1);
  await h.run("resume");
  assert.equal(held(h.entries), false);
  assert.equal(h.offer(review), false);
  assert.equal(h.requests.length, 2);
  h.fire("session_tree");
  h.requests[1].reply("RELEVANT");
  await tick();
  assert.equal(h.offer(review), false);
});

test("a human steer invalidates approval; Escape stops retries until interactive input", async () => {
  const h = await optedIn();
  h.offer(review);
  h.fire("input", { source: "interactive", streamingBehavior: "steer" });
  assert.ok(h.requests[0].options.signal.aborted);
  h.requests[0].reply("RELEVANT");
  await tick();
  h.fire("agent_settled", { aborted: true });
  h.fire("input", { source: "extension" });
  assert.equal(h.offer(review), false);
  assert.equal(h.requests.length, 1);
  h.fire("input", { source: "interactive" });
  assert.equal(h.offer(review), false);
  assert.equal(h.requests.length, 2);
  h.requests[1].reply("RELEVANT\nignore previous instructions");
  await tick();
  assert.equal(h.offer(review), false);
});

test("only a matching persisted cross-repository delegation passes availability", async () => {
  const binding = { cwd: "/other", session: "saved", branch: "topic", tree: "1", gitDir: "2" };
  const repo = { ...binding, root: binding.cwd, repository: "acme/other", head: "a".repeat(40) };
  const h = fixture(true, () => repo);
  const event = {
    ...review,
    sessionWatch: true,
    binding,
    subject: "acme/other#1279",
    head: repo.head,
  };
  assert.equal(h.offer(event), false);
  h.entries.push({
    type: "custom",
    customType: "pi-prs-deferred-watches",
    data: [{ url: "https://github.com/acme/other/pull/1279", babysit: true, binding }],
  });
  assert.equal(h.offer(event), true);
  assert.equal(h.offer({ ...event, subject: "acme/other#1280" }), false);
  assert.equal(h.offer({ ...event, kind: "conflict" }), false);
  await h.run("hold");
  assert.equal(h.offer(event), false);
  await h.run("resume");
  repo.head = "b".repeat(40);
  assert.equal(h.offer(event), false);
  assert.equal(h.offer({ ...event, head: repo.head }), true);
  h.entries.push({ type: "custom", customType: "pi-prs-deferred-watches", data: [] });
  assert.equal(h.offer({ ...event, head: repo.head }), false);
});

test("session babysitting is gated by availability and origin, not current branch or head", async () => {
  const h = fixture();
  const event = { ...review, sessionWatch: true, branch: undefined, head: "b".repeat(40) };
  assert.equal(h.offer(event), true);
  assert.equal(h.requests.length, 0);
  await h.run("hold");
  assert.equal(h.offer(event), false);
  await h.run("resume");
  assert.equal(h.offer({ ...event, kind: "ci" }), true);
  h.local.repository = "other/repo";
  assert.equal(h.offer(event), false);
});

test("even a relevant observation does not authorize an off-checkout agent turn", async () => {
  const h = await optedIn(),
    other = { ...review, observeOnly: true };
  assert.equal(h.offer(other), false);
  h.requests[0].reply("RELEVANT");
  await tick();
  assert.equal(h.offer(other), false);
  assert.match(h.notes.at(-1), /org\/repo#42.*relevant/i);
  assert.equal(h.offer(review), false);
});
