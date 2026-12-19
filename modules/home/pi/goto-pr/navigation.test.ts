import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { install } from "./index.ts";

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), "goto-pr-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const agents = [],
    focus = [],
    notices = [];
  function session(file, pane, history = []) {
    const handlers = {},
      commands = {},
      status = [];
    const on = (name, fn) => {
      handlers[name] = fn;
    };
    const ctx = {
      mode: "tui",
      cwd: "/work/" + file,
      sessionManager: {
        getSessionFile: () => file,
        getSessionName: () => undefined,
        getBranch: () => history,
      },
      ui: {
        setStatus: (_, text) => status.push(text),
        notify: (text) => notices.push(text),
        select: async () => undefined,
      },
    };
    install(
      {
        on,
        events: { on },
        registerCommand: (name, c) => (commands[name] = c),
        exec: async (cmd, args) => {
          assert.equal(cmd, "herdr");
          if (args[1] === "focus") focus.push(args[2]);
          return { code: 0, stdout: JSON.stringify({ result: { agents } }) };
        },
      },
      dir,
      true,
    );
    agents.push({ agent: "pi", pane_id: pane, agent_session: { kind: "path", value: file } });
    handlers.session_start({}, ctx);
    return {
      ctx,
      status,
      go: (q) => commands["goto-pr"].handler(q, ctx),
      complete: (q) => commands["goto-pr"].getArgumentCompletions(q),
      state: (number) =>
        handlers["pi-prs:state"]({
          protocol: 1,
          source: "pi-prs",
          health: "ok",
          pullRequest: number
            ? {
                target: { host: "github.com", owner: "org", name: "app", number },
                watching: true,
                lifecycle: "open",
                ci: { state: "failed" },
                unresolvedThreadCount: 2,
              }
            : undefined,
        }),
    };
  }
  return { session, agents, focus, notices };
}

test("two PRs still reach one session after a branch change and restart", async (t) => {
  const { session, agents, focus } = setup(t);
  const a = session("/a", "w1:p1");
  a.state(438);
  a.state(452);
  a.state(452);
  assert.match(a.status.at(-1), /452.*failed.*2/);
  a.state(null);
  agents.length = 0;
  session("/a", "w1:p2");
  const b = session("/b", "w1:p3");
  await b.go("438");
  await b.go("#452");
  await b.go("43");
  assert.deepEqual(focus, ["w1:p2", "w1:p2"]);
  assert.equal((await b.complete("app")).length, 2);
});
test("ambiguous PRs require choice, cancelled and replaced panes never focus", async (t) => {
  const { session, agents, focus, notices } = setup(t);
  session("/a", "w1:p1").state(7);
  const b = session("/b", "w1:p2");
  await b.go("link other/app#7");
  let rows: string[] = [];
  b.ctx.ui.select = async (_, options) => {
    rows = options;
    return undefined;
  };
  await b.go("7");
  assert.equal(rows.length, 2);
  b.ctx.ui.select = async (_, options) => {
    agents[0].agent_session.value = "/new";
    return options.find((x) => x.includes("org/app"));
  };
  await b.go("");
  assert.deepEqual(focus, []);
  assert.match(notices.at(-1), /changed/);
});
test("old watches, including stopped watches, are navigation links, not active watches", async (t) => {
  const { session, focus } = setup(t);
  session(
    "/a",
    "w1:p1",
    [{ host: "github.com", owner: "org", name: "app", number: 12 }, null].map((target) => ({
      type: "custom",
      customType: "pi-prs-watch-state",
      data: { version: 1, target },
    })),
  );
  const b = session("/b", "w1:p2");
  await b.go("org/app#12");
  assert.deepEqual(focus, ["w1:p1"]);
});
