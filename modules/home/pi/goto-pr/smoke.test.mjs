// Exercise command dispatch with the installed Pi and pi-prs. Neither a real shell nor a model/provider is invoked.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir, homedir } from "node:os";
import { createRequire } from "node:module";
import { registerBabysitting } from "./babysit.ts";
import { delegation } from "./park.ts";

test("real SDK routes a successful creation through the native watch command and honors unwatch", {
  skip: !process.env.PI_PR_WAKE_SMOKE,
  timeout: 15000,
}, async (t) => {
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
  const prs = (await jiti.import(join(base, "npm/node_modules/pi-prs/src/index.ts"))).default;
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
  let created = false,
    turns = 0,
    commands = 0;
  const result = (v) => ({
    code: 0,
    stderr: "",
    stdout: typeof v === "string" ? v : JSON.stringify(v),
  });
  const exec = async (cmd, args) => {
    if (cmd === "git" && args[0] === "remote") return result("origin");
    if (cmd === "git")
      return result(
        args.includes("symbolic-ref")
          ? "feature"
          : args.includes("rev-parse")
            ? "origin/feature"
            : "remote.origin.url https://github.com/acme/repo.git",
      );
    if (args[0] === "pr") return result({ ...meta, statusCheckRollup: [] });
    const nodes = created ? [meta] : [];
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
    links = [];
  const delivered = Promise.withResolvers();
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
        await prs(wrapped);
        registerBabysitting(
          wrapped,
          (id) => links.push(id),
          () => ({ branch: "feature", head, repository: "acme/repo" }),
        );
        pi.on("agent_settled", () => {
          if (turns >= 4) setImmediate(delivered.resolve); // Outside the SDK's settled-handler queue.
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
    const first = ++turns === 1;
    const message = {
      role: "assistant",
      content: first
        ? [
            {
              type: "toolCall",
              id: "creation",
              name: "bash",
              arguments: { command: "gh pr create --title fixture" },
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
  await session.bindExtensions({ mode: "tui", onError: (error) => errors.push(error) });
  assert.equal(session.getAllTools().find((tool) => tool.name === "bash")?.description, "test");
  await session.prompt("create");
  assert.ok(
    created,
    JSON.stringify(session.state.messages.find((m) => m.role === "toolResult")?.content),
  );
  const timeout = setTimeout(() => delivered.reject(Error(`Only ${turns} model calls`)), 4000);
  t.after(() => clearTimeout(timeout));
  await delivered.promise;
  assert.deepEqual(errors, []);
  assert.deepEqual(links, ["acme/repo#42"]);
  assert.equal(commands, 1);
  assert.equal(delegation(session.sessionManager.getBranch())?.target.url, url);
  assert.equal(delegation(session.sessionManager.getBranch())?.conflictHead, head);
  assert.equal(turns, 4);
  await session.prompt("/pr unwatch");
  assert.equal(delegation(session.sessionManager.getBranch()), undefined);
});
