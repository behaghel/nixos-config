// Exercise command dispatch with the installed Pi and pi-prs. Neither a real shell nor a model/provider is invoked.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir, homedir } from "node:os";
import { createRequire } from "node:module";
import { registerAvailability } from "./availability.ts";
import { loadAttention } from "./park.ts";

const options = { skip: !process.env.PI_PR_WAKE_SMOKE, timeout: 15000 };

test("real SDK enrolls a verified creation without command injection and honors unwatch",
  options, (t) => exercise(t, "match"));
test("real SDK enrolls --repo and --head without a matching checkout or companion",
  options, (t) => exercise(t, "external"));
test("real SDK adds automatic babysitting without replacing the previous watch",
  { ...options, skip: options.skip || !process.env.PI_PRS_TEST_DIR }, (t) => exercise(t, "add"));
test("real SDK holds, triages and then delivers a different branch's CI failure once",
  { ...options, skip: options.skip || !process.env.PI_PRS_TEST_DIR }, (t) => exercise(t, "triage"));
for (const scenario of ["replaced PR", "changed head", "held", "offer"]) {
  test(`native creation never enrolls: ${scenario}`, options, (t) => exercise(t, scenario));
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
  const dir = process.env.PI_PRS_TEST_DIR || join(base, "git/github.com/behaghel/pi-prs");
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
    headRefName: scenario === "external" ? "agent/herbert-peer-resume" : "feature",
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
  const exec = async (cmd, args) => {
    if (cmd === "git" && scenario === "external") return {code:128,stdout:"",stderr:"not a git repository"};
    if (cmd === "git" && args.includes("remote")) return result("origin");
    if (cmd === "git" && args.includes("remote.origin.url")) return result("https://github.com/acme/repo.git");
    if (cmd === "git" && args.includes("rev-parse") && args.at(-1) === "HEAD") return result(head);
    if (created && args[0] === "pr" && args[2] === url) {
      if (scenario === "replaced PR") return result({...meta,number:43,url:url.replace(/42$/, "43")});
      if (scenario === "changed head") return result({...meta,headRefOid:"b".repeat(40)});
    }
    if (cmd === "git")
      return result(
        args.includes("symbolic-ref")
          ? (previous ? "earlier" : "feature")
          : args.includes("rev-parse")
            ? "origin/feature"
            : "remote.origin.url https://github.com/acme/repo.git",
      );
    if (scenario === "triage" && args[0] === "pr" && args[2] === old.url) {
      return result({ ...old, statusCheckRollup: [
        { __typename: "CheckRun", name: checkName, status: "COMPLETED", conclusion: "FAILURE", detailsUrl: "https://ci.example/parser" },
      ] });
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
  const errors = [], notices = [];
  const delivered = Promise.withResolvers();
  const assessments = [];
  if (scenario === "triage") {
    modelRuntime.streamSimple = (_model, context) => {
      assessments.push(context);
      return { result: async () => ({ stopReason: "stop", content: [{ type: "text", text: "RELEVANT" }] }) };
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
            pi.sendUserMessage(...args);
          },
        };
        if (scenario !== "external") registerAvailability(wrapped, () => ({
          repository: "acme/repo", head: "b".repeat(40), branch: "next-slice",
        }));
        await prs(wrapped);
        pi.on("agent_settled", () => {
          if (scenario === "triage" || turns >= 3) setImmediate(delivered.resolve); // Outside the SDK's settled-handler queue.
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
    tools: ["bash"],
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
              name: "bash",
              arguments: { command: scenario === "external"
                ? "devenv -q shell -- gh pr create --repo acme/repo --head agent/herbert-peer-resume --title fixture"
                : "gh pr create --title fixture" },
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
  if (scenario === "triage") {
    await session.prompt("/availability hold");
    await session.prompt("/pr watch --babysit 41");
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(assessments.length, 0);
    await session.prompt("/availability resume");
    await session.prompt("/pr watch --babysit 41");
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(assessments.length, 0, "resume alone never enables provider calls");
    await delivered.promise;
    assert.equal(turns, 1);
    assert.equal(created, false);
    const delivery = session.sessionManager.getBranch().find(e => e.customType === "pi-prs-ci-failure");
    assert.equal(delivery.details.target.url, old.url);
    assert.match(delivery.content, /return to the interrupted/);
    await session.prompt("/availability triage on");
    await session.prompt("/pr watch --babysit 41");
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(errors, []);
    assert.equal(assessments.length, 0, "already delivered failure is not assessed again");
    checkName = "second check";
    await session.prompt("/pr watch --babysit 41");
    await new Promise(resolve => setImmediate(resolve));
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
  // Isolate this fixture from the operator's global Always/Never preference.
  await session.prompt(scenario === "offer" ? "/pr auto offer" : "/pr auto on");
  if (scenario === "held") await session.prompt("/availability hold");
  await session.prompt("create");
  assert.ok(
    created,
    JSON.stringify(session.state.messages.find((m) => m.role === "toolResult")?.content),
  );
  const provider = loadAttention(dir);
  assert.ok(provider);
  const active = () => provider.captureAttention(session.sessionManager.getBranch(), {
    repository: "acme/repo", head, branch: "feature",
  })?.watches.map(w => w.target.url) ?? [];
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(errors, []);
  assert.equal(commands, 0);
  if (!["match", "add", "external"].includes(scenario)) {
    assert.deepEqual(active(), []);
    assert.match(notices.join("\n"), /To babysit:/);
    assert.equal(turns, 2);
    return;
  }
  assert.deepEqual(active().filter(u => u === url), [url], JSON.stringify(notices));
  await delivered.promise;
  assert.equal(turns, 3, "only the conflict starts a follow-up");
  if (scenario === "add") {
    await session.prompt("/pr list");
    assert.deepEqual(notices.at(-1).match(/repo#\d+/g).sort(), ["repo#41", "repo#42"]);
    await session.prompt("/pr unwatch 41");
    assert.deepEqual(active(), [url]);
  }
  await session.prompt("/pr unwatch");
  assert.deepEqual(active(), []);
}
