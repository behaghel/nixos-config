// Exercise command dispatch with the installed Pi and pi-prs. Neither a real shell nor a model/provider is invoked.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir, homedir } from "node:os";
import { createRequire } from "node:module";
import { registerAvailability } from "./availability.ts";
import { registerBabysitting, registerCrossRepo } from "./babysit.ts";
import { delegation } from "./park.ts";

const options = { skip: !process.env.PI_PR_WAKE_SMOKE, timeout: 15000 };

test(
  "real SDK routes a successful creation through the native watch command and honors unwatch",
  options,
  (t) => exercise(t, "match"),
);
test(
  "real SDK adds automatic babysitting without replacing the previous watch",
  { ...options, skip: options.skip || !process.env.PI_PRS_TEST_DIR },
  (t) => exercise(t, "add"),
);
test(
  "real SDK delegates another repository, delivers to this conversation and stops by URL",
  { ...options, skip: options.skip || !process.env.PI_PRS_TEST_DIR },
  (t) => exercise(t, "foreign"),
);
test(
  "real SDK holds, triages and then delivers a different branch's CI failure once",
  { ...options, skip: options.skip || !process.env.PI_PRS_TEST_DIR },
  (t) => exercise(t, "triage"),
);
for (const scenario of ["replaced PR", "changed head", "unsupported watcher"]) {
  test(`no delegation or fallback after dispatch: ${scenario}`, options, (t) =>
    exercise(t, scenario),
  );
}

async function exercise(t, scenario) {
  const base = join(homedir(), ".pi/agent");
  const version = readFileSync(join(base, "install/current-version"), "utf8").trim();
  const n = join(base, "install/releases", version, "node_modules");
  const sdk = await import(join(n, "@earendil-works/pi-coding-agent/dist/index.js"));
  const jiti = createRequire(import.meta.url)(join(n, "jiti")).createJiti(import.meta.url, {
    alias: {
      "@earendil-works/pi-coding-agent": join(n, "@earendil-works/pi-coding-agent/dist/index.js"),
      "@earendil-works/pi-tui": join(n, "@earendil-works/pi-tui/dist/index.js"),
    },
  });
  const source =
    scenario === "unsupported watcher"
      ? "npm/node_modules/pi-prs"
      : "git/github.com/behaghel/pi-prs";
  const dir =
    (scenario !== "unsupported watcher" && process.env.PI_PRS_TEST_DIR) || join(base, source);
  const prs = (await jiti.import(join(dir, "src/index.ts"))).default;
  const cwd = mkdtempSync(join(tmpdir(), "auto-watch-")),
    agentDir = cwd;
  let session;
  t.after(async () => {
    await session?.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
    session?.dispose();
    rmSync(cwd, { recursive: true, force: true });
  });
  const settingsManager = sdk.SettingsManager.inMemory({
    compaction: { enabled: false },
    retry: { enabled: false },
  });
  const modelRuntime = await sdk.ModelRuntime.create({
    authPath: join(cwd, "auth.json"),
    modelsPath: join(cwd, "models.json"),
    modelsStorePath: join(cwd, "store.json"),
    refreshOnCreate: false,
    allowModelNetwork: false,
  });
  modelRuntime.registerProvider("local-test", {
    api: "openai-completions",
    baseUrl: "https://test.invalid",
    apiKey: "fixture",
    models: [
      {
        id: "fake",
        name: "fake",
        reasoning: false,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 128000,
        maxTokens: 1024,
      },
    ],
  });
  const head = "a".repeat(40),
    url = "https://github.com/acme/repo/pull/42";
  const meta = {
    url,
    headRefOid: head,
    isCrossRepository: false,
    viewerDidAuthor: true,
    number: 42,
    state: "OPEN",
    headRepositoryOwner: { login: "acme" },
    mergeStateStatus: "DIRTY",
  };
  let checkName = "parser";
  let previous = scenario === "add";
  const old = { ...meta, number: 41, url: url.replace(/42$/, "41"), mergeStateStatus: "CLEAN" };
  let created = false,
    turns = 0,
    commands = 0;
  const result = (v) => ({
    code: 0,
    stderr: "",
    stdout: typeof v === "string" ? v : JSON.stringify(v),
  });
  const foreign = { url: "https://github.com/acme/other/pull/1279", cwd: "/other worktree", head };
  const exec = async (cmd, args) => {
    if (args[0] === "pr" && args[2] === foreign.url)
      return result({
        ...meta,
        number: 1279,
        url: foreign.url,
        headRefName: "topic",
        statusCheckRollup: [
          {
            __typename: "CheckRun",
            name: "parser",
            status: "COMPLETED",
            conclusion: "FAILURE",
            detailsUrl: "https://ci.example/parser",
          },
        ],
      });
    if (cmd === "git" && args[0] === "remote") return result("origin");
    if (cmd === "git")
      return result(
        args.includes("symbolic-ref")
          ? previous
            ? "earlier"
            : "feature"
          : args.includes("rev-parse")
            ? "origin/feature"
            : "remote.origin.url https://github.com/acme/repo.git",
      );
    if (scenario === "foreign" && args[0] === "pr" && args[2] === old.url)
      return result({ ...old, statusCheckRollup: [] });
    if (scenario === "triage" && args[0] === "pr" && args[2] === old.url) {
      return result({
        ...old,
        statusCheckRollup: [
          {
            __typename: "CheckRun",
            name: checkName,
            status: "COMPLETED",
            conclusion: "FAILURE",
            detailsUrl: "https://ci.example/parser",
          },
        ],
      });
    }
    if (args[0] === "pr") return result({ ...meta, statusCheckRollup: [] });
    const nodes = previous ? [old] : created ? [meta] : [];
    return result({
      data: {
        repository: {
          pullRequests: { nodes },
          open: { nodes },
          pullRequest: {
            state: "OPEN",
            reviewThreads: { nodes: [], pageInfo: { hasNextPage: false } },
          },
        },
      },
    });
  };
  const errors = [],
    notices = [],
    links = [];
  const delivered = Promise.withResolvers();
  const assessments = [];
  if (scenario === "triage") {
    modelRuntime.streamSimple = (_model, context) => {
      assessments.push(context);
      return {
        result: async () => ({ stopReason: "stop", content: [{ type: "text", text: "RELEVANT" }] }),
      };
    };
  }
  const loader = new sdk.DefaultResourceLoader({
    cwd,
    agentDir,
    settingsManager,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    systemPrompt: "test",
    extensionFactories: [
      async (pi) => {
        const wrapped = {
          ...pi,
          exec,
          sendUserMessage: (...args) => {
            commands++;
            // Change discovery after the caller has verified the creation URL.
            if (scenario === "replaced PR") {
              meta.number = 43;
              meta.url = "https://github.com/acme/repo/pull/43";
            }
            if (scenario === "changed head") meta.headRefOid = "b".repeat(40);
            pi.sendUserMessage(...args);
          },
        };
        if (scenario === "triage")
          registerAvailability(wrapped, () => ({
            repository: "acme/repo",
            head: "b".repeat(40),
            branch: "next-slice",
          }));
        if (scenario === "foreign") {
          const local = (path) => ({
            root: path,
            repository: path === cwd ? "acme/repo" : "acme/other",
            tree: "1",
            gitDir: "2",
            branch: "topic",
            head,
          });
          registerAvailability(wrapped, local, local);
          registerCrossRepo(wrapped, (id) => links.push(id), local);
        }
        await prs(wrapped);
        registerBabysitting(
          wrapped,
          (id) => links.push(id),
          () => ({ branch: "feature", head, repository: "acme/repo" }),
        );
        pi.on("agent_settled", () => {
          if (scenario === "triage" || (scenario === "foreign" && turns >= 3) || turns >= 4)
            setImmediate(delivered.resolve); // Outside the SDK's settled-handler queue.
        });
        pi.registerTool({
          name: "bash",
          label: "test",
          description: "test",
          parameters: { type: "object", properties: { command: { type: "string" } } },
          async execute() {
            created = true;
            return { content: [{ type: "text", text: url }], details: {} };
          },
        });
      },
    ],
  });
  await loader.reload();
  assert.deepEqual(loader.getExtensions().errors, []);
  ({ session } = await sdk.createAgentSession({
    cwd,
    agentDir,
    modelRuntime,
    model: modelRuntime.getModel("local-test", "fake"),
    settingsManager,
    resourceLoader: loader,
    sessionManager: sdk.SessionManager.inMemory(cwd),
    tools: scenario === "foreign" ? ["bash", "delegate_pr"] : ["bash"],
  }));
  session.agent.streamFunction = async (m) => {
    const first = ++turns === 1 && scenario !== "triage";
    const message = {
      role: "assistant",
      content: first
        ? [
            {
              type: "toolCall",
              id: "creation",
              name: scenario === "foreign" ? "delegate_pr" : "bash",
              arguments:
                scenario === "foreign" ? foreign : { command: "gh pr create --title fixture" },
            },
          ]
        : [{ type: "text", text: "Done" }],
      api: m.api,
      provider: m.provider,
      model: m.id,
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: first ? "toolUse" : "stop",
      timestamp: Date.now(),
    };
    return {
      async *[Symbol.asyncIterator]() {
        yield { type: "done", reason: message.stopReason, message };
      },
      result: async () => message,
    };
  };
  await session.bindExtensions({
    mode: "tui",
    onError: (error) => errors.push(error),
    uiContext: {
      confirm: async () => true,
      notify(text, type) {
        notices.push(text);
        if (type === "warning" || type === "error") setImmediate(() => delivered.resolve(text));
      },
    },
  });
  assert.equal(session.getAllTools().find((tool) => tool.name === "bash")?.description, "test");
  if (scenario === "foreign") {
    await session.prompt("Delegate the verified PR");
    assert.deepEqual(
      links,
      ["acme/other#1279"],
      JSON.stringify(session.state.messages.find((m) => m.role === "toolResult")?.content),
    );
    await session.prompt("/pr watch 41"); // Trigger another poll after the tool turn settles.
    await delivered.promise;
    assert.deepEqual(errors, []);
    const delivery = session.sessionManager
      .getBranch()
      .find((e) => e.customType === "pi-prs-ci-failure");
    assert.ok(delivery, JSON.stringify(notices));
    assert.equal(delivery.details.target.url, foreign.url);
    assert.match(delivery.content, /other worktree/);
    await session.prompt(`/pr unwatch ${foreign.url}`);
    assert.match(notices.at(-1), /Stopped watching acme\/other#1279/);
    return;
  }
  if (scenario === "triage") {
    await session.prompt("/availability hold");
    await session.prompt("/pr watch --babysit 41");
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(assessments.length, 0);
    await session.prompt("/availability resume");
    await session.prompt("/pr watch --babysit 41");
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(assessments.length, 0, "resume alone never enables provider calls");
    await delivered.promise;
    assert.equal(turns, 1);
    assert.equal(created, false);
    const delivery = session.sessionManager
      .getBranch()
      .find((e) => e.customType === "pi-prs-ci-failure");
    assert.equal(delivery.details.target.url, old.url);
    assert.match(delivery.content, /return to the interrupted/);
    await session.prompt("/availability triage on");
    await session.prompt("/pr watch --babysit 41");
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(errors, []);
    assert.equal(assessments.length, 0, "already delivered failure is not assessed again");
    checkName = "second check";
    await session.prompt("/pr watch --babysit 41");
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(assessments.length, 1, JSON.stringify(notices));
    assert.deepEqual(assessments[0].tools, []);
    assert.match(JSON.stringify(assessments[0].messages), /second check/);
    assert.equal(turns, 1, "assessment alone is not delivery");
    return;
  }
  if (previous) {
    await session.prompt("/pr watch");
    assert.match(notices.at(-1), /repo#41/);
    previous = false;
  }
  await session.prompt("create");
  assert.ok(
    created,
    JSON.stringify(session.state.messages.find((m) => m.role === "toolResult")?.content),
  );
  const timeout = setTimeout(() => delivered.reject(Error(`Only ${turns} model calls`)), 4000);
  t.after(() => clearTimeout(timeout));
  const refusal = await delivered.promise;
  assert.deepEqual(errors, []);
  assert.deepEqual(links, ["acme/repo#42"]);
  assert.equal(commands, 1);
  if (scenario !== "match" && scenario !== "add") {
    assert.match(
      refusal,
      scenario === "unsupported watcher" ? /^Usage:/ : /Cannot watch pull request/,
    );
    assert.equal(turns, 2, "only the original creation and tool result may reach the model");
    assert.equal(delegation(session.sessionManager.getBranch()), undefined);
    assert.ok(
      !session.sessionManager.getBranch().some((e) => e.customType === "pi-prs-watch-state"),
    );
    return;
  }
  assert.equal(delegation(session.sessionManager.getBranch())?.target.url, url);
  assert.equal(delegation(session.sessionManager.getBranch())?.conflictHead, head);
  assert.equal(turns, 4);
  if (scenario === "add") {
    await session.prompt("/pr list");
    assert.deepEqual(
      notices
        .at(-1)
        .match(/repo#\d+/g)
        .sort(),
      ["repo#41", "repo#42"],
    );
    await session.prompt("/pr unwatch 41");
    assert.equal(delegation(session.sessionManager.getBranch())?.target.url, url);
  }
  await session.prompt("/pr unwatch");
  assert.equal(delegation(session.sessionManager.getBranch()), undefined);
}
