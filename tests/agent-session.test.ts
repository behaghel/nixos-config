declare const describe: (name: string, fn: () => void) => void;
declare const it: (name: string, fn: () => void, timeout?: number) => void;
declare const beforeAll: (fn: () => void) => void;
declare const afterAll: (fn: () => void) => void;
declare const beforeEach: (fn: () => void) => void;
declare const afterEach: (fn: () => void) => void;
declare const expect: (value: unknown) => {
	toBe: (expected: unknown) => void;
	toContain: (expected: string) => void;
};

declare const process: {
	env: Record<string, string | undefined>;
	execPath: string;
	pid: number;
};

import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { advanceRemoteDefault, createRepositoryFixture, git } from "./agent-session-repository.ts";
import { branchCreationMessage } from "../modules/flake/agent-session/sessions.ts";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	lstatSync,
	readdirSync,
	readlinkSync,
	symlinkSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { hostname, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

const sourceCli = resolve("modules/flake/agent-session/cli.ts");
const cliScript = process.env.AGENT_SESSION_TEST_CLI ?? sourceCli;

function tomlString(value: string): string {
	return JSON.stringify(value);
}

function runtimeConfigPath(cwd: string): string {
	const commonDirectory = git(cwd, "rev-parse", "--git-common-dir");
	const absoluteCommonDirectory = commonDirectory.startsWith("/")
		? commonDirectory
		: resolve(cwd, commonDirectory);
	return join(realpathSync(absoluteCommonDirectory), "agent-session-test.json");
}

function writeConfig(
	checkout: string,
	agent: string,
	prepareCommand: string[] = [],
	worktreeRoot = ".worktrees",
	localLinks: string[] = [],
	disposablePaths: string[] = [],
	generatedLinks: Record<string, string> = {},
): void {
	writeFileSync(
		runtimeConfigPath(checkout),
		`${JSON.stringify({
			version: 1,
			worktree_root: worktreeRoot,
			agent_command: [agent],
			prepare_command: prepareCommand,
			local_links: localLinks,
			disposable_paths: disposablePaths,
			generated_links: generatedLinks,
		})}\n`,
	);
}

function runCli(cwd: string, args: string[], env: Record<string, string> = {}) {
	// Diagnostics and completion generation also work outside a Git checkout.
	const inRepository = spawnSync("git", ["rev-parse", "--is-inside-work-tree"], {
		cwd,
		stdio: "ignore",
	}).status === 0;
	const configPath = inRepository ? runtimeConfigPath(cwd) : undefined;
	return spawnSync("node", [cliScript, ...args], {
		cwd,
		encoding: "utf8",
		env: {
			...process.env,
			// Fixtures opt into Pi provenance explicitly, never the test runner's chat.
			PI_SESSION_ID: "", PI_SESSION_FILE: "", AGENT_SESSION_PI_PEERS: "",
			...(configPath && existsSync(configPath) ? { AGENT_SESSION_CONFIG: configPath } : {}),
			...env,
		},
	});
}

function createOwnedBranch(cwd: string, name: string, environment: Record<string, string> = {}): void {
	const result = runCli(cwd, [".", "branch", "create", name], environment);
	if (result.status !== 0) throw new Error(`branch create failed: ${result.stderr}`);
	git(cwd, "switch", name);
}

function installedShellIntegration(shell: string): string {
	const root = process.env.AGENT_SESSION_SHELL_ROOT;
	if (!root) throw new Error("Run shell integration tests through devenv.");
	return join(root, shell === "fish" ? "init.fish" : "init.sh");
}

function installFixtureCLI(fixture: ReturnType<typeof createRepositoryFixture>): string {
	const bin = join(fixture.root, "bin");
	mkdirSync(bin);
	writeFileSync(join(bin, "agent-session"), `#!/usr/bin/env bash\nexec node ${tomlString(cliScript)} "$@"\n`);
	chmodSync(join(bin, "agent-session"), 0o755);
	writeFileSync(join(bin, "as"), `#!/usr/bin/env bash\nexec agent-session "$@"\n`);
	chmodSync(join(bin, "as"), 0o755);
	return bin;
}

function installPeerFixture(home: string, checkout: string) {
	const agent = join(home, ".pi/agent");
	const pkg = join(home, ".pi/remote-pi-local/agent/npm/node_modules/remote-pi");
	mkdirSync(agent, { recursive: true });
	writeFileSync(join(agent, "trust.json"), JSON.stringify({ [realpathSync(checkout)]: true }));
	mkdirSync(join(pkg, "dist"), { recursive: true });
	writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "remote-pi", version: "0.7.0" }));
	writeFileSync(join(pkg, "dist/index.js"), "");
	return { HOME: home, PI_CODING_AGENT_DIR: agent, XDG_CONFIG_HOME: home };
}

function createFakeAgent(root: string, logPath: string): string {
	const fakeAgent = join(root, "fake-agent");
	writeFileSync(
		fakeAgent,
		`#!/usr/bin/env bash\nprintf '%s\\n' "$PWD" >> ${tomlString(logPath)}\nprintf '%s\\n' "$*" >> ${tomlString(`${logPath}.args`)}\n`,
	);
	chmodSync(fakeAgent, 0o755);
	return fakeAgent;
}

function startManagedSession(
	fixture: ReturnType<typeof createRepositoryFixture>,
	slug = "git-hygiene",
): { worktree: string; agentLog: string } {
	const agentLog = join(fixture.root, "agent-cwd");
	const fakeAgent = createFakeAgent(fixture.root, agentLog);
	writeConfig(fixture.checkout, fakeAgent);
	const result = runCli(fixture.checkout, [slug, "start"]);
	if (result.status !== 0) {
		throw new Error(`agent-session start failed: ${result.stderr}`);
	}
	return {
		worktree: join(realpathSync(fixture.worktrees), slug),
		agentLog,
	};
}

describe("creator conversation trees", () => {
	function setup() {
		const fixture = createRepositoryFixture("agent-creator-tree-");
		const agentLog = join(fixture.root, "agent-cwd");
		writeConfig(fixture.checkout, createFakeAgent(fixture.root, agentLog));
		writeFileSync(agentLog, "");
		const parent = { worktree: prepareFinishSession(fixture, "parent").worktreePath, agentLog };
		const origin = join(fixture.root, "origin conversation.jsonl");
		const piId = "creator-conversation";
		const header = { type: "session", version: 3, id: piId, timestamp: "2000-01-01T00:00:00Z", cwd: parent.worktree };
		writeFileSync(origin, `${JSON.stringify(header)}\n${JSON.stringify({ type: "message", message: { role: "user", content: "private conversation text" } })}\n`);
		utimesSync(origin, new Date("2000-01-01"), new Date("2000-01-01"));
		const environment = { PI_SESSION_FILE: origin, PI_SESSION_ID: piId };
		const record = (slug: string) => sessionMetadataPath(fixture.checkout, slug);
		const metadata = (slug: string) => JSON.parse(readFileSync(record(slug), "utf8"));
		const createChild = (command = "create", env = environment) => runCli(parent.worktree, ["child", command, ...(command === "start" ? ["--no-agent"] : [])], env);
		return { ...fixture, parent, origin, piId, header, environment, record, metadata, createChild };
	}

	it("records the exact creator and lists its child underneath with rolled-up activity and unchanged JSON fields", () => {
		const fixture = setup();
		try {
			expect(fixture.createChild().status).toBe(0);
			expect(runCli(fixture.checkout, ["other", "create"]).status).toBe(0);
			const parent = fixture.metadata("parent"), child = fixture.metadata("child");
			expect(JSON.stringify(child.creatorConversation)).toBe(JSON.stringify({ parentSessionId: parent.sessionId, piSessionId: fixture.piId, sessionFile: realpathSync(fixture.origin) }));
			expect(child.parentSessionId).toBe(parent.sessionId);
			expect(readFileSync(fixture.record("child"), "utf8").includes("private conversation text")).toBe(false);
			for (const [slug, year] of [["parent", "2000"], ["other", "2002"], ["child", "2003"]]) {
				writeFileSync(fixture.record(slug), JSON.stringify({ ...fixture.metadata(slug), createdAt: `${year}-01-01T12:00:00Z`, lastWorkAt: `${year}-01-01T12:00:00Z` }));
			}
			const before = ["parent", "child", "other"].map((slug) => readFileSync(fixture.record(slug), "utf8")).join("\n");
			const list = runCli(fixture.checkout, ["list"], { TZ: "UTC" });
			expect(list.status).toBe(0);
			expect(list.stdout).toBe([
				["SESSION", "BRANCH", "LAST ACTIVE"],
				["parent", "agent/parent", "2003-01-01"],
				["└── child", "agent/child", "2003-01-01"],
				["other", "agent/other", "2002-01-01"],
			].map(([slug, branch, activity]) => `${slug.padEnd(9)}  ${branch.padEnd(12)}  ${activity}\n`).join(""));
			const json = JSON.parse(runCli(fixture.checkout, ["list", "--json"]).stdout);
			expect(Object.keys(json).sort().join(",")).toBe("command,sessions,version");
			expect(json.version).toBe(1);
			expect(json.command).toBe("list");
			expect(json.sessions.map((session: { slug: string }) => session.slug).join(",")).toBe("parent,child,other");
			for (const session of json.sessions) expect(Object.keys(session).sort().join(",")).toBe("branch,slug,worktreePath");
			expect(["parent", "child", "other"].map((slug) => readFileSync(fixture.record(slug), "utf8")).join("\n")).toBe(before);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("opens the recorded inventory as a read-only table on capable terminals", () => {
		const fixture = setup();
		try {
			expect(fixture.createChild().status).toBe(0);
			const before = [fixture.record("parent"), fixture.record("child")].map((path) => readFileSync(path, "utf8"));
			const childPath = fixture.metadata("child").worktreePath;
			const env = { TERM: "xterm-256color", TEST_PTY_ROWS: "24", TEST_PTY_COLUMNS: String(Math.max(100, childPath.length + 2)),
				TEST_PTY_PROMPT: "Q: Quit", TEST_PTY_TIMEOUT: "10", NO_COLOR: "1" };
			const plain = runFixtureOnTerminal(fixture, ["node", cliScript, "list", "--no-interactive"], [], "", env);
			expect(plain.output).not.toContain("\x1b[?1049h");
			const result = runFixtureOnTerminal(fixture, ["node", cliScript, "list"], "\x1b[D\x1b[C\x1b[Bq", "", env);
			if (result.status !== 0) throw new Error(result.output);
			const frames = result.output.split("\x1b[H\x1b[2J").slice(1);
			expect(frames[0]).toContain("2 Sessions · recorded inventory");
			expect(frames[0]).toContain("agent/child");
			expect(frames[1]).toContain("2 Sessions · recorded inventory");
			expect(frames[1]).not.toContain("agent/child");
			expect(frames[2]).toContain("agent/child");
			expect(frames[3]).toContain(childPath);
			expect(result.output).toContain("\x1b[?1049l");
			const forced = runFixtureOnTerminal(fixture, ["node", cliScript, "list", "--interactive"], "q", "", env);
			expect(forced.output).toContain("\x1b[?1049h");
			expect(runCli(fixture.checkout, ["list", "--interactive"]).stdout).toBe(runCli(fixture.checkout, ["list"]).stdout);
			const json = runFixtureOnTerminal(fixture, ["node", cliScript, "list", "--json"], [], "", env);
			expect(JSON.parse(json.output).sessions).toHaveLength(2);
			for (const flags of [["--json"], ["--inspect"]]) expect(runCli(fixture.checkout, ["list", "--interactive", ...flags]).status).toBe(64);
			expect(runCli(fixture.checkout, ["__complete", "options:global-list"]).stdout.split("\n")).toContain("--interactive");
			expect(runCli(fixture.checkout, ["__complete", "options:list"]).stdout.split("\n")).not.toContain("--interactive");
			expect([fixture.record("parent"), fixture.record("child")].map((path) => readFileSync(path, "utf8"))).toEqual(before);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	}, 90000);

	it("marks folded sessions by glob and inverse glob, then finishes only eligible marks", () => {
		const fixture = setup();
		try {
			expect(fixture.createChild().status).toBe(0);
			expect(runCli(fixture.checkout, ["unmarked", "create"]).status).toBe(0);
			const child = fixture.metadata("child"), unmarked = fixture.metadata("unmarked");
			const grandchild = runCli(child.worktreePath, ["unmarked-grandchild", "create"], {
				PI_SESSION_FILE: "", PI_SESSION_ID: "", AGENT_SESSION_CONFIG: runtimeConfigPath(fixture.checkout),
			});
			if (grandchild.status !== 0) throw new Error(grandchild.stderr);
			for (const slug of ["unmarked", "unmarked-grandchild"]) writeFileSync(fixture.record(slug), JSON.stringify({
				...fixture.metadata(slug), createdAt: "2001-01-01T00:00:00Z", lastWorkAt: "2001-01-01T00:00:00Z",
			}));
			expect(fixture.metadata("unmarked-grandchild").parentSessionId).toBe(child.sessionId);
			const dirty = join(fixture.parent.worktree, "uncommitted");
			writeFileSync(dirty, "keep this\n");
			const env = { TERM: "xterm-256color", TEST_PTY_ROWS: "32", TEST_PTY_COLUMNS: "120", NO_COLOR: "1",
				TEST_PTY_PROMPTS: JSON.stringify(["F: Finish marked", "Y: Apply"]) };
			const keys = "\x1b[D" + "mch*\ri[cu]*\rf\r";
			const run = (suffix: string) => runFixtureOnTerminal(fixture, ["node", cliScript, "list"], [keys, suffix], "", env);
			const quit = run("q");
			expect(quit.status).toBe(0);
			expect(quit.output).toContain("2 marked · 1 folded");
			expect(quit.output).toMatch(/Checking 1\/2 · parent[\s\S]*Checking 2\/2 · child[\s\S]*Finish 1 · Keep 1/);
			expect(quit.output).toContain("Uncommitted changes");
			expect(existsSync(child.worktreePath)).toBe(true);
			const applied = run("y");
			if (applied.status !== 0) throw new Error(applied.output);
			expect(applied.output).toContain("Finished · child");
			expect(existsSync(child.worktreePath)).toBe(false);
			expect(readFileSync(dirty, "utf8")).toBe("keep this\n");
			expect(existsSync(unmarked.worktreePath)).toBe(true);
			expect(existsSync(fixture.metadata("unmarked-grandchild").worktreePath)).toBe(true);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	}, 90000);

	it("opts into a marked session's dirty worktree and unmerged branch separately", () => {
		const fixture = setup();
		try {
			expect(fixture.createChild().status).toBe(0);
			const child = fixture.metadata("child");
			git(child.worktreePath, "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-m", "Unmerged work");
			const branch = runCli(fixture.checkout, ["child", "branch", "create", "feat/keep-marked", "--json"]);
			if (branch.status !== 0) throw new Error(branch.stderr);
			const dirty = join(child.worktreePath, "unfinished");
			writeFileSync(dirty, "keep until approved\n");
			const env = { TERM: "xterm-256color", TEST_PTY_ROWS: "32", TEST_PTY_COLUMNS: "120", TEST_PTY_PROMPT: "F: Finish marked", TEST_PTY_TIMEOUT: "12", NO_COLOR: "1" };
			const run = (keys: string) => runFixtureOnTerminal(fixture, ["node", cliScript, "list"], `mchild\rf${keys}`, "", env);
			const declined = run("\ryq");
			expect(declined.output).toContain("Finish 0 · Keep 1");
			expect(readFileSync(dirty, "utf8")).toBe("keep until approved\n");
			const changed = runFixtureOnTerminal(fixture, ["node", cliScript, "list"], ["mchild\rf \r", "y"], "dirty-content", {
				...env, TEST_PTY_PROMPTS: JSON.stringify(["F: Finish marked", "Y: Apply"]),
			}, child.worktreePath);
			expect(changed.status).toBe(1);
			expect(changed.output).toContain("No local assets removed.");
			expect(readFileSync(dirty, "utf8")).toBe("modified");
			const done = run(" " + "\x1b[B".repeat(2) + " \ry");
			if (done.status !== 0) throw new Error(done.output);
			expect(done.output).toContain("Discard 1 local change");
			expect(done.output).toMatch(/agent\/child\s+Local branch\s+Ready\s+Delete · unmerged/);
			expect(existsSync(child.worktreePath)).toBe(false);
			expect(git(fixture.checkout, "branch", "--list", child.branch)).toBe("");
			expect(git(fixture.checkout, "branch", "--list", "feat/keep-marked")).toBe("feat/keep-marked");
			expect(existsSync(fixture.parent.worktree)).toBe(true);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	}, 90000);

	it("rechecks marked sessions without selecting a cleared blocker or retaining a stale discard", () => {
		const fixture = setup();
		try {
			expect(fixture.createChild().status).toBe(0);
			expect(runCli(fixture.checkout, ["ready", "create"]).status).toBe(0);
			const child = fixture.metadata("child"), ready = fixture.metadata("ready");
			writeFileSync(fixture.record("ready"), JSON.stringify({ ...ready, createdAt: "2001-01-01T00:00:00Z", lastWorkAt: "2001-01-01T00:00:00Z" }));
			const dirty = join(child.worktreePath, "unfinished");
			writeFileSync(dirty, "before review");
			const bin = join(fixture.root, "test-bin"); mkdirSync(bin);
			writeFileSync(join(bin, "lsof"), `#!/bin/sh\nprintf 'p1\\000fcwd\\000n%s\\000\\n' '${fixture.parent.worktree}'\n`, { mode: 0o755 });
			const env = { PATH: `${bin}:${process.env.PATH}`, TERM: "xterm-256color", TEST_PTY_ROWS: "32", TEST_PTY_COLUMNS: "120", NO_COLOR: "1",
				TEST_PTY_PROMPTS: JSON.stringify(["F: Finish marked", "\nDiscard 1 local change and remove"]) };
			const result = runFixtureOnTerminal(fixture, ["node", cliScript, "list"], ["m*\rf\x1b[B ", "r\ry"], "marked-recheck", env, child.worktreePath);
			if (result.status !== 0) throw new Error(result.output);
			expect(result.output).toMatch(/parent\s+Session\s+Blocked/);
			expect(result.output).toMatch(/\.worktrees\/parent\s+Worktree\s+Keep/);
			expect(result.output).toContain("Changed actions were deselected");
			expect(result.output).toContain("Finished · ready");
			expect(readFileSync(dirty, "utf8")).toBe("changed during review");
			expect(existsSync(fixture.parent.worktree)).toBe(true);
			expect(existsSync(ready.worktreePath)).toBe(false);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	}, 90000);

	it("resumes peers in the creator worktree with its exact conversation as one argument", () => {
		const fixture = setup();
		const home = mkdtempSync("/tmp/as-creator-");
		try {
			expect(fixture.createChild().status).toBe(0);
			const bin = installFixtureCLI(fixture);
			writeConfig(fixture.checkout, "pi");
			writeFileSync(join(bin, "pi"), `#!/bin/sh\nprintf '%s\\n' "$PWD" "$@"\n`, { mode: 0o755 });
			writeFileSync(join(bin, "pi-peers"), "#!/bin/sh\nexit 99\n", { mode: 0o755 });
			const result = runCli(fixture.checkout, ["child", "resume"], {
				...installPeerFixture(home, fixture.checkout), PATH: `${bin}:${process.env.PATH}`, AGENT_SESSION_PI_PEERS: "1",
			});
			const argv = result.stdout.trim().split("\n");
			expect(argv[0]).toBe(fixture.parent.worktree);
			expect(argv.slice(-3)).toEqual(["--session", realpathSync(fixture.origin), "/remote-pi"]);
			expect(result.status).toBe(0);
		} finally {
			rmSync(home, { recursive: true, force: true });
			rmSync(fixture.root, { recursive: true, force: true });
		}
	}, 30000);

	it("resumes the exact creator in its parent worktree rather than the newer conversation, and keeps child launch local", () => {
		const fixture = setup();
		try {
			expect(fixture.createChild().status).toBe(0);
			git(fixture.parent.worktree, "switch", "-c", "feat/current-task");
			const local = join(fixture.parent.worktree, "unfinished");
			writeFileSync(local, "keep this work");
			writeFileSync(join(fixture.root, "newer.jsonl"), `${JSON.stringify({ ...fixture.header, id: "newer-conversation" })}\n`);
			const resumed = runCli(fixture.checkout, ["child", "resume"]);
			if (resumed.status !== 0) throw new Error(resumed.stderr);
			expect(resumed.stderr).toContain("feat/current-task");
			expect(resumed.stderr).toContain("not recorded as session-owned");
			expect(git(fixture.parent.worktree, "branch", "--show-current")).toBe("feat/current-task");
			expect(readFileSync(local, "utf8")).toBe("keep this work");
			expect(readFileSync(fixture.parent.agentLog, "utf8").trim().split("\n").at(-1)).toBe(fixture.parent.worktree);
			expect(readFileSync(`${fixture.parent.agentLog}.args`, "utf8").trim().split("\n").at(-1)).toBe(`--session ${realpathSync(fixture.origin)}`);
			const own = runCli(fixture.checkout, ["parent", "resume"]);
			if (own.status !== 0) throw new Error(own.stderr);
			expect(readFileSync(`${fixture.parent.agentLog}.args`, "utf8").trim().split("\n").at(-1)).toBe("--continue");
			expect(runCli(fixture.checkout, ["child", "launch"]).status).toBe(0);
			expect(readFileSync(fixture.parent.agentLog, "utf8").trim().split("\n").at(-1)).toBe(fixture.metadata("child").worktreePath);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("refuses resume when fetch replaces the registered checkout with another repository", () => {
		const fixture = createRepositoryFixture();
		try {
			const log = join(fixture.root, "launched");
			writeConfig(fixture.checkout, createFakeAgent(fixture.root, log));
			const { worktreePath, branch } = prepareFinishSession(fixture, "replaced");
			const replacement = join(fixture.root, "replacement");
			git(fixture.checkout, "clone", fixture.seed, replacement);
			git(replacement, "checkout", "-b", branch);
			const bin = join(fixture.root, "bin"); mkdirSync(bin);
			const realGit = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
			writeFileSync(join(bin, "git"), `#!/bin/sh
set -e
if [ "$1" = fetch ]; then
  mv ${tomlString(worktreePath)} ${tomlString(join(fixture.root, "original"))}
  mv ${tomlString(replacement)} ${tomlString(worktreePath)}
fi
exec ${tomlString(realGit)} "$@"
`, { mode: 0o755 });
			const result = runCli(fixture.checkout, ["replaced", "resume"], { PATH: `${bin}:${process.env.PATH}` });
			expect(result.status).toBe(1);
			expect(result.stderr).toContain("native checkout identity do not agree");
			expect(existsSync(log)).toBe(false);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("refuses resume on an unowned branch when another record claims the same worktree", () => {
		const fixture = setup();
		try {
			expect(fixture.createChild().status).toBe(0);
			git(fixture.parent.worktree, "switch", "-c", "feat/current-task");
			writeFileSync(fixture.record("child"), JSON.stringify({ ...fixture.metadata("child"), worktreePath: fixture.parent.worktree }));
			const before = readFileSync(fixture.parent.agentLog, "utf8");
			const result = runCli(fixture.checkout, ["parent", "resume"]);
			expect(result.status).toBe(1);
			expect(result.stderr).toContain("Cannot verify a unique managed worktree binding");
			expect(readFileSync(fixture.parent.agentLog, "utf8")).toBe(before);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	}, 90000);

	it("captures creator context for start without changing resource ancestry", () => {
		const fixture = setup();
		try {
			expect(fixture.createChild("start").status).toBe(0);
			const child = fixture.metadata("child");
			expect(child.creatorConversation?.piSessionId).toBe(fixture.piId);
			expect(child.parentSessionId).toBe(fixture.metadata("parent").sessionId);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("keeps shell-created and older resource children as listing/resume roots", () => {
		const fixture = setup();
		try {
			expect(fixture.createChild("create", { PI_SESSION_FILE: "", PI_SESSION_ID: "" }).status).toBe(0);
			const child = fixture.metadata("child");
			expect(child.parentSessionId).toBe(fixture.metadata("parent").sessionId);
			expect(child.creatorConversation).toBe(undefined);
			expect(runCli(fixture.checkout, ["list"]).stdout.includes("└──")).toBe(false);
			expect(runCli(fixture.checkout, ["child", "resume"]).status).toBe(0);
			expect(readFileSync(fixture.parent.agentLog, "utf8").trim().split("\n").at(-1)).toBe(child.worktreePath);
			expect(readFileSync(`${fixture.parent.agentLog}.args`, "utf8").trim().split("\n").at(-1)).toBe("--continue");
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	for (const missing of ["conversation", "replaced-conversation", "parent-record", "parent-worktree", "parent-incarnation"]) {
		it(`refuses a known missing/replaced creator (${missing}) without launching a substitute`, () => {
			const fixture = setup();
			try {
				expect(fixture.createChild().status).toBe(0);
				const before = readFileSync(fixture.parent.agentLog, "utf8");
				if (missing === "conversation") rmSync(fixture.origin);
				if (missing === "replaced-conversation") writeFileSync(fixture.origin, `${JSON.stringify({ ...fixture.header, id: "different-conversation" })}\n`);
				if (missing === "parent-record") rmSync(fixture.record("parent"));
				if (missing === "parent-worktree") rmSync(fixture.parent.worktree, { recursive: true, force: true });
				if (missing === "parent-incarnation") writeFileSync(fixture.record("parent"), JSON.stringify({ ...fixture.metadata("parent"), sessionId: "11111111-1111-4111-8111-111111111111" }));
				const resumed = runCli(fixture.checkout, ["child", "resume"]);
				expect(resumed.status).toBe(1);
				expect(resumed.stderr.toLowerCase()).toContain("creator");
				expect(readFileSync(fixture.parent.agentLog, "utf8")).toBe(before);
			} finally { rmSync(fixture.root, { recursive: true, force: true }); }
		});
	}

	it("does not attribute inherited or mismatched Pi environment to the invoking worktree", () => {
		const fixture = setup();
		try {
			writeFileSync(fixture.origin, `${JSON.stringify({ ...fixture.header, cwd: fixture.checkout })}\n`);
			expect(fixture.createChild().status).toBe(0);
			expect(fixture.metadata("child").creatorConversation).toBe(undefined);
			expect(runCli(fixture.checkout, ["list"]).stdout.includes("└──")).toBe(false);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	function createGrandchild(fixture: ReturnType<typeof setup>): string {
		const origin = join(fixture.root, "child conversation.jsonl");
		writeFileSync(origin, `${JSON.stringify({ ...fixture.header, id: "child-conversation", cwd: fixture.metadata("child").worktreePath })}\n`);
		const created = runCli(fixture.metadata("child").worktreePath, ["grandchild", "create"], { PI_SESSION_FILE: origin, PI_SESSION_ID: "child-conversation" });
		if (created.status !== 0) throw new Error(created.stderr);
		return realpathSync(origin);
	}

	it("keeps nested groups contiguous, rolls up grandchild activity, breaks sibling ties and preserves connectors in narrow/piped output", () => {
		const fixture = setup();
		try {
			expect(fixture.createChild().status).toBe(0);
			createGrandchild(fixture);
			expect(runCli(fixture.parent.worktree, ["child-b", "create"], fixture.environment).status).toBe(0);
			expect(runCli(fixture.checkout, ["other", "create"]).status).toBe(0);
			for (const [slug, year] of [["parent", "2000"], ["child", "2000"], ["other", "2001"], ["grandchild", "2003"], ["child-b", "2003"]]) {
				writeFileSync(fixture.record(slug), JSON.stringify({ ...fixture.metadata(slug), createdAt: `${year}-01-01T12:00:00Z`, lastWorkAt: `${year}-01-01T12:00:00Z` }));
			}
			const list = runCli(fixture.checkout, ["list"], { TZ: "UTC" });
			expect(list.status).toBe(0);
			const lines = list.stdout.trimEnd().split("\n");
			expect(lines[1].startsWith("parent ")).toBe(true);
			expect(lines[1].endsWith("2003-01-01")).toBe(true);
			expect(lines[2].startsWith("├── child ")).toBe(true);
			expect(lines[2].endsWith("2003-01-01")).toBe(true);
			expect(lines[3].startsWith("│   └── grandchild ")).toBe(true);
			expect(lines[4].startsWith("└── child-b ")).toBe(true);
			expect(lines[5].startsWith("other ")).toBe(true);
			for (const line of lines.slice(1)) expect(line.indexOf("agent/")).toBe(lines[0].indexOf("BRANCH"));
			const slugs = () => JSON.parse(runCli(fixture.checkout, ["list", "--json"]).stdout).sessions.map((item: { slug: string }) => item.slug).join(",");
			expect(slugs()).toBe("parent,child,grandchild,child-b,other");
			const terminal = join(fixture.root, "narrow-terminal.mjs");
			writeFileSync(terminal, 'Object.defineProperties(process.stdout, { isTTY: { value: true }, columns: { value: 42 } });\n');
			const tty = runCli(fixture.checkout, ["list", "--color=never"], { NODE_OPTIONS: `--import=${terminal}` });
			expect(tty.status).toBe(0);
			expect(tty.stdout).toContain("│   └── grandchild");
			expect(tty.stdout).toContain("agent/grandchild");
			expect(tty.stdout.includes("…")).toBe(false);
			expect(tty.stdout.trimEnd().split("\n").every((line) => [...line].length <= 42)).toBe(true);
			const piped = runCli(fixture.checkout, ["list"], { COLUMNS: "42" });
			expect(piped.status).toBe(0);
			expect(piped.stdout).toContain("agent/grandchild");
			expect(piped.stdout.includes("…")).toBe(false);
			const sibling = fixture.metadata("child-b");
			writeFileSync(fixture.record("child-b"), JSON.stringify({ ...sibling, lastWorkAt: "2004-01-01T12:00:00Z" }));
			expect(slugs()).toBe("parent,child-b,child,grandchild,other");
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("resumes a grandchild's immediate creator rather than the conversation at the top root", () => {
		const fixture = setup();
		try {
			expect(fixture.createChild().status).toBe(0);
			const origin = createGrandchild(fixture);
			const resumed = runCli(fixture.checkout, ["grandchild", "resume"]);
			expect(resumed.status).toBe(0);
			expect(readFileSync(fixture.parent.agentLog, "utf8").trim().split("\n").at(-1)).toBe(fixture.metadata("child").worktreePath);
			expect(readFileSync(`${fixture.parent.agentLog}.args`, "utf8").trim().split("\n").at(-1)).toBe(`--session ${origin}`);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	for (const invalid of ["cycle", "duplicate"]) {
		it(`refuses a ${invalid} identity graph before emitting a partial tree`, () => {
			const fixture = setup();
			try {
				expect(fixture.createChild().status).toBe(0);
				const parent = fixture.metadata("parent"), child = fixture.metadata("child");
				if (invalid === "cycle") {
					writeFileSync(fixture.record("parent"), JSON.stringify({ ...parent, creatorConversation: { parentSessionId: child.sessionId, piSessionId: "fixture-child", sessionFile: fixture.origin } }));
				} else {
					delete child.creatorConversation;
					writeFileSync(fixture.record("child"), JSON.stringify({ ...child, sessionId: parent.sessionId, parentSessionId: null }));
				}
				const list = runCli(fixture.checkout, ["list", "--json"]);
				expect(list.status).toBe(1);
				expect(list.stdout).toBe("");
				expect(list.stderr).toContain("creator tree");
			} finally { rmSync(fixture.root, { recursive: true, force: true }); }
		});
	}

	for (const change of ["remove", "replace"]) {
		it(`refuses an origin ${change} during resume preparation, before any agent starts`, () => {
			const fixture = setup();
			try {
				expect(fixture.createChild().status).toBe(0);
				const before = readFileSync(fixture.parent.agentLog, "utf8");
				const bin = join(fixture.root, "git-race"); mkdirSync(bin);
				const marker = join(fixture.root, "origin-changed");
				const executable = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
				const mutation = change === "remove" ? `rm -f ${tomlString(fixture.origin)}`
					: `printf '%s\\n' ${tomlString(JSON.stringify({ ...fixture.header, id: "replacement-conversation" }))} > ${tomlString(fixture.origin)}`;
				writeFileSync(join(bin, "git"), `#!/bin/sh\nif [ "$1" = fetch ]; then\n${mutation}\nprintf changed > ${tomlString(marker)}\nfi\nexec ${tomlString(executable)} "$@"\n`, { mode: 0o755 });
				const result = runCli(fixture.checkout, ["child", "resume"], { PATH: `${bin}:${process.env.PATH}` });
				expect(existsSync(marker)).toBe(true);
				expect(result.status).toBe(1);
				expect(result.stderr.toLowerCase()).toContain("creator");
				expect(readFileSync(fixture.parent.agentLog, "utf8")).toBe(before);
			} finally { rmSync(fixture.root, { recursive: true, force: true }); }
		});
	}

	function batchCommands(fixture: ReturnType<typeof setup>, exclusions: string[] = []) {
		const bin = join(fixture.root, "clock-processes"); mkdirSync(bin);
		writeFileSync(join(bin, "lsof"), "#!/bin/sh\nprintf 'p1\\000fcwd\\000n/\\000\\n'\n", { mode: 0o755 });
		const env = { PATH: `${bin}:${process.env.PATH}` };
		const args = ["batch", "finish", "--inactive-for", "7d", ...exclusions.flatMap((slug) => ["--exclude", slug])];
		return {
			preview: () => {
				const result = runCli(fixture.checkout, [...args, "--dry-run", "--json"], env);
				if (result.status !== 0) throw new Error(result.stderr);
				return JSON.parse(result.stdout);
			},
			apply: (receipt: string) => runCli(fixture.checkout, [...args, "--expected", receipt, "--yes", "--json"], env),
		};
	}

	it("uses the list's subtree clock for inactivity, including excluded recent descendants", () => {
		const fixture = setup();
		try {
			expect(fixture.createChild().status).toBe(0);
			createGrandchild(fixture);
			for (const slug of ["parent", "child", "grandchild"]) backdateSession(fixture, slug);
			const recent = new Date().toISOString();
			writeFileSync(fixture.record("grandchild"), JSON.stringify({ ...fixture.metadata("grandchild"), lastWorkAt: recent }));
			const preview = batchCommands(fixture, ["grandchild"]).preview();
			for (const slug of ["parent", "child"]) {
				const resource = preview.resources.find((item: { slug: string }) => item.slug === slug);
				expect(resource.reason).toBe("recent-activity");
				expect(resource.activity.lastWorkAt).toBe(recent);
				expect(resource.activity.limitingEvidence).toBe("descendant:grandchild");
			}
			expect(preview.resources.find((item: { slug: string }) => item.slug === "grandchild").reason).toBe("excluded");
			const list = runCli(fixture.checkout, ["list"]);
			expect(list.status).toBe(0);
			for (const line of list.stdout.trimEnd().split("\n").slice(1)) expect(line.endsWith("just now")).toBe(true);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("refuses a previously eligible ancestor when an excluded child becomes active before apply", () => {
		const fixture = setup();
		try {
			expect(fixture.createChild().status).toBe(0);
			for (const slug of ["parent", "child"]) backdateSession(fixture, slug);
			const batch = batchCommands(fixture, ["child"]);
			const preview = batch.preview();
			expect(preview.resources.find((item: { slug: string }) => item.slug === "parent").reason).toBe("eligible");
			writeFileSync(fixture.record("child"), JSON.stringify({ ...fixture.metadata("child"), lastWorkAt: new Date().toISOString() }));
			const applied = batch.apply(preview.receipt);
			expect(applied.status).toBe(1);
			expect(JSON.parse(applied.stdout).resources[0].reason).toBe("recent-activity");
			expect(existsSync(fixture.parent.worktree)).toBe(true);
			expect(existsSync(fixture.metadata("child").worktreePath)).toBe(true);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("refuses ancestor removal when a new child is created after the approved preview", () => {
		const fixture = setup();
		try {
			backdateSession(fixture, "parent");
			const batch = batchCommands(fixture);
			const preview = batch.preview();
			expect(preview.resources[0].reason).toBe("eligible");
			expect(fixture.createChild().status).toBe(0);
			const applied = batch.apply(preview.receipt);
			expect(applied.status).toBe(1);
			const outcomes = JSON.parse(applied.stdout).resources;
			expect(outcomes.length).toBe(1);
			expect(outcomes[0].slug).toBe("parent");
			expect(outcomes[0].reason).toBe("recent-activity");
			expect(existsSync(fixture.parent.worktree)).toBe(true);
			expect(existsSync(fixture.metadata("child").worktreePath)).toBe(true);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("does not treat an excluded descendant's incomplete activity as proof of ancestor inactivity", () => {
		const fixture = setup();
		try {
			expect(fixture.createChild().status).toBe(0);
			for (const slug of ["parent", "child"]) backdateSession(fixture, slug);
			writeFileSync(fixture.record("child"), JSON.stringify({ ...fixture.metadata("child"), createdAt: "unknown" }));
			const preview = batchCommands(fixture, ["child"]).preview();
			const parent = preview.resources.find((item: { slug: string }) => item.slug === "parent");
			expect(parent.reason).toBe("unknown-activity");
			expect(parent.activity.complete).toBe(false);
			expect(parent.activity.inactive).toBe(null);
			expect(existsSync(fixture.parent.worktree)).toBe(true);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("finishes an exact inactive parent/child batch without invalidating its own approved activity observations", () => {
		const fixture = setup();
		try {
			expect(fixture.createChild().status).toBe(0);
			for (const slug of ["parent", "child"]) backdateSession(fixture, slug);
			writeFileSync(fixture.record("child"), JSON.stringify({ ...fixture.metadata("child"), lastWorkAt: "2001-01-01T00:00:00.000Z" }));
			const childPath = fixture.metadata("child").worktreePath;
			const batch = batchCommands(fixture);
			const preview = batch.preview();
			const applied = batch.apply(preview.receipt);
			expect(applied.status).toBe(0);
			expect(JSON.parse(applied.stdout).resources.every((item: { outcome: string }) => item.outcome === "finished")).toBe(true);
			expect(existsSync(fixture.parent.worktree)).toBe(false);
			expect(existsSync(childPath)).toBe(false);
			for (const slug of ["parent", "child"]) expect(git(fixture.checkout, "branch", "--list", `agent/${slug}`)).toContain(`agent/${slug}`);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("renders every preview candidate in a readable tree with exact plans, counts and blocker cues, without a receipt wall", () => {
		const fixture = setup();
		try {
			expect(fixture.createChild().status).toBe(0);
			expect(runCli(fixture.checkout, ["other", "create"]).status).toBe(0);
			for (const slug of ["parent", "child", "other"]) backdateSession(fixture, slug);
			writeFileSync(fixture.record("other"), JSON.stringify({ ...fixture.metadata("other"), createdAt: "1999-01-01T12:00:00Z", lastWorkAt: "1999-01-01T12:00:00Z" }));
			writeFileSync(join(fixture.parent.worktree, "WIP"), "preserve this work\n");
			const bin = join(fixture.root, "preview-processes"); mkdirSync(bin);
			writeFileSync(join(bin, "lsof"), "#!/bin/sh\nprintf 'p1\\000fcwd\\000n/\\000\\n'\n", { mode: 0o755 });
			const env = { PATH: `${bin}:${process.env.PATH}`, TZ: "UTC" };
			const args = ["batch", "finish", "--inactive-for", "7d", "--exclude", "absent", "--dry-run"];
			const before = ["parent", "child", "other"].map((slug) => readFileSync(fixture.record(slug), "utf8")).join("\n");
			const text = runCli(fixture.parent.worktree, args, env);
			expect(text.status).toBe(0);
			expect(text.stdout).toContain("Preview · inactive ≥7d · branches preserved");
			const lines = text.stdout.split("\n");
			const header = lines.find((line) => line.startsWith("SESSION"));
			expect(header?.includes("LAST ACTIVE")).toBe(true);
			expect(header?.includes("PLAN")).toBe(true);
			expect(header?.includes("REASON")).toBe(true);
			const parent = lines.find((line) => line.startsWith("parent "));
			const child = lines.find((line) => line.startsWith("└── child "));
			const other = lines.find((line) => line.startsWith("other "));
			const absent = lines.find((line) => line.startsWith("absent "));
			expect(parent?.endsWith("Current worktree (+1)")).toBe(true);
			expect(child?.endsWith("Inactive; checks passed")).toBe(true);
			expect(absent?.includes("unknown")).toBe(true);
			expect(absent?.endsWith("Excluded")).toBe(true);
			expect(parent?.indexOf("Would preserve")).toBe(header?.indexOf("PLAN"));
			expect(child?.indexOf("Would remove")).toBe(header?.indexOf("PLAN"));
			expect(parent?.indexOf("Current worktree")).toBe(header?.indexOf("REASON"));
			expect(lines.indexOf(parent!) < lines.indexOf(child!) && lines.indexOf(child!) < lines.indexOf(other!) && lines.indexOf(other!) < lines.indexOf(absent!)).toBe(true);
			expect(text.stdout).toContain("2 eligible for removal · 2 kept · Nothing changed");
			expect(text.stdout.includes("--json")).toBe(false);
			expect(text.stdout.trimEnd().endsWith("Nothing changed")).toBe(true);
			expect(text.stdout.includes("batch-v1.")).toBe(false);
			expect(text.stderr.includes("STARTED")).toBe(false);
			expect(text.stderr.includes("COMPLETED")).toBe(false);
			expect(text.stderr.includes("\u001b")).toBe(false);
			expect(text.stderr.trim().split("\n").length).toBe(1);
			const terminal = join(fixture.root, "preview-terminal.mjs");
			writeFileSync(terminal, 'Object.defineProperties(process.stdout, { isTTY: { value: true }, columns: { value: 50 } });\n');
			const tty = runCli(fixture.parent.worktree, args, { ...env, NODE_OPTIONS: `--import=${terminal}` });
			expect(tty.status).toBe(0);
			const narrow = tty.stdout.replace(/\u001b\[[0-9;]*[A-Za-z]/g, "").replace(/\r/g, "");
			expect(narrow).toContain("└── child");
			expect(narrow).toContain("Would remove");
			expect(narrow.split("\n").every((line) => [...line].length <= 50)).toBe(true);
			expect(narrow.includes("…")).toBe(false);
			const json = runCli(fixture.parent.worktree, [...args, "--json"], env);
			expect(json.status).toBe(0);
			const preview = JSON.parse(json.stdout);
			expect(preview.receipt.startsWith("batch-v1.")).toBe(true);
			expect(preview.resources.length).toBe(4);
			expect(preview.resources.find((item: { slug: string }) => item.slug === "parent").blockers.length).toBe(2);
			const events = json.stderr.trim().split("\n").map((line) => JSON.parse(line));
			expect(events.some((event) => event.phase === "inspect:parent" && event.status === "completed")).toBe(true);
			expect(["parent", "child", "other"].map((slug) => readFileSync(fixture.record(slug), "utf8")).join("\n")).toBe(before);
			expect(readFileSync(join(fixture.parent.worktree, "WIP"), "utf8")).toBe("preserve this work\n");
			expect(existsSync(join(fixture.worktrees, "absent"))).toBe(false);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("updates batch preview rows in place and keeps actionable results without mutation", () => {
		const fixture = setup();
		try {
			expect(fixture.createChild().status).toBe(0);
			for (const slug of ["parent", "child"]) backdateSession(fixture, slug);
			writeFileSync(join(fixture.parent.worktree, "WIP"), "keep this work\n");
			const before = ["parent", "child"].map((slug) => readFileSync(fixture.record(slug), "utf8")).join("\n");
			const bin = join(fixture.root, "live-bin"); mkdirSync(bin);
			writeFileSync(join(bin, "lsof"), "#!/bin/sh\nprintf 'p1\\000fcwd\\000n/\\000\\n'\n", { mode: 0o755 });
			const terminal = join(fixture.root, "live-terminal.mjs");
			writeFileSync(terminal, 'Object.defineProperties(process.stdout, { isTTY: { value: true }, columns: { get: () => Number(process.env.TEST_COLUMNS || 110) }, rows: { value: 24 } });\n');
			const env = { PATH: `${bin}:${process.env.PATH}`, TERM: "xterm-256color", NODE_OPTIONS: `--import=${terminal}` };
			const args = ["batch", "finish", "--inactive-for", "7d", "--dry-run", "--color=never"];
			const live = runCli(fixture.checkout, args, env);
			expect(live.status).toBe(0);
			const plain = live.stdout.replace(/\u001b\[[0-9;]*[A-Za-z]/g, "");
			expect(plain).toContain("Waiting");
			expect(plain).toContain("Checking");
			expect(plain).toContain("Would remove");
			expect(plain).toContain("Would preserve");
			expect(/\u001b\[\d+A/.test(live.stdout)).toBe(true);
			expect(/\u001b\[[0-9;]*m/.test(live.stdout)).toBe(false);
			expect(live.stderr).toBe("");
			// Every table frame retains the creator ordering, even though inspection
			// and approved cleanup have separate ordering contracts.
			for (const frame of plain.split("SESSION").slice(1)) {
				expect(frame.indexOf("parent") < frame.indexOf("└── child")).toBe(true);
			}
			expect(plain).toContain("Uncommitted changes");
			expect(plain.includes("WIP")).toBe(false);
			expect(plain.includes("Managed operation")).toBe(false);
			expect(plain.trimEnd().endsWith("Nothing changed")).toBe(true);
			expect(plain).toContain("1 eligible for removal · 1 kept · Nothing changed");
			expect(plain.includes("batch-v1.")).toBe(false);
			const narrow = runCli(fixture.checkout, args, { ...env, TEST_COLUMNS: "36" });
			expect(narrow.status).toBe(0);
			const narrowText = narrow.stdout.replace(/\u001b\[[0-9;]*[A-Za-z]/g, "").replace(/\r/g, "");
			expect(narrowText).toContain("└── child");
			expect(narrowText).toContain("Would remove");
			const childPositions = narrowText.split("Preview · inactive").filter((frame) => frame.includes("└── child")).map((frame) => frame.split("\n").indexOf("└── child"));
			expect(new Set(childPositions).size).toBe(1);
			expect(narrowText.includes("…")).toBe(false);
			expect(narrowText.split("\n").every((line) => [...line].length <= 36)).toBe(true);
			const piped = runCli(fixture.checkout, args, { ...env, NODE_OPTIONS: "" });
			expect(piped.status).toBe(0);
			expect(piped.stdout.includes("\u001b")).toBe(false);
			expect(piped.stdout.includes("Waiting")).toBe(false);
			expect(piped.stdout.includes("WIP")).toBe(false);
			expect(piped.stdout.trimEnd().endsWith("Nothing changed")).toBe(true);
			const verbose = runCli(fixture.checkout, [...args, "--verbose"], { ...env, NODE_OPTIONS: "" });
			expect(verbose.status).toBe(0);
			expect(verbose.stdout).toContain("WIP");
			expect(verbose.stdout).toContain("Commit or save this work before cleanup.");
			expect(verbose.stdout.includes("Approval receipt:")).toBe(false);
			expect(["parent", "child"].map((slug) => readFileSync(fixture.record(slug), "utf8")).join("\n")).toBe(before);
			expect(readFileSync(join(fixture.parent.worktree, "WIP"), "utf8")).toBe("keep this work\n");
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("controls batch preview colour without styling machine protocols or changing approval scope", () => {
		const fixture = setup();
		try {
			backdateSession(fixture, "parent");
			const bin = join(fixture.root, "colour-bin"); mkdirSync(bin);
			writeFileSync(join(bin, "lsof"), "#!/bin/sh\nprintf 'p1\\000fcwd\\000n/\\000\\n'\n", { mode: 0o755 });
			const terminal = join(fixture.root, "colour-terminal.mjs");
			writeFileSync(terminal, 'Object.defineProperties(process.stdout, { isTTY: { value: true }, columns: { value: 110 }, rows: { value: 24 } });\n');
			const args = ["batch", "finish", "--inactive-for", "7d", "--dry-run"];
			const env = { PATH: `${bin}:${process.env.PATH}`, TERM: "xterm-256color", NO_COLOR: "", NODE_OPTIONS: "" };
			const cases = [
				{ flags: [], tty: true, noColor: "", colour: true },
				{ flags: [], tty: false, noColor: "", colour: false },
				{ flags: ["--color=auto"], tty: true, noColor: "1", colour: false },
				{ flags: ["--color=never"], tty: true, noColor: "", colour: false },
				{ flags: ["--color=always"], tty: false, noColor: "1", colour: true },
			];
			for (const item of cases) {
				const result = runCli(fixture.checkout, [...args, ...item.flags], { ...env, NO_COLOR: item.noColor, NODE_OPTIONS: item.tty ? `--import=${terminal}` : "" });
				expect(result.status).toBe(0);
				expect(/\u001b\[[0-9;]*m/.test(result.stdout)).toBe(item.colour);
				expect(result.stdout).toContain("Nothing changed");
				if (!item.tty) expect(/\u001b\[[0-9;]*[AK]/.test(result.stdout)).toBe(false);
			}
			const json = runCli(fixture.checkout, [...args, "--json", "--color=always"], env);
			expect(json.status).toBe(0);
			expect(json.stdout.includes("\u001b")).toBe(false);
			expect(json.stderr.includes("\u001b")).toBe(false);
			const preview = JSON.parse(json.stdout);
			expect(preview.receipt.startsWith("batch-v1.")).toBe(true);
			expect(preview.keepBranch).toBe(true);
			expect(preview.resources[0].reason).toBe("eligible");
			expect(json.stderr.trim().split("\n").every((line) => JSON.parse(line).type === "progress")).toBe(true);
			const invalid = runCli(fixture.checkout, [...args, "--color=rainbow"], env);
			expect(invalid.status).toBe(64);
			expect(invalid.stderr).toContain("auto|always|never");
			for (const flag of ["--color=auto", "--color=always", "--color=never", "--verbose"]) {
				expect(runCli(fixture.checkout, ["__complete", "options:global-batch"]).stdout).toContain(flag);
			}
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("shows batch startup activity before slow worktree discovery", async () => {
		const fixture = setup();
		try {
			const bin = join(fixture.root, "slow-discovery-bin"); mkdirSync(bin);
			const marker = join(fixture.root, "discovery-started");
			const release = join(fixture.root, "release-discovery");
			const realGit = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8", env: process.env }).stdout.trim();
			writeFileSync(join(bin, "git"), `#!/bin/sh\ncase "$*" in\n  *'worktree list --porcelain -z'*)\n    touch ${tomlString(marker)}\n    while [ ! -f ${tomlString(release)} ]; do sleep 0.02; done ;;\nesac\nexec ${tomlString(realGit)} "$@"\n`, { mode: 0o755 });
			const terminal = join(fixture.root, "startup-terminal.mjs");
			writeFileSync(terminal, 'Object.defineProperties(process.stdout, { isTTY: { value: true }, columns: { value: 110 }, rows: { value: 24 } });\n');
			const child = spawn("node", [cliScript, "batch", "finish", "--inactive-for", "7d", "--dry-run", "--color=never"], {
				cwd: fixture.checkout, env: { ...process.env, AGENT_SESSION_CONFIG: runtimeConfigPath(fixture.checkout), PATH: `${bin}:${process.env.PATH}`, TERM: "xterm-256color", NODE_OPTIONS: `--import=${terminal}` }, stdio: ["ignore", "pipe", "pipe"],
			});
			let output = "";
			child.stdout.on("data", (chunk) => { output += chunk.toString(); });
			child.stderr.resume();
			const closed = new Promise<number | null>((resolve) => child.on("close", resolve));
			try {
				const deadline = Date.now() + 10000;
				while (!existsSync(marker) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
				expect(existsSync(marker)).toBe(true);
				// The Git process is held here: an end-of-command snapshot cannot
				// satisfy this assertion by displaying progress after the wait.
				expect(output).toContain("Discovering sessions");
				expect(output.includes("0/0")).toBe(false);
			} finally {
				writeFileSync(release, "continue\n");
				expect(await closed).toBe(0);
			}
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("bounds live preview redraws to the viewport and retains every result after a resize", () => {
		const renderer = resolve("modules/flake/agent-session/batch-preview.ts");
		const script = `import { BatchPreview } from ${tomlString(renderer)};
let columns = 110;
Object.defineProperties(process.stdout, { isTTY: { value: true }, columns: { get: () => columns }, rows: { value: 8 } });
const write = process.stdout.write.bind(process.stdout), chunks = [];
process.stdout.write = (text) => { chunks.push(String(text)); return true; };
const entries = Array.from({ length: 40 }, (_, i) => ({ slug: 'session' + i, label: 'session' + i, activity: 0 }));
const view = new BatchPreview(entries, '7d', Date.now(), 'never');
view.start();
columns = 36;
const resizeStart = chunks.length;
view.checkingSession('session0');
const resize = chunks.slice(resizeStart).join('');
for (const entry of entries) {
 view.checkingSession(entry.slug);
 view.complete({ slug: entry.slug, reason: 'eligible', blockers: [], snapshot: {} });
}
const final = view.finish();
write(JSON.stringify({ output: chunks.join(''), resize, final }));`;
		const result = spawnSync("node", ["--input-type=module", "-e", script], { encoding: "utf8", env: { ...process.env, TERM: "xterm-256color" } });
		expect(result.status).toBe(0);
		const captured = JSON.parse(result.stdout);
		expect(/\u001b\[\d+A/.test(captured.resize)).toBe(false);
		const moves = [...captured.output.matchAll(/\u001b\[(\d+)A/g)].map((match) => Number(match[1]));
		expect(moves.every((height) => height <= 6)).toBe(true);
		expect(captured.output).toContain("Checking session39");
		for (let i = 0; i < 40; i++) expect(captured.final).toContain(`session${i}\n`);
		expect(captured.final).toContain("40 eligible for removal");
		expect(captured.final.includes("\u001b")).toBe(false);
	});

	it("renders an empty preview without inventing rows or printing a receipt", () => {
		const fixture = createRepositoryFixture("agent-empty-preview-");
		try {
			writeConfig(fixture.checkout, "/unused");
			const bin = join(fixture.root, "bin"); mkdirSync(bin);
			writeFileSync(join(bin, "lsof"), "#!/bin/sh\nprintf 'p1\\000fcwd\\000n/\\000\\n'\n", { mode: 0o755 });
			const result = runCli(fixture.checkout, ["batch", "finish", "--inactive-for", "7d", "--dry-run"], { PATH: `${bin}:${process.env.PATH}` });
			expect(result.status).toBe(0);
			expect(result.stdout).toContain("SESSION");
			expect(result.stdout).toContain("0 eligible for removal · 0 kept · Nothing changed");
			expect(result.stdout.includes("batch-v1.")).toBe(false);
			expect(git(fixture.checkout, "worktree", "list", "--porcelain").split("worktree ").length).toBe(2);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("keeps batch preview progress compact without dropping machine events or failures", () => {
		const reporter = resolve("modules/flake/agent-session/runtime.ts");
		const script = `import { progressReporter } from ${tomlString(reporter)};
const mode = process.argv[1];
Object.defineProperties(process.stderr, { isTTY: { value: mode === "tty" }, columns: { value: 60 } });
const report = progressReporter("batch finish", mode === "json", true);
report("preview-process-snapshot", "started");
if (mode === "failure") report("preview-process-snapshot", "failed", "fixture process probe failed");
else {
 report("preview-process-snapshot", "completed");
 report("inspect:parent", "started", "1/1");
 for (let i = 0; i < 100; i++) report("inspect-metadata-chunk:parent", "completed", "cache: " + i + " metadata entries");
 report("inspect:parent", "completed", "eligible; 0 blocker(s)");
}
report.flush();`;
		const probe = (mode: string) => spawnSync("node", ["--input-type=module", "-e", script, mode], { encoding: "utf8", env: process.env });
		const text = probe("text");
		expect(text.status).toBe(0);
		expect(text.stderr.trim().split("\n").length).toBe(1);
		expect(text.stderr.includes("\u001b")).toBe(false);
		const tty = probe("tty");
		expect(tty.status).toBe(0);
		expect(tty.stderr).toContain("Inspecting 1/1 · parent");
		expect(tty.stderr.includes("STARTED")).toBe(false);
		expect(tty.stderr.trimEnd().endsWith("\r\u001b[2K")).toBe(true);
		const json = probe("json");
		expect(json.status).toBe(0);
		expect(json.stderr.trim().split("\n").length).toBe(104);
		const failure = probe("failure");
		expect(failure.status).toBe(0);
		expect(failure.stderr).toContain("FAILED preview-process-snapshot: fixture process probe failed");
	});

	it("rejects malformed creator records instead of silently reverting to root behavior", () => {
		const fixture = setup();
		try {
			expect(fixture.createChild().status).toBe(0);
			const child = fixture.metadata("child");
			writeFileSync(fixture.record("child"), JSON.stringify({ ...child, creatorConversation: { parentSessionId: child.sessionId, piSessionId: fixture.piId, sessionFile: fixture.origin } }));
			const list = runCli(fixture.checkout, ["list", "--json"]);
			expect(list.status).toBe(1);
			expect(list.stdout).toBe("");
			expect(runCli(fixture.checkout, ["child", "resume"]).status).toBe(1);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});
});

describe("explicit session branch ownership", () => {
	function setup() {
		const fixture = createRepositoryFixture("agent-session-branches-");
		writeConfig(fixture.checkout, createFakeAgent(fixture.root, join(fixture.root, "agent-log")));
		const created = runCli(fixture.checkout, ["owner", "create", "--json"]);
		expect(created.status).toBe(0);
		expect(JSON.parse(created.stdout).session.version).toBe(3);
		return { ...fixture, session: JSON.parse(created.stdout).session };
	}

	it("creates and records multiple owned branches without switching, while plain Git branches remain unclaimed", () => {
		const fixture = setup();
		try {
			const cwd = fixture.session.worktreePath;
			for (const name of ["feat/owned-one", "fix/owned-two"]) {
				const created = runCli(cwd, [".", "branch", "create", name, "--json"]);
				expect(created.status).toBe(0);
				expect(JSON.parse(created.stdout).branch.name).toBe(name);
				expect(git(cwd, "branch", "--show-current")).toBe("agent/owner");
			}
			git(cwd, "switch", "feat/owned-one");
			git(cwd, "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-m", "Advance owned branch");
			const owned = runCli(fixture.checkout, ["owner", "list", "--inspect", "--json"]);
			expect(JSON.parse(owned.stdout).sessions[0].ownedBranches.join(",")).toBe("agent/owner,feat/owned-one,fix/owned-two");
			git(cwd, "switch", "-c", "feat/plain-git");
			const status = runCli(fixture.checkout, ["owner", "list", "--inspect", "--json"]);
			expect(JSON.parse(status.stdout).sessions[0].ownedBranches.includes("feat/plain-git")).toBe(false);
			const preview = runCli(fixture.checkout, ["owner", "finish", "--all", "--dry-run", "--json"]);
			expect(preview.status).toBe(0);
			const plan = JSON.parse(preview.stdout).plans[0];
			expect(plan.ownedBranches.join(",")).toBe("agent/owner,feat/owned-one,fix/owned-two");
			expect(plan.unresolvedBranches.includes("feat/plain-git")).toBe(true);
			expect(plan.branchOwnership).toBe("recorded");
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("advertises explicit branch creation and refuses invalid names or legacy adoption", () => {
		const fixture = setup();
		try {
			const cwd = fixture.session.worktreePath;
			expect(runCli(cwd, ["__complete", "current-commands"]).stdout).toContain("branch");
			expect(runCli(cwd, ["__complete", "options:branch"]).stdout).toContain("create");
			for (const name of ["HEAD", "-bad", "bad..name", "bad/name.lock", "@{-1}"]) {
				const result = runCli(cwd, [".", "branch", "create", name]);
				expect(result.status).toBe(64);
			}
			const record = sessionMetadataPath(fixture.checkout, "owner");
			const metadata = JSON.parse(readFileSync(record, "utf8"));
			metadata.version = 1;
			delete metadata.sessionId;
			delete metadata.parentSessionId;
			delete metadata.branches;
			writeFileSync(record, JSON.stringify(metadata));
			const legacy = runCli(cwd, [".", "branch", "create", "feat/legacy"]);
			expect(legacy.status).toBe(1);
			expect(legacy.stderr).toContain("legacy sessions");
			expect(git(cwd, "branch", "--list", "feat/legacy")).toBe("");
			git(cwd, "switch", "-c", "feat/plain-legacy");
			const status = runCli(fixture.checkout, ["owner", "list", "--inspect", "--json"]);
			expect(JSON.parse(status.stdout).sessions[0].ownedBranches.join(",")).toBe("agent/owner");
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("preserves a recreated initial branch and a recorded branch with lost creation evidence", () => {
		const fixture = setup();
		try {
			const cwd = fixture.session.worktreePath;
			expect(runCli(cwd, [".", "branch", "create", "feat/expired"]).status).toBe(0);
			git(cwd, "reflog", "expire", "--expire=all", "refs/heads/feat/expired");
			git(cwd, "switch", "--detach", "HEAD");
			git(cwd, "branch", "-D", "agent/owner");
			git(cwd, "branch", "agent/owner");
			git(cwd, "switch", "agent/owner");
			const status = runCli(fixture.checkout, ["owner", "list", "--inspect", "--json"]);
			expect(JSON.parse(status.stdout).sessions[0].ownedBranches.length).toBe(0);
			expect(JSON.parse(status.stdout).sessions[0].state).toBe("conflict");
			const preview = runCli(fixture.checkout, ["owner", "finish", "--all", "--dry-run", "--json"]);
			expect(JSON.parse(preview.stdout).plans[0].unresolvedBranches.join(",")).toBe("agent/owner,feat/expired");
			expect(runCli(fixture.checkout, ["owner", "finish", "--force", "--delete-branches", "--yes"]).status).toBe(1);
			expect(existsSync(cwd)).toBe(true);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("keeps native checked-out branch protection when failed preparation cannot remove the worktree", () => {
		const fixture = createRepositoryFixture("agent-session-branch-rollback-");
		try {
			writeConfig(fixture.checkout, "/unused", ["sh", "-c", "exit 7"]);
			const bin = join(fixture.root, "guard-bin");
			mkdirSync(bin);
			const executable = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
			writeFileSync(join(bin, "git"), `#!/bin/sh\nif [ "$1" = worktree ] && [ "$2" = remove ]; then printf 'fixture native rollback refused\\n' >&2; exit 1; fi\nexec ${tomlString(executable)} "$@"\n`, { mode: 0o755 });
			for (const json of [true, false]) {
				const slug = json ? "owner" : "human-owner";
				const result = runCli(fixture.checkout, [slug, "create", ...(json ? ["--json"] : [])], { PATH: `${bin}:${process.env.PATH}` });
				expect(result.status).toBe(1);
				expect(existsSync(join(fixture.worktrees, slug))).toBe(true);
				expect(git(fixture.checkout, "rev-parse", "--verify", `refs/heads/agent/${slug}`).length > 0).toBe(true);
				expect(existsSync(sessionMetadataPath(fixture.checkout, slug))).toBe(false);
				if (!json) {
					expect(result.stderr).toContain("fixture native rollback refused");
					expect(result.stderr).toContain("cleanup could not be confirmed");
					expect(result.stdout.includes("Ready")).toBe(false);
				}
			}
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("never claims a plain Git branch just because it was checked out in the session", () => {
		const fixture = setup();
		try {
			git(fixture.session.worktreePath, "switch", "-c", "feat/unclaimed");
			const status = runCli(fixture.checkout, ["owner", "list", "--inspect", "--json"]);
			expect(JSON.parse(status.stdout).sessions[0].ownedBranches.join(",")).toBe("agent/owner");
			const finish = runCli(fixture.checkout, ["owner", "finish", "--force", "--delete-branches", "--yes"]);
			expect(finish.status).toBe(1);
			expect(git(fixture.checkout, "show-ref", "--verify", "refs/heads/feat/unclaimed").length > 0).toBe(true);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("refuses existing branches and does not adopt deleted-and-recreated recorded branch names", () => {
		const fixture = setup();
		try {
			const cwd = fixture.session.worktreePath;
			git(cwd, "branch", "feat/borrowed");
			const before = git(cwd, "rev-parse", "feat/borrowed");
			const borrowed = runCli(cwd, [".", "branch", "create", "feat/borrowed"]);
			expect(borrowed.status).toBe(1);
			expect(borrowed.stderr).toContain("already exists");
			expect(git(cwd, "rev-parse", "feat/borrowed")).toBe(before);
			git(cwd, "config", "branch.feat/stale.remote", "origin");
			const stale = runCli(cwd, [".", "branch", "create", "feat/stale"]);
			expect(stale.status).toBe(1);
			expect(git(cwd, "config", "--get", "branch.feat/stale.remote")).toBe("origin");
			expect(git(cwd, "branch", "--list", "feat/stale")).toBe("");
			expect(runCli(cwd, [".", "branch", "create", "feat/reused"]).status).toBe(0);
			git(cwd, "branch", "-D", "feat/reused");
			git(cwd, "branch", "feat/reused");
			const status = runCli(fixture.checkout, ["owner", "list", "--inspect", "--json"]);
			expect(JSON.parse(status.stdout).sessions[0].ownedBranches.join(",")).toBe("agent/owner");
			const preview = runCli(fixture.checkout, ["owner", "finish", "--all", "--dry-run", "--json"]);
			expect(JSON.parse(preview.stdout).plans[0].unresolvedBranches.includes("feat/reused")).toBe(true);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});
});

describe("reviewed legacy ownership mapping", () => {
	function setup() {
		const fixture = createRepositoryFixture("agent-session-mapping-");
		writeConfig(fixture.checkout, createFakeAgent(fixture.root, join(fixture.root, "agent-log")));
		const legacy = (slug: string) => {
			const requested = join(fixture.worktrees, slug);
			git(fixture.checkout, "worktree", "add", "--no-track", "-b", `agent/${slug}`, requested, "origin/master");
			const worktree = realpathSync(requested);
			const record = sessionMetadataPath(fixture.checkout, slug);
			mkdirSync(join(fixture.checkout, ".git/agent-session/sessions"), { recursive: true });
			writeFileSync(record, JSON.stringify({ version: 1, slug, branch: `agent/${slug}`, worktreePath: worktree,
				remote: "origin", defaultBranch: "master", createdAt: new Date().toISOString(), conversation: null }));
			return { worktree, record };
		};
		const preview = (slug: string, parent?: string) => {
			const result = runCli(fixture.checkout, [slug, "ownership", ...(parent ? ["--parent", parent] : ["--root"]), "--dry-run", "--json"]);
			if (result.status !== 0) throw new Error(result.stderr);
			return JSON.parse(result.stdout);
		};
		const apply = (slug: string, receipt: string, parent?: string) => runCli(fixture.checkout,
			[slug, "ownership", ...(parent ? ["--parent", parent] : ["--root"]), "--expected", receipt, "--yes", "--json"]);
		return { ...fixture, legacy, preview, apply };
	}

	it("maps an explicitly declared legacy root and child without guessing or changing work, then previews their tree", () => {
		const fixture = setup();
		try {
			const parent = fixture.legacy("parent"), child = fixture.legacy("child");
			const before = readFileSync(parent.record, "utf8"), head = git(parent.worktree, "rev-parse", "HEAD");
			writeFileSync(join(parent.worktree, "keep.txt"), "retain dirty work\n");
			git(parent.worktree, "branch", "feat/unclaimed");
			const root = fixture.preview("parent");
			expect(root.receipt.startsWith("ownership-v1.")).toBe(true);
			expect(readFileSync(parent.record, "utf8")).toBe(before);
			expect(root.plan.parentSessionId).toBe(null);
			expect(fixture.apply("parent", root.receipt).status).toBe(0);
			const mapped = JSON.parse(readFileSync(parent.record, "utf8"));
			expect(mapped.version).toBe(3);
			expect(mapped.sessionId).toBe(root.plan.sessionId);
			expect(mapped.branches.map((branch: { name: string }) => branch.name).join(",")).toBe("agent/parent");
			expect(git(parent.worktree, "branch", "--list", "feat/unclaimed")).toContain("feat/unclaimed");
			expect(git(parent.worktree, "rev-parse", "HEAD")).toBe(head);
			expect(readFileSync(join(parent.worktree, "keep.txt"), "utf8")).toBe("retain dirty work\n");
			const parents = runCli(fixture.checkout, ["__complete", "ownership-parents"]);
			expect(parents.stdout.trim()).toBe("parent");
			expect(runCli(fixture.checkout, ["__complete", "options:ownership"]).stdout).toContain("--parent");
			const descendant = fixture.preview("child", "parent");
			expect(descendant.plan.parentSessionId).toBe(mapped.sessionId);
			expect(fixture.apply("child", descendant.receipt, "parent").status).toBe(0);
			expect(runCli(child.worktree, [".", "branch", "create", "feat/owned"]).status).toBe(0);
			const preview = runCli(fixture.checkout, ["parent", "finish", "--all", "--dry-run", "--json"]);
			expect(JSON.parse(preview.stdout).plans.map((plan: { slug: string }) => plan.slug).join(",")).toBe("child,parent");
			expect(existsSync(child.worktree)).toBe(true);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("refuses changed evidence, unreviewed application, unknown parents and self-parenting", () => {
		const fixture = setup();
		try {
			const parent = fixture.legacy("parent"), child = fixture.legacy("child");
			const unknown = runCli(fixture.checkout, ["child", "ownership", "--parent", "parent", "--dry-run", "--json"]);
			expect(unknown.status).toBe(1);
			const self = runCli(fixture.checkout, ["parent", "ownership", "--parent", "parent", "--dry-run"]);
			expect(self.status).toBe(1);
			const unapproved = runCli(fixture.checkout, ["parent", "ownership", "--root", "--yes"]);
			expect(unapproved.status).toBe(64);
			const preview = fixture.preview("parent");
			const metadata = JSON.parse(readFileSync(parent.record, "utf8"));
			writeFileSync(parent.record, JSON.stringify({ ...metadata, lastWorkAt: new Date().toISOString() }));
			expect(fixture.apply("parent", preview.receipt).status).toBe(1);
			expect(JSON.parse(readFileSync(parent.record, "utf8")).version).toBe(1);
			expect(existsSync(child.worktree)).toBe(true);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("preserves borrowed legacy branches and their reflogs and tracking configuration", () => {
		const fixture = createPullRequestFixture();
		try {
			prepareBorrowedBranch(fixture);
			const created = runCli(fixture.checkout, ["review-auth", "create", "--pr", "123", "--trust-pr", "--json"], fixture.environment);
			expect(created.status).toBe(0);
			const metadata = JSON.parse(created.stdout).session, record = sessionMetadataPath(fixture.checkout, "review-auth");
			metadata.version = 2; delete metadata.sessionId; delete metadata.parentSessionId; delete metadata.branches;
			writeFileSync(record, JSON.stringify(metadata));
			const config = readFileSync(join(fixture.checkout, ".git/config"), "utf8");
			const log = git(fixture.checkout, "reflog", "show", fixture.branch);
			const preview = runCli(fixture.checkout, ["review-auth", "ownership", "--root", "--dry-run", "--json"], fixture.environment);
			expect(preview.status).toBe(0);
			const plan = JSON.parse(preview.stdout);
			expect(plan.plan.branch).toBe(null);
			const applied = runCli(fixture.checkout, ["review-auth", "ownership", "--root", "--expected", plan.receipt, "--yes", "--json"], fixture.environment);
			expect(applied.status).toBe(0);
			expect(JSON.parse(readFileSync(record, "utf8")).branches.length).toBe(0);
			expect(readFileSync(join(fixture.checkout, ".git/config"), "utf8")).toBe(config);
			expect(git(fixture.checkout, "reflog", "show", fixture.branch)).toBe(log);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("refuses legacy mapping when another record claims the saved initial branch", () => {
		const fixture = setup();
		try {
			const legacy = fixture.legacy("parent"), before = readFileSync(legacy.record, "utf8");
			const created = runCli(fixture.checkout, ["outside", "create", "--json"]);
			expect(created.status).toBe(0);
			const outside = JSON.parse(created.stdout).session;
			outside.branches.push({ name: "agent/parent", id: outside.sessionId, creationCommit: git(legacy.worktree, "rev-parse", "HEAD") });
			writeFileSync(sessionMetadataPath(fixture.checkout, "outside"), JSON.stringify(outside));
			const preview = runCli(fixture.checkout, ["parent", "ownership", "--root", "--dry-run", "--json"]);
			expect(preview.status).toBe(1);
			expect(preview.stderr).toContain("Shared branch claims");
			expect(readFileSync(legacy.record, "utf8")).toBe(before);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("leaves legacy metadata unchanged when Git cannot append review evidence", () => {
		const fixture = setup();
		try {
			const legacy = fixture.legacy("parent"), before = readFileSync(legacy.record, "utf8");
			const preview = fixture.preview("parent"), bin = join(fixture.root, "bin"); mkdirSync(bin);
			const executable = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
			writeFileSync(join(bin, "git"), `#!/bin/sh\nif [ "$1" = reflog ] && [ "$2" = write ]; then echo "unsupported reflog write" >&2; exit 1; fi\nexec ${tomlString(executable)} "$@"\n`, { mode: 0o755 });
			const applied = runCli(fixture.checkout, ["parent", "ownership", "--root", "--expected", preview.receipt, "--yes"], { PATH: `${bin}:${process.env.PATH}` });
			expect(applied.status).toBe(1);
			expect(applied.stderr).toContain("unsupported reflog write");
			expect(readFileSync(legacy.record, "utf8")).toBe(before);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("revalidates evidence after appending a review marker rather than overwriting concurrent metadata", () => {
		const fixture = setup();
		try {
			const legacy = fixture.legacy("parent"), preview = fixture.preview("parent"), bin = join(fixture.root, "bin");
			mkdirSync(bin);
			const changed = JSON.stringify({ ...JSON.parse(readFileSync(legacy.record, "utf8")), lastWorkAt: new Date().toISOString() });
			const executable = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
			writeFileSync(join(bin, "git"), `#!/bin/sh\nif [ "$1" = reflog ] && [ "$2" = write ]; then\n${tomlString(executable)} "$@" || exit $?\nprintf '%s' ${tomlString(changed)} > ${tomlString(legacy.record)}\nexit 0\nfi\nexec ${tomlString(executable)} "$@"\n`, { mode: 0o755 });
			const applied = runCli(fixture.checkout, ["parent", "ownership", "--root", "--expected", preview.receipt, "--yes"], { PATH: `${bin}:${process.env.PATH}` });
			expect(applied.status).toBe(1);
			expect(readFileSync(legacy.record, "utf8")).toBe(changed);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("refuses retroactive cycles and does not convert an already mapped session into an ownership transfer", () => {
		const fixture = setup();
		try {
			const parent = fixture.legacy("parent"), child = fixture.legacy("child");
			const proposed = fixture.preview("parent");
			const old = JSON.parse(readFileSync(parent.record, "utf8"));
			writeFileSync(parent.record, JSON.stringify({ ...old, sessionId: proposed.plan.sessionId, parentSessionId: null }));
			const newRoot = fixture.preview("parent");
			expect(fixture.apply("parent", newRoot.receipt).status).toBe(0);
			const childPlan = fixture.preview("child", "parent");
			expect(fixture.apply("child", childPlan.receipt, "parent").status).toBe(0);
			const mappedParent = readFileSync(parent.record, "utf8");
			writeFileSync(parent.record, JSON.stringify({ ...old, sessionId: proposed.plan.sessionId, parentSessionId: null }));
			const cycle = runCli(fixture.checkout, ["parent", "ownership", "--parent", "child", "--dry-run"]);
			expect(cycle.status).toBe(1);
			expect(cycle.stderr).toContain("cycle");
			writeFileSync(parent.record, mappedParent);
			expect(runCli(fixture.checkout, ["parent", "ownership", "--parent", "child", "--dry-run"]).status).toBe(1);
			expect(existsSync(child.worktree)).toBe(true);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});
});

// Finish tests need real registered worktrees and ownership evidence, not
// repeated remote discovery and agent setup. Only for fresh, local sessions.
function prepareFinishSession(fixture: ReturnType<typeof createRepositoryFixture>, slug: string, parentSessionId: string | null = null) {
	const { checkout, worktrees } = fixture;
	const branch = `agent/${slug}`;
	const sessionId = randomUUID();
	const ownership = { name: branch, id: randomUUID(), creationCommit: git(checkout, "rev-parse", "origin/master") };
	const preexistingBranches = git(checkout, "branch", "--format=%(refname:short)").split("\n").sort();
	git(checkout, "update-ref", "--create-reflog", "-m", branchCreationMessage(sessionId, ownership.id),
		`refs/heads/${branch}`, ownership.creationCommit, "");
	const path = join(worktrees, slug);
	git(checkout, "worktree", "add", path, branch);
	const session = {
		version: 3, sessionId, parentSessionId, branches: [ownership], slug, branch,
		worktreePath: realpathSync(path), remote: "origin", defaultBranch: "master",
		createdAt: new Date().toISOString(), conversation: null, preexistingBranches, initialBranchOwned: true,
	};
	const record = sessionMetadataPath(checkout, slug);
	mkdirSync(dirname(record), { recursive: true });
	writeFileSync(record, JSON.stringify(session));
	return session;
}

describe("finish fixtures", () => {
	it("accepts a CLI-created descendant of a prepared session and verifies ownership", () => {
		const fixture = createRepositoryFixture();
		try {
			writeConfig(fixture.checkout, createFakeAgent(fixture.root, join(fixture.root, "agent-log")));
			const parent = prepareFinishSession(fixture, "parent");
			const trace = join(fixture.root, "creation-trace");
			const child = runCli(parent.worktreePath, ["child", "create", "--json"], { GIT_TRACE: trace });
			if (child.status !== 0) throw new Error(child.stderr);
			expect(JSON.parse(child.stdout).session.parentSessionId).toBe(parent.sessionId);
			const creation = readFileSync(trace, "utf8");
			const discovery = creation.split("built-in: git fetch")[0].split("\n");
			// Publication and validated readback address the same metadata store.
			const published = creation.split("built-in: git worktree add").at(-1)!;
			expect(published.match(/built-in: git rev-parse --git-common-dir/g)).toHaveLength(1);
			// CLI entry, fresh caller under lock, independent target verification.
			expect(discovery.filter((line) => line.includes("built-in: git rev-parse --show-toplevel"))).toHaveLength(3);
			const inspected = runCli(fixture.checkout, ["parent", "list", "--inspect", "--json"]);
			if (inspected.status !== 0) throw new Error(inspected.stderr);
			expect(JSON.parse(inspected.stdout).sessions[0].ownedBranches).toEqual([parent.branch]);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	}, 90000);
});

describe("receipt-bound recursive finish", () => {
	function setup() {
		const fixture = createRepositoryFixture("agent-session-recursive-");
		writeConfig(fixture.checkout, createFakeAgent(fixture.root, join(fixture.root, "agent-log")), [], ".worktrees", [], [".cache"]);
		writeFileSync(join(fixture.checkout, ".git/info/exclude"), ".cache/\n");
		const bin = join(fixture.root, "bin"), log = join(fixture.root, "removals");
		mkdirSync(bin);
		writeFileSync(join(bin, "lsof"), "#!/bin/sh\nprintf 'p1\\000fcwd\\000n/\\000\\n'\n", { mode: 0o755 });
		const executable = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
		writeFileSync(join(bin, "git"), `#!/bin/sh\nif [ "$1" = worktree ] && [ "$2" = remove ]; then printf '%s\\n' "$4" >> ${tomlString(log)}; fi\nexec ${tomlString(executable)} "$@"\n`, { mode: 0o755 });
		const environment = { PATH: `${bin}:${process.env.PATH}` };
		const createAt = (cwd: string, slug: string) => {
			const result = runCli(cwd, [slug, "create", "--json"], environment);
			if (result.status !== 0) throw new Error(result.stderr);
			return JSON.parse(result.stdout).session;
		};
		const parent = prepareFinishSession(fixture, "parent");
		const child = prepareFinishSession(fixture, "child", parent.sessionId);
		const grandchild = prepareFinishSession(fixture, "grandchild", child.sessionId);
		const args = ["parent", "finish", "--all", "--keep-branch"];
		const preview = () => {
			const result = runCli(fixture.checkout, [...args, "--dry-run", "--json"], environment);
			if (result.status !== 0) throw new Error(result.stderr);
			return JSON.parse(result.stdout);
		};
		const apply = (receipt: string) => runCli(fixture.checkout, [...args, "--expected", receipt, "--yes", "--json"], environment);
		return { ...fixture, parent, child, grandchild, bin, log, environment, createAt, preview, apply };
	}

	it("does not accept an inactive-batch receipt for a tree or a tree receipt for an inactive batch", () => {
		const fixture = setup();
		try {
			const sessions = [fixture.parent, fixture.child, fixture.grandchild];
			const records = sessions.map(({ slug }) => sessionMetadataPath(fixture.checkout, slug));
			for (const path of records) {
				const old = "2001-01-01T00:00:00.000Z";
				writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), createdAt: old, lastWorkAt: old }));
			}
			const before = records.map((path) => readFileSync(path, "utf8"));
			const batch = ["batch", "finish", "--inactive-for", "7d", "--keep-branch", "--json"];
			const preview = runCli(fixture.checkout, [...batch, "--dry-run"], fixture.environment);
			if (preview.status !== 0) throw new Error(preview.stderr);
			const { receipt, resources } = JSON.parse(preview.stdout);
			expect(resources.map(({ reason }: { reason: string }) => reason)).toEqual(["eligible", "eligible", "eligible"]);
			const tree = fixture.preview();
			expect(tree.executionSupported).toBe(true);
			const wrongTree = fixture.apply(receipt);
			expect(wrongTree.status).toBe(64);
			expect(wrongTree.stderr).toContain("finish --expected requires one preview receipt.");
			const wrongBatch = runCli(fixture.checkout, [...batch, "--expected", tree.receipt, "--yes"], fixture.environment);
			expect(wrongBatch.status).toBe(64);
			expect(wrongBatch.stderr).toContain("--expected requires one batch preview receipt.");
			expect(existsSync(fixture.log)).toBe(false);
			expect(records.map((path) => readFileSync(path, "utf8"))).toEqual(before);
			for (const session of sessions) expect(existsSync(session.worktreePath)).toBe(true);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	}, 90000);

	it("closes the recursive asset table honestly when policy changes after approval", () => {
		const fixture = setup();
		try {
			const result = runFixtureOnTerminal(fixture, ["node", cliScript, "parent", "finish", "--all", "--keep-branch"], "yes\n", "policy", { ...fixture.environment, TERM: "xterm-256color", NO_COLOR: "1", TEST_PTY_ROWS: "80", TEST_PTY_COLUMNS: "200" });
			expect(result.status).toBe(64); expect(existsSync(fixture.log)).toBe(false);
			for (const word of ["Cleanup incomplete", "Not attempted", "0 worktrees removed", "Invalid or mismatched tree receipt"]) expect(result.output).toContain(word);
			for (const session of [fixture.parent, fixture.child, fixture.grandchild]) expect(existsSync(session.worktreePath)).toBe(true);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("supports colour and verbose diagnostics for interactive recursive cleanup without changing its single approval", () => {
		const fixture = setup();
		try {
			const result = runFixtureOnTerminal(fixture, ["node", cliScript, "parent", "finish", "--all", "--keep-branch", "--color=always", "--verbose"], "yes\n", "", { ...fixture.environment, TERM: "xterm-256color", NO_COLOR: "1", TEST_PTY_ROWS: "80", TEST_PTY_COLUMNS: "240" });
			expect(result.status).toBe(0); expect(result.output.split("[y/N]").length).toBe(2);
			expect(/\u001b\[[0-9;]*m/.test(result.output)).toBe(true);
			expect(result.output).toContain("STARTED inspect-finish");
			for (const session of [fixture.parent, fixture.child, fixture.grandchild]) expect(existsSync(session.worktreePath)).toBe(false);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	function reviewOutput(mode: "tree" | "bulk", terminal: Record<string, string>) {
		const fixture = createRepositoryFixture();
		try {
			const result = runFixtureOnTerminal(fixture, ["node", resolve("tests/agent-session-finish-output.ts"), mode],
				"yes\n", "", { TERM: "xterm-256color", NO_COLOR: "1", ...terminal });
			if (result.status !== 0) throw new Error(result.output);
			expect(result.answered).toBe(true);
			return result.output as string;
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	}

	it("does not rewind the recursive review when prompt echo is unobservable", () => {
		const output = reviewOutput("tree", { TEST_PTY_NO_ECHO: "1", TEST_PTY_ROWS: "80", TEST_PTY_COLUMNS: "200" });
		expect(output).toContain("Cleaning up");
		expect(/\u001b\[\d+A/.test(output.slice(0, output.indexOf("Cleaning up")))).toBe(false);
		expect(output).toContain("3 worktrees removed");
	});

	it("bounds recursive asset updates on an oversized narrow terminal and retains every final identity", () => {
		const output = reviewOutput("tree", { TEST_PTY_ROWS: "10", TEST_PTY_COLUMNS: "36" });
		expect([...output.matchAll(/\u001b\[(\d+)A/g)].every((match) => Number(match[1]) <= 8)).toBe(true);
		const final = output.slice(output.lastIndexOf("Finished"));
		for (const word of ["parent", "child", "grandchild", "Removed", "Preserved"]) expect(final).toContain(word);
		expect(final.includes("…")).toBe(false);
	});

	it("retains the bulk review on a narrow unobservable-echo terminal without losing final identities", () => {
		const output = reviewOutput("bulk", { TEST_PTY_NO_ECHO: "1", TEST_PTY_ROWS: "10", TEST_PTY_COLUMNS: "36" });
		expect(output).toContain("Cleaning up");
		expect(/\u001b\[\d+A/.test(output.slice(0, output.indexOf("Cleaning up")))).toBe(false);
		expect([...output.matchAll(/\u001b\[(\d+)A/g)].every((match) => Number(match[1]) <= 8)).toBe(true);
		const final = output.slice(output.lastIndexOf("Cleanup incomplete"));
		for (const word of ["first", "second", "dirty", "Removed", "Preserved", "Not attempted"]) expect(final).toContain(word);
		expect(final.includes("…")).toBe(false);
	});

	it("reviews exact recursive assets and eligible branch deletions before one interactive approval", () => {
		const fixture = setup();
		try {
			mkdirSync(join(fixture.grandchild.worktreePath, ".cache"));
			writeFileSync(join(fixture.grandchild.worktreePath, ".cache", "tasks.sqlite"), "disposable fixture data");
			writeFileSync(join(fixture.child.worktreePath, "README.md"), "unmerged work\n");
			git(fixture.child.worktreePath, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", "commit", "-am", "Unmerged work");
			const result = runFixtureOnTerminal(fixture, ["node", cliScript, "parent", "finish", "--all", "--delete-branches"], "yes\n", "", { ...fixture.environment, TERM: "xterm-256color", NO_COLOR: "1", TEST_PTY_ROWS: "80", TEST_PTY_COLUMNS: "240" });
			expect(result.status).toBe(0); expect(result.output.split("[y/N]").length).toBe(2);
			const plan = result.output.slice(0, result.output.indexOf("[y/N]"));
			for (const word of ["ASSET", "Would remove", "Would delete", "Would preserve", "Artifact", "Session record", "task databases", ".cache", "unmerged"]) expect(plan).toContain(word);
			for (const session of [fixture.parent, fixture.child, fixture.grandchild]) { expect(plan).toContain(session.worktreePath); expect(existsSync(session.worktreePath)).toBe(false); }
			expect(git(fixture.checkout, "branch", "--list", fixture.parent.branch)).toBe("");
			expect(git(fixture.checkout, "branch", "--list", fixture.child.branch)).toContain(fixture.child.branch);
			expect(git(fixture.checkout, "branch", "--list", fixture.grandchild.branch)).toBe("");
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("keeps recursive partial effects and unattempted ancestors visible in the approved asset table", () => {
		const fixture = setup();
		try {
			const path = join(fixture.bin, "git"), original = readFileSync(path, "utf8");
			writeFileSync(path, original.replace("exec ", `if [ "$1" = worktree ] && [ "$2" = remove ] && [ "$4" = ${tomlString(fixture.child.worktreePath)} ]; then rm "$4/README.md"; printf 'interactive native removal failed\\n' >&2; exit 1; fi\nexec `));
			const result = runFixtureOnTerminal(fixture, ["node", cliScript, "parent", "finish", "--all", "--delete-branches"], "yes\n", "", { ...fixture.environment, TERM: "xterm-256color", NO_COLOR: "1", TEST_PTY_ROWS: "80", TEST_PTY_COLUMNS: "200" });
			expect(result.status).toBe(1);
			for (const word of ["ASSET", "Uncertain", "Not attempted", "1 worktree removed", "interactive native removal failed"]) expect(result.output).toContain(word);
			expect(existsSync(fixture.grandchild.worktreePath)).toBe(false);
			expect(existsSync(fixture.parent.worktreePath)).toBe(true);
			for (const session of [fixture.parent, fixture.child, fixture.grandchild]) expect(git(fixture.checkout, "branch", "--list", session.branch)).toContain(session.branch);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("reuses one approved recursive asset table in place after a single confirmation", () => {
		const fixture = setup();
		try {
			const result = runFixtureOnTerminal(fixture, ["node", cliScript, "parent", "finish", "--all", "--keep-branch"], "yes\n", "", { ...fixture.environment, TERM: "xterm-256color", NO_COLOR: "1", TEST_PTY_ROWS: "80", TEST_PTY_COLUMNS: "200" });
			expect(result.status).toBe(0); expect(result.answered).toBe(true);
			expect(result.output.split("[y/N]").length).toBe(2);
			for (const session of [fixture.parent, fixture.child, fixture.grandchild]) {
				expect(existsSync(session.worktreePath)).toBe(false);
				expect(git(fixture.checkout, "branch", "--list", session.branch)).toContain(session.branch);
			}
			const screen: string[][] = []; let row = 0, column = 0;
			for (const token of result.output.match(/\u001b\[[0-9;]*[A-Za-z]|[\s\S]/g) ?? []) {
				if (token.startsWith("\u001b[")) {
					if (token.endsWith("A")) row = Math.max(0, row - Number(token.slice(2, -1)));
					else if (token.endsWith("K")) screen[row] = [];
				} else if (token === "\r") column = 0;
				else if (token === "\n") row++;
				else { (screen[row] ??= [])[column++] = token; }
			}
			const visible = screen.map((line) => line.join("")).join("\n");
			expect(visible.split("ASSET").length).toBe(2);
			for (const word of ["Removed", "Preserved", "3 worktrees removed"]) expect(visible).toContain(word);
			expect(visible.includes("Would remove")).toBe(false);
			expect(visible.includes("[y/N]")).toBe(false);
			expect(result.output.includes("STARTED")).toBe(false);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("state-first recursive apply announces inspection before a blocked receipt-context query", async () => {
		const fixture = setup(), release = join(fixture.root, "release"), marker = join(fixture.root, "checking");
		try {
			const preview = fixture.preview(), path = join(fixture.bin, "git"), original = readFileSync(path, "utf8");
			writeFileSync(path, original.replace("exec ", `case "$*" in *'rev-parse --git-common-dir'*) touch ${tomlString(marker)}; while [ ! -f ${tomlString(release)} ]; do sleep 0.02; done ;; esac\nexec `));
			const child = spawn("node", [cliScript, "parent", "finish", "--all", "--keep-branch", "--expected", preview.receipt, "--yes"], { cwd: fixture.checkout, env: { ...process.env, ...fixture.environment, NO_COLOR: "1", AGENT_SESSION_CONFIG: runtimeConfigPath(fixture.checkout) }, stdio: ["ignore", "pipe", "pipe"] });
			let stdout = "", stderr = ""; child.stdout.on("data", (data) => stdout += data); child.stderr.on("data", (data) => stderr += data);
			const closed = new Promise<number | null>((resolve) => child.once("close", resolve));
			try {
				const label = "Checking approved recursive cleanup";
				const deadline = Date.now() + 15000;
				// Git's marker and Node's stderr arrive independently. Keep Git blocked until both are observed.
				while ((!existsSync(marker) || !stderr.includes(label)) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
				expect(existsSync(marker)).toBe(true); expect(stderr).toContain(label); expect(stdout).toBe("");
			} finally { writeFileSync(release, "continue\n"); expect(await closed).toBe(0); }
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("state-first recursive apply distinguishes removed, uncertain and unattempted resources with original failure evidence", () => {
		const fixture = setup();
		try {
			const preview = fixture.preview(), path = join(fixture.bin, "git"), original = readFileSync(path, "utf8");
			const parentRecord = readFileSync(sessionMetadataPath(fixture.checkout, "parent"), "utf8");
			writeFileSync(path, original.replace("exec ", `if [ "$1" = worktree ] && [ "$2" = remove ] && [ "$4" = ${tomlString(fixture.child.worktreePath)} ]; then rm "$4/README.md"; printf 'recursive stdout evidence\\n'; printf 'recursive native failure\\n' >&2; exit 1; fi\nexec `));
			const result = runCli(fixture.checkout, ["parent", "finish", "--all", "--keep-branch", "--expected", preview.receipt, "--yes"], { ...fixture.environment, NO_COLOR: "1" });
			expect(result.status).toBe(1);
			for (const word of ["Removed", "Uncertain", "Not attempted", "1 removed", "1 uncertain", "1 not attempted"]) expect(result.stdout).toContain(word);
			expect(result.stderr).toContain("recursive stdout evidence"); expect(result.stderr).toContain("recursive native failure");
			expect(readFileSync(fixture.log, "utf8").trim().split("\n").join(",")).toBe([fixture.grandchild, fixture.child].map((session) => session.worktreePath).join(","));
			expect(existsSync(fixture.grandchild.worktreePath)).toBe(false);
			expect(existsSync(fixture.child.worktreePath)).toBe(true); expect(existsSync(join(fixture.child.worktreePath, "README.md"))).toBe(false);
			expect(readFileSync(sessionMetadataPath(fixture.checkout, "parent"), "utf8")).toBe(parentRecord);
			for (const session of [fixture.parent, fixture.child, fixture.grandchild]) expect(git(fixture.checkout, "branch", "--list", session.branch)).toContain(session.branch);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("refuses an empty registration snapshot after preflight rather than reusing earlier evidence", () => {
		const fixture = setup();
		try {
			const preview = fixture.preview();
			const marker = join(fixture.root, "checked-activity");
			const lsof = join(fixture.bin, "lsof"), probe = join(fixture.bin, "git");
			// Process inspection occurs after the preflight namespace snapshot.
			writeFileSync(lsof, readFileSync(lsof, "utf8") + `touch ${tomlString(marker)}\n`);
			writeFileSync(probe, readFileSync(probe, "utf8").replace("exec ",
				`if [ "$*" = 'worktree list --porcelain -z' ] && [ -f ${tomlString(marker)} ]; then exit 0; fi\nexec `));
			const result = fixture.apply(preview.receipt);
			expect(result.status).toBe(1);
			expect(JSON.parse(result.stdout).resources[0].problem).toContain("Git did not report a primary worktree");
			expect(existsSync(fixture.log)).toBe(false);
			for (const session of [fixture.parent, fixture.child, fixture.grandchild]) expect(existsSync(session.worktreePath)).toBe(true);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	}, 90000);

	it("state-first recursive apply refuses a changed tree without native effects and reports shared failure evidence once", () => {
		const fixture = setup();
		try {
			const preview = fixture.preview(); writeFileSync(join(fixture.child.worktreePath, "README.md"), "new local work\n");
			const result = runCli(fixture.checkout, ["parent", "finish", "--all", "--keep-branch", "--expected", preview.receipt, "--yes"], { ...fixture.environment, NO_COLOR: "1" });
			expect(result.status).toBe(1); expect(result.stdout).toContain("3 refused");
			expect(result.stdout).toContain("0 removed"); expect(existsSync(fixture.log)).toBe(false);
			expect(result.stderr.split("Error: child: dirty").length).toBe(2);
			for (const session of [fixture.parent, fixture.child, fixture.grandchild]) expect(existsSync(session.worktreePath)).toBe(true);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("state-first recursive apply supports explicit colour and verbose flags without changing JSON schemas or progress events", () => {
		const fixture = setup();
		try {
			const preview = fixture.preview(), args = ["parent", "finish", "--all", "--keep-branch", "--expected", preview.receipt, "--yes"];
			const json = runCli(fixture.checkout, [...args, "--json", "--color=always", "--verbose"], fixture.environment);
			expect(json.status).toBe(0);
			expect((json.stdout + json.stderr).includes("\u001b")).toBe(false);
			const value = JSON.parse(json.stdout);
			expect(Object.keys(value).sort().join(",")).toBe("branchResources,branchesModified,command,dryRun,keepBranch,mode,partial,remoteAssetsModified,resources,success,version");
			expect(value.success).toBe(true); expect(value.branchesModified).toBe(false);
			expect(json.stderr.trim().split("\n").map((line) => JSON.parse(line)).every((event) => event.type === "progress" && event.command === "recursive finish")).toBe(true);
			const forced = runCli(fixture.checkout, [...args, "--color=always"], { ...fixture.environment, NO_COLOR: "1" });
			expect(forced.status).toBe(0); expect(/\u001b\[[0-9;]*m/.test(forced.stdout)).toBe(true);
			expect(/\u001b\[\d+A/.test(forced.stdout)).toBe(false); expect(forced.stdout).toContain("3 already absent");
			const verbose = runCli(fixture.checkout, [...args, "--verbose", "--color=never"], fixture.environment);
			expect(verbose.status).toBe(0); expect(verbose.stdout).toContain(fixture.child.worktreePath);
			expect((verbose.stdout + verbose.stderr).includes("\u001b")).toBe(false);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("state-first recursive apply updates live on a narrow terminal without adding an approval prompt", () => {
		const fixture = setup();
		try {
			const preview = fixture.preview();
			const result = runFixtureOnTerminal(fixture, ["node", cliScript, "parent", "finish", "--all", "--keep-branch", "--expected", preview.receipt, "--yes"], "", "", { ...fixture.environment, TERM: "xterm-256color", NO_COLOR: "1", TEST_PTY_ROWS: "10", TEST_PTY_COLUMNS: "36" });
			expect(result.status).toBe(0); expect(result.answered).toBe(false);
			for (const word of ["Checking", "Removing", "Removed", "3 removed", "Recursive cleanup complete"]) expect(result.output).toContain(word);
			expect(/\u001b\[\d+A/.test(result.output)).toBe(true);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("renders receipt-approved recursive apply as plain state rows and counts without changing descendants-first removal", () => {
		const fixture = setup();
		try {
			const preview = fixture.preview();
			expect(preview.executionSupported).toBe(true);
			const probe = join(fixture.bin, "git"), trace = join(fixture.root, "apply-trace");
			const topology = join(fixture.root, "topology");
			const script = readFileSync(probe, "utf8");
			writeFileSync(probe, script.replace("exec ", `if [ "$PWD" = ${tomlString(realpathSync(fixture.checkout))} ]; then
  case "$1 $2" in
    'worktree list'|'rev-parse --git-common-dir'|'--no-optional-locks status') printf '%s\\n' "$*" >> ${tomlString(topology)} ;;
  esac
elif [ "$1 $2" = '--no-optional-locks status' ]; then
  echo candidate >> ${tomlString(topology)}
fi
case "$1 $2" in
  '--no-optional-locks status') printf 'check %s\\n' "$PWD" >> ${tomlString(trace)} ;;
  'worktree remove') printf 'remove %s\\n' "$4" >> ${tomlString(trace)} ;;
esac
exec `));
			const result = runCli(fixture.checkout, ["parent", "finish", "--all", "--keep-branch", "--expected", preview.receipt, "--yes"], { ...fixture.environment, NO_COLOR: "1" });
			expect(result.status).toBe(0);
			const sessions = [fixture.grandchild, fixture.child, fixture.parent];
			// Check the full tree before the first effect, then recheck each
			// worktree immediately before its own removal, not on every scope read.
			const events = readFileSync(trace, "utf8").trim().split("\n");
			// Preflight must not rescan the namespace for ancestry or re-query
			// the primary after it has the complete registration list.
			const calls = readFileSync(topology, "utf8").trim().split("\n");
			const start = calls.findIndex((call) => call.startsWith("--no-optional-locks status"));
			expect(start).toBeGreaterThan(-1);
			expect(calls.slice(start + 1, calls.indexOf("candidate"))).toEqual([
				"rev-parse --git-common-dir", // journal
				"rev-parse --git-common-dir", // receipt policy
				"rev-parse --git-common-dir", // resource snapshot
				"worktree list --porcelain -z",
			]);
			expect(events).toEqual([
				`check ${realpathSync(fixture.checkout)}`,
				...sessions.map(({ worktreePath }) => `check ${worktreePath}`),
				...sessions.flatMap(({ worktreePath }) => [`check ${worktreePath}`, `remove ${worktreePath}`]),
			]);
			expect(readFileSync(fixture.log, "utf8").trim().split("\n").join(",")).toBe(sessions.map((session) => session.worktreePath).join(","));
			for (const session of sessions) {
				expect(existsSync(session.worktreePath)).toBe(false);
				expect(git(fixture.checkout, "branch", "--list", session.branch)).toContain(session.branch);
			}
			for (const word of ["SESSION", "STATE", "grandchild", "child", "parent", "Removed", "3 removed"]) expect(result.stdout).toContain(word);
			expect((result.stdout + result.stderr).includes("\u001b")).toBe(false);
			expect((result.stdout + result.stderr).includes(preview.receipt)).toBe(false);
			expect(result.stderr.includes("STARTED")).toBe(false);
			expect(result.stderr.includes("COMPLETED")).toBe(false);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("finishes a tree interactively while preserving branches by default", () => {
		const fixture = setup();
		try {
			const result = runFixtureOnTerminal(fixture, ["node", cliScript, "parent", "finish", "--all"], "y\n", "", fixture.environment);
			expect(result.status).toBe(0);
			expect(result.output.includes("Also delete eligible local branches?")).toBe(false);
			expect(result.output.split("[y/N]").length).toBe(2);
			expect(result.output).toContain("Cleanup plan");
			for (const session of [fixture.parent, fixture.child, fixture.grandchild]) {
				expect(existsSync(session.worktreePath)).toBe(false);
				expect(git(fixture.checkout, "branch", "--list", session.branch)).toContain(session.branch);
			}
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("deletes only merged owned branches after explicit interactive approval", () => {
		const fixture = setup();
		try {
			const unrelated = fixture.createAt(fixture.checkout, "unrelated");
			writeFileSync(join(fixture.child.worktreePath, "README.md"), "unmerged work\n");
			git(fixture.child.worktreePath, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", "commit", "-am", "Unmerged work");
			const result = runFixtureOnTerminal(fixture, ["node", cliScript, "parent", "finish", "--all", "--delete-branches"], "yes\n", "", fixture.environment);
			expect(result.status).toBe(0);
			expect(result.output).toContain("unmerged");
			const plan = result.output.slice(0, result.output.indexOf("[y/N]")).replace(/\u001b\[[0-9;]*m/g, "");
			expect(plan).toMatch(/parent\s+Branch\s+Would delete\s+agent\/parent/);
			for (const session of [fixture.parent, fixture.child, fixture.grandchild]) expect(existsSync(session.worktreePath)).toBe(false);
			expect(git(fixture.checkout, "branch", "--list", fixture.parent.branch)).toBe("");
			expect(git(fixture.checkout, "branch", "--list", fixture.grandchild.branch)).toBe("");
			expect(git(fixture.checkout, "branch", "--list", fixture.child.branch)).toContain(fixture.child.branch);
			expect(existsSync(unrelated.worktreePath)).toBe(true);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("preserves a borrowed unclaimed branch while deleting eligible owned branches", () => {
		const fixture = setup();
		try {
			const tip = git(fixture.checkout, "rev-parse", fixture.parent.branch);
			writeFileSync(sessionMetadataPath(fixture.checkout, "parent"), JSON.stringify({
				...fixture.parent, initialBranchOwned: false, branches: [],
				preexistingBranches: [...fixture.parent.preexistingBranches, fixture.parent.branch],
				pr: { number: 1, url: "https://github.com/example/project/pull/1", repository: "example/project",
					baseBranch: "master", headBranch: fixture.parent.branch, headCommit: tip, trustedHeadCommit: tip,
					state: "OPEN", isDraft: false, mode: "review" },
			}));
			const result = runFixtureOnTerminal(fixture, ["node", cliScript, "parent", "finish", "--all", "--delete-branches"], "y\n", "", fixture.environment);
			if (result.status !== 0) throw new Error(result.output);
			expect(result.output.replace(/\u001b\[[0-9;]*m/g, "")).toMatch(/unclaimed or\s+unresolved ownership/);
			expect(git(fixture.checkout, "branch", "--list", fixture.parent.branch)).toContain(fixture.parent.branch);
			expect(git(fixture.checkout, "branch", "--list", fixture.child.branch)).toBe("");
			expect(existsSync(fixture.parent.worktreePath)).toBe(false);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	}, 90000); // Includes three worktree preparations and final approval.

	it("cancels recursive cleanup without effects on empty input, refusal and EOF", () => {
		const fixture = setup();
		try {
			// Each cancellation must leave the same tree available for another review.
			for (const answer of ["\n", "n\n", "EOF"]) {
				const result = runFixtureOnTerminal(fixture, ["node", cliScript, "parent", "finish", "--all", "--delete-branches"], answer, "", fixture.environment);
				expect(result.status).toBe(1);
				expect(result.output).toContain("cancelled");
				expect(existsSync(fixture.log)).toBe(false);
				for (const session of [fixture.parent, fixture.child, fixture.grandchild]) expect(existsSync(session.worktreePath)).toBe(true);
			}
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	}, 90000);

	it("refuses non-terminal recursive cleanup without an explicit receipt", () => {
		const fixture = setup();
		try {
			const result = runCli(fixture.checkout, ["parent", "finish", "--all"], fixture.environment);
			expect(result.status).toBe(1);
			expect(result.stderr).toContain("terminal");
			expect(existsSync(fixture.log)).toBe(false);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("rechecks the tree after interactive branch approval before any removal", () => {
		const fixture = setup();
		try {
			const result = runFixtureOnTerminal(fixture, ["node", cliScript, "parent", "finish", "--all", "--delete-branches"], "y\n", "head", fixture.environment, fixture.child.worktreePath);
			expect(result.status).toBe(1);
			expect(existsSync(fixture.log)).toBe(false);
			expect(existsSync(fixture.parent.worktreePath)).toBe(true);
			expect(git(fixture.checkout, "branch", "--list", fixture.child.branch)).toContain(fixture.child.branch);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("supports a single final confirmation with explicit --keep-branch", () => {
		const fixture = setup();
		try {
			const result = runFixtureOnTerminal(fixture, ["node", cliScript, "parent", "finish", "--all", "--keep-branch"], "y\n", "", fixture.environment);
			expect(result.status).toBe(0);
			expect(result.output.includes("Also delete")).toBe(false);
			expect(git(fixture.checkout, "branch", "--list", fixture.parent.branch)).toContain(fixture.parent.branch);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("refuses changed merge-base evidence before removing any worktree", () => {
		const fixture = setup();
		try {
			const result = runFixtureOnTerminal(fixture, ["node", cliScript, "parent", "finish", "--all", "--delete-branches"], "y\n", "base", fixture.environment);
			expect(result.status).toBe(1);
			expect(result.output).toContain("merge base changed");
			expect(existsSync(fixture.log)).toBe(false);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("never deletes branches after a partial worktree removal failure", () => {
		const fixture = setup();
		try {
			const path = join(fixture.bin, "git"), original = readFileSync(path, "utf8");
			writeFileSync(path, original.replace("exec ", `if [ "$1" = worktree ] && [ "$2" = remove ] && [ "$4" = ${tomlString(fixture.child.worktreePath)} ]; then exit 1; fi\nexec `));
			const result = runFixtureOnTerminal(fixture, ["node", cliScript, "parent", "finish", "--all", "--delete-branches"], "y\n", "", fixture.environment);
			expect(result.status).toBe(1);
			expect(existsSync(fixture.grandchild.worktreePath)).toBe(false);
			expect(existsSync(fixture.parent.worktreePath)).toBe(true);
			for (const session of [fixture.parent, fixture.child, fixture.grandchild]) expect(git(fixture.checkout, "branch", "--list", session.branch)).toContain(session.branch);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	for (const raceTarget of ["tip", "base"]) it(`atomically preserves branches when the ${raceTarget} moves during deletion`, () => {
		const fixture = setup();
		try {
			const outside = fixture.createAt(fixture.checkout, "outside");
			git(outside.worktreePath, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-m", "Concurrent tip");
			const moved = git(outside.worktreePath, "rev-parse", "HEAD");
			const path = join(fixture.bin, "git"), original = readFileSync(path, "utf8");
			const executable = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
			const racedRef = raceTarget === "tip" ? `refs/heads/${fixture.grandchild.branch}` : "refs/heads/master";
			writeFileSync(path, original.replace("exec ", `if [ "$1" = update-ref ]; then ${tomlString(executable)} update-ref ${tomlString(racedRef)} ${moved}; fi\nexec `));
			const result = runFixtureOnTerminal(fixture, ["node", cliScript, "parent", "finish", "--all", "--delete-branches"], "y\n", "", fixture.environment);
			expect(result.status).toBe(1);
			expect(result.output).toContain("refused");
			expect(git(fixture.checkout, "branch", "--list", fixture.grandchild.branch)).toContain(fixture.grandchild.branch);
			expect(git(fixture.checkout, "rev-parse", racedRef)).toBe(moved);
			expect(git(fixture.checkout, "branch", "--list", fixture.parent.branch)).toContain(fixture.parent.branch);
			for (const session of [fixture.parent, fixture.child, fixture.grandchild]) expect(existsSync(session.worktreePath)).toBe(false);
			expect(existsSync(outside.worktreePath)).toBe(true);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("finishes only the approved tree, descendants first, preserves every branch and replays confirmed absence", () => {
		const fixture = setup();
		try {
			const unrelated = fixture.createAt(fixture.checkout, "unrelated");
			const cache = join(fixture.grandchild.worktreePath, ".cache");
			mkdirSync(cache); writeFileSync(join(cache, "artifact"), "approved scratch");
			const preview = fixture.preview();
			expect(preview.receipt.startsWith("tree-v1.")).toBe(true);
			expect(preview.executionSupported).toBe(true);
			const result = fixture.apply(preview.receipt);
			expect(result.status).toBe(0);
			expect(JSON.parse(result.stdout).success).toBe(true);
			expect(readFileSync(fixture.log, "utf8").trim().split("\n").join(",")).toBe([fixture.grandchild, fixture.child, fixture.parent].map((session) => session.worktreePath).join(","));
			for (const session of [fixture.parent, fixture.child, fixture.grandchild]) {
				expect(existsSync(session.worktreePath)).toBe(false);
				expect(git(fixture.checkout, "branch", "--list", session.branch)).toContain(session.branch);
			}
			expect(existsSync(unrelated.worktreePath)).toBe(true);
			expect(fixture.apply(preview.receipt).status).toBe(0);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("rejects changed artifacts and new descendants before removing any approved worktree", () => {
		const fixture = setup();
		try {
			const cache = join(fixture.child.worktreePath, ".cache");
			mkdirSync(cache); const artifact = join(cache, "data"); writeFileSync(artifact, "before");
			const first = fixture.preview(); writeFileSync(artifact, "after");
			expect(fixture.apply(first.receipt).status).toBe(1);
			expect(existsSync(fixture.log)).toBe(false);
			const second = fixture.preview(); fixture.createAt(fixture.child.worktreePath, "new-descendant");
			expect(fixture.apply(second.receipt).status).toBe(1);
			expect(existsSync(fixture.log)).toBe(false);
			expect(existsSync(fixture.parent.worktreePath)).toBe(true);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("stops before the parent on partial failure and retries only verified remaining resources", () => {
		const fixture = setup();
		try {
			const preview = fixture.preview();
			const original = readFileSync(join(fixture.bin, "git"), "utf8");
			writeFileSync(join(fixture.bin, "git"), original.replace("exec ", `if [ "$1" = worktree ] && [ "$2" = remove ] && [ "$4" = ${tomlString(fixture.child.worktreePath)} ]; then exit 1; fi\nexec `));
			const first = fixture.apply(preview.receipt);
			expect(first.status).toBe(1);
			expect(JSON.parse(first.stdout).partial).toBe(true);
			expect(existsSync(fixture.grandchild.worktreePath)).toBe(false);
			expect(existsSync(fixture.child.worktreePath)).toBe(true);
			expect(existsSync(fixture.parent.worktreePath)).toBe(true);
			writeFileSync(join(fixture.bin, "git"), original);
			expect(fixture.apply(preview.receipt).status).toBe(0);
			expect(readFileSync(fixture.log, "utf8").split("\n").filter((path) => path === fixture.grandchild.worktreePath).length).toBe(1);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("reconciles a crash after native removal without repeating that effect", () => {
		const fixture = setup();
		try {
			const preview = fixture.preview();
			const path = join(fixture.bin, "git"), original = readFileSync(path, "utf8");
			const executable = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
			writeFileSync(path, original.replace(`exec ${tomlString(executable)} "$@"`,
				`${tomlString(executable)} "$@"\nstatus=$?\nif [ "$1" = worktree ] && [ "$2" = remove ] && [ "$status" = 0 ]; then kill -KILL "$PPID"; fi\nexit "$status"`));
			const interrupted = fixture.apply(preview.receipt);
			expect(interrupted.signal).toBe("SIGKILL");
			expect(existsSync(fixture.grandchild.worktreePath)).toBe(false);
			expect(existsSync(sessionMetadataPath(fixture.checkout, "grandchild"))).toBe(true);
			writeFileSync(path, original);
			const replay = fixture.apply(preview.receipt);
			expect(replay.status).toBe(0);
			expect(JSON.parse(replay.stdout).resources[0].reason).toBe("reconciled-removal");
			expect(readFileSync(fixture.log, "utf8").split("\n").filter((entry) => entry === fixture.grandchild.worktreePath).length).toBe(1);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("rejects ownership transfers but ignores unrelated new sessions", () => {
		const fixture = setup();
		try {
			const preview = fixture.preview();
			fixture.createAt(fixture.checkout, "unrelated-new");
			const record = sessionMetadataPath(fixture.checkout, "child"), before = readFileSync(record, "utf8");
			writeFileSync(record, JSON.stringify({ ...JSON.parse(before), parentSessionId: null }));
			expect(fixture.apply(preview.receipt).status).toBe(1);
			expect(existsSync(fixture.log)).toBe(false);
			writeFileSync(record, before);
			expect(fixture.apply(preview.receipt).status).toBe(0);
			expect(existsSync(join(fixture.worktrees, "unrelated-new"))).toBe(true);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("never reuses a completed tree receipt for a new session with the same slug", () => {
		const fixture = setup();
		try {
			const approved = fixture.preview();
			expect(fixture.apply(approved.receipt).status).toBe(0);
			git(fixture.checkout, "branch", "-m", "agent/parent", "saved-parent");
			const replacement = fixture.createAt(fixture.checkout, "parent");
			expect(replacement.sessionId === fixture.parent.sessionId).toBe(false);
			const removals = readFileSync(fixture.log, "utf8");
			expect(fixture.apply(approved.receipt).status).toBe(1);
			expect(existsSync(replacement.worktreePath)).toBe(true);
			expect(readFileSync(fixture.log, "utf8")).toBe(removals);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("reports shared branch claims and refuses both fresh approval and an earlier tree receipt", () => {
		const fixture = setup();
		try {
			const outside = fixture.createAt(fixture.checkout, "outside"), before = fixture.preview();
			const record = sessionMetadataPath(fixture.checkout, "outside");
			writeFileSync(record, JSON.stringify({ ...outside, branches: [...outside.branches, fixture.parent.branches[0]] }));
			const blocked = fixture.preview();
			expect(blocked.receipt).toBe(undefined);
			expect(blocked.sharedBranches[0].name).toBe("agent/parent");
			expect(blocked.sharedBranches[0].claims.map((claim: { slug: string }) => claim.slug).sort().join(",")).toBe("outside,parent");
			expect(fixture.apply(before.receipt).status).toBe(1);
			expect(existsSync(fixture.log)).toBe(false);
			expect(existsSync(fixture.parent.worktreePath)).toBe(true);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("preserves multiply bound worktrees even when a receipt predates the conflicting binding", () => {
		const fixture = setup();
		try {
			const outside = fixture.createAt(fixture.checkout, "outside"), before = fixture.preview();
			writeFileSync(sessionMetadataPath(fixture.checkout, "outside"), JSON.stringify({ ...outside, worktreePath: fixture.parent.worktreePath }));
			expect(fixture.preview().receipt).toBe(undefined);
			expect(fixture.apply(before.receipt).status).toBe(1);
			expect(existsSync(fixture.log)).toBe(false);
			expect(existsSync(fixture.parent.worktreePath)).toBe(true);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("reports changed ownership after partial execution and preserves the transferred child and its parent", () => {
		const fixture = setup();
		try {
			const preview = fixture.preview(), path = join(fixture.bin, "git"), original = readFileSync(path, "utf8");
			const executable = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
			const transferred = JSON.stringify({ ...fixture.child, parentSessionId: null });
			writeFileSync(path, original.replace(`exec ${tomlString(executable)} "$@"`,
				`${tomlString(executable)} "$@"\nstatus=$?\nif [ "$1" = worktree ] && [ "$2" = remove ] && [ "$status" = 0 ]; then printf '%s' ${tomlString(transferred)} > ${tomlString(sessionMetadataPath(fixture.checkout, "child"))}; fi\nexit "$status"`));
			const result = fixture.apply(preview.receipt);
			expect(result.status).toBe(1);
			const response = JSON.parse(result.stdout);
			expect(response.partial).toBe(true);
			expect(response.resources[1].problem).toContain("approved parent");
			expect(response.resources[1].problem).toContain("current parent");
			expect(existsSync(fixture.child.worktreePath)).toBe(true);
			expect(existsSync(fixture.parent.worktreePath)).toBe(true);
			expect(readFileSync(fixture.log, "utf8").trim()).toBe(fixture.grandchild.worktreePath);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("withholds approval for dirty or active descendants and requires the explicit receipt", () => {
		const fixture = setup();
		try {
			const dirty = join(fixture.child.worktreePath, "dirty.txt"); writeFileSync(dirty, "retain");
			expect(fixture.preview().receipt).toBe(undefined); rmSync(dirty);
			git(fixture.checkout, "worktree", "lock", fixture.child.worktreePath);
			expect(fixture.preview().receipt).toBe(undefined);
			git(fixture.checkout, "worktree", "unlock", fixture.child.worktreePath);
			const processInspector = readFileSync(join(fixture.bin, "lsof"), "utf8");
			writeFileSync(join(fixture.bin, "lsof"), "#!/bin/sh\nexit 1\n");
			expect(fixture.preview().receipt).toBe(undefined);
			writeFileSync(join(fixture.bin, "lsof"), processInspector);
			const preview = fixture.preview();
			writeFileSync(join(fixture.bin, "lsof"), `#!/bin/sh\nprintf 'p1\\000fcwd\\000n${fixture.child.worktreePath}\\000\\n'\n`, { mode: 0o755 });
			expect(fixture.apply(preview.receipt).status).toBe(1);
			expect(existsSync(fixture.log)).toBe(false);
			const unapproved = runCli(fixture.checkout, ["parent", "finish", "--all", "--keep-branch", "--yes"], fixture.environment);
			expect(unapproved.status).toBe(64);
			expect(existsSync(fixture.parent.worktreePath)).toBe(true);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});
});

describe("worktree branch history finish", () => {
	function setup() {
		const fixture = createRepositoryFixture("agent-session-history-");
		writeConfig(fixture.checkout, createFakeAgent(fixture.root, join(fixture.root, "agent-log")));
		const created = runCli(fixture.checkout, ["human", "create", "--json"]);
		if (created.status !== 0) throw new Error(created.stderr);
		const session = JSON.parse(created.stdout).session;
		const { sessionId, parentSessionId, branches, initialBranchOwned, ...legacy } = session;
		writeFileSync(sessionMetadataPath(fixture.checkout, "human"), JSON.stringify({ ...legacy, version: 1 }));
		git(session.worktreePath, "switch", "-c", "feat/one");
		git(session.worktreePath, "switch", "-c", "feat/two");
		const bin = join(fixture.root, "bin"); mkdirSync(bin);
		writeFileSync(join(bin, "lsof"), "#!/bin/sh\nprintf 'p1\\000fcwd\\000n/\\000\\n'\n", { mode: 0o755 });
		const environment = { PATH: `${bin}:${process.env.PATH}` };
		const args = ["human", "finish", "--branches"];
		const terminal = (deleteBranches: boolean, answer: string, mutation = "") => runFixtureOnTerminal(fixture, ["node", cliScript, ...args, ...(deleteBranches ? ["--delete-branches"] : ["--keep-branch"])], answer, mutation, environment, session.worktreePath);
		const preview = () => runCli(fixture.checkout, [...args, "--dry-run", "--json"], environment);
		return { ...fixture, session, environment, args, terminal, preview };
	}

	it("reuses one historical asset table after approval without implying branch ownership", () => {
		const fixture = setup();
		try {
			const tip = git(fixture.checkout, "rev-parse", "feat/two").slice(0, 12);
			const result = runFixtureOnTerminal(fixture, ["node", cliScript, ...fixture.args, "--delete-branches"], "yes\n", "", { ...fixture.environment, TERM: "xterm-256color", NO_COLOR: "1", TEST_PTY_ROWS: "80", TEST_PTY_COLUMNS: "240" }, fixture.session.worktreePath);
			expect(result.status).toBe(0); expect(result.output.split("[y/N]").length).toBe(2);
			const plan = result.output.slice(0, result.output.indexOf("[y/N]"));
			for (const word of ["Reviewed branch", "history does not establish ownership", "Would delete", `feat/two @ ${tip}`]) expect(plan).toContain(word);
			const screen: string[][] = []; let row = 0, column = 0;
			for (const token of result.output.match(/\u001b\[[0-9;]*[A-Za-z]|[\s\S]/g) ?? []) {
				if (token.startsWith("\u001b[")) {
					if (token.endsWith("A")) row = Math.max(0, row - Number(token.slice(2, -1)));
					else if (token.endsWith("K")) screen[row] = [];
				} else if (token === "\r") column = 0;
				else if (token === "\n") row++;
				else { (screen[row] ??= [])[column++] = token; }
			}
			const visible = screen.map((line) => line.join("")).join("\n");
			expect(visible.split("ASSET").length).toBe(2);
			expect(visible.includes("Would delete")).toBe(false); expect(visible.includes("[y/N]")).toBe(false);
			expect(visible).toContain("3 branches deleted");
			for (const branch of ["agent/human", "feat/one", "feat/two"]) expect(git(fixture.checkout, "branch", "--list", branch)).toBe("");
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("keeps historical native partial failure uncertain, retains original output and preserves every branch", () => {
		const fixture = setup();
		try {
			const metadata = readFileSync(sessionMetadataPath(fixture.checkout, "human"), "utf8");
			const executable = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
			writeFileSync(join(fixture.root, "bin/git"), `#!/bin/sh\nif [ "$1" = worktree ] && [ "$2" = remove ]; then rm "$4/README.md"; printf 'history stdout evidence\\n'; printf 'history native removal failed\\n' >&2; exit 1; fi\nexec ${tomlString(executable)} "$@"\n`, { mode: 0o755 });
			const result = fixture.terminal(true, "yes\n");
			expect(result.status).toBe(1);
			for (const word of ["Uncertain", "0 worktrees removed", "history stdout evidence", "history native removal failed"]) expect(result.output).toContain(word);
			expect(existsSync(fixture.session.worktreePath)).toBe(true); expect(existsSync(join(fixture.session.worktreePath, "README.md"))).toBe(false);
			expect(readFileSync(sessionMetadataPath(fixture.checkout, "human"), "utf8")).toBe(metadata);
			for (const branch of ["agent/human", "feat/one", "feat/two"]) expect(git(fixture.checkout, "branch", "--list", branch)).toContain(branch);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("supports historical interactive colour and verbose flags while leaving preview JSON and eligibility read-only", () => {
		const fixture = setup();
		try {
			const metadata = readFileSync(sessionMetadataPath(fixture.checkout, "human"), "utf8");
			const json = fixture.preview(); expect(json.status).toBe(0);
			expect(JSON.parse(json.stdout).historyComplete).toBe(false);
			expect(Object.keys(JSON.parse(json.stdout)).sort().join(",")).toBe("branches,command,dryRun,executionSupported,historyComplete,inspection,limitation,mode,remoteAssetsModified,slug,version,worktreePath");
			expect(readFileSync(sessionMetadataPath(fixture.checkout, "human"), "utf8")).toBe(metadata);
			const result = runFixtureOnTerminal(fixture, ["node", cliScript, ...fixture.args, "--keep-branch", "--verbose", "--color=always"], "yes\n", "", { ...fixture.environment, TERM: "xterm-256color", NO_COLOR: "1", TEST_PTY_ROWS: "80", TEST_PTY_COLUMNS: "240" }, fixture.session.worktreePath);
			expect(result.status).toBe(0); expect(/\u001b\[[0-9;]*m/.test(result.output)).toBe(true);
			expect(result.output).toContain(git(fixture.checkout, "rev-parse", "feat/two"));
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("renders reviewed historical branch cleanup with an asset plan and durable outcomes", () => {
		const fixture = setup();
		try {
			const result = runFixtureOnTerminal(fixture, ["node", cliScript, ...fixture.args, "--keep-branch"], "yes\n", "", { ...fixture.environment, TERM: "xterm-256color", NO_COLOR: "1", TEST_PTY_ROWS: "80", TEST_PTY_COLUMNS: "200" }, fixture.session.worktreePath);
			expect(result.status).toBe(0); expect(result.output.split("[y/N]").length).toBe(2);
			expect(existsSync(fixture.session.worktreePath)).toBe(false);
			for (const branch of ["agent/human", "feat/one", "feat/two"]) expect(git(fixture.checkout, "branch", "--list", branch)).toContain(branch);
			const plan = result.output.slice(0, result.output.indexOf("[y/N]"));
			for (const word of ["ASSET", "ACTION", "Would remove", "Would preserve", "history does not establish ownership"]) expect(plan).toContain(word);
			for (const word of ["Removed", "Preserved", "1 worktree removed"]) expect(result.output).toContain(word);
			expect(result.output.includes("STARTED")).toBe(false);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("previews retained checkout history for a legacy branch conflict without migration", () => {
		const fixture = setup();
		try {
			const old = readFileSync(sessionMetadataPath(fixture.checkout, "human"), "utf8");
			const result = fixture.preview();
			expect(result.status).toBe(0);
			const plan = JSON.parse(result.stdout);
			expect(plan.mode).toBe("worktree-branches");
			expect(plan.branches.map((branch: { name: string }) => branch.name).sort().join(",")).toBe("agent/human,feat/one,feat/two");
			expect(plan.historyComplete).toBe(false);
			const text = runCli(fixture.checkout, [...fixture.args, "--dry-run"], fixture.environment);
			expect(text.stdout).toContain("Reviewed branch · agent/human");
			expect(text.stdout).toContain("Would preserve");
			expect(text.stdout).toContain("Deletion not requested");
			expect(readFileSync(sessionMetadataPath(fixture.checkout, "human"), "utf8")).toBe(old);
			expect(existsSync(fixture.session.worktreePath)).toBe(true);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	for (const deleteBranches of [false, true]) {
		it(`confirms only this worktree and its reviewed historical branches (delete=${deleteBranches})`, () => {
			const fixture = setup();
			try {
				const outside = runCli(fixture.checkout, ["outside", "create", "--json"], fixture.environment);
				expect(outside.status).toBe(0);
				const result = fixture.terminal(deleteBranches, "y\n");
				if (result.status !== 0) throw new Error(result.output);
				expect(result.output).toContain("Cleanup plan");
				expect(result.output).toContain("history does not establish ownership");
				expect(existsSync(fixture.session.worktreePath)).toBe(false);
				for (const branch of ["agent/human", "feat/one", "feat/two"]) expect(git(fixture.checkout, "branch", "--list", branch) === "").toBe(deleteBranches);
				expect(existsSync(JSON.parse(outside.stdout).session.worktreePath)).toBe(true);
			} finally { rmSync(fixture.root, { recursive: true, force: true }); }
		}, 90000);
	}

	it("preserves unmerged, protected and externally checked-out branches", () => {
		const fixture = setup();
		try {
			git(fixture.session.worktreePath, "switch", "--ignore-other-worktrees", "master");
			git(fixture.session.worktreePath, "switch", "feat/two");
			git(fixture.checkout, "worktree", "add", join(fixture.root, "external"), "feat/one");
			git(fixture.session.worktreePath, "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-m", "Retain unmerged work");
			const result = fixture.terminal(true, "y\n");
			if (result.status !== 0) throw new Error(result.output);
			expect(result.output).toContain("unmerged");
			expect(result.output).toContain("protected");
			expect(result.output).toContain("checked out");
			for (const branch of ["master", "feat/one", "feat/two"]) expect(git(fixture.checkout, "branch", "--list", branch)).toContain(branch);
			expect(git(fixture.checkout, "branch", "--list", "agent/human")).toBe("");
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	}, 90000);

	it("preserves shared and undiscovered refs and reports disappeared historical branches", () => {
		const fixture = setup();
		try {
			const created = runCli(fixture.checkout, ["outside", "create", "--json"], fixture.environment);
			const outside = JSON.parse(created.stdout).session;
			writeFileSync(sessionMetadataPath(fixture.checkout, "outside"), JSON.stringify({ ...outside,
				branches: [...outside.branches, { ...fixture.session.branches[0], name: "feat/two" }] }));
			git(fixture.checkout, "branch", "untouched");
			git(fixture.checkout, "branch", "-d", "feat/one");
			const result = fixture.terminal(true, "y\n");
			if (result.status !== 0) throw new Error(result.output);
			const text = result.output.replace(/\u001b\[[0-9;]*m/g, "");
			expect(text).toMatch(/shared branch\s+preserved/);
			expect(text).toMatch(/local branch\s+absent/);
			expect(git(fixture.checkout, "branch", "--list", "feat/two")).toContain("feat/two");
			expect(git(fixture.checkout, "branch", "--list", "untouched")).toContain("untouched");
			expect(git(fixture.checkout, "branch", "--list", "agent/human")).toBe("");
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	}, 90000);

	it("skips the deletion question with --keep-branch and confirms approved artifact disposal", () => {
		const fixture = setup();
		try {
			const config = JSON.parse(readFileSync(runtimeConfigPath(fixture.checkout), "utf8"));
			config.disposable_paths = [".cache"];
			writeFileSync(runtimeConfigPath(fixture.checkout), JSON.stringify(config));
			writeFileSync(join(fixture.checkout, ".git/info/exclude"), ".cache/\n");
			mkdirSync(join(fixture.session.worktreePath, ".cache"));
			writeFileSync(join(fixture.session.worktreePath, ".cache/log"), "approved artifact");
			const machine = fixture.preview();
			expect(machine.status).toBe(0);
			expect(JSON.parse(machine.stdout).mode).toBe("worktree-branches");
			const events = machine.stderr.trim().split("\n").map((line: string) => JSON.parse(line));
			expect(events.every((event: { type: string }) => event.type === "progress")).toBe(true);
			const result = runFixtureOnTerminal(fixture, ["node", cliScript, ...fixture.args, "--keep-branch"], "y\n", "", fixture.environment);
			if (result.status !== 0) throw new Error(result.output);
			expect(result.output.includes("Also delete")).toBe(false);
			expect(result.output.includes("STARTED")).toBe(false);
			const plan = result.output.slice(0, result.output.indexOf("[y/N]")).replace(/\u001b\[[0-9;]*m/g, "");
			expect(plan).toContain("Reviewed branch");
			expect(plan).toContain("Would preserve");
			expect(plan).toContain("agent/human @");
			expect(plan).toMatch(/deletion not\s+requested/);
			expect(result.output).toContain("1 artifact removed");
			expect(result.output).toContain("entire subtree");
			expect(existsSync(fixture.session.worktreePath)).toBe(false);
			expect(git(fixture.checkout, "branch", "--list", "feat/two")).toContain("feat/two");
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	}, 90000);

	it("retains activity, native lock, invoking-worktree and ignored-data guards in historical mode", () => {
		const fixture = setup();
		try {
			const own = runCli(fixture.session.worktreePath, [...fixture.args, "--dry-run", "--json"], fixture.environment);
			expect(JSON.parse(own.stdout).executionSupported).toBe(false);
			const lsof = join(fixture.root, "bin/lsof"), original = readFileSync(lsof, "utf8");
			writeFileSync(lsof, "#!/bin/sh\nexit 1\n");
			expect(JSON.parse(fixture.preview().stdout).executionSupported).toBe(false);
			writeFileSync(lsof, `#!/bin/sh\nprintf 'p1\\000fcwd\\000n${fixture.session.worktreePath}\\000\\n'\n`);
			expect(JSON.parse(fixture.preview().stdout).executionSupported).toBe(false);
			writeFileSync(lsof, original);
			git(fixture.checkout, "worktree", "lock", fixture.session.worktreePath);
			expect(JSON.parse(fixture.preview().stdout).executionSupported).toBe(false);
			git(fixture.checkout, "worktree", "unlock", fixture.session.worktreePath);
			writeFileSync(join(fixture.checkout, ".git/info/exclude"), ".cache/\n");
			mkdirSync(join(fixture.session.worktreePath, ".cache"));
			writeFileSync(join(fixture.session.worktreePath, ".cache/private"), "unapproved data");
			expect(JSON.parse(fixture.preview().stdout).executionSupported).toBe(false);
			expect(existsSync(fixture.session.worktreePath)).toBe(true);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	}, 90000);

	for (const failure of ["worktree", "branch-race"]) {
		it(`reports ${failure} failure without deleting later branches`, () => {
			const fixture = setup();
			try {
				const created = runCli(fixture.checkout, ["outside", "create", "--json"], fixture.environment);
				const outside = JSON.parse(created.stdout).session;
				git(outside.worktreePath, "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-m", "Concurrent tip");
				const moved = git(outside.worktreePath, "rev-parse", "HEAD");
				const executable = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
				writeFileSync(join(fixture.root, "bin/git"), `#!/bin/sh\n${failure === "worktree"
					? 'if [ "$1" = worktree ] && [ "$2" = remove ]; then echo simulated-removal-failure >&2; exit 1; fi'
					: `if [ "$1" = update-ref ]; then ${tomlString(executable)} update-ref refs/heads/agent/human ${moved}; fi`}\nexec ${tomlString(executable)} "$@"\n`, { mode: 0o755 });
				const result = fixture.terminal(true, "y\n");
				expect(result.status).toBe(1);
				expect(existsSync(fixture.session.worktreePath)).toBe(failure === "worktree");
				for (const branch of ["agent/human", "feat/one", "feat/two"]) expect(git(fixture.checkout, "branch", "--list", branch)).toContain(branch);
				if (failure === "branch-race") expect(result.output).toContain("Partial cleanup");
			} finally { rmSync(fixture.root, { recursive: true, force: true }); }
		}, 90000);
	}

	for (const answer of ["n\n", "\n", "EOF"]) {
		it(`cancels branch-history cleanup on final answer ${JSON.stringify(answer)}`, () => {
			const fixture = setup();
			try {
				const result = fixture.terminal(true, answer);
				expect(result.status).toBe(1);
				expect(result.output).toContain("cancelled");
				expect(existsSync(fixture.session.worktreePath)).toBe(true);
				expect(git(fixture.checkout, "branch", "--list", "feat/two")).toContain("feat/two");
			} finally { rmSync(fixture.root, { recursive: true, force: true }); }
		}, 90000);
	}

	for (const mutation of ["head", "base", "history"]) {
		it(`refuses changed ${mutation} evidence after confirmation without removal`, () => {
			const fixture = setup();
			try {
				const result = fixture.terminal(true, "y\n", mutation);
				expect(result.status).toBe(1);
				expect(result.output).toContain("changed");
				expect(existsSync(fixture.session.worktreePath)).toBe(true);
				expect(git(fixture.checkout, "branch", "--list", "agent/human")).toContain("agent/human");
			} finally { rmSync(fixture.root, { recursive: true, force: true }); }
		}, 90000);
	}

	it("refuses dirty work and non-terminal approval, and rejects mixed selectors", () => {
		const fixture = setup();
		try {
			const piped = runCli(fixture.checkout, fixture.args, fixture.environment);
			expect(piped.status).toBe(1);
			expect(piped.stderr).toContain("terminal");
			for (const flag of ["--all", "--gone", "--yes", "--force", "--expected"]) {
				const result = runCli(fixture.checkout, [...fixture.args, flag], fixture.environment);
				expect(result.status).toBe(64);
			}
			writeFileSync(join(fixture.session.worktreePath, "dirty"), "retain");
			const preview = fixture.preview();
			expect(JSON.parse(preview.stdout).executionSupported).toBe(false);
			expect(existsSync(fixture.session.worktreePath)).toBe(true);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	}, 90000);

	it("advertises branch-history scope separately from recursive --all", () => {
		const fixture = setup();
		try {
			expect(runCli(fixture.checkout, []).stderr).toContain("finish --branches");
			expect(runCli(fixture.checkout, ["__complete", "options:finish:zsh"]).stdout).toContain("--branches:Branches used in selected worktree");
			expect(runCli(fixture.checkout, ["__complete", "options:global-finish"]).stdout.includes("--branches")).toBe(false);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});
});

describe("local activity touch", () => {
	function setup() {
		const fixture = createRepositoryFixture("agent-session-touch-");
		const { worktree } = startManagedSession(fixture, "human");
		const record = sessionMetadataPath(fixture.checkout, "human");
		const metadata = JSON.parse(readFileSync(record, "utf8"));
		metadata.lastWorkAt = "2000-01-01T00:00:00.000Z";
		metadata.activeOperations = [{ id: "existing-operation", pid: process.pid, hostname: hostname(), startedAt: metadata.lastWorkAt }];
		metadata.acknowledgedInterruptions = [{ ...metadata.activeOperations[0], id: "old-interruption", outcome: "interrupted", acknowledgedAt: "2001-01-01T00:00:00.000Z" }];
		writeFileSync(record, JSON.stringify(metadata));
		return { ...fixture, worktree, record, metadata };
	}

	it("records current engagement from a nested worktree without changing work, identity or operation evidence", () => {
		const fixture = setup();
		try {
			const nested = join(fixture.worktree, "nested"); mkdirSync(nested);
			writeFileSync(join(nested, "dirty"), "keep this work\n");
			const refs = git(fixture.checkout, "show-ref");
			const registrations = git(fixture.checkout, "worktree", "list", "--porcelain");
			const before = Date.now();
			const trace = join(fixture.root, "touch-trace");
			const touched = runCli(nested, [".", "activity", "touch"], { GIT_TRACE: trace });
			expect(touched.status).toBe(0);
			const calls = readFileSync(trace, "utf8").split("\n");
			// Caller resolution and the locked touch independently verify the target.
			expect(calls.filter(line => line.endsWith("built-in: git rev-parse --git-common-dir"))).toHaveLength(2);
			expect(calls.filter(line => line.endsWith("--show-toplevel --path-format=absolute --git-common-dir"))).toHaveLength(2);
			expect(touched.stdout).toBe("");
			const saved = JSON.parse(readFileSync(fixture.record, "utf8"));
			expect(Date.parse(saved.lastWorkAt) >= before).toBe(true);
			expect(Date.parse(saved.lastWorkAt) <= Date.now()).toBe(true);
			expect(JSON.stringify({ ...saved, lastWorkAt: fixture.metadata.lastWorkAt })).toBe(JSON.stringify(fixture.metadata));
			expect(git(fixture.checkout, "show-ref")).toBe(refs);
			expect(git(fixture.checkout, "worktree", "list", "--porcelain")).toBe(registrations);
			expect(readFileSync(join(nested, "dirty"), "utf8")).toBe("keep this work\n");
			const text = runCli(fixture.checkout, ["list"]);
			expect(text.status).toBe(0);
			expect(text.stdout).toContain("just now");
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("refuses primary/unmanaged contexts and missing worktrees without repairing records", () => {
		const fixture = setup();
		try {
			const before = readFileSync(fixture.record, "utf8");
			expect(runCli(fixture.checkout, [".", "activity", "touch"]).status).toBe(1);
			git(fixture.checkout, "worktree", "add", "-b", "unmanaged", join(fixture.root, "unmanaged"));
			expect(runCli(join(fixture.root, "unmanaged"), [".", "activity", "touch"]).status).toBe(1);
			rmSync(fixture.worktree, { recursive: true, force: true });
			expect(runCli(fixture.checkout, ["human", "activity", "touch"]).status).toBe(1);
			expect(readFileSync(fixture.record, "utf8")).toBe(before);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	for (const action of ["touch", "run"]) it(`refuses ${action} if the session is replaced during checkout verification`, () => {
		const fixture = setup();
		try {
			const bin = join(fixture.root, "bin"); mkdirSync(bin);
			const replacement = join(fixture.root, "replacement");
			const changed = JSON.stringify({ ...fixture.metadata, sessionId: randomUUID() });
			writeFileSync(replacement, changed);
			const executed = join(fixture.root, "executed");
			writeFileSync(join(bin, "devenv"), `#!/bin/sh\ntouch ${tomlString(executed)}\n`, { mode: 0o755 });
			const realGit = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
			writeFileSync(join(bin, "git"), `#!/bin/sh
if [ "$PWD" = ${tomlString(fixture.worktree)} ] && [ "$1 $2" = 'rev-parse --show-toplevel' ]; then
  cp ${tomlString(replacement)} ${tomlString(fixture.record)}
fi
exec ${tomlString(realGit)} "$@"
`, { mode: 0o755 });
			const args = action === "touch" ? ["activity", "touch"] : ["run", "true"];
			const result = runCli(fixture.checkout, ["human", ...args], { PATH: `${bin}:${process.env.PATH}` });
			expect(result.status).toBe(1);
			expect(result.stderr).toContain("Session metadata changed during checkout verification");
			expect(existsSync(executed)).toBe(false);
			expect(readFileSync(fixture.record, "utf8")).toBe(changed);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("honours the lifecycle lock and rejects timestamp/approval arguments without changing evidence", () => {
		const fixture = setup();
		try {
			const before = readFileSync(fixture.record, "utf8");
			for (const extra of ["--yes", "--force", "--json", "--dry-run", "2000-01-01T00:00:00Z"]) {
				expect(runCli(fixture.worktree, [".", "activity", "touch", extra]).status).toBe(64);
			}
			const lock = join(fixture.checkout, ".git/agent-session/operation.lock");
			mkdirSync(lock);
			writeFileSync(join(lock, "owner.json"), JSON.stringify({ pid: process.pid, command: "fixture busy", createdAt: new Date().toISOString() }));
			const result = runCli(fixture.worktree, [".", "activity", "touch"]);
			expect(result.status).toBe(1);
			expect(result.stderr).toContain("Another agent-session operation is active");
			expect(readFileSync(fixture.record, "utf8")).toBe(before);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("moves the session first through a Pi message handler before the runtime exits", () => {
		const fixture = setup();
		try {
			expect(runCli(fixture.checkout, ["other", "create"]).status).toBe(0);
			for (const [slug, date] of [["human", "2000-01-01"], ["other", "2001-01-01"]]) {
				const path = sessionMetadataPath(fixture.checkout, slug);
				const metadata = JSON.parse(readFileSync(path, "utf8"));
				writeFileSync(path, JSON.stringify({ ...metadata, createdAt: `${date}T00:00:00Z`, lastWorkAt: `${date}T00:00:00Z` }));
			}
			const script = `
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
const { registerSessionActivity } = await import(process.argv[1]);
const handlers = new Map();
registerSessionActivity({
  on: (name, handler) => handlers.set(name, handler),
  exec: async (command, args, options) => {
    if (command !== "agent-session") throw new Error("unexpected command");
    const result = spawnSync("node", [process.argv[2], ...args], { cwd: options.cwd, env: process.env, encoding: "utf8" });
    return { code: result.status, stdout: result.stdout, stderr: result.stderr };
  },
}, () => true);
const context = { cwd: process.cwd(), hasUI: true, ui: { notify: (message) => { throw new Error(message); } } };
const list = () => JSON.parse(spawnSync("node", [process.argv[2], "list", "--json"], { encoding: "utf8", env: process.env }).stdout).sessions.map(s => s.slug).join(",");
if (list() !== "other,human") throw new Error("unexpected initial order");
const record = () => readFileSync(process.argv[3], "utf8");
const before = record();
await handlers.get("message_end")({ message: { role: "assistant", content: [{ type: "toolCall", name: "read" }] } }, context);
if (record() !== before) throw new Error("tool-only message counted");
await handlers.get("message_end")({ message: { role: "user", content: "pick this up" } }, context);
if (list() !== "human,other") throw new Error("Pi message did not update order");
const after = record();
await handlers.get("message_end")({ message: { role: "toolResult", content: [] } }, context);
if (record() !== after) throw new Error("tool result counted");
process.stdout.write("human,other; runtime still open");
`;
			const result = spawnSync("node", ["--input-type=module", "-e", script,
				resolve("marketplace/plugins/devenv-workflow/pi/session-activity.ts"), cliScript, fixture.record], {
				cwd: fixture.worktree, encoding: "utf8",
				env: { ...process.env, AGENT_SESSION_CONFIG: runtimeConfigPath(fixture.checkout) },
			});
			if (result.status !== 0) throw new Error(`Pi activity fixture failed: ${result.stderr}`);
			expect(result.stdout).toBe("human,other; runtime still open");
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("advertises the recording command independently of interruption reconciliation", () => {
		const fixture = setup();
		try {
			expect(runCli(fixture.checkout, []).stderr).toContain("activity touch");
			expect(runCli(fixture.checkout, ["__complete", "options:activity"]).stdout).toContain("touch");
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});
});

describe("interrupted activity reconciliation", () => {
	function setup() {
		const fixture = createRepositoryFixture("agent-session-activity-");
		writeConfig(fixture.checkout, createFakeAgent(fixture.root, join(fixture.root, "agent-log")));
		const created = runCli(fixture.checkout, ["human", "create", "--json"]);
		if (created.status !== 0) throw new Error(created.stderr);
		const metadata = JSON.parse(created.stdout).session;
		const pid = Number(spawnSync("node", ["-e", "process.stdout.write(String(process.pid))"], { encoding: "utf8" }).stdout);
		const operation = { id: "interrupted-fixture", pid, hostname: hostname(), startedAt: "2026-01-01T00:00:00.000Z" };
		const record = sessionMetadataPath(fixture.checkout, "human");
		metadata.activeOperations = [operation];
		metadata.lastWorkAt = operation.startedAt;
		writeFileSync(record, JSON.stringify(metadata));
		const bin = join(fixture.root, "bin"); mkdirSync(bin);
		const lsof = join(bin, "lsof");
		writeFileSync(lsof, "#!/bin/sh\nprintf 'p1\\000fcwd\\000n/\\000\\n'\n", { mode: 0o755 });
		const environment = { PATH: `${bin}:${process.env.PATH}`, XDG_CONFIG_HOME: join(fixture.root, "personal-config") };
		const args = ["human", "activity", "reconcile"];
		const preview = () => runCli(fixture.checkout, [...args, "--dry-run", "--json"], environment);
		const terminal = (answer: string, mutation = "") => runFixtureOnTerminal(fixture, ["node", cliScript, ...args], answer, mutation, environment, metadata.worktreePath);
		return { ...fixture, metadata, operation, record, lsof, environment, args, preview, terminal };
	}

	it("releases a verified interruption through a non-terminal exact JSON receipt", () => {
		const fixture = setup();
		try {
			const args = ["human", "finish", "--keep-branch"];
			const before = readFileSync(fixture.record, "utf8");
			const preview = runCli(fixture.checkout, [...args, "--dry-run", "--json"], fixture.environment);
			if (preview.status !== 0) throw new Error(preview.stderr);
			const { plan } = JSON.parse(preview.stdout);
			const evidence = [{ ...fixture.operation, state: "interrupted", outcome: "unknown" }];
			expect(plan.interruptedOperations).toEqual(evidence);
			expect(readFileSync(fixture.record, "utf8")).toBe(before);
			const apply = [...args, "--expected", plan.receipt, "--yes", "--json"];
			writeFileSync(fixture.record, JSON.stringify({ ...fixture.metadata, activeOperations: [{ ...fixture.operation, id: "changed" }] }));
			expect(runCli(fixture.checkout, apply, fixture.environment).status).toBe(1);
			writeFileSync(fixture.record, before);
			const probe = readFileSync(fixture.lsof, "utf8");
			for (const script of ["#!/bin/sh\nexit 1\n", `#!/bin/sh\nprintf 'p1\\000fcwd\\000n%s\\000\\n' '${fixture.metadata.worktreePath}'\n`]) {
				writeFileSync(fixture.lsof, script);
				expect(runCli(fixture.checkout, apply, fixture.environment).status).toBe(1);
				expect(readFileSync(fixture.record, "utf8")).toBe(before);
				expect(existsSync(fixture.metadata.worktreePath)).toBe(true);
			}
			writeFileSync(fixture.lsof, probe);
			const dirty = join(fixture.metadata.worktreePath, "new-untracked-file");
			writeFileSync(dirty, "preserve this\n");
			const rejected = runCli(fixture.checkout, apply, fixture.environment);
			expect(rejected.status).toBe(1);
			expect(rejected.stdout).toBe("");
			expect(readFileSync(fixture.record, "utf8")).toBe(before);
			expect(readFileSync(dirty, "utf8")).toBe("preserve this\n");
			rmSync(dirty);
			const protectedPath = join(fixture.metadata.worktreePath, ".gitignored-local");
			const exclude = join(fixture.checkout, ".git", "info", "exclude");
			writeFileSync(exclude, "\n.gitignored-local\n", { flag: "a" });
			writeFileSync(protectedPath, "protected\n");
			const protectedResult = runCli(fixture.checkout, apply, fixture.environment);
			expect(protectedResult.status).toBe(1);
			expect(protectedResult.stderr).toContain("Unapproved ignored local data");
			expect(readFileSync(protectedPath, "utf8")).toBe("protected\n");
			expect(readFileSync(fixture.record, "utf8")).toBe(before);
			rmSync(protectedPath);
			const fresh = runCli(fixture.checkout, [...args, "--dry-run", "--json"], fixture.environment);
			if (fresh.status !== 0) throw new Error(fresh.stderr);
			const approved = [...args, "--expected", JSON.parse(fresh.stdout).plan.receipt, "--yes", "--json"];
			const shim = join(dirname(fixture.lsof), "git");
			writeFileSync(shim, '#!/bin/sh\nif [ "$1 $2" = "worktree remove" ]; then exit 0; fi\nexec git "$@"\n'.replace('exec git', `PATH=${JSON.stringify(process.env.PATH)} exec git`), { mode: 0o755 });
			const unconfirmed = runCli(fixture.checkout, approved, fixture.environment);
			expect(unconfirmed.status).toBe(1);
			expect(unconfirmed.stdout).toBe("");
			expect(unconfirmed.stderr).toContain("Worktree removal unconfirmed");
			expect(readFileSync(fixture.record, "utf8")).toBe(before);
			rmSync(shim);
			const done = runCli(fixture.checkout, approved, fixture.environment);
			if (done.status !== 0) throw new Error(done.stderr);
			expect(JSON.parse(done.stdout)).toMatchObject({ outcome: "finished", keepBranch: true, interruptedOperations: evidence });
			expect(existsSync(fixture.metadata.worktreePath)).toBe(false);
			expect(existsSync(fixture.record)).toBe(false);
			expect(git(fixture.checkout, "branch", "--list", fixture.metadata.branch)).toContain(fixture.metadata.branch);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	}, 90000);

	it("plain finish archives verified interruptions without requiring acknowledgment", () => {
		const fixture = setup();
		try {
			const other = JSON.parse(runCli(fixture.checkout, ["unrelated-legacy", "create", "--json"]).stdout).session;
			const { sessionId, parentSessionId, branches, ...legacy } = other;
			writeFileSync(sessionMetadataPath(fixture.checkout, legacy.slug), JSON.stringify({ ...legacy, version: 1 }));
			const args = ["human", "finish"];
			const recursive = runCli(fixture.checkout, ["human", "finish", "--all", "--dry-run"], fixture.environment);
			expect(recursive.status).toBe(0);
			expect(recursive.stdout).not.toContain(legacy.slug);
			expect(existsSync(fixture.metadata.worktreePath)).toBe(true);
			const done = runCli(fixture.checkout, args, fixture.environment);
			if (done.status !== 0) throw new Error(done.stdout + done.stderr);
			expect(done.stdout).toContain("Previous operation interrupted");
			expect(done.stdout).not.toContain("Acknowledge");
			expect(done.stdout).not.toContain(legacy.slug);
			expect(existsSync(fixture.metadata.worktreePath)).toBe(false);
			const archived = JSON.parse(readFileSync(join(dirname(dirname(fixture.record)), "archive", `${fixture.metadata.sessionId}.json`), "utf8"));
			expect(archived.finishedAt).toBeTruthy();
			expect(archived.interruptedOperations).toEqual([{ ...fixture.operation, outcome: "interrupted" }]);
			expect(archived.activeOperations).toEqual([]);
			expect(runCli(fixture.checkout, ["list", "--json"], fixture.environment).stdout).not.toContain('"slug": "human"');
			expect(git(fixture.checkout, "branch", "--list", fixture.metadata.branch)).toBe("");
			const replacement = runCli(fixture.checkout, ["human", "create", "--json"], fixture.environment);
			expect(replacement.status).toBe(0);
			expect(JSON.parse(replacement.stdout).session.sessionId).not.toBe(fixture.metadata.sessionId);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	}, 90000);

	it("plain finish retires a clean worktree without a terminal", () => {
		const fixture = setup();
		try {
			writeFileSync(fixture.record, JSON.stringify({ ...fixture.metadata, activeOperations: [] }));
			const done = runCli(fixture.checkout, ["human", "finish"], fixture.environment);
			if (done.status !== 0) throw new Error(done.stdout + done.stderr);
			expect(done.stdout).toMatch(/ASSET\s+TYPE\s+STATE\s+DETAIL/);
			expect(done.stdout).toMatch(/^\.worktrees\/human\s+Worktree\s+Ready/m);
			expect(done.stdout).toMatch(/^agent\/human\s+Local branch\s+Ready\s+Delete · merged$/m);
			expect(done.stdout).not.toContain("refs/heads/master");
			expect(done.stdout).toMatch(/^human\s+Session record\s+Ready\s+Archive$/m);
			expect(done.stdout).not.toContain(fixture.metadata.worktreePath);
			expect(done.stdout).toContain("Archived");
			expect(existsSync(fixture.metadata.worktreePath)).toBe(false);
			expect(existsSync(fixture.record)).toBe(false);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("reuses a finished slug with a fresh branch without adopting or changing the preserved branch", () => {
		const fixture = setup();
		try {
			writeFileSync(fixture.record, JSON.stringify({ ...fixture.metadata, activeOperations: [] }));
			const directory = join(fixture.environment.XDG_CONFIG_HOME, "agent-session");
			mkdirSync(directory, { recursive: true });
			writeFileSync(join(directory, "config.json"), JSON.stringify({ branches: "preserve" }));
			const oldTip = git(fixture.checkout, "rev-parse", fixture.metadata.branch);
			const run = (...args: string[]) => runCli(fixture.checkout, ["human", ...args], fixture.environment);
			expect(run("finish").status).toBe(0);
			const normal = run("create", "--json");
			expect(normal.status).toBe(1);
			expect(normal.stderr).toContain("--fresh-branch");
			const occupied = "agent/_fresh/human/1";
			git(fixture.checkout, "branch", occupied, oldTip);
			git(fixture.checkout, "config", "branch.agent/_fresh/human/2.merge", "refs/heads/keep-me");
			const preview = run("create", "--fresh-branch", "--dry-run", "--json");
			if (preview.status !== 0) throw new Error(preview.stderr);
			const { plan } = JSON.parse(preview.stdout);
			expect(plan.branch).toBe("agent/_fresh/human/3");
			expect(existsSync(fixture.metadata.worktreePath)).toBe(false);
			expect(git(fixture.checkout, "branch", "--list", plan.branch)).toBe("");
			const created = run("create", "--fresh-branch", "--json");
			if (created.status !== 0) throw new Error(created.stderr);
			const { session } = JSON.parse(created.stdout);
			expect(session.sessionId).not.toBe(fixture.metadata.sessionId);
			expect(session.branch).toBe(plan.branch);
			expect(session.worktreePath).toBe(fixture.metadata.worktreePath);
			expect(git(fixture.checkout, "rev-parse", fixture.metadata.branch)).toBe(oldTip);
			expect(git(fixture.checkout, "rev-parse", occupied)).toBe(oldTip);
			expect(git(fixture.checkout, "config", "--get", "branch.agent/_fresh/human/2.merge")).toBe("refs/heads/keep-me");
			expect(git(session.worktreePath, "rev-parse", "HEAD")).toBe(git(fixture.checkout, "rev-parse", "origin/master"));
			expect(JSON.parse(run("list", "--inspect", "--json").stdout).sessions[0].ownedBranches).toEqual([plan.branch]);
			expect(run("create", "--fresh-branch", "--json").status).toBe(1);
			expect(run("create", "--fresh-branch", "--pr", "99", "--dry-run", "--json").status).toBe(64);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	}, 90000);

	it("plain finish respects branch and record preferences without a terminal", () => {
		const fixture = setup();
		try {
			writeFileSync(fixture.record, JSON.stringify({ ...fixture.metadata, activeOperations: [] }));
			const directory = join(fixture.environment.XDG_CONFIG_HOME, "agent-session");
			mkdirSync(directory, { recursive: true });
			writeFileSync(join(directory, "config.json"), JSON.stringify({ branches: "preserve", records: "delete" }));
			const result = runCli(fixture.checkout, ["human", "finish"], fixture.environment);
			if (result.status !== 0) throw new Error(result.stdout + result.stderr);
			expect(result.stdout).toContain("Deleted session record");
			expect(existsSync(join(dirname(dirname(fixture.record)), "archive"))).toBe(false);
			expect(git(fixture.checkout, "branch", "--list", fixture.metadata.branch)).toContain(fixture.metadata.branch);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("plain finish recognizes a merge into any configured local branch without naming the base", () => {
		const fixture = setup();
		try {
			writeFileSync(fixture.record, JSON.stringify({ ...fixture.metadata, activeOperations: [] }));
			git(fixture.metadata.worktreePath, "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-m", "Release work");
			git(fixture.checkout, "branch", "release", fixture.metadata.branch);
			const args = ["human", "finish"];
			const before = runCli(fixture.checkout, args, fixture.environment);
			expect(before.status).toBe(1);
			expect(before.stdout).toMatch(/Review\s+Unmerged · [a-f0-9]{12}$/m);
			const directory = join(fixture.environment.XDG_CONFIG_HOME, "agent-session");
			mkdirSync(directory, { recursive: true });
			writeFileSync(join(directory, "config.json"), JSON.stringify({ mergeBranches: ["master", "main", "release"] }));
			const after = runCli(fixture.checkout, args, fixture.environment);
			if (after.status !== 0) throw new Error(after.stdout + after.stderr);
			expect(after.stdout).toMatch(/Ready\s+Delete · merged$/m);
			expect(after.stdout).not.toContain("release");
			expect(git(fixture.checkout, "branch", "--list", fixture.metadata.branch)).toBe("");
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	}, 90000);

	it("plain finish never offers to acknowledge a live operation", () => {
		const fixture = setup();
		try {
			const live = JSON.stringify({ ...fixture.metadata, activeOperations: [{ ...fixture.operation, pid: process.pid }] });
			writeFileSync(fixture.record, live);
			const result = runFixtureOnTerminal(fixture, ["node", cliScript, "human", "finish"], "n\n", "", fixture.environment);
			expect(result.status).toBe(1);
			expect(result.output).toContain("Operation live");
			expect(result.output).toContain("Recheck readiness?");
			expect(result.output).not.toContain("Acknowledge");
			expect(readFileSync(fixture.record, "utf8")).toBe(live);
			expect(existsSync(fixture.metadata.worktreePath)).toBe(true);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("reports interrupted activity in doctor without mutating the session", () => {
		const fixture = setup();
		try {
			const before = readFileSync(fixture.record, "utf8");
			const result = runCli(fixture.checkout, ["human", "doctor", "--json"], fixture.environment);
			expect(result.status).toBe(1);
			const report = JSON.parse(result.stdout);
			expect(report.ok).toBe(false);
			expect(report.checks.some((check: { code: string }) => check.code === "activity-interrupted")).toBe(true);
			expect(result.stdout).toContain("activity reconcile");
			expect(readFileSync(fixture.record, "utf8")).toBe(before);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("previews the exact interrupted records without inventing completion", () => {
		const fixture = setup();
		try {
			const before = readFileSync(fixture.record, "utf8");
			const result = fixture.preview();
			expect(result.status).toBe(0);
			const plan = JSON.parse(result.stdout);
			expect(plan.executionSupported).toBe(true);
			expect(plan.operations[0].state).toBe("interrupted");
			expect(plan.operations[0].id).toBe(fixture.operation.id);
			expect(readFileSync(fixture.record, "utf8")).toBe(before);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("acknowledges interruption explicitly, preserves audit and work, and unblocks ordinary cleanup guards", () => {
		const fixture = setup();
		try {
			const tip = git(fixture.checkout, "rev-parse", fixture.metadata.branch);
			const result = fixture.terminal("y\n");
			if (result.status !== 0) throw new Error(result.output);
			expect(result.output).toContain("not completed");
			const saved = JSON.parse(readFileSync(fixture.record, "utf8"));
			expect(saved.activeOperations.length).toBe(0);
			expect(saved.lastWorkAt).toBe(fixture.metadata.lastWorkAt);
			expect(saved.acknowledgedInterruptions.length).toBe(1);
			const acknowledged = saved.acknowledgedInterruptions[0];
			for (const field of ["id", "pid", "hostname", "startedAt"] as const) expect(acknowledged[field]).toBe(fixture.operation[field]);
			expect(acknowledged.outcome).toBe("interrupted");
			expect(Number.isFinite(Date.parse(acknowledged.acknowledgedAt))).toBe(true);
			expect(acknowledged.completedAt).toBe(undefined);
			expect(git(fixture.checkout, "rev-parse", fixture.metadata.branch)).toBe(tip);
			expect(existsSync(fixture.metadata.worktreePath)).toBe(true);
			expect(runCli(fixture.checkout, ["human", "doctor", "--json"], fixture.environment).status).toBe(0);
			const finish = runCli(fixture.checkout, ["human", "finish", "--branches", "--dry-run", "--json"], fixture.environment);
			expect(JSON.parse(finish.stdout).executionSupported).toBe(true);
			writeFileSync(join(fixture.metadata.worktreePath, "dirty"), "retain");
			const blocked = runCli(fixture.checkout, ["human", "finish", "--branches", "--dry-run", "--json"], fixture.environment);
			expect(JSON.parse(blocked.stdout).executionSupported).toBe(false);
			const audit = JSON.stringify(saved.acknowledgedInterruptions);
			expect(runCli(fixture.checkout, fixture.args, fixture.environment).status).toBe(0);
			expect(JSON.stringify(JSON.parse(readFileSync(fixture.record, "utf8")).acknowledgedInterruptions)).toBe(audit);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	}, 90000);

	for (const answer of ["n\n", "\n", "EOF"]) {
		it(`does not acknowledge interruption on answer ${JSON.stringify(answer)}`, () => {
			const fixture = setup();
			try {
				const before = readFileSync(fixture.record, "utf8");
				const result = fixture.terminal(answer);
				expect(result.status).toBe(1);
				expect(result.output).toContain("cancelled");
				expect(readFileSync(fixture.record, "utf8")).toBe(before);
			} finally { rmSync(fixture.root, { recursive: true, force: true }); }
		});
	}

	for (const blocker of ["live", "foreign", "cwd", "probe"]) {
		it(`refuses reconciliation with ${blocker} activity evidence`, () => {
			const fixture = setup();
			try {
				if (blocker === "live" || blocker === "foreign") {
					const operation = { ...fixture.operation, ...(blocker === "live" ? { pid: process.pid } : { hostname: "another-host" }) };
					writeFileSync(fixture.record, JSON.stringify({ ...fixture.metadata, activeOperations: [operation] }));
				} else writeFileSync(fixture.lsof, blocker === "probe" ? "#!/bin/sh\nexit 1\n" : `#!/bin/sh\nprintf 'p1\\000fcwd\\000n${fixture.metadata.worktreePath}\\000\\n'\n`);
				const before = readFileSync(fixture.record, "utf8");
				expect(JSON.parse(fixture.preview().stdout).executionSupported).toBe(false);
				const result = fixture.terminal("y\n");
				expect(result.status).toBe(1);
				expect(result.answered).toBe(false);
				expect(readFileSync(fixture.record, "utf8")).toBe(before);
			} finally { rmSync(fixture.root, { recursive: true, force: true }); }
		}, 90000);
	}

	for (const mutation of ["metadata", "operation", "cwd-probe"]) {
		it(`refuses ${mutation} changes while confirmation waits`, () => {
			const fixture = setup();
			try {
				const result = fixture.terminal("y\n", mutation);
				expect(result.status).toBe(1);
				expect(result.output).toContain("changed");
				const record = JSON.parse(readFileSync(fixture.record, "utf8"));
				expect(record.acknowledgedInterruptions).toBe(undefined);
				expect(record.activeOperations.length >= 1).toBe(true);
			} finally { rmSync(fixture.root, { recursive: true, force: true }); }
		}, 90000);
	}

	it("treats PID probe permission failures as unknown, never as absence", () => {
		const fixture = setup();
		try {
			const script = `const {main} = await import(process.argv[1]); process.kill = () => { throw Object.assign(new Error("permission denied"), {code:"EPERM"}); }; process.exitCode = await main(["human","activity","reconcile","--dry-run","--json"]);`;
			const result = spawnSync("node", ["--input-type=module", "-e", script, cliScript], {
				cwd: fixture.checkout, encoding: "utf8", env: { ...process.env, ...fixture.environment, AGENT_SESSION_CONFIG: runtimeConfigPath(fixture.checkout) },
			});
			expect(result.status).toBe(0);
			const plan = JSON.parse(result.stdout);
			expect(plan.operations[0].state).toBe("unknown");
			expect(plan.executionSupported).toBe(false);
			expect(plan.operations[0].problem).toContain("permission denied");
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("appends acknowledgements without overwriting previous interruption evidence", () => {
		const fixture = setup();
		try {
			const prior = { ...fixture.operation, id: "previous-interruption", outcome: "interrupted", acknowledgedAt: "2026-01-01T00:00:00.000Z" };
			writeFileSync(fixture.record, JSON.stringify({ ...fixture.metadata, acknowledgedInterruptions: [prior] }));
			const result = fixture.terminal("yes\n");
			if (result.status !== 0) throw new Error(result.output);
			const saved = JSON.parse(readFileSync(fixture.record, "utf8"));
			expect(saved.acknowledgedInterruptions.length).toBe(2);
			expect(JSON.stringify(saved.acknowledgedInterruptions[0])).toBe(JSON.stringify(prior));
			expect(saved.lastWorkAt).toBe(fixture.metadata.lastWorkAt);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("refuses malformed acknowledgement history rather than rewriting it", () => {
		const fixture = setup();
		try {
			writeFileSync(fixture.record, JSON.stringify({ ...fixture.metadata, acknowledgedInterruptions: [{ ...fixture.operation, outcome: "completed", acknowledgedAt: "not-a-date" }] }));
			const before = readFileSync(fixture.record, "utf8");
			expect(fixture.preview().status).toBe(1);
			expect(runCli(fixture.checkout, ["human", "doctor", "--json"], fixture.environment).status).toBe(1);
			expect(readFileSync(fixture.record, "utf8")).toBe(before);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("refuses ambiguous worktree bindings without acknowledging operations", () => {
		const fixture = setup();
		try {
			const created = runCli(fixture.checkout, ["outside", "create", "--json"], fixture.environment);
			const outside = JSON.parse(created.stdout).session;
			writeFileSync(sessionMetadataPath(fixture.checkout, "outside"), JSON.stringify({ ...outside, worktreePath: fixture.metadata.worktreePath }));
			const before = readFileSync(fixture.record, "utf8");
			const result = fixture.preview();
			expect(result.status).toBe(1);
			expect(result.stderr).toContain("ambiguous");
			expect(readFileSync(fixture.record, "utf8")).toBe(before);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("requires the lifecycle lock before applying acknowledgement", () => {
		const fixture = setup();
		try {
			const lock = join(fixture.checkout, ".git/agent-session/operation.lock");
			mkdirSync(lock);
			writeFileSync(join(lock, "owner.json"), JSON.stringify({ pid: process.pid, command: "fixture", createdAt: new Date().toISOString() }));
			const before = readFileSync(fixture.record, "utf8");
			const result = fixture.terminal("y\n");
			expect(result.status).toBe(1);
			expect(result.output).toContain("Another agent-session operation");
			expect(readFileSync(fixture.record, "utf8")).toBe(before);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("requires terminal consent and advertises only preview flags, not a force or yes bypass", () => {
		const fixture = setup();
		try {
			expect(runCli(fixture.checkout, fixture.args, fixture.environment).status).toBe(1);
			for (const flag of ["--yes", "--force", "--json"]) expect(runCli(fixture.checkout, [...fixture.args, flag], fixture.environment).status).toBe(64);
			expect(runCli(fixture.checkout, []).stderr).toContain("activity reconcile");
			const completions = runCli(fixture.checkout, ["__complete", "options:activity"]).stdout;
			expect(completions).toContain("reconcile");
			expect(completions).toContain("--dry-run");
			expect(completions.includes("--yes")).toBe(false);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});
});

describe("recursive scope completion guidance", () => {
	for (const shell of ["bash", "zsh", "fish"]) {
		it(`distinguishes selected descendants from repository-wide cleanup in ${shell} completions`, () => {
			const fixture = createRepositoryFixture("agent-session-scope-completion-");
			try {
				writeConfig(fixture.checkout, "/unused");
				const bin = installFixtureCLI(fixture), completion = runCli(fixture.checkout, ["completion", shell]).stdout;
				const path = join(fixture.root, shell === "zsh" ? "_agent_session" : `completion.${shell}`);
				writeFileSync(path, completion);
				if (shell === "fish") writeFileSync(`${path}.alias`, completion.replaceAll("-c agent-session ", "-c as "));
				if (shell === "bash") {
					expect(completion).toContain("Recorded descendants");
					expect(completion).toContain("Repository-wide");
				}
				const script = shell === "fish" ? `
source "$COMPLETION"
source "$COMPLETION".alias
complete -C 'as task finish --all'
complete -C 'agent-session finish --all'
complete -C 'as task finish --branches'
complete -C 'agent-session task finish --branches'
complete -C 'as task activity rec'
complete -C 'agent-session task activity rec'
` : shell === "zsh" ? `
fpath=("$FIXTURE_ROOT" $fpath)
autoload -Uz compinit; compinit -D -i
_describe() { local name=$2; print -rl -- "\${(@P)name}"; }
words=(as task finish --all); CURRENT=4; _agent_session
words=(agent-session finish --all); CURRENT=3; _agent_session
words=(as task finish --branches); CURRENT=4; _agent_session
words=(agent-session task finish --branches); CURRENT=4; _agent_session
words=(as task activity rec); CURRENT=4; _agent_session
words=(agent-session task activity rec); CURRENT=4; _agent_session
` : `
source "$COMPLETION"
COMP_WORDS=(as task finish --all); COMP_CWORD=3; _agent_session; printf '%s\\n' "\${COMPREPLY[@]}"
COMP_WORDS=(agent-session finish --all); COMP_CWORD=2; _agent_session; printf '%s\\n' "\${COMPREPLY[@]}"
COMP_WORDS=(as task finish --branches); COMP_CWORD=3; _agent_session; printf '%s\\n' "\${COMPREPLY[@]}"
COMP_WORDS=(agent-session task finish --branches); COMP_CWORD=3; _agent_session; printf '%s\\n' "\${COMPREPLY[@]}"
COMP_WORDS=(as task activity rec); COMP_CWORD=3; _agent_session; printf '%s\\n' "\${COMPREPLY[@]}"
COMP_WORDS=(agent-session task activity rec); COMP_CWORD=3; _agent_session; printf '%s\\n' "\${COMPREPLY[@]}"
`;
				const result = spawnSync(shell, [shell === "fish" ? "--no-config" : shell === "zsh" ? "-f" : "--noprofile", "-c", script], {
					cwd: fixture.checkout, encoding: "utf8", env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, COMPLETION: path, FIXTURE_ROOT: fixture.root },
				});
				expect(result.status).toBe(0);
				if (shell === "bash") expect(result.stdout.trim()).toBe("--all\n--all\n--branches\n--branches\nreconcile\nreconcile");
				else {
					expect(result.stdout).toContain("Recorded descendants");
					expect(result.stdout).toContain("Repository-wide");
					expect(result.stdout).toContain("Branches used in selected worktree");
					expect(result.stdout).toContain("reconcile");
				}
			} finally { rmSync(fixture.root, { recursive: true, force: true }); }
		});
	}
});

describe("session-scoped recursive preview", () => {
	function setup() {
		const fixture = createRepositoryFixture("agent-session-tree-");
		writeConfig(fixture.checkout, createFakeAgent(fixture.root, join(fixture.root, "agent-log")));
		// Presentation and blocker tests need a real tree, not repeated CLI creation.
		// Keep createAt below for end-to-end ancestry and identity scenarios.
		const prepare = (slug: string, parent?: { sessionId: string }) => prepareFinishSession(fixture, slug, parent?.sessionId);
		const prepareLegacy = () => {
			const legacy = prepare("legacy");
			writeFileSync(sessionMetadataPath(fixture.checkout, "legacy"), JSON.stringify({
				...legacy, version: 1, sessionId: undefined, parentSessionId: undefined, branches: undefined,
			}));
			return legacy.worktreePath;
		};
		return { ...fixture, prepare, prepareLegacy };
	}

	function createAt(cwd: string, slug: string) {
		const result = runCli(cwd, [slug, "create", "--json"]);
		expect(result.status).toBe(0);
		return JSON.parse(result.stdout).session;
	}

	it("keeps recursive preview inspection read-only without fetch, pruning, native removal or saved approval state", () => {
		const fixture = setup();
		try {
			const parent = fixture.prepare("parent"), child = fixture.prepare("child", parent);
			const bin = join(fixture.root, "bin"), marker = join(fixture.root, "unexpected-effect"); mkdirSync(bin);
			const executable = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
			writeFileSync(join(bin, "git"), `#!/bin/sh\ncase "$1 $2" in fetch*|'worktree prune'|'worktree remove'|'branch -D'|'branch -d') touch ${tomlString(marker)}; exit 9 ;; esac\nexec ${tomlString(executable)} "$@"\n`, { mode: 0o755 });
			const env = { PATH: `${bin}:${process.env.PATH}` };
			for (const extra of [[], ["--delete-branches"], ["--json"]]) expect(runCli(fixture.checkout, ["parent", "finish", "--all", "--dry-run", ...extra], env).status).toBe(0);
			expect(existsSync(marker)).toBe(false);
			for (const path of ["operation.lock", "retirements"]) expect(existsSync(join(fixture.checkout, ".git/agent-session", path))).toBe(false);
			for (const session of [parent, child]) expect(existsSync(session.worktreePath)).toBe(true);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("keeps narrow recursive preview feedback bounded and never prompts for approval", () => {
		const fixture = setup();
		try {
			const parent = fixture.prepare("parent"), child = fixture.prepare("child", parent);
			const result = runFixtureOnTerminal(fixture, ["node", cliScript, "parent", "finish", "--all", "--dry-run", "--color=never"], "", "", { TERM: "xterm-256color", TEST_PTY_ROWS: "10", TEST_PTY_COLUMNS: "36" });
			expect(result.status).toBe(0); expect(result.answered).toBe(false);
			for (const word of ["Checking", "parent", "child", "Would remove", "Nothing changed"]) expect(result.output).toContain(word);
			expect([...result.output.matchAll(/\u001b\[(\d+)A/g)].every((match) => Number(match[1]) <= 8)).toBe(true);
			expect(result.output.includes("tree-v1.")).toBe(false); expect(existsSync(parent.worktreePath)).toBe(true); expect(existsSync(child.worktreePath)).toBe(true);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("redacts fatal recursive preview diagnostics while preserving original JSON failure evidence", () => {
		const fixture = setup();
		try {
			const parent = fixture.prepare("parent"), child = fixture.prepare("child", parent), preload = join(fixture.root, "preview-error.mjs");
			writeFileSync(preload, `import fs from 'node:fs'; import {syncBuiltinESMExports} from 'node:module';
const original = fs.readFileSync; fs.readFileSync = (file, ...args) => { if (String(file).endsWith('/agent-session/sessions/child.json')) throw new Error('Native tree evidence https://demo:secret@example.invalid/path'); return original(file, ...args); }; syncBuiltinESMExports();`);
			const env = { NODE_OPTIONS: `--import=${preload}` }, args = ["parent", "finish", "--all", "--dry-run", "--color=never"];
			const human = runCli(fixture.checkout, args, env), json = runCli(fixture.checkout, [...args, "--json"], env);
			expect(human.status).toBe(1); expect(json.status).toBe(1); expect((human.stdout + human.stderr).includes("secret")).toBe(false);
			expect(human.stderr).toContain("Native tree evidence https://[redacted]@example.invalid/path");
			expect(json.stdout + json.stderr).toContain("Native tree evidence https://demo:secret@example.invalid/path");
			expect(existsSync(parent.worktreePath)).toBe(true); expect(existsSync(child.worktreePath)).toBe(true);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("announces recursive preview inspection before blocked namespace discovery", async () => {
		const fixture = setup(), marker = join(fixture.root, "checking"), release = join(fixture.root, "release");
		try {
			const parent = fixture.prepare("parent");
			const bin = join(fixture.root, "bin"); mkdirSync(bin);
			const executable = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
			writeFileSync(join(bin, "git"), `#!/bin/sh\ncase "$*" in *'rev-parse --git-common-dir'*) touch ${tomlString(marker)}; while [ ! -f ${tomlString(release)} ]; do sleep 0.02; done ;; esac\nexec ${tomlString(executable)} "$@"\n`, { mode: 0o755 });
			const processChild = spawn("node", [cliScript, "parent", "finish", "--all", "--dry-run", "--color=never"], { cwd: fixture.checkout, env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, AGENT_SESSION_CONFIG: runtimeConfigPath(fixture.checkout) }, stdio: ["ignore", "pipe", "pipe"] });
			let stdout = "", stderr = ""; processChild.stdout.on("data", (data) => stdout += data); processChild.stderr.on("data", (data) => stderr += data);
			const closed = new Promise<number | null>((resolve) => processChild.once("close", resolve));
			try {
				const deadline = Date.now() + 15000; while (!existsSync(marker) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
				expect(existsSync(marker)).toBe(true); expect(stderr).toContain("Inspecting recursive cleanup preview"); expect(stdout).toBe("");
			} finally { writeFileSync(release, "continue\n"); expect(await closed).toBe(0); }
			expect(existsSync(parent.worktreePath)).toBe(true);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("explains shared recursive branch claims and keeps all proposed assets preserved", () => {
		const fixture = setup();
		try {
			const parent = fixture.prepare("parent"), child = fixture.prepare("child", parent), outside = fixture.prepare("outside");
			writeFileSync(sessionMetadataPath(fixture.checkout, "outside"), JSON.stringify({ ...outside, branches: [...outside.branches, parent.branches[0]] }));
			const args = ["parent", "finish", "--all", "--dry-run"];
			const human = runCli(fixture.checkout, args), verbose = runCli(fixture.checkout, [...args, "--verbose", "--color=never"]), json = runCli(fixture.checkout, [...args, "--json"]);
			expect(human.status).toBe(0); expect(human.stdout).toContain("Shared branch claims"); expect(human.stdout).toContain("0 proposed removals");
			expect(human.stdout.includes("Would remove")).toBe(false); expect(human.stdout.includes("outside")).toBe(false);
			for (const word of ["agent/parent", "outside", "parent"]) expect(verbose.stdout).toContain(word);
			expect(JSON.parse(json.stdout).receipt).toBe(undefined); expect(JSON.parse(json.stdout).sharedBranches[0].name).toBe("agent/parent");
			for (const session of [parent, child, outside]) expect(existsSync(session.worktreePath)).toBe(true);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("retains recursive artifact receipts and inspection-only branch deletion requests without disposing data", () => {
		const fixture = setup();
		try {
			const parent = fixture.prepare("parent"), child = fixture.prepare("child", parent);
			const config = JSON.parse(readFileSync(runtimeConfigPath(fixture.checkout), "utf8")); config.disposable_paths = [".cache"];
			writeFileSync(runtimeConfigPath(fixture.checkout), JSON.stringify(config)); writeFileSync(join(fixture.checkout, ".git/info/exclude"), ".cache/\n");
			mkdirSync(join(child.worktreePath, ".cache")); const artifact = join(child.worktreePath, ".cache/tasks.sqlite"); writeFileSync(artifact, "retain artifact\n");
			const args = ["parent", "finish", "--all", "--dry-run"];
			const human = runCli(fixture.checkout, [...args, "--verbose", "--color=never"]), json = runCli(fixture.checkout, [...args, "--json"]);
			expect(human.status).toBe(0); expect(human.stdout).toContain("2 proposed removals"); expect(human.stdout).toContain("Artifact scope: .cache");
			expect(JSON.parse(json.stdout).receipt.startsWith("tree-v1.")).toBe(true); expect(human.stdout.includes("tree-v1.")).toBe(false);
			const deletion = runCli(fixture.checkout, [...args, "--delete-branches"]), deletionJson = runCli(fixture.checkout, [...args, "--delete-branches", "--json"]);
			expect(deletion.status).toBe(0); expect(deletion.stdout).toContain("Branch deletion requested"); expect(deletion.stdout).toContain("no automated deletion receipt");
			expect(JSON.parse(deletionJson.stdout).executionSupported).toBe(false); expect(JSON.parse(deletionJson.stdout).receipt).toBe(undefined);
			expect(readFileSync(artifact, "utf8")).toBe("retain artifact\n");
			for (const branch of ["agent/parent", "agent/child"]) expect(git(fixture.checkout, "branch", "--list", branch)).toContain(branch);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("keeps recursive managed activity unresolved and all selected resources preserved", () => {
		const fixture = setup();
		try {
			const parent = fixture.prepare("parent"), child = fixture.prepare("child", parent);
			const record = sessionMetadataPath(fixture.checkout, "child");
			const activeOperations = [{ id: "tree-preview-activity", pid: process.pid, hostname: hostname(), startedAt: child.createdAt }];
			writeFileSync(record, JSON.stringify({ ...child, activeOperations }));
			const before = readFileSync(record, "utf8");
			const args = ["parent", "finish", "--all", "--dry-run"];
			const human = runCli(fixture.checkout, args), json = runCli(fixture.checkout, [...args, "--json"]);
			expect(human.status).toBe(0); expect(human.stdout).toContain("0 proposed removals"); expect(human.stdout).toContain("Managed work active");
			expect(JSON.parse(json.stdout).receipt).toBe(undefined); expect(readFileSync(record, "utf8")).toBe(before);
			expect(existsSync(parent.worktreePath)).toBe(true); expect(existsSync(child.worktreePath)).toBe(true);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("keeps unrelated unresolved ancestry out of the human tree but reports it in JSON", () => {
		const fixture = setup();
		try {
			const legacyPath = fixture.prepareLegacy();
			const record = sessionMetadataPath(fixture.checkout, "legacy");
			fixture.prepare("parent");
			const before = readFileSync(record, "utf8");
			const root = runCli(fixture.checkout, ["parent", "finish", "--all", "--dry-run"]);
			expect(root.status).toBe(0); expect(root.stdout).not.toContain("legacy");
			expect(root.stdout).toContain("1 proposed removal");
			const json = runCli(fixture.checkout, ["parent", "finish", "--all", "--dry-run", "--json"]);
			expect(json.status).toBe(0);
			const plan = JSON.parse(json.stdout);
			expect(plan.plans.map(({ slug }: { slug: string }) => slug)).toEqual(["parent"]);
			expect(plan.skipped).toContain("legacy: unknown ancestry; explicit reviewed ownership mapping required; preserved.");
			const self = runCli(fixture.checkout, ["legacy", "finish", "--all", "--dry-run"]);
			expect(self.status).toBe(0); expect(self.stdout).toContain("Would preserve"); expect(self.stdout).toContain("0 proposed removals");
			expect(self.stdout).toContain("Ownership needs review");
			expect(self.stdout.includes("No recorded resources")).toBe(false);
			expect(readFileSync(record, "utf8")).toBe(before); expect(existsSync(legacyPath)).toBe(true);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("supports recursive preview colour and verbose flags without changing JSON receipts or event envelopes", () => {
		const fixture = setup();
		try {
			const parent = fixture.prepare("parent"), child = fixture.prepare("child", parent);
			const args = ["parent", "finish", "--all", "--dry-run", "--color=always", "--verbose"];
			const human = runCli(fixture.checkout, args, { NO_COLOR: "1" }), json = runCli(fixture.checkout, [...args, "--json"], { NO_COLOR: "1" });
			expect(human.status).toBe(0); expect(human.stdout).toContain(child.worktreePath); expect(human.stdout).toContain("agent/child");
			expect(/\u001b\[[0-9;]*m/.test(human.stdout)).toBe(true); expect(/\u001b\[\d+A/.test(human.stdout)).toBe(false);
			expect(human.stdout.includes("tree-v1.")).toBe(false); expect(human.stderr).toContain("STARTED inspect-finish");
			expect(json.status).toBe(0); const value = JSON.parse(json.stdout);
			expect(value.mode).toBe("session-all"); expect(value.executionSupported).toBe(true); expect(value.receipt.startsWith("tree-v1.")).toBe(true);
			expect(value.plans.map((plan: {slug: string}) => plan.slug).join(",")).toBe("child,parent");
			expect(Object.keys(value).sort().join(",")).toBe("command,dryRun,executionSupported,keepBranch,mode,plans,receipt,remoteAssetsModified,resources,sessionId,sharedBranches,skipped,slug,version");
			expect((json.stdout + json.stderr).includes("\u001b")).toBe(false);
			expect(json.stderr.trim().split("\n").map((line) => JSON.parse(line)).every((event) => event.type === "progress" && event.command === "finish")).toBe(true);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("does not propose any recursive removal while a selected descendant is dirty", () => {
		const fixture = setup();
		try {
			const parent = fixture.prepare("parent"), child = fixture.prepare("child", parent);
			writeFileSync(join(child.worktreePath, "unfinished.txt"), "retain work\n");
			for (const disposition of [[], ["--delete-branches"]]) {
				const args = ["parent", "finish", "--all", "--dry-run", ...disposition];
				const human = runCli(fixture.checkout, args), json = runCli(fixture.checkout, [...args, "--json"]);
				expect(human.status).toBe(0);
				for (const word of ["Would preserve", "Uncommitted changes", "Recursive scope blocked", "0 proposed removals", "Nothing changed"]) expect(human.stdout).toContain(word);
				expect(human.stdout.includes("Would remove")).toBe(false); expect(human.stdout.includes("unfinished.txt")).toBe(false);
				expect(JSON.parse(json.stdout).executionSupported).toBe(false); expect(JSON.parse(json.stdout).receipt).toBe(undefined);
			}
			expect(readFileSync(join(child.worktreePath, "unfinished.txt"), "utf8")).toBe("retain work\n"); expect(existsSync(parent.worktreePath)).toBe(true);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("shows scoped recursive preview as a read-only proposal table in descendants-first order", () => {
		const fixture = setup();
		try {
			const parent = fixture.prepare("parent"), child = fixture.prepare("child", parent), unrelated = fixture.prepare("unrelated");
			const sessions = [parent, child, unrelated];
			const records = sessions.map((session) => [session.slug, readFileSync(sessionMetadataPath(fixture.checkout, session.slug), "utf8")]);
			const refs = git(fixture.checkout, "for-each-ref", "--format=%(refname):%(objectname)");
			const result = runCli(fixture.checkout, ["parent", "finish", "--all", "--dry-run"]);
			expect(result.status).toBe(0);
			for (const session of sessions) expect(existsSync(session.worktreePath)).toBe(true);
			for (const [slug, content] of records) expect(readFileSync(sessionMetadataPath(fixture.checkout, slug), "utf8")).toBe(content);
			expect(git(fixture.checkout, "for-each-ref", "--format=%(refname):%(objectname)")).toBe(refs);
			for (const word of ["SESSION", "PLAN", "Would remove", "Nothing changed"]) expect(result.stdout).toContain(word);
			expect(result.stdout.search(/^child\s+/m)).toBeGreaterThanOrEqual(0);
			expect(result.stdout.search(/^parent\s+/m)).toBeGreaterThan(result.stdout.search(/^child\s+/m));
			for (const word of ["unrelated", "tree-v1.", "Apply:"]) expect(result.stdout.includes(word)).toBe(false);
			for (const phase of ["STARTED", "COMPLETED"]) expect(result.stderr.includes(phase)).toBe(false);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("previews recorded descendants before their parent, excluding unrelated sessions without changing resources", () => {
		const fixture = setup();
		try {
			const parent = createAt(fixture.checkout, "parent");
			const child = createAt(parent.worktreePath, "child");
			const grandchild = createAt(child.worktreePath, "grandchild");
			const unrelated = createAt(fixture.checkout, "unrelated");
			expect(typeof parent.sessionId).toBe("string");
			expect(parent.parentSessionId).toBe(null);
			expect(child.parentSessionId).toBe(parent.sessionId);
			expect(grandchild.parentSessionId).toBe(child.sessionId);
			expect(unrelated.parentSessionId).toBe(null);
			const result = runCli(fixture.checkout, ["parent", "finish", "--all", "--dry-run", "--json"]);
			expect(result.status).toBe(0);
			const preview = JSON.parse(result.stdout);
			expect(preview.mode).toBe("session-all");
			expect(preview.sessionId).toBe(parent.sessionId);
			expect(preview.keepBranch).toBe(true);
			expect(preview.executionSupported).toBe(true);
			expect(preview.receipt.startsWith("tree-v1.")).toBe(true);
			const deletion = runCli(fixture.checkout, ["parent", "finish", "--all", "--delete-branches", "--dry-run", "--json"]);
			expect(deletion.status).toBe(0);
			expect(JSON.parse(deletion.stdout).executionSupported).toBe(false);
			expect(JSON.parse(deletion.stdout).receipt).toBe(undefined);
			expect(preview.plans.map((plan: { slug: string }) => plan.slug).join(",")).toBe("grandchild,child,parent");
			for (const session of [parent, child, grandchild, unrelated]) {
				expect(existsSync(session.worktreePath)).toBe(true);
			}
			const global = runCli(fixture.checkout, ["finish", "--all", "--dry-run", "--json"]);
			expect(global.status).toBe(0);
			expect(JSON.parse(global.stdout).plans.length).toBe(4);
			const apply = runCli(fixture.checkout, ["parent", "finish", "--all", "--delete-branches", "--yes"]);
			expect(apply.status).toBe(64);
			expect(apply.stderr).toContain("requires --keep-branch");
			expect(existsSync(child.worktreePath)).toBe(true);
			const force = runCli(fixture.checkout, ["parent", "finish", "--all", "--force", "--dry-run"]);
			expect(force.status).toBe(64);
			expect(force.stderr).toContain("does not accept --force");
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("explains the preview scope in text, help and session completions", () => {
		const fixture = setup();
		try {
			const parent = fixture.prepare("parent");
			const child = fixture.prepare("child", parent);
			const preview = runCli(fixture.checkout, ["parent", "finish", "--all", "--dry-run"]);
			expect(preview.status).toBe(0);
			expect(preview.stdout).toContain("Would remove");
			expect(preview.stdout).toContain("Nothing changed");
			const verbose = runCli(fixture.checkout, ["parent", "finish", "--all", "--dry-run", "--verbose", "--color=never"]);
			expect(verbose.stdout).toContain(child.worktreePath);
			expect(verbose.stdout).toContain("agent/child");
			expect(preview.stdout.includes("Apply:")).toBe(false);
			const options = runCli(fixture.checkout, ["__complete", "options:finish"]);
			expect(options.stdout.split("\n").includes("--all")).toBe(true);
			const help = runCli(fixture.checkout, []);
			expect(help.stderr).toContain("recorded descendants");
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("refuses duplicate identities, cycles and incomplete identity records without changing bindings", () => {
		const fixture = setup();
		try {
			const parent = fixture.prepare("parent");
			const child = fixture.prepare("child", parent);
			const store = join(fixture.checkout, ".git", "agent-session", "sessions");
			for (const change of [
				{ ...child, sessionId: parent.sessionId, parentSessionId: null },
				{ ...child, sessionId: undefined },
				{ ...child, parentSessionId: undefined },
				{ ...child, sessionId: "not-a-session-id" },
			]) {
				writeFileSync(join(store, "child.json"), JSON.stringify(change));
				const preview = runCli(fixture.checkout, ["parent", "finish", "--all", "--dry-run", "--json"]);
				expect(preview.status).toBe(1);
				expect(preview.stdout).toBe("");
				expect(existsSync(child.worktreePath)).toBe(true);
			}
			writeFileSync(join(store, "child.json"), JSON.stringify(child));
			writeFileSync(join(store, "parent.json"), JSON.stringify({ ...parent, parentSessionId: child.sessionId }));
			const cycle = runCli(fixture.checkout, ["parent", "finish", "--all", "--dry-run", "--json"]);
			expect(cycle.status).toBe(1);
			expect(cycle.stderr).toContain("Cyclic session ownership");
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("reports legacy ancestry as unresolved and refuses to guess parentage on creation", () => {
		const fixture = setup();
		try {
			const legacyPath = fixture.prepareLegacy();
			fixture.prepare("new-root");
			const preview = runCli(fixture.checkout, ["new-root", "finish", "--all", "--dry-run", "--json"]);
			expect(preview.status).toBe(0);
			expect(JSON.parse(preview.stdout).skipped.join("\n")).toContain("legacy: unknown ancestry");
			const legacy = runCli(fixture.checkout, ["legacy", "finish", "--all", "--dry-run", "--json"]);
			expect(legacy.status).toBe(0);
			expect(JSON.parse(legacy.stdout).plans.length).toBe(0);
			const creation = runCli(legacyPath, ["child", "create", "--json"]);
			expect(creation.status).toBe(1);
			expect(creation.stderr).toContain("unknown ancestry");
			expect(existsSync(join(fixture.worktrees, "child"))).toBe(false);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("does not adopt descendants of a previous incarnation when a slug is reused", () => {
		const fixture = setup();
		try {
			const oldParent = createAt(fixture.checkout, "parent");
			const child = createAt(oldParent.worktreePath, "child");
			git(fixture.checkout, "worktree", "remove", oldParent.worktreePath);
			git(fixture.checkout, "branch", "-D", "agent/parent");
			rmSync(join(fixture.checkout, ".git", "agent-session", "sessions", "parent.json"));
			const parent = createAt(fixture.checkout, "parent");
			expect(parent.sessionId === oldParent.sessionId).toBe(false);
			const result = runCli(fixture.checkout, ["parent", "finish", "--all", "--dry-run", "--json"]);
			expect(result.status).toBe(0);
			const preview = JSON.parse(result.stdout);
			expect(preview.plans.map((plan: { slug: string }) => plan.slug).join(",")).toBe("parent");
			expect(preview.skipped.join("\n")).toContain("child: unresolved parent");
			expect(existsSync(child.worktreePath)).toBe(true);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});
});

describe("cheap inventory and exact resource inspection", () => {
	it("lists metadata and inspects only the requested checkout", () => {
		const fixture = createRepositoryFixture();
		try {
			const { worktree } = startManagedSession(fixture, "selected");
			expect(runCli(fixture.checkout, ["unrelated", "create"]).status).toBe(0);
			const bin = join(fixture.root, "guard-bin");
			mkdirSync(bin);
			const realGit = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
			const calls = join(fixture.root, "git-calls");
			writeFileSync(join(bin, "git"), `#!/bin/sh\nprintf '%s %s\\n' "$PWD" "$*" >> ${tomlString(calls)}\ncase "$PWD" in */unrelated) echo 'unrelated inspection blocked' >&2; exit 97;; esac\nexec ${tomlString(realGit)} "$@"\n`);
			chmodSync(join(bin, "git"), 0o755);
			const env = { PATH: `${bin}:${process.env.PATH}` };
			const inventory = runCli(fixture.checkout, ["list", "--json"], env);
			expect(inventory.status).toBe(0);
			expect(JSON.parse(inventory.stdout).sessions.length).toBe(2);
			expect(readFileSync(calls, "utf8").includes("status --porcelain")).toBe(false);
			const exact = runCli(fixture.checkout, ["list", "--inspect", "--worktree", worktree, "--json"], env);
			expect(exact.status).toBe(0);
			const result = JSON.parse(exact.stdout);
			expect(result.resourceState).toBe("present");
			expect(result.sessions.length).toBe(1);
			expect(result.sessions[0].slug).toBe("selected");
			const trace = readFileSync(calls, "utf8");
			expect(trace.includes(`${fixture.worktrees}/unrelated `)).toBe(false);
			expect(trace.split("\n").filter(line => line.startsWith(`${realpathSync(worktree)} rev-parse `))).toEqual([
				`${realpathSync(worktree)} rev-parse --show-toplevel --path-format=absolute --git-common-dir --symbolic-full-name HEAD`,
			]);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("refuses a replacement repository even with the expected branch and a stale registration", () => {
		const fixture = createRepositoryFixture();
		try {
			writeConfig(fixture.checkout, "true");
			const { worktreePath, branch } = prepareFinishSession(fixture, "replaced");
			rmSync(worktreePath, { recursive: true });
			git(fixture.checkout, "clone", fixture.seed, worktreePath);
			git(worktreePath, "checkout", "-b", branch);
			for (const detached of [false, true]) {
				if (detached) git(worktreePath, "checkout", "--detach");
				const result = runCli(fixture.checkout, ["list", "--inspect", "--worktree", worktreePath, "--json"]);
				expect(result.status).toBe(0);
				const inspection = JSON.parse(result.stdout);
				expect(inspection.resourceState).toBe("unknown");
				expect(inspection.problem).toContain("native checkout identity do not agree");
				expect(inspection.sessions).toEqual([]);
			}
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("distinguishes stale registration and metadata from confirmed absence without repair", () => {
		const fixture = createRepositoryFixture();
		try {
			const { worktree } = startManagedSession(fixture, "missing");
			const metadata = sessionMetadataPath(fixture.checkout, "missing");
			const saved = readFileSync(metadata, "utf8");
			writeFileSync(metadata, "{malformed");
			const malformed = runCli(fixture.checkout, ["list", "--inspect", "--worktree", worktree, "--json"]);
			expect(malformed.status).toBe(0);
			expect(JSON.parse(malformed.stdout).resourceState).toBe("unknown");
			const inventory = runCli(fixture.checkout, ["list", "--json"]);
			expect(inventory.status).toBe(1);
			expect(inventory.stdout).toBe("");
			writeFileSync(metadata, saved);
			rmSync(worktree, { recursive: true });
			const inspect = () => runCli(fixture.checkout, ["list", "--inspect", "--worktree", worktree, "--json"]);
			const stale = inspect();
			expect(stale.status).toBe(0);
			expect(JSON.parse(stale.stdout).resourceState).toBe("inconsistent");
			expect(JSON.parse(stale.stdout).evidence.registered).toBe(true);
			expect(readFileSync(metadata, "utf8")).toBe(saved);
			git(fixture.checkout, "worktree", "prune");
			expect(JSON.parse(inspect().stdout).resourceState).toBe("inconsistent");
			rmSync(metadata);
			const absent = inspect();
			expect(absent.status).toBe(0);
			expect(JSON.parse(absent.stdout).resourceState).toBe("absent");
			expect(git(fixture.checkout, "branch", "--list", "agent/missing")).toContain("agent/missing");
			symlinkSync(join(fixture.root, "nonexistent"), metadata);
			expect(JSON.parse(inspect().stdout).resourceState).toBe("unknown");
			expect(lstatSync(metadata).isSymbolicLink()).toBe(true);
			rmSync(metadata);
			symlinkSync(join(fixture.root, "nonexistent"), worktree);
			expect(JSON.parse(inspect().stdout).resourceState).toBe("unknown");
			expect(lstatSync(worktree).isSymbolicLink()).toBe(true);
			const outside = runCli(fixture.checkout, ["list", "--inspect", "--worktree", fixture.seed, "--json"]);
			expect(JSON.parse(outside.stdout).resourceState).toBe("unknown");
			// Keep the scoped dispatch boundary here; the parser suite covers the option matrix.
			expect(runCli(fixture.checkout, ["missing", "list", "--inspect", "--worktree", worktree]).status).toBe(64);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});
});

function backdateSession(fixture: ReturnType<typeof createRepositoryFixture>, slug: string): void {
	const old = new Date("2000-01-01T00:00:00Z");
	const path = sessionMetadataPath(fixture.checkout, slug);
	const metadata = JSON.parse(readFileSync(path, "utf8"));
	metadata.createdAt = old.toISOString();
	metadata.lastWorkAt = old.toISOString();
	writeFileSync(path, JSON.stringify(metadata));
	const worktree = join(realpathSync(fixture.worktrees), slug);
	for (const log of [git(worktree, "rev-parse", "--git-path", "logs/HEAD"), join(fixture.checkout, ".git", "logs", "refs", "heads", "agent", slug)]) {
		writeFileSync(log, readFileSync(log, "utf8").replace(/ \d+ [+-]\d{4}(?=\t|\n|$)/g, " 946684800 +0000"));
	}
	for (const file of git(worktree, "ls-files").split("\n")) utimesSync(join(worktree, file), old, old);
}

function createLocalLinkFixture() {
	const fixture = createRepositoryFixture("agent-local-link-");
	const links = [".envrc.local", ".workon-assistant", "devenv.local.nix", "devenv.local.yaml"];
	writeFileSync(join(fixture.seed, ".gitignore"), `.worktrees/\n.cache/\n.nested\n.pre-commit-config.yaml\n${links.join("\n")}\n`);
	git(fixture.seed, "add", ".gitignore");
	git(fixture.seed, "-c", "commit.gpgsign=false", "commit", "-m", "Ignore local settings");
	git(fixture.seed, "push", "origin", "master");
	git(fixture.checkout, "pull", "--ff-only");
	for (const link of links) writeFileSync(join(fixture.checkout, link), `preserve ${link}\n`);
	const agent = createFakeAgent(fixture.root, join(fixture.root, "agent-log"));
	writeConfig(fixture.checkout, agent, [], ".worktrees", links);
	return { ...fixture, links, agent };
}

function createDevenvDefaultsFixture() {
	const fixture = createLocalLinkFixture();
	const defaults = JSON.parse(readFileSync(process.env.AGENT_SESSION_CONFIG!, "utf8"));
	const hookTarget = defaults.generated_links?.[".pre-commit-config.yaml"] ?? process.env.GENERATED_HOOK_TEST_TARGET ?? readlinkSync(resolve(".pre-commit-config.yaml"));
	writeFileSync(join(fixture.seed, ".gitignore"), readFileSync(join(fixture.seed, ".gitignore"), "utf8") + "\n.devenv/\n.pi/npm/\n");
	git(fixture.seed, "add", ".gitignore");
	git(fixture.seed, "-c", "commit.gpgsign=false", "commit", "-m", "Ignore generated integration state");
	git(fixture.seed, "push", "origin", "master"); git(fixture.checkout, "pull", "--ff-only");
	writeConfig(fixture.checkout, fixture.agent, [], ".worktrees", fixture.links, defaults.disposable_paths, defaults.generated_links);
	return { ...fixture, defaults, hookTarget };
}

function prepareDefaultArtifacts(fixture: ReturnType<typeof createDevenvDefaultsFixture>, slug: string) {
	const created = runCli(fixture.checkout, [slug, "create"]);
	if (created.status !== 0) throw new Error(created.stderr);
	backdateSession(fixture, slug);
	const worktree = join(fixture.worktrees, slug);
	mkdirSync(join(worktree, ".devenv"));
	writeFileSync(join(worktree, ".devenv", "tasks.sqlite"), "task database approved as scratch state\n");
	writeFileSync(join(worktree, ".devenv", "diagnostics.log"), "default whole-subtree authority\n");
	symlinkSync(fixture.hookTarget, join(worktree, ".pre-commit-config.yaml"));
	return worktree;
}

describe("devenv retirement defaults", () => {
	it("retires default scratch state and the verified generated hook through both guarded paths", () => {
		const fixture = createDevenvDefaultsFixture();
		try {
			expect(fixture.defaults.disposable_paths.includes(".devenv")).toBe(true);
			expect(fixture.defaults.generated_links[".pre-commit-config.yaml"]).toBe(fixture.hookTarget);
			const targetBefore = lstatSync(fixture.hookTarget).ino;
			for (const slug of ["default-single", "default-batch"]) prepareDefaultArtifacts(fixture, slug);
			const single = JSON.parse(runCli(fixture.checkout, ["default-single", "finish", "--keep-branch", "--dry-run", "--json"]).stdout).plan;
			expect(single.ignoredData.safe).toBe(true);
			expect(single.ignoredData.generatedLinks[0].state).toBe("verified");
			expect(single.ignoredData.approvedArtifacts.includes(".devenv")).toBe(true);
			expect(single.ignoredData.ignoredPaths.find((entry: { path: string }) => entry.path === ".pre-commit-config.yaml").classification).toBe("generated-link");
			const args = ["batch", "finish", "--inactive-for", "7d", "--exclude", "default-single"];
			const batch = JSON.parse(runCli(fixture.checkout, [...args, "--dry-run", "--json"]).stdout);
			expect(batch.resources.find((resource: { slug: string }) => resource.slug === "default-batch").reason).toBe("eligible");
			expect(runCli(fixture.checkout, ["default-single", "finish", "--keep-branch", "--expected", single.receipt, "--yes"]).status).toBe(0);
			expect(runCli(fixture.checkout, [...args, "--expected", batch.receipt, "--yes", "--json"]).status).toBe(0);
			for (const slug of ["default-single", "default-batch"]) {
				expect(existsSync(join(fixture.worktrees, slug))).toBe(false);
				expect(git(fixture.checkout, "branch", "--list", `agent/${slug}`)).toContain(`agent/${slug}`);
			}
			expect(lstatSync(fixture.hookTarget).ino).toBe(targetBefore);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	}, 120000);

	for (const replacement of ["regular-file", "unrelated-store-link"]) {
		it(`refuses a ${replacement} hook replacement even in a fresh preview`, () => {
			const fixture = createDevenvDefaultsFixture();
			try {
				const worktree = prepareDefaultArtifacts(fixture, "replacement");
				const args = ["replacement", "finish", "--keep-branch"];
				const inspect = () => JSON.parse(runCli(fixture.checkout, [...args, "--dry-run", "--json"]).stdout).plan;
				const initial = inspect(); expect(initial.ignoredData.safe).toBe(true);
				const hook = join(worktree, ".pre-commit-config.yaml"); rmSync(hook);
				if (replacement === "regular-file") writeFileSync(hook, "retain handwritten hook configuration\n");
				else symlinkSync("/nix/store/00000000000000000000000000000000-unrelated-config", hook);
				const changed = inspect();
				expect(changed.ignoredData.safe).toBe(false);
				expect(changed.ignoredData.generatedLinks[0].state).toBe("mismatch");
				expect(runCli(fixture.checkout, [...args, "--expected", initial.receipt, "--yes"]).status).toBe(1);
				const batch = JSON.parse(runCli(fixture.checkout, ["batch", "finish", "--inactive-for", "7d", "--dry-run", "--json"]).stdout);
				expect(batch.resources[0].reason).toBe("ignored-local-data");
				if (replacement === "regular-file") expect(readFileSync(hook, "utf8")).toBe("retain handwritten hook configuration\n");
				else expect(readlinkSync(hook)).toContain("unrelated-config");
			} finally { rmSync(fixture.root, { recursive: true, force: true }); }
		}, 60000);
	}

	it("leaves Pi installation state outside the defaults", () => {
		const fixture = createDevenvDefaultsFixture();
		try {
			const worktree = prepareDefaultArtifacts(fixture, "pi-retained");
			const args = ["pi-retained", "finish", "--keep-branch"];
			const initial = JSON.parse(runCli(fixture.checkout, [...args, "--dry-run", "--json"]).stdout).plan;
			expect(initial.ignoredData.safe).toBe(true);
			mkdirSync(join(worktree, ".pi", "npm"), { recursive: true });
			const data = join(worktree, ".pi", "npm", "package.json"); writeFileSync(data, "retain project-specific packages\n");
			const changed = JSON.parse(runCli(fixture.checkout, [...args, "--dry-run", "--json"]).stdout).plan;
			expect(changed.ignoredData.safe).toBe(false);
			expect(changed.ignoredData.unapprovedPaths.some((path: string) => path === ".pi" || path.startsWith(".pi/"))).toBe(true);
			expect(runCli(fixture.checkout, [...args, "--expected", initial.receipt, "--yes"]).status).toBe(1);
			expect(readFileSync(data, "utf8")).toBe("retain project-specific packages\n");
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("honours explicit retention of both default scopes", () => {
		const fixture = createDevenvDefaultsFixture();
		try {
			const worktree = prepareDefaultArtifacts(fixture, "retain-defaults");
			const args = ["retain-defaults", "finish", "--keep-branch"];
			const initial = JSON.parse(runCli(fixture.checkout, [...args, "--dry-run", "--json"]).stdout).plan;
			expect(initial.ignoredData.safe).toBe(true);
			writeConfig(fixture.checkout, fixture.agent, [], ".worktrees", fixture.links, [], {});
			const retained = JSON.parse(runCli(fixture.checkout, [...args, "--dry-run", "--json"]).stdout).plan;
			expect(retained.ignoredData.safe).toBe(false);
			expect(retained.ignoredData.unapprovedPaths.includes(".devenv")).toBe(true);
			expect(retained.ignoredData.unapprovedPaths.includes(".pre-commit-config.yaml")).toBe(true);
			expect(runCli(fixture.checkout, [...args, "--expected", initial.receipt, "--yes"]).status).toBe(1);
			expect(existsSync(join(worktree, ".devenv", "diagnostics.log"))).toBe(true);
			expect(readlinkSync(join(worktree, ".pre-commit-config.yaml"))).toBe(fixture.hookTarget);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("rejects malformed generated-link declarations before creating resources", () => {
		const fixture = createDevenvDefaultsFixture();
		try {
			const path = runtimeConfigPath(fixture.checkout), original = JSON.parse(readFileSync(path, "utf8"));
			for (const generated of [null, [], "not-a-map", { ".git": fixture.hookTarget }, { ".pre-commit-config.yaml": "relative-target" }, { "../escape": fixture.hookTarget }]) {
				writeFileSync(path, JSON.stringify({ ...original, generated_links: generated }));
				expect(runCli(fixture.checkout, ["invalid-generated", "create"]).status === 0).toBe(false);
			}
			expect(existsSync(join(fixture.worktrees, "invalid-generated"))).toBe(false);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	for (const mode of ["single", "batch"]) {
		it(`binds the generated hook target into ${mode} approval`, () => {
			const fixture = createDevenvDefaultsFixture();
			try {
				const worktree = prepareDefaultArtifacts(fixture, "new-generator");
				const args = mode === "single" ? ["new-generator", "finish", "--keep-branch"] : ["batch", "finish", "--inactive-for", "7d"];
				const inspect = () => JSON.parse(runCli(fixture.checkout, [...args, "--dry-run", "--json"]).stdout);
				const before = inspect(), receipt = mode === "single" ? before.plan.receipt : before.receipt;
				expect((mode === "single" ? before.plan : before.resources[0]).ignoredData.safe).toBe(true);
				const target = "/nix/store/00000000000000000000000000000000-new-project-hook-config";
				writeConfig(fixture.checkout, fixture.agent, [], ".worktrees", fixture.links, fixture.defaults.disposable_paths, { ".pre-commit-config.yaml": target });
				const hook = join(worktree, ".pre-commit-config.yaml"); rmSync(hook); symlinkSync(target, hook);
				const after = inspect(); expect((mode === "single" ? after.plan : after.resources[0]).ignoredData.safe).toBe(true);
				expect(runCli(fixture.checkout, [...args, "--expected", receipt, "--yes", ...(mode === "batch" ? ["--json"] : [])]).status === 0).toBe(false);
				expect(readlinkSync(hook)).toBe(target);
			} finally { rmSync(fixture.root, { recursive: true, force: true }); }
		}, 60000);

		it(`invalidates ${mode} approval when default scratch metadata changes`, () => {
			const fixture = createDevenvDefaultsFixture();
			try {
				const worktree = prepareDefaultArtifacts(fixture, "changed-default");
				const args = mode === "single" ? ["changed-default", "finish", "--keep-branch"] : ["batch", "finish", "--inactive-for", "7d"];
				const result = JSON.parse(runCli(fixture.checkout, [...args, "--dry-run", "--json"]).stdout);
				const inspection = mode === "single" ? result.plan.ignoredData : result.resources[0].ignoredData;
				expect(inspection.safe).toBe(true);
				const receipt = mode === "single" ? result.plan.receipt : result.receipt;
				const database = join(worktree, ".devenv", "tasks.sqlite"), before = lstatSync(database).mtime;
				writeFileSync(database, "changed while retaining the old mtime\n"); utimesSync(database, before, before);
				expect(runCli(fixture.checkout, [...args, "--expected", receipt, "--yes", ...(mode === "batch" ? ["--json"] : [])]).status).toBe(1);
				expect(readFileSync(database, "utf8")).toBe("changed while retaining the old mtime\n");
			} finally { rmSync(fixture.root, { recursive: true, force: true }); }
		}, 60000);
	}
});

describe("verified local-link retirement", () => {
	it("retires clean linked worktrees through both guarded paths without touching targets", () => {
		const fixture = createLocalLinkFixture();
		try {
			for (const slug of ["single", "batched"]) {
				expect(runCli(fixture.checkout, [slug, "create"]).status).toBe(0);
				backdateSession(fixture, slug);
			}
			const single = runCli(fixture.checkout, ["single", "finish", "--keep-branch", "--dry-run", "--json"]);
			expect(single.status).toBe(0);
			const plan = JSON.parse(single.stdout).plan;
			expect(plan.ignoredData.safe).toBe(true);
			expect(plan.ignoredData.configuredLinks.length).toBe(4);
			const batchArgs = ["batch", "finish", "--inactive-for", "7d", "--exclude", "single"];
			const preview = runCli(fixture.checkout, [...batchArgs, "--dry-run", "--json"]);
			expect(preview.status).toBe(0);
			const batch = JSON.parse(preview.stdout);
			expect(batch.resources.find((r: { slug: string }) => r.slug === "batched").reason).toBe("eligible");
			// Changing primary settings is not changing the workspace link. Targets
			// are neither followed for the receipt nor removed during retirement.
			for (const link of fixture.links) writeFileSync(join(fixture.checkout, link), `retain latest ${link}\n`);
			expect(runCli(fixture.checkout, ["single", "finish", "--keep-branch", "--expected", plan.receipt, "--yes"]).status).toBe(0);
			expect(runCli(fixture.checkout, [...batchArgs, "--expected", batch.receipt, "--yes", "--json"]).status).toBe(0);
			for (const slug of ["single", "batched"]) {
				expect(existsSync(join(fixture.worktrees, slug))).toBe(false);
				expect(git(fixture.checkout, "branch", "--list", `agent/${slug}`)).toContain(`agent/${slug}`);
			}
			for (const link of fixture.links) expect(readFileSync(join(fixture.checkout, link), "utf8")).toBe(`retain latest ${link}\n`);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	}, 60000);

	for (const mode of ["single", "batch"]) {
		it(`invalidates ${mode} receipts for changed links, including restored destinations`, () => {
			const fixture = createLocalLinkFixture();
			try {
				expect(runCli(fixture.checkout, ["changed", "create"]).status).toBe(0);
				backdateSession(fixture, "changed");
				const command = mode === "single" ? ["changed", "finish", "--keep-branch"] : ["batch", "finish", "--inactive-for", "7d"];
				const preview = JSON.parse(runCli(fixture.checkout, [...command, "--dry-run", "--json"]).stdout);
				if (mode === "batch") expect(preview.resources[0].reason).toBe("eligible");
				const receipt = mode === "single" ? preview.plan.receipt : preview.receipt;
				const apply = () => runCli(fixture.checkout, [...command, "--expected", receipt, "--yes", ...(mode === "batch" ? ["--json"] : [])]);
				const link = join(fixture.worktrees, "changed", fixture.links[0]!);
				const expected = readlinkSync(link);
				const foreign = join(fixture.root, "foreign-settings");
				writeFileSync(foreign, "do not touch\n");
				rmSync(link); symlinkSync(foreign, link);
				expect(apply().status).toBe(1);
				expect(readlinkSync(link)).toBe(foreign);
				rmSync(link); symlinkSync(expected, link);
				expect(apply().status).toBe(1);
				expect(existsSync(join(fixture.worktrees, "changed"))).toBe(true);
				expect(readFileSync(foreign, "utf8")).toBe("do not touch\n");
				for (const name of fixture.links) expect(readFileSync(join(fixture.checkout, name), "utf8")).toBe(`preserve ${name}\n`);
			} finally { rmSync(fixture.root, { recursive: true, force: true }); }
		}, 60000);

		it(`refuses ignored data appearing after a ${mode} preview`, () => {
			const fixture = createLocalLinkFixture();
			try {
				expect(runCli(fixture.checkout, ["new-data", "create"]).status).toBe(0);
				backdateSession(fixture, "new-data");
				const command = mode === "single" ? ["new-data", "finish", "--keep-branch"] : ["batch", "finish", "--inactive-for", "7d"];
				const preview = JSON.parse(runCli(fixture.checkout, [...command, "--dry-run", "--json"]).stdout);
				if (mode === "batch") expect(preview.resources[0].reason).toBe("eligible");
				const receipt = mode === "single" ? preview.plan.receipt : preview.receipt;
				const cache = join(fixture.worktrees, "new-data", ".cache"); mkdirSync(cache);
				writeFileSync(join(cache, "runtime.sqlite"), "preserve new evidence\n");
				expect(runCli(fixture.checkout, [...command, "--expected", receipt, "--yes", ...(mode === "batch" ? ["--json"] : [])]).status).toBe(1);
				expect(readFileSync(join(cache, "runtime.sqlite"), "utf8")).toBe("preserve new evidence\n");
			} finally { rmSync(fixture.root, { recursive: true, force: true }); }
		}, 60000);
	}

	it("refuses unapproved ignored data in both non-forced paths, including direct single finish", () => {
		const fixture = createLocalLinkFixture();
		try {
			expect(runCli(fixture.checkout, ["unknown", "create"]).status).toBe(0);
			backdateSession(fixture, "unknown");
			const cache = join(fixture.worktrees, "unknown", ".cache"); mkdirSync(cache);
			writeFileSync(join(cache, "evidence.sqlite"), "retain runtime evidence\n");
			const preview = JSON.parse(runCli(fixture.checkout, ["unknown", "finish", "--keep-branch", "--dry-run", "--json"]).stdout);
			expect(preview.plan.ignoredData.safe).toBe(false);
			expect(runCli(fixture.checkout, ["unknown", "finish", "--keep-branch", "--yes"]).status).toBe(1);
			const batch = JSON.parse(runCli(fixture.checkout, ["batch", "finish", "--inactive-for", "7d", "--dry-run", "--json"]).stdout);
			expect(batch.resources[0].reason).toBe("ignored-local-data");
			expect(readFileSync(join(cache, "evidence.sqlite"), "utf8")).toBe("retain runtime evidence\n");
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	}, 60000);

	it("handles ignored containers of nested known links without following directory targets", () => {
		const fixture = createLocalLinkFixture();
		try {
			const target = join(fixture.checkout, ".nested", "settings"); mkdirSync(target, { recursive: true });
			writeFileSync(join(target, "important"), "primary directory target\n");
			writeConfig(fixture.checkout, fixture.agent, [], ".worktrees", [...fixture.links, ".nested/settings"]);
			for (const slug of ["nested-single", "nested-batch"]) {
				expect(runCli(fixture.checkout, [slug, "create"]).status).toBe(0);
				backdateSession(fixture, slug);
			}
			const plan = JSON.parse(runCli(fixture.checkout, ["nested-single", "finish", "--keep-branch", "--dry-run", "--json"]).stdout).plan;
			expect(plan.ignoredData.safe).toBe(true);
			expect(plan.ignoredData.configuredLinks.length).toBe(5);
			expect(runCli(fixture.checkout, ["nested-single", "finish", "--keep-branch", "--expected", plan.receipt, "--yes"]).status).toBe(0);
			const common = ["batch", "finish", "--inactive-for", "7d"];
			const preview = JSON.parse(runCli(fixture.checkout, [...common, "--dry-run", "--json"]).stdout);
			expect(preview.resources[0].reason).toBe("eligible");
			expect(runCli(fixture.checkout, [...common, "--expected", preview.receipt, "--yes", "--json"]).status).toBe(0);
			expect(readFileSync(join(target, "important"), "utf8")).toBe("primary directory target\n");
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	}, 60000);

	it("refuses ordinary-file replacements and unconfigured symlinks instead of trusting names", () => {
		const fixture = createLocalLinkFixture();
		try {
			expect(runCli(fixture.checkout, ["unsafe", "create"]).status).toBe(0);
			const worktree = join(fixture.worktrees, "unsafe");
			const path = join(worktree, fixture.links[0]!);
			rmSync(path); writeFileSync(path, "authored replacement\n");
			const inspect = () => JSON.parse(runCli(fixture.checkout, ["unsafe", "finish", "--keep-branch", "--dry-run", "--json"]).stdout).plan;
			expect(inspect().ignoredData.configuredLinks.find((link: { path: string }) => link.path === fixture.links[0]).state).toBe("mismatch");
			expect(runCli(fixture.checkout, ["unsafe", "finish", "--keep-branch", "--yes"]).status).toBe(1);
			expect(readFileSync(path, "utf8")).toBe("authored replacement\n");
			rmSync(path); symlinkSync(join(realpathSync(fixture.checkout), fixture.links[0]!), path);
			const extra = join(worktree, ".pre-commit-config.yaml"); symlinkSync("/nix/store/unapproved-hook", extra);
			expect(inspect().ignoredData.unapprovedPaths.includes(".pre-commit-config.yaml")).toBe(true);
			expect(runCli(fixture.checkout, ["unsafe", "finish", "--keep-branch", "--yes"]).status).toBe(1);
			expect(readlinkSync(extra)).toBe("/nix/store/unapproved-hook");
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("keeps optional missing links non-blocking and binds their later appearance", () => {
		const fixture = createLocalLinkFixture();
		try {
			const name = fixture.links[3]!;
			const primary = join(realpathSync(fixture.checkout), name); rmSync(primary);
			expect(runCli(fixture.checkout, ["optional", "create"]).status).toBe(0);
			const args = ["optional", "finish", "--keep-branch"];
			const inspect = () => JSON.parse(runCli(fixture.checkout, [...args, "--dry-run", "--json"]).stdout).plan;
			const before = inspect();
			expect(before.ignoredData.safe).toBe(true);
			expect(before.ignoredData.configuredLinks.find((link: { path: string }) => link.path === name).state).toBe("missing");
			symlinkSync(primary, join(fixture.worktrees, "optional", name));
			expect(runCli(fixture.checkout, [...args, "--expected", before.receipt, "--yes"]).status).toBe(1);
			const after = inspect();
			expect(after.ignoredData.safe).toBe(true);
			expect(after.ignoredData.configuredLinks.find((link: { path: string }) => link.path === name).state).toBe("verified");
			expect(runCli(fixture.checkout, [...args, "--expected", after.receipt, "--yes"]).status).toBe(0);
			expect(existsSync(primary)).toBe(false);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("rechecks local-link evidence after interactive confirmation", () => {
		const fixture = createLocalLinkFixture();
		try {
			expect(runCli(fixture.checkout, ["waiting", "create"]).status).toBe(0);
			const args = ["waiting", "finish", "--keep-branch"];
			const plan = JSON.parse(runCli(fixture.checkout, [...args, "--dry-run", "--json"]).stdout).plan;
			const link = join(fixture.worktrees, "waiting", fixture.links[0]!);
			const foreign = join(fixture.root, "foreign"); writeFileSync(foreign, "keep foreign data\n");
			const driver = `
import errno, json, os, pty, select, subprocess, sys, time
master, slave = pty.openpty()
child = subprocess.Popen(json.loads(sys.argv[1]), stdin=slave, stdout=slave, stderr=slave)
os.close(slave)
output = b''
changed = False
try:
    deadline = time.monotonic() + 20
    while time.monotonic() < deadline:
        if select.select([master], [], [], 0.05)[0]:
            try:
                chunk = os.read(master, 65536)
            except OSError as error:
                if error.errno == errno.EIO:
                    break
                raise
            if not chunk:
                break
            output += chunk
            if b'[y/N]' in output and not changed:
                os.unlink(sys.argv[2])
                os.symlink(sys.argv[3], sys.argv[2])
                os.write(master, b'yes\\n')
                changed = True
        elif child.poll() is not None:
            break
    else:
        raise TimeoutError('confirmation did not complete')
    print(json.dumps({'status': child.wait(timeout=5), 'changed': changed, 'output': output.decode(errors='replace')}))
finally:
    if child.poll() is None:
        child.kill()
        child.wait()
    os.close(master)
`;
			const result = spawnSync("python3", ["-c", driver, JSON.stringify(["node", cliScript, ...args, "--expected", plan.receipt]), link, foreign], {
				cwd: fixture.checkout, encoding: "utf8", env: { ...process.env, AGENT_SESSION_CONFIG: runtimeConfigPath(fixture.checkout) },
			});
			expect(result.status).toBe(0);
			const terminal = JSON.parse(result.stdout);
			expect(terminal.changed).toBe(true);
			expect(terminal.status).toBe(1);
			expect(readlinkSync(link)).toBe(foreign);
			expect(readFileSync(foreign, "utf8")).toBe("keep foreign data\n");
			expect(git(fixture.checkout, "branch", "--list", "agent/waiting")).toContain("agent/waiting");
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	}, 60000);

	it("refuses symlink ancestors of configured paths and leaves external resources untouched", () => {
		const fixture = createLocalLinkFixture();
		try {
			mkdirSync(join(fixture.checkout, ".nested"));
			writeFileSync(join(fixture.checkout, ".nested", "settings"), "primary nested settings\n");
			writeConfig(fixture.checkout, fixture.agent, [], ".worktrees", [...fixture.links, ".nested/settings"]);
			expect(runCli(fixture.checkout, ["ancestor", "create"]).status).toBe(0);
			backdateSession(fixture, "ancestor");
			const worktree = join(fixture.worktrees, "ancestor");
			const external = join(fixture.root, "external"); mkdirSync(external);
			symlinkSync(join(realpathSync(fixture.checkout), ".nested", "settings"), join(external, "settings"));
			rmSync(join(worktree, ".nested"), { recursive: true }); symlinkSync(external, join(worktree, ".nested"));
			const plan = JSON.parse(runCli(fixture.checkout, ["ancestor", "finish", "--keep-branch", "--dry-run", "--json"]).stdout).plan;
			expect(plan.ignoredData.configuredLinks.find((link: { path: string }) => link.path === ".nested/settings").state).toBe("unsafe");
			expect(runCli(fixture.checkout, ["ancestor", "finish", "--keep-branch", "--yes"]).status).toBe(1);
			const batch = JSON.parse(runCli(fixture.checkout, ["batch", "finish", "--inactive-for", "7d", "--dry-run", "--json"]).stdout);
			expect(batch.resources[0].reason).toBe("ignored-local-data");
			expect(lstatSync(join(external, "settings")).isSymbolicLink()).toBe(true);
			expect(readFileSync(join(fixture.checkout, ".nested", "settings"), "utf8")).toBe("primary nested settings\n");
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	}, 60000);
});

function runFixtureOnTerminal(fixture: ReturnType<typeof createRepositoryFixture>, command: string[], answer: string | string[], mutation = "", environment: Record<string, string> = {}, mutationWorktree = join(fixture.worktrees, "human")) {
	const driver = `
import errno, fcntl, json, os, pty, select, struct, subprocess, sys, termios, time
master, slave = pty.openpty()
if os.environ.get('TEST_PTY_ROWS') and os.environ.get('TEST_PTY_COLUMNS'):
    fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack('HHHH', int(os.environ['TEST_PTY_ROWS']), int(os.environ['TEST_PTY_COLUMNS']), 0, 0))
if os.environ.get('TEST_PTY_NO_ECHO'):
    attributes = termios.tcgetattr(slave)
    attributes[3] &= ~termios.ECHO
    termios.tcsetattr(slave, termios.TCSANOW, attributes)
child = subprocess.Popen(json.loads(sys.argv[1]), stdin=slave, stdout=slave, stderr=slave)
os.close(slave)
output, answered, prompt_count, last_prompt = b'', False, 0, None
answers = json.loads(sys.argv[2])
try:
    deadline = time.monotonic() + int(os.environ.get('TEST_PTY_TIMEOUT', '60'))
    while time.monotonic() < deadline:
        if select.select([master], [], [], 0.05)[0]:
            try:
                chunk = os.read(master, 65536)
            except OSError as error:
                if error.errno == errno.EIO:
                    break
                raise
            if not chunk:
                break
            output += chunk
            markers = json.loads(os.environ.get('TEST_PTY_PROMPTS', 'null'))
            marker = (markers[min(prompt_count, len(markers) - 1)] if markers else os.environ.get('TEST_PTY_PROMPT', '[y/N]')).encode()
            if output.count(marker) > (0 if markers else prompt_count) and prompt_count < len(answers):
                last_prompt = marker.decode()
                worktree = sys.argv[3]
                mutation = sys.argv[4] if prompt_count == len(answers) - 1 else ''
                if mutation == 'artifact':
                    with open(os.path.join(worktree, '.cache', 'tasks.sqlite'), 'w') as data:
                        data.write('new data during confirmation')
                elif mutation == 'dirty-content':
                    with open(os.path.join(worktree, 'unfinished'), 'w') as data:
                        data.write('modified')
                elif mutation == 'unapproved':
                    with open(os.path.join(worktree, '.pre-commit-config.yaml'), 'w') as data:
                        data.write('retain unapproved data')
                elif mutation == 'head':
                    with open(os.path.join(worktree, 'README.md'), 'a') as data:
                        data.write('concurrent work\\n')
                    subprocess.run(['git', '-C', worktree, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-am', 'Concurrent work'], check=True, stdout=subprocess.DEVNULL)
                elif mutation == 'history':
                    current = subprocess.check_output(['git', '-C', worktree, 'branch', '--show-current'], text=True).strip()
                    subprocess.run(['git', '-C', worktree, 'switch', '-c', 'feat/late'], check=True, stdout=subprocess.DEVNULL)
                    subprocess.run(['git', '-C', worktree, 'switch', current], check=True, stdout=subprocess.DEVNULL)
                elif mutation == 'base':
                    subprocess.run(['git', '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-m', 'Concurrent base'], check=True, stdout=subprocess.DEVNULL)
                elif mutation == 'replace-worktree':
                    import shutil
                    os.rename(worktree, worktree + '.moved')
                    shutil.copytree(worktree + '.moved', worktree, symlinks=True)
                elif mutation == 'policy':
                    with open(os.environ['AGENT_SESSION_CONFIG']) as data:
                        record = json.load(data)
                    record['disposable_paths'].append('.unused')
                    with open(os.environ['AGENT_SESSION_CONFIG'], 'w') as data:
                        json.dump(record, data)
                elif mutation == 'operation':
                    with open(sys.argv[5]) as data:
                        record = json.load(data)
                    record['activeOperations'].append({**record['activeOperations'][0], 'id': 'new-operation'})
                    with open(sys.argv[5], 'w') as data:
                        json.dump(record, data)
                elif mutation == 'start-operation':
                    with open(sys.argv[5]) as data:
                        record = json.load(data)
                    record.setdefault('activeOperations', []).append({'id': 'late-operation', 'pid': os.getpid(), 'hostname': os.uname().nodename, 'startedAt': '2026-01-01T00:00:00Z'})
                    with open(sys.argv[5], 'w') as data:
                        json.dump(record, data)
                elif mutation in ('clear-cwd-probe', 'marked-recheck'):
                    if mutation == 'marked-recheck':
                        with open(os.path.join(worktree, 'unfinished'), 'w') as data:
                            data.write('changed during review')
                    probe = os.path.join(os.environ['PATH'].split(os.pathsep)[0], 'lsof')
                    with open(probe, 'w') as data:
                        data.write('#!/bin/sh\\nprintf "p1\\\\000fcwd\\\\000n/\\\\000\\\\n"\\n')
                elif mutation == 'cwd-probe':
                    probe = os.path.join(os.environ['PATH'].split(os.pathsep)[0], 'lsof')
                    with open(probe, 'w') as data:
                        data.write('#!/bin/sh\\nprintf "p1\\\\000fcwd\\\\000n' + worktree + '\\\\000\\\\n"\\n')
                elif mutation == 'metadata':
                    with open(sys.argv[5]) as data:
                        record = json.load(data)
                    record['lastWorkAt'] = '2026-10-28T00:00:00Z'
                    with open(sys.argv[5], 'w') as data:
                        json.dump(record, data)
                answer = answers[prompt_count]
                os.write(master, b'\\x04' if answer == 'EOF' else answer.encode())
                prompt_count += 1
                answered = True
        elif child.poll() is not None:
            break
    else:
        tail = output[-1500:].decode(errors='replace')
        raise TimeoutError(f'terminal command did not complete; answered {prompt_count}/{len(answers)}, last prompt: {last_prompt!r}; output tail: {tail!r}')
    print(json.dumps({'status': child.wait(timeout=5), 'answered': answered, 'output': output.decode(errors='replace')}))
finally:
    if child.poll() is None:
        child.kill()
        child.wait()
    os.close(master)
`;
	const result = spawnSync("python3", ["-c", driver, JSON.stringify(command), JSON.stringify(Array.isArray(answer) ? answer : [answer]),
		mutationWorktree, mutation, sessionMetadataPath(fixture.checkout, "human")], {
		cwd: fixture.checkout, encoding: "utf8", env: { ...process.env, ...environment, AGENT_SESSION_CONFIG: runtimeConfigPath(fixture.checkout) },
	});
	if (result.status !== 0) throw new Error(result.stderr);
	return JSON.parse(result.stdout);
}

describe("plain finish child selection", () => {
	function setup() {
		const fixture = createRepositoryFixture("agent-session-finish-children-");
		writeConfig(fixture.checkout, createFakeAgent(fixture.root, join(fixture.root, "agent-log")));
		const bin = join(fixture.root, "bin"); mkdirSync(bin);
		writeFileSync(join(bin, "lsof"), "#!/bin/sh\nprintf 'p1\\000fcwd\\000n/\\000\\n'\n", { mode: 0o755 });
		const environment = { PATH: `${bin}:${process.env.PATH}`, XDG_CONFIG_HOME: join(fixture.root, "personal-config") };
		const create = (cwd: string, slug: string) => {
			const result = runCli(cwd, [slug, "create", "--json"], { ...environment, AGENT_SESSION_CONFIG: runtimeConfigPath(fixture.checkout) });
			if (result.status !== 0) throw new Error(result.stderr);
			return JSON.parse(result.stdout).session;
		};
		try {
			const parent = prepareFinishSession(fixture, "parent");
			const blocked = prepareFinishSession(fixture, "blocked-child", parent.sessionId);
			const ready = prepareFinishSession(fixture, "ready-child", parent.sessionId);
			const unrelated = prepareFinishSession(fixture, "unrelated-root");
			writeFileSync(join(blocked.worktreePath, "unfinished"), "keep this\n");
			return { ...fixture, parent, blocked, ready, unrelated, environment, create };
		} catch (error) { rmSync(fixture.root, { recursive: true, force: true }); throw error; }
	}

	it("starts collapsed, then lets the operator deselect a blocked child and finish the rest", () => {
		const fixture = setup();
		try {
			const result = runFixtureOnTerminal(fixture, ["node", cliScript, "parent", "finish"],
				["n\n", "y\n", "y\n", "y\n", "n\n", "y\n"], "", fixture.environment);
			if (result.status !== 0) throw new Error(result.output);
			const opening = result.output.split("Review child sessions?")[0].replace(/\x1b\[[0-9;]*m/g, "");
			expect(opening).toMatch(/ASSET\s+TYPE\s+STATE\s+DETAIL/);
			expect(opening).toContain("2 unselected");
			expect(opening).not.toContain("blocked-child");
			expect(result.output).toContain("Uncommitted changes");
			expect(result.output).toContain("Keep: blocked-child");
			expect(result.output).not.toContain("unrelated-root");
			expect(existsSync(fixture.parent.worktreePath)).toBe(false);
			expect(existsSync(fixture.ready.worktreePath)).toBe(false);
			expect(readFileSync(join(fixture.blocked.worktreePath, "unfinished"), "utf8")).toBe("keep this\n");
			const record = JSON.parse(readFileSync(sessionMetadataPath(fixture.checkout, "blocked-child"), "utf8"));
			expect(record.parentSessionId).toBe(fixture.parent.sessionId);
			expect(runCli(fixture.checkout, ["blocked-child", "list", "--inspect", "--json"], fixture.environment).status).toBe(0);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	}, 90000);

	it("refuses the whole selection if a child changes during final confirmation", () => {
		const fixture = setup();
		try {
			const result = runFixtureOnTerminal(fixture, ["node", cliScript, "parent", "finish"],
				["n\n", "y\n", "n\n", "y\n", "y\n"], "head", fixture.environment, fixture.ready.worktreePath);
			expect(result.status).toBe(1);
			expect(result.output).toContain("scope changed for ready-child");
			expect(result.output).toContain("No local assets removed.");
			for (const session of [fixture.parent, fixture.ready, fixture.blocked]) expect(existsSync(session.worktreePath)).toBe(true);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	}, 90000);

	it("keeps a dirty session untouched if discard is declined, and preserves an unmerged branch independently", () => {
		const fixture = setup();
		try {
			const session = fixture.ready;
			git(session.worktreePath, "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-m", "Unmerged work");
			writeFileSync(join(session.worktreePath, "unfinished"), "keep until approved");
			const args = [session.slug, "finish"];
			expect(runCli(fixture.checkout, args, fixture.environment).status).toBe(1);
			const declined = runFixtureOnTerminal(fixture, ["node", cliScript, ...args], ["n\n", "n\n"], "", fixture.environment);
			expect(declined.status).toBe(1);
			expect(declined.output).not.toContain("Delete unmerged branch agent/ready-child at");
			expect(existsSync(join(session.worktreePath, "unfinished"))).toBe(true);
			const done = runFixtureOnTerminal(fixture, ["node", cliScript, ...args], ["n\n", "y\n", "n\n", "y\n"], "", fixture.environment);
			if (done.status !== 0) throw new Error(done.output);
			expect(done.output.split("\r\nFinish: ")[1].replace(/\x1b\[[0-9;]*m/g, "")).toMatch(/Local branch\s+Keep\s+Unmerged/);
			expect(existsSync(session.worktreePath)).toBe(false);
			expect(git(fixture.checkout, "branch", "--list", session.branch)).toContain(session.branch);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	}, 90000);

	it("opts into worktree discard and an unmerged branch independently in the table", () => {
		const fixture = setup();
		try {
			const session = fixture.ready;
			git(session.worktreePath, "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-m", "Unmerged work");
			const branch = runCli(fixture.checkout, [session.slug, "branch", "create", "feat/discard-test", "--json"], fixture.environment);
			if (branch.status !== 0) throw new Error(branch.stderr);
			const dirty = join(session.worktreePath, "unfinished");
			writeFileSync(dirty, "keep until approved");
			const env = { ...fixture.environment, TERM: "xterm-256color", TEST_PTY_ROWS: "28", TEST_PTY_COLUMNS: "120", TEST_PTY_PROMPT: "Enter: Finish", TEST_PTY_TIMEOUT: "12", NO_COLOR: "1" };
			const run = (keys: string) => runFixtureOnTerminal(fixture, ["node", cliScript, session.slug, "finish"], keys, "", env);
			const quit = run("\ryq");
			expect(quit.output).not.toContain("Finish selected assets?");
			expect(readFileSync(dirty, "utf8")).toBe("keep until approved");
			const changed = runFixtureOnTerminal(fixture, ["node", cliScript, session.slug, "finish"], [" \r", "y"], "dirty-content", {
				...env, TEST_PTY_PROMPTS: JSON.stringify(["Enter: Finish", "Finish selected assets?"]),
			}, session.worktreePath);
			expect(changed.status).toBe(1);
			expect(changed.output).toContain("No local assets removed.");
			expect(readFileSync(dirty, "utf8")).toBe("modified");
			const done = run(" " + "\x1b[B".repeat(3) + " \ry");
			if (done.status !== 0) throw new Error(done.output);
			expect(done.output).toContain("Discard 1 local change");
			expect(done.output).toMatch(/feat\/discard-test\s+Local branch\s+Ready\s+Delete · unmerged/);
			expect(existsSync(session.worktreePath)).toBe(false);
			expect(git(fixture.checkout, "branch", "--list", session.branch)).toBe(session.branch);
			expect(git(fixture.checkout, "branch", "--list", "feat/discard-test")).toBe("");
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	}, 90000);

	it("updates a leaf's plan in place, or appends only changed rows when redraw is unsafe", () => {
		const fixture = setup();
		try {
			const session = fixture.ready;
			git(session.worktreePath, "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-m", "Unmerged work");
			for (const rows of ["50", "6"]) {
				const result = runFixtureOnTerminal(fixture, ["node", cliScript, session.slug, "finish"], ["y\n", "n\n"], "", {
					...fixture.environment, TERM: "xterm-256color", TEST_PTY_ROWS: rows, TEST_PTY_COLUMNS: "60",
				});
				expect(result.status).toBe(1);
				expect(result.output).toContain("Review all pending changes?");
				expect(result.output).not.toContain("including descendants");
				expect(result.output).toContain("Apply this plan? [y/N]");
				const rewound = /\x1b\[\d+A\x1b\[J/.test(result.output);
				expect(rewound).toBe(rows === "50");
				if (!rewound) expect(result.output.match(/Finish · ready-child/g)).toHaveLength(1);
				expect(existsSync(session.worktreePath)).toBe(true);
			}
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	}, 90000);

	for (const mutation of ["", "head", "dirty-content"]) {
		it(`finish all previews the cascade and ${mutation ? `rejects changed ${mutation}` : "keeps live descendants"}`, () => {
			const fixture = setup();
			try {
				const grandchild = fixture.create(fixture.ready.worktreePath, "grandchild");
				git(grandchild.worktreePath, "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-m", "Unmerged work");
				const tip = git(grandchild.worktreePath, "rev-parse", "HEAD");
				const recordPath = sessionMetadataPath(fixture.checkout, fixture.blocked.slug);
				writeFileSync(recordPath, JSON.stringify({ ...fixture.blocked, activeOperations: [{ id: "live-child", pid: process.pid, hostname: hostname(), startedAt: new Date().toISOString() }] }));
				writeFileSync(join(fixture.parent.worktreePath, "unfinished"), "original");
				const result = runFixtureOnTerminal(fixture, ["node", cliScript, "parent", "finish"], ["y\n", "n\n", "y\n"], mutation,
					fixture.environment, mutation === "head" ? grandchild.worktreePath : fixture.parent.worktreePath);
				expect(result.output).toContain("Discard");
				expect(result.output.match(/Finish · parent/g)).toHaveLength(1);
				expect(result.output).toContain("Apply this plan? [y/N]");
				if (!mutation) {
					const applying = result.output.split("Apply this plan? [y/N]")[1];
					expect(applying).toMatch(/Checking 1\/3 · grandchild[\s\S]*Removing worktree · grandchild[\s\S]*Deleting branch · agent\/grandchild[\s\S]*Archiving record · grandchild[\s\S]*Finished · grandchild/);
				}
				expect(result.output).toContain("unfinished");
				const finalReview = result.output.split("\r\nFinish: ")[1].replace(/\x1b\[[0-9;]*m/g, "");
				expect(finalReview).toMatch(/ASSET\s+TYPE\s+STATE\s+DETAIL/);
				expect(finalReview).toContain(tip.slice(0, 12));
				expect(result.output).not.toContain(tip);
				expect(finalReview).toContain("parent:unfinished");
				expect(finalReview).toContain(grandchild.branch);
				expect(finalReview).not.toContain(`grandchild:${grandchild.branch}`);
				expect(result.output).toContain("Operation live");
				expect(result.output).not.toContain("unrelated-root");
				expect(result.status).toBe(mutation ? 1 : 0);
				for (const entry of [fixture.parent, fixture.ready, grandchild]) expect(existsSync(entry.worktreePath)).toBe(Boolean(mutation));
				expect(existsSync(fixture.blocked.worktreePath)).toBe(true);
				expect(git(fixture.checkout, "branch", "--list", grandchild.branch) !== "").toBe(Boolean(mutation));
			} finally { rmSync(fixture.root, { recursive: true, force: true }); }
		}, 90000);
	}

	it("expands confirmed children in the table and finishes only the selected ready child and parent", () => {
		const fixture = setup();
		try {
			const env = { ...fixture.environment, TERM: "xterm-256color", TEST_PTY_ROWS: "32", TEST_PTY_COLUMNS: "120", TEST_PTY_PROMPT: "Enter: Finish", NO_COLOR: "1" };
			const down = "\x1b[B", right = "\x1b[C";
			const keys = down.repeat(3) + right + down + " " + down + " \ry";
			const result = runFixtureOnTerminal(fixture, ["node", cliScript, "parent", "finish"], keys, "", env);
			if (result.status !== 0) throw new Error(result.output);
			const opening = result.output.split("Enter: Finish")[0];
			expect(opening).toContain("2 unselected");
			expect(opening).not.toContain("blocked-child");
			expect(result.output).toContain("Uncommitted changes");
			expect(result.output).not.toContain("unrelated-root");
			expect(result.output).toContain("Finish selected assets?");
			expect(result.output).toMatch(/Finished · ready-child[\s\S]*Finished · parent/);
			expect(existsSync(fixture.parent.worktreePath)).toBe(false);
			expect(existsSync(fixture.ready.worktreePath)).toBe(false);
			expect(readFileSync(join(fixture.blocked.worktreePath, "unfinished"), "utf8")).toBe("keep this\n");
			expect(existsSync(fixture.unrelated.worktreePath)).toBe(true);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	}, 90000);

	it("Finish all in the table selects descendants and proposed discards without applying until confirmed", () => {
		const fixture = setup();
		try {
			const grandchild = fixture.create(fixture.ready.worktreePath, "grandchild");
			writeFileSync(join(grandchild.worktreePath, "discard-me"), "disposable work\n");
			writeFileSync(sessionMetadataPath(fixture.checkout, fixture.blocked.slug), JSON.stringify({ ...fixture.blocked,
				activeOperations: [{ id: "table-live-child", pid: process.pid, hostname: hostname(), startedAt: new Date().toISOString() }] }));
			const env = { ...fixture.environment, TERM: "xterm-256color", TEST_PTY_ROWS: "35", TEST_PTY_COLUMNS: "120",
				TEST_PTY_PROMPTS: JSON.stringify(["Enter: Finish", "Finish selected assets?"]) };
			const run = (key: string) => runFixtureOnTerminal(fixture, ["node", cliScript, "parent", "finish"], ["a\r", key], "", env);
			const quit = run("q");
			expect(quit.output).toContain("grandchild:discard-me");
			expect(quit.output).toContain("Finish selected assets?");
			expect(existsSync(grandchild.worktreePath)).toBe(true);
			const applied = run("y");
			if (applied.status !== 0) throw new Error(applied.output);
			expect(applied.output).toMatch(/Finished · grandchild[\s\S]*Finished · ready-child[\s\S]*Finished · parent/);
			expect(existsSync(grandchild.worktreePath)).toBe(false);
			expect(existsSync(fixture.blocked.worktreePath)).toBe(true);
			expect(applied.output).toContain("Operation live");
			expect(existsSync(fixture.unrelated.worktreePath)).toBe(true);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	}, 90000);

	it("rechecks a blocked child without selecting it or forgetting the selected sibling", () => {
		const fixture = setup();
		try {
			rmSync(join(fixture.blocked.worktreePath, "unfinished"));
			writeFileSync(join(fixture.environment.PATH.split(":")[0]!, "lsof"), `#!/bin/sh\nprintf 'p1\\000fcwd\\000n%s\\000\\n' '${fixture.blocked.worktreePath}'\n`, { mode: 0o755 });
			const env = { ...fixture.environment, TERM: "xterm-256color", TEST_PTY_ROWS: "32", TEST_PTY_COLUMNS: "120", NO_COLOR: "1",
				TEST_PTY_PROMPTS: JSON.stringify(["Enter: Finish", "Selected · Right: Show assets"]) };
			const down = "\x1b[B";
			const result = runFixtureOnTerminal(fixture, ["node", cliScript, "parent", "finish"], [down.repeat(3) + "\x1b[C" + down.repeat(2) + " ", "r\rq"],
				"clear-cwd-probe", env);
			if (result.status !== 0) throw new Error(result.output);
			expect(result.output).toMatch(/blocked-child\s+Child session\s+Blocked/);
			const confirmation = result.output.slice(result.output.lastIndexOf("Confirm finish · parent"));
			expect(confirmation).toContain("Finish selected assets?");
			expect(confirmation).toMatch(/parent\s+Worktree\s+Ready\s+Remove/);
			expect(confirmation).toMatch(/blocked-child\s+Child session\s+Keep\s+Not selected/);
			expect(confirmation).toMatch(/ready-child\s+Child session\s+Ready\s+Selected/);
			for (const session of [fixture.parent, fixture.ready, fixture.blocked, fixture.unrelated]) {
				expect(existsSync(session.worktreePath)).toBe(true);
			}
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	}, 90000);

	it("deselects a dirty worktree on recheck when the approved contents changed", () => {
		const fixture = setup();
		try {
			const session = fixture.ready;
			git(session.worktreePath, "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-m", "Unmerged work");
			const dirty = join(session.worktreePath, "unfinished");
			writeFileSync(dirty, "before review");
			const env = { ...fixture.environment, TERM: "xterm-256color", TEST_PTY_ROWS: "32", TEST_PTY_COLUMNS: "120", TEST_PTY_TIMEOUT: "12", NO_COLOR: "1",
				TEST_PTY_PROMPTS: JSON.stringify(["Enter: Finish", "Space: Delete"]) };
			const result = runFixtureOnTerminal(fixture, ["node", cliScript, session.slug, "finish"], [" ", "r\ryq"], "dirty-content", env, session.worktreePath);
			expect(result.status).toBe(0);
			expect(result.output).toContain("Changed actions were deselected");
			expect(result.output).not.toContain("Finish selected assets?");
			expect(readFileSync(dirty, "utf8")).toBe("modified");
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	}, 90000);

	it("leaves the parent and child untouched if the selected child changes before table confirmation", () => {
		const fixture = setup();
		try {
			const env = { ...fixture.environment, TERM: "xterm-256color", TEST_PTY_ROWS: "32", TEST_PTY_COLUMNS: "120", TEST_PTY_TIMEOUT: "12",
				TEST_PTY_PROMPTS: JSON.stringify(["Enter: Finish", "Finish selected assets?"]) };
			const down = "\x1b[B";
			const result = runFixtureOnTerminal(fixture, ["node", cliScript, "parent", "finish"], [down.repeat(3) + "\x1b[C" + down.repeat(2) + " \r", "y"],
				"head", env, fixture.ready.worktreePath);
			expect(result.status).toBe(1);
			expect(result.output).toContain("No local assets removed.");
			expect(existsSync(fixture.parent.worktreePath)).toBe(true);
			expect(existsSync(fixture.ready.worktreePath)).toBe(true);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	}, 90000);

	it("requires an explicit toggle for an unproven branch and shows its ownership and merge risks", () => {
		const fixture = setup();
		try {
			const session = fixture.ready, name = "review/unproven";
			git(session.worktreePath, "switch", "-c", name);
			git(session.worktreePath, "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-m", "Unmerged local work");
			const tip = git(session.worktreePath, "rev-parse", "--short=12", "HEAD");
			const env = { ...fixture.environment, TERM: "xterm-256color", TEST_PTY_ROWS: "30", TEST_PTY_COLUMNS: "160", NO_COLOR: "1", TEST_PTY_TIMEOUT: "8",
				TEST_PTY_PROMPT: "Enter: Finish" };
			const command = ["node", cliScript, session.slug, "finish"];
			const quit = runFixtureOnTerminal(fixture, command, "q", "", env);
			expect(quit.output).toMatch(/review\/unproven\s+Local branch\s+Keep/);
			expect(quit.output).toContain(`Ownership unproven · unmerged · ${tip}`);
			expect(existsSync(session.worktreePath)).toBe(true);
			const otherPath = sessionMetadataPath(fixture.checkout, fixture.unrelated.slug);
			const otherRecord = readFileSync(otherPath, "utf8");
			writeFileSync(otherPath, JSON.stringify({ ...fixture.unrelated, branches: [...fixture.unrelated.branches, { ...session.branches[0], name }] }));
			const shared = runFixtureOnTerminal(fixture, command, "\x1b[B\x1b[B q", "", env);
			expect(shared.output).toContain(`Ownership unproven · unmerged · ${tip} · referenced by another session`);
			expect(shared.output).not.toMatch(/review\/unproven\s+Local branch\s+Ready/);
			writeFileSync(otherPath, otherRecord);
			const moved = runFixtureOnTerminal(fixture, command, ["\x1b[B\x1b[B \r", "y"], "head", {
				...env, TEST_PTY_PROMPTS: JSON.stringify(["Enter: Finish", "Finish selected assets?"]),
			}, session.worktreePath);
			expect(moved.status).toBe(1);
			expect(moved.output).toContain("No local assets removed.");
			expect(existsSync(session.worktreePath)).toBe(true);
			const applied = runFixtureOnTerminal(fixture, command, "\x1b[B\x1b[B \ry", "", env);
			if (applied.status !== 0) throw new Error(applied.output);
			expect(applied.output).toMatch(/review\/unproven\s+Local branch\s+Ready\s+Delete · Ownership unproven · unmerged/);
			expect(git(fixture.checkout, "branch", "--list", name)).toBe("");
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	}, 90000);

	it("requires confirmation on text terminals and fails closed when the table is explicitly requested", () => {
		const fixture = setup();
		try {
			const args = [fixture.ready.slug, "finish"];
			const env = { ...fixture.environment, TERM: "dumb", TEST_PTY_ROWS: "24", TEST_PTY_COLUMNS: "100" };
			const terminal = (flags: string[], answer: string) => runFixtureOnTerminal(fixture, ["node", cliScript, ...args, ...flags], answer, "", env);
			const declined = terminal([], "n\n");
			expect(declined.status).toBe(1);
			expect(declined.output).toContain("Apply the listed cleanup? [y/N]");
			expect(existsSync(fixture.ready.worktreePath)).toBe(true);
			for (const result of [terminal(["--interactive"], ""), runCli(fixture.checkout, [...args, "--interactive"], fixture.environment)]) {
				expect(result.status).toBe(1);
				expect(typeof result.output === "string" ? result.output : result.stderr).toContain("Interactive finish requires a capable terminal");
				expect(existsSync(fixture.ready.worktreePath)).toBe(true);
			}
			const redirected = runFixtureOnTerminal(fixture, ["bash", "-c", 'exec "$@" </dev/null', "_", "node", cliScript, ...args], [], "", env);
			expect(redirected.status).toBe(1);
			expect(redirected.output).toContain("partially redirected terminal streams");
			expect(existsSync(fixture.ready.worktreePath)).toBe(true);
			expect(runCli(fixture.checkout, [...args, "--interactive", "--yes"], fixture.environment).status).toBe(64);
			const table = runFixtureOnTerminal(fixture, ["node", cliScript, ...args, "--interactive"], "q", "", {
				...env, TERM: "xterm-256color", TEST_PTY_PROMPT: "Enter: Finish", TEST_PTY_TIMEOUT: "10",
			});
			expect(table.status).toBe(0);
			expect(table.output).toContain("\x1b[?1049h");
			expect(existsSync(fixture.ready.worktreePath)).toBe(true);
			const done = terminal([], "y\n");
			expect(done.status).toBe(0);
			expect(existsSync(fixture.ready.worktreePath)).toBe(false);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	}, 90000);

	it("packaged plain finish reviews a verified worktree on an unowned branch and keeps that branch by default", () => {
		const fixture = createRepositoryFixture();
		try {
			const args = ["current-task", "finish", "--interactive"];
			const created = spawnSync("agent-session", ["current-task", "create", "--json"], { cwd: fixture.checkout, encoding: "utf8" });
			if (created.status !== 0) throw new Error(created.stderr);
			const { session } = JSON.parse(created.stdout);
			const branch = "feat/current-task";
			git(session.worktreePath, "switch", "-c", branch);
			const environment = { XDG_CONFIG_HOME: join(fixture.root, "preferences"), TERM: "xterm-256color", TEST_PTY_ROWS: "28",
				TEST_PTY_COLUMNS: "120", NO_COLOR: "1", TEST_PTY_PROMPT: "Enter: Finish", TEST_PTY_TIMEOUT: "12" };
			const quit = runFixtureOnTerminal(fixture, ["agent-session", ...args], "q", "", environment);
			if (quit.status !== 0) throw new Error(quit.output);
			expect(quit.output).toMatch(/feat\/current-task\s+Local branch\s+Keep/);
			expect(git(session.worktreePath, "branch", "--show-current")).toBe(branch);
			const done = runFixtureOnTerminal(fixture, ["agent-session", ...args], "\ry", "", environment);
			if (done.status !== 0) throw new Error(done.output);
			expect(existsSync(session.worktreePath)).toBe(false);
			expect(git(fixture.checkout, "branch", "--list", branch)).toBe(branch);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	}, 90000);

	it("deletes an untouched owned branch only after plain finish is confirmed", () => {
		const fixture = setup();
		try {
			const session = fixture.ready;
			const record = sessionMetadataPath(fixture.checkout, session.slug);
			const archive = join(dirname(record), "..", "archive", `${session.sessionId}.json`);
			const original = readFileSync(record, "utf8");
			const tip = git(fixture.checkout, "rev-parse", session.branch);
			expect(tip).toBe(git(fixture.checkout, "rev-parse", session.defaultBranch));
			const env = { ...fixture.environment, TERM: "xterm-256color", TEST_PTY_ROWS: "24", TEST_PTY_COLUMNS: "120",
				TEST_PTY_PROMPT: "Enter: Finish", TEST_PTY_TIMEOUT: "10", NO_COLOR: "1" };
			const run = (keys: string) => runFixtureOnTerminal(fixture, ["node", cliScript, session.slug, "finish"], keys, "", env);
			const cancelled = run("\rq");
			expect(cancelled.status).toBe(0);
			expect(cancelled.output).toContain("Finish selected assets?");
			expect(readFileSync(record, "utf8")).toBe(original);
			expect(existsSync(archive)).toBe(false);
			expect(existsSync(session.worktreePath)).toBe(true);
			expect(git(fixture.checkout, "rev-parse", session.branch)).toBe(tip);
			const done = run("\ry");
			if (done.status !== 0) throw new Error(done.output);
			expect(done.output).toContain(`Finished · ${session.slug}. Archived session record.`);
			expect(existsSync(record)).toBe(false);
			expect(JSON.parse(readFileSync(archive, "utf8"))).toMatchObject({ slug: session.slug, sessionId: session.sessionId });
			expect(existsSync(session.worktreePath)).toBe(false);
			expect(git(fixture.checkout, "branch", "--list", session.branch)).toBe("");
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	}, 90000);

	it("opens a ready session in an interactive table and lets the operator keep its branch", () => {
		const fixture = setup();
		try {
			const session = fixture.ready;
			const env = { ...fixture.environment, TERM: "xterm-256color", TEST_PTY_ROWS: "24", TEST_PTY_COLUMNS: "100", TEST_PTY_PROMPT: "Enter: Finish", TEST_PTY_TIMEOUT: "10", NO_COLOR: "" };
			const run = (keys: string) => runFixtureOnTerminal(fixture, ["node", cliScript, session.slug, "finish"], keys, "", env);
			const quit = run("q");
			expect(quit.status).toBe(0);
			expect(quit.output).toMatch(/\x1b\[7mFinish · ready-child/);
			expect(quit.output).toMatch(/\x1b\[7mUp\/Down: Move.*Enter: Finish/);
			expect(quit.output).toMatch(/\x1b\[32mReady/);
			expect(quit.output).toMatch(/\x1b\[36mTYPE/);
			expect(existsSync(session.worktreePath)).toBe(true);
			const applied = run("\x1b[B \ry");
			if (applied.status !== 0) throw new Error(applied.output);
			expect(applied.output).toContain("Finish selected assets? Y: Yes");
			expect(applied.output).toContain("Checking 1/1");
			expect(applied.output).toContain("Removing worktree");
			expect(applied.output).toContain("\x1b[?1049l");
			expect(existsSync(session.worktreePath)).toBe(false);
			expect(git(fixture.checkout, "branch", "--list", session.branch)).toContain(session.branch);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	}, 90000);

	it("leaves children untouched without a terminal", () => {
		const fixture = setup();
		try {
			const result = runCli(fixture.checkout, ["parent", "finish"], fixture.environment);
			if (result.status !== 0) throw new Error(result.stdout + result.stderr);
			expect(result.stdout).not.toContain("blocked-child");
			expect(existsSync(fixture.parent.worktreePath)).toBe(false);
			for (const child of [fixture.ready, fixture.blocked, fixture.unrelated]) expect(existsSync(child.worktreePath)).toBe(true);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	}, 90000);
});

function finishOnTerminal(fixture: ReturnType<typeof createRepositoryFixture>, args: string[], answer: string, mutation = "") {
	return runFixtureOnTerminal(fixture, ["node", cliScript, ...args], answer, mutation);
}

function createHumanFinishFixture() {
	const fixture = createLocalLinkFixture();
	writeConfig(fixture.checkout, fixture.agent, [], ".worktrees", fixture.links, [".cache"]);
	if (runCli(fixture.checkout, ["human", "create"]).status !== 0) throw new Error("Could not create human finish fixture");
	const worktree = join(fixture.worktrees, "human"); mkdirSync(join(worktree, ".cache"));
	writeFileSync(join(worktree, ".cache", "tasks.sqlite"), "approved whole subtree\n");
	return { ...fixture, worktree };
}

describe("single-session finish activity safeguards", () => {
	function setup() {
		const fixture = createRepositoryFixture("agent-single-activity-");
		writeConfig(fixture.checkout, "true");
		const created = runCli(fixture.checkout, ["human", "create", "--json"]);
		if (created.status !== 0) throw new Error(created.stderr);
		const metadata = JSON.parse(created.stdout).session;
		const record = sessionMetadataPath(fixture.checkout, "human");
		const bin = join(fixture.root, "activity-bin"); mkdirSync(bin);
		const lsof = join(bin, "lsof");
		writeFileSync(lsof, "#!/bin/sh\nprintf 'p1\\000fcwd\\000n/\\000\\n'\n", { mode: 0o755 });
		return { ...fixture, metadata, record, lsof, environment: { PATH: `${bin}:${process.env.PATH}` } };
	}

	for (const state of ["live", "interrupted", "foreign-host", "unknown"]) {
		it(`refuses clean worktrees with ${state} managed activity in preview and apply without changing records`, () => {
			const fixture = setup();
			try {
				const absent = Number(spawnSync("node", ["-e", "process.stdout.write(String(process.pid))"], { encoding: "utf8" }).stdout);
				const operation = { id: "unsettled-work", pid: state === "live" ? process.pid : absent, hostname: state === "foreign-host" ? `${hostname()}-other` : hostname(), startedAt: fixture.metadata.createdAt };
				fixture.metadata.activeOperations = [operation];
				writeFileSync(fixture.record, JSON.stringify(fixture.metadata));
				const env = { ...fixture.environment };
				if (state === "unknown") {
					const preload = join(fixture.root, "unknown-pid.mjs");
					writeFileSync(preload, `const original = process.kill; process.kill = (pid, signal) => { if (pid === ${operation.pid} && signal === 0) throw Object.assign(new Error('fixture EPERM'), { code: 'EPERM' }); return original(pid, signal); };\n`);
					Object.assign(env, { NODE_OPTIONS: `--import=${preload}` });
				}
				const before = readFileSync(fixture.record, "utf8");
				for (const flags of [state === "interrupted" ? ["--dry-run"] : ["--dry-run", "--json"], ["--yes"]]) {
					const result = runCli(fixture.checkout, ["human", "finish", "--keep-branch", ...flags], env);
					expect(result.status).toBe(1);
					expect(result.stderr).toMatch(/operation unsettled-work/i);
					expect(result.stderr).toContain(state);
					expect(existsSync(fixture.metadata.worktreePath)).toBe(true);
					expect(readFileSync(fixture.record, "utf8")).toBe(before);
					expect(git(fixture.checkout, "branch", "--list", "agent/human")).toContain("agent/human");
				}
			} finally { rmSync(fixture.root, { recursive: true, force: true }); }
		});
	}

	for (const probe of ["exit 1", "printf 'p123\\000'", "printf ''", "printf 'p1\\000fcwd\\000n/\\000\\n'; printf 'incomplete observation\\n' >&2"]) {
		it(`refuses incomplete process evidence (${probe}) without removing a clean worktree`, () => {
			const fixture = setup();
			try {
				writeFileSync(fixture.lsof, `#!/bin/sh\n${probe}\n`);
				for (const flags of [["--dry-run", "--json"], ["--yes"]]) {
					const result = runCli(fixture.checkout, ["human", "finish", "--keep-branch", ...flags], fixture.environment);
					expect(result.status).toBe(1);
					expect(result.stderr.toLowerCase()).toContain("process cwd evidence");
					expect(existsSync(fixture.metadata.worktreePath)).toBe(true);
					expect(existsSync(fixture.record)).toBe(true);
				}
			} finally { rmSync(fixture.root, { recursive: true, force: true }); }
		});
	}

	it("does not treat a sibling path prefix as a process inside the selected worktree", () => {
		const fixture = setup();
		try {
			writeFileSync(fixture.lsof, `#!/bin/sh\nprintf 'p123\\000fcwd\\000n${fixture.metadata.worktreePath}-sibling\\000\\n'\n`);
			const result = runCli(fixture.checkout, ["human", "finish", "--keep-branch", "--yes"], fixture.environment);
			expect(result.status).toBe(0);
			expect(existsSync(fixture.metadata.worktreePath)).toBe(false);
			expect(git(fixture.checkout, "branch", "--list", "agent/human")).toContain("agent/human");
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("refuses an actual unmanaged process in a nested directory even when Git is clean", async () => {
		const fixture = setup();
		let child: ReturnType<typeof spawn> | undefined;
		try {
			const nested = join(fixture.metadata.worktreePath, "nested"); mkdirSync(nested);
			child = spawn("node", ["-e", "console.log('ready'); setInterval(() => {}, 1000)"], { cwd: nested, stdio: ["ignore", "pipe", "ignore"] });
			await new Promise((resolve) => child!.stdout!.once("data", resolve));
			const result = runCli(fixture.checkout, ["human", "finish", "--keep-branch", "--yes"]);
			expect(result.status).toBe(1);
			expect(result.stderr).toContain("Processes using worktree");
			expect(existsSync(fixture.metadata.worktreePath)).toBe(true);
		} finally {
			if (child && child.exitCode === null && child.signalCode === null) {
				const closed = new Promise((resolve) => child!.once("close", resolve));
				child.kill(); await closed;
			}
			rmSync(fixture.root, { recursive: true, force: true });
		}
	});

	for (const mutation of ["cwd-probe", "start-operation"]) {
		it(`rechecks ${mutation} activity after terminal consent`, () => {
			const fixture = setup();
			try {
				const result = runFixtureOnTerminal(fixture, ["node", cliScript, "human", "finish", "--keep-branch"], "yes\n", mutation, fixture.environment, fixture.metadata.worktreePath);
				expect(result.answered).toBe(true);
				expect(result.status).toBe(1);
				expect(existsSync(fixture.metadata.worktreePath)).toBe(true);
				expect(existsSync(fixture.record)).toBe(true);
			} finally { rmSync(fixture.root, { recursive: true, force: true }); }
		});
	}

	it("does not let an approved receipt waive managed activity observed before apply", () => {
		const fixture = setup();
		try {
			const args = ["human", "finish", "--keep-branch"];
			const plan = JSON.parse(runCli(fixture.checkout, [...args, "--dry-run", "--json"], fixture.environment).stdout).plan;
			fixture.metadata.activeOperations = [{ id: "late-managed-work", pid: process.pid, hostname: hostname(), startedAt: fixture.metadata.createdAt }];
			writeFileSync(fixture.record, JSON.stringify(fixture.metadata));
			const result = runCli(fixture.checkout, [...args, "--expected", plan.receipt, "--yes"], fixture.environment);
			expect(result.status).toBe(1);
			expect(result.stderr).toContain("late-managed-work");
			expect(existsSync(fixture.metadata.worktreePath)).toBe(true);
			expect(readFileSync(fixture.record, "utf8")).toBe(JSON.stringify(fixture.metadata));
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});
});

describe("safe cleanup branch defaults", () => {
	it("keeps colour validation out of structured branch-disposition previews", () => {
		const fixture = setupPreference();
		try {
			for (const [color, branches] of [["rainbow", "preserve"], [{}, "delete"]]) {
				writeFileSync(fixture.path, JSON.stringify({ color, branches }));
				const json = runCli(fixture.checkout, ["human", "finish", "--dry-run", "--json"], fixture.env);
				expect(json.status).toBe(0); expect(json.stdout.includes("\u001b")).toBe(false);
				expect(JSON.parse(json.stdout).plan.keepBranch).toBe(branches === "preserve");
				expect(runCli(fixture.checkout, ["human", "finish", "--dry-run"], fixture.env).status).toBe(64);
			}
			expect(existsSync(fixture.worktree)).toBe(true);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("advertises explicit branch choices without offering unsupported batch deletion", () => {
		const fixture = createHumanFinishFixture();
		try {
			for (const scope of ["options:finish", "options:global-finish"]) {
				const options = runCli(fixture.checkout, ["__complete", scope]).stdout;
				for (const flag of ["--keep-branch", "--delete-branches"]) expect(options).toContain(flag);
			}
			expect(runCli(fixture.checkout, ["__complete", "options:global-batch"]).stdout.includes("--delete-branches")).toBe(false);
			const help = runCli(fixture.checkout, []).stderr;
			expect(help).toContain("Plain named finish archives the record and deletes verified merged owned branches by default");
			expect(help).toContain("Flagged cleanup modes default to preserving branches");
			expect(help).toContain("branches=preserve|delete");
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("preserves branches in repository-wide previews without inheriting personal deletion", () => {
		const fixture = setupPreference();
		try {
			const args = ["finish", "--all", "--dry-run", "--json"];
			const preserved = runCli(fixture.checkout, args, fixture.env);
			expect(preserved.status).toBe(0);
			const plans = JSON.parse(preserved.stdout).plans;
			expect(plans.length).toBe(1); expect(plans[0].keepBranch).toBe(true);
			const requested = runCli(fixture.checkout, [...args, "--delete-branches"], fixture.env);
			expect(requested.status).toBe(0); expect(JSON.parse(requested.stdout).plans[0].keepBranch).toBe(false);
			expect(existsSync(fixture.worktree)).toBe(true);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	for (const answer of ["no\n", "\n", "EOF"]) it(`does not treat personal deletion as consent on ${JSON.stringify(answer)}`, () => {
		const fixture = setupPreference();
		try {
			const record = sessionMetadataPath(fixture.checkout, "human"), before = readFileSync(record, "utf8");
			const result = runFixtureOnTerminal(fixture, ["node", cliScript, "human", "finish"], answer, "", fixture.env);
			expect(result.status).toBe(1); expect(result.output.split("[y/N]").length).toBe(2);
			expect(existsSync(fixture.worktree)).toBe(true);
			expect(readFileSync(record, "utf8")).toBe(before);
			expect(git(fixture.checkout, "branch", "--list", "agent/human")).toContain("agent/human");
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	function setupPreference() {
		const fixture = createHumanFinishFixture();
		const xdg = join(fixture.root, "branch-preferences"), directory = join(xdg, "agent-session");
		mkdirSync(directory, { recursive: true });
		const path = join(directory, "config.json");
		writeFileSync(path, JSON.stringify({ branches: "delete" }));
		return { ...fixture, path, env: { XDG_CONFIG_HOME: xdg, NO_COLOR: "", NODE_OPTIONS: "" } };
	}

	for (const flags of [["--delete-branches"], ["--delete-branches", "--keep-branch"], ["--keep-branch", "--delete-branches"]]) {
		it(`honours explicit branch disposition ${flags.join(" ")} through one confirmation`, () => {
			const fixture = createHumanFinishFixture();
			try {
				const keep = flags.includes("--keep-branch");
				const result = finishOnTerminal(fixture, ["human", "finish", ...flags], "yes\n");
				expect(result.status).toBe(0);
				expect(result.output.split("[y/N]").length).toBe(2);
				expect(result.output).toContain(keep ? "Would preserve" : "Would delete");
				expect(existsSync(fixture.worktree)).toBe(false);
				expect(Boolean(git(fixture.checkout, "branch", "--list", "agent/human"))).toBe(keep);
			} finally { rmSync(fixture.root, { recursive: true, force: true }); }
		});
	}

	it("uses personal deletion requests in previews and interactive approval without rewriting preferences", () => {
		const fixture = setupPreference();
		try {
			const original = readFileSync(fixture.path, "utf8");
			const preview = runCli(fixture.checkout, ["human", "finish", "--dry-run", "--json"], fixture.env);
			expect(preview.status).toBe(0); expect(JSON.parse(preview.stdout).plan.keepBranch).toBe(false);
			const kept = runCli(fixture.checkout, ["human", "finish", "--keep-branch", "--dry-run", "--json"], fixture.env);
			expect(kept.status).toBe(0); expect(JSON.parse(kept.stdout).plan.keepBranch).toBe(true);
			const result = runFixtureOnTerminal(fixture, ["node", cliScript, "human", "finish"], "yes\n", "", { ...fixture.env, TERM: "dumb", NO_COLOR: "1" });
			expect(result.status).toBe(0); expect(result.output.split("[y/N]").length).toBe(2);
			expect(result.output).toMatch(/agent\/human\s+Local branch\s+Ready\s+Delete · merged/);
			expect(git(fixture.checkout, "branch", "--list", "agent/human")).toBe("");
			expect(readFileSync(fixture.path, "utf8")).toBe(original);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("requires an explicit automated branch choice and ignores personal deletion when keeping a receipt-approved branch", () => {
		const fixture = setupPreference();
		try {
			const missing = runCli(fixture.checkout, ["human", "finish", "--yes"], fixture.env);
			expect(missing.status).toBe(64); expect(missing.stderr).toContain("explicit branch disposition");
			expect(existsSync(fixture.worktree)).toBe(true);
			const preview = runCli(fixture.checkout, ["human", "finish", "--keep-branch", "--dry-run", "--json"], fixture.env);
			expect(preview.status).toBe(0);
			const receipt = JSON.parse(preview.stdout).plan.receipt;
			expect(runCli(fixture.checkout, ["human", "finish", "--expected", receipt, "--yes"], fixture.env).status).toBe(64);
			const applied = runCli(fixture.checkout, ["human", "finish", "--keep-branch", "--expected", receipt, "--yes"], fixture.env);
			expect(applied.status).toBe(0); expect(existsSync(fixture.worktree)).toBe(false);
			expect(git(fixture.checkout, "branch", "--list", "agent/human")).toContain("agent/human");
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("does not turn explicit automated deletion into authority to dispose of artifacts without a receipt", () => {
		const fixture = setupPreference();
		try {
			const result = runCli(fixture.checkout, ["human", "finish", "--delete-branches", "--yes"], fixture.env);
			expect(result.status).toBe(1); expect(result.stderr).toContain("Artifact disposal requires");
			expect(existsSync(fixture.worktree)).toBe(true);
			expect(git(fixture.checkout, "branch", "--list", "agent/human")).toContain("agent/human");
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("cannot request unrecorded or inactive-batch branch deletion through flags or preferences", () => {
		const fixture = setupPreference();
		try {
			rmSync(sessionMetadataPath(fixture.checkout, "human"));
			for (const flags of [["--dry-run"], ["--yes"]]) {
				const explicit = runCli(fixture.checkout, ["human", "finish", "--force", "--delete-branches", ...flags], fixture.env);
				expect(explicit.status).toBe(64); expect(existsSync(fixture.worktree)).toBe(true);
			}
			const unrecorded = runCli(fixture.checkout, ["human", "finish", "--force", "--dry-run", "--json"], fixture.env);
			expect(unrecorded.status).toBe(0); expect(JSON.parse(unrecorded.stdout).plan.allBranchesPreserved).toBe(true);
			const batch = runCli(fixture.checkout, ["batch", "finish", "--inactive-for", "7d", "--dry-run", "--json"], fixture.env);
			expect(batch.status).toBe(0); expect(JSON.parse(batch.stdout).keepBranch).toBe(true);
			expect(runCli(fixture.checkout, ["batch", "finish", "--inactive-for", "7d", "--dry-run", "--delete-branches"], fixture.env).status).toBe(64);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("preserves the local branch by default in a flagged preview but deletes it after plain finish approval", () => {
		const fixture = createHumanFinishFixture();
		try {
			const env = { XDG_CONFIG_HOME: join(fixture.root, "personal-config"), NO_COLOR: "", NODE_OPTIONS: "" };
			const preview = runCli(fixture.checkout, ["human", "finish", "--dry-run", "--json"], env);
			expect(preview.status).toBe(0);
			const plan = JSON.parse(preview.stdout).plan;
			expect(plan.keepBranch).toBe(true);
			expect(plan.receipt.length).toBe(64);
			const result = runFixtureOnTerminal(fixture, ["node", cliScript, "human", "finish"], "yes\n", "", { ...env, TERM: "dumb", NO_COLOR: "1" });
			expect(result.status).toBe(0);
			expect(result.output).toMatch(/agent\/human\s+Local branch\s+Ready\s+Delete · merged/);
			expect(existsSync(fixture.worktree)).toBe(false);
			expect(git(fixture.checkout, "branch", "--list", "agent/human")).toBe("");
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});
});

describe("personal output preferences", () => {
	it("retains auto defaults for missing or empty settings, validates types, and advertises the personal config capability", () => {
		const fixture = createHumanFinishFixture();
		try {
			const xdg = join(fixture.root, "personal-config"), directory = join(xdg, "agent-session"), path = join(directory, "config.json");
			const terminal = join(fixture.root, "terminal.mjs");
			writeFileSync(terminal, `Object.defineProperties(process.stdout, { isTTY: { value: true }, columns: { value: 100 }, rows: { value: 30 } });`);
			const env = { XDG_CONFIG_HOME: xdg, NODE_OPTIONS: `--import=${terminal}`, TERM: "xterm-256color", NO_COLOR: "" };
			const missing = runCli(fixture.checkout, ["list"], env);
			expect(missing.status).toBe(0); expect(missing.stdout.includes("\u001b[")).toBe(true);
			mkdirSync(directory, { recursive: true }); writeFileSync(path, "{}");
			const empty = runCli(fixture.checkout, ["list"], env);
			expect(empty.status).toBe(0); expect(empty.stdout.includes("\u001b[")).toBe(true);
			writeFileSync(path, '{"color":"never"}');
			expect(runCli(fixture.checkout, ["list"], env).stdout.includes("\u001b")).toBe(false);
			rmSync(path); mkdirSync(path);
			const directoryError = runCli(fixture.checkout, ["list"], env);
			expect(directoryError.status).toBe(64); expect(directoryError.stderr).toContain("EISDIR");
			expect(runCli(fixture.checkout, [], env).stderr).toContain("agent-session/config.json");
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("uses the HOME config fallback, ignores relative XDG paths, and does not read project overrides", () => {
		const fixture = createHumanFinishFixture();
		try {
			const home = join(fixture.root, "personal-home"), directory = join(home, ".config", "agent-session");
			mkdirSync(directory, { recursive: true });
			writeFileSync(join(directory, "config.json"), JSON.stringify({ color: "always" }));
			const project = join(fixture.checkout, ".config", "agent-session"); mkdirSync(project, { recursive: true });
			writeFileSync(join(project, "config.json"), JSON.stringify({ color: "never" }));
			for (const xdg of ["", ".config"]) {
				const result = runCli(fixture.checkout, ["list"], { HOME: home, XDG_CONFIG_HOME: xdg, NO_COLOR: "", NODE_OPTIONS: "" });
				expect(result.status).toBe(0);
				expect(/\u001b\[[0-9;]*m/.test(result.stdout)).toBe(true);
			}
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("lets NO_COLOR suppress personal always colour unless the command explicitly requests always", () => {
		const fixture = createHumanFinishFixture();
		try {
			const xdg = join(fixture.root, "personal-config"); mkdirSync(join(xdg, "agent-session"), { recursive: true });
			writeFileSync(join(xdg, "agent-session", "config.json"), JSON.stringify({ color: "always" }));
			const env = { XDG_CONFIG_HOME: xdg, NO_COLOR: "1", NODE_OPTIONS: "" };
			expect(runCli(fixture.checkout, ["list"], env).stdout.includes("\u001b")).toBe(false);
			expect(runCli(fixture.checkout, ["list", "--color=always"], env).stdout.includes("\u001b[")).toBe(true);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("rejects malformed or unsupported personal settings without exposing their contents or blocking explicit overrides and protocols", () => {
		const fixture = createHumanFinishFixture();
		try {
			const xdg = join(fixture.root, "personal-config"), directory = join(xdg, "agent-session"); mkdirSync(directory, { recursive: true });
			const path = join(directory, "config.json"), env = { XDG_CONFIG_HOME: xdg, NODE_OPTIONS: "" };
			for (const contents of ['{"color": "private-value",', JSON.stringify({ force: true, token: "private-value" }), '[]', 'null', '"always"', '{"color":null}', '{"color":["always"]}', '{"color":{"toString":"always"}}', '{"color":"rainbow"}', '{"branches":"force"}', '{"branches":true}']) {
				writeFileSync(path, contents);
				const result = runCli(fixture.checkout, ["list"], env);
				expect(result.status).toBe(64);
				expect(result.stderr).toContain(path);
				expect(result.stderr.includes("private-value")).toBe(false);
				expect(result.stdout).toBe("");
				expect(runCli(fixture.checkout, ["list", "--color=never"], env).status).toBe(0);
				const json = runCli(fixture.checkout, ["list", "--json"], env);
				expect(json.status).toBe(0); JSON.parse(json.stdout);
				expect(runCli(fixture.checkout, ["__complete", "options:finish"], env).stdout).toContain("--keep-branch");
				expect(readFileSync(path, "utf8")).toBe(contents);
			}
			expect(existsSync(fixture.worktree)).toBe(true);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("applies colour preferences consistently to supported inspection and batch preview commands", () => {
		const fixture = createHumanFinishFixture();
		try {
			const xdg = join(fixture.root, "personal-config"), directory = join(xdg, "agent-session"); mkdirSync(directory, { recursive: true });
			writeFileSync(join(directory, "config.json"), JSON.stringify({ color: "always" }));
			const env = { XDG_CONFIG_HOME: xdg, NO_COLOR: "", NODE_OPTIONS: "" };
			for (const args of [["list"], ["list", "--inspect"], ["doctor"], ["batch", "finish", "--inactive-for", "7d", "--dry-run"]]) {
				const result = runCli(fixture.checkout, args, env);
				expect(result.status).toBe(0);
				expect(/\u001b\[[0-9;]*m/.test(result.stdout)).toBe(true);
				const json = runCli(fixture.checkout, [...args, "--json"], env);
				expect(json.status).toBe(0);
				expect(json.stdout.includes("\u001b")).toBe(false); JSON.parse(json.stdout);
			}
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("loads XDG colour defaults while explicit flags and JSON retain precedence", () => {
		const fixture = createHumanFinishFixture();
		try {
			const xdg = join(fixture.root, "personal-config");
			mkdirSync(join(xdg, "agent-session"), { recursive: true });
			writeFileSync(join(xdg, "agent-session", "config.json"), JSON.stringify({ color: "always" }));
			const env = { XDG_CONFIG_HOME: xdg, NO_COLOR: "", TERM: "xterm-256color", NODE_OPTIONS: "" };
			const args = ["human", "finish", "--keep-branch", "--dry-run"];
			const configured = runCli(fixture.checkout, args, env);
			expect(configured.status).toBe(0);
			expect(/\u001b\[[0-9;]*m/.test(configured.stdout)).toBe(true);
			for (const flag of ["--color=never", "--color=auto"]) expect(runCli(fixture.checkout, [...args, flag], env).stdout.includes("\u001b")).toBe(false);
			const json = runCli(fixture.checkout, [...args, "--json"], env);
			expect(json.status).toBe(0);
			expect(json.stdout.includes("\u001b")).toBe(false);
			expect(JSON.parse(json.stdout).plan.keepBranch).toBe(true);
			expect(existsSync(fixture.worktree)).toBe(true);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});
});

describe("human finish workflow", () => {
	it("does not rewind across an unobservable prompt echo or change confirmation semantics", () => {
		const fixture = createHumanFinishFixture();
		try {
			const result = runFixtureOnTerminal(fixture, ["node", cliScript, "human", "finish", "--keep-branch", "--color=never"], "yes\n", "", { TERM: "xterm-256color", TEST_PTY_ROWS: "40", TEST_PTY_COLUMNS: "120", TEST_PTY_NO_ECHO: "1" });
			expect(result.status).toBe(0);
			expect(/\u001b\[\d+A/.test(result.output.slice(0, result.output.indexOf("Cleaning up")))).toBe(false);
			expect(existsSync(fixture.worktree)).toBe(false);
			expect(git(fixture.checkout, "branch", "--list", "agent/human")).toContain("agent/human");
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("replaces the approved plan in place rather than leaving a second asset table", () => {
		const fixture = createHumanFinishFixture();
		try {
			const result = runFixtureOnTerminal(fixture, ["node", cliScript, "human", "finish", "--keep-branch", "--color=never"], "yes\n", "", { TERM: "xterm-256color", TEST_PTY_ROWS: "40", TEST_PTY_COLUMNS: "120" });
			expect(result.status).toBe(0);
			expect(/\u001b\[\d+A/.test(result.output.slice(0, result.output.indexOf("Cleaning up")))).toBe(true);
			const screen: string[][] = []; let row = 0, column = 0;
			for (const token of result.output.match(/\u001b\[[0-9;]*[A-Za-z]|[\s\S]/g) ?? []) {
				if (token.startsWith("\u001b[")) {
					if (token.endsWith("A")) row = Math.max(0, row - Number(token.slice(2, -1)));
					else if (token.endsWith("K")) screen[row] = [];
				} else if (token === "\r") column = 0;
				else if (token === "\n") row++;
				else { (screen[row] ??= [])[column++] = token; }
			}
			const visible = screen.map((line) => line.join("")).join("\n");
			expect(visible.split("ASSET").length).toBe(2);
			expect(visible).toContain("Finished · human");
			expect(visible).toContain("Removed");
			expect(visible.includes("Would remove")).toBe(false);
			expect(visible.includes("[y/N]")).toBe(false);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("does not rewind a live cleanup frame after terminal height changes", () => {
		const renderer = resolve("modules/flake/agent-session/finish-output.ts");
		const script = `import { FinishOutput } from ${tomlString(renderer)};
let rows = 8;
Object.defineProperties(process.stdout, { isTTY: { value: true }, columns: { value: 80 }, rows: { get: () => rows } });
const write = process.stdout.write.bind(process.stdout), chunks = [];
process.stdout.write = (text) => { chunks.push(String(text)); return true; };
const output = new FinishOutput({ color: 'never' });
output.plan({ slug: 'human', worktreePath: '/fixture/worktree', metadataPath: '/fixture/record', ownedBranches: ['agent/human'], currentBranch: 'agent/human', keepBranch: true });
output.begin();
rows = 14;
const offset = chunks.length;
output.starting('worktree', 'Removing');
const resize = chunks.slice(offset).join('');
output.removedWorktree(); output.starting('record', 'Removing'); output.completed('record', 'Removed'); output.finish('done');
write(JSON.stringify({ resize, output: chunks.join('') }));`;
		const result = spawnSync("node", ["--input-type=module", "-e", script], { encoding: "utf8", env: { ...process.env, TERM: "xterm-256color" } });
		expect(result.status).toBe(0);
		const captured = JSON.parse(result.stdout);
		expect(/\u001b\[\d+A/.test(captured.resize)).toBe(false);
		expect(captured.output).toContain("Finished · human");
		expect(captured.output).toContain("1 worktree removed");
	});

	it("bounds cleanup redraws on a short narrow terminal and retains the complete final result", () => {
		const fixture = createHumanFinishFixture();
		try {
			const terminal = join(fixture.root, "terminal.mjs");
			writeFileSync(terminal, `Object.defineProperties(process.stdout, { columns: { value: 36 }, rows: { value: 10 } });`);
			const result = runFixtureOnTerminal(fixture, ["node", cliScript, "human", "finish", "--keep-branch", "--color=never"], "yes\n", "", { NODE_OPTIONS: `--import=${terminal}`, TERM: "xterm-256color" });
			expect(result.status).toBe(0);
			const moves = [...result.output.matchAll(/\u001b\[(\d+)A/g)].map((match) => Number(match[1]));
			expect(moves.length).toBeGreaterThan(0);
			expect(moves.every((height) => height <= 8)).toBe(true);
			const final = result.output.slice(result.output.lastIndexOf("Finished · human")).replace(/\u001b\[[0-9;]*[A-Za-z]/g, "").replace(/\r/g, "");
			expect(final.split("\n").every((line) => [...line].length < 36)).toBe(true);
			for (const state of ["Removed", "Preserved", ".cache"]) expect(final).toContain(state);
			expect(final.includes("…")).toBe(false);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("does not claim resources survived or were removed when native worktree removal partially fails", () => {
		const fixture = createHumanFinishFixture();
		try {
			const original = readFileSync(sessionMetadataPath(fixture.checkout, "human"), "utf8");
			const bin = join(fixture.root, "partial-bin"); mkdirSync(bin);
			const executable = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
			writeFileSync(join(bin, "git"), `#!/bin/sh\nif [ "$1" = worktree ] && [ "$2" = remove ]; then rm "$3/.cache/tasks.sqlite"; printf 'fixture partial worktree failure\\n' >&2; exit 1; fi\nexec ${tomlString(executable)} "$@"\n`, { mode: 0o755 });
			const result = runFixtureOnTerminal(fixture, ["node", cliScript, "human", "finish", "--keep-branch", "--color=never"], "yes\n", "", { PATH: `${bin}:${process.env.PATH}` });
			expect(result.status).toBe(1);
			expect(result.output).toContain("2 uncertain");
			expect(result.output).toContain("Not attempted");
			expect(result.output.split("fixture partial worktree failure").length).toBe(2);
			expect(existsSync(fixture.worktree)).toBe(true);
			expect(existsSync(join(fixture.worktree, ".cache", "tasks.sqlite"))).toBe(false);
			expect(readFileSync(sessionMetadataPath(fixture.checkout, "human"), "utf8")).toBe(original);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("colours only the failure headline and leaves original safeguard evidence unstyled", () => {
		const fixture = createHumanFinishFixture();
		try {
			const record = sessionMetadataPath(fixture.checkout, "human");
			const metadata = JSON.parse(readFileSync(record, "utf8"));
			metadata.activeOperations = [{ id: "still-working", pid: process.pid, hostname: hostname(), startedAt: "2026-01-01T00:00:00Z" }];
			writeFileSync(record, JSON.stringify(metadata));
			const result = runCli(fixture.checkout, ["human", "finish", "--keep-branch", "--dry-run", "--color=always"], { NO_COLOR: "1" });
			expect(result.status).toBe(1);
			expect(result.stderr).toContain("\u001b[31mNon-forced cleanup blocked.\u001b[0m\n");
			const evidence = result.stderr.slice(result.stderr.indexOf("\u001b[0m\n") + 5);
			expect(evidence).toContain("still-working");
			expect(evidence.includes("\u001b")).toBe(false);
			expect(result.stderr.includes("FAILED cleanup")).toBe(false);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("respects cleanup colour policy, plain pipes, narrow scope wrapping and verbose opt-in", () => {
		const fixture = createHumanFinishFixture();
		try {
			const terminal = join(fixture.root, "terminal.mjs");
			writeFileSync(terminal, `Object.defineProperties(process.stdout, { isTTY: { value: true }, columns: { get: () => Number(process.env.TEST_COLUMNS || 80) }, rows: { value: 12 } });`);
			const args = ["human", "finish", "--keep-branch", "--dry-run"];
			const env = { NODE_OPTIONS: `--import=${terminal}`, TERM: "xterm-256color", NO_COLOR: "" };
			expect(runCli(fixture.checkout, args, env).stdout.includes("\u001b[")).toBe(true);
			expect(runCli(fixture.checkout, args, { ...env, NO_COLOR: "1" }).stdout.includes("\u001b")).toBe(false);
			expect(runCli(fixture.checkout, [...args, "--color=always"], { NO_COLOR: "1" }).stdout.includes("\u001b[")).toBe(true);
			const plain = runCli(fixture.checkout, args, { NODE_OPTIONS: "", NO_COLOR: "", TERM: "xterm-256color" });
			expect((plain.stdout + plain.stderr).includes("\u001b")).toBe(false);
			const narrow = runCli(fixture.checkout, [...args, "--color=never"], { ...env, TEST_COLUMNS: "36" });
			expect(narrow.status).toBe(0);
			expect(narrow.stdout.split("\n").every((line) => [...line].length < 36)).toBe(true);
			expect(narrow.stdout.includes("…")).toBe(false);
			const verbose = runCli(fixture.checkout, [...args, "--verbose"]);
			expect(verbose.status).toBe(0);
			expect(verbose.stderr).toContain("STARTED inspect-finish");
			expect(plain.stderr.includes("STARTED")).toBe(false);
			for (const flag of ["--verbose", "--color=auto", "--color=always", "--color=never"]) expect(runCli(fixture.checkout, ["__complete", "options:finish"]).stdout).toContain(flag);
			expect(runCli(fixture.checkout, [...args, "--color=rainbow"]).status).toBe(64);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("shows exact cleanup scope as a compact plan without human receipt tokens or phase logs", () => {
		const fixture = createHumanFinishFixture();
		try {
			const args = ["human", "finish", "--keep-branch", "--dry-run"];
			const json = runCli(fixture.checkout, [...args, "--json", "--color=always"]);
			expect(json.status).toBe(0);
			const preview = JSON.parse(json.stdout);
			expect(preview.plan.receipt.length).toBe(64);
			expect(json.stdout.includes("\u001b")).toBe(false);
			const result = runCli(fixture.checkout, [...args, "--color=never"]);
			expect(result.status).toBe(0);
			for (const word of ["ASSET", "ACTION", "DETAIL", "Would remove", "Would preserve", ".cache", "databases", "Session record"]) expect(result.stdout).toContain(word);
			expect(result.stdout).toContain(fixture.worktree);
			expect(result.stdout.trimEnd().endsWith("Nothing changed")).toBe(true);
			for (const noise of [preview.plan.receipt, "--expected", "STARTED", "COMPLETED"]) expect((result.stdout + result.stderr).includes(noise)).toBe(false);
			expect(existsSync(fixture.worktree)).toBe(true);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("shows one default-No confirmation and live asset results without successful Git chatter", () => {
		const fixture = createHumanFinishFixture();
		try {
			const result = finishOnTerminal(fixture, ["human", "finish", "--keep-branch", "--color=never"], "yes\n");
			expect(result.status).toBe(0);
			expect(result.output.split("[y/N]").length).toBe(2);
			for (const state of ["Would remove", "Would preserve", "Removing", "Removed", "Preserved"]) expect(result.output).toContain(state);
			for (const noise of ["STARTED", "COMPLETED", "Deleted branch", "--expected"]) expect(result.output.includes(noise)).toBe(false);
			expect(/\u001b\[\d+A/.test(result.output)).toBe(true);
			expect(existsSync(fixture.worktree)).toBe(false);
			expect(git(fixture.checkout, "branch", "--list", "agent/human")).toContain("agent/human");
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("retains original branch-deletion failure evidence and reports confirmed partial cleanup", () => {
		const fixture = createHumanFinishFixture();
		try {
			const bin = join(fixture.root, "partial-bin"); mkdirSync(bin);
			const executable = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
			writeFileSync(join(bin, "git"), `#!/bin/sh\nif [ "$1" = branch ] && [ "$2" = -D ]; then printf 'fixture branch deletion failed\\n' >&2; exit 1; fi\nexec ${tomlString(executable)} "$@"\n`, { mode: 0o755 });
			const result = runFixtureOnTerminal(fixture, ["node", cliScript, "human", "finish", "--delete-branches", "--color=never"], "yes\n", "", { PATH: `${bin}:${process.env.PATH}` });
			expect(result.status).toBe(1);
			expect(result.output).toContain("Removed");
			expect(result.output).toContain("Uncertain");
			expect(result.output).toContain("Not attempted");
			expect(result.output.split("fixture branch deletion failed").length).toBe(2);
			expect(existsSync(fixture.worktree)).toBe(false);
			expect(existsSync(sessionMetadataPath(fixture.checkout, "human"))).toBe(true);
			expect(git(fixture.checkout, "branch", "--list", "agent/human")).toContain("agent/human");
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("keeps approval receipts in unchanged JSON plans rather than human output", () => {
		const fixture = createHumanFinishFixture();
		try {
			const args = ["human", "finish", "--keep-branch", "--dry-run"];
			const plan = JSON.parse(runCli(fixture.checkout, [...args, "--json"]).stdout).plan;
			const text = runCli(fixture.checkout, args);
			expect(text.status).toBe(0);
			expect(text.stdout.includes(plan.receipt)).toBe(false);
			expect(text.stdout.includes("--expected")).toBe(false);
			expect(JSON.parse(runCli(fixture.checkout, [...args, "--json", "--verbose", "--color=always"]).stdout).plan).toEqual(plan);
			expect(text.stdout).toContain(".cache");
			expect(existsSync(fixture.worktree)).toBe(true);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	for (const blockedBy of ["dirty", "unapproved"]) {
		it(`does not offer receipt/apply commands for a ${blockedBy} text preview`, () => {
			const fixture = createHumanFinishFixture();
			try {
				writeFileSync(join(fixture.worktree, blockedBy === "dirty" ? "README.md" : ".pre-commit-config.yaml"), "keep local work\n");
				const preview = runCli(fixture.checkout, ["human", "finish", "--keep-branch", "--dry-run"]);
				expect(preview.status).toBe(0);
				expect(preview.stdout).toContain("blocked");
				expect(preview.stdout.includes("Receipt:")).toBe(false);
				expect(preview.stdout.includes("Apply:")).toBe(false);
				expect(existsSync(fixture.worktree)).toBe(true);
			} finally { rmSync(fixture.root, { recursive: true, force: true }); }
		});
	}

	for (const keepBranch of [true, false]) {
		it(`finishes from one terminal confirmation, keeping branch disposition ${keepBranch ? "preserved" : "deleted"}`, () => {
			const fixture = createHumanFinishFixture();
			try {
				const result = finishOnTerminal(fixture, ["human", "finish", ...(keepBranch ? ["--keep-branch"] : ["--delete-branches"])], "yes\n");
				expect(result.answered).toBe(true);
				if (result.status !== 0) throw new Error(result.output);
				expect(result.status).toBe(0);
				expect(result.output).toContain(".cache");
				expect(result.output).toContain("databases"); // Explain whole-subtree disposal.
				expect(result.output).toContain(keepBranch ? "preserved" : "delete");
				expect(result.output.includes("--expected")).toBe(false);
				expect(existsSync(fixture.worktree)).toBe(false);
				expect(Boolean(git(fixture.checkout, "branch", "--list", "agent/human"))).toBe(keepBranch);
				for (const link of fixture.links) expect(readFileSync(join(fixture.checkout, link), "utf8")).toBe(`preserve ${link}\n`);
			} finally { rmSync(fixture.root, { recursive: true, force: true }); }
		});
	}

	for (const answer of ["no\n", "EOF"]) {
		it(`retains approved artifacts when the terminal answer is ${JSON.stringify(answer)}`, () => {
			const fixture = createHumanFinishFixture();
			try {
				const result = finishOnTerminal(fixture, ["human", "finish", "--keep-branch"], answer);
				expect(result.answered).toBe(true);
				expect(result.status).toBe(1);
				expect(readFileSync(join(fixture.worktree, ".cache", "tasks.sqlite"), "utf8")).toBe("approved whole subtree\n");
				expect(git(fixture.checkout, "branch", "--list", "agent/human")).toContain("agent/human");
			} finally { rmSync(fixture.root, { recursive: true, force: true }); }
		});
	}

	it("plain finish removes project-disposable ignored artifacts without a separate prompt", () => {
		const fixture = createHumanFinishFixture();
		try {
			writeFileSync(join(fixture.worktree, ".cache", "tasks.sqlite"), "modified disposable data");
			const result = runCli(fixture.checkout, ["human", "finish"], { XDG_CONFIG_HOME: join(fixture.root, "personal-config") });
			if (result.status !== 0) throw new Error(result.stdout + result.stderr);
			expect(result.stdout).toMatch(/^\.cache\s+Local artifact\s+Ready\s+Remove · project policy$/m);
			expect(existsSync(fixture.worktree)).toBe(false);
			for (const link of fixture.links) expect(readFileSync(join(fixture.checkout, link), "utf8")).toBe(`preserve ${link}\n`);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	}, 90000);

	it("plain finish preserves ignored files outside the project disposal policy", () => {
		const fixture = createHumanFinishFixture();
		try {
			const path = join(fixture.worktree, ".pre-commit-config.yaml");
			writeFileSync(path, "retain unapproved data");
			const result = runCli(fixture.checkout, ["human", "finish"], { XDG_CONFIG_HOME: join(fixture.root, "personal-config") });
			expect(result.status).toBe(1);
			expect(result.stdout).toContain("Unapproved ignored local data");
			expect(readFileSync(path, "utf8")).toBe("retain unapproved data");
			expect(existsSync(join(fixture.worktree, ".cache", "tasks.sqlite"))).toBe(true);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	}, 90000);

	for (const mutation of ["artifact", "unapproved", "head", "metadata", "policy"]) {
		it(`refuses ${mutation} changes made while the confirmation waits`, () => {
			const fixture = createHumanFinishFixture();
			try {
				const result = finishOnTerminal(fixture, ["human", "finish", "--keep-branch"], "yes\n", mutation);
				expect(result.answered).toBe(true);
				expect(result.status).toBe(1);
				expect(existsSync(fixture.worktree)).toBe(true);
				expect(git(fixture.checkout, "branch", "--list", "agent/human")).toContain("agent/human");
				if (mutation === "artifact") expect(readFileSync(join(fixture.worktree, ".cache", "tasks.sqlite"), "utf8")).toBe("new data during confirmation");
				if (mutation === "unapproved") expect(readFileSync(join(fixture.worktree, ".pre-commit-config.yaml"), "utf8")).toBe("retain unapproved data");
				if (mutation === "head") expect(git(fixture.worktree, "log", "-1", "--format=%s")).toBe("Concurrent work");
			} finally { rmSync(fixture.root, { recursive: true, force: true }); }
		});
	}

	it("still requires explicit artifact receipts for --yes, even on a terminal", () => {
		const fixture = createHumanFinishFixture();
		try {
			const result = finishOnTerminal(fixture, ["human", "finish", "--keep-branch", "--yes"], "yes\n");
			expect(result.answered).toBe(false);
			expect(result.status).toBe(1);
			expect(result.output).toContain("receipt");
			expect(existsSync(fixture.worktree)).toBe(true);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("coalesces human metadata progress but retains every JSON progress event", () => {
		const reporter = resolve("modules/flake/agent-session/runtime.ts");
		const script = `import { progressReporter } from ${tomlString(reporter)};
const report = progressReporter("finish", process.argv[1] === "json");
report("inspect-finish", "started");
for (let i = 1; i <= 100; i++) report("inspect-metadata-chunk:human", "completed", "node_modules: " + (i * 2048) + " metadata entries scanned so far");
report("inspect-finish", "completed");`;
		const text = spawnSync("node", ["--input-type=module", "-e", script, "text"], { encoding: "utf8", env: process.env });
		const json = spawnSync("node", ["--input-type=module", "-e", script, "json"], { encoding: "utf8", env: process.env });
		expect(text.status).toBe(0);
		expect(text.stderr.trim().split("\n").length <= 5).toBe(true);
		expect(text.stderr).toContain("node_modules");
		expect(json.status).toBe(0);
		expect(json.stderr.trim().split("\n").length).toBe(102);
		expect(JSON.parse(json.stderr.trim().split("\n")[100]!).detail).toContain("204800");
		const fixture = createRepositoryFixture();
		try {
			const terminal = runFixtureOnTerminal(fixture, ["node", "--input-type=module", "-e", script, "text"], "");
			expect(terminal.status).toBe(0);
			expect(terminal.output).toContain("\r\x1b[2K");
			expect(terminal.output.split("\n").length <= 5).toBe(true);
			expect(terminal.output.includes("COMPLETED inspect-metadata-chunk")).toBe(false);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});
});

describe("receipt-bound artifact disposal", () => {
	it("disposes explicitly approved subtrees/files/links through both guarded paths, never targets", () => {
		const fixture = createLocalLinkFixture();
		try {
			writeConfig(fixture.checkout, fixture.agent, [], ".worktrees", fixture.links, [".cache", ".pre-commit-config.yaml"]);
			const outside = join(fixture.root, "retained-target"); mkdirSync(outside);
			writeFileSync(join(outside, "database"), "retain\n");
			for (const slug of ["single", "batched"]) {
				expect(runCli(fixture.checkout, [slug, "create"]).status).toBe(0); backdateSession(fixture, slug);
				const worktree = join(fixture.worktrees, slug), cache = join(worktree, ".cache");
				mkdirSync(join(cache, "deep"), { recursive: true });
				writeFileSync(join(cache, "deep", "tasks.sqlite"), "valuable unless explicitly approved\n");
				writeFileSync(join(cache, "diagnostics.log"), "approved whole subtree\n");
				symlinkSync(outside, join(cache, "external"));
				if (slug === "single") writeFileSync(join(worktree, ".pre-commit-config.yaml"), "approved generated file\n");
				else symlinkSync(join(outside, "database"), join(worktree, ".pre-commit-config.yaml"));
			}
			const singleArgs = ["single", "finish", "--keep-branch"];
			const plan = JSON.parse(runCli(fixture.checkout, [...singleArgs, "--dry-run", "--json"]).stdout).plan;
			expect(plan.ignoredData.safe).toBe(true);
			expect(plan.ignoredData.approvedArtifacts.includes(".cache")).toBe(true);
			expect(plan.artifactDisposalRequiresReceipt).toBe(true);
			expect(typeof plan.ignoredData.policyRoots.find((root: { path: string }) => root.path === ".cache").tree.fingerprint).toBe("string");
			expect(runCli(fixture.checkout, [...singleArgs, "--yes"]).status).toBe(1);
			// Legacy bulk has no receipt contract: it must not silently dispose artifacts.
			const bulk = runCli(fixture.checkout, ["finish", "--all", "--keep-branch", "--yes"]);
			expect(bulk.stderr).toContain("preview receipt");
			expect(existsSync(join(fixture.worktrees, "single", ".cache", "diagnostics.log"))).toBe(true);
			const batchArgs = ["batch", "finish", "--inactive-for", "7d", "--exclude", "single"];
			const batch = JSON.parse(runCli(fixture.checkout, [...batchArgs, "--dry-run", "--json"]).stdout);
			expect(batch.resources.find((resource: { slug: string }) => resource.slug === "batched").reason).toBe("eligible");
			writeFileSync(join(outside, "database"), "retain latest\n");
			expect(runCli(fixture.checkout, [...singleArgs, "--expected", plan.receipt, "--yes"]).status).toBe(0);
			expect(runCli(fixture.checkout, [...batchArgs, "--expected", batch.receipt, "--yes", "--json"]).status).toBe(0);
			for (const slug of ["single", "batched"]) {
				expect(existsSync(join(fixture.worktrees, slug))).toBe(false);
				expect(git(fixture.checkout, "branch", "--list", `agent/${slug}`)).toContain(`agent/${slug}`);
			}
			expect(readFileSync(join(outside, "database"), "utf8")).toBe("retain latest\n");
			for (const path of fixture.links) expect(readFileSync(join(fixture.checkout, path), "utf8")).toBe(`preserve ${path}\n`);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	}, 120000);

	for (const mode of ["single", "batch"]) {
		it(`invalidates ${mode} receipts for deep metadata changes and restored content/mtime`, () => {
			const fixture = createLocalLinkFixture();
			try {
				writeConfig(fixture.checkout, fixture.agent, [], ".worktrees", fixture.links, [".cache"]);
				expect(runCli(fixture.checkout, ["changed", "create"]).status).toBe(0); backdateSession(fixture, "changed");
				const cache = join(fixture.worktrees, "changed", ".cache"); mkdirSync(join(cache, "deep"), { recursive: true });
				const file = join(cache, "deep", "database"); writeFileSync(file, "AAAA");
				const args = mode === "single" ? ["changed", "finish", "--keep-branch"] : ["batch", "finish", "--inactive-for", "7d"];
				const preview = () => { const result = JSON.parse(runCli(fixture.checkout, [...args, "--dry-run", "--json"]).stdout); return mode === "single" ? result.plan : result; };
				const apply = (receipt: string) => runCli(fixture.checkout, [...args, "--expected", receipt, "--yes", ...(mode === "batch" ? ["--json"] : [])]);
				const before = preview(), timestamp = lstatSync(file).mtime;
				writeFileSync(file, "BBBB"); utimesSync(file, timestamp, timestamp);
				expect(apply(before.receipt).status).toBe(1);
				writeFileSync(file, "AAAA"); utimesSync(file, timestamp, timestamp);
				expect(apply(before.receipt).status).toBe(1);
				const added = join(cache, "deep", "new-data");
				const next = preview(); writeFileSync(added, "retained until fresh approval");
				expect(apply(next.receipt).status).toBe(1);
				expect(readFileSync(added, "utf8")).toBe("retained until fresh approval");
				const removed = preview(); rmSync(added);
				expect(apply(removed.receipt).status).toBe(1);
				expect(existsSync(file)).toBe(true);
				expect(apply(preview().receipt).status).toBe(0);
				expect(git(fixture.checkout, "branch", "--list", "agent/changed")).toContain("agent/changed");
			} finally { rmSync(fixture.root, { recursive: true, force: true }); }
		}, 120000);

		it(`binds ${mode} policy changes and retains ignored data outside exact approved paths`, () => {
			const fixture = createLocalLinkFixture();
			try {
				const configure = (paths: string[]) => writeConfig(fixture.checkout, fixture.agent, [], ".worktrees", fixture.links, paths);
				configure([".cache"]);
				expect(runCli(fixture.checkout, ["policy", "create"]).status).toBe(0); backdateSession(fixture, "policy");
				const worktree = join(fixture.worktrees, "policy"); mkdirSync(join(worktree, ".cache"));
				writeFileSync(join(worktree, ".cache", "data"), "approved only with current receipt\n");
				const args = mode === "single" ? ["policy", "finish", "--keep-branch"] : ["batch", "finish", "--inactive-for", "7d"];
				const preview = () => { const result = JSON.parse(runCli(fixture.checkout, [...args, "--dry-run", "--json"]).stdout); return mode === "single" ? result.plan : result; };
				const apply = (receipt: string) => runCli(fixture.checkout, [...args, "--expected", receipt, "--yes", ...(mode === "batch" ? ["--json"] : [])]);
				const first = preview();
				expect((mode === "single" ? first.ignoredData : first.resources[0].ignoredData).safe).toBe(true);
				configure([".cache", ".unused"]);
				expect(apply(first.receipt).status === 0).toBe(false);
				configure([".cache"]); const second = preview();
				writeFileSync(join(worktree, ".pre-commit-config.yaml"), "unapproved local data\n");
				expect(apply(second.receipt).status).toBe(1);
				expect(readFileSync(join(worktree, ".pre-commit-config.yaml"), "utf8")).toBe("unapproved local data\n");
				const blocked = preview(), inspection = mode === "single" ? blocked.ignoredData : blocked.resources[0].ignoredData;
				expect(inspection.safe).toBe(false);
				expect(inspection.unapprovedPaths.includes(".pre-commit-config.yaml")).toBe(true);
			} finally { rmSync(fixture.root, { recursive: true, force: true }); }
		}, 120000);
	}

	it("expands only structural parents of exact nested policy roots and refuses unsafe ancestors", () => {
		const fixture = createLocalLinkFixture();
		try {
			writeConfig(fixture.checkout, fixture.agent, [], ".worktrees", fixture.links, [".nested/generated"]);
			expect(runCli(fixture.checkout, ["nested", "create"]).status).toBe(0);
			const worktree = join(fixture.worktrees, "nested"), nested = join(worktree, ".nested");
			mkdirSync(join(nested, "generated"), { recursive: true }); writeFileSync(join(nested, "generated", "data"), "approved");
			const preview = () => JSON.parse(runCli(fixture.checkout, ["nested", "finish", "--keep-branch", "--dry-run", "--json"]).stdout).plan;
			expect(preview().ignoredData.safe).toBe(true);
			writeFileSync(join(nested, "other-data"), "retain");
			expect(preview().ignoredData.safe).toBe(false);
			rmSync(nested, { recursive: true });
			const outside = join(fixture.root, "outside-policy"); mkdirSync(join(outside, "generated"), { recursive: true });
			writeFileSync(join(outside, "generated", "data"), "never follow"); symlinkSync(outside, nested);
			expect(preview().ignoredData.safe).toBe(false);
			expect(runCli(fixture.checkout, ["nested", "finish", "--keep-branch", "--yes"]).status).toBe(1);
			expect(readFileSync(join(outside, "generated", "data"), "utf8")).toBe("never follow");
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	}, 60000);

	it("does not let a directory policy override configured-link replacement protection", () => {
		const fixture = createLocalLinkFixture();
		try {
			const target = join(fixture.checkout, ".nested", "settings"); mkdirSync(target, { recursive: true });
			writeFileSync(join(target, "important"), "primary data\n");
			writeConfig(fixture.checkout, fixture.agent, [], ".worktrees", [...fixture.links, ".nested/settings"], [".nested"]);
			expect(runCli(fixture.checkout, ["protected", "create"]).status).toBe(0); backdateSession(fixture, "protected");
			const replacement = join(fixture.worktrees, "protected", ".nested", "settings");
			rmSync(replacement); writeFileSync(replacement, "keep replacement\n");
			const single = JSON.parse(runCli(fixture.checkout, ["protected", "finish", "--keep-branch", "--dry-run", "--json"]).stdout).plan;
			expect(single.ignoredData.safe).toBe(false);
			const batch = JSON.parse(runCli(fixture.checkout, ["batch", "finish", "--inactive-for", "7d", "--dry-run", "--json"]).stdout);
			expect(batch.resources[0].reason).toBe("ignored-local-data");
			expect(runCli(fixture.checkout, ["protected", "finish", "--keep-branch", "--expected", single.receipt, "--yes"]).status).toBe(1);
			expect(readFileSync(replacement, "utf8")).toBe("keep replacement\n");
			expect(readFileSync(join(target, "important"), "utf8")).toBe("primary data\n");
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	}, 60000);

	it("rejects broad/traversing/Git-metadata policy paths and malformed configuration", () => {
		const fixture = createLocalLinkFixture();
		try {
			for (const paths of [[""], ["."], [".."], ["/tmp"], ["foo/../bar"], ["foo//bar"], [".git"], ["foo/.git"], ["node_modules/*"]]) {
				writeConfig(fixture.checkout, fixture.agent, [], ".worktrees", fixture.links, paths);
				expect(runCli(fixture.checkout, ["invalid-policy", "create"]).status === 0).toBe(false);
			}
			const path = runtimeConfigPath(fixture.checkout), config = JSON.parse(readFileSync(path, "utf8"));
			config.disposable_paths = null; writeFileSync(path, JSON.stringify(config));
			expect(runCli(fixture.checkout, ["invalid-policy", "create"]).status === 0).toBe(false);
			expect(existsSync(join(fixture.worktrees, "invalid-policy"))).toBe(false);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});
});

describe("batch inspection evidence and scaling", () => {
	it("reports activity, ignored sizes and simultaneous dirty/identity/live/lock blockers", () => {
		const fixture = createLocalLinkFixture();
		try {
			expect(runCli(fixture.checkout, ["inspect-me", "create"]).status).toBe(0);
			const worktree = join(realpathSync(fixture.worktrees), "inspect-me");
			git(worktree, "checkout", "--detach", "HEAD");
			backdateSession(fixture, "inspect-me");
			writeFileSync(join(worktree, "README.md"), "changed recently\n");
			const cache = join(worktree, ".cache"); mkdirSync(cache);
			writeFileSync(join(cache, "runtime.sqlite"), "preserve evidence\n");
			const outside = join(fixture.root, "outside"); mkdirSync(outside);
			writeFileSync(join(outside, "large-target"), "x".repeat(2 * 1024 * 1024));
			symlinkSync(outside, join(cache, "outside-link"));
			const path = sessionMetadataPath(fixture.checkout, "inspect-me");
			const metadata = JSON.parse(readFileSync(path, "utf8"));
			metadata.activeOperations = [{ id: "live", pid: process.pid, hostname: hostname(), startedAt: metadata.createdAt }];
			writeFileSync(path, JSON.stringify(metadata));
			git(fixture.checkout, "worktree", "lock", worktree);
			const before = readFileSync(path, "utf8");
			const result = runCli(fixture.checkout, ["batch", "finish", "--inactive-for", "14d", "--dry-run", "--json"]);
			expect(result.status).toBe(0);
			const resource = JSON.parse(result.stdout).resources[0];
			const blockers = resource.blockers.map((blocker: { reason: string }) => blocker.reason);
			for (const reason of ["unresolved-resource", "dirty", "live-operation", "ignored-local-data", "worktree-locked"]) expect(blockers.includes(reason)).toBe(true);
			expect(resource.git.clean).toBe(false);
			expect(resource.git.currentBranch).toBe(null);
			expect(resource.git.changes.find((change: { path: string }) => change.path === "README.md").status).toBe(" M");
			expect(resource.activity.complete).toBe(true);
			expect(resource.activity.inactive).toBe(true);
			expect(resource.activity.limitingEvidence).toBe("creation");
			expect(resource.activity.observations.some((item: { source: string }) => item.source.startsWith("reflog:") || item.source.startsWith("file:"))).toBe(false);
			const ignored = resource.ignoredData.ignoredPaths.find((entry: { path: string }) => entry.path === ".cache");
			expect(ignored.type).toBe("directory");
			expect(ignored.classification).toBe("unapproved");
			expect(ignored.size.scope).toBe("tree-no-follow");
			expect(ignored.size.complete).toBe(true);
			expect(ignored.size.entries >= 3).toBe(true);
			expect(Number(ignored.size.apparentBytes) < 1024 * 1024).toBe(true);
			expect(typeof ignored.size.allocatedBytes).toBe("string");
			expect(readFileSync(path, "utf8")).toBe(before);
			expect(readFileSync(join(cache, "runtime.sqlite"), "utf8")).toBe("preserve evidence\n");
			expect(existsSync(join(outside, "large-target"))).toBe(true);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	}, 60000);

	it("keeps incomplete process and timestamp evidence explicit while reporting other blockers", () => {
		const fixture = createLocalLinkFixture();
		try {
			expect(runCli(fixture.checkout, ["partial", "create"]).status).toBe(0);
			backdateSession(fixture, "partial");
			const worktree = join(fixture.worktrees, "partial");
			const bin = join(fixture.root, "partial-bin"); mkdirSync(bin);
			const lsof = join(bin, "lsof");
			writeFileSync(lsof, "#!/bin/sh\nprintf 'p123\\000fcwd\\000n/\\000\\np234\\000fcwd\\000'\n", { mode: 0o755 });
			const env = { PATH: `${bin}:${process.env.PATH}` };
			const inspect = () => {
				const result = runCli(fixture.checkout, ["batch", "finish", "--inactive-for", "7d", "--dry-run", "--json"], env);
				expect(result.status).toBe(0);
				return JSON.parse(result.stdout).resources[0];
			};
			const incomplete = inspect();
			expect(incomplete.reason).toBe("unknown-process-evidence");
			expect(incomplete.inspectionComplete).toBe(false);
			expect(typeof incomplete.processEvidence.problem).toBe("string");
			writeFileSync(lsof, "#!/bin/sh\nexit 1\n");
			rmSync(join(worktree, "README.md"));
			const cache = join(worktree, ".cache"); mkdirSync(cache);
			writeFileSync(join(cache, "evidence.sqlite"), "retain\n");
			const partial = inspect();
			const reasons = partial.blockers.map((blocker: { reason: string }) => blocker.reason);
			for (const reason of ["dirty", "unknown-process-evidence", "ignored-local-data"]) expect(reasons.includes(reason)).toBe(true);
			expect(partial.activity.complete).toBe(true);
			expect(partial.activity.inactive).toBe(true);
			expect(partial.activity.lastWorkAt).toBe("2000-01-01T00:00:00.000Z");
			expect(partial.ignoredData.ignoredPaths.find((entry: { path: string }) => entry.path === ".cache").size.complete).toBe(true);
			expect(readFileSync(join(cache, "evidence.sqlite"), "utf8")).toBe("retain\n");
			const record = sessionMetadataPath(fixture.checkout, "partial");
			writeFileSync(record, JSON.stringify({ ...JSON.parse(readFileSync(record, "utf8")), createdAt: "invalid-timestamp" }));
			const unknown = inspect();
			expect(unknown.activity.complete).toBe(false);
			expect(unknown.activity.inactive).toBe(null);
			expect(unknown.blockers.some((blocker: { reason: string }) => blocker.reason === "unknown-activity")).toBe(true);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	}, 60000);

	it("does not cross filesystem-device ancestors even for configured links", () => {
		const fixture = createRepositoryFixture();
		try {
			startManagedSession(fixture, "boundary");
			const worktree = realpathSync(join(fixture.worktrees, "boundary"));
			const root = realpathSync(fixture.checkout);
			const foreign = join(worktree, ".foreign"); mkdirSync(foreign);
			symlinkSync(join(root, ".foreign", "local"), join(foreign, "local"));
			writeFileSync(join(worktree, ".gitignore"), readFileSync(join(worktree, ".gitignore"), "utf8") + "\n.foreign/\n");
			const script = join(fixture.root, "device-boundary.mjs");
			writeFileSync(script, `import { mock } from "bun:test";
import * as native from "node:fs";
const fs = { ...native }, foreign = ${tomlString(foreign)};
let descendants = 0, directories = 0;
mock.module("node:fs", () => ({ ...fs,
 lstatSync(path, options) {
  const stat = fs.lstatSync(path, options);
  if (String(path).startsWith(foreign + "/")) descendants++;
  return String(path) === foreign || String(path).startsWith(foreign + "/")
   ? Object.create(stat, { dev: { value: stat.dev + (typeof stat.dev === "bigint" ? 1n : 1) } }) : stat;
 },
 readdirSync(path, options) { if (String(path) === foreign) directories++; return fs.readdirSync(path, options); }
}));
const { inspectIgnoredData } = await import(${tomlString(resolve("modules/flake/agent-session/artifacts.ts"))});
const result = inspectIgnoredData(${tomlString(root)}, ${tomlString(worktree)}, [".foreign/local"]);
const policy = inspectIgnoredData(${tomlString(root)}, ${tomlString(worktree)}, [], [".foreign"]);
console.log(JSON.stringify({ result, policy, descendants, directories }));
`);
			const observed = spawnSync("bun", [script], { encoding: "utf8", env: process.env });
			if (observed.status !== 0) throw new Error(observed.stderr);
			expect(observed.status).toBe(0);
			const { result, policy, descendants, directories } = JSON.parse(observed.stdout);
			expect(policy.safe).toBe(false);
			expect(policy.complete).toBe(false);
			expect(policy.policyRoots[0].tree.size.complete).toBe(false);
			expect(result.safe).toBe(false);
			expect(result.complete).toBe(false);
			expect(result.configuredLinks[0].state).toBe("unsafe");
			expect(result.configuredLinks[0].problem?.toLowerCase().includes("filesystem")).toBe(true);
			expect(descendants).toBe(0);
			expect(directories).toBe(0);
			expect(existsSync(join(foreign, "local"))).toBe(false); // Missing target is intentionally not followed.
			expect(readlinkSync(join(foreign, "local"))).toBe(join(root, ".foreign", "local"));
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	}, 60000);

	it("streams metadata-scan progress and labels allocation as footprint, not reclaimable bytes", () => {
		const fixture = createLocalLinkFixture();
		try {
			expect(runCli(fixture.checkout, ["sized", "create"]).status).toBe(0);
			backdateSession(fixture, "sized");
			const cache = join(fixture.worktrees, "sized", ".cache"); mkdirSync(cache);
			for (let index = 0; index < 2050; index++) writeFileSync(join(cache, `artifact-${index}`), "");
			const result = runCli(fixture.checkout, ["batch", "finish", "--inactive-for", "7d", "--dry-run", "--json"]);
			expect(result.status).toBe(0);
			const resource = JSON.parse(result.stdout).resources[0];
			expect(resource.activity.inactive).toBe(true);
			expect(resource.reason).toBe("ignored-local-data");
			const size = resource.ignoredData.ignoredPaths.find((entry: { path: string }) => entry.path === ".cache").size;
			expect(size.entries).toBe(2051);
			expect(size.accounting).toBe("unique-inodes-within-path");
			expect(size.reclaimableBytes).toBe(undefined);
			const events = result.stderr.trim().split("\n").map((line) => JSON.parse(line));
			expect(events.filter((event) => event.phase === "inspect-metadata-chunk:sized" && event.detail.startsWith(".cache:")).length >= 2).toBe(true);
			expect(existsSync(join(cache, "artifact-2049"))).toBe(true);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	}, 60000);

	it("reports incomplete ignored-path observation instead of omitting a disappearing artifact", () => {
		const fixture = createLocalLinkFixture();
		try {
			expect(runCli(fixture.checkout, ["vanishing", "create"]).status).toBe(0);
			backdateSession(fixture, "vanishing");
			const cache = join(realpathSync(fixture.worktrees), "vanishing", ".cache"); mkdirSync(cache);
			writeFileSync(join(cache, "retained-data"), "untouched\n");
			const moved = join(fixture.root, "moved-cache");
			const bin = join(fixture.root, "race-bin"); mkdirSync(bin);
			const executable = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
			writeFileSync(join(bin, "git"), `#!/bin/sh\ncase "$*" in *'ls-files --others --ignored'*) ${tomlString(executable)} "$@" || exit; if [ -d ${tomlString(cache)} ]; then mv ${tomlString(cache)} ${tomlString(moved)}; fi; exit 0;; esac\nexec ${tomlString(executable)} "$@"\n`, { mode: 0o755 });
			const result = runCli(fixture.checkout, ["batch", "finish", "--inactive-for", "7d", "--dry-run", "--json"], { PATH: `${bin}:${process.env.PATH}` });
			expect(result.status).toBe(0);
			const resource = JSON.parse(result.stdout).resources[0];
			expect(resource.inspectionComplete).toBe(false);
			expect(resource.ignoredData.complete).toBe(false);
			expect(resource.ignoredData.unapprovedPaths.includes(".cache")).toBe(true);
			expect(resource.blockers.some((blocker: { reason: string }) => blocker.reason === "ignored-local-data")).toBe(true);
			expect(resource.activity.complete).toBe(true);
			expect(readFileSync(join(moved, "retained-data"), "utf8")).toBe("untouched\n");
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	}, 60000);

	it("snapshots the shared namespace/catalogue once instead of rescanning it for every candidate", () => {
		const fixture = createRepositoryFixture();
		try {
			writeConfig(fixture.checkout, "true");
			for (const slug of ["first", "second"]) prepareFinishSession(fixture, slug);
			const bin = join(fixture.root, "namespace-bin"); mkdirSync(bin);
			const executable = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
			const log = join(fixture.root, "namespace-calls");
			writeFileSync(join(bin, "git"), `#!/bin/sh\nif [ "$PWD" = ${tomlString(realpathSync(fixture.checkout))} ]; then\n case "$1 $2" in 'worktree list'|'rev-parse --git-common-dir') printf '%s\\n' "$*" >> ${tomlString(log)};; esac\nfi\nexec ${tomlString(executable)} "$@"\n`, { mode: 0o755 });
			const env = { PATH: `${bin}:${process.env.PATH}` };
			const measure = (count: number) => {
				writeFileSync(log, "");
				const result = runCli(fixture.checkout, ["batch", "finish", "--inactive-for", "7d", "--dry-run", "--json"], env);
				expect(result.status).toBe(0);
				const { resources } = JSON.parse(result.stdout);
				expect(resources).toHaveLength(count);
				expect(resources.every(({ reason }: { reason: string }) => reason === "eligible")).toBe(true);
				return readFileSync(log, "utf8").trim().split("\n").length;
			};
			for (const slug of ["first", "second"]) backdateSession(fixture, slug);
			const small = measure(2);
			for (const slug of ["third", "fourth", "fifth"]) {
				prepareFinishSession(fixture, slug);
				backdateSession(fixture, slug);
			}
			expect(measure(5)).toBe(small);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	}, 60000);

	it("snapshots processes once for preview and freshly per selected apply target, with progress", () => {
		const fixture = createRepositoryFixture();
		try {
			writeConfig(fixture.checkout, "true");
			for (const slug of ["one", "two"]) {
				prepareFinishSession(fixture, slug);
				backdateSession(fixture, slug);
			}
			const bin = join(fixture.root, "process-bin"); mkdirSync(bin);
			const calls = join(fixture.root, "process-calls");
			const lsof = join(bin, "lsof");
			const script = (cwd: string) => `#!/bin/sh\nprintf 'scan\\n' >> ${tomlString(calls)}\nprintf 'p%s\\000fcwd\\000n%s\\000\\n' "$$" ${tomlString(cwd)}\n`;
			writeFileSync(lsof, script("/"), { mode: 0o755 });
			const env = { PATH: `${bin}:${process.env.PATH}` };
			const common = ["batch", "finish", "--inactive-for", "7d"];
			const preview = runCli(fixture.checkout, [...common, "--dry-run", "--json"], env);
			expect(preview.status).toBe(0);
			expect(readFileSync(calls, "utf8").trim().split("\n").length).toBe(1);
			const result = JSON.parse(preview.stdout);
			expect(result.resources[0].processEvidence.observedAt).toBe(result.resources[1].processEvidence.observedAt);
			const events = preview.stderr.trim().split("\n").map((line) => JSON.parse(line));
			for (const slug of ["one", "two"]) {
				expect(events.some((event) => event.phase === `inspect:${slug}` && event.status === "started")).toBe(true);
				expect(events.some((event) => event.phase === `inspect:${slug}` && event.status === "completed")).toBe(true);
			}
			writeFileSync(lsof, script(join(realpathSync(fixture.worktrees), "one")));
			const apply = runCli(fixture.checkout, [...common, "--expected", result.receipt, "--yes", "--json"], env);
			expect(apply.status).toBe(1);
			expect(readFileSync(calls, "utf8").trim().split("\n").length).toBe(3);
			const outcomes = JSON.parse(apply.stdout).resources;
			expect(outcomes.find((r: { slug: string }) => r.slug === "one").reason).toBe("live-cwd");
			expect(outcomes.find((r: { slug: string }) => r.slug === "two").outcome).toBe("finished");
			expect(existsSync(join(fixture.worktrees, "one"))).toBe(true);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	}, 60000);
});

describe("inactive-session batch preview", () => {
	it("previews eligible, recent, dirty, live and excluded sessions without mutation", () => {
		const fixture = createRepositoryFixture();
		try {
			writeConfig(fixture.checkout, "true");
			for (const slug of ["eligible", "recent", "dirty", "live", "retained"]) prepareFinishSession(fixture, slug);
			for (const slug of ["eligible", "dirty", "live", "retained"]) backdateSession(fixture, slug);
			const livePath = sessionMetadataPath(fixture.checkout, "live");
			const liveMetadata = JSON.parse(readFileSync(livePath, "utf8"));
			liveMetadata.activeOperations = [{ id: "test-live", pid: process.pid, hostname: hostname(), startedAt: liveMetadata.createdAt }];
			writeFileSync(livePath, JSON.stringify(liveMetadata));
			writeFileSync(join(fixture.worktrees, "dirty", "WIP"), "keep me\n");
			const before = readFileSync(sessionMetadataPath(fixture.checkout, "eligible"), "utf8");
			const indexPath = git(join(fixture.worktrees, "eligible"), "rev-parse", "--git-path", "index");
			const indexBefore = readFileSync(indexPath).toString("hex");
			const args = ["batch", "finish", "--inactive-for", "7d", "--exclude", "retained", "--keep-branch", "--dry-run", "--json"];
			const preview = runCli(fixture.checkout, args);
			expect(preview.status).toBe(0);
			const result = JSON.parse(preview.stdout);
			expect(result.keepBranch).toBe(true);
			const outcomes = Object.fromEntries(result.resources.map((resource: { slug: string; reason: string }) => [resource.slug, resource.reason]));
			expect(outcomes.eligible).toBe("eligible");
			expect(outcomes.recent).toBe("recent-activity");
			expect(outcomes.dirty).toBe("dirty");
			expect(outcomes.live).toBe("live-operation");
			expect(outcomes.retained).toBe("excluded");
			expect(runCli(fixture.checkout, ["eligible", "list", "--inspect", "--json"]).status).toBe(0);
			expect(runCli(fixture.checkout, ["list", "--json"]).status).toBe(0);
			const polled = runCli(fixture.checkout, args);
			expect(polled.status).toBe(0);
			expect(JSON.parse(polled.stdout).resources.find((resource: { slug: string }) => resource.slug === "eligible").reason).toBe("eligible");
			expect(readFileSync(sessionMetadataPath(fixture.checkout, "eligible"), "utf8")).toBe(before);
			expect(readFileSync(indexPath).toString("hex")).toBe(indexBefore);
			for (const slug of ["eligible", "recent", "dirty", "live", "retained"]) {
				expect(existsSync(join(fixture.worktrees, slug))).toBe(true);
				expect(git(fixture.checkout, "branch", "--list", `agent/${slug}`)).toContain(`agent/${slug}`);
			}
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	}, 60000);

	it("matches listed engagement despite fresh file/checkout timestamps and refuses ignored or uncertain evidence", () => {
		const fixture = createRepositoryFixture();
		try {
			const { worktree } = startManagedSession(fixture, "external");
			backdateSession(fixture, "external");
			const args = ["batch", "finish", "--inactive-for", "7d", "--dry-run", "--json"];
			const reason = (env: Record<string, string> = {}) => {
				const result = runCli(fixture.checkout, args, env);
				expect(result.status).toBe(0);
				return JSON.parse(result.stdout).resources[0].reason;
			};
			expect(reason()).toBe("eligible");
			const now = new Date();
			utimesSync(join(worktree, "README.md"), now, now);
			expect(reason()).toBe("eligible");
			backdateSession(fixture, "external");
			git(worktree, "checkout", "--detach", "HEAD");
			git(worktree, "checkout", "agent/external");
			expect(reason()).toBe("eligible");
			mkdirSync(join(worktree, ".worktrees"));
			writeFileSync(join(worktree, ".worktrees", "ignored-notes"), "retain\n");
			expect(reason()).toBe("ignored-local-data");
			rmSync(join(worktree, ".worktrees"), { recursive: true });
			const path = sessionMetadataPath(fixture.checkout, "external");
			const metadata = JSON.parse(readFileSync(path, "utf8"));
			metadata.activeOperations = [{ id: "interrupted", pid: 2147483647, hostname: hostname(), startedAt: metadata.createdAt }];
			writeFileSync(path, JSON.stringify(metadata));
			const saved = readFileSync(path, "utf8");
			expect(reason()).toBe("uncertain-operation");
			expect(readFileSync(path, "utf8")).toBe(saved);
			metadata.activeOperations = [];
			writeFileSync(path, JSON.stringify(metadata));
			const bin = join(fixture.root, "no-lsof");
			mkdirSync(bin);
			writeFileSync(join(bin, "lsof"), "#!/bin/sh\nexit 1\n");
			chmodSync(join(bin, "lsof"), 0o755);
			expect(reason({ PATH: `${bin}:${process.env.PATH}` })).toBe("unknown-process-evidence");
			expect(runCli(fixture.checkout, ["batch", "finish", "--inactive-for", "7d", "--force"]).status).toBe(64);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	}, 60000);

	it("refuses a real unmanaged process with cwd in the selected worktree", () => {
		const fixture = createRepositoryFixture();
		let child: ReturnType<typeof spawn> | undefined;
		try {
			const { worktree } = startManagedSession(fixture, "occupied");
			backdateSession(fixture, "occupied");
			child = spawn("node", ["-e", "setInterval(() => {}, 1000)"], { cwd: worktree, stdio: "ignore" });
			const result = runCli(fixture.checkout, ["batch", "finish", "--inactive-for", "7d", "--dry-run", "--json"]);
			expect(result.status).toBe(0);
			expect(JSON.parse(result.stdout).resources[0].reason).toBe("live-cwd");
		} finally {
			child?.kill();
			rmSync(fixture.root, { recursive: true, force: true });
		}
	});

	it("tracks meaningful managed work without treating status as activity", () => {
		const fixture = createRepositoryFixture();
		try {
			startManagedSession(fixture, "working");
			const path = sessionMetadataPath(fixture.checkout, "working");
			const metadata = JSON.parse(readFileSync(path, "utf8"));
			expect(Number.isFinite(Date.parse(metadata.lastWorkAt))).toBe(true);
			expect(metadata.activeOperations.length).toBe(0);
			const before = readFileSync(path, "utf8");
			expect(runCli(fixture.checkout, ["working", "list", "--inspect", "--json"]).status).toBe(0);
			expect(readFileSync(path, "utf8")).toBe(before);
			metadata.lastWorkAt = "2000-01-01T00:00:00Z";
			writeFileSync(path, JSON.stringify(metadata));
			expect(runCli(fixture.checkout, ["working", "launch"]).status).toBe(0);
			const after = JSON.parse(readFileSync(path, "utf8"));
			expect(Date.parse(after.lastWorkAt) > Date.parse(metadata.lastWorkAt)).toBe(true);
			expect(after.activeOperations.length).toBe(0);
			const bin = join(fixture.root, "fake-devenv");
			mkdirSync(bin);
			const observed = join(fixture.root, "activity-during-run");
			writeFileSync(join(bin, "devenv"), `#!/bin/sh
node -e '
  const fs = require("node:fs");
  const m = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
  fs.writeFileSync(process.argv[2], String(m.activeOperations.length));
  m.activeOperations.push({ ...m.activeOperations[0], id: "concurrent-work" });
  fs.writeFileSync(process.argv[1], JSON.stringify(m));
' ${tomlString(path)} ${tomlString(observed)}
exit 7\n`);
			chmodSync(join(bin, "devenv"), 0o755);
			const trace = join(fixture.root, "activity-trace");
			const failed = runCli(fixture.checkout, ["working", "run", "any-command"], { PATH: `${bin}:${process.env.PATH}`, GIT_TRACE: trace });
			expect(failed.status).toBe(7);
			expect(readFileSync(observed, "utf8")).toBe("1");
			const settled = JSON.parse(readFileSync(path, "utf8"));
			expect(settled.activeOperations.map((entry: { id: string }) => entry.id)).toEqual(["concurrent-work"]);
			// One common directory lookup per independent lock, and a fresh
			// registration check before spawning the child.
			const calls = readFileSync(trace, "utf8").split("\n");
			expect(calls.filter((line) => line.endsWith("built-in: git rev-parse --git-common-dir"))).toHaveLength(2);
			expect(calls.filter(line => line.endsWith("worktree list --porcelain -z"))).toHaveLength(1);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});
});

describe("state-first inactive batch apply", () => {
	it("respects colour and NO_COLOR in human apply without adding cursor controls to pipes", () => {
		const fixture = setup();
		try {
			const args = [...fixture.args, "--expected", fixture.receipt, "--yes"];
			const forced = runCli(fixture.checkout, [...args, "--color=always"], { NO_COLOR: "1" });
			expect(forced.status).toBe(0); expect(/\u001b\[[0-9;]*m/.test(forced.stdout)).toBe(true);
			expect(/\u001b\[\d+A/.test(forced.stdout)).toBe(false);
			const never = runCli(fixture.checkout, [...args, "--color=never"]);
			expect(never.status).toBe(0); expect((never.stdout + never.stderr).includes("\u001b")).toBe(false);
			const terminal = join(fixture.root, "terminal.mjs");
			writeFileSync(terminal, `for (const stream of [process.stdout, process.stderr]) Object.defineProperties(stream, { isTTY: { value: true }, columns: { value: 100 }, rows: { value: 30 } });`);
			const env = { NODE_OPTIONS: `--import=${terminal}`, TERM: "xterm-256color", NO_COLOR: "1" };
			const muted = runCli(fixture.checkout, args, env);
			expect(muted.status).toBe(0); expect(/\u001b\[[0-9;]*m/.test(muted.stdout)).toBe(false);
			const auto = runCli(fixture.checkout, args, { ...env, NO_COLOR: "" });
			expect(auto.status).toBe(0); expect(/\u001b\[[0-9;]*m/.test(auto.stdout)).toBe(true);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("keeps default apply compact and puts approved paths and successful checks behind verbose", () => {
		const fixture = setup();
		try {
			const args = [...fixture.args, "--expected", fixture.receipt, "--yes", "--color=never"];
			const quiet = runCli(fixture.checkout, args);
			expect(quiet.status).toBe(0); expect(quiet.stdout.includes(fixture.worktrees)).toBe(false);
			expect(quiet.stderr.includes("STARTED")).toBe(false);
			const verbose = runCli(fixture.checkout, [...args, "--verbose"]);
			expect(verbose.status).toBe(0); expect(verbose.stdout).toContain(join(realpathSync(fixture.worktrees), "human"));
			expect(verbose.stderr).toContain("STARTED apply:human");
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("keeps live row positions stable and bounds redraws after resize without dropping final identities", () => {
		const renderer = resolve("modules/flake/agent-session/batch-output.ts");
		const script = `import { BatchOutput } from ${tomlString(renderer)};
let columns = 120, rows = 60;
Object.defineProperties(process.stdout, { isTTY: { value: true }, columns: { get: () => columns }, rows: { get: () => rows } });
const write = process.stdout.write.bind(process.stdout), chunks = [];
process.stdout.write = (text) => { chunks.push(String(text)); return true; };
const targets = Array.from({length: 40}, (_, i) => ({slug: 'session' + i, worktreePath: '/fixture/' + i}));
const output = new BatchOutput(targets, {color: 'never'});
output.start(); const before = chunks.at(-1);
output.checking('session0'); output.removing('session0'); const during = chunks.at(-1);
columns = 36; rows = 8; const start = chunks.length;
output.checking('session1'); const resized = chunks.slice(start).join('');
const outcomes = targets.map(target => ({...target, outcome: 'finished', reason: 'confirmed-removal'}));
for (const outcome of outcomes) { output.checking(outcome.slug); output.removing(outcome.slug); output.complete(outcome); }
const final = output.finish(outcomes);
write(JSON.stringify({before, during, resized, after: chunks.slice(start).join(''), final}));`;
		const result = spawnSync("node", ["--input-type=module", "-e", script], { encoding: "utf8", env: { ...process.env, TERM: "xterm-256color" } });
		expect(result.status).toBe(0);
		const captured = JSON.parse(result.stdout);
		expect(captured.before.split("\n").findIndex((line: string) => line.startsWith("session30"))).toBe(captured.during.split("\n").findIndex((line: string) => line.startsWith("session30")));
		expect(captured.during).toContain("Removing");
		expect(/\u001b\[\d+A/.test(captured.resized)).toBe(false);
		const moves = [...captured.after.matchAll(/\u001b\[(\d+)A/g)].map((match) => Number(match[1]));
		expect(moves.every((height) => height <= 6)).toBe(true);
		for (let i = 0; i < 40; i++) expect(captured.final).toContain(`session${i}\n`);
		expect(captured.final.split("\n").every((line: string) => [...line].length < 36)).toBe(true);
		expect(captured.final.includes("…")).toBe(false);
	});

	it("updates an approved resource live on a narrow terminal and truthfully reports already-absent replay", () => {
		const fixture = setup();
		try {
			const args = [...fixture.args, "--expected", fixture.receipt, "--yes", "--color=never"];
			const result = runFixtureOnTerminal(fixture, ["node", cliScript, ...args], "", "", { TERM: "xterm-256color", TEST_PTY_ROWS: "10", TEST_PTY_COLUMNS: "36" });
			expect(result.status).toBe(0); expect(result.answered).toBe(false);
			for (const word of ["Checking", "Removing", "Removed"]) expect(result.output).toContain(word);
			expect(/\u001b\[\d+A/.test(result.output)).toBe(true);
			const replay = runCli(fixture.checkout, args);
			expect(replay.status).toBe(0); expect(replay.stdout).toContain("Already absent");
			expect(replay.stdout).toContain("1 already absent");
			expect(git(fixture.checkout, "branch", "--list", "agent/human")).toContain("agent/human");
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("reports an empty approved selection without inventing resource rows", () => {
		const fixture = setup([]);
		try {
			const result = runCli(fixture.checkout, [...fixture.args, "--expected", fixture.receipt, "--yes", "--color=never"]);
			expect(result.status).toBe(0); expect(result.stdout).toContain("No approved resources");
			expect(result.stdout).toContain("0 removed"); expect(result.stdout.includes("Waiting")).toBe(false);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("announces apply inspection before a blocked receipt-context query", async () => {
		const fixture = setup();
		const release = join(fixture.root, "release"), marker = join(fixture.root, "checking");
		try {
			const bin = join(fixture.root, "slow-bin"); mkdirSync(bin);
			const executable = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
			writeFileSync(join(bin, "git"), `#!/bin/sh\ncase "$*" in *'rev-parse --git-common-dir'*) touch ${tomlString(marker)}; while [ ! -f ${tomlString(release)} ]; do sleep 0.02; done ;; esac\nexec ${tomlString(executable)} "$@"\n`, { mode: 0o755 });
			const child = spawn("node", [cliScript, ...fixture.args, "--expected", fixture.receipt, "--yes", "--color=never"], { cwd: fixture.checkout, env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, AGENT_SESSION_CONFIG: runtimeConfigPath(fixture.checkout) }, stdio: ["ignore", "pipe", "pipe"] });
			let stdout = "", stderr = ""; child.stdout.on("data", (data) => stdout += data); child.stderr.on("data", (data) => stderr += data);
			const closed = new Promise<number | null>((resolve) => child.once("close", resolve));
			try {
				const deadline = Date.now() + 15000;
				while (!existsSync(marker) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
				expect(existsSync(marker)).toBe(true); expect(stderr).toContain("Checking approved cleanup"); expect(stdout).toBe("");
			} finally { writeFileSync(release, "continue\n"); expect(await closed).toBe(0); }
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	function setup(slugs = ["human"]) {
		const fixture = createRepositoryFixture();
		writeConfig(fixture.checkout, "true");
		for (const slug of slugs) { prepareFinishSession(fixture, slug); backdateSession(fixture, slug); }
		const args = ["batch", "finish", "--inactive-for", "7d"];
		const preview = runCli(fixture.checkout, [...args, "--dry-run", "--json"]);
		if (preview.status !== 0) throw new Error(preview.stderr);
		const { resources, receipt } = JSON.parse(preview.stdout);
		expect(resources.map(({ slug, reason }: { slug: string; reason: string }) => [slug, reason]))
			.toEqual(slugs.map(slug => [slug, "eligible"]));
		return { ...fixture, args, receipt };
	}

	it("shows mixed confirmed, refused and uncertain outcomes and retains original native failure evidence", () => {
		const fixture = setup(["a-removed", "b-refused", "c-uncertain"]);
		try {
			const dirty = join(realpathSync(fixture.worktrees), "b-refused"), uncertain = join(realpathSync(fixture.worktrees), "c-uncertain");
			writeFileSync(join(dirty, "README.md"), "keep local edits\n");
			const bin = join(fixture.root, "native-bin"); mkdirSync(bin);
			const executable = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
			writeFileSync(join(bin, "git"), `#!/bin/sh\nif [ "$1" = worktree ] && [ "$2" = remove ] && [ "$4" = ${tomlString(uncertain)} ]; then rm "$4/README.md"; printf 'fixture stdout evidence\\n'; printf 'fixture native removal failed https://demo:secret@example.invalid/path\\n' >&2; exit 1; fi\nexec ${tomlString(executable)} "$@"\n`, { mode: 0o755 });
			const result = runCli(fixture.checkout, [...fixture.args, "--expected", fixture.receipt, "--yes", "--color=never"], { PATH: `${bin}:${process.env.PATH}` });
			expect(result.status).toBe(1);
			for (const word of ["Removed", "Refused", "Uncertain", "1 removed", "1 refused", "1 uncertain"]) expect(result.stdout).toContain(word);
			expect(result.stderr.split("fixture native removal failed").length).toBe(2);
			expect(result.stderr).toContain("fixture stdout evidence");
			expect(result.stderr.includes("secret")).toBe(false);
			expect(existsSync(join(fixture.worktrees, "a-removed"))).toBe(false);
			expect(existsSync(dirty)).toBe(true); expect(existsSync(uncertain)).toBe(true);
			expect(existsSync(join(uncertain, "README.md"))).toBe(false);
			for (const slug of ["a-removed", "b-refused", "c-uncertain"]) expect(git(fixture.checkout, "branch", "--list", `agent/${slug}`)).toContain(`agent/${slug}`);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("keeps the JSON apply envelope and structured events unstyled even with verbose forced colour", () => {
		const fixture = setup();
		try {
			const result = runCli(fixture.checkout, [...fixture.args, "--expected", fixture.receipt, "--yes", "--json", "--verbose", "--color=always"]);
			expect(result.status).toBe(0);
			expect((result.stdout + result.stderr).includes("\u001b")).toBe(false);
			const value = JSON.parse(result.stdout);
			expect(Object.keys(value).sort().join(",")).toBe("branchesModified,command,dryRun,keepBranch,partial,remoteAssetsModified,resources,success,version");
			expect(value.resources[0].outcome).toBe("finished");
			expect(value.keepBranch).toBe(true); expect(value.branchesModified).toBe(false);
			const events = result.stderr.trim().split("\n").map((line: string) => JSON.parse(line));
			expect(events.every((event: { type: string }) => event.type === "progress")).toBe(true);
			expect(events.map((event: { phase: string; status: string }) => `${event.phase}:${event.status}`).join(",")).toContain("apply:human:started");
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("finishes an approved inactive resource with a plain state table and counts, preserving its branch", () => {
		const fixture = createRepositoryFixture();
		try {
			const { worktree } = startManagedSession(fixture, "human");
			backdateSession(fixture, "human");
			const args = ["batch", "finish", "--inactive-for", "7d"];
			const preview = runCli(fixture.checkout, [...args, "--dry-run", "--json"]);
			expect(preview.status).toBe(0);
			const approved = JSON.parse(preview.stdout);
			expect(approved.resources.find((resource: { slug: string }) => resource.slug === "human").reason).toBe("eligible");
			const result = runCli(fixture.checkout, [...args, "--expected", approved.receipt, "--yes", "--color=never"]);
			expect(result.status).toBe(0);
			for (const word of ["SESSION", "STATE", "human", "Removed", "1 removed"]) expect(result.stdout).toContain(word);
			expect(result.stdout.includes(approved.receipt)).toBe(false);
			expect((result.stdout + result.stderr).includes("\u001b")).toBe(false);
			for (const noise of ["STARTED", "COMPLETED"]) expect(result.stderr.includes(noise)).toBe(false);
			expect(existsSync(worktree)).toBe(false);
			expect(git(fixture.checkout, "branch", "--list", "agent/human")).toContain("agent/human");
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});
});

describe("guarded inactive batch finish", () => {
	it("finishes only unchanged preview candidates, preserves branches and replays confirmed absence", () => {
		const fixture = createRepositoryFixture();
		try {
			const { worktree: donePath } = startManagedSession(fixture, "done");
			commitSessionWork(donePath);
			const doneHead = git(donePath, "rev-parse", "HEAD");
			for (const slug of ["changed", "late", "dirty", "live", "retained"]) prepareFinishSession(fixture, slug);
			for (const slug of ["done", "changed", "dirty", "live", "retained"]) backdateSession(fixture, slug);
			writeFileSync(join(fixture.worktrees, "dirty", "WIP"), "keep\n");
			const livePath = sessionMetadataPath(fixture.checkout, "live");
			const live = JSON.parse(readFileSync(livePath, "utf8"));
			live.activeOperations = [{ id: "live", pid: process.pid, hostname: hostname(), startedAt: live.createdAt }];
			writeFileSync(livePath, JSON.stringify(live));
			const common = ["batch", "finish", "--inactive-for", "7d", "--exclude", "retained"];
			const preview = runCli(fixture.checkout, [...common, "--dry-run", "--json"]);
			expect(preview.status).toBe(0);
			const receipt = JSON.parse(preview.stdout).receipt;
			expect(typeof receipt).toBe("string");
			writeFileSync(join(fixture.worktrees, "changed", "new-work"), "preserve\n");
			backdateSession(fixture, "late");
			const bin = join(fixture.root, "guard-bin");
			mkdirSync(bin);
			const executable = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
			const removals = join(fixture.root, "removals");
			const unrelated = join(fixture.root, "unrelated-inspected");
			const probes = join(fixture.root, "apply-probes");
			writeFileSync(join(bin, "git"), `#!/bin/sh
case "$PWD" in */late) printf blocked > ${tomlString(unrelated)}; exit 97;; esac
case "$1 $2" in
  '--no-optional-locks status') echo "$3 $PWD" >> ${tomlString(probes)} ;;
  'worktree remove') echo remove >> ${tomlString(probes)}; printf '%s\\n' "$*" >> ${tomlString(removals)} ;;
  'worktree list'|'rev-parse --git-common-dir') echo "$*" >> ${tomlString(probes)} ;;
esac
exec ${tomlString(executable)} "$@"\n`, { mode: 0o755 });
			const env = { PATH: `${bin}:${process.env.PATH}` };
			const args = [...common, "--expected", receipt, "--yes", "--json"];
			for (const invalid of [
				[...common, "--expected", receipt, "--json"],
				[...common, "--expected", `${receipt}x`, "--yes", "--json"],
				[...common, "--expected", `${receipt}.extra`, "--yes", "--json"],
				["batch", "finish", "--inactive-for", "8d", "--exclude", "retained", "--expected", receipt, "--yes", "--json"],
				["batch", "finish", "--inactive-for", "7d", "--expected", receipt, "--yes", "--json"],
			]) expect(runCli(fixture.checkout, invalid, env).status).toBe(64);
			const foreign = createRepositoryFixture();
			try {
				writeConfig(foreign.checkout, "/unused");
				expect(runCli(foreign.checkout, args).status).toBe(64);
			} finally { rmSync(foreign.root, { recursive: true, force: true }); }
			const apply = runCli(fixture.checkout, args, env);
			expect(apply.status).toBe(1);
			const result = JSON.parse(apply.stdout);
			expect(result.partial).toBe(true);
			expect(result.resources.length).toBe(2);
			const outcomes = Object.fromEntries(result.resources.map((resource: { slug: string; outcome: string }) => [resource.slug, resource.outcome]));
			expect(outcomes.done).toBe("finished");
			expect(outcomes.changed).toBe("refused");
			const calls = readFileSync(probes, "utf8").trim().split("\n");
			// One tracking inspection per target, plus detailed dirty evidence.
			const worktrees = realpathSync(fixture.worktrees);
			for (const slug of ["done", "changed"]) {
				expect(calls.filter(call => call === `--porcelain=v2 ${join(worktrees, slug)}`)).toHaveLength(1);
			}
			expect(calls).toContain(`--porcelain=v1 ${join(worktrees, "changed")}`);
			// Reuse topology for residual metadata, then rediscover it after unlink.
			const removal = calls.indexOf("remove");
			expect(removal).toBeGreaterThan(-1);
			expect(calls.slice(removal + 1, removal + 6)).toEqual([
				"rev-parse --git-common-dir", "worktree list --porcelain -z",
				"rev-parse --git-common-dir", // resolve the unlink path independently
				"rev-parse --git-common-dir", "worktree list --porcelain -z",
			]);
			expect(existsSync(join(fixture.worktrees, "done"))).toBe(false);
			expect(git(fixture.checkout, "rev-parse", "agent/done")).toBe(doneHead);
			expect(readFileSync(join(fixture.worktrees, "changed", "new-work"), "utf8")).toBe("preserve\n");
			for (const slug of ["changed", "late", "dirty", "live", "retained"]) expect(existsSync(join(fixture.worktrees, slug))).toBe(true);
			for (const slug of ["done", "changed", "late", "dirty", "live", "retained"]) expect(git(fixture.checkout, "branch", "--list", `agent/${slug}`)).toContain(`agent/${slug}`);
			const replay = runCli(fixture.checkout, args, env);
			expect(replay.status).toBe(1);
			expect(JSON.parse(replay.stdout).resources.find((resource: { slug: string }) => resource.slug === "done").outcome).toBe("absent");
			expect(readFileSync(removals, "utf8").trim().split("\n").length).toBe(1);
			expect(existsSync(unrelated)).toBe(false);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	}, 120000);

	it("reconciles a process killed after native removal without repeating that effect", () => {
		const fixture = createRepositoryFixture();
		try {
			const { worktree } = startManagedSession(fixture, "interrupted");
			backdateSession(fixture, "interrupted");
			const common = ["batch", "finish", "--inactive-for", "7d"];
			const receipt = JSON.parse(runCli(fixture.checkout, [...common, "--dry-run", "--json"]).stdout).receipt;
			const bin = join(fixture.root, "crash-bin"); mkdirSync(bin);
			const executable = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
			const removals = join(fixture.root, "removals");
			writeFileSync(join(bin, "git"), `#!/bin/sh\nif [ "$1 $2" = "worktree remove" ]; then printf attempted >> ${tomlString(removals)}; ${tomlString(executable)} "$@" || exit; kill -KILL "$PPID"; exit 0; fi\nexec ${tomlString(executable)} "$@"\n`, { mode: 0o755 });
			const env = { PATH: `${bin}:${process.env.PATH}` };
			const args = [...common, "--expected", receipt, "--yes", "--json"];
			const interrupted = runCli(fixture.checkout, args, env);
			expect(interrupted.signal).toBe("SIGKILL");
			expect(existsSync(worktree)).toBe(false);
			const recordPath = sessionMetadataPath(fixture.checkout, "interrupted");
			expect(existsSync(recordPath)).toBe(true);
			const saved = readFileSync(recordPath, "utf8");
			writeFileSync(recordPath, `${saved} `);
			const changed = runCli(fixture.checkout, args, env);
			expect(changed.status).toBe(1);
			expect(JSON.parse(changed.stdout).resources[0].outcome).toBe("refused");
			expect(readFileSync(recordPath, "utf8")).toBe(`${saved} `);
			writeFileSync(recordPath, saved);
			const replay = runCli(fixture.checkout, args, env);
			expect(replay.status).toBe(0);
			expect(JSON.parse(replay.stdout).resources[0].outcome).toBe("finished");
			expect(JSON.parse(replay.stdout).resources[0].reason).toBe("reconciled-removal");
			expect(readFileSync(removals, "utf8")).toBe("attempted");
			expect(git(fixture.checkout, "branch", "--list", "agent/interrupted")).toContain("agent/interrupted");
			expect(JSON.parse(runCli(fixture.checkout, args, env).stdout).resources[0].outcome).toBe("absent");
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	}, 60000);

	it("refuses uncertain partial removal and fresh native locks without force or pruning", () => {
		const fixture = createRepositoryFixture();
		try {
			const { worktree } = startManagedSession(fixture, "uncertain");
			backdateSession(fixture, "uncertain");
			const common = ["batch", "finish", "--inactive-for", "7d"];
			const receipt = JSON.parse(runCli(fixture.checkout, [...common, "--dry-run", "--json"]).stdout).receipt;
			const args = [...common, "--expected", receipt, "--yes", "--json"];
			git(fixture.checkout, "worktree", "lock", worktree);
			const locked = runCli(fixture.checkout, args);
			expect(locked.status).toBe(1);
			expect(JSON.parse(locked.stdout).resources[0].reason).toBe("worktree-locked");
			git(fixture.checkout, "worktree", "unlock", worktree);
			const bin = join(fixture.root, "fail-bin"); mkdirSync(bin);
			const executable = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
			const removals = join(fixture.root, "removals");
			writeFileSync(join(bin, "git"), `#!/bin/sh\nif [ "$1 $2" = "worktree remove" ]; then printf attempted >> ${tomlString(removals)}; echo 'native failure' >&2; exit 1; fi\nexec ${tomlString(executable)} "$@"\n`, { mode: 0o755 });
			const env = { PATH: `${bin}:${process.env.PATH}` };
			const failure = runCli(fixture.checkout, args, env);
			expect(failure.status).toBe(1);
			expect(JSON.parse(failure.stdout).resources[0].outcome).toBe("uncertain");
			rmSync(worktree, { recursive: true });
			const replay = runCli(fixture.checkout, args, env);
			expect(replay.status).toBe(1);
			expect(JSON.parse(replay.stdout).resources[0].outcome).toBe("refused");
			expect(readFileSync(removals, "utf8")).toBe("attempted");
			expect(git(fixture.checkout, "worktree", "list", "--porcelain")).toContain(worktree);
			expect(existsSync(sessionMetadataPath(fixture.checkout, "uncertain"))).toBe(true);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	}, 60000);

	it("rechecks new live activity and ignored data rather than trusting eligibility alone", () => {
		const fixture = createRepositoryFixture();
		try {
			writeConfig(fixture.checkout, "true");
			for (const slug of ["live-after-preview", "ignored-after-preview"]) {
				prepareFinishSession(fixture, slug);
				backdateSession(fixture, slug);
			}
			const common = ["batch", "finish", "--inactive-for", "7d"];
			const receipt = JSON.parse(runCli(fixture.checkout, [...common, "--dry-run", "--json"]).stdout).receipt;
			const path = sessionMetadataPath(fixture.checkout, "live-after-preview");
			const metadata = JSON.parse(readFileSync(path, "utf8"));
			metadata.activeOperations = [{ id: "new-live", pid: process.pid, hostname: hostname(), startedAt: new Date().toISOString() }];
			writeFileSync(path, JSON.stringify(metadata));
			const ignored = join(fixture.worktrees, "ignored-after-preview", ".worktrees");
			mkdirSync(ignored); writeFileSync(join(ignored, "notes"), "retain\n");
			const result = runCli(fixture.checkout, [...common, "--expected", receipt, "--yes", "--json"]);
			expect(result.status).toBe(1);
			const reasons = Object.fromEntries(JSON.parse(result.stdout).resources.map((resource: { slug: string; reason: string }) => [resource.slug, resource.reason]));
			expect(reasons["live-after-preview"]).toBe("live-operation");
			expect(reasons["ignored-after-preview"]).toBe("ignored-local-data");
			for (const slug of ["live-after-preview", "ignored-after-preview"]) expect(existsSync(join(fixture.worktrees, slug))).toBe(true);
			expect(existsSync(join(fixture.checkout, ".git", "agent-session", "retirements"))).toBe(false);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	}, 60000);

	it("does not infer unique ownership or absence from a directory-name convention", () => {
		const fixture = createRepositoryFixture();
		try {
			const { worktree } = startManagedSession(fixture, "selected");
			const aliasPath = sessionMetadataPath(fixture.checkout, "alias");
			const metadata = JSON.parse(readFileSync(sessionMetadataPath(fixture.checkout, "selected"), "utf8"));
			writeFileSync(aliasPath, JSON.stringify({ ...metadata, slug: "alias", branch: "agent/alias" }));
			const inspect = () => JSON.parse(runCli(fixture.checkout, ["list", "--inspect", "--worktree", worktree, "--json"]).stdout);
			expect(inspect().resourceState).toBe("inconsistent");
			git(fixture.checkout, "worktree", "remove", worktree);
			rmSync(sessionMetadataPath(fixture.checkout, "selected"));
			expect(inspect().resourceState).toBe("inconsistent");
			rmSync(aliasPath);
			writeFileSync(aliasPath, "{malformed");
			expect(inspect().resourceState).toBe("unknown");
			rmSync(aliasPath);
			expect(inspect().resourceState).toBe("absent");
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});
});

function commitSessionWork(worktree: string, content = "finished\n"): void {
	git(worktree, "config", "user.name", "Agent Session Test");
	git(worktree, "config", "user.email", "agent-session@example.invalid");
	writeFileSync(join(worktree, "finished.txt"), content);
	git(worktree, "add", "finished.txt");
	git(
		worktree,
		"-c",
		"commit.gpgsign=false",
		"commit",
		"-m",
		"Finish session work",
	);
}

function sessionMetadataPath(checkout: string, slug: string): string {
	return join(checkout, ".git", "agent-session", "sessions", `${slug}.json`);
}

function mergeSessionAndDeleteRemoteBranch(
	fixture: ReturnType<typeof createRepositoryFixture>,
	slug = "git-hygiene",
): void {
	git(fixture.seed, "fetch", "origin", `agent/${slug}`);
	git(
		fixture.seed,
		"-c",
		"commit.gpgsign=false",
		"merge",
		"--no-ff",
		`origin/agent/${slug}`,
		"-m",
		"Merge session",
	);
	git(fixture.seed, "push", "origin", "master");
	git(fixture.seed, "push", "origin", "--delete", `agent/${slug}`);
}

function createPullRequestFixture() {
	const fixture = createRepositoryFixture("agent-session-pr-");
	const branch = "review/auth";
	git(fixture.seed, "checkout", "-b", branch);
	commitSessionWork(fixture.seed);
	const head = git(fixture.seed, "rev-parse", "HEAD");
	git(fixture.seed, "push", "origin", branch, "HEAD:refs/pull/123/head");
	const repositoryUrl = "https://github.com/fixture/repo.git";
	// A GitHub identity with entirely local transport; no network or credentials.
	git(fixture.checkout, "config", `url.${fixture.remote}.insteadOf`, repositoryUrl);
	git(fixture.checkout, "remote", "set-url", "origin", repositoryUrl);
	git(fixture.checkout, "config", "push.default", "simple");
	const bin = installFixtureCLI(fixture);
	const ghLog = join(fixture.root, "gh-calls");
	const responsePath = join(fixture.root, "pr.json");
	const response = {
		number: 123, url: "https://github.com/fixture/repo/pull/123",
		state: "OPEN", isDraft: false, baseRefName: "master",
		headRefName: branch, headRefOid: head, isCrossRepository: false,
		headRepository: { name: "repo" }, headRepositoryOwner: { login: "fixture" },
	};
	writeFileSync(responsePath, JSON.stringify(response));
	writeFileSync(join(bin, "gh"), `#!/usr/bin/env node
import fs from 'node:fs';
fs.appendFileSync(${JSON.stringify(ghLog)}, JSON.stringify(process.argv.slice(2)) + '\\n');
if (process.env.FAKE_GH_FAILURE) { console.error(process.env.FAKE_GH_MESSAGE ?? 'gh: authentication required; run gh auth login'); process.exit(Number(process.env.FAKE_GH_EXIT ?? 1)); }
process.stdout.write(fs.readFileSync(${JSON.stringify(responsePath)}, 'utf8'));
`);
	chmodSync(join(bin, "gh"), 0o755);
	const agentLog = join(fixture.root, "agent-cwd");
	const prepareLog = join(fixture.root, "prepared");
	const agent = createFakeAgent(fixture.root, agentLog);
	writeConfig(fixture.checkout, agent, ["sh", "-c", `printf prepared > ${tomlString(prepareLog)}`]);
	const environment = { PATH: `${bin}:${process.env.PATH ?? ""}` };
	return { ...fixture, branch, head, response, responsePath, ghLog, agentLog, prepareLog, environment };
}

describe("recent-first inventory table", () => {
	const now = Date.parse("2026-11-15T12:00:00Z");

	function inventoryFixture(records: { slug: string; createdAt: string; lastWorkAt?: string }[]) {
		const fixture = createRepositoryFixture("agent-list-table-");
		writeConfig(fixture.checkout, "/unused");
		const store = join(fixture.checkout, ".git/agent-session/sessions");
		mkdirSync(store, { recursive: true });
		for (const record of records) {
			writeFileSync(join(store, `${record.slug}.json`), JSON.stringify({
				version: 1, branch: `agent/${record.slug}`,
				worktreePath: join(fixture.worktrees, record.slug),
				remote: "origin", defaultBranch: "master", conversation: null, ...record,
			}));
		}
		const clock = join(fixture.root, "clock.mjs");
		writeFileSync(clock, `Date.now = () => ${now};\n`);
		return { ...fixture, store, clock, environment: { NODE_OPTIONS: `--import=${clock}`, TZ: "UTC" } };
	}

	it("prints aligned rows newest first with creation fallback and stable ties in text and JSON", () => {
		const fixture = inventoryFixture([
			{ slug: "alpha", createdAt: "2000-01-01T00:00:00Z", lastWorkAt: "2026-11-15T09:00:00Z" },
			{ slug: "beta", createdAt: "2000-01-01T00:00:00Z", lastWorkAt: "2026-11-15T09:00:00Z" },
			{ slug: "fallback", createdAt: "2026-11-15T11:00:00Z" },
			{ slug: "newest", createdAt: "2000-01-01T00:00:00Z", lastWorkAt: "2026-11-15T11:58:00Z" },
			{ slug: "old", createdAt: "2000-01-01T00:00:00Z" },
		]);
		try {
			const before = readdirSync(fixture.store).map((name) => readFileSync(join(fixture.store, name), "utf8")).join("\n");
			const text = runCli(fixture.checkout, ["list"], fixture.environment);
			expect(text.status).toBe(0);
			expect(text.stdout).toBe([
				["SESSION", "BRANCH", "LAST ACTIVE"],
				["newest", "agent/newest", "2m ago"],
				["fallback", "agent/fallback", "1h ago"],
				["alpha", "agent/alpha", "3h ago"],
				["beta", "agent/beta", "3h ago"],
				["old", "agent/old", "2000-01-01"],
			].map(([slug, branch, active]) => `${slug.padEnd(8)}  ${branch.padEnd(14)}  ${active}\n`).join(""));
			const json = runCli(fixture.checkout, ["list", "--json"], fixture.environment);
			expect(json.status).toBe(0);
			const inventory = JSON.parse(json.stdout);
			expect(inventory.version).toBe(1);
			expect(inventory.command).toBe("list");
			expect(inventory.sessions.map((session: { slug: string }) => session.slug).join(",")).toBe("newest,fallback,alpha,beta,old");
			for (const session of inventory.sessions) {
				expect(Object.keys(session).sort().join(",")).toBe("branch,slug,worktreePath");
			}
			expect(readdirSync(fixture.store).map((name) => readFileSync(join(fixture.store, name), "utf8")).join("\n")).toBe(before);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("uses relative ages below a week and dates at or above a week", () => {
		const ages: [string, number, string][] = [
			["seconds", 30_000, "just now"],
			["minute", 60_000, "1m ago"],
			["hour", 3_600_000, "1h ago"],
			["day", 86_400_000, "1d ago"],
			["almost-week", 7 * 86_400_000 - 1, "6d ago"],
			["week", 7 * 86_400_000, "2026-11-08"],
			["older", 8 * 86_400_000, "2026-11-07"],
		];
		const fixture = inventoryFixture(ages.map(([slug, age]) => ({ slug, createdAt: new Date(now - age).toISOString() })));
		try {
			const result = runCli(fixture.checkout, ["list"], fixture.environment);
			expect(result.status).toBe(0);
			const lines = result.stdout.trimEnd().split("\n");
			expect(lines.length).toBe(ages.length + 1);
			for (const [slug, , expected] of ages) {
				expect(lines.find((line) => line.startsWith(`${slug} `))?.trimEnd().endsWith(`  ${expected}`)).toBe(true);
			}
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("stacks narrow inventory entries without truncating identities or branches, and keeps piped tables", () => {
		const slug = "a-session-with-a-very-long-name";
		const fixture = inventoryFixture([{ slug, createdAt: "2026-11-15T11:58:00Z" }]);
		try {
			const terminal = join(fixture.root, "terminal.mjs");
			writeFileSync(terminal, `import ${JSON.stringify(fixture.clock)};\nObject.defineProperties(process.stdout, { isTTY: { value: true }, columns: { value: 62 } });\n`);
			const tty = runCli(fixture.checkout, ["list", "--color=never"], { ...fixture.environment, NODE_OPTIONS: `--import=${terminal}` });
			expect(tty.status).toBe(0);
			const lines = tty.stdout.trimEnd().split("\n");
			expect(lines.length).toBe(3);
			expect(lines[0]).toBe(slug);
			expect(lines[1]).toContain(`Branch: agent/${slug}`);
			expect(lines[2]).toContain("Last active: 2m ago");
			expect(tty.stdout.includes("…")).toBe(false);
			expect(lines.every((line) => [...line].length <= 62)).toBe(true);
			const piped = runCli(fixture.checkout, ["list"], { ...fixture.environment, COLUMNS: "62" });
			expect(piped.status).toBe(0);
			expect(piped.stdout).toContain(`agent/${slug}`);
			expect(piped.stdout.includes("…")).toBe(false);
			expect(piped.stdout.includes("\u001b")).toBe(false);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("moves an older session first immediately after resume", () => {
		const fixture = createRepositoryFixture("agent-list-resume-");
		try {
			startManagedSession(fixture, "z-resumed");
			startManagedSession(fixture, "a-other");
			for (const [slug, date] of [["z-resumed", "2000-01-01"], ["a-other", "2001-01-01"]]) {
				const path = sessionMetadataPath(fixture.checkout, slug);
				const metadata = JSON.parse(readFileSync(path, "utf8"));
				writeFileSync(path, JSON.stringify({ ...metadata, createdAt: `${date}T00:00:00Z`, lastWorkAt: `${date}T00:00:00Z` }));
			}
			const names = () => JSON.parse(runCli(fixture.checkout, ["list", "--json"]).stdout).sessions.map((session: { slug: string }) => session.slug).join(",");
			expect(names()).toBe("a-other,z-resumed");
			expect(runCli(fixture.checkout, ["z-resumed", "resume"]).status).toBe(0);
			expect(names()).toBe("z-resumed,a-other");
			const text = runCli(fixture.checkout, ["list"]);
			expect(text.status).toBe(0);
			expect(text.stdout.split("\n")[1].startsWith("z-resumed ")).toBe(true);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});
});

describe("metadata-only inventory", () => {
	it("lists bindings without inspecting unrelated checkouts, then inspects only the named target", () => {
		const fixture = createRepositoryFixture("agent-inventory-");
		try {
			const { worktree } = startManagedSession(fixture, "target");
			expect(runCli(fixture.checkout, ["unrelated", "create"]).status).toBe(0);
			createOwnedBranch(worktree, "renamed-target");
			const metadataDirectory = join(fixture.checkout, ".git/agent-session/sessions");
			const before = readFileSync(join(metadataDirectory, "target.json"), "utf8");
			const registrations = git(fixture.checkout, "worktree", "list", "--porcelain");
			const bin = join(fixture.root, "guard-bin");
			mkdirSync(bin);
			const executable = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
			const marker = join(fixture.root, "unrelated-inspected");
			writeFileSync(join(bin, "git"), `#!/bin/sh\nif [ "$PWD" = ${tomlString(join(realpathSync(fixture.worktrees), "unrelated"))} ]; then printf blocked > ${tomlString(marker)}; exit 91; fi\nexec ${tomlString(executable)} "$@"\n`, { mode: 0o755 });
			const environment = { PATH: `${bin}:${process.env.PATH}` };
			const result = runCli(fixture.checkout, ["list", "--json"], environment);
			expect(result.status).toBe(0);
			const inventory = JSON.parse(result.stdout);
			expect(inventory.version).toBe(1);
			expect(inventory.command).toBe("list");
			expect(inventory.sessions.length).toBe(2);
			const target = inventory.sessions.find((s: { slug: string }) => s.slug === "target");
			expect(target.slug).toBe("target");
			expect(target.branch).toBe("agent/target");
			expect(target.worktreePath).toBe(worktree);
			expect(Object.keys(target).sort().join(",")).toBe("branch,slug,worktreePath");
			const selected = runCli(fixture.checkout, [target.slug, "list", "--inspect", "--json"], environment);
			expect(selected.status).toBe(0);
			expect(JSON.parse(selected.stdout).sessions[0].branch).toBe("renamed-target");
			expect(existsSync(marker)).toBe(false);
			expect(readFileSync(join(metadataDirectory, "target.json"), "utf8")).toBe(before);
			expect(git(fixture.checkout, "worktree", "list", "--porcelain")).toBe(registrations);
			expect(runCli(fixture.checkout, ["list"], environment).stdout).toContain("target");
			expect(runCli(fixture.checkout, ["list", "--refresh"], environment).status).toBe(64);
			expect(runCli(fixture.checkout, ["target", "list"], environment).status).toBe(64);
			expect(runCli(fixture.checkout, ["__complete", "targets"]).stdout).toContain("list");
			expect(runCli(fixture.checkout, ["__complete", "options:global-list"]).stdout).toContain("--json");
			const preview = runCli(fixture.checkout, [target.slug, "finish", "--keep-branch", "--dry-run", "--json"], environment);
			expect(preview.status).toBe(0);
			const receipt = JSON.parse(preview.stdout).plan.receipt;
			const finished = runCli(fixture.checkout, [target.slug, "finish", "--keep-branch", "--expected", receipt, "--yes"], environment);
			expect(finished.status).toBe(0);
			expect(existsSync(worktree)).toBe(false);
			expect(git(fixture.checkout, "branch", "--list", "renamed-target")).toContain("renamed-target");
			expect(existsSync(join(fixture.worktrees, "unrelated"))).toBe(true);
			expect(existsSync(marker)).toBe(false);
			const remaining = JSON.parse(runCli(fixture.checkout, ["list", "--json"], environment).stdout);
			expect(remaining.sessions.length).toBe(1);
			expect(remaining.sessions[0].slug).toBe("unrelated");
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("does not rediscover the Git namespace for every inventory record", () => {
		const fixture = createRepositoryFixture("agent-inventory-scale-");
		try {
			writeConfig(fixture.checkout, "/unused");
			const store = join(fixture.checkout, ".git/agent-session/sessions"), bin = join(fixture.root, "bin"), log = join(fixture.root, "git-calls");
			mkdirSync(store, { recursive: true }); mkdirSync(bin);
			const executable = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
			writeFileSync(join(bin, "git"), `#!/bin/sh\nprintf '%s\\n' "$*" >> ${tomlString(log)}\nexec ${tomlString(executable)} "$@"\n`, { mode: 0o755 });
			const populate = (count: number) => {
				for (let index = 0; index < count; index++) {
					const slug = `inventory-${index}`;
					writeFileSync(join(store, `${slug}.json`), JSON.stringify({ version: 1, slug, branch: `agent/${slug}`, worktreePath: join(fixture.worktrees, slug), remote: "origin", defaultBranch: "master", createdAt: "2026-10-26T00:00:00Z", conversation: null }));
				}
			};
			const measure = (count: number) => {
				populate(count); writeFileSync(log, "");
				const result = runCli(fixture.checkout, ["list", "--json"], { PATH: `${bin}:${process.env.PATH}` });
				expect(result.status).toBe(0);
				expect(JSON.parse(result.stdout).sessions.length).toBe(count);
				return readFileSync(log, "utf8").trim().split("\n").length;
			};
			const small = measure(2), large = measure(50);
			expect(large).toBe(small);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("does not misreport invalid or dangling metadata as an empty complete inventory", () => {
		const fixture = createRepositoryFixture("agent-inventory-invalid-");
		try {
			writeConfig(fixture.checkout, "/unused");
			expect(runCli(fixture.checkout, ["list", "--json"]).status).toBe(0);
			const store = join(fixture.checkout, ".git/agent-session/sessions");
			mkdirSync(store, { recursive: true });
			writeFileSync(join(store, "broken.json"), "{invalid");
			const broken = runCli(fixture.checkout, ["list", "--json"]);
			expect(broken.status).toBe(1);
			expect(broken.stdout).toBe("");
			rmSync(store, { recursive: true });
			symlinkSync(join(fixture.root, "missing-store"), store);
			const dangling = runCli(fixture.checkout, ["list", "--json"]);
			expect(dangling.status).toBe(1);
			expect(dangling.stdout).toBe("");
			expect(lstatSync(store).isSymbolicLink()).toBe(true);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});
});

describe("PR review session creation", () => {
	it("creates the exact PR source head with push tracking, metadata and a clean receipt (AC-1, AC-4)", () => {
		const fixture = createPullRequestFixture();
		try {
			const result = runCli(fixture.checkout, ["review-auth", "create", "--pr", "123", "--trust-pr", "--json"], fixture.environment);
			expect(result.status).toBe(0);
			const receipt = JSON.parse(result.stdout);
			expect(receipt.command).toBe("create");
			expect(receipt.dryRun).toBe(false);
			expect(receipt.session.branch).toBe(fixture.branch);
			expect(receipt.session.pr.number).toBe(123);
			expect(receipt.session.pr.url).toBe(fixture.response.url);
			expect(receipt.session.pr.baseBranch).toBe("master");
			expect(receipt.session.pr.headCommit).toBe(fixture.head);
			expect(receipt.session.pr.trustedHeadCommit).toBe(fixture.head);
			const worktree = receipt.session.worktreePath;
			expect(git(worktree, "rev-parse", "HEAD")).toBe(fixture.head);
			expect(git(worktree, "branch", "--show-current")).toBe(fixture.branch);
			expect(git(worktree, "rev-parse", "--abbrev-ref", "@{upstream}")).toBe(`origin/${fixture.branch}`);
			expect(git(worktree, "config", `branch.${fixture.branch}.pushRemote`)).toBe("origin");
			expect(existsSync(fixture.agentLog)).toBe(false);
			expect(readFileSync(fixture.prepareLog, "utf8")).toBe("prepared");
			const status = runCli(worktree, [".", "list", "--inspect", "--json"], fixture.environment);
			expect(status.status).toBe(0);
			expect(JSON.parse(status.stdout).sessions[0].publication).toBe("published");
			const ghCalls = readFileSync(fixture.ghLog, "utf8").trim().split("\n").map((line) => JSON.parse(line));
			expect(ghCalls.length).toBe(1);
			expect(ghCalls[0].slice(0, 5).join(" ")).toBe("pr view 123 --repo https://github.com/fixture/repo");
			expect(git(fixture.remote, "rev-parse", `refs/heads/${fixture.branch}`)).toBe(fixture.head);
			for (const line of result.stderr.trim().split("\n")) expect(JSON.parse(line).type).toBe("progress");
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	for (const [answer, slotAppears] of [["yes\n", false], ["no\n", false], ["\n", false], ["EOF", false], ["yes\n", true]] as const) {
		it(`requires commit-specific terminal consent before PR execution: ${JSON.stringify(answer)}, slotAppears=${slotAppears} (AC-11)`, () => {
			const fixture = createPullRequestFixture();
			try {
				const driver = `
import errno, json, os, pty, select, subprocess, sys, time
master, slave = pty.openpty()
child = subprocess.Popen(json.loads(sys.argv[1]), stdin=slave, stderr=slave, stdout=subprocess.PIPE)
os.close(slave)
output = b''
answered = False
safe_before_consent = False
lock_held = False
try:
    deadline = time.monotonic() + 20
    while time.monotonic() < deadline:
        if select.select([master], [], [], 0.05)[0]:
            try:
                chunk = os.read(master, 65536)
            except OSError as error:
                if error.errno == errno.EIO:
                    break
                raise
            if not chunk:
                break
            output += chunk
            if b'[y/N]' in output and not answered:
                with open(sys.argv[3]) as owner:
                    lock_held = json.load(owner).get('pid') == child.pid
                safe_before_consent = not any(os.path.exists(path) for path in sys.argv[4:8])
                if sys.argv[8] == 'true':
                    os.mkdir(sys.argv[6])
                os.write(master, b'\\x04' if sys.argv[2] == 'EOF' else sys.argv[2].encode())
                answered = True
        elif child.poll() is not None:
            break
    else:
        raise TimeoutError('PR trust confirmation did not complete')
    stdout, _ = child.communicate(timeout=5)
    print(json.dumps({'status': child.returncode, 'output': output.decode(errors='replace'),
                      'stdout': stdout.decode(), 'answered': answered,
                      'safeBeforeConsent': safe_before_consent, 'lockHeld': lock_held}))
finally:
    if child.poll() is None:
        child.kill()
        child.wait()
    os.close(master)
`;
				const worktree = join(fixture.worktrees, "review-auth");
				const metadata = sessionMetadataPath(fixture.checkout, "review-auth");
				const result = spawnSync("python3", ["-c", driver,
					JSON.stringify(["node", cliScript, "review-auth", "create", "--pr", "123", "--json"]), answer,
					join(fixture.checkout, ".git", "agent-session", "operation.lock", "owner.json"),
					fixture.prepareLog, fixture.agentLog, worktree, metadata, String(slotAppears),
				], { cwd: fixture.checkout, encoding: "utf8", env: { ...process.env, ...fixture.environment, AGENT_SESSION_CONFIG: runtimeConfigPath(fixture.checkout) } });
				expect(result.status).toBe(0);
				const terminal = JSON.parse(result.stdout);
				expect(terminal.answered).toBe(true);
				expect(terminal.safeBeforeConsent).toBe(true);
				expect(terminal.lockHeld).toBe(true);
				expect(terminal.output).toContain(fixture.response.url);
				expect(terminal.output).toContain(fixture.head);
				const accepted = answer === "yes\n" && !slotAppears;
				expect(terminal.status).toBe(accepted ? 0 : 1);
				expect(existsSync(fixture.prepareLog)).toBe(accepted);
				expect(existsSync(worktree)).toBe(accepted || slotAppears);
				expect(existsSync(metadata)).toBe(accepted);
				expect(existsSync(fixture.agentLog)).toBe(false);
				if (accepted) {
					expect(JSON.parse(terminal.stdout).session.pr.trustedHeadCommit).toBe(fixture.head);
					expect(git(worktree, "rev-parse", "HEAD")).toBe(fixture.head);
				} else {
					expect(terminal.stdout).toBe("");
					expect(terminal.output).toContain(slotAppears ? "changed" : "cancelled");
					expect(git(fixture.checkout, "branch", "--list", fixture.branch)).toBe("");
				}
			} finally { rmSync(fixture.root, { recursive: true, force: true }); }
		});
	}

	it("previews an unresolved PR offline without trust, GitHub, remote queries, or mutations (AC-15)", () => {
		const fixture = createPullRequestFixture();
		try {
			const realGit = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8", env: process.env }).stdout.trim();
			const gitLog = join(fixture.root, "network-attempts");
			const bin = join(fixture.root, "bin");
			writeFileSync(join(bin, "git"), `#!/usr/bin/env bash
for arg in "$@"; do
  case "$arg" in fetch|ls-remote|push) printf '%s\\n' "$*" >> ${tomlString(gitLog)}; exit 91 ;; esac
done
exec ${tomlString(realGit)} "$@"
`);
			chmodSync(join(bin, "git"), 0o755);
			const before = {
				index: readFileSync(join(fixture.checkout, ".git", "index")).toString("hex"),
				config: readFileSync(join(fixture.checkout, ".git", "config"), "utf8"),
			};
			const newer = new Date(Date.now() + 5000);
			utimesSync(join(fixture.checkout, "README.md"), newer, newer);
			// This unrelated branch must not collide with an unresolved PR branch.
			git(fixture.checkout, "branch", "agent/review-auth");
			const refs = git(fixture.checkout, "show-ref");
			for (const flags of [["--json"], ["--json", "--trust-pr"], []]) {
				const result = runCli(fixture.checkout, ["review-auth", "create", "--pr", "987", "--dry-run", ...flags], { ...fixture.environment, FAKE_GH_FAILURE: "1" });
				expect(result.status).toBe(0);
				if (flags.includes("--json")) {
					const preview = JSON.parse(result.stdout);
					expect(preview.dryRun).toBe(true);
					expect(preview.plan.pr.number).toBe(987);
					expect(preview.plan.pr.resolved).toBe(false);
					expect(preview.plan.pr.url).toBe(null);
					expect(preview.plan.pr.headCommit).toBe(null);
					expect(preview.plan.branch).toBe(null);
					expect(preview.plan.base).toBe(null);
					expect(preview.plan.agentLaunch).toBe(false);
				} else {
					expect(result.stdout).toContain("987");
					expect(result.stdout).toContain("unresolved");
				}
			}
			expect(existsSync(fixture.ghLog)).toBe(false);
			expect(existsSync(gitLog)).toBe(false);
			expect(existsSync(fixture.prepareLog)).toBe(false);
			expect(existsSync(fixture.worktrees)).toBe(false);
			expect(existsSync(join(fixture.checkout, ".git", "agent-session"))).toBe(false);
			expect(git(fixture.checkout, "show-ref")).toBe(refs);
			expect(readFileSync(join(fixture.checkout, ".git", "index")).toString("hex")).toBe(before.index);
			expect(readFileSync(join(fixture.checkout, ".git", "config"), "utf8")).toBe(before.config);
			git(fixture.checkout, "symbolic-ref", "--delete", "refs/remotes/origin/HEAD");
			const uncached = runCli(fixture.checkout, ["review-auth", "create", "--pr", "987", "--dry-run", "--json"], fixture.environment);
			expect(uncached.status).toBe(1);
			expect(uncached.stderr).toContain("No cached default branch");
			expect(existsSync(gitLog)).toBe(false);
			expect(existsSync(fixture.ghLog)).toBe(false);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	for (const flags of [[], ["-c"]]) {
		it(`accepts a draft PR without changing its readiness: ${flags.length ? "independent" : "review"} (AC-12)`, () => {
			const fixture = createPullRequestFixture();
			try {
				const draft = JSON.stringify({ ...fixture.response, isDraft: true });
				writeFileSync(fixture.responsePath, draft);
				const args = ["draft-check", "create", "--pr", "123", ...flags, "--trust-pr"];
				const created = runCli(fixture.checkout, [...args, "--json"], fixture.environment);
				expect(created.status).toBe(0);
				const metadata = JSON.parse(created.stdout).session;
				expect(metadata.pr.isDraft).toBe(true);
				expect(metadata.pr.state).toBe("OPEN");
				expect(git(metadata.worktreePath, "rev-parse", "HEAD")).toBe(fixture.head);
				expect(runCli(fixture.checkout, args, fixture.environment).stdout).toContain("DRAFT");
				expect(readFileSync(fixture.responsePath, "utf8")).toBe(draft);
				const calls = readFileSync(fixture.ghLog, "utf8").trim().split("\n").map((line) => JSON.parse(line));
				expect(calls.length).toBe(1);
				expect(calls[0].slice(0, 2).join(" ")).toBe("pr view");
				expect(existsSync(fixture.agentLog)).toBe(false);
			} finally { rmSync(fixture.root, { recursive: true, force: true }); }
		});
	}

	it("cleans up its own published local branch without deleting the remote PR branch", () => {
		const fixture = createPullRequestFixture();
		try {
			expect(runCli(fixture.checkout, ["review-auth", "create", "--pr", "123", "--trust-pr"], fixture.environment).status).toBe(0);
			const finished = runCli(fixture.checkout, ["review-auth", "finish", "--delete-branches", "--yes"], fixture.environment);
			expect(finished.status).toBe(0);
			expect(existsSync(join(fixture.worktrees, "review-auth"))).toBe(false);
			expect(existsSync(sessionMetadataPath(fixture.checkout, "review-auth"))).toBe(false);
			expect(git(fixture.checkout, "branch", "--list", fixture.branch)).toBe("");
			expect(git(fixture.remote, "rev-parse", `refs/heads/${fixture.branch}`)).toBe(fixture.head);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("refuses normal cleanup of unpushed review fixes", () => {
		const fixture = createPullRequestFixture();
		try {
			expect(runCli(fixture.checkout, ["review-auth", "create", "--pr", "123", "--trust-pr"], fixture.environment).status).toBe(0);
			const worktree = join(fixture.worktrees, "review-auth");
			writeFileSync(join(worktree, "fix.txt"), "review fix\n");
			git(worktree, "add", "fix.txt");
			git(worktree, "-c", "user.name=Review", "-c", "user.email=review@example.invalid", "-c", "commit.gpgsign=false", "commit", "-m", "Review fix");
			const finished = runCli(fixture.checkout, ["review-auth", "finish", "--delete-branches", "--yes"], fixture.environment);
			expect(finished.status).toBe(1);
			expect(finished.stderr).toContain("unpushed commits");
			expect(existsSync(worktree)).toBe(true);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("rolls back only newly created session assets when PR preparation fails (AC-19)", () => {
		const fixture = createPullRequestFixture();
		try {
			writeConfig(fixture.checkout, "unused-agent", ["sh", "-c", "echo PR-prepare-failed >&2; exit 7"]);
			git(fixture.checkout, "branch", "keep-me");
			const result = runCli(fixture.checkout, ["review-auth", "create", "--pr", "123", "--trust-pr", "--json"], fixture.environment);
			expect(result.status).toBe(1);
			expect(result.stderr).toContain("PR-prepare-failed");
			expect(result.stdout).toBe("");
			expect(existsSync(join(fixture.worktrees, "review-auth"))).toBe(false);
			expect(existsSync(sessionMetadataPath(fixture.checkout, "review-auth"))).toBe(false);
			expect(git(fixture.checkout, "branch", "--list", fixture.branch)).toBe("");
			expect(git(fixture.checkout, "rev-parse", "keep-me")).toBe(git(fixture.checkout, "rev-parse", "master"));
			expect(git(fixture.remote, "rev-parse", `refs/heads/${fixture.branch}`)).toBe(fixture.head);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("preserves a dangling session record instead of overwriting it during PR creation", () => {
		const fixture = createPullRequestFixture();
		try {
			const state = sessionMetadataPath(fixture.checkout, "review-auth");
			mkdirSync(join(fixture.checkout, ".git", "agent-session", "sessions"), { recursive: true });
			const missing = join(fixture.root, "missing-session-record");
			symlinkSync(missing, state);
			const result = runCli(fixture.checkout, ["review-auth", "create", "--pr", "123", "--trust-pr"], fixture.environment);
			expect(result.status).toBe(1);
			expect(readlinkSync(state)).toBe(missing);
			expect(existsSync(fixture.prepareLog)).toBe(false);
			expect(existsSync(join(fixture.worktrees, "review-auth"))).toBe(false);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("does not execute PR code without explicit trust", () => {
		const fixture = createPullRequestFixture();
		try {
			const result = runCli(fixture.checkout, ["review-auth", "create", "--pr", "123"], fixture.environment);
			expect(result.status).toBe(1);
			expect(result.stderr).toContain("--trust-pr");
			expect(existsSync(fixture.prepareLog)).toBe(false);
			expect(existsSync(fixture.agentLog)).toBe(false);
			expect(existsSync(sessionMetadataPath(fixture.checkout, "review-auth"))).toBe(false);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("refuses preexisting local branches that differ from the resolved PR head", () => {
		const fixture = createPullRequestFixture();
		try {
			git(fixture.checkout, "branch", fixture.branch);
			const before = git(fixture.checkout, "rev-parse", fixture.branch);
			const result = runCli(fixture.checkout, ["review-auth", "create", "--pr", "123", "--trust-pr"], fixture.environment);
			expect(result.status).toBe(1);
			expect(result.stderr).toContain("preexisting local branch");
			expect(git(fixture.checkout, "rev-parse", fixture.branch)).toBe(before);
			expect(existsSync(fixture.prepareLog)).toBe(false);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("identifies a PR branch already checked out elsewhere without moving it (AC-9)", () => {
		const fixture = createPullRequestFixture();
		try {
			const other = join(fixture.root, "other-review");
			git(fixture.checkout, "worktree", "add", "-b", fixture.branch, other);
			const before = git(other, "rev-parse", "HEAD");
			const result = runCli(fixture.checkout, ["review-auth", "create", "--pr", "123", "--trust-pr"], fixture.environment);
			expect(result.status).toBe(1);
			expect(result.stderr).toContain(other);
			expect(git(other, "rev-parse", "HEAD")).toBe(before);
			expect(existsSync(fixture.prepareLog)).toBe(false);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("reports GitHub authentication failure without allocation or execution (AC-20)", () => {
		const fixture = createPullRequestFixture();
		try {
			const result = runCli(fixture.checkout, ["review-auth", "create", "--pr", "123", "--trust-pr", "--json"], { ...fixture.environment, FAKE_GH_FAILURE: "1" });
			expect(result.status).toBe(1);
			expect(result.stderr).toContain("gh auth login");
			expect(result.stdout).toBe("");
			expect(existsSync(join(fixture.worktrees, "review-auth"))).toBe(false);
			expect(existsSync(fixture.prepareLog)).toBe(false);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("rejects a changed PR head between resolution and fetch before preparation", () => {
		const fixture = createPullRequestFixture();
		try {
			writeFileSync(fixture.responsePath, JSON.stringify({ ...fixture.response, headRefOid: git(fixture.checkout, "rev-parse", "master") }));
			const result = runCli(fixture.checkout, ["review-auth", "create", "--pr", "123", "--trust-pr"], fixture.environment);
			expect(result.status).toBe(1);
			expect(result.stderr).toContain("PR head changed");
			expect(existsSync(fixture.prepareLog)).toBe(false);
			expect(existsSync(sessionMetadataPath(fixture.checkout, "review-auth"))).toBe(false);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

});

function createForkPullRequestFixture() {
	const fixture = createPullRequestFixture();
	const fork = join(fixture.root, "fork.git");
	git(fixture.root, "clone", "--bare", fixture.remote, fork);
	const forkUrl = "https://github.com/contributor/repo.git";
	git(fixture.checkout, "config", `url.${fork}.insteadOf`, forkUrl);
	// Only the fork owns the source branch; the base retains the PR ref.
	git(fixture.remote, "update-ref", "-d", `refs/heads/${fixture.branch}`);
	writeFileSync(fixture.responsePath, JSON.stringify({ ...fixture.response,
		isCrossRepository: true, headRepositoryOwner: { login: "contributor" } }));
	const reject = join(fork, "hooks", "pre-receive");
	writeFileSync(reject, "#!/usr/bin/env bash\necho 'fork push denied' >&2\nexit 1\n");
	chmodSync(reject, 0o755);
	return { ...fixture, fork, forkUrl };
}

describe("PR URLs and fork sources", () => {
	it("resolves number and URL to the same canonical PR identity (AC-2)", () => {
		const fixture = createPullRequestFixture();
		try {
			const numbered = runCli(fixture.checkout, ["number-review", "create", "--pr", "123", "--trust-pr", "--json"], fixture.environment);
			expect(numbered.status).toBe(0);
			expect(runCli(fixture.checkout, ["number-review", "finish", "--delete-branches", "--yes"], fixture.environment).status).toBe(0);
			const byUrl = runCli(fixture.checkout, ["url-review", "create", "--pr", "https://github.com/FIXTURE/REPO/pull/123", "--trust-pr", "--json"], fixture.environment);
			expect(byUrl.status).toBe(0);
			expect(JSON.stringify(JSON.parse(byUrl.stdout).session.pr)).toBe(JSON.stringify(JSON.parse(numbered.stdout).session.pr));
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("rejects foreign-target URLs without GitHub lookup or session allocation (AC-13)", () => {
		const fixture = createPullRequestFixture();
		try {
			for (const flags of [["--trust-pr"], ["--dry-run"]]) {
				const result = runCli(fixture.checkout, ["foreign", "create", "--pr", "https://github.com/other/repo/pull/123", ...flags], fixture.environment);
				expect(result.status).toBe(1);
				expect(result.stderr).toContain("different repository");
			}
			expect(existsSync(fixture.ghLog)).toBe(false);
			expect(existsSync(fixture.worktrees)).toBe(false);
			expect(existsSync(fixture.prepareLog)).toBe(false);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("checks out a read-only fork and targets plain git push at its source, never the base (AC-3, AC-4)", () => {
		const fixture = createForkPullRequestFixture();
		try {
			const baseRefs = git(fixture.remote, "show-ref");
			const result = runCli(fixture.checkout, ["review-auth", "create", "--pr", fixture.response.url, "--trust-pr", "--json"], fixture.environment);
			expect(result.status).toBe(0);
			const metadata = JSON.parse(result.stdout).session;
			expect(metadata.pr.sourceRepository).toBe("contributor/repo");
			const source = metadata.pr.sourceRemote;
			expect(git(fixture.checkout, "config", `remote.${source}.url`)).toBe(fixture.forkUrl);
			expect(git(metadata.worktreePath, "rev-parse", "HEAD")).toBe(fixture.head);
			expect(git(metadata.worktreePath, "rev-parse", "--abbrev-ref", "@{push}")).toBe(`${source}/${fixture.branch}`);
			expect(git(metadata.worktreePath, "config", `branch.${fixture.branch}.pushRemote`)).toBe(source);
			writeFileSync(join(metadata.worktreePath, "fix.txt"), "review fix\n");
			git(metadata.worktreePath, "add", "fix.txt");
			git(metadata.worktreePath, "-c", "user.name=Review", "-c", "user.email=review@example.invalid", "-c", "commit.gpgsign=false", "commit", "-m", "Review fix");
			const pushed = spawnSync("git", ["push"], { cwd: metadata.worktreePath, encoding: "utf8", env: process.env });
			expect(pushed.status).toBe(1);
			expect(pushed.stderr).toContain("fork push denied");
			expect(git(fixture.fork, "rev-parse", `refs/heads/${fixture.branch}`)).toBe(fixture.head);
			expect(git(fixture.remote, "show-ref")).toBe(baseRefs);
			expect(existsSync(fixture.agentLog)).toBe(false);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("refreshes fork publication and cleans only local session assets", () => {
		const fixture = createForkPullRequestFixture();
		try {
			const result = runCli(fixture.checkout, ["review-auth", "create", "--pr", "123", "--trust-pr", "--json"], fixture.environment);
			expect(result.status).toBe(0);
			const metadata = JSON.parse(result.stdout).session;
			writeFileSync(join(fixture.seed, "next.txt"), "next\n");
			git(fixture.seed, "add", "next.txt");
			git(fixture.seed, "-c", "commit.gpgsign=false", "commit", "-m", "Advance fork");
			git(fixture.fork, "fetch", fixture.seed, fixture.branch);
			git(fixture.fork, "update-ref", `refs/heads/${fixture.branch}`, "FETCH_HEAD");
			const stale = runCli(fixture.checkout, ["review-auth", "list", "--inspect", "--json"], fixture.environment);
			expect(JSON.parse(stale.stdout).sessions[0].publication).toBe("published");
			const refreshed = runCli(fixture.checkout, ["review-auth", "list", "--inspect", "--refresh", "--json"], fixture.environment);
			expect(refreshed.status).toBe(0);
			expect(JSON.parse(refreshed.stdout).sessions[0].publication).toBe("behind");
			expect(runCli(fixture.checkout, ["review-auth", "finish", "--delete-branches", "--yes"], fixture.environment).status).toBe(0);
			expect(existsSync(metadata.worktreePath)).toBe(false);
			expect(git(fixture.fork, "rev-parse", `refs/heads/${fixture.branch}`)).toBe(git(fixture.seed, "rev-parse", "HEAD"));
			expect(git(fixture.checkout, "remote")).toContain(metadata.pr.sourceRemote);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("rolls back a newly allocated fork remote when preparation fails", () => {
		const fixture = createForkPullRequestFixture();
		try {
			writeConfig(fixture.checkout, "unused", ["sh", "-c", "exit 7"]);
			const before = readFileSync(join(fixture.checkout, ".git", "config"), "utf8");
			const result = runCli(fixture.checkout, ["review-auth", "create", "--pr", "123", "--trust-pr", "--json"], fixture.environment);
			expect(result.status).toBe(1);
			expect(result.stderr).toContain("Configured command exited with status 7");
			expect(result.stdout).toBe("");
			expect(readFileSync(join(fixture.checkout, ".git", "config"), "utf8")).toBe(before);
			expect(git(fixture.checkout, "branch", "--list", fixture.branch)).toBe("");
			expect(existsSync(join(fixture.worktrees, "review-auth"))).toBe(false);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("preserves a matching preexisting fork remote during rollback", () => {
		const fixture = createForkPullRequestFixture();
		try {
			git(fixture.checkout, "remote", "add", "contributor", fixture.forkUrl);
			writeConfig(fixture.checkout, "unused", ["sh", "-c", "exit 7"]);
			const before = readFileSync(join(fixture.checkout, ".git", "config"), "utf8");
			const result = runCli(fixture.checkout, ["review-auth", "create", "--pr", "123", "--trust-pr", "--json"], fixture.environment);
			expect(result.status).toBe(1);
			expect(result.stderr).toContain("Configured command exited with status 7");
			expect(readFileSync(join(fixture.checkout, ".git", "config"), "utf8")).toBe(before);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("refuses a fork fetch mapping that would push review fixes to another branch", () => {
		const fixture = createForkPullRequestFixture();
		try {
			git(fixture.fork, "update-ref", "refs/heads/master", fixture.head);
			git(fixture.checkout, "remote", "add", "contributor", fixture.forkUrl);
			git(fixture.checkout, "config", "remote.contributor.fetch", `+refs/heads/master:refs/remotes/contributor/${fixture.branch}`);
			git(fixture.checkout, "config", "push.default", "upstream");
			const before = readFileSync(join(fixture.checkout, ".git", "config"), "utf8");
			const result = runCli(fixture.checkout, ["review-auth", "create", "--pr", "123", "--trust-pr"], fixture.environment);
			expect(result.status).toBe(1);
			expect(result.stderr).toContain("source tracking");
			expect(readFileSync(join(fixture.checkout, ".git", "config"), "utf8")).toBe(before);
			expect(existsSync(fixture.prepareLog)).toBe(false);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("preserves preexisting refs in a proposed fork remote namespace", () => {
		const fixture = createForkPullRequestFixture();
		try {
			const savedRef = "refs/remotes/as-pr-review-auth/private-work";
			git(fixture.checkout, "update-ref", savedRef, "HEAD");
			const before = git(fixture.checkout, "show-ref");
			const result = runCli(fixture.checkout, ["review-auth", "create", "--pr", "123", "--trust-pr"], fixture.environment);
			expect(result.status).toBe(1);
			expect(result.stderr).toContain("existing source remote");
			expect(git(fixture.checkout, "show-ref")).toBe(before);
			expect(git(fixture.checkout, "remote")).toBe("origin");
			expect(existsSync(fixture.prepareLog)).toBe(false);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("refuses conflicting fork remote configuration instead of repointing it", () => {
		const fixture = createForkPullRequestFixture();
		try {
			git(fixture.checkout, "remote", "add", "contributor", fixture.forkUrl);
			git(fixture.checkout, "config", "remote.contributor.pushurl", "https://github.com/fixture/repo.git");
			const before = readFileSync(join(fixture.checkout, ".git", "config"), "utf8");
			const result = runCli(fixture.checkout, ["review-auth", "create", "--pr", "123", "--trust-pr"], fixture.environment);
			expect(result.status).toBe(1);
			expect(result.stderr).toContain("conflicting push URL");
			expect(readFileSync(join(fixture.checkout, ".git", "config"), "utf8")).toBe(before);
			expect(existsSync(fixture.prepareLog)).toBe(false);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});
});

describe("independent work from a PR", () => {
	for (const flag of ["-c", "--create-branch"]) {
		it(`creates agent/<slug> with ${flag} while leaving an occupied PR branch untouched (AC-5)`, () => {
			const fixture = createPullRequestFixture();
			try {
				git(fixture.checkout, "fetch", "origin");
				const occupied = join(fixture.root, "existing-review");
				git(fixture.checkout, "worktree", "add", "--track", "-b", fixture.branch, occupied, `origin/${fixture.branch}`);
				writeFileSync(join(occupied, "local-review.txt"), "keep my review\n");
				const sourceConfig = readFileSync(join(fixture.checkout, ".git", "config"), "utf8");
				const result = runCli(fixture.checkout, ["followup", "create", "--pr", "123", flag, "--trust-pr", "--json"], fixture.environment);
				expect(result.status).toBe(0);
				const metadata = JSON.parse(result.stdout).session;
				expect(metadata.branch).toBe("agent/followup");
				expect(metadata.pr.mode).toBe("independent");
				expect(metadata.pr.headBranch).toBe(fixture.branch);
				expect(git(metadata.worktreePath, "rev-parse", "HEAD")).toBe(fixture.head);
				expect(git(metadata.worktreePath, "for-each-ref", "--format=%(upstream)", "refs/heads/agent/followup")).toBe("");
				expect(readFileSync(join(fixture.checkout, ".git", "config"), "utf8")).toBe(sourceConfig);
				expect(readFileSync(join(occupied, "local-review.txt"), "utf8")).toBe("keep my review\n");
				expect(git(occupied, "rev-parse", "HEAD")).toBe(fixture.head);
				const status = runCli(metadata.worktreePath, [".", "list", "--inspect", "--json"], fixture.environment);
				expect(status.status).toBe(0);
				expect(JSON.parse(status.stdout).sessions[0].publication).toBe("unpublished");
				expect(runCli(fixture.checkout, ["followup", "finish", "--delete-branches", "--yes"], fixture.environment).status).toBe(1);
				expect(existsSync(metadata.worktreePath)).toBe(true);
				expect(runCli(fixture.checkout, ["followup", "finish", "--keep-branch", "--yes"], fixture.environment).status).toBe(0);
				expect(git(fixture.checkout, "rev-parse", "agent/followup")).toBe(fixture.head);
				expect(readFileSync(join(occupied, "local-review.txt"), "utf8")).toBe("keep my review\n");
			} finally { rmSync(fixture.root, { recursive: true, force: true }); }
		});
	}

	it("starts independent fork work without fetching or configuring its source remote", () => {
		const fixture = createForkPullRequestFixture();
		try {
			rmSync(fixture.fork, { recursive: true, force: true });
			const before = readFileSync(join(fixture.checkout, ".git", "config"), "utf8");
			const result = runCli(fixture.checkout, ["followup", "create", "--pr", fixture.response.url, "-c", "--trust-pr", "--json"], fixture.environment);
			expect(result.status).toBe(0);
			const metadata = JSON.parse(result.stdout).session;
			expect(metadata.pr.mode).toBe("independent");
			expect(metadata.pr.sourceRepository).toBe("contributor/repo");
			expect(metadata.pr.sourceRemote).toBe(undefined);
			expect(git(fixture.checkout, "remote")).toBe("origin");
			expect(readFileSync(join(fixture.checkout, ".git", "config"), "utf8")).toBe(before);
			const refreshed = runCli(fixture.checkout, ["followup", "list", "--inspect", "--refresh", "--json"], fixture.environment);
			expect(refreshed.status).toBe(0);
			expect(JSON.parse(refreshed.stdout).sessions[0].publication).toBe("unpublished");
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("previews the requested independent branch offline while leaving the PR head unresolved", () => {
		const fixture = createPullRequestFixture();
		try {
			const result = runCli(fixture.checkout, ["followup", "create", "--pr", fixture.response.url, "-c", "--dry-run", "--json"], fixture.environment);
			expect(result.status).toBe(0);
			const plan = JSON.parse(result.stdout).plan;
			expect(plan.branch).toBe("agent/followup");
			expect(plan.pr.mode).toBe("independent");
			expect(plan.pr.resolved).toBe(false);
			expect(plan.pr.headCommit).toBe(null);
			expect(plan.base).toBe(null);
			expect(existsSync(fixture.ghLog)).toBe(false);
			expect(existsSync(fixture.worktrees)).toBe(false);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("requires PR selection and preserves existing follow-up branches and saved tracking", () => {
		const fixture = createPullRequestFixture();
		try {
			const missing = runCli(fixture.checkout, ["followup", "create", "-c"], fixture.environment);
			expect(missing.status).toBe(64);
			expect(missing.stderr).toContain("requires --pr");
			git(fixture.checkout, "config", "branch.agent/followup.merge", `refs/heads/${fixture.branch}`);
			const before = readFileSync(join(fixture.checkout, ".git", "config"), "utf8");
			const orphan = runCli(fixture.checkout, ["followup", "create", "--pr", "123", "-c", "--trust-pr"], fixture.environment);
			expect(orphan.status).toBe(1);
			expect(orphan.stderr).toContain("preexisting local branch configuration");
			git(fixture.checkout, "branch", "agent/followup");
			const existing = runCli(fixture.checkout, ["followup", "create", "--pr", "123", "--create-branch", "--trust-pr"], fixture.environment);
			expect(existing.status).toBe(1);
			expect(git(fixture.checkout, "rev-parse", "agent/followup")).toBe(git(fixture.checkout, "rev-parse", "master"));
			expect(readFileSync(join(fixture.checkout, ".git", "config"), "utf8")).toBe(before);
			expect(existsSync(fixture.prepareLog)).toBe(false);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});
});

function prepareBorrowedBranch(fixture: ReturnType<typeof createPullRequestFixture>): void {
	git(fixture.checkout, "fetch", "origin");
	git(fixture.checkout, "branch", "--track", fixture.branch, `origin/${fixture.branch}`);
	git(fixture.checkout, "config", `branch.${fixture.branch}.pushRemote`, "origin");
}

describe("PR launch, reuse and borrowed branches", () => {
	it("starts a PR agent normally and supports independent no-agent preparation (AC-6)", () => {
		const fixture = createPullRequestFixture();
		try {
			const started = runCli(fixture.checkout, ["review-auth", "start", "--pr", "123", "--trust-pr"], fixture.environment);
			expect(started.status).toBe(0);
			expect(readFileSync(fixture.agentLog, "utf8").trim()).toBe(realpathSync(join(fixture.worktrees, "review-auth")));
			expect(readFileSync(`${fixture.agentLog}.args`, "utf8")).toBe("\n");
			const prepared = runCli(fixture.checkout, ["followup", "start", "--pr", fixture.response.url, "--create-branch", "--trust-pr", "--no-agent"], fixture.environment);
			expect(prepared.status).toBe(0);
			expect(readFileSync(fixture.agentLog, "utf8").trim().split("\n").length).toBe(1);
			expect(git(join(fixture.worktrees, "followup"), "branch", "--show-current")).toBe("agent/followup");
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("reuses trusted dirty/local-ahead work offline without re-preparing or adopting a new PR head (AC-7)", () => {
		const fixture = createPullRequestFixture();
		try {
			writeConfig(fixture.checkout, createFakeAgent(fixture.root, fixture.agentLog), ["sh", "-c", `printf prepared >> ${tomlString(fixture.prepareLog)}`]);
			const created = runCli(fixture.checkout, ["review-auth", "create", "--pr", "123", "--trust-pr", "--json"], fixture.environment);
			expect(created.status).toBe(0);
			const metadata = JSON.parse(created.stdout).session;
			writeFileSync(join(metadata.worktreePath, "fix.txt"), "fix\n");
			git(metadata.worktreePath, "add", "fix.txt");
			git(metadata.worktreePath, "-c", "user.name=Review", "-c", "user.email=review@example.invalid", "-c", "commit.gpgsign=false", "commit", "-m", "Local fix");
			writeFileSync(join(metadata.worktreePath, "dirty.txt"), "unfinished\n");
			const head = git(metadata.worktreePath, "rev-parse", "HEAD");
			const before = readFileSync(sessionMetadataPath(fixture.checkout, "review-auth"), "utf8");
			writeFileSync(fixture.responsePath, JSON.stringify({ ...fixture.response, headRefOid: "f".repeat(40) }));
			rmSync(fixture.remote, { recursive: true, force: true });
			const env = { ...fixture.environment, FAKE_GH_FAILURE: "1" };
			const reused = runCli(fixture.checkout, ["review-auth", "create", "--pr", fixture.response.url, "--json"], env);
			expect(reused.status).toBe(0);
			expect(JSON.stringify(JSON.parse(reused.stdout).session)).toBe(JSON.stringify(metadata));
			expect(runCli(fixture.checkout, ["review-auth", "start", "--pr", "123"], env).status).toBe(0);
			expect(readFileSync(fixture.prepareLog, "utf8")).toBe("prepared");
			expect(readFileSync(fixture.agentLog, "utf8").trim()).toBe(metadata.worktreePath);
			expect(git(metadata.worktreePath, "rev-parse", "HEAD")).toBe(head);
			expect(readFileSync(join(metadata.worktreePath, "dirty.txt"), "utf8")).toBe("unfinished\n");
			const { lastWorkAt, activeOperations, ...identity } = JSON.parse(readFileSync(sessionMetadataPath(fixture.checkout, "review-auth"), "utf8"));
			expect(JSON.stringify(identity)).toBe(JSON.stringify(JSON.parse(before)));
			expect(Number.isFinite(Date.parse(lastWorkAt))).toBe(true);
			expect(activeOperations.length).toBe(0);
			expect(readFileSync(fixture.ghLog, "utf8").trim().split("\n").length).toBe(1);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("refuses an existing slug with a different PR, branch mode, or invalid binding (AC-8)", () => {
		const fixture = createPullRequestFixture();
		try {
			expect(runCli(fixture.checkout, ["review-auth", "create", "--pr", "123", "--trust-pr"], fixture.environment).status).toBe(0);
			const record = sessionMetadataPath(fixture.checkout, "review-auth");
			const before = readFileSync(record, "utf8");
			for (const args of [["create", "--pr", "456"], ["start", "--pr", "123", "-c"]]) {
				const result = runCli(fixture.checkout, ["review-auth", ...args], fixture.environment);
				expect(result.status).toBe(1);
				expect(result.stderr).toContain("different PR or branch mode");
				expect(readFileSync(record, "utf8")).toBe(before);
			}
			rmSync(join(fixture.worktrees, "review-auth", ".git"));
			expect(runCli(fixture.checkout, ["review-auth", "start", "--pr", "123"], fixture.environment).status).toBe(1);
			expect(existsSync(fixture.agentLog)).toBe(false);
			expect(readFileSync(record, "utf8")).toBe(before);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	for (const mode of ["normal", "force", "orphaned-force", "renamed"]) {
		it(`borrows a matching tracked branch without owning or deleting it: ${mode} (AC-10, AC-18)`, () => {
			const fixture = createPullRequestFixture();
			try {
				prepareBorrowedBranch(fixture);
				const config = readFileSync(join(fixture.checkout, ".git", "config"), "utf8");
				const result = runCli(fixture.checkout, ["review-auth", "create", "--pr", "123", "--trust-pr", "--json"], fixture.environment);
				expect(result.status).toBe(0);
				const metadata = JSON.parse(result.stdout).session;
				expect(metadata.initialBranchOwned).toBe(false);
				expect(metadata.version).toBe(3);
				expect(JSON.parse(result.stdout).version).toBe(1);
				expect(readFileSync(join(fixture.checkout, ".git", "config"), "utf8")).toBe(config);
				let branch = fixture.branch;
				if (mode === "renamed") { branch = "fix/renamed-borrowed"; git(metadata.worktreePath, "branch", "-m", branch); }
				const status = runCli(fixture.checkout, ["review-auth", "list", "--inspect", "--json"], fixture.environment);
				expect(status.status).toBe(0);
				expect(JSON.parse(status.stdout).sessions[0].ownedBranches.length).toBe(0);
				expect(JSON.parse(status.stdout).sessions[0].state).toBe(mode === "renamed" ? "conflict" : "ready");
				if (mode === "renamed") {
					const refused = runCli(fixture.checkout, ["review-auth", "finish", "--delete-branches", "--yes"], fixture.environment);
					expect(refused.status).toBe(1);
					expect(existsSync(metadata.worktreePath)).toBe(true);
					expect(git(fixture.checkout, "rev-parse", branch)).toBe(fixture.head);
					return;
				}
				if (mode === "orphaned-force") rmSync(metadata.worktreePath, { recursive: true, force: true });
				if (mode === "force") writeFileSync(join(metadata.worktreePath, "dirty.txt"), "discard checkout files only\n");
				const finished = runCli(fixture.checkout, ["review-auth", "finish", "--keep-branch", "--yes", ...(mode.includes("force") ? ["--force"] : [])], fixture.environment);
				expect(finished.status).toBe(0);
				expect(git(fixture.checkout, "rev-parse", branch)).toBe(fixture.head);
				expect(existsSync(sessionMetadataPath(fixture.checkout, "review-auth"))).toBe(false);
				if (mode !== "renamed") expect(readFileSync(join(fixture.checkout, ".git", "config"), "utf8")).toBe(config);
			} finally { rmSync(fixture.root, { recursive: true, force: true }); }
		});
	}

	it("requires ownership-aware metadata even when a borrowed branch looks like a legacy managed branch", () => {
		const fixture = createPullRequestFixture();
		try {
			const branch = "agent/review-auth";
			git(fixture.remote, "update-ref", `refs/heads/${branch}`, fixture.head);
			writeFileSync(fixture.responsePath, JSON.stringify({ ...fixture.response, headRefName: branch }));
			git(fixture.checkout, "fetch", "origin");
			git(fixture.checkout, "branch", "--track", branch, `origin/${branch}`);
			git(fixture.checkout, "config", `branch.${branch}.pushRemote`, "origin");
			const created = runCli(fixture.checkout, ["review-auth", "create", "--pr", "123", "--trust-pr", "--json"], fixture.environment);
			expect(created.status).toBe(0);
			const receipt = JSON.parse(created.stdout);
			expect(receipt.version).toBe(1);
			expect(receipt.session.version).toBe(3);
			expect(receipt.session.initialBranchOwned).toBe(false);
			const record = sessionMetadataPath(fixture.checkout, "review-auth");
			const before = readFileSync(record, "utf8");
			expect(runCli(fixture.checkout, ["review-auth", "create", "--pr", "123", "--json"], fixture.environment).status).toBe(0);
			for (const corruption of ["downgrade", "missing-ownership"]) {
				const corrupt = { ...receipt.session };
				if (corruption === "downgrade") corrupt.version = 1;
				else delete corrupt.initialBranchOwned;
				writeFileSync(record, JSON.stringify(corrupt));
				const refused = runCli(fixture.checkout, ["review-auth", "finish", "--force", "--delete-branches", "--yes"], fixture.environment);
				expect(refused.status).toBe(1);
				expect(git(fixture.checkout, "rev-parse", branch)).toBe(fixture.head);
				expect(existsSync(receipt.session.worktreePath)).toBe(true);
			}
			writeFileSync(record, before);
			expect(runCli(fixture.checkout, ["review-auth", "finish", "--force", "--delete-branches", "--yes"], fixture.environment).status).toBe(0);
			expect(git(fixture.checkout, "rev-parse", branch)).toBe(fixture.head);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("borrows the configured fork upstream, honors its push override, and does not reconfigure aliases", () => {
		const fixture = createForkPullRequestFixture();
		try {
			git(fixture.checkout, "remote", "add", "z-source", fixture.forkUrl);
			git(fixture.checkout, "remote", "add", "a-alias", fixture.forkUrl);
			git(fixture.checkout, "fetch", "z-source");
			git(fixture.checkout, "branch", "--track", fixture.branch, `z-source/${fixture.branch}`);
			git(fixture.checkout, "config", "remote.pushDefault", "origin");
			const before = readFileSync(join(fixture.checkout, ".git", "config"), "utf8");
			const unsafe = runCli(fixture.checkout, ["review-auth", "create", "--pr", "123", "--trust-pr"], fixture.environment);
			expect(unsafe.status).toBe(1);
			expect(unsafe.stderr).toContain("source repository");
			expect(readFileSync(join(fixture.checkout, ".git", "config"), "utf8")).toBe(before);
			git(fixture.checkout, "config", `branch.${fixture.branch}.pushRemote`, "z-source");
			const compatible = readFileSync(join(fixture.checkout, ".git", "config"), "utf8");
			const created = runCli(fixture.checkout, ["review-auth", "create", "--pr", "123", "--trust-pr", "--json"], fixture.environment);
			expect(created.status).toBe(0);
			expect(JSON.parse(created.stdout).session.pr.sourceRemote).toBe("z-source");
			expect(JSON.parse(created.stdout).session.initialBranchOwned).toBe(false);
			expect(readFileSync(join(fixture.checkout, ".git", "config"), "utf8")).toBe(compatible);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("deletes only session-created follow-up branches when force-finishing borrowed work", () => {
		const fixture = createPullRequestFixture();
		try {
			prepareBorrowedBranch(fixture);
			const created = runCli(fixture.checkout, ["review-auth", "create", "--pr", "123", "--trust-pr", "--json"], fixture.environment);
			expect(created.status).toBe(0);
			const worktree = JSON.parse(created.stdout).session.worktreePath;
			createOwnedBranch(worktree, "fix/session-owned", fixture.environment);
			const status = runCli(fixture.checkout, ["review-auth", "list", "--inspect", "--json"], fixture.environment);
			expect(JSON.parse(status.stdout).sessions[0].ownedBranches.join(",")).toBe("fix/session-owned");
			expect(runCli(fixture.checkout, ["review-auth", "finish", "--force", "--delete-branches", "--yes"], fixture.environment).status).toBe(0);
			expect(git(fixture.checkout, "branch", "--list", "fix/session-owned")).toBe("");
			expect(git(fixture.checkout, "rev-parse", fixture.branch)).toBe(fixture.head);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("preserves a borrowed branch and configuration when preparation fails (AC-19)", () => {
		const fixture = createPullRequestFixture();
		try {
			prepareBorrowedBranch(fixture);
			writeConfig(fixture.checkout, "unused", ["sh", "-c", "exit 7"]);
			const before = readFileSync(join(fixture.checkout, ".git", "config"), "utf8");
			const result = runCli(fixture.checkout, ["review-auth", "create", "--pr", "123", "--trust-pr", "--json"], fixture.environment);
			expect(result.status).toBe(1);
			expect(result.stderr).toContain("Configured command exited with status 7");
			expect(git(fixture.checkout, "rev-parse", fixture.branch)).toBe(fixture.head);
			expect(readFileSync(join(fixture.checkout, ".git", "config"), "utf8")).toBe(before);
			expect(existsSync(join(fixture.worktrees, "review-auth"))).toBe(false);
			expect(result.stdout).toBe("");
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("refuses missing or conflicting borrowed-branch tracking without rewriting it", () => {
		const fixture = createPullRequestFixture();
		try {
			prepareBorrowedBranch(fixture);
			for (const merge of ["refs/heads/master", ""]) {
				if (merge) git(fixture.checkout, "config", `branch.${fixture.branch}.merge`, merge);
				else git(fixture.checkout, "config", "--unset", `branch.${fixture.branch}.merge`);
				const before = readFileSync(join(fixture.checkout, ".git", "config"), "utf8");
				const result = runCli(fixture.checkout, ["review-auth", "create", "--pr", "123", "--trust-pr"], fixture.environment);
				expect(result.status).toBe(1);
				expect(result.stderr).toContain("tracking");
				expect(readFileSync(join(fixture.checkout, ".git", "config"), "utf8")).toBe(before);
				expect(git(fixture.checkout, "rev-parse", fixture.branch)).toBe(fixture.head);
			}
			expect(existsSync(fixture.prepareLog)).toBe(false);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});
});

describe("historical PRs and release bases", () => {
	for (const state of ["CLOSED", "MERGED"]) {
		for (const flags of [[], ["-c"]]) {
			it(`reviews ${state} PRs with a fetchable head: ${flags.length ? "independent" : "review"} (AC-12)`, () => {
				const fixture = createPullRequestFixture();
				try {
					writeFileSync(fixture.responsePath, JSON.stringify({ ...fixture.response, state }));
					const refs = git(fixture.remote, "show-ref");
					const created = runCli(fixture.checkout, ["history", "create", "--pr", "123", ...flags, "--trust-pr", "--json"], fixture.environment);
					expect(created.status).toBe(0);
					const metadata = JSON.parse(created.stdout).session;
					expect(metadata.pr.state).toBe(state);
					expect(git(metadata.worktreePath, "rev-parse", "HEAD")).toBe(fixture.head);
					const status = runCli(fixture.checkout, ["history", "list", "--inspect"], fixture.environment);
					expect(status.stdout).toContain(fixture.response.url);
					expect(status.stdout).toContain(state);
					const collection = runCli(fixture.checkout, ["list", "--inspect"], fixture.environment);
					expect(collection.stdout).toContain("PR");
					expect(collection.stdout).toContain(`#123 · ${state}`);
					const verbose = runCli(fixture.checkout, ["history", "list", "--inspect", "--verbose"], fixture.environment);
					expect(verbose.stdout.split(fixture.response.url).length).toBe(2);
					expect(git(fixture.remote, "show-ref")).toBe(refs);
				} finally { rmSync(fixture.root, { recursive: true, force: true }); }
			});
		}

		it(`reviews ${state} PRs whose source branch was deleted without recreating it`, () => {
			const fixture = createPullRequestFixture();
			try {
				if (state === "MERGED") git(fixture.remote, "update-ref", "refs/heads/master", fixture.head);
				git(fixture.remote, "update-ref", "-d", `refs/heads/${fixture.branch}`);
				writeFileSync(fixture.responsePath, JSON.stringify({ ...fixture.response, state }));
				const refs = git(fixture.remote, "show-ref");
				const created = runCli(fixture.checkout, ["history", "create", "--pr", "123", "--trust-pr", "--json"], fixture.environment);
				expect(created.status).toBe(0);
				const metadata = JSON.parse(created.stdout).session;
				expect(metadata.pr.sourceBranchMissing).toBe(true);
				expect(git(metadata.worktreePath, "rev-parse", "HEAD")).toBe(fixture.head);
				expect(git(metadata.worktreePath, "config", `branch.${fixture.branch}.merge`)).toBe(`refs/heads/${fixture.branch}`);
				expect(git(metadata.worktreePath, "for-each-ref", "--format=%(upstream:track)", `refs/heads/${fixture.branch}`)).toBe("[gone]");
				const finished = runCli(fixture.checkout, ["history", "finish", "--delete-branches", "--yes"], fixture.environment);
				expect(finished.status).toBe(state === "MERGED" ? 0 : 1);
				if (state === "CLOSED") expect(runCli(fixture.checkout, ["history", "finish", "--keep-branch", "--yes"], fixture.environment).status).toBe(0);
				expect(git(fixture.remote, "show-ref")).toBe(refs);
			} finally { rmSync(fixture.root, { recursive: true, force: true }); }
		});
	}

	it("preserves a borrowed historical branch after its upstream was deleted", () => {
		const fixture = createPullRequestFixture();
		try {
			prepareBorrowedBranch(fixture);
			git(fixture.remote, "update-ref", "-d", `refs/heads/${fixture.branch}`);
			writeFileSync(fixture.responsePath, JSON.stringify({ ...fixture.response, state: "CLOSED" }));
			const config = readFileSync(join(fixture.checkout, ".git", "config"), "utf8");
			const created = runCli(fixture.checkout, ["history", "create", "--pr", "123", "--trust-pr", "--json"], fixture.environment);
			expect(created.status).toBe(0);
			const metadata = JSON.parse(created.stdout).session;
			expect(metadata.version).toBe(3);
			expect(metadata.initialBranchOwned).toBe(false);
			expect(metadata.pr.sourceBranchMissing).toBe(true);
			expect(runCli(fixture.checkout, ["history", "finish", "--delete-branches", "--yes"], fixture.environment).status).toBe(0);
			expect(git(fixture.checkout, "rev-parse", fixture.branch)).toBe(fixture.head);
			expect(readFileSync(join(fixture.checkout, ".git", "config"), "utf8")).toBe(config);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("reviews a deleted fork branch even with an existing single-branch fetch configuration", () => {
		const fixture = createForkPullRequestFixture();
		try {
			git(fixture.fork, "update-ref", "-d", `refs/heads/${fixture.branch}`);
			git(fixture.checkout, "remote", "add", "-t", fixture.branch, "contributor", fixture.forkUrl);
			const response = JSON.parse(readFileSync(fixture.responsePath, "utf8"));
			writeFileSync(fixture.responsePath, JSON.stringify({ ...response, state: "MERGED" }));
			const before = readFileSync(join(fixture.checkout, ".git", "config"), "utf8");
			const created = runCli(fixture.checkout, ["history", "create", "--pr", "123", "--trust-pr", "--json"], fixture.environment);
			expect(created.status).toBe(0);
			expect(JSON.parse(created.stdout).session.pr.sourceBranchMissing).toBe(true);
			expect(JSON.parse(created.stdout).session.pr.sourceRemote).toBe("contributor");
			expect(runCli(fixture.checkout, ["history", "finish", "--keep-branch", "--yes"], fixture.environment).status).toBe(0);
			expect(readFileSync(join(fixture.checkout, ".git", "config"), "utf8")).toContain(before.trim());
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("does not mistake a failed source-branch query for a deleted branch", () => {
		const fixture = createPullRequestFixture();
		try {
			git(fixture.remote, "update-ref", "-d", `refs/heads/${fixture.branch}`);
			writeFileSync(fixture.responsePath, JSON.stringify({ ...fixture.response, state: "CLOSED" }));
			const realGit = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8", env: process.env }).stdout.trim();
			const shim = join(fixture.root, "bin", "git");
			writeFileSync(shim, `#!/usr/bin/env bash
if [ "$1" = ls-remote ] && [ "$2" = --exit-code ]; then echo 'permission denied' >&2; exit 128; fi
exec ${tomlString(realGit)} "$@"
`);
			chmodSync(shim, 0o755);
			const failed = runCli(fixture.checkout, ["history", "create", "--pr", "123", "--trust-pr", "--json"], fixture.environment);
			expect(failed.status).toBe(1);
			expect(failed.stderr).toContain("absence was not established");
			expect(failed.stdout).toBe("");
			expect(existsSync(fixture.prepareLog)).toBe(false);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("requires explicit independent mode when the historical source repository is no longer identifiable", () => {
		const fixture = createPullRequestFixture();
		try {
			writeFileSync(fixture.responsePath, JSON.stringify({ ...fixture.response, state: "CLOSED", isCrossRepository: true, headRepository: null, headRepositoryOwner: null }));
			const config = readFileSync(join(fixture.checkout, ".git", "config"), "utf8");
			const review = runCli(fixture.checkout, ["history", "create", "--pr", "123", "--trust-pr"], fixture.environment);
			expect(review.status).toBe(1);
			expect(review.stderr).toContain("-c");
			expect(existsSync(fixture.prepareLog)).toBe(false);
			const independent = runCli(fixture.checkout, ["history", "create", "--pr", "123", "-c", "--trust-pr", "--json"], fixture.environment);
			expect(independent.status).toBe(0);
			const metadata = JSON.parse(independent.stdout).session;
			expect(metadata.pr.sourceRepository).toBe(null);
			expect(metadata.pr.sourceRemote).toBe(undefined);
			expect(git(metadata.worktreePath, "rev-parse", "HEAD")).toBe(fixture.head);
			expect(readFileSync(join(fixture.checkout, ".git", "config"), "utf8")).toBe(config);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("fails clearly before execution when the retained PR ref cannot be fetched", () => {
		const fixture = createPullRequestFixture();
		try {
			writeFileSync(fixture.responsePath, JSON.stringify({ ...fixture.response, state: "CLOSED" }));
			git(fixture.remote, "update-ref", "-d", "refs/pull/123/head");
			const result = runCli(fixture.checkout, ["history", "create", "--pr", "123", "-c", "--trust-pr", "--json"], fixture.environment);
			expect(result.status).toBe(1);
			expect(result.stderr).toContain("Could not fetch PR #123 head");
			expect(result.stdout).toBe("");
			expect(existsSync(fixture.prepareLog)).toBe(false);
			expect(existsSync(join(fixture.worktrees, "history"))).toBe(false);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	for (const flags of [[], ["-c"]]) {
		it(`checks freshness and cleanup against a release base, not master: ${flags.length ? "independent" : "review"} (AC-17)`, () => {
			const fixture = createPullRequestFixture();
			try {
				git(fixture.seed, "branch", "release/2.x", "master");
				git(fixture.seed, "push", "origin", "release/2.x");
				git(fixture.seed, "checkout", "master");
				advanceRemoteDefault(fixture);
				writeFileSync(fixture.responsePath, JSON.stringify({ ...fixture.response, baseRefName: "release/2.x" }));
				const created = runCli(fixture.checkout, ["release-review", "create", "--pr", "123", ...flags, "--trust-pr", "--json"], fixture.environment);
				expect(created.status).toBe(0);
				const metadata = JSON.parse(created.stdout).session;
				expect(metadata.defaultBranch).toBe("master");
				expect(metadata.pr.baseBranch).toBe("release/2.x");
				const fresh = runCli(fixture.checkout, ["release-review", "list", "--inspect", "--json"], fixture.environment);
				expect(JSON.parse(fresh.stdout).sessions[0].fresh).toBe(true);
				git(fixture.seed, "checkout", "release/2.x");
				writeFileSync(join(fixture.seed, "release.txt"), "advance release\n");
				git(fixture.seed, "add", "release.txt");
				git(fixture.seed, "-c", "commit.gpgsign=false", "commit", "-m", "Advance release");
				git(fixture.seed, "push", "origin", "release/2.x");
				const stale = runCli(fixture.checkout, ["release-review", "list", "--inspect", "--refresh", "--json"], fixture.environment);
				expect(JSON.parse(stale.stdout).sessions[0].fresh).toBe(false);
				const launched = runCli(fixture.checkout, ["release-review", "launch"], fixture.environment);
				expect(launched.status).toBe(0);
				expect(launched.stderr).toContain("latest origin/release/2.x");
				git(fixture.seed, "-c", "commit.gpgsign=false", "merge", "--no-ff", fixture.branch, "-m", "Merge into release");
				git(fixture.seed, "push", "origin", "release/2.x");
				git(fixture.remote, "update-ref", "-d", `refs/heads/${fixture.branch}`);
				expect(runCli(fixture.checkout, ["release-review", "finish", "--delete-branches", "--yes"], fixture.environment).status).toBe(0);
				expect(existsSync(metadata.worktreePath)).toBe(false);
			} finally { rmSync(fixture.root, { recursive: true, force: true }); }
		});
	}
});

describe("PR dependency diagnostics", () => {
	for (const [code, message, expected, loginHint] of [
		[1, "GraphQL: Could not resolve to a PullRequest with the number of 123.", "Could not resolve PR #123 in fixture/repo", false],
		[4, "credentials missing", "GitHub authentication required", true],
	] as const) {
		it(`distinguishes GitHub lookup/authentication failure: exit ${code} (AC-20)`, () => {
			const fixture = createPullRequestFixture();
			try {
				const result = runCli(fixture.checkout, ["diagnostic", "create", "--pr", "123", "--trust-pr", "--json"], {
					...fixture.environment, FAKE_GH_FAILURE: "1", FAKE_GH_EXIT: String(code), FAKE_GH_MESSAGE: message,
				});
				expect(result.status).toBe(1);
				expect(result.stderr).toContain(expected);
				expect(result.stderr.includes("gh auth login")).toBe(loginHint);
				expect(result.stdout).toBe("");
				expect(existsSync(fixture.prepareLog)).toBe(false);
				expect(existsSync(join(fixture.worktrees, "diagnostic"))).toBe(false);
			} finally { rmSync(fixture.root, { recursive: true, force: true }); }
		});
	}

	it("identifies a missing gh executable without pretending authentication failed", () => {
		const fixture = createPullRequestFixture();
		try {
			const bin = join(fixture.root, "without-gh");
			mkdirSync(bin);
			for (const command of ["node", "git"]) {
				const resolved = spawnSync("sh", ["-c", `command -v ${command}`], { encoding: "utf8", env: process.env }).stdout.trim();
				symlinkSync(resolved, join(bin, command));
			}
			const result = runCli(fixture.checkout, ["diagnostic", "create", "--pr", "123", "--trust-pr", "--json"], { PATH: bin });
			expect(result.status).toBe(1);
			expect(result.stderr).toContain("GitHub CLI (gh) is not available");
			expect(result.stderr.includes("gh auth login")).toBe(false);
			expect(existsSync(fixture.prepareLog)).toBe(false);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});
});

for (const shell of ["bash", "zsh", "fish"]) {
	it(`completes PR flags offline, but not options in PR-value position: ${shell}`, () => {
		const fixture = createPullRequestFixture();
		try {
			const completion = runCli(fixture.checkout, ["completion", shell]);
			const path = join(fixture.root, shell === "zsh" ? "_agent_session" : "completion");
			writeFileSync(path, completion.stdout.replaceAll("-c agent-session ", "-c as "));
			const script = shell === "fish" ? `
set -g fish_complete_path "$FIXTURE_ROOT"
complete -c as -e
source "$COMPLETION"
complete -C 'as task create --' | string replace -r '^' 'create:'
complete -C 'as task start --' | string replace -r '^' 'start:'
complete -C 'as task start --sandbox ' | string replace -r '^' 'profile:'
complete -C 'as task create --pr --' | string replace -r '^' 'value:'
true
` : shell === "zsh" ? `
fpath=("$FIXTURE_ROOT" $fpath)
autoload -Uz compinit
compinit -D -i
_describe() { for candidate in "\${candidates[@]}"; do print -r -- "$label:$candidate"; done; }
_message() { :; }
label=create; words=(as task create --); CURRENT=4; _agent_session
label=start; words=(as task start --); CURRENT=4; _agent_session
label=profile; words=(as task start --sandbox ''); CURRENT=5; _agent_session
label=value; words=(as task create --pr --); CURRENT=5; _agent_session
` : `
source "$COMPLETION"
COMP_WORDS=(as task create --); COMP_CWORD=3; _agent_session; printf 'create:%s\\n' "\${COMPREPLY[@]}"
COMP_WORDS=(as task start --); COMP_CWORD=3; _agent_session; printf 'start:%s\\n' "\${COMPREPLY[@]}"
COMP_WORDS=(as task start --sandbox ''); COMP_CWORD=4; _agent_session; printf 'profile:%s\\n' "\${COMPREPLY[@]}"
COMP_WORDS=(as task create --pr --); COMP_CWORD=4; _agent_session; printf 'value:%s\\n' "\${COMPREPLY[@]}"
`;
			const result = spawnSync(shell, [shell === "fish" ? "--no-config" : shell === "zsh" ? "-f" : "--noprofile", "-c", script], {
				cwd: fixture.checkout, encoding: "utf8", env: { ...process.env, ...fixture.environment, COMPLETION: path, FIXTURE_ROOT: fixture.root },
			});
			expect(result.status).toBe(0);
			for (const action of ["create", "start"]) {
				for (const flag of ["--pr", "--trust-pr", "--create-branch"]) expect(result.stdout).toContain(`${action}:${flag}`);
			}
			expect(result.stdout).toContain("start:--sandbox");
			expect(result.stdout).toContain("start:--profile");
			expect(result.stdout).toContain("profile:restricted");
			expect(result.stdout.includes("value:--")).toBe(false);
			expect(existsSync(fixture.ghLog)).toBe(false);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});
}

describe("subject-first invocation", () => {
	it("creates and inspects a named session while retaining repository-wide commands", () => {
		const fixture = createRepositoryFixture();
		try {
			const created = runCli(fixture.checkout, ["new-task", "create"]);
			expect(created.status).toBe(0);
			const inspected = runCli(fixture.checkout, ["new-task", "list", "--inspect", "--json"]);
			expect(inspected.status).toBe(0);
			expect(JSON.parse(inspected.stdout).sessions[0].slug).toBe("new-task");
			expect(runCli(fixture.checkout, ["list", "--inspect", "--json"]).status).toBe(0);
			expect(runCli(fixture.checkout, ["finish", "--all", "--dry-run", "--json"]).status).toBe(0);
			expect(runCli(fixture.checkout, ["completion", "bash"]).status).toBe(0);
		} finally {
			rmSync(fixture.root, { recursive: true, force: true });
		}
	});

	it("rejects legacy argument order before creating, deleting or executing anything", () => {
		const fixture = createRepositoryFixture();
		try {
			const { worktree } = startManagedSession(fixture);
			for (const args of [
				["create", "should-not-exist"],
				["start", "should-not-exist"],
				["launch", "git-hygiene"],
				["resume", "git-hygiene"],
				["repair", "git-hygiene"],
				["list", "--inspect", "git-hygiene"],
				["list", "--inspect", "--json", "git-hygiene"],
				["finish", "git-hygiene", "--keep-branch", "--yes"],
				["run", "git-hygiene", "touch", "unexpected"],
				["cd", "git-hygiene"],
				["--", "create"],
			]) {
				expect(runCli(fixture.checkout, args).status).toBe(64);
				expect(existsSync(worktree)).toBe(true);
			}
			expect(existsSync(join(fixture.worktrees, "should-not-exist"))).toBe(false);
			expect(existsSync(join(worktree, "unexpected"))).toBe(false);
		} finally {
			rmSync(fixture.root, { recursive: true, force: true });
		}
	});

	it("never interprets a flag-like target as a global selector", () => {
		const fixture = createRepositoryFixture();
		try {
			const { worktree } = startManagedSession(fixture);
			for (const args of [
				["--all", "finish", "--delete-branches", "--yes"],
				["--gone", "finish", "--delete-branches", "--yes"],
				["--json", "status"],
				["--", "--all", "finish", "--delete-branches", "--yes"],
			]) {
				expect(runCli(fixture.checkout, args).status).toBe(64);
				expect(existsSync(worktree)).toBe(true);
			}
		} finally {
			rmSync(fixture.root, { recursive: true, force: true });
		}
	});

	it("requires an explicit escape for slugs that collide with command words", () => {
		const fixture = createRepositoryFixture();
		try {
			// Exercise creation for retired, global and session command words. Keep
			// every collision present for the packaged lookup and rejection checks.
			for (const slug of ["status", "list", "doctor", "finish", "create", "run", "completion", "sandbox"]) {
				if (["status", "list", "create"].includes(slug)) {
					expect(runCli(fixture.checkout, ["--", slug, "create"]).status).toBe(0);
				} else prepareFinishSession(fixture, slug);
				const result = runCli(fixture.checkout, ["--", slug, "list", "--inspect", "--json"]);
				expect(result.status).toBe(0);
				expect(JSON.parse(result.stdout).sessions[0].slug).toBe(slug);
				expect(runCli(fixture.checkout, [slug, "cd"]).status).toBe(64);
			}
			const targets = runCli(fixture.checkout, ["__complete", "targets"]);
			expect(targets.stdout.split("\n").includes("status")).toBe(false);
			expect(targets.stdout).toContain("list\n");
			expect(targets.stdout.split("\n").includes("create")).toBe(false);
			const escaped = runCli(fixture.checkout, ["__complete", "sessions"]);
			expect(escaped.stdout).toContain("create\n");
			expect(escaped.stdout).toContain("status\n");
			git(fixture.checkout, "worktree", "remove", join(fixture.worktrees, "status"));
			const orphaned = runCli(fixture.checkout, ["--", "status", "list", "--inspect", "--json"]);
			expect(orphaned.status).toBe(0);
			expect(JSON.parse(orphaned.stdout).sessions[0].problem).toContain("agent-session -- status finish --force");
		} finally {
			rmSync(fixture.root, { recursive: true, force: true });
		}
	});
});

describe("managed restricted execution", () => {
	function setup() {
		const fixture = createRepositoryFixture();
		const dir = join(fixture.root, "agent-session"), log = join(dir, "launches"), leak = join(dir, "host");
		mkdirSync(dir);
		const adapter = join(dir, "restricted"), policy = join(dir, "sandbox.json");
		const trap = createFakeAgent(fixture.root, leak);
		for (const name of ["pi", "pi-peers", "devenv"]) symlinkSync(trap, join(dir, name));
		writeFileSync(adapter, `#!/bin/sh\n[ "$PWD" = / ] && [ -z "$AGENT_SESSION_CONFIG$AGENT_SESSION_PI_PEERS$UNRELATED" ] || exit 12\n` +
			`printf '%s\\n' "$@" >> ${tomlString(log)}\n`);
		chmodSync(adapter, 0o700);
		writeFileSync(policy, JSON.stringify({ harness: "pi", restricted: { pi: adapter } }), { mode: 0o600 });
		writeConfig(fixture.checkout, "pi", [trap], ".worktrees", [".private"]);
		writeFileSync(join(fixture.checkout, ".private"), "not for guest");
		writeFileSync(join(fixture.checkout, ".git", "info", "exclude"), ".private\n");
		const env = { XDG_CONFIG_HOME: fixture.root, AGENT_SESSION_PI_PEERS: "1", PATH: `${dir}:${process.env.PATH}`, UNRELATED: "canary" };
		const call = (...args: string[]) => runCli(fixture.checkout, ["audit", ...args], env);
		return { ...fixture, call, env, adapter, policy, leak, log, path: sessionMetadataPath(fixture.checkout, "audit") };
	}

	it("selects an explicit operator profile and refuses drift on continuation", () => {
		const f = setup();
		try {
			const entry = { mode: "restricted", harness: "pi", executable: f.adapter };
			const policy = (profiles: object) => writeFileSync(f.policy, JSON.stringify({
				harness: "pi", restricted: { pi: join(f.root, "agent-session/pi") }, profiles,
			}));
			policy({ review: entry });
			const started = f.call("start", "--profile", "review");
			expect(started.status).toBe(0);
			expect(started.stderr).toContain("review");
			const record = JSON.parse(readFileSync(f.path, "utf8"));
			expect(record.version).toBe(5);
			const inspected = JSON.parse(f.call("list", "--inspect", "--json").stdout).sessions[0];
			expect(inspected.execution).toMatchObject({ ...entry, profile: "review" });
			expect(existsSync(join(record.worktreePath, ".private"))).toBe(false);
			expect(f.call("run", "true").status).not.toBe(0);
			expect(f.call("start", "--profile", "review").stderr).toContain("fresh");
			policy({ review: entry, other: { ...entry, mode: "project" } });
			expect(f.call("resume").status).toBe(0);
			policy({});
			expect(f.call("resume").status).not.toBe(0);
			policy({ review: { ...entry, mode: "project" } });
			expect(f.call("launch").status).not.toBe(0);
			policy({ review: entry });
			writeFileSync(f.adapter, `#!/bin/sh\ntouch ${tomlString(f.leak)}\n`);
			expect(f.call("resume").status).not.toBe(0);
			delete record.execution.profile;
			writeFileSync(f.path, JSON.stringify(record));
			expect(f.call("launch").status).not.toBe(0);
			expect(readFileSync(f.log, "utf8")).toBe(["start", "resume"].map(action => `${action}\n${record.sessionId}\n${record.worktreePath}\n`).join(""));
			expect(existsSync(f.leak)).toBe(false);
		} finally { rmSync(f.root, { recursive: true, force: true }); }
	}, 30000);

	it("rejects unknown and incompatible profiles before allocation, never falling back to the mode launcher", () => {
		const f = setup();
		try {
			const entry = { mode: "project", harness: "pi", executable: f.adapter };
			writeFileSync(f.policy, JSON.stringify({ harness: "pi", restricted: { pi: f.adapter }, profiles: {
				dev: entry, other: { ...entry, harness: "other" }, unsafe: { ...entry, executable: "relative" },
			} }));
			for (const args of [[], ["../escape"], ["dev", "--profile", "dev"], ["dev", "--no-agent"], ["dev", "--pr", "7", "--trust-pr"]])
				expect(f.call("start", "--profile", ...args).status).toBe(64);
			for (const args of [["missing"], ["other"], ["unsafe"], ["dev", "--sandbox", "restricted"]])
				expect(f.call("start", "--profile", ...args).status).not.toBe(0);
			expect(existsSync(f.worktrees)).toBe(false);
			expect(existsSync(f.log)).toBe(false);
			expect(f.call("start", "--sandbox", "project", "--profile", "dev").status).toBe(0);
			expect(JSON.parse(readFileSync(f.path, "utf8")).execution.mode).toBe("project");
			expect(existsSync(f.leak)).toBe(false);
		} finally { rmSync(f.root, { recursive: true, force: true }); }
	}, 30000);

	it("requires explicit project authority and preserves it without host preparation or fallback", () => {
		const f = setup();
		try {
			const start = ["start", "--sandbox", "project"];
			expect(f.call(...start).stderr).toContain("project launcher");
			expect(existsSync(f.worktrees)).toBe(false);
			writeFileSync(f.policy, JSON.stringify({ harness: "pi", project: { pi: f.adapter } }));
			for (const extra of [["--no-agent"], ["--pr", "7", "--trust-pr"], ["--sandbox", "restricted"]])
				expect(f.call(...start, ...extra).status).toBe(64);
			expect(f.call(...start).status).toBe(0);
			const record = JSON.parse(readFileSync(f.path, "utf8"));
			expect(record.execution).toEqual({ profile: "project", harness: "pi", executable: f.adapter });
			expect(existsSync(join(record.worktreePath, ".private"))).toBe(false);
			expect(f.call("start", "--sandbox", "restricted").stderr).toContain("fresh");
			expect(f.call("run", "true").stderr).toContain("Project");
			expect(f.call("resume").status).toBe(0);
			writeFileSync(f.policy, JSON.stringify({ harness: "pi", restricted: { pi: f.adapter } }));
			expect(f.call("launch").status).not.toBe(0);
			expect(f.call("resume").status).not.toBe(0);
			expect(readFileSync(f.log, "utf8")).toBe(["start", "resume"].map(action => `${action}\n${record.sessionId}\n${record.worktreePath}\n`).join(""));
			expect(existsSync(f.leak)).toBe(false);
		} finally { rmSync(f.root, { recursive: true, force: true }); }
	}, 30000);

	it("keeps the restricted binding across launch and resume and never enters host devenv", () => {
		const f = setup();
		try {
			const started = f.call("start", "--sandbox", "restricted");
			if (started.status) throw Error(started.stderr);
			const record = JSON.parse(readFileSync(f.path, "utf8"));
			expect(record.version).toBe(4);
			expect(record.execution.profile).toBe("restricted");
			expect(record.execution.harness).toBe("pi");
			expect(existsSync(join(record.worktreePath, ".private"))).toBe(false);
			for (const command of ["launch", "resume"]) expect(f.call(command).status).toBe(0);
			expect(readFileSync(f.log, "utf8")).toBe(["start", "launch", "resume"].map(action => `${action}\n${record.sessionId}\n${record.worktreePath}\n`).join(""));
			expect(f.call("run", "true").stderr).toContain("Restricted");
			expect(runCli(record.worktreePath, [".", "run", "true"], f.env).stderr).toContain("Restricted");
			expect(existsSync(f.leak)).toBe(false);
			expect(JSON.parse(f.call("list", "--inspect", "--json").stdout).sessions[0].execution.profile).toBe("restricted");
		} finally { rmSync(f.root, { recursive: true, force: true }); }
	}, 30000);

	it("refuses unsupported starts before allocation, and refuses conversion", () => {
		const f = setup();
		try {
			const start = ["start", "--sandbox", "restricted"];
			for (const args of [[...start, "--pr", "7", "--trust-pr"], [...start, "--no-agent"], ["start", "--sandbox", "disposable"]])
				expect(f.call(...args).status).toBe(64);
			writeConfig(f.checkout, "other");
			expect(f.call(...start).stderr).toContain("restricted");
			expect(existsSync(f.path)).toBe(false);
			expect(existsSync(f.worktrees)).toBe(false);
			writeConfig(f.checkout, "pi");
			expect(f.call("create").status).toBe(0);
			const original = readFileSync(f.path, "utf8");
			expect(f.call(...start).stderr).toContain("fresh");
			expect(readFileSync(f.path, "utf8")).toBe(original);
			expect(existsSync(f.log)).toBe(false);
		} finally { rmSync(f.root, { recursive: true, force: true }); }
	}, 30000);

	it("does not downgrade after adapter failure, policy drift or missing execution evidence", () => {
		const f = setup();
		try {
			writeFileSync(f.adapter, "#!/bin/sh\nexit 23\n");
			expect(f.call("start", "--sandbox", "restricted").status).toBe(23);
			const record = JSON.parse(readFileSync(f.path, "utf8"));
			writeConfig(f.checkout, "other");
			expect(f.call("resume").stderr).toContain("restricted harness");
			writeConfig(f.checkout, "pi");
			writeFileSync(f.policy, JSON.stringify({ harness: "pi", restricted: { pi: join(f.root, "fake-agent") } }));
			expect(f.call("launch").stderr).toContain("binding changed");
			rmSync(f.policy);
			expect(f.call("launch").status === 0).toBe(false);
			expect(f.call("resume").status === 0).toBe(false);
			for (const bad of [{ ...record, execution: undefined }, { ...record, version: 3 }, { ...record, execution: { profile: "other", harness: "pi" } }]) {
				writeFileSync(f.path, JSON.stringify(bad));
				expect(f.call("run", "true").status === 0).toBe(false);
				expect(f.call("resume").status === 0).toBe(false);
			}
			expect(existsSync(f.leak)).toBe(false);
		} finally { rmSync(f.root, { recursive: true, force: true }); }
	}, 30000);
});

describe("standalone sandbox", () => {
	it("runs only the operator's matching launcher, without a checkout, inherited project state or session", () => {
		const fixture = createRepositoryFixture();
		try {
			const dir = join(fixture.root, "agent-session");
			mkdirSync(dir);
			const executable = join(dir, "other harness"), marker = join(dir, "unexpected");
			writeFileSync(executable, `#!/bin/sh\n[ "$#" = 0 ] && [ "$PWD" = / ] || exit 12\n` +
				`[ -z "$AGENT_SESSION_CONFIG$AGENT_SESSION_PI_PEERS$UNRELATED" ] || exit 13\necho isolated; exit 23\n`);
			chmodSync(executable, 0o700);
			const fallback = createFakeAgent(fixture.root, marker);
			writeConfig(fixture.checkout, fallback, [fallback]);
			const env = { XDG_CONFIG_HOME: fixture.root, AGENT_SESSION_PI_PEERS: "1", UNRELATED: "canary" };
			const args = ["sandbox", "disposable"];
			const policy = join(dir, "sandbox.json");
			writeFileSync(policy, JSON.stringify({ harness: "other", disposable: { other: executable } }));
			for (const cwd of [fixture.root, fixture.checkout]) {
				const result = runCli(cwd, args, env);
				expect(result.status).toBe(23);
				expect(result.stdout).toBe("isolated\n");
			}
			expect(existsSync(marker)).toBe(false);
			expect(existsSync(fixture.worktrees)).toBe(false);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("refuses missing, mismatched and malformed bindings, extra arguments and slug forms", () => {
		const root = mkdtempSync(join(tmpdir(), "sandbox-refusal-"));
		try {
			const env = { XDG_CONFIG_HOME: root }, marker = join(root, "launched");
			const executable = createFakeAgent(root, marker);
			const dir = join(root, "agent-session"), policy = join(dir, "sandbox.json");
			mkdirSync(dir);
			const args = ["sandbox", "disposable"];
			expect(runCli(root, args, env).stderr).toContain("sandbox.json");
			for (const binding of [null, { harness: "other", disposable: { pi: executable } },
				{ harness: "pi", disposable: { pi: "./fake-agent" } }, { harness: "pi", disposable: { pi: [executable] } }]) {
				writeFileSync(policy, JSON.stringify(binding));
				expect(runCli(root, args, env).status).toBe(64);
			}
			writeFileSync(policy, JSON.stringify({ harness: "pi", disposable: { pi: executable } }));
			chmodSync(policy, 0o666);
			expect(runCli(root, args, env).status).toBe(64);
			chmodSync(policy, 0o600);
			for (const invalid of [["sandbox"], ["sandbox", "restricted"], [...args, "--resume"], ["task", ...args], [".", ...args]]) {
				expect(runCli(root, invalid, env).status).toBe(64);
			}
			expect(existsSync(marker)).toBe(false);
			rmSync(executable);
			expect(runCli(root, args, env).stderr).toContain("ENOENT");
		} finally { rmSync(root, { recursive: true, force: true }); }
	});

	it("advertises a global command only and completes exactly one profile", () => {
		const fixture = createRepositoryFixture();
		try {
			const bin = installFixtureCLI(fixture);
			expect(runCli(fixture.root, []).stderr).toContain("agent-session sandbox disposable");
			expect(runCli(fixture.root, ["__complete", "targets"]).stdout).toContain("sandbox\n");
			expect(runCli(fixture.root, ["__complete", "commands"]).stdout.includes("sandbox")).toBe(false);
			for (const shell of ["bash", "zsh", "fish"]) {
				const path = join(fixture.root, "generated");
				writeFileSync(path, runCli(fixture.root, ["completion", shell]).stdout);
				const script = shell === "bash" ? `
source ./generated
COMP_WORDS=(as sandbox ''); COMP_CWORD=2; _agent_session; echo "\${COMPREPLY[@]}"
echo END
COMP_WORDS=(as sandbox disposable ''); COMP_CWORD=3; _agent_session; echo "\${COMPREPLY[@]}"`
					: shell === "zsh" ? `
_describe() { local name=$2; print -rl -- "\${(@P)name}"; }
probe() { source ./generated; }
words=(as sandbox ''); CURRENT=3; probe
echo END
words=(as sandbox disposable ''); CURRENT=4; probe; :`
					: `
set -g fish_complete_path "$PWD"
complete -c agent-session -e
source ./generated
complete -C 'agent-session sandbox '
echo END
complete -C 'agent-session sandbox disposable '; true`;
				const flag = shell === "fish" ? "--no-config" : shell === "zsh" ? "-f" : "--noprofile";
				const result = spawnSync(shell, [flag, "-c", script], { cwd: fixture.root, env: { ...process.env, PATH: `${bin}:${process.env.PATH}` }, encoding: "utf8" });
				if (result.status !== 0 || result.stderr) throw Error(`${shell}: ${result.stderr}`);
				expect(`${shell}:${result.stdout.trim()}`).toBe(`${shell}:disposable\nEND`);
			}
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});
});

describe("agent-session create and start", () => {
	it("runs installed completions without the TypeScript loader and matches source output", () => {
		const args = ["completion", "bash"];
		const source = spawnSync("node", [sourceCli, ...args], { encoding: "utf8" });
		expect(source.status).toBe(0);
		expect(source.stdout.length).toBeGreaterThan(0);
		const installed = spawnSync("agent-session", args, {
			encoding: "utf8", env: { ...process.env, NODE_OPTIONS: "--no-experimental-strip-types" },
		});
		if (installed.status !== 0) throw new Error(installed.stderr);
		expect(installed.stdout).toBe(source.stdout);
	});

	it("creates, inspects and receipt-finishes sessions through the installed package outside the source checkout", () => {
		const fixture = createRepositoryFixture();
		try {
			const installed = (command: string, args: string[], cwd = fixture.checkout) => spawnSync(command, args, {
				cwd,
				encoding: "utf8",
			});
			const created = installed("as", ["installed-package", "create", "--json"]);
			expect(created.status).toBe(0);
			const creationReceipt = JSON.parse(created.stdout);
			expect(creationReceipt.version).toBe(1);
			expect(creationReceipt.dryRun).toBe(false);
			const inventory = installed("agent-session", ["list", "--json"]);
			const source = spawnSync("node", [sourceCli, "list", "--json"], { cwd: fixture.checkout, encoding: "utf8" });
			expect(inventory.status).toBe(0);
			expect(source.status).toBe(0);
			expect(inventory.stdout).toBe(source.stdout);
			const worktree = join(realpathSync(fixture.worktrees), "installed-package");
			expect(creationReceipt.session.worktreePath).toBe(worktree);
			const nested = join(worktree, "nested");
			mkdirSync(nested);
			const current = installed("as", [".", "list", "--inspect", "--json"], nested);
			expect(current.stderr).toBe("");
			expect(current.status).toBe(0);
			expect(JSON.parse(current.stdout).sessions[0].slug).toBe("installed-package");
			const diagnosis = installed("as", [".", "doctor", "--json"], nested);
			expect(diagnosis.status).toBe(0);
			expect(JSON.parse(diagnosis.stdout).slug).toBe("installed-package");
			expect(installed("as", ["doctor", "--json"]).status).toBe(0);
			expect(installed("as", ["doctor", "cd"]).stderr).toContain("Session commands use <task-slug> <command>");
			expect(installed("agent-session", [".", "cd"], nested).stdout).toBe(`${worktree}\n`);
			rmSync(nested, { recursive: true });
			const status = installed("as", ["installed-package", "list", "--inspect", "--json"]);
			expect(status.status).toBe(0);
			const catalog = JSON.parse(status.stdout);
			expect(catalog.sessions.length).toBe(1);
			expect(catalog.sessions[0].worktreePath).toBe(worktree);
			const path = installed("agent-session", ["installed-package", "cd"]);
			expect(path.status).toBe(0);
			expect(path.stdout).toBe(`${worktree}\n`);
			const candidates = installed("as", ["__complete", "finish"]);
			expect(candidates.status).toBe(0);
			expect(candidates.stdout).toBe("installed-package\n");
			const preview = installed("as", ["installed-package", "finish", "--keep-branch", "--dry-run", "--json"]);
			expect(preview.status).toBe(0);
			const receipt = JSON.parse(preview.stdout).plan.receipt;
			expect(receipt.length).toBe(64);
			const finished = installed("as", ["installed-package", "finish", "--keep-branch", "--yes", "--expected", receipt]);
			expect(finished.status).toBe(0);
			expect(existsSync(worktree)).toBe(false);
			expect(git(fixture.checkout, "branch", "--list", "agent/installed-package")).toBe("agent/installed-package");
		} finally {
			rmSync(fixture.root, { recursive: true, force: true });
		}
	});

	for (const scenario of ["wrapper SIGTERM", "group SIGINT", "surviving worker"]) it(`handles cancellation with ${scenario} without losing activity evidence`, async () => {
		const group = scenario === "group SIGINT", surviving = scenario === "surviving worker";
		const fixture = createRepositoryFixture();
		let managed: ReturnType<typeof spawn> | undefined;
		try {
			const bin = join(fixture.root, "bin"); mkdirSync(bin);
			writeFileSync(join(bin, "devenv"), '#!/bin/sh\nshift 3\nexec "$@"\n', { mode: 0o755 });
			const env = { ...process.env, PATH: `${bin}:${process.env.PATH}` };
			const created = spawnSync("as", ["cancelled", "create", "--json"], { cwd: fixture.checkout, env, encoding: "utf8" });
			if (created.status !== 0) throw new Error(created.stderr);
			const marker = join(fixture.root, "running");
			const workerCode = surviving ? "require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {stdio: 'ignore'});" : "";
			managed = spawn("as", ["cancelled", "run", "node", "-e", `${workerCode}require('node:fs').writeFileSync(process.argv[1], 'ready'); setInterval(() => {}, 1000)`, marker],
				{ cwd: fixture.checkout, env, stdio: "ignore", detached: true });
			const exited = new Promise((resolve) => managed!.once("exit", (code, signal) => resolve({ code, signal })));
			for (let i = 0; i < 200 && !existsSync(marker); i++) await new Promise((resolve) => setTimeout(resolve, 25));
			expect(existsSync(marker)).toBe(true);
			process.kill(group ? -managed.pid! : managed.pid!, group ? "SIGINT" : "SIGTERM");
			expect(await exited).toEqual({ code: group ? 130 : 143, signal: null });
			const record = JSON.parse(readFileSync(sessionMetadataPath(fixture.checkout, "cancelled"), "utf8"));
			if (surviving) {
				expect(record.activeOperations).toMatchObject([{ pid: managed.pid }]);
				expect(record.interruptedOperations).toBeUndefined();
			} else {
				expect(record.activeOperations).toEqual([]);
				expect(record.interruptedOperations).toMatchObject([{ pid: managed.pid, signal: group ? "SIGINT" : "SIGTERM", outcome: "interrupted" }]);
				const finish = (...flags: string[]) => spawnSync("as", ["cancelled", "finish", "--keep-branch", ...flags], { cwd: fixture.checkout, env, encoding: "utf8" });
				const preview = finish("--dry-run", "--json");
				if (preview.status !== 0) throw new Error(preview.stderr);
				const { plan } = JSON.parse(preview.stdout);
				expect(plan.interruptedOperations).toMatchObject([{ pid: managed.pid, state: "interrupted", outcome: "unknown" }]);
				const done = finish("--expected", plan.receipt, "--yes", "--json");
				if (done.status !== 0) throw new Error(done.stderr);
				expect(JSON.parse(done.stdout).interruptedOperations).toEqual(plan.interruptedOperations);
			}
		} finally {
			if (managed?.pid) try { process.kill(-managed.pid, "SIGKILL"); } catch { /* group already stopped */ }
			rmSync(fixture.root, { recursive: true, force: true });
		}
	}, 90000);

	it("releases a hard-killed managed run through the installed package", async () => {
		const fixture = createRepositoryFixture();
		let managed: ReturnType<typeof spawn> | undefined, worker: number | undefined;
		try {
			const bin = join(fixture.root, "test-bin"); mkdirSync(bin);
			// Keep the real packaged run/lease path, but avoid evaluating a second devenv shell in the fixture.
			writeFileSync(join(bin, "devenv"), '#!/bin/sh\nshift 3\nexec "$@"\n', { mode: 0o755 });
			const env = { ...process.env, PATH: `${bin}:${process.env.PATH}` };
			const installed = (...args: string[]) => spawnSync("agent-session", args, { cwd: fixture.checkout, env, encoding: "utf8" });
			const created = installed("abrupt", "create", "--json");
			if (created.status !== 0) throw new Error(created.stderr);
			const { session } = JSON.parse(created.stdout);
			const marker = join(fixture.root, "worker-pid");
			managed = spawn("agent-session", ["abrupt", "run", "node", "-e", "require('node:fs').writeFileSync(process.argv[1], String(process.pid)); setInterval(() => {}, 1000)", marker],
				{ cwd: fixture.checkout, env, stdio: "ignore" });
			for (let i = 0; i < 200 && !existsSync(marker); i++) await new Promise((resolve) => setTimeout(resolve, 25));
			worker = Number(readFileSync(marker, "utf8"));
			const exited = new Promise((resolve) => managed!.once("exit", resolve));
			managed.kill("SIGKILL");
			await exited;
			const args = ["abrupt", "finish", "--keep-branch"];
			const held = installed(...args, "--dry-run", "--json");
			expect(held.status).toBe(1);
			expect(held.stderr).toContain("Processes still have cwd");
			process.kill(worker, "SIGKILL"); worker = undefined;
			await new Promise((resolve) => setTimeout(resolve, 150));
			const preview = installed(...args, "--dry-run", "--json");
			if (preview.status !== 0) throw new Error(preview.stderr);
			const { plan } = JSON.parse(preview.stdout);
			expect(plan.interruptedOperations).toMatchObject([{ pid: managed.pid, state: "interrupted", outcome: "unknown" }]);
			const apply = installed(...args, "--expected", plan.receipt, "--yes", "--json");
			if (apply.status !== 0) throw new Error(apply.stderr);
			expect(JSON.parse(apply.stdout)).toMatchObject({ outcome: "finished", interruptedOperations: plan.interruptedOperations });
			expect(existsSync(session.worktreePath)).toBe(false);
			expect(git(fixture.checkout, "branch", "--list", session.branch)).toBe(session.branch);
		} finally {
			if (managed?.exitCode === null && managed.signalCode === null) managed.kill("SIGKILL");
			if (worker) try { process.kill(worker, "SIGKILL"); } catch { /* already stopped */ }
			rmSync(fixture.root, { recursive: true, force: true });
		}
	}, 90000);

	it("is packaged and configured by the shared devenv module", () => {
		expect(existsSync(cliScript)).toBe(true);
		const module = readFileSync("modules/flake/agent-session/devenv.nix", "utf8");

		expect(module).toContain("options.agentSession");
		expect(module).toContain('default = ".worktrees"');
		expect(module).toContain('default = [ "pi" ]');
		expect(module.includes("verifyCommand")).toBe(false);
		expect(module.includes("verify_command")).toBe(false);
		expect(module).toContain("packages = [ agentSessionPackage ]");
		expect(module).toContain("pkgs.nodejs_24");
		expect(module.includes("pkgs.bun")).toBe(false);
		expect(module).toContain("share/bash-completion/completions/agent-session");
		expect(module).toContain("share/zsh/site-functions/_agent_session");
		expect(module).toContain(
			"share/fish/vendor_completions.d/agent-session.fish",
		);
		expect(module).toContain("nix-support/setup-hook");
		expect(module).toContain('"$out/bin/as"');
		expect(module).toContain("bash-completion/completions/as");
		expect(module).toContain("fish/vendor_completions.d/as.fish");
		// FPATH exported by direnv replaces a running Zsh's existing fpath.
		expect(module.includes("addToSearchPath FPATH")).toBe(false);
		expect(module).toContain("env.AGENT_SESSION_COMPLETION_ROOT");
		expect(module).toContain("env.AGENT_SESSION_CONFIG = runtimeConfig;");
		expect(module).toContain("env.DIRENV_ZSH_COMPLETION_DIRS");
	});

	it("starts from the fetched remote default tip and launches the configured agent", () => {
		const fixture = createRepositoryFixture();
		try {
			const agentCwd = join(fixture.root, "agent-cwd");
			const fakeAgent = createFakeAgent(fixture.root, agentCwd);
			writeConfig(fixture.checkout, fakeAgent);
			const localHeadBefore = git(fixture.checkout, "rev-parse", "HEAD");
			git(
				fixture.checkout,
				"symbolic-ref",
				"refs/remotes/origin/HEAD",
				"refs/remotes/origin/stale-local-default",
			);
			const latestRemoteHead = advanceRemoteDefault(fixture);

			const result = runCli(fixture.checkout, ["git-hygiene", "start"]);
			const worktree = join(realpathSync(fixture.worktrees), "git-hygiene");

			expect(result.status).toBe(0);
			expect(result.stderr.includes("STARTED")).toBe(false);
			expect(result.stderr.includes("COMPLETED")).toBe(false);
			expect(result.stderr).toContain("Launching · git-hygiene · agent/git-hygiene");
			expect(readFileSync(agentCwd, "utf8").trim()).toBe(worktree);
			expect(git(worktree, "branch", "--show-current")).toBe(
				"agent/git-hygiene",
			);
			expect(git(worktree, "rev-parse", "HEAD")).toBe(latestRemoteHead);
			expect(git(fixture.checkout, "rev-parse", "HEAD")).toBe(localHeadBefore);
			expect(git(fixture.checkout, "branch", "--show-current")).toBe("master");
			expect(
				existsSync(
					join(
						fixture.checkout,
						".git",
						"agent-session",
						"sessions",
						"git-hygiene.json",
					),
				),
			).toBe(true);
		} finally {
			rmSync(fixture.root, { recursive: true, force: true });
		}
	});

	it("creates a prepared session without launching an agent", () => {
		const fixture = createRepositoryFixture();
		try {
			const agentCwd = join(fixture.root, "agent-cwd");
			const fakeAgent = createFakeAgent(fixture.root, agentCwd);
			writeConfig(fixture.checkout, fakeAgent);

			const result = runCli(fixture.checkout, ["agent-friendly", "create"]);

			expect(result.status).toBe(0);
			const worktree = join(realpathSync(fixture.worktrees), "agent-friendly");
			expect(result.stderr.includes("Agent worktree ready")).toBe(false);
			expect(result.stdout).toContain("Ready · agent-friendly");
			expect(existsSync(agentCwd)).toBe(false);
			expect(existsSync(worktree)).toBe(true);
			expect(git(worktree, "branch", "--show-current")).toBe(
				"agent/agent-friendly",
			);
			expect(
				existsSync(sessionMetadataPath(fixture.checkout, "agent-friendly")),
			).toBe(true);
		} finally {
			rmSync(fixture.root, { recursive: true, force: true });
		}
	});

	it("keeps human create and start preparation quiet with one durable result", () => {
		const fixture = createRepositoryFixture("agent-quiet-creation-");
		try {
			writeConfig(fixture.checkout, "true", ["sh", "-c", "printf 'preparation stdout noise\\n'; printf 'preparation stderr noise\\n' >&2"]);
			const terminal = join(fixture.root, "creation-terminal.mjs");
			writeFileSync(terminal, 'for (const stream of [process.stdout, process.stderr]) Object.defineProperties(stream, { isTTY: { value: true }, columns: { value: 90 } });\n');
			for (const command of ["create", "start"]) {
				const slug = `quiet-${command}`;
				const args = [slug, command, ...(command === "start" ? ["--no-agent"] : []), "--color=never"];
				const result = runCli(fixture.checkout, args, { TERM: "xterm-256color", NODE_OPTIONS: `--import=${terminal}` });
				expect(result.status).toBe(0);
				expect(result.stdout).toContain(`Ready · ${slug}`);
				expect(result.stdout).toContain(`agent/${slug}`);
				expect(result.stdout).toContain(join(realpathSync(fixture.worktrees), slug));
				expect(result.stdout.split("Ready ·").length).toBe(2);
				const all = result.stdout + result.stderr;
				for (const noise of ["preparation stdout noise", "preparation stderr noise", "Preparing worktree", "HEAD is now", "STARTED", "COMPLETED", "Agent worktree ready"]) expect(all.includes(noise)).toBe(false);
				expect(result.stderr).toContain("Preparing environment");
				expect(result.stderr).toContain("\r\u001b[2K");
				expect(/\u001b\[[0-9;]*m/.test(all)).toBe(false);
			}
			const verbose = runCli(fixture.checkout, ["verbose-create", "create", "--verbose", "--color=never"]);
			expect(verbose.status).toBe(0);
			expect(verbose.stdout + verbose.stderr).toContain("preparation stdout noise");
			expect(verbose.stdout + verbose.stderr).toContain("preparation stderr noise");
			expect(verbose.stdout).toContain("Ready · verbose-create");
			const piped = runCli(fixture.checkout, ["piped-create", "create", "--color=never"]);
			expect(piped.status).toBe(0);
			expect(piped.stderr.trim().split("\n").length).toBe(1);
			expect((piped.stdout + piped.stderr).includes("\u001b")).toBe(false);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("controls human creation colour and completes presentation flags without affecting machine output", () => {
		const fixture = createRepositoryFixture("agent-creation-colour-");
		try {
			writeConfig(fixture.checkout, "true");
			const terminal = join(fixture.root, "colour-terminal.mjs");
			writeFileSync(terminal, 'for (const stream of [process.stdout, process.stderr]) Object.defineProperties(stream, { isTTY: { value: true }, columns: { value: 90 } });\n');
			const cases = [
				{ flag: "--color=auto", tty: true, noColor: "", colour: true },
				{ flag: "--color=auto", tty: true, noColor: "1", colour: false },
				{ flag: "--color=never", tty: true, noColor: "", colour: false },
				{ flag: "--color=always", tty: false, noColor: "1", colour: true },
			];
			for (const [index, item] of cases.entries()) {
				const result = runCli(fixture.checkout, [`colour-${index}`, "create", item.flag], { NODE_OPTIONS: item.tty ? `--import=${terminal}` : "", TERM: "xterm-256color", NO_COLOR: item.noColor });
				expect(result.status).toBe(0);
				expect(/\u001b\[[0-9;]*m/.test(result.stdout)).toBe(item.colour);
			}
			for (const command of ["create", "start"]) {
				const completion = runCli(fixture.checkout, ["__complete", `options:${command}`]);
				for (const flag of ["--color=auto", "--color=always", "--color=never", "--verbose"]) expect(completion.stdout).toContain(flag);
				expect(runCli(fixture.checkout, ["bad-colour", command, "--color=rainbow"]).status).toBe(64);
			}
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("preserves preparation stdin while capturing successful output", () => {
		const fixture = createRepositoryFixture("agent-preparation-input-");
		try {
			const answer = join(fixture.root, "answer");
			writeConfig(fixture.checkout, "true", ["node", "-e", `const fs = require('node:fs'); fs.writeFileSync(${tomlString(answer)}, fs.readFileSync(0, 'utf8')); console.log('hidden successful output');`]);
			const result = spawnSync("node", [cliScript, "stdin-create", "create"], {
				cwd: fixture.checkout, encoding: "utf8", input: "fixture input\n",
				env: { ...process.env, AGENT_SESSION_CONFIG: runtimeConfigPath(fixture.checkout), PI_SESSION_FILE: "", PI_SESSION_ID: "" },
			});
			expect(result.status).toBe(0);
			expect(readFileSync(answer, "utf8")).toBe("fixture input\n");
			expect(result.stdout).toContain("Ready · stdin-create");
			expect((result.stdout + result.stderr).includes("hidden successful output")).toBe(false);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("retains original human preparation failure evidence without noisy rollback logs or false readiness", () => {
		const fixture = createRepositoryFixture("agent-quiet-failure-");
		try {
			writeConfig(fixture.checkout, "true", ["sh", "-c", "printf 'fixture context on stdout\\n'; printf 'fixture preparation error\\n' >&2; exit 7"]);
			const result = runCli(fixture.checkout, ["failed-prepare", "create"]);
			expect(result.status).toBe(1);
			expect(result.stdout).toBe("");
			expect(result.stderr).toContain("fixture context on stdout");
			expect(result.stderr).toContain("fixture preparation error");
			expect(result.stderr).toContain("status 7");
			for (const noise of ["Ready ·", "STARTED", "COMPLETED", "Deleted branch", "HEAD is now"]) expect(result.stderr.includes(noise)).toBe(false);
			expect(existsSync(join(fixture.worktrees, "failed-prepare"))).toBe(false);
			expect(existsSync(sessionMetadataPath(fixture.checkout, "failed-prepare"))).toBe(false);
			expect(git(fixture.checkout, "branch", "--list", "agent/failed-prepare")).toBe("");
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("colours only the human preparation failure headline and honours colour overrides", () => {
		const fixture = createRepositoryFixture("agent-failure-colour-");
		try {
			writeConfig(fixture.checkout, "true", ["sh", "-c", "printf 'original stdout context\\n'; printf 'original stderr detail\\n' >&2; exit 7"]);
			const terminal = join(fixture.root, "failure-terminal.mjs");
			writeFileSync(terminal, 'for (const stream of [process.stdout, process.stderr]) Object.defineProperties(stream, { isTTY: { value: true }, columns: { value: 90 } });\n');
			const cases = [
				{ flags: [], tty: true, noColor: "", red: true },
				{ flags: ["--color=never"], tty: true, noColor: "", red: false },
				{ flags: [], tty: true, noColor: "1", red: false },
				{ flags: [], tty: false, noColor: "", red: false },
				{ flags: ["--color=always"], tty: false, noColor: "1", red: true },
				{ flags: ["--json", "--color=always"], tty: true, noColor: "", red: false },
			];
			for (const item of cases) {
				const result = runCli(fixture.checkout, ["failed", "create", ...item.flags], { TERM: "xterm-256color", NO_COLOR: item.noColor, NODE_OPTIONS: item.tty ? `--import=${terminal}` : "" });
				expect(result.status).toBe(1);
				expect(result.stdout).toBe("");
				expect(result.stderr.includes("\u001b[31mWorktree preparation failed.\u001b[0m\n")).toBe(item.red);
				expect(result.stderr).toContain("Configured command exited with status 7.\noriginal stdout context\noriginal stderr detail\n");
				expect(result.stderr.split("\u001b[31m").length).toBe(item.red ? 2 : 1);
				if (item.flags.includes("--json")) expect(result.stderr.includes("\u001b")).toBe(false);
			}
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("preserves launched agent output and exit status after quiet start preparation", () => {
		const fixture = createRepositoryFixture("agent-quiet-handoff-");
		try {
			const agent = join(fixture.root, "speaking-agent");
			writeFileSync(agent, "#!/bin/sh\nprintf 'agent stdout stays visible\\n'\nprintf 'agent stderr stays visible\\n' >&2\nexit 7\n", { mode: 0o755 });
			writeConfig(fixture.checkout, agent, ["sh", "-c", "printf 'hidden preparation noise\\n'"]);
			const result = runCli(fixture.checkout, ["handoff", "start"]);
			expect(result.status).toBe(7);
			expect(result.stdout).toContain("agent stdout stays visible");
			expect(result.stderr).toContain("agent stderr stays visible");
			expect((result.stdout + result.stderr).includes("hidden preparation noise")).toBe(false);
			expect(existsSync(sessionMetadataPath(fixture.checkout, "handoff"))).toBe(true);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("returns one persisted creation receipt with JSON progress despite subprocess output", () => {
		const fixture = createRepositoryFixture();
		try {
			const launched = join(fixture.root, "agent-launched");
			const prepared = join(fixture.root, "prepared");
			writeConfig(fixture.checkout, createFakeAgent(fixture.root, launched), [
				"bash", "-c", `printf 'preparation stdout\\n'; printf 'preparation stderr\\n' >&2; printf '%s' "$PWD" > ${tomlString(prepared)}`,
			]);
			const result = runCli(fixture.checkout, ["json-created", "create", "--json", "--color=always", "--verbose"]);
			expect(result.status).toBe(0);
			const payload = JSON.parse(result.stdout);
			expect(payload.version).toBe(1);
			expect(payload.command).toBe("create");
			expect(payload.dryRun).toBe(false);
			expect(payload.session.slug).toBe("json-created");
			expect(payload.session.branch).toBe("agent/json-created");
			expect(payload.session.worktreePath).toBe(join(realpathSync(fixture.worktrees), "json-created"));
			expect(JSON.stringify(payload.session)).toBe(JSON.stringify(JSON.parse(readFileSync(sessionMetadataPath(fixture.checkout, "json-created"), "utf8"))));
			expect(result.stdout.trim().split("\n").length).toBe(1);
			expect(readFileSync(prepared, "utf8")).toBe(payload.session.worktreePath);
			expect(existsSync(launched)).toBe(false);
			const events = result.stderr.trim().split("\n").map((line) => JSON.parse(line));
			expect(events.every((event) => event.version === 1 && event.type === "progress" && event.command === "create")).toBe(true);
			expect(events.filter((event) => event.status === "completed").map((event) => event.phase).join(",")).toBe("remote-sync,worktree-create,worktree-prepare,metadata-record");
		} finally {
			rmSync(fixture.root, { recursive: true, force: true });
		}
	});

	it("emits no creation receipt and rolls back a failed JSON preparation", () => {
		const fixture = createRepositoryFixture();
		try {
			writeConfig(fixture.checkout, "true", ["bash", "-c", "printf 'failed preparation stdout\\n'; printf 'failed preparation stderr\\n' >&2; exit 7"]);
			const result = runCli(fixture.checkout, ["json-failed", "create", "--json"]);
			expect(result.status).toBe(1);
			expect(result.stdout).toBe("");
			expect(result.stderr).toContain("failed preparation stderr");
			const events = result.stderr.split("\n").filter((line) => line.startsWith("{")).map((line) => JSON.parse(line));
			expect(events.some((event) => event.phase === "worktree-prepare" && event.status === "failed")).toBe(true);
			expect(events.some((event) => event.phase === "metadata-record")).toBe(false);
			expect(existsSync(join(fixture.worktrees, "json-failed"))).toBe(false);
			expect(existsSync(sessionMetadataPath(fixture.checkout, "json-failed"))).toBe(false);
			expect(git(fixture.checkout, "branch", "--list", "agent/json-failed")).toBe("");
			expect(git(fixture.checkout, "worktree", "list", "--porcelain").includes("json-failed")).toBe(false);
		} finally {
			rmSync(fixture.root, { recursive: true, force: true });
		}
	});

	it("retains captured Git failure diagnostics without emitting a JSON creation receipt", () => {
		const fixture = createRepositoryFixture();
		try {
			writeConfig(fixture.checkout, "true");
			git(fixture.checkout, "remote", "set-url", "origin", join(fixture.root, "missing-remote.git"));
			const result = runCli(fixture.checkout, ["json-fetch-failed", "create", "--json"]);
			expect(result.status).toBe(1);
			expect(result.stdout).toBe("");
			const events = result.stderr.split("\n").filter((line) => line.startsWith("{")).map((line) => JSON.parse(line));
			const failed = events.find((event) => event.phase === "remote-sync" && event.status === "failed");
			expect(failed?.detail.includes("missing-remote.git")).toBe(true);
			expect(existsSync(sessionMetadataPath(fixture.checkout, "json-fetch-failed"))).toBe(false);
			expect(git(fixture.checkout, "branch", "--list", "agent/json-fetch-failed")).toBe("");
		} finally {
			rmSync(fixture.root, { recursive: true, force: true });
		}
	});

	it("flushes large status JSON completely through source and installed entrypoints", () => {
		const fixture = createRepositoryFixture();
		try {
			writeConfig(fixture.checkout, "true");
			const directory = join(fixture.checkout, ".git", "agent-session", "sessions");
			mkdirSync(directory, { recursive: true });
			for (let index = 0; index < 48; index++) {
				const slug = `large-session-${String(index).padStart(2, "0")}`;
				writeFileSync(join(directory, `${slug}.json`), JSON.stringify({
					version: 1, slug, branch: `agent/${slug}`, worktreePath: join(fixture.worktrees, slug),
					remote: "origin", defaultBranch: "master", createdAt: "2026-01-01T00:00:00.000Z", conversation: null,
					preexistingBranches: Array.from({ length: 128 }, (_, branch) => `feat/topic-${branch}-${"a".repeat(32)}`),
				}));
			}
			// Pause the reader until output arrives, then delay draining the pipe.
			// This makes truncation deterministic instead of relying on scheduling.
			const slowReader = `
import { spawn } from 'node:child_process';
const [entry, ...args] = process.argv.slice(1);
const child = spawn(entry, args, { stdio: ['ignore', 'pipe', 'pipe'] });
const chunks = [];
child.stdout.once('readable', () => setTimeout(() => {
  child.stdout.on('data', (chunk) => chunks.push(chunk));
  child.stdout.resume();
}, 100));
child.stderr.on('data', (chunk) => process.stderr.write(chunk));
child.on('error', (error) => { process.stderr.write(String(error)); process.exitCode = 1; });
child.on('close', (code) => { process.stdout.write(Buffer.concat(chunks)); process.exitCode = code ?? 1; });
`;
			const results = [["node", cliScript], ["as"]].map((entry) =>
				spawnSync("node", ["--input-type=module", "-e", slowReader, ...entry, "list", "--inspect", "--json"], {
					cwd: fixture.checkout,
					encoding: "utf8",
					env: { ...process.env, AGENT_SESSION_CONFIG: runtimeConfigPath(fixture.checkout) },
				}),
			);
			for (const result of results) {
				expect(result.status).toBe(0);
				expect(result.stdout.length > 128 * 1024).toBe(true);
				expect(result.stdout.endsWith("\n")).toBe(true);
				const payload = JSON.parse(result.stdout);
				expect(payload.version).toBe(1);
				expect(payload.sessions.length).toBe(48);
				expect(payload.sessions.at(-1).slug).toBe("large-session-47");
				expect(payload.sessions.at(-1).preexistingBranches.length).toBe(128);
			}
		} finally {
			rmSync(fixture.root, { recursive: true, force: true });
		}
	});

	it("previews creation with machine-readable progress and no mutation", () => {
		const fixture = createRepositoryFixture();
		try {
			const fakeAgent = createFakeAgent(
				fixture.root,
				join(fixture.root, "agent-cwd"),
			);
			writeConfig(fixture.checkout, fakeAgent, ["prepare-session"]);
			advanceRemoteDefault(fixture);
			const trackedDefaultBefore = git(
				fixture.checkout,
				"rev-parse",
				"refs/remotes/origin/master",
			);

			const result = runCli(fixture.checkout, [
				"preview",
				"create",
				"--dry-run",
				"--json",
			]);

			expect(result.status).toBe(0);
			const payload = JSON.parse(result.stdout) as {
				version: number;
				command: string;
				dryRun: boolean;
				plan: {
					branch: string;
					remote: string;
					defaultBranch: string;
					agentLaunch: boolean;
				};
			};
			expect(payload.version).toBe(1);
			expect(payload.command).toBe("create");
			expect(payload.dryRun).toBe(true);
			expect(payload.plan.branch).toBe("agent/preview");
			expect(payload.plan.remote).toBe("origin");
			expect(payload.plan.defaultBranch).toBe("master");
			expect(payload.plan.agentLaunch).toBe(false);
			const events = result.stderr
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line) as { type: string; status: string });
			expect(events[0]?.type).toBe("progress");
			expect(events[0]?.status).toBe("started");
			expect(events.at(-1)?.status).toBe("completed");
			expect(existsSync(join(fixture.worktrees, "preview"))).toBe(false);
			expect(existsSync(sessionMetadataPath(fixture.checkout, "preview"))).toBe(
				false,
			);
			expect(
				git(fixture.checkout, "rev-parse", "refs/remotes/origin/master"),
			).toBe(trackedDefaultBefore);
		} finally {
			rmSync(fixture.root, { recursive: true, force: true });
		}
	});

	it("creates a sibling session when invoked from a managed worktree", () => {
		const fixture = createRepositoryFixture();
		try {
			const { worktree: callerWorktree } = startManagedSession(
				fixture,
				"caller",
			);

			const result = runCli(callerWorktree, ["sibling", "start", "--no-agent"]);

			expect(result.status).toBe(0);
			expect(result.stdout).toContain("Ready · sibling");
			expect(existsSync(join(realpathSync(fixture.worktrees), "sibling"))).toBe(
				true,
			);
		} finally {
			rmSync(fixture.root, { recursive: true, force: true });
		}
	});

	it("rejects a missing module-generated runtime configuration", () => {
		const fixture = createRepositoryFixture();
		try {
			const result = runCli(fixture.checkout, ["git-hygiene", "start"], {
				AGENT_SESSION_CONFIG: "",
			});
			expect(result.status).toBe(1);
			expect(result.stderr).toContain("devenv module configuration");
			expect(
				git(fixture.checkout, "branch", "--list", "agent/git-hygiene"),
			).toBe("");
		} finally {
			rmSync(fixture.root, { recursive: true, force: true });
		}
	});

	it("does not expose imperative initialization", () => {
		const fixture = createRepositoryFixture();
		try {
			const result = runCli(fixture.checkout, ["init"]);
			expect(result.status).toBe(64);
			expect(result.stderr.includes("agent-session init")).toBe(false);
		} finally {
			rmSync(fixture.root, { recursive: true, force: true });
		}
	});

	it("rejects invalid task slugs before changing Git state", () => {
		const fixture = createRepositoryFixture();
		try {
			mkdirSync(fixture.worktrees, { recursive: true });
			const result = runCli(fixture.checkout, ["Git Hygiene", "start"]);
			expect(result.status).toBe(64);
			expect(result.stderr).toContain(
				"Use lowercase letters, numbers, dots, or dashes",
			);
		} finally {
			rmSync(fixture.root, { recursive: true, force: true });
		}
	});

	it("rejects absolute and traversing worktree roots", () => {
		const fixture = createRepositoryFixture();
		try {
			const fakeAgent = createFakeAgent(
				fixture.root,
				join(fixture.root, "agent-cwd"),
			);
			for (const worktreeRoot of [
				join(fixture.root, "outside"),
				"../outside",
			]) {
				writeConfig(fixture.checkout, fakeAgent, [], worktreeRoot);
				const result = runCli(fixture.checkout, ["unsafe-root", "start"]);
				expect(result.status).toBe(1);
				expect(result.stderr).toContain("project-local relative subtree");
			}
		} finally {
			rmSync(fixture.root, { recursive: true, force: true });
		}
	});

	it("rejects a project-local worktree root that is not Git-ignored", () => {
		const fixture = createRepositoryFixture();
		try {
			writeFileSync(join(fixture.checkout, ".gitignore"), "*.log\n");
			git(fixture.checkout, "add", ".gitignore");
			git(
				fixture.checkout,
				"-c",
				"commit.gpgsign=false",
				"-c",
				"user.name=Agent Session Test",
				"-c",
				"user.email=agent-session@example.invalid",
				"commit",
				"-m",
				"Stop ignoring worktrees",
			);
			const fakeAgent = createFakeAgent(
				fixture.root,
				join(fixture.root, "agent-cwd"),
			);
			writeConfig(fixture.checkout, fakeAgent);

			const result = runCli(fixture.checkout, ["not-ignored", "start"]);

			expect(result.status).toBe(1);
			expect(result.stderr).toContain("must be Git-ignored");
		} finally {
			rmSync(fixture.root, { recursive: true, force: true });
		}
	});
});

describe("explicit unrecorded-worktree retirement", () => {
	it("reviews a missing record in plain finish and confirms only removal of the exact clean worktree", () => {
		const fixture = createRepositoryFixture();
		try {
			const { worktree } = startManagedSession(fixture);
			const record = sessionMetadataPath(fixture.checkout, "git-hygiene");
			rmSync(record);
			const bin = join(fixture.root, "lsof-bin"); mkdirSync(bin);
			const probe = join(bin, "lsof");
			const safe = "#!/bin/sh\nprintf 'p1\\000fcwd\\000n/\\000\\n'\n";
			writeFileSync(probe, safe, { mode: 0o755 });
			const environment = { PATH: `${bin}:${process.env.PATH}`, TERM: "xterm-256color", TEST_PTY_ROWS: "28", TEST_PTY_COLUMNS: "120",
				NO_COLOR: "1", TEST_PTY_TIMEOUT: "10", TEST_PTY_PROMPT: "Enter: Finish" };
			const args = ["git-hygiene", "finish"];
			const created = runCli(fixture.checkout, ["other", "create", "--json"], environment);
			if (created.status !== 0) throw new Error(created.stderr);
			const otherPath = sessionMetadataPath(fixture.checkout, "other");
			const other = readFileSync(otherPath, "utf8");
			const terminal = (keys: string | string[], mutation = "", extra = {}) => runFixtureOnTerminal(fixture, ["node", cliScript, ...args], keys, mutation,
				{ ...environment, ...extra }, worktree);
			const refs = git(fixture.checkout, "for-each-ref", "--format=%(refname) %(objectname)");
			const originalHead = git(worktree, "rev-parse", "HEAD");
			writeFileSync(otherPath, JSON.stringify({ ...JSON.parse(other), worktreePath: worktree }));
			const ambiguous = runCli(fixture.checkout, args, environment);
			expect(ambiguous.status).toBe(1);
			expect(ambiguous.stdout).toContain("binding is ambiguous");
			expect(existsSync(worktree)).toBe(true);
			writeFileSync(otherPath, other);
			const pipe = runCli(fixture.checkout, args, environment);
			expect(pipe.status).toBe(1);
			expect(pipe.stdout).toContain("Session record missing");
			expect(pipe.stderr).toContain("terminal confirmation");
			const quit = terminal("q");
			expect(quit.status).toBe(0);
			expect(quit.output).toContain("Git registration verified");
			expect(existsSync(worktree)).toBe(true);
			const changed = terminal(["\r", "y"], "head", { TEST_PTY_PROMPTS: JSON.stringify(["Enter: Finish", "Y: Yes"]) });
			expect(changed.status).toBe(1);
			expect(changed.output).toContain("No local assets removed");
			expect(existsSync(worktree)).toBe(true);
			git(worktree, "reset", "--hard", originalHead);
			const active = terminal(["\r", "y"], "cwd-probe", { TEST_PTY_PROMPTS: JSON.stringify(["Enter: Finish", "Y: Yes"]) });
			expect(active.status).toBe(1);
			expect(active.output).toContain("Processes using worktree");
			expect(existsSync(worktree)).toBe(true);
			writeFileSync(probe, "#!/bin/sh\nexit 1\n");
			expect(runCli(fixture.checkout, args, environment).status).toBe(1);
			expect(existsSync(worktree)).toBe(true);
			writeFileSync(probe, safe);
			const local = join(worktree, "retain-me");
			writeFileSync(local, "uncommitted work");
			const dirty = runCli(fixture.checkout, args, environment);
			expect(dirty.stdout).toContain("Uncommitted changes");
			expect(readFileSync(local, "utf8")).toBe("uncommitted work");
			rmSync(local);
			const done = terminal("\ry");
			if (done.status !== 0) throw new Error(done.output);
			expect(done.output).toContain("All branches preserved");
			expect(existsSync(worktree)).toBe(false);
			expect(existsSync(record)).toBe(false);
			expect(git(fixture.checkout, "for-each-ref", "--format=%(refname) %(objectname)")).toBe(refs);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	}, 90000);

	it("previews and removes a dirty renamed worktree offline while preserving every ref", () => {
		const fixture = createRepositoryFixture("unrecorded session ");
		try {
			const { worktree } = startManagedSession(fixture);
			rmSync(sessionMetadataPath(fixture.checkout, "git-hygiene"));
			git(worktree, "branch", "-m", "fix/unrecorded-work");
			git(fixture.checkout, "branch", "unrelated-saved-branch");
			writeFileSync(join(worktree, "uncommitted"), "discard only after explicit force");
			writeFileSync(join(fixture.checkout, "primary-work"), "preserve primary");
			git(fixture.checkout, "remote", "set-url", "origin", join(fixture.root, "offline"));
			const refs = git(fixture.checkout, "for-each-ref", "--format=%(refname) %(objectname)");
			const preview = runCli(fixture.checkout, ["git-hygiene", "finish", "--force", "--dry-run", "--json"]);
			expect(preview.status).toBe(0);
			const plan = JSON.parse(preview.stdout).plan;
			expect(plan.state).toBe("unrecorded");
			expect(plan.worktreePath).toBe(worktree);
			expect(plan.currentBranch).toBe("fix/unrecorded-work");
			expect(plan.keepBranch).toBe(true);
			expect(plan.allBranchesPreserved).toBe(true);
			expect(plan.uncommittedWorkWillBeDiscarded).toBe(true);
			expect(plan.ownedBranches.length).toBe(0);
			expect(plan.clean).toBe(null);
			expect(readFileSync(join(worktree, "uncommitted"), "utf8")).toBe("discard only after explicit force");
			const human = runCli(fixture.checkout, ["git-hygiene", "finish", "--force", "--dry-run"]);
			expect(human.stdout).toContain("preserve all branches");
			const result = runCli(fixture.checkout, ["git-hygiene", "finish", "--force", "--keep-branch", "--yes"]);
			expect(result.status).toBe(0);
			expect(result.stdout).toContain("uncommitted and ignored local files");
			expect(existsSync(worktree)).toBe(false);
			expect(existsSync(sessionMetadataPath(fixture.checkout, "git-hygiene"))).toBe(false);
			expect(git(fixture.checkout, "for-each-ref", "--format=%(refname) %(objectname)")).toBe(refs);
			expect(readFileSync(join(fixture.checkout, "primary-work"), "utf8")).toBe("preserve primary");
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("reports detached HEAD risk without creating refs or claiming branch ownership", () => {
		const fixture = createRepositoryFixture();
		try {
			const { worktree } = startManagedSession(fixture);
			rmSync(sessionMetadataPath(fixture.checkout, "git-hygiene"));
			git(worktree, "checkout", "--detach", "HEAD");
			const refs = git(fixture.checkout, "for-each-ref", "--format=%(refname) %(objectname)");
			const preview = runCli(fixture.checkout, ["git-hygiene", "finish", "--force", "--dry-run", "--json"]);
			expect(preview.status).toBe(0);
			expect(JSON.parse(preview.stdout).plan.currentBranch).toBe(null);
			expect(JSON.parse(preview.stdout).plan.detachedHeadMayBecomeUnreachable).toBe(true);
			const result = runCli(fixture.checkout, ["git-hygiene", "finish", "--force", "--keep-branch", "--yes"]);
			expect(result.status).toBe(0);
			expect(result.stdout).toContain("Detached HEAD commits may become unreachable");
			expect(git(fixture.checkout, "for-each-ref", "--format=%(refname) %(objectname)")).toBe(refs);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("requires explicit force and confirmation, never expands bulk cleanup, and guards the current shell", () => {
		const fixture = createRepositoryFixture();
		try {
			const { worktree } = startManagedSession(fixture);
			rmSync(sessionMetadataPath(fixture.checkout, "git-hygiene"));
			git(worktree, "branch", "-m", "fix/unrecorded-work");
			for (const flags of [["--yes"], ["--dry-run"], ["--force"]]) {
				expect(runCli(fixture.checkout, ["git-hygiene", "finish", "--keep-branch", ...flags]).status).toBe(1);
				expect(existsSync(worktree)).toBe(true);
			}
			for (const selector of ["--all", "--gone"]) {
				for (const flags of [["--dry-run", "--json"], ["--yes"]]) {
					expect(runCli(fixture.checkout, ["finish", selector, "--force", "--keep-branch", ...flags]).status).toBe(0);
					expect(existsSync(worktree)).toBe(true);
				}
			}
			const nested = join(worktree, "nested"); mkdirSync(nested);
			for (const flags of [["--yes"], ["--dry-run", "--json"]]) {
				const result = runCli(nested, ["git-hygiene", "finish", "--force", "--keep-branch", ...flags]);
				expect(result.status).toBe(1);
				expect(result.stderr).toContain("current shell");
				expect(existsSync(worktree)).toBe(true);
			}
			writeFileSync(join(fixture.checkout, ".gitignore"), "");
			const ignored = runCli(fixture.checkout, ["git-hygiene", "finish", "--force", "--keep-branch", "--yes"], {
				GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "core.excludesFile", GIT_CONFIG_VALUE_0: "/dev/null",
			});
			expect(ignored.status).toBe(1);
			expect(ignored.stderr).toContain("Git-ignored");
			expect(existsSync(worktree)).toBe(true);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("does not interpret malformed, mismatched, directory or dangling records as absent", () => {
		const fixture = createRepositoryFixture();
		try {
			const { worktree } = startManagedSession(fixture);
			const path = sessionMetadataPath(fixture.checkout, "git-hygiene");
			const original = JSON.parse(readFileSync(path, "utf8"));
			for (const contents of ["not JSON", "null", JSON.stringify({ ...original, worktreePath: fixture.seed })]) {
				writeFileSync(path, contents);
				expect(runCli(fixture.checkout, ["git-hygiene", "finish", "--force", "--keep-branch", "--yes"]).status).toBe(1);
				expect(existsSync(worktree)).toBe(true);
				expect(readFileSync(path, "utf8")).toBe(contents);
			}
			rmSync(path); symlinkSync(join(fixture.root, "missing-record"), path);
			for (const command of ["finish", "repair"]) {
				const flags = command === "finish" ? ["--force", "--keep-branch", "--yes"] : [];
				expect(runCli(fixture.checkout, ["git-hygiene", command, ...flags]).status).toBe(1);
				expect(lstatSync(path).isSymbolicLink()).toBe(true);
			}
			rmSync(path); mkdirSync(path);
			expect(runCli(fixture.checkout, ["git-hygiene", "finish", "--force", "--keep-branch", "--yes"]).status).toBe(1);
			rmSync(path, { recursive: true });
			rmSync(join(path, ".."), { recursive: true });
			writeFileSync(join(path, ".."), "invalid metadata directory");
			expect(runCli(fixture.checkout, ["git-hygiene", "finish", "--force", "--keep-branch", "--yes"]).status).toBe(1);
			rmSync(join(path, ".."));
			symlinkSync(join(fixture.root, "missing-store"), join(path, ".."));
			expect(runCli(fixture.checkout, ["git-hygiene", "finish", "--force", "--keep-branch", "--yes"]).status).toBe(1);
			expect(existsSync(worktree)).toBe(true);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("refuses absent, locked, unregistered, symlinked and foreign configured slots", () => {
		const fixture = createRepositoryFixture();
		try {
			const { worktree } = startManagedSession(fixture);
			rmSync(sessionMetadataPath(fixture.checkout, "git-hygiene"));
			git(fixture.checkout, "worktree", "lock", worktree);
			expect(runCli(fixture.checkout, ["git-hygiene", "finish", "--force", "--keep-branch", "--yes"]).status).toBe(1);
			git(fixture.checkout, "worktree", "unlock", worktree);
			const moved = join(fixture.root, "moved");
			git(fixture.checkout, "worktree", "move", worktree, moved);
			expect(runCli(fixture.checkout, ["git-hygiene", "finish", "--force", "--keep-branch", "--yes"]).status).toBe(1);
			symlinkSync(moved, worktree);
			expect(runCli(fixture.checkout, ["git-hygiene", "finish", "--force", "--keep-branch", "--yes"]).status).toBe(1);
			rmSync(worktree); mkdirSync(worktree);
			writeFileSync(join(worktree, "preserve"), "not registered");
			expect(runCli(fixture.checkout, ["git-hygiene", "finish", "--force", "--keep-branch", "--yes"]).status).toBe(1);
			expect(readFileSync(join(worktree, "preserve"), "utf8")).toBe("not registered");
			git(worktree, "init");
			expect(runCli(fixture.checkout, ["git-hygiene", "finish", "--force", "--keep-branch", "--yes"]).status).toBe(1);
			expect(existsSync(moved)).toBe(true);
			rmSync(worktree, { recursive: true });
			git(fixture.checkout, "worktree", "move", moved, worktree);
			writeFileSync(join(worktree, ".git"), `gitdir: ${join(fixture.seed, ".git")}\n`);
			expect(runCli(fixture.checkout, ["git-hygiene", "finish", "--force", "--keep-branch", "--yes"]).status).toBe(1);
			expect(existsSync(worktree)).toBe(true);
			expect(existsSync(fixture.seed)).toBe(true);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("makes repair and doctor suggest explicit preview and retirement without inventing metadata", () => {
		const fixture = createRepositoryFixture();
		try {
			writeConfig(fixture.checkout, "true");
			expect(runCli(fixture.checkout, ["--", "doctor", "create"]).status).toBe(0);
			const worktree = join(realpathSync(fixture.worktrees), "doctor");
			rmSync(sessionMetadataPath(fixture.checkout, "doctor"));
			git(worktree, "branch", "-m", "fix/renamed-doctor");
			git(fixture.checkout, "remote", "set-url", "origin", join(fixture.root, "offline"));
			const result = runCli(fixture.checkout, ["--", "doctor", "repair"]);
			expect(result.status).toBe(1);
			expect(result.stderr).toContain("agent-session -- doctor finish --force --dry-run");
			expect(result.stderr).toContain("preserve all branches");
			const diagnosis = runCli(fixture.checkout, ["doctor", "--json"]);
			expect(diagnosis.stdout).toContain("agent-session -- doctor finish --force --dry-run");
			expect(existsSync(sessionMetadataPath(fixture.checkout, "doctor"))).toBe(false);
			expect(existsSync(worktree)).toBe(true);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});
});

describe("Node terminal confirmation", () => {
	for (const [mode, args] of [
		["normal", ["git-hygiene", "finish", "--keep-branch"]],
		["forced", ["git-hygiene", "finish", "--force", "--keep-branch"]],
		["unrecorded", ["git-hygiene", "finish", "--force"]],
		["unrecorded-rebound", ["git-hygiene", "finish", "--force"]],
		["unrecorded-branch-change", ["git-hygiene", "finish", "--force"]],
		["unrecorded-replaced", ["git-hygiene", "finish", "--force"]],
		["bulk", ["finish", "--all", "--keep-branch"]],
	] as const) {
		for (const answer of ["yes\n", "no\n", "\n", "EOF"]) {
			it(`handles ${JSON.stringify(answer)} for ${mode} cleanup on a real terminal`, () => {
				const fixture = createRepositoryFixture();
				try {
					writeConfig(fixture.checkout, createFakeAgent(fixture.root, join(fixture.root, "agent-log")));
					const { worktreePath: worktree } = prepareFinishSession(fixture, "git-hygiene");
					const unrecorded = mode.startsWith("unrecorded");
					if (unrecorded) {
						rmSync(sessionMetadataPath(fixture.checkout, "git-hygiene"));
						git(worktree, "branch", "-m", "fix/unrecorded-terminal");
					}
					const driver = `
import errno, json, os, pty, select, shutil, subprocess, sys, time
master, slave = pty.openpty()
child = subprocess.Popen(json.loads(sys.argv[1]), stdin=slave, stdout=slave, stderr=slave)
os.close(slave)
output = b''
answered = False
lock_held = False
try:
    deadline = time.monotonic() + 20
    while time.monotonic() < deadline:
        if select.select([master], [], [], 0.05)[0]:
            try:
                chunk = os.read(master, 65536)
            except OSError as error:
                if error.errno == errno.EIO:
                    break
                raise
            if not chunk:
                break
            output += chunk
            if b'[y/N]' in output and not answered:
                with open(sys.argv[3]) as owner:
                    lock_held = json.load(owner).get('pid') == child.pid
                if len(sys.argv) > 4 and sys.argv[4]:
                    with open(sys.argv[4], 'w') as record:
                        record.write('{}')
                if len(sys.argv) > 6 and sys.argv[5] == 'unrecorded-branch-change':
                    subprocess.run(['git', '-C', sys.argv[6], 'branch', '-m', 'fix/changed-after-confirmation'], check=True)
                if len(sys.argv) > 6 and sys.argv[5] == 'unrecorded-replaced':
                    original = sys.argv[6]
                    os.rename(original, original + '.moved')
                    os.mkdir(original)
                    shutil.copyfile(original + '.moved/.git', original + '/.git')
                answer = b'\\x04' if sys.argv[2] == 'EOF' else sys.argv[2].encode()
                os.write(master, answer)
                answered = True
        elif child.poll() is not None:
            break
    else:
        raise TimeoutError('terminal confirmation did not complete')
    code = child.wait(timeout=5)
    print(json.dumps({'status': code, 'output': output.decode(errors='replace'), 'answered': answered, 'lockHeld': lock_held}))
finally:
    if child.poll() is None:
        child.kill()
        child.wait()
    os.close(master)
`;
					const entry = mode === "normal" ? ["as"] : ["node", cliScript];
					const result = spawnSync("python3", ["-c", driver, JSON.stringify([...entry, ...args]), answer, join(fixture.checkout, ".git", "agent-session", "operation.lock", "owner.json"), mode === "unrecorded-rebound" ? sessionMetadataPath(fixture.checkout, "git-hygiene") : "", mode, worktree], {
						cwd: fixture.checkout, encoding: "utf8",
						env: { ...process.env, AGENT_SESSION_CONFIG: runtimeConfigPath(fixture.checkout) },
					});
					expect(result.status).toBe(0);
					const terminal = JSON.parse(result.stdout);
					expect(terminal.answered).toBe(true);
					expect(terminal.lockHeld).toBe(true);
					expect(terminal.output.includes("ReferenceError")).toBe(false);
					const accepted = answer === "yes\n";
					const changed = ["unrecorded-rebound", "unrecorded-branch-change", "unrecorded-replaced"].includes(mode);
					const removed = accepted && !changed;
					if (removed && terminal.status !== 0) throw new Error(terminal.output);
					expect(terminal.status).toBe(removed ? 0 : 1);
					expect(existsSync(worktree)).toBe(!removed);
					expect(existsSync(sessionMetadataPath(fixture.checkout, "git-hygiene"))).toBe(mode === "unrecorded-rebound" || (!unrecorded && !removed));
					const branch = mode === "unrecorded-branch-change" ? "fix/changed-after-confirmation" : unrecorded ? "fix/unrecorded-terminal" : "agent/git-hygiene";
					if (accepted && changed) expect(terminal.output.toLowerCase()).toContain(mode === "unrecorded-rebound" ? "metadata exists" : "target changed");
					if (mode === "unrecorded-replaced") expect(existsSync(`${worktree}.moved`)).toBe(true);
					const retainedBranch = git(fixture.checkout, "branch", "--list", "--format=%(refname:short)", branch);
					if (retainedBranch !== branch) {
						// Observe the failed query independently; never retry it into a pass.
						const diagnostic = spawnSync("node", ["--input-type=module", "-e", `import { spawnSync } from 'node:child_process';
const commands = [['for-each-ref', '--format=%(refname):%(objectname)', 'refs/heads/'], ['worktree', 'list', '--porcelain'], ['-C', process.argv[2], 'symbolic-ref', 'HEAD']];
console.log(JSON.stringify(commands.map(args => { const result = spawnSync('git', args, { cwd: process.argv[1], encoding: 'utf8' }); return { args, status: result.status, stdout: result.stdout, stderr: result.stderr }; })));`, fixture.checkout, worktree], { encoding: "utf8", env: process.env });
						console.error(JSON.stringify({ expected: branch, actual: retainedBranch, diagnostic: diagnostic.stdout, diagnosticError: diagnostic.stderr, terminal: terminal.output }));
					}
					expect(retainedBranch).toBe(branch);
					if (!accepted) expect(terminal.output).toContain(mode === "bulk" ? "Finish cancelled" : "Cleanup cancelled");
				} finally { rmSync(fixture.root, { recursive: true, force: true }); }
			});
		}
	}
});

describe("state-first inspection output", () => {
	function setup() {
		const fixture = createRepositoryFixture("agent-inspection-output-");
		writeConfig(fixture.checkout, "true");
		for (const slug of ["healthy", "missing"]) expect(runCli(fixture.checkout, [slug, "create"]).status).toBe(0);
		git(fixture.checkout, "worktree", "remove", join(fixture.worktrees, "missing"));
		const terminal = join(fixture.root, "inspection-terminal.mjs");
		writeFileSync(terminal, 'for (const stream of [process.stdout, process.stderr]) Object.defineProperties(stream, { isTTY: { value: true }, columns: { get: () => Number(process.env.TEST_COLUMNS || 120) } });\n');
		return { ...fixture, terminal };
	}

	it("overlaps independent inspections, preserves order and reports worker failures", () => {
		const fixture = createRepositoryFixture();
		try {
			writeConfig(fixture.checkout, "true");
			const names = Array.from({ length: 12 }, (_, i) => `task-${String(i).padStart(2, "0")}`);
			for (const name of names) prepareFinishSession(fixture, name);
			writeFileSync(sessionMetadataPath(fixture.checkout, "task-05-broken"), "not JSON");
			const bin = join(fixture.root, "bin"); mkdirSync(bin);
			const executable = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
			// Hold the first status until another worktree is inspected. A serial
			// implementation fails deterministically instead of racing a stopwatch.
			writeFileSync(join(bin, "git"), `#!/bin/sh
if [ "$1 $2" = "--no-optional-locks status" ]; then
  if [ "\${PWD##*/}" = task-00 ]; then
    if [ -n "$FAIL_PROBE" ]; then echo 'fixture status failed' >&2; exit 1; fi
    n=0
    while [ ! -f "$MARKER" ]; do
      n=$((n+1)); [ "$n" -lt 250 ] || { echo 'no overlapping inspection' >&2; exit 1; }
      sleep 0.02
    done
  else
    touch "$MARKER"
  fi
fi
exec ${tomlString(executable)} "$@"\n`, { mode: 0o755 });
			const env = { PATH: `${bin}:${process.env.PATH}`, MARKER: join(fixture.root, "overlap"), GIT_TRACE: join(fixture.root, "worker-trace") };
			const args = ["list", "--inspect", "--json"];
			const result = runCli(fixture.checkout, args, env);
			if (result.status !== 0) throw new Error(result.stderr);
			const rows = JSON.parse(result.stdout).sessions;
			expect(rows.map((session) => session.slug)).toEqual([...names, "task-05-broken"].sort());
			expect(rows[6].state).toBe("broken");
			const calls = readFileSync(env.GIT_TRACE, "utf8").split("\n");
			expect(calls.filter((line) => line.includes("built-in: git for-each-ref") && line.endsWith(" refs/heads"))).toHaveLength(1);
			const failed = runCli(fixture.checkout, args, { ...env, FAIL_PROBE: "1" });
			expect(failed.status).toBe(1);
			expect(failed.stderr.trim()).toBe("fixture status failed");
			expect(failed.stdout).toBe("");
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	}, 90000);

	it("reads cleanliness and exact tracking counts from one Git status per worktree", () => {
		const fixture = createRepositoryFixture();
		try {
			writeConfig(fixture.checkout, "true");
			const { worktreePath } = prepareFinishSession(fixture, "topic");
			const trace = join(fixture.root, "tracking-trace");
			const check = (publication: string, ahead: number, behind: number, clean = true) => {
				const result = runCli(fixture.checkout, ["topic", "list", "--inspect", "--json"], { GIT_TRACE: trace });
				if (result.status !== 0) throw new Error(result.stderr);
				const [row] = JSON.parse(result.stdout).sessions;
				expect([row.publication, row.ahead, row.behind, row.clean]).toEqual([publication, ahead, behind, clean]);
			};
			check("unpublished", 0, 0);
			git(worktreePath, "branch", "--set-upstream-to=origin/master");
			git(worktreePath, "config", "status.aheadBehind", "false");
			check("published", 0, 0);
			const headerPath = "# branch.ab +99 -99";
			writeFileSync(join(worktreePath, headerPath), "tracked");
			git(worktreePath, "add", headerPath);
			commitSessionWork(worktreePath);
			check("unpushed", 1, 0);
			advanceRemoteDefault(fixture);
			git(fixture.checkout, "fetch", "origin");
			check("diverged", 1, 1);
			git(worktreePath, "mv", headerPath, "renamed");
			writeFileSync(join(worktreePath, "odd\n# branch.ab +88 -88"), "untracked");
			check("diverged", 1, 1, false);
			git(fixture.checkout, "update-ref", "-d", "refs/remotes/origin/master");
			check("unpublished", 0, 0, false);
			const calls = readFileSync(trace, "utf8").split("\n");
			expect(calls.filter((line) => line.includes("built-in: git status ")).length).toBe(6);
			expect(calls.filter((line) => /built-in: git (rev-list |rev-parse --abbrev-ref )/.test(line))).toEqual([]);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	}, 90000);

	it("discovers topology once per inspection rather than per session", () => {
		const fixture = createRepositoryFixture();
		try {
			writeConfig(fixture.checkout, "true");
			const sessions = ["one", "two", "three", "four"].map((slug) => prepareFinishSession(fixture, slug));
			const trace = join(fixture.root, "git-trace");
			const inspect = () => {
				writeFileSync(trace, "");
				const result = runCli(fixture.checkout, ["list", "--inspect", "--json"], { GIT_TRACE: trace });
				if (result.status !== 0) throw new Error(result.stderr);
				return JSON.parse(result.stdout).sessions;
			};
			const before = inspect();
			expect(before.map((session) => session.state)).toEqual(sessions.map(() => "ready"));
			const calls = readFileSync(trace, "utf8").split("\n");
			const count = (args: string) => calls.filter((line) => line.endsWith(`built-in: git ${args}`)).length;
			const enumerations = (lines: string[]) => lines.filter((line) => line.includes("built-in: git for-each-ref") && line.endsWith(" refs/heads")).length;
			expect(enumerations(calls)).toBe(1);
			// A different repository at a recorded path must consult its own refs.
			git(fixture.checkout, "worktree", "remove", sessions[3].worktreePath);
			git(fixture.checkout, "clone", fixture.remote, sessions[3].worktreePath);
			expect(inspect().find((row) => row.slug === "four").state).toBe("conflict");
			expect(enumerations(readFileSync(trace, "utf8").split("\n"))).toBe(2);
			git(sessions[0].worktreePath, "switch", "--detach");
			git(sessions[1].worktreePath, "switch", "-c", "other/topic");
			git(sessions[2].worktreePath, "tag", "agent/three");
			const after = inspect();
			const identity = (slug: string) => {
				const row = after.find((session) => session.slug === slug);
				return [row.state, row.currentBranch];
			};
			expect(identity("one")).toEqual(["conflict", null]);
			expect(identity("two")).toEqual(["conflict", "other/topic"]);
			// Git disambiguates the short name in the ownership inventory.
			expect(identity("three")).toEqual(["conflict", "agent/three"]);
			expect({ common: count("rev-parse --git-common-dir"), topology: count("worktree list --porcelain"),
				identity: count("rev-parse --show-toplevel --path-format=absolute --git-common-dir --symbolic-full-name HEAD"),
				branches: count("branch --show-current") }).toEqual({ common: 2, topology: 2, identity: sessions.length, branches: 0 });
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	}, 90000);

	it("unifies live state under list --inspect while keeping inventory cheap and machine payloads stable", () => {
		const fixture = setup();
		try {
			const inventory = runCli(fixture.checkout, ["list", "--json"]);
			expect(inventory.status).toBe(0);
			expect(Object.keys(JSON.parse(inventory.stdout)).sort().join(",")).toBe("command,sessions,version");
			const inspected = runCli(fixture.checkout, ["list", "--inspect", "--json"]);
			expect(inspected.status).toBe(0);
			expect(inspected.stderr).toBe("");
			const report = JSON.parse(inspected.stdout);
			expect(Object.keys(report).sort().join(",")).toBe("operation,sessions,version");
			expect(report.sessions.find((session) => session.slug === "missing").state).toBe("orphaned");
			for (const args of [["healthy", "list", "--inspect"], [".", "list", "--inspect"]]) {
				const result = runCli(join(fixture.worktrees, "healthy"), [...args, "--color=never"]);
				expect(result.status).toBe(0);
				expect(result.stdout).toContain("SESSION");
				expect(result.stdout).toContain("BRANCH");
				expect(result.stdout).toContain("STATE");
				expect(result.stdout).toContain("Clean · Fresh · Unpublished");
				expect(result.stdout.includes("Session ·")).toBe(false);
			}
			const exact = runCli(fixture.checkout, ["list", "--inspect", "--worktree", join(fixture.worktrees, "missing"), "--color=never"]);
			expect(exact.status).toBe(0);
			expect(exact.stdout).toContain("WORKTREE");
			expect(exact.stdout).toContain("STATE");
			for (const args of [["list", "--refresh"], ["list", "--worktree", fixture.worktrees], ["healthy", "list"], ["list", "--inspect", "healthy"]]) {
				const rejected = runCli(fixture.checkout, args);
				expect(rejected.status).toBe(64);
				expect(rejected.stdout).toBe("");
				expect(rejected.stderr).toContain("--inspect");
			}
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("keeps inspect state in a table at ordinary terminal widths instead of falling back to cards", () => {
		const fixture = setup();
		try {
			const branch = "feat/a-long-current-branch-that-should-not-push-state-out-of-the-table";
			const longName = "a-session-with-a-long-identity";
			expect(runCli(fixture.checkout, [longName, "create"]).status).toBe(0);
			const worktree = join(fixture.worktrees, "healthy");
			git(worktree, "branch", "-m", branch);
			const env = { TERM: "xterm-256color", NO_COLOR: "1", NODE_OPTIONS: `--import=${fixture.terminal}`, TEST_COLUMNS: "80" };
			for (const args of [["list", "--inspect"], ["healthy", "list", "--inspect"]]) {
				const result = runCli(fixture.checkout, [...args, "--color=never"], env);
				expect(result.status).toBe(0);
				const lines = result.stdout.split("\n"), header = lines[0];
				expect(header.startsWith("SESSION")).toBe(true);
				expect(header).toContain("STATE");
				const row = lines.find((line) => line.startsWith("healthy "));
				expect(row?.indexOf("Branch conflict")).toBe(header.indexOf("STATE"));
				expect(row).toContain("…");
				expect(lines.every((line) => [...line].length <= 80)).toBe(true);
				expect(result.stdout.includes("State:")).toBe(false);
			}
			const verbose = runCli(fixture.checkout, ["healthy", "list", "--inspect", "--verbose", "--color=never"], env);
			expect(verbose.stdout).toContain(branch);
			const tiny = runCli(fixture.checkout, ["list", "--inspect", "--color=never"], { ...env, TEST_COLUMNS: "36" });
			expect(tiny.stdout.split("\n")[0]).toContain("STATE");
			expect(tiny.stdout.includes("State:")).toBe(false);
			expect(tiny.stdout.split("\n").every((line) => [...line].length <= 36)).toBe(true);
			const tinyLines = tiny.stdout.split("\n"), heading = tinyLines[0];
			const table = tinyLines.slice(1, tinyLines.findIndex((line) => line.trim() === ""));
			expect(table.map((line) => line.slice(heading.indexOf("STATE")).trim()).join(" ")).toContain("Branch conflict");
			expect(table.map((line) => line.slice(0, heading.indexOf("BRANCH") - 2).trim()).join("")).toContain(longName);
			const piped = runCli(fixture.checkout, ["healthy", "list", "--inspect", "--color=never"], { NODE_OPTIONS: "" });
			expect(piped.stdout).toContain(branch);
			expect(piped.stdout.includes("…")).toBe(false);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("retires status without aliases, unsafe slug reinterpretation or completion candidates", () => {
		const fixture = setup();
		try {
			const before = git(fixture.checkout, "worktree", "list", "--porcelain");
			for (const args of [["status"], ["status", "--json"], ["healthy", "status"], [".", "status", "--json"], ["status", "create"]]) {
				const result = runCli(fixture.checkout, args);
				expect(result.status).toBe(64);
				expect(result.stdout).toBe("");
				expect(result.stderr).toContain("'status' has been removed");
				expect(result.stderr).toContain("list --inspect");
			}
			for (const scope of ["commands", "current-commands", "targets"]) {
				const completed = runCli(join(fixture.worktrees, "healthy"), ["__complete", scope]);
				expect(completed.stdout.trim().split("\n").includes("status")).toBe(false);
				expect(completed.stdout).toContain("list");
			}
			for (const scope of ["options:list", "options:global-list"]) {
				const options = runCli(fixture.checkout, ["__complete", scope]).stdout;
				expect(options).toContain("--inspect");
				expect(options).toContain("--refresh");
			}
			expect(runCli(fixture.checkout, ["__complete", "options:global-status"]).stdout).toBe("");
			expect(git(fixture.checkout, "worktree", "list", "--porcelain")).toBe(before);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("shows only doctor findings by default and retains complete safe checks with verbose or JSON", () => {
		const fixture = setup();
		try {
			const before = readFileSync(sessionMetadataPath(fixture.checkout, "missing"), "utf8");
			const result = runCli(fixture.checkout, ["doctor", "--color=never"]);
			expect(result.status).toBe(1);
			expect(result.stdout).toContain("SESSION");
			expect(result.stdout).toContain("CHECK");
			expect(result.stdout).toContain("STATE");
			expect(result.stdout).toContain("missing");
			expect(result.stdout).toContain("Worktree missing");
			expect(result.stdout).toContain("1 error");
			for (const detail of ["Recorded location and Git registration agree", "Module configuration and project-local paths are valid", "Installed files do not prove parent-shell integration", "OK configuration"]) expect(result.stdout.includes(detail)).toBe(false);
			const verbose = runCli(fixture.checkout, ["doctor", "--verbose", "--color=never"]);
			expect(verbose.status).toBe(1);
			expect(verbose.stdout).toContain("Recorded location and Git registration agree");
			expect(verbose.stdout).toContain("preserve remaining local branches");
			const healthy = runCli(fixture.checkout, ["healthy", "doctor", "--color=never"]);
			expect(healthy.status).toBe(0);
			expect(healthy.stdout).toContain("0 errors");
			expect(healthy.stdout.includes("SESSION")).toBe(false);
			expect(healthy.stdout.includes("INFO")).toBe(false);
			const json = runCli(fixture.checkout, ["doctor", "--json", "--verbose", "--color=always"]);
			expect(json.status).toBe(1);
			expect(json.stderr).toBe("");
			expect(json.stdout.includes("\u001b")).toBe(false);
			const report = JSON.parse(json.stdout);
			expect(Object.keys(report).sort().join(",")).toBe("checks,command,ok,version");
			expect(report.checks.some((check) => check.status === "ok" && check.slug === "healthy")).toBe(true);
			expect(readFileSync(sessionMetadataPath(fixture.checkout, "missing"), "utf8")).toBe(before);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("keeps collection status in one state table and moves paths and explanations behind verbose", () => {
		const fixture = setup();
		try {
			const result = runCli(fixture.checkout, ["list", "--inspect", "--color=never"]);
			expect(result.status).toBe(0);
			expect(result.stdout).toContain("SESSION");
			expect(result.stdout).toContain("BRANCH");
			expect(result.stdout).toContain("STATE");
			expect(result.stdout).toContain("Clean · Fresh · Unpublished");
			expect(result.stdout).toContain("Worktree missing");
			expect(result.stdout.trimEnd().endsWith("2 sessions · 1 needs attention")).toBe(true);
			expect(result.stdout.includes(fixture.worktrees)).toBe(false);
			expect(result.stderr.includes("Managed worktree is missing")).toBe(false);
			const verbose = runCli(fixture.checkout, ["list", "--inspect", "--verbose", "--color=never"]);
			expect(verbose.status).toBe(0);
			expect(verbose.stdout).toContain(join(realpathSync(fixture.worktrees), "healthy"));
			expect(verbose.stdout).toContain("Managed worktree is missing");
			const named = runCli(fixture.checkout, ["healthy", "list", "--inspect", "--color=never"]);
			expect(named.status).toBe(0);
			expect(named.stdout).toContain("SESSION");
			expect(named.stdout).toContain("Clean · Fresh · Unpublished");
			const exact = runCli(fixture.checkout, ["list", "--inspect", "--worktree", join(fixture.worktrees, "missing"), "--color=never"]);
			expect(exact.status).toBe(0);
			expect(exact.stdout).toContain("WORKTREE");
			const json = runCli(fixture.checkout, ["list", "--inspect", "--json", "--verbose", "--color=always"]);
			expect(json.status).toBe(0);
			expect(json.stderr).toBe("");
			expect(json.stdout.includes("\u001b")).toBe(false);
			expect(Object.keys(JSON.parse(json.stdout)).sort().join(",")).toBe("operation,sessions,version");
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("groups repeated doctor findings while retaining each operation in verbose and JSON evidence", () => {
		const fixture = setup();
		try {
			const path = sessionMetadataPath(fixture.checkout, "healthy");
			const metadata = JSON.parse(readFileSync(path, "utf8"));
			metadata.activeOperations = ["first-operation", "second-operation"].map((id) => ({ id, pid: 1, hostname: "another-host", startedAt: "2000-01-01T00:00:00Z" }));
			writeFileSync(path, JSON.stringify(metadata));
			const result = runCli(fixture.checkout, ["doctor", "--color=never"]);
			expect(result.status).toBe(1);
			expect(result.stdout).toContain("Activity ×2");
			expect(result.stdout).toContain("3 errors");
			expect(result.stdout.split("\n").filter((line) => line.includes("healthy") && line.includes("Activity")).length).toBe(1);
			for (const id of ["first-operation", "second-operation"]) expect(result.stdout.includes(id)).toBe(false);
			const verbose = runCli(fixture.checkout, ["doctor", "--verbose", "--color=never"]);
			for (const id of ["first-operation", "second-operation"]) expect(verbose.stdout).toContain(id);
			const json = JSON.parse(runCli(fixture.checkout, ["doctor", "--json"]).stdout);
			expect(json.checks.filter((check) => check.id === "activity").length).toBe(2);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("announces inspection before blocked local Git discovery without emitting partial results", async () => {
		const fixture = setup();
		try {
			const executable = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
			const bin = join(fixture.root, "slow-inspection-bin"); mkdirSync(bin);
			const marker = join(fixture.root, "inspection-started"), release = join(fixture.root, "release-inspection");
			writeFileSync(join(bin, "git"), `#!/bin/sh\ncase "$*" in\n  *'rev-parse --git-common-dir'*) touch ${tomlString(marker)}; while [ ! -f ${tomlString(release)} ]; do sleep 0.02; done ;;\nesac\nexec ${tomlString(executable)} "$@"\n`, { mode: 0o755 });
			for (const { args, label } of [
				{ args: ["list"], label: "Reading session inventory" },
				{ args: ["list", "--inspect"], label: "Inspecting sessions" },
				{ args: ["doctor"], label: "Checking session health" },
			]) {
				rmSync(marker, { force: true }); rmSync(release, { force: true });
				const child = spawn("node", [cliScript, ...args, "--color=never"], {
					cwd: fixture.checkout, env: { ...process.env, AGENT_SESSION_CONFIG: runtimeConfigPath(fixture.checkout), PATH: `${bin}:${process.env.PATH}`, TERM: "xterm-256color", NODE_OPTIONS: `--import=${fixture.terminal}` }, stdio: ["ignore", "pipe", "pipe"],
				});
				let stdout = "", stderr = "";
				child.stdout.on("data", (chunk) => { stdout += chunk.toString(); });
				child.stderr.on("data", (chunk) => { stderr += chunk.toString(); });
				const closed = new Promise<number | null>((resolve) => child.on("close", resolve));
				try {
					const deadline = Date.now() + 10000;
					while (!existsSync(marker) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
					expect(existsSync(marker)).toBe(true);
					expect(stderr).toContain(label);
					expect(stdout).toBe("");
				} finally { writeFileSync(release, "continue\n"); expect(await closed).toBe(args[0] === "doctor" ? 1 : 0); }
			}
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("colours inspection state without affecting plain pipes, NO_COLOR or JSON, and completes the flags", () => {
		const fixture = setup();
		try {
			const env = { TERM: "xterm-256color", NO_COLOR: "", NODE_OPTIONS: `--import=${fixture.terminal}` };
			for (const args of [["list"], ["list", "--inspect"], ["doctor"]]) {
				const command = args[0];
				const colour = runCli(fixture.checkout, args, env);
				expect(/\u001b\[[0-9;]*m/.test(colour.stdout)).toBe(true);
				const off = runCli(fixture.checkout, [...args, "--color=never"], env);
				expect(/\u001b\[[0-9;]*m/.test(off.stdout)).toBe(false);
				const noColor = runCli(fixture.checkout, args, { ...env, NO_COLOR: "1" });
				expect(/\u001b\[[0-9;]*m/.test(noColor.stdout)).toBe(false);
				const piped = runCli(fixture.checkout, args, { TERM: "xterm-256color", NO_COLOR: "", NODE_OPTIONS: "" });
				expect((piped.stdout + piped.stderr).includes("\u001b")).toBe(false);
				const forced = runCli(fixture.checkout, [...args, "--color=always"], { NO_COLOR: "1", NODE_OPTIONS: "" });
				expect(/\u001b\[[0-9;]*m/.test(forced.stdout)).toBe(true);
				const json = runCli(fixture.checkout, [...args, "--json", "--verbose", "--color=always"], env);
				expect(json.stdout.includes("\u001b")).toBe(false);
				expect(json.stderr).toBe("");
				JSON.parse(json.stdout);
				const narrow = runCli(fixture.checkout, [...args, "--color=never"], { ...env, TEST_COLUMNS: "36" });
				expect(narrow.stdout.split("\n").every((line) => [...line].length <= 36)).toBe(true);
				if (args.includes("--inspect")) {
					expect(narrow.stdout.split("\n")[0]).toContain("STATE");
					expect(narrow.stdout.includes("State:")).toBe(false);
				} else expect(narrow.stdout.includes("…")).toBe(false);
				const completion = runCli(fixture.checkout, ["__complete", `options:global-${command}`]);
				for (const flag of ["--color=auto", "--color=always", "--color=never", "--verbose"]) expect(completion.stdout).toContain(flag);
				expect(runCli(fixture.checkout, [...args, "--color=rainbow"]).status).toBe(64);
			}
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});
});

describe("read-only doctor", () => {
	it("reports healthy bindings as one versioned JSON document and offers human diagnostics", () => {
		const fixture = createRepositoryFixture();
		try {
			const { worktree } = startManagedSession(fixture);
			git(worktree, "branch", "-m", "feat/renamed-doctor");
			const result = runCli(fixture.checkout, ["doctor", "--json"]);
			expect(result.status).toBe(0);
			expect(result.stderr).toBe("");
			const report = JSON.parse(result.stdout);
			expect(report.version).toBe(1);
			expect(report.command).toBe("doctor");
			expect(report.ok).toBe(true);
			expect(report.checks.some((check) => check.id === "binding" && check.slug === "git-hygiene" && check.status === "ok")).toBe(true);
			expect(report.checks.some((check) => check.id === "shell-parent" && check.status === "info")).toBe(true);
			const nested = join(worktree, "nested");
			mkdirSync(nested);
			const current = runCli(nested, [".", "doctor", "--json"]);
			expect(current.status).toBe(0);
			expect(JSON.parse(current.stdout).slug).toBe("git-hygiene");
			const human = runCli(fixture.checkout, ["doctor"]);
			expect(human.status).toBe(0);
			expect(human.stdout).toContain("Doctor · no errors");
			expect(human.stdout).toContain("0 errors");
			const verbose = runCli(fixture.checkout, ["doctor", "--verbose"]);
			expect(verbose.stdout).toContain("git-hygiene");
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("diagnoses absent or invalid configuration and non-repository contexts without leaking values", () => {
		const fixture = createRepositoryFixture();
		try {
			const secret = "DO_NOT_PRINT_CONFIG_SECRET";
			for (const contents of ["", `{\"${secret}\":`, JSON.stringify({ version: 1, worktree_root: "../unsafe", agent_command: [secret], prepare_command: [], local_links: [] })]) {
				writeFileSync(runtimeConfigPath(fixture.checkout), contents);
				const result = runCli(fixture.checkout, ["doctor", "--json"]);
				expect(result.status).toBe(1);
				expect(JSON.parse(result.stdout).checks.some((check) => check.id === "configuration" && check.status === "error")).toBe(true);
				expect((result.stdout + result.stderr).includes(secret)).toBe(false);
				for (const flags of [["--color=always"], ["--verbose", "--color=always"]]) {
					const human = runCli(fixture.checkout, ["doctor", ...flags]);
					expect(human.status).toBe(1);
					expect((human.stdout + human.stderr).includes(secret)).toBe(false);
				}
			}
			const missing = runCli(fixture.checkout, ["doctor", "--json"], { AGENT_SESSION_CONFIG: join(fixture.root, "absent") });
			expect(missing.status).toBe(1);
			expect(JSON.parse(missing.stdout).ok).toBe(false);
			const outside = runCli(fixture.root, ["doctor", "--json"]);
			expect(outside.status).toBe(1);
			expect(JSON.parse(outside.stdout).checks.some((check) => check.id === "repository" && check.status === "error")).toBe(true);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("distinguishes recoverable missing records from renamed branches without guessing repair", () => {
		const fixture = createRepositoryFixture();
		try {
			const { worktree } = startManagedSession(fixture);
			const metadata = sessionMetadataPath(fixture.checkout, "git-hygiene");
			rmSync(metadata);
			const report = () => JSON.parse(runCli(fixture.checkout, ["doctor", "--json"]).stdout);
			let binding = report().checks.find((check) => check.id === "binding");
			expect(binding.code).toBe("metadata-missing");
			expect(binding.message).toContain("agent-session git-hygiene repair");
			expect(existsSync(metadata)).toBe(false);
			git(worktree, "branch", "-m", "fix/renamed-session");
			binding = report().checks.find((check) => check.id === "binding");
			expect(binding.code).toBe("metadata-missing-renamed");
			expect(binding.message).toContain("repair cannot recover");
			expect(binding.message).toContain("preserve all branches");
			expect(runCli(fixture.checkout, ["--", "doctor", "create"]).status).toBe(0);
			rmSync(sessionMetadataPath(fixture.checkout, "doctor"));
			const escaped = JSON.parse(runCli(fixture.checkout, ["--", "doctor", "doctor", "--json"]).stdout);
			expect(escaped.checks.find((check) => check.id === "binding").message).toContain("agent-session -- doctor repair");
			expect(existsSync(worktree)).toBe(true);
			expect(existsSync(metadata)).toBe(false);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("reports malformed, unsafe, missing and unrecorded bindings without repair and scopes named reports", () => {
		const fixture = createRepositoryFixture();
		try {
			const { worktree } = startManagedSession(fixture);
			const path = sessionMetadataPath(fixture.checkout, "git-hygiene");
			const original = readFileSync(path, "utf8");
			for (const contents of ["null", "TOKEN_SECRET", JSON.stringify({ ...JSON.parse(original), worktreePath: fixture.seed })]) {
				writeFileSync(path, contents);
				const result = runCli(fixture.checkout, ["git-hygiene", "doctor", "--json"]);
				expect(result.status).toBe(1);
				expect(JSON.parse(result.stdout).checks.some((check) => check.id === "binding" && check.status === "error")).toBe(true);
				const code = contents.startsWith("{") ? "metadata-path-mismatch" : "metadata-invalid";
				expect(JSON.parse(result.stdout).checks.some((check) => check.code === code)).toBe(true);
				expect(readFileSync(path, "utf8")).toBe(contents);
				const current = runCli(worktree, [".", "doctor", "--json"]);
				expect(current.status).toBe(1);
				expect(JSON.parse(current.stdout).ok).toBe(false);
				expect((current.stdout + current.stderr).includes("TOKEN_SECRET")).toBe(false);
			}
			writeFileSync(path, original);
			git(worktree, "branch", "-m", "feat/unrecorded-doctor");
			rmSync(path);
			const unrecorded = runCli(fixture.checkout, ["doctor", "--json"]);
			expect(unrecorded.status).toBe(1);
			expect(JSON.parse(unrecorded.stdout).checks.some((check) => check.slug === "git-hygiene" && check.status === "error")).toBe(true);
			expect(existsSync(path)).toBe(false);
			writeFileSync(path, original);
			const unknown = runCli(fixture.checkout, ["unknown", "doctor", "--json"]);
			expect(unknown.status).toBe(1);
			expect(JSON.parse(unknown.stdout).checks.some((check) => check.slug === "git-hygiene")).toBe(false);
			git(fixture.checkout, "worktree", "remove", "--force", worktree);
			const missing = JSON.parse(runCli(fixture.checkout, ["doctor", "--json"]).stdout);
			expect(missing.checks.some((check) => check.code === "worktree-missing")).toBe(true);
			mkdirSync(worktree);
			const unregistered = JSON.parse(runCli(fixture.checkout, ["doctor", "--json"]).stdout);
			expect(unregistered.checks.some((check) => check.code === "git-binding-invalid")).toBe(true);
			expect(readFileSync(path, "utf8")).toBe(original);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("checks link targets without reading secret contents or modifying missing and conflicting links", () => {
		const fixture = createRepositoryFixture();
		try {
			const { worktree } = startManagedSession(fixture);
			const configPath = runtimeConfigPath(fixture.checkout);
			const config = JSON.parse(readFileSync(configPath, "utf8"));
			config.local_links = [".private-local", ".optional-absent"];
			writeFileSync(configPath, JSON.stringify(config));
			const source = join(fixture.checkout, ".private-local");
			const target = join(worktree, ".private-local");
			writeFileSync(source, "DO_NOT_PRINT_LOCAL_SECRET");
			symlinkSync(source, target);
			expect(runCli(fixture.checkout, ["doctor", "--json"]).status).toBe(0);
			for (const conflict of ["absent", "file", "wrong-link"]) {
				rmSync(target, { force: true });
				if (conflict === "file") writeFileSync(target, "preserve user work");
				if (conflict === "wrong-link") symlinkSync(join(fixture.root, "missing"), target);
				const result = runCli(fixture.checkout, ["doctor", "--json"]);
				expect(result.status).toBe(1);
				expect(result.stdout.includes("DO_NOT_PRINT_LOCAL_SECRET")).toBe(false);
				expect(JSON.parse(result.stdout).checks.some((check) => check.id === "local-link" && check.status === "error")).toBe(true);
				if (conflict === "file") expect(readFileSync(target, "utf8")).toBe("preserve user work");
				if (conflict === "absent") expect(existsSync(target)).toBe(false);
			}
			config.local_links = ["../unsafe"];
			writeFileSync(configPath, JSON.stringify(config));
			const invalid = runCli(fixture.checkout, ["doctor", "--json"], { AGENT_SESSION_CONFIG: configPath });
			expect(invalid.status).toBe(1);
			expect(JSON.parse(invalid.stdout).checks).toContainEqual(expect.objectContaining({ id: "configuration", status: "error" }));
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("warns about existing and unreadable locks without acquiring, removing or claiming ownership", () => {
		const fixture = createRepositoryFixture();
		try {
			startManagedSession(fixture);
			const lock = join(fixture.checkout, ".git", "agent-session", "operation.lock");
			mkdirSync(lock);
			const owner = join(lock, "owner.json");
			for (const contents of [JSON.stringify({ pid: process.pid, command: "DO_NOT_PRINT_LOCK_SECRET", createdAt: new Date().toISOString() }), "broken owner"]) {
				writeFileSync(owner, contents);
				const result = runCli(fixture.checkout, ["doctor", "--json"]);
				expect(result.status).toBe(0);
				expect(JSON.parse(result.stdout).checks.some((check) => check.id === "lock" && check.status === "warning")).toBe(true);
				expect(result.stdout.includes("DO_NOT_PRINT_LOCK_SECRET")).toBe(false);
				expect(readFileSync(owner, "utf8")).toBe(contents);
			}
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("distinguishes shell artifacts from parent-shell state and keeps other checks when artifacts are missing", () => {
		const fixture = createRepositoryFixture();
		try {
			startManagedSession(fixture);
			const result = runCli(fixture.checkout, ["doctor", "--json"], { AGENT_SESSION_SHELL_ROOT: join(fixture.root, "missing"), AGENT_SESSION_COMPLETION_ROOT: "" });
			expect(result.status).toBe(1);
			const checks = JSON.parse(result.stdout).checks;
			expect(checks.some((check) => check.id === "shell-artifacts" && check.status === "error")).toBe(true);
			expect(checks.some((check) => check.id === "completion-artifacts" && check.status === "warning")).toBe(true);
			expect(checks.some((check) => check.id === "binding" && check.status === "ok")).toBe(true);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("uses only local read-only Git queries and leaves work, metadata, refs, index and locks byte-identical", () => {
		const fixture = createRepositoryFixture();
		try {
			const { worktree, agentLog } = startManagedSession(fixture);
			writeFileSync(join(fixture.checkout, "dirty-primary"), "preserve primary");
			writeFileSync(join(worktree, "dirty-session"), "preserve session");
			git(fixture.checkout, "remote", "set-url", "origin", join(fixture.root, "offline"));
			const configPath = runtimeConfigPath(fixture.checkout);
			const config = JSON.parse(readFileSync(configPath, "utf8"));
			config.agent_command = ["DO_NOT_EXECUTE_AGENT_SECRET"];
			config.prepare_command = ["DO_NOT_EXECUTE_PREPARE_SECRET"];
			writeFileSync(configPath, JSON.stringify(config));
			const snapshot = (root: string): string => {
				const entries: string[] = [];
				const visit = (path: string) => {
					const stat = lstatSync(path);
					if (stat.isSymbolicLink()) entries.push(`${path}:${readlinkSync(path)}`);
					else if (stat.isDirectory()) { entries.push(`${path}/`); for (const name of readdirSync(path).sort()) visit(join(path, name)); }
					else entries.push(`${path}:${readFileSync(path).toString("base64")}`);
				};
				visit(root);
				return JSON.stringify(entries);
			};
			const before = snapshot(fixture.checkout);
			const realGit = spawnSync("bash", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
			const bin = join(fixture.root, "audit-bin");
			mkdirSync(bin);
			const log = join(fixture.root, "git-audit");
			writeFileSync(join(bin, "git"), `#!/usr/bin/env bash\nprintf '%s\\n' "$*" >> ${tomlString(log)}\ncase "$1" in rev-parse) ;; worktree) [ "$2" = list ] || exit 99 ;; check-ignore) ;; *) exit 99 ;; esac\nexec ${tomlString(realGit)} "$@"\n`);
			chmodSync(join(bin, "git"), 0o755);
			const result = runCli(fixture.checkout, ["doctor", "--json"], { PATH: `${bin}:${process.env.PATH}` });
			expect(result.status).toBe(0);
			expect(JSON.parse(result.stdout).ok).toBe(true);
			expect(result.stdout.includes("DO_NOT_EXECUTE")).toBe(false);
			expect(readFileSync(log, "utf8").includes("check-ignore")).toBe(true);
			expect(snapshot(fixture.checkout) === before).toBe(true);
			expect(readFileSync(agentLog, "utf8").trim().split("\n").length).toBe(1);
			for (const option of ["--fix", "--repair", "--refresh"]) expect(runCli(fixture.checkout, ["doctor", option]).status).toBe(64);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});
});

describe("explicit current-session targeting", () => {
	it("resolves roots and nested directories offline by verified path rather than the current branch name", () => {
		const fixture = createRepositoryFixture("agent current session ");
		try {
			const { worktree, agentLog } = startManagedSession(fixture);
			const original = readFileSync(sessionMetadataPath(fixture.checkout, "git-hygiene"), "utf8");
			git(worktree, "branch", "-m", "feat/renamed-current");
			const nested = join(worktree, "nested", "directory");
			mkdirSync(nested, { recursive: true });
			writeFileSync(join(fixture.checkout, "unfinished"), "primary work");
			writeFileSync(join(worktree, "unfinished"), "session work");
			git(fixture.checkout, "remote", "set-url", "origin", join(fixture.root, "offline"));
			for (const cwd of [worktree, nested]) {
				const inspectionTrace = join(fixture.root, "current-inspection-trace");
				writeFileSync(inspectionTrace, "");
				const status = runCli(cwd, [".", "list", "--inspect", "--json"], { GIT_TRACE: inspectionTrace });
				expect(status.status).toBe(0);
				const probes = readFileSync(inspectionTrace, "utf8").split("\n");
				// Caller discovery and independent target verification, no second dispatch lookup.
				expect(probes.filter(line => line.endsWith("built-in: git rev-parse --show-toplevel"))).toHaveLength(1);
				expect(probes.filter(line => line.endsWith("--show-toplevel --path-format=absolute --git-common-dir"))).toHaveLength(1);
				const session = JSON.parse(status.stdout).sessions[0];
				expect(session.slug).toBe("git-hygiene");
				expect(session.currentBranch).toBe("feat/renamed-current");
				const trace = join(fixture.root, "navigation-trace");
				writeFileSync(trace, "");
				const path = runCli(cwd, [".", "cd"], { GIT_TRACE: trace });
				expect(path.status).toBe(0);
				expect(path.stdout).toBe(`${worktree}\n`);
				// Discover the caller and independently verify the target against the primary.
				const calls = readFileSync(trace, "utf8").split("\n").filter((line) => line.includes("built-in: git "));
				expect(calls).toHaveLength(5);
				expect(runCli(cwd, ["--", ".", "cd"]).stdout).toBe(`${worktree}\n`);
				expect(runCli(cwd, ["__complete", "targets"]).stdout.split("\n").includes(".")).toBe(true);
				const commands = runCli(cwd, ["__complete", "current-commands"]).stdout.split("\n");
				expect(commands.includes("run")).toBe(true);
				expect(commands.includes("create")).toBe(false);
				expect(commands.includes("start")).toBe(false);
				expect(commands.includes("repair")).toBe(false);
			}
			expect(readFileSync(sessionMetadataPath(fixture.checkout, "git-hygiene"), "utf8")).toBe(original);
			expect(readFileSync(agentLog, "utf8").trim().split("\n").length).toBe(1);
		} finally {
			rmSync(fixture.root, { recursive: true, force: true });
		}
	});

	it("rejects primary, unmanaged, same-basename and nested-repository contexts without falling back", () => {
		const fixture = createRepositoryFixture();
		try {
			const { worktree } = startManagedSession(fixture);
			const outside = join(fixture.root, "unmanaged");
			const sameName = join(fixture.root, "outside", "git-hygiene");
			git(fixture.checkout, "worktree", "add", "--detach", outside, "origin/master");
			git(fixture.checkout, "worktree", "add", "--detach", sameName, "origin/master");
			const nestedRepo = join(worktree, "nested-repository");
			git(worktree, "init", nestedRepo);
			for (const cwd of [fixture.checkout, outside, sameName, nestedRepo, fixture.root]) {
				for (const args of [["list", "--inspect"], ["cd"]]) {
					const result = runCli(cwd, [".", ...args]);
					expect(result.status === 0).toBe(false);
					expect(result.stdout).toBe("");
				}
				expect(runCli(cwd, ["__complete", "targets"]).stdout.split("\n").includes(".")).toBe(false);
			}
			expect(existsSync(worktree)).toBe(true);
			expect(existsSync(sessionMetadataPath(fixture.checkout, "git-hygiene"))).toBe(true);
		} finally {
			rmSync(fixture.root, { recursive: true, force: true });
		}
	});

	it("requires a recorded valid binding and does not repair or execute on a guessed target", () => {
		const fixture = createRepositoryFixture();
		try {
			const { worktree } = startManagedSession(fixture);
			const path = sessionMetadataPath(fixture.checkout, "git-hygiene");
			const original = readFileSync(path, "utf8");
			rmSync(path);
			const unrecorded = runCli(worktree, [".", "list", "--inspect", "--json"]);
			expect(unrecorded.status).toBe(1);
			expect(unrecorded.stderr).toContain("no recorded managed session");
			expect(existsSync(path)).toBe(false);
			expect(runCli(worktree, ["__complete", "targets"]).stdout.split("\n").includes(".")).toBe(false);
			const bin = join(fixture.root, "bin");
			mkdirSync(bin);
			const executed = join(fixture.root, "unexpected-command");
			writeFileSync(join(bin, "devenv"), `#!/usr/bin/env bash\ntouch ${tomlString(executed)}\n`);
			chmodSync(join(bin, "devenv"), 0o755);
			for (const change of [{ worktreePath: fixture.seed }, { slug: "another-session" }]) {
				writeFileSync(path, JSON.stringify({ ...JSON.parse(original), ...change }));
				expect(runCli(worktree, [".", "run", "true"], { PATH: `${bin}:${process.env.PATH}` }).status).toBe(1);
				expect(existsSync(executed)).toBe(false);
			}
		} finally {
			rmSync(fixture.root, { recursive: true, force: true });
		}
	});

	it("requires explicit slugs for creation, startup and metadata repair", () => {
		const fixture = createRepositoryFixture();
		try {
			const { worktree, agentLog } = startManagedSession(fixture);
			const original = readFileSync(sessionMetadataPath(fixture.checkout, "git-hygiene"), "utf8");
			git(fixture.checkout, "remote", "set-url", "origin", join(fixture.root, "offline"));
			for (const command of ["create", "start", "repair"]) {
				const result = runCli(worktree, [".", command]);
				expect(result.status).toBe(64);
				expect(result.stderr).toContain("requires an explicit slug");
			}
			expect(readFileSync(sessionMetadataPath(fixture.checkout, "git-hygiene"), "utf8")).toBe(original);
			expect(readFileSync(agentLog, "utf8").trim().split("\n").length).toBe(1);
		} finally {
			rmSync(fixture.root, { recursive: true, force: true });
		}
	});

	it("preserves the invoking-worktree cleanup guard even for previews and forced finish", () => {
		const fixture = createRepositoryFixture();
		try {
			const { worktree } = startManagedSession(fixture);
			const nested = join(worktree, "nested");
			mkdirSync(nested);
			for (const flags of [[], ["--dry-run", "--json"], ["--keep-branch", "--yes"], ["--force", "--keep-branch", "--yes"]]) {
				const result = runCli(nested, [".", "finish", ...flags], { NO_COLOR: "1" });
				expect(result.status).toBe(1);
				if (flags.length) expect(result.stderr).toContain("Cannot remove the worktree containing the current shell");
				else {
					expect(result.stdout).toMatch(/Worktree\s+Blocked\s+Current worktree/);
					expect(result.stderr).toContain("Finish blocked. No local assets removed.");
				}
				expect(existsSync(worktree)).toBe(true);
				expect(existsSync(sessionMetadataPath(fixture.checkout, "git-hygiene"))).toBe(true);
			}
		} finally {
			rmSync(fixture.root, { recursive: true, force: true });
		}
	});

	it("uses the current binding for launch and resume without allocating another session", () => {
		const fixture = createRepositoryFixture();
		try {
			const { worktree, agentLog } = startManagedSession(fixture);
			const nested = join(worktree, "nested");
			mkdirSync(nested);
			for (const action of ["launch", "resume"]) {
				const trace = join(fixture.root, `${action}-trace`);
				const result = runCli(nested, [".", action], { GIT_TRACE: trace });
				if (result.status !== 0) throw new Error(result.stderr);
				const [before, after] = readFileSync(trace, "utf8").split("built-in: git fetch --prune");
				// Independent caller and target discovery, then the preparation lock.
				expect(before.match(/built-in: git rev-parse --git-common-dir/g)).toHaveLength(2);
				if (action === "resume") {
					expect(after.match(/built-in: git worktree list --porcelain -z/g)).toHaveLength(1);
					expect(after).toContain("--show-toplevel --path-format=absolute --git-common-dir --symbolic-full-name HEAD");
				}
			}
			expect(readFileSync(agentLog, "utf8")).toBe(`${worktree}\n${worktree}\n${worktree}\n`);
			expect(readFileSync(`${agentLog}.args`, "utf8")).toBe("\n\n--continue\n");
		} finally {
			rmSync(fixture.root, { recursive: true, force: true });
		}
	});

	for (const shell of ["bash", "zsh", "fish"]) {
		it(`changes the current ${shell} directory from a nested current-session target`, () => {
			const fixture = createRepositoryFixture("agent current session ");
			try {
				const { worktree } = startManagedSession(fixture);
				const nested = join(worktree, "nested");
				mkdirSync(nested);
				const bin = installFixtureCLI(fixture);
				const script = shell === "fish"
					? 'source "$INTEGRATION"; as . cd; or exit; as -- . cd; or exit; printf "%s\\n" "$PWD"'
					: 'source "$INTEGRATION"; as . cd || exit; as -- . cd || exit; printf "%s\\n" "$PWD"';
				const result = spawnSync(shell, [shell === "fish" ? "--no-config" : shell === "bash" ? "--noprofile" : "-f", "-c", script], {
					cwd: nested,
					encoding: "utf8",
					env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, INTEGRATION: installedShellIntegration(shell), AGENT_SESSION_CONFIG: runtimeConfigPath(fixture.checkout) },
				});
				expect(result.status).toBe(0);
				expect(result.stdout).toBe(`${worktree}\n`);
			} finally {
				rmSync(fixture.root, { recursive: true, force: true });
			}
		});

		it(`offers only existing-session actions after the dot in ${shell}`, () => {
			const fixture = createRepositoryFixture();
			try {
				const { worktree } = startManagedSession(fixture);
				const bin = installFixtureCLI(fixture);
				const directory = join(fixture.root, "completions");
				mkdirSync(directory);
				const completion = runCli(worktree, ["completion", shell]);
				const path = join(directory, shell === "zsh" ? "_agent_session" : "completion");
				writeFileSync(path, completion.stdout.replaceAll("-c agent-session ", "-c as "));
				const script = shell === "fish" ? 'source "$COMPLETION"; complete -C "as . "'
					: shell === "bash" ? 'source "$COMPLETION"; COMP_WORDS=(as . ""); COMP_CWORD=2; _agent_session; printf "%s\\n" "${COMPREPLY[@]}"'
					: 'fpath=("$COMPLETION_DIR" $fpath); autoload -Uz compinit; compinit -D -i; _describe() { local name=$2; print -rl -- "${(@P)name}"; }; words=(as . ""); CURRENT=3; _agent_session';
				const result = spawnSync(shell, [shell === "fish" ? "--no-config" : shell === "bash" ? "--noprofile" : "-f", "-c", script], {
					cwd: worktree,
					encoding: "utf8",
					env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, COMPLETION: path, COMPLETION_DIR: directory, AGENT_SESSION_CONFIG: runtimeConfigPath(fixture.checkout) },
				});
				expect(result.status).toBe(0);
				expect(result.stdout).toContain("run");
				expect(result.stdout.includes("create")).toBe(false);
				expect(result.stdout.includes("start")).toBe(false);
				expect(result.stdout.includes("repair")).toBe(false);
			} finally {
				rmSync(fixture.root, { recursive: true, force: true });
			}
		});
	}
});

describe("agent-session cd and run", () => {
	it("resolves an existing worktree offline from any checkout without requiring clean work", () => {
		const fixture = createRepositoryFixture("agent session ");
		try {
			const { worktree, agentLog } = startManagedSession(fixture);
			writeFileSync(join(fixture.checkout, "unfinished"), "primary work");
			writeFileSync(join(worktree, "unfinished"), "session work");
			git(fixture.checkout, "remote", "set-url", "origin", join(fixture.root, "offline"));
			for (const cwd of [fixture.checkout, worktree]) {
				const result = runCli(cwd, ["git-hygiene", "cd"]);
				expect(result.status).toBe(0);
				expect(result.stdout).toBe(`${worktree}\n`);
				expect(result.stderr).toBe("");
			}
			expect(readFileSync(agentLog, "utf8").trim().split("\n").length).toBe(1);
			expect(readFileSync(join(worktree, "unfinished"), "utf8")).toBe("session work");
		} finally {
			rmSync(fixture.root, { recursive: true, force: true });
		}
	});

	it("refuses missing, orphaned, unregistered, and redirected sessions", () => {
		const fixture = createRepositoryFixture();
		try {
			const { worktree } = startManagedSession(fixture);
			expect(runCli(fixture.checkout, ["unknown", "cd"]).status).toBe(1);
			expect(runCli(fixture.checkout, ["../escape", "cd"]).status).toBe(64);
			const metadataFile = sessionMetadataPath(fixture.checkout, "git-hygiene");
			const original = readFileSync(metadataFile, "utf8");
			writeFileSync(metadataFile, JSON.stringify({ ...JSON.parse(original), worktreePath: fixture.seed }));
			expect(runCli(fixture.checkout, ["git-hygiene", "cd"]).status).toBe(1);
			writeFileSync(metadataFile, original);
			// A nested directory is not the registered worktree, even in the same repository.
			const child = join(worktree, "child");
			mkdirSync(child);
			writeFileSync(metadataFile, JSON.stringify({ ...JSON.parse(original), worktreePath: child }));
			expect(runCli(fixture.checkout, ["git-hygiene", "cd"]).status).toBe(1);
			writeFileSync(metadataFile, original);
			git(fixture.checkout, "worktree", "remove", "--force", worktree);
			expect(runCli(fixture.checkout, ["git-hygiene", "cd"]).status).toBe(1);
			mkdirSync(worktree);
			expect(runCli(fixture.checkout, ["git-hygiene", "cd"]).status).toBe(1);
		} finally {
			rmSync(fixture.root, { recursive: true, force: true });
		}
	});

	it("runs one command through quiet devenv with exact arguments, output and exit status", () => {
		const fixture = createRepositoryFixture("agent session ");
		try {
			const { worktree } = startManagedSession(fixture);
			writeFileSync(join(fixture.checkout, "unfinished"), "primary work");
			writeFileSync(join(worktree, "unfinished"), "session work");
			git(fixture.checkout, "remote", "set-url", "origin", join(fixture.root, "offline"));
			const bin = join(fixture.root, "bin");
			mkdirSync(bin);
			writeFileSync(join(bin, "devenv"), `#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
writeFileSync(process.env.DEVENV_LOG, JSON.stringify({ cwd: process.cwd(), args: process.argv.slice(2) }));
const result = spawnSync(process.argv[5], process.argv.slice(6), { stdio: 'inherit' });
process.exit(result.status ?? 1);
`);
			chmodSync(join(bin, "devenv"), 0o755);
			const log = join(fixture.root, "devenv.json");
			const command = ["node", "-e", "process.stdout.write(JSON.stringify(process.argv.slice(1))); process.stderr.write('command stderr\\n'); process.exit(23)", "", "two words", "$(not-evaluated)", "; not evaluated"];
			const result = runCli(worktree, ["git-hygiene", "run", ...command], {
				PATH: `${bin}:${process.env.PATH}`,
				DEVENV_LOG: log,
			});
			expect(result.status).toBe(23);
			expect(result.stdout).toBe(JSON.stringify(command.slice(3)));
			expect(result.stderr).toBe("command stderr\n");
			const invoked = JSON.parse(readFileSync(log, "utf8"));
			expect(invoked.cwd).toBe(worktree);
			expect(JSON.stringify(invoked.args)).toBe(JSON.stringify(["-q", "shell", "--", ...command]));
			expect(readFileSync(join(worktree, "unfinished"), "utf8")).toBe("session work");
			const nested = join(worktree, "nested");
			mkdirSync(nested);
			const current = runCli(nested, [".", "run", ...command], {
				PATH: `${bin}:${process.env.PATH}`,
				DEVENV_LOG: log,
			});
			expect(current.status).toBe(23);
			expect(current.stdout).toBe(result.stdout);
			expect(current.stderr).toBe(result.stderr);
			const currentInvocation = JSON.parse(readFileSync(log, "utf8"));
			expect(currentInvocation.cwd).toBe(worktree);
			expect(JSON.stringify(currentInvocation.args)).toBe(JSON.stringify(invoked.args));
			const invalid = runCli(fixture.checkout, ["unknown", "run", ...command]);
			expect(invalid.status).toBe(1);
		} finally {
			rmSync(fixture.root, { recursive: true, force: true });
		}
	});

	it("diagnoses missing parent-shell integration instead of pretending the executable can cd", () => {
		const result = spawnSync("as", ["example", "cd"], { encoding: "utf8" });
		expect(result.status).toBe(64);
		expect(result.stdout).toBe("");
		expect(result.stderr).toContain("shell integration");
	});

	it("requires an explicit slug and a command for run", () => {
		for (const args of [["cd"], ["task", "cd", "extra"], ["run"], ["task", "run"]]) {
			expect(runCli(resolve("."), args).status).toBe(64);
		}
	});

	for (const shell of ["bash", "zsh", "fish"]) {
		it(`changes the current ${shell} directory and preserves it on errors`, () => {
			const fixture = createRepositoryFixture("agent session ");
			try {
				const { worktree } = startManagedSession(fixture);
				const bin = installFixtureCLI(fixture);
				const integration = installedShellIntegration(shell);
				const script = shell === "fish" ? `
source "$INTEGRATION"
as git-hygiene cd; or exit 11
test "$PWD" = "$EXPECTED"; or exit 12
as unknown cd 2>/dev/null; and exit 13
test "$PWD" = "$EXPECTED"; or exit 14
as __complete cd | string match -q git-hygiene; or exit 15
` : `
source "$INTEGRATION"
as git-hygiene cd || exit 11
[ "$PWD" = "$EXPECTED" ] || exit 12
if as unknown cd 2>/dev/null; then exit 13; fi
[ "$PWD" = "$EXPECTED" ] || exit 14
[ "$(as __complete cd)" = git-hygiene ] || exit 15
`;
				const result = spawnSync(shell, [shell === "fish" ? "--no-config" : shell === "bash" ? "--noprofile" : "-f", "-c", script], {
					cwd: fixture.checkout,
					encoding: "utf8",
					env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, INTEGRATION: integration, EXPECTED: worktree, AGENT_SESSION_CONFIG: runtimeConfigPath(fixture.checkout) },
				});
				expect(result.status).toBe(0);
				expect(result.stdout).toBe("");
			} finally {
				rmSync(fixture.root, { recursive: true, force: true });
			}
		});
	}

	for (const shell of ["bash", "zsh", "fish"]) {
		it(`navigates to an escaped command-word slug in ${shell}`, () => {
			const fixture = createRepositoryFixture();
			try {
				writeConfig(fixture.checkout, "true");
				expect(runCli(fixture.checkout, ["--", "status", "create"]).status).toBe(0);
				const expected = join(realpathSync(fixture.worktrees), "status");
				const bin = installFixtureCLI(fixture);
				const script = shell === "fish"
					? 'source "$INTEGRATION"; as -- status cd; or exit; printf "%s\\n" "$PWD"'
					: 'source "$INTEGRATION"; as -- status cd || exit; printf "%s\\n" "$PWD"';
				const result = spawnSync(shell, [shell === "fish" ? "--no-config" : shell === "bash" ? "--noprofile" : "-f", "-c", script], {
					cwd: fixture.checkout,
					encoding: "utf8",
					env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, INTEGRATION: installedShellIntegration(shell), AGENT_SESSION_CONFIG: runtimeConfigPath(fixture.checkout) },
				});
				expect(result.status).toBe(0);
				expect(result.stdout).toBe(`${expected}\n`);
			} finally {
				rmSync(fixture.root, { recursive: true, force: true });
			}
		});

		it(`preserves the executable as outside enabled projects in ${shell}`, () => {
			const root = mkdtempSync(join(tmpdir(), "agent-shell-fallback-"));
			try {
				writeFileSync(join(root, "as"), '#!/usr/bin/env bash\nprintf "%s\\n" "$*"\n');
				chmodSync(join(root, "as"), 0o755);
				const integration = installedShellIntegration(shell);
				const result = spawnSync(shell, [shell === "fish" ? "--no-config" : shell === "bash" ? "--noprofile" : "-f", "-c", 'source "$INTEGRATION"; as cd input.s'], {
					encoding: "utf8",
					env: { ...process.env, PATH: `${root}:${process.env.PATH}`, INTEGRATION: integration, AGENT_SESSION_CONFIG: "" },
				});
				expect(result.status).toBe(0);
				expect(result.stdout).toBe("cd input.s\n");
			} finally {
				rmSync(root, { recursive: true, force: true });
			}
		});
	}

	for (const shell of ["bash", "fish"]) {
		it(`completes session slugs then command names in ${shell}`, () => {
			const fixture = createRepositoryFixture();
			try {
				startManagedSession(fixture);
				const bin = installFixtureCLI(fixture);
				expect(runCli(fixture.checkout, ["--", "status", "create"]).status).toBe(0);
				writeFileSync(join(bin, "git-completion-test"), "#!/usr/bin/env bash\nexit 0\n");
				chmodSync(join(bin, "git-completion-test"), 0o755);
				const completion = runCli(fixture.checkout, ["completion", shell]);
				expect(completion.status).toBe(0);
				const path = join(fixture.root, "completion");
				writeFileSync(path, completion.stdout.replaceAll("-c agent-session ", "-c as "));
				const script = shell === "fish" ? `
source "$COMPLETION"
complete -C 'as git-' | string replace -r '^' 'slug:'
complete -C 'as git-hygiene r' | string replace -r '^' 'action:'
complete -C 'as git-hygiene run git-' | string replace -r '^' 'command:'
complete -C 'as -- sta' | string replace -r '^' 'escaped:'
complete -C 'as -- status run git-' | string replace -r '^' 'escaped-command:'
complete -c git-completion-test -l marker-flag
complete -C 'as -- status run git-completion-test --marker' | string replace -r '^' 'escaped-option:'
` : `
source "$COMPLETION"
COMP_WORDS=(as git-); COMP_CWORD=1; _agent_session
printf 'slug:%s\\n' "\${COMPREPLY[@]}"
COMP_WORDS=(as git-hygiene r); COMP_CWORD=2; _agent_session
printf 'action:%s\\n' "\${COMPREPLY[@]}"
COMP_WORDS=(as git-hygiene run git-); COMP_CWORD=3; _agent_session
printf 'command:%s\\n' "\${COMPREPLY[@]}"
COMP_WORDS=(as -- sta); COMP_CWORD=2; _agent_session
printf 'escaped:%s\\n' "\${COMPREPLY[@]}"
COMP_WORDS=(as -- status run git-); COMP_CWORD=4; _agent_session
printf 'escaped-command:%s\\n' "\${COMPREPLY[@]}"
`;
				const result = spawnSync(shell, [shell === "fish" ? "--no-config" : "--noprofile", "-c", script], {
					cwd: fixture.checkout,
					encoding: "utf8",
					env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, COMPLETION: path, AGENT_SESSION_CONFIG: runtimeConfigPath(fixture.checkout) },
				});
				expect(result.status).toBe(0);
				expect(result.stdout).toContain("slug:git-hygiene");
				expect(result.stdout).toContain("action:run");
				expect(result.stdout).toContain("command:git-completion-test");
				expect(result.stdout.includes("command:git-hygiene")).toBe(false);
				expect(result.stdout).toContain("escaped:status");
				expect(result.stdout).toContain("escaped-command:git-completion-test");
				if (shell === "fish") expect(result.stdout).toContain("escaped-option:--marker-flag");
			} finally {
				rmSync(fixture.root, { recursive: true, force: true });
			}
		});
	}

	it("delegates Zsh run-command completion with the command's own words and cursor", () => {
		const root = mkdtempSync(join(tmpdir(), "agent-completion-"));
		try {
			writeFileSync(join(root, "_agent_session"), runCli(resolve("."), ["completion", "zsh"]).stdout);
			const result = spawnSync("zsh", ["-f", "-c", `
fpath=("$COMPLETION" $fpath)
autoload -Uz compinit
compinit -D -i
_normal() { print -r -- "$CURRENT:\${(j:|:)words}"; }
words=(as git-hygiene run git-completion-test --arg)
CURRENT=5
_agent_session
words=(as -- status run git-completion-test --arg)
CURRENT=6
_agent_session
`], { encoding: "utf8", env: { ...process.env, COMPLETION: root } });
			expect(result.status).toBe(0);
			expect(result.stdout).toBe("2:git-completion-test|--arg\n2:git-completion-test|--arg\n");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("offers session slugs for cd and run", () => {
		const fixture = createRepositoryFixture();
		try {
			startManagedSession(fixture);
			for (const command of ["run", "cd"]) {
				expect(runCli(fixture.checkout, ["__complete", command]).stdout).toBe("git-hygiene\n");
			}
		} finally {
			rmSync(fixture.root, { recursive: true, force: true });
		}
	});
});

describe("agent-session status, launch, and resume", () => {
	it("rejects conflicting and malformed peer choices before creating a worktree", () => {
		const fixture = createRepositoryFixture();
		try {
			for (const flags of [["--peer-group"], ["--peer-group", "bad/name"], ["--peer-group", "a", "--no-peer"],
				["--peer-group", "a", "--peer-group", "b"], ["--no-peer", "--no-agent"], ["--sandbox", "restricted", "--peer-group", "a"],
				["--profile", "named", "--peer-group", "a"], ["--profile", "named", "--no-peer"]]) {
				expect(runCli(fixture.checkout, ["invalid", "start", ...flags]).status).toBe(64);
			}
			expect(existsSync(join(fixture.checkout, ".worktrees/invalid"))).toBe(false);
			for (const action of ["start", "resume"]) {
				const flags = runCli(fixture.checkout, ["__complete", `options:${action}`]).stdout;
				expect(flags).toContain("--peer-group");
				expect(flags).toContain("--no-peer");
			}
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	describe("Pi peer launches", () => {
		let home: string, pkg: string, agent: string;
		type Launch = { diagnostics: string; home?: string; config: { agent_name: string; auto_start_relay: boolean } | null; args: string[] };
		type Invoke = (action: string, ...flags: string[]) => Launch;
		const launch = (group: string | null, slug: string, exercise: (invoke: Invoke) => Launch = invoke => invoke("start"), trusted = true, enable: boolean | null = true,
			pr?: { mode: string; unsupported?: boolean; legacy?: boolean }) => {
			const fixture = createRepositoryFixture();
			try {
				const bin = installFixtureCLI(fixture);
				writeFileSync(join(bin, "pi"), `#!/usr/bin/env node
if (process.argv.includes('--help')) {
  require('node:fs').appendFileSync(process.env.HOME + '/probes', process.argv.slice(2).join(' ') + '\\n');
  console.log(${pr?.unsupported ? "'  --pr-auto-other <value>'" : "'  --pr-auto <value>  Checkout default'"});
} else console.log(JSON.stringify({home:process.env.REMOTE_PI_HOME, config:JSON.parse(process.env.REMOTE_PI_DIRECT_CONFIG || 'null'), args:process.argv.slice(2)}));`, { mode: 0o755 });
				writeFileSync(join(bin, "pi-peers"), "#!/bin/sh\nexit 99\n", { mode: 0o755 });
				writeConfig(fixture.checkout, "pi");
				const path = runtimeConfigPath(fixture.checkout);
				writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), harness: "pi", peer: { enable, defaultGroup: group }, pullRequests: pr && { babysitting: pr.mode } }));
				const root = realpathSync(fixture.checkout);
				writeFileSync(join(agent, "trust.json"), JSON.stringify({ [root]: true, [join(root, ".worktrees", slug)]: trusted }));
				const env = { PATH: `${bin}:${process.env.PATH}`, HOME: home, XDG_CONFIG_HOME: home, PI_CODING_AGENT_DIR: agent,
					AGENT_SESSION_PI_PEERS: pr?.legacy ? "1" : "", REMOTE_PI_HOME: "", REMOTE_PI_DIRECT_CONFIG: "" };
				const invoke: Invoke = (action, ...flags) => {
					const result = runCli(root, [slug, action, ...flags], { ...env,
						...(flags.includes("--no-peer") ? { REMOTE_PI_HOME: "/inherited", REMOTE_PI_DIRECT_CONFIG: '{"agent_name":"parent"}' } : {}) });
					if (result.status !== 0) throw new Error(result.stderr);
					// Verbose start can emit Git progress before the fixture's JSON line.
					const payload = result.stdout.trim().split("\n").at(-1) ?? "";
					return { ...JSON.parse(payload), diagnostics: result.stderr };
				};
				return exercise(invoke);
			} finally { rmSync(fixture.root, { recursive: true, force: true }); }
		};
		beforeEach(() => {
			home = mkdtempSync("/tmp/as-pi-");
			pkg = join(home, ".pi/remote-pi-local/agent/npm/node_modules/remote-pi");
			agent = join(home, ".pi/agent");
			installPeerFixture(home, home);
		});
		afterEach(() => rmSync(home, { recursive: true, force: true }));

		const preference = (peer: string) => {
			mkdirSync(join(home, "agent-session"), { recursive: true });
			writeFileSync(join(home, "agent-session/config.json"), JSON.stringify({ peer }));
		};

		it("passes PR defaults only on trusted start and resume, independently of peer opt-out", () => {
			launch("project", "policy", invoke => {
				const first = invoke("start", "--verbose");
				expect(first.args.slice(-3).join(" ")).toBe("--pr-auto on /remote-pi");
				expect(first.diagnostics).toContain("PR babysitting: on (repository)");
				expect(invoke("resume", "--no-peer").args.join(" ")).toBe("--continue --pr-auto on");
				expect(invoke("launch").args.length).toBe(0);
				const doctor = invoke("doctor", "--verbose", "--json");
				expect(JSON.stringify(doctor)).toContain("PR babysitting: on (repository)");
				expect(readFileSync(join(home, "probes"), "utf8")).toBe("--offline --help\n--offline --help\n");
				return first;
			}, true, true, { mode: "on" });
		}, 30000);

		it("keeps PR defaults with legacy peers and when the optional peer profile is absent", () => {
			const first = launch(null, "legacy", undefined, true, null, { mode: "offer", legacy: true });
			expect(first.args.slice(-3).join(" ")).toBe("--pr-auto offer /remote-pi");
			rmSync(join(pkg, "dist/index.js"));
			expect(launch(null, "fallback", undefined, true, true, { mode: "off" }).args.join(" ")).toBe("--pr-auto off");
		}, 30000);

		it("skips PR probing without trust or configuration and tolerates older Pi extensions", () => {
			const privateLaunch = launch(null, "untrusted", undefined, false, false, { mode: "on" });
			expect(privateLaunch.args.length).toBe(0);
			expect(privateLaunch.diagnostics).toContain("PR babysitting unavailable");
			launch(null, "inherit", undefined, true, false);
			expect(existsSync(join(home, "probes"))).toBe(false);
			const old = launch("tools", "old", undefined, true, true, { mode: "on", unsupported: true });
			expect(old.args.includes("--pr-auto")).toBe(false);
			expect(old.args.at(-1)).toBe("/remote-pi");
			expect(old.diagnostics).toContain("PR babysitting unavailable");
		}, 30000);

		it("shows repository defaults, personal restrictions and explicit choices on the actual launch", () => {
			preference("off");
			launch("project", "policy", invoke => {
				const repo = invoke("start", "--verbose");
				expect(repo.diagnostics).toContain("Peers: on (repository); group: project (repository)");
				expect(repo.config?.agent_name).toBe("policy");
				preference("never");
				const restricted = invoke("resume", "--verbose");
				expect(restricted.config).toBe(null);
				expect(restricted.diagnostics).toContain("Peers: off (personal restriction)");
				const explicit = invoke("resume", "--peer-group", "manual", "--verbose");
				expect(explicit.config?.agent_name).toBe("policy");
				expect(explicit.diagnostics).toContain("group: manual (invocation)");
				const saved = invoke("resume", "--verbose");
				expect(saved.home).toBe(explicit.home);
				expect(saved.diagnostics).toContain("group: manual (session)");
				expect(invoke("resume", "--no-peer", "--verbose").diagnostics).toContain("Peers: off (invocation)");
				return saved;
			});
		}, 30000);

		it("uses a personal default only when the repository inherits", () => {
			preference("on");
			const inherited = launch(null, "inherited", invoke => invoke("start", "--verbose"), true, null);
			expect(inherited.config?.agent_name).toBe("inherited");
			expect(inherited.diagnostics).toContain("Peers: on (personal); group: clone (built-in)");
			expect(launch(null, "disabled", undefined, true, false).config).toBe(null);
		}, 30000);

		it("inspects the selected group without launching and warns on missing support", () => {
			rmSync(join(pkg, "dist/index.js"));
			launch("project", "missing", invoke => {
				const result = invoke("start");
				expect(result.diagnostics).toContain("Peer collaboration unavailable");
				expect(result.config).toBe(null);
				expect(result.args.length).toBe(0);
				const report = invoke("doctor", "--verbose", "--json") as unknown as { checks: { id: string; message: string }[] };
				const message = report.checks.find(c => c.id === "peers")?.message ?? "";
				expect(message).toContain("group: project (repository)");
				expect(message).toContain("unavailable");
				expect(existsSync(join(home, ".pi/r"))).toBe(false);
				return result;
			});
		}, 30000);

		it("joins a trusted repository peer group directly with Pi", () => {
			const first = launch("agent-tooling", "one", invoke => {
				const started = invoke("start");
				expect(started.config?.agent_name).toBe("one");
				expect(started.config?.auto_start_relay).toBe(false);
				expect(started.args.join(" ")).toBe(`-e ${pkg}/dist/index.js --tools +list_peers,+agent_send,+agent_request /remote-pi`);
				expect(invoke("resume").args.slice(-2).join(" ")).toBe("--continue /remote-pi");
				expect(invoke("launch").config).toBe(null);
				return started;
			});
			expect(first.home?.startsWith(join(home, ".pi/r/"))).toBe(true);
		}, 30000);

		it("separates groups, clones and untrusted worktrees", () => {
			const first = launch("agent-tooling", "one");
			expect(launch("agent-tooling", "two").home).toBe(first.home);
			expect(launch("unrelated", "three").home === first.home).toBe(false);
			const clone = launch(null, "four");
			expect(clone.home === first.home).toBe(false);
			expect(launch(null, "other-clone").home === clone.home).toBe(false);
			expect(launch("agent-tooling", "five", undefined, false).config).toBe(null);
		}, 30000);

		it("remembers explicit groups across temporary private resumes", () => {
			const first = launch("agent-tooling", "one");
			launch("elsewhere", "override", invoke => {
				const chosen = invoke("start", "--peer-group", "agent-tooling");
				expect(chosen.home).toBe(first.home);
				const isolated = invoke("resume", "--no-peer");
				expect(isolated.config).toBe(null);
				expect(isolated.home).toBe(undefined);
				expect(invoke("resume").home).toBe(chosen.home);
				const changed = invoke("resume", "--peer-group", "another");
				expect(changed.home === chosen.home).toBe(false);
				expect(invoke("resume").home).toBe(changed.home);
				return changed;
			});
		}, 30000);

		it("does not persist private start", () => {
			const first = launch("agent-tooling", "one");
			expect(launch("agent-tooling", "private", invoke => {
				expect(invoke("start", "--no-peer").config).toBe(null);
				return invoke("resume");
			}).home).toBe(first.home);
		}, 30000);
	});

	it("applies the personal Pi peer preference only to plain Pi start and resume", () => {
		const fixture = createRepositoryFixture();
		const home = mkdtempSync("/tmp/as-env-");
		try {
			const bin = installFixtureCLI(fixture);
			writeFileSync(join(bin, "pi-peers"), "#!/bin/sh\nexit 99\n", { mode: 0o755 });
			writeFileSync(join(bin, "pi"), `#!/bin/sh\necho "pi:$*"\n`, { mode: 0o755 });
			const env = installPeerFixture(home, fixture.checkout);
			writeConfig(fixture.checkout, "pi");
			const invoke = (slug: string, args: string[], preference = "1") => {
				const result = runCli(fixture.checkout, [slug, ...args], {
					...env, PATH: `${bin}:${process.env.PATH}`, AGENT_SESSION_PI_PEERS: preference,
				});
				if (result.status !== 0) throw new Error(result.stderr);
				return result.stdout.trim();
			};
			expect(invoke("collaboration", ["start"])).toContain(" /remote-pi");
			expect(invoke("isolated", ["start"], "0")).toBe("pi:");
			expect(invoke("default", ["start"], "")).toBe("pi:");
			expect(invoke("collaboration", ["launch"])).toBe("pi:");
			expect(invoke("collaboration", ["resume"])).toContain(" --continue /remote-pi");
			expect(invoke("collaboration", ["resume"], "0")).toBe("pi:--continue");
			expect(invoke("collaboration", ["resume"], "")).toBe("pi:--continue");
			expect(invoke("prepare", ["start", "--no-agent"])).not.toContain("/remote-pi");
			const path = runtimeConfigPath(fixture.checkout);
			const config = JSON.parse(readFileSync(path, "utf8"));
			writeFileSync(path, JSON.stringify({ ...config, agent_command: ["pi", "--offline"] }));
			expect(invoke("custom", ["start"])).toBe("pi:--offline");
			expect(invoke("custom", ["resume"])).toBe("pi:--offline --continue");
		} finally {
			rmSync(home, { recursive: true, force: true });
			rmSync(fixture.root, { recursive: true, force: true });
		}
	}, 30000);

	it("reports managed state as human text and stable JSON without fetching by default", () => {
		const fixture = createRepositoryFixture();
		try {
			const { worktree } = startManagedSession(fixture);
			writeFileSync(join(worktree, "unfinished.txt"), "unfinished\n");
			advanceRemoteDefault(fixture);
			const trackedDefaultBefore = git(
				fixture.checkout,
				"rev-parse",
				"refs/remotes/origin/master",
			);

			const initial = runCli(worktree, ["list", "--inspect", "--json"]);
			expect(initial.status).toBe(0);
			const initialPayload = JSON.parse(initial.stdout) as {
				sessions: Array<{
					slug: string;
					branch: string;
					clean: boolean;
					fresh: boolean;
					publication: string;
				}>;
			};
			expect(initialPayload.sessions.length).toBe(1);
			expect(initialPayload.sessions[0]?.slug).toBe("git-hygiene");
			expect(initialPayload.sessions[0]?.branch).toBe("agent/git-hygiene");
			expect(initialPayload.sessions[0]?.clean).toBe(false);
			expect(initialPayload.sessions[0]?.fresh).toBe(true);
			expect(initialPayload.sessions[0]?.publication).toBe("unpublished");
			expect(
				git(fixture.checkout, "rev-parse", "refs/remotes/origin/master"),
			).toBe(trackedDefaultBefore);

			const refreshed = runCli(worktree, ["list", "--inspect", "--refresh", "--json"]);
			expect(refreshed.status).toBe(0);
			const refreshedPayload = JSON.parse(refreshed.stdout) as {
				sessions: Array<{ fresh: boolean }>;
			};
			expect(refreshedPayload.sessions[0]?.fresh).toBe(false);

			const human = runCli(worktree, ["git-hygiene", "list", "--inspect"]);
			expect(human.status).toBe(0);
			expect(human.stdout).toContain("git-hygiene");
			expect(human.stdout).toContain("Dirty");
			expect(human.stdout).toContain("Stale");
		} finally {
			rmSync(fixture.root, { recursive: true, force: true });
		}
	});

	it("reconciles orphaned metadata and unrecorded managed worktrees", () => {
		const fixture = createRepositoryFixture();
		try {
			const { worktree } = startManagedSession(fixture);
			git(fixture.checkout, "worktree", "remove", "--force", worktree);

			const human = runCli(fixture.checkout, ["git-hygiene", "list", "--inspect"]);
			expect(human.status).toBe(0);
			expect(human.stdout).toContain("SESSION");
			expect(human.stdout).toContain("Worktree missing");
			const verbose = runCli(fixture.checkout, ["git-hygiene", "list", "--inspect", "--verbose"]);
			expect(verbose.stdout).toContain("Managed worktree is missing");
			expect(verbose.stdout).toContain("agent-session git-hygiene finish --force");

			const json = runCli(fixture.checkout, [
				"git-hygiene",
				"list", "--inspect",
				"--json",
			]);
			expect(json.status).toBe(0);
			const payload = JSON.parse(json.stdout) as {
				sessions: Array<{ state: string; problem?: string }>;
			};
			expect(payload.sessions[0]?.state).toBe("orphaned");
			expect(payload.sessions[0]?.problem).toContain(
				"Managed worktree is missing",
			);

			const { worktree: unrecordedWorktree } = startManagedSession(
				fixture,
				"unrecorded",
			);
			rmSync(sessionMetadataPath(fixture.checkout, "unrecorded"));
			const unrecorded = runCli(unrecordedWorktree, [
				"unrecorded",
				"list", "--inspect",
				"--json",
			]);
			expect(unrecorded.status).toBe(0);
			const unrecordedPayload = JSON.parse(unrecorded.stdout) as {
				sessions: Array<{
					state: string;
					worktreePath: string;
					problem?: string;
				}>;
			};
			expect(unrecordedPayload.sessions[0]?.state).toBe("unrecorded");
			expect(unrecordedPayload.sessions[0]?.worktreePath).toBe(
				unrecordedWorktree,
			);
			expect(unrecordedPayload.sessions[0]?.problem).toContain(
				"Session metadata is missing",
			);

			const repaired = runCli(unrecordedWorktree, ["unrecorded", "repair"]);
			expect(repaired.status).toBe(0);
			expect(repaired.stdout).toContain("Session metadata repaired");
			const repairedStatus = runCli(fixture.checkout, [
				"unrecorded",
				"list", "--inspect",
				"--json",
			]);
			const repairedPayload = JSON.parse(repairedStatus.stdout) as {
				sessions: Array<{ state: string }>;
			};
			expect(repairedPayload.sessions[0]?.state).toBe("ready");
		} finally {
			rmSync(fixture.root, { recursive: true, force: true });
		}
	});

	it("diagnoses an unrelated current branch with expected and owned branches", () => {
		const fixture = createRepositoryFixture();
		try {
			git(fixture.checkout, "branch", "feat/pre-existing");
			const { worktree } = startManagedSession(fixture);
			git(worktree, "switch", "feat/pre-existing");

			const result = runCli(fixture.checkout, ["git-hygiene", "list", "--inspect"]);

			expect(result.status).toBe(0);
			expect(result.stdout).toContain("Branch conflict");
			const verbose = runCli(fixture.checkout, ["git-hygiene", "list", "--inspect", "--verbose"]);
			expect(verbose.stdout).toContain("Saved initial branch: agent/git-hygiene");
			expect(verbose.stdout).toContain("Current branch: feat/pre-existing");
			expect(verbose.stdout).toContain("Session-owned branches: agent/git-hygiene");

			const json = runCli(fixture.checkout, [
				"git-hygiene",
				"list", "--inspect",
				"--json",
			]);
			const payload = JSON.parse(json.stdout) as {
				sessions: Array<{
					initialBranch: string;
					currentBranch: string;
					ownedBranches: string[];
				}>;
			};
			expect(payload.sessions[0]?.initialBranch).toBe("agent/git-hygiene");
			expect(payload.sessions[0]?.currentBranch).toBe("feat/pre-existing");
			expect(payload.sessions[0]?.ownedBranches.join(",")).toBe(
				"agent/git-hygiene",
			);
		} finally {
			rmSync(fixture.root, { recursive: true, force: true });
		}
	});

	it("launches a dirty stale worktree without rewriting its work", () => {
		const fixture = createRepositoryFixture();
		try {
			const { worktree, agentLog } = startManagedSession(fixture);
			writeFileSync(join(worktree, "unfinished.txt"), "keep me\n");
			advanceRemoteDefault(fixture);

			const result = runCli(worktree, ["git-hygiene", "launch"]);

			expect(result.status).toBe(0);
			expect(result.stderr).toContain("Launching · git-hygiene · agent/git-hygiene");
			expect((result.stderr.match(/Launching/g) ?? []).length).toBe(1);
			expect(result.stderr).toContain("dirty");
			expect(result.stderr).toContain("latest origin/master");
			expect(readFileSync(join(worktree, "unfinished.txt"), "utf8")).toBe(
				"keep me\n",
			);
			expect(readFileSync(agentLog, "utf8").trim().split("\n").length).toBe(2);

			const resumed = runCli(worktree, ["git-hygiene", "resume"]);
			expect(resumed.status).toBe(0);
			expect(readFileSync(agentLog, "utf8").trim().split("\n").length).toBe(3);
			expect(readFileSync(`${agentLog}.args`, "utf8")).toBe("\n\n--continue\n");
		} finally {
			rmSync(fixture.root, { recursive: true, force: true });
		}
	});
});

describe("state-first bulk output", () => {
	it("reports empty and unreadable bulk previews without inventing scopes or persisting approval state", () => {
		const fixture = createRepositoryFixture();
		try {
			writeConfig(fixture.checkout, "true");
			const args = ["finish", "--all", "--keep-branch", "--dry-run", "--color=never"];
			const empty = runCli(fixture.checkout, args);
			expect(empty.status).toBe(0); expect(empty.stdout).toContain("No recorded resources"); expect(empty.stdout).toContain("0 proposed removals");
			const record = sessionMetadataPath(fixture.checkout, "broken"); mkdirSync(dirname(record), { recursive: true }); writeFileSync(record, "{broken preview fixture");
			const unreadable = runCli(fixture.checkout, args);
			expect(unreadable.status).toBe(0);
			for (const word of ["broken", "Would preserve", "Inspection incomplete", "Nothing changed"]) expect(unreadable.stdout).toContain(word);
			expect(unreadable.stdout.includes(join(fixture.worktrees, "broken"))).toBe(false);
			expect(readFileSync(record, "utf8")).toBe("{broken preview fixture");
			for (const path of ["operation.lock", "retirements"]) expect(existsSync(join(fixture.checkout, ".git/agent-session", path))).toBe(false);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("retains fatal bulk preview evidence with human credential redaction and original JSON diagnostics", () => {
		const fixture = createRepositoryFixture();
		try {
			writeConfig(fixture.checkout, "true");
			const bin = join(fixture.root, "bin"); mkdirSync(bin);
			const executable = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
			writeFileSync(join(bin, "git"), `#!/bin/sh\ncase "$*" in *'rev-parse --git-common-dir'*) printf 'Fatal native evidence https://demo:secret@example.invalid/path\\n' >&2; exit 7 ;; esac\nexec ${tomlString(executable)} "$@"\n`, { mode: 0o755 });
			const env = { PATH: `${bin}:${process.env.PATH}` }, args = ["finish", "--all", "--keep-branch", "--dry-run", "--color=never", "--verbose"];
			const human = runCli(fixture.checkout, args, env), json = runCli(fixture.checkout, [...args, "--json"], env);
			expect(human.status).toBe(1); expect(json.status).toBe(1);
			expect((human.stdout + human.stderr).includes("secret")).toBe(false);
			expect(human.stderr).toContain("Fatal native evidence https://[redacted]@example.invalid/path");
			expect(json.stdout + json.stderr).toContain("Fatal native evidence https://demo:secret@example.invalid/path");
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("announces bulk preview inspection before blocked local namespace discovery", async () => {
		const fixture = createRepositoryFixture(); const marker = join(fixture.root, "checking"), release = join(fixture.root, "release");
		try {
			const worktree = startManagedSession(fixture).worktree;
			const bin = join(fixture.root, "bin"); mkdirSync(bin);
			const executable = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
			writeFileSync(join(bin, "git"), `#!/bin/sh\ncase "$*" in *'rev-parse --git-common-dir'*) touch ${tomlString(marker)}; while [ ! -f ${tomlString(release)} ]; do sleep 0.02; done ;; esac\nexec ${tomlString(executable)} "$@"\n`, { mode: 0o755 });
			const child = spawn("node", [cliScript, "finish", "--all", "--keep-branch", "--dry-run", "--color=never"], { cwd: fixture.checkout, env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, AGENT_SESSION_CONFIG: runtimeConfigPath(fixture.checkout) }, stdio: ["ignore", "pipe", "pipe"] });
			let stdout = "", stderr = ""; child.stdout.on("data", (data) => stdout += data); child.stderr.on("data", (data) => stderr += data);
			const closed = new Promise<number | null>((resolve) => child.once("close", resolve));
			try {
				const deadline = Date.now() + 15000; while (!existsSync(marker) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
				expect(existsSync(marker)).toBe(true); expect(stderr).toContain("Inspecting cleanup preview"); expect(stdout).toBe("");
			} finally { writeFileSync(release, "continue\n"); expect(await closed).toBe(0); }
			expect(existsSync(worktree)).toBe(true);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("keeps gone-upstream previews local, preserves cached live refs and retains JSON selection semantics", () => {
		const fixture = createRepositoryFixture();
		try {
			const gone = startManagedSession(fixture).worktree;
			commitSessionWork(gone); git(gone, "push", "-u", "origin", "HEAD");
			const retained = startManagedSession(fixture, "retained").worktree;
			commitSessionWork(retained); git(retained, "push", "-u", "origin", "HEAD");
			mergeSessionAndDeleteRemoteBranch(fixture);
			const bin = join(fixture.root, "bin"), marker = join(fixture.root, "unexpected-fetch"); mkdirSync(bin);
			const executable = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
			writeFileSync(join(bin, "git"), `#!/bin/sh\nif [ "$1" = fetch ]; then touch ${tomlString(marker)}; fi\nexec ${tomlString(executable)} "$@"\n`, { mode: 0o755 });
			const env = { PATH: `${bin}:${process.env.PATH}`, NO_COLOR: "1" };
			const args = ["finish", "--gone", "--keep-branch", "--dry-run"];
			const stale = runCli(fixture.checkout, args, env);
			expect(stale.status).toBe(0); expect(stale.stdout).toContain("Based on local refs; no fetch performed");
			expect(stale.stdout).toContain("0 proposed removals"); expect(existsSync(marker)).toBe(false);
			git(fixture.checkout, "fetch", "--prune", "origin");
			const before = git(fixture.checkout, "for-each-ref", "--format=%(refname):%(objectname)");
			const fresh = runCli(fixture.checkout, args, env), json = runCli(fixture.checkout, [...args, "--json"], env);
			expect(fresh.status).toBe(0); expect(fresh.stdout).toContain("1 proposed removal"); expect(fresh.stdout).toContain("Upstream not gone");
			expect(JSON.parse(json.stdout).plans.length).toBe(1); expect(JSON.parse(json.stdout).basedOnLocalRefs).toBe(true);
			expect(existsSync(marker)).toBe(false); expect(git(fixture.checkout, "for-each-ref", "--format=%(refname):%(objectname)")).toBe(before);
			expect(existsSync(gone)).toBe(true); expect(existsSync(retained)).toBe(true);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("keeps bulk proposal rows still and abandons old cursor geometry after resize", () => {
		const renderer = resolve("modules/flake/agent-session/cleanup-preview.ts");
		const script = `import { CleanupPreview } from ${tomlString(renderer)};
let columns = 120, rows = 60;
Object.defineProperties(process.stdout, {isTTY: {value: true}, columns: {get: () => columns}, rows: {get: () => rows}});
const write = process.stdout.write.bind(process.stdout), chunks = [];
process.stdout.write = text => {chunks.push(String(text)); return true;};
const slugs = Array.from({length: 35}, (_, i) => 'preview' + i);
const view = new CleanupPreview(slugs, {color: 'never'}, 'fixture');
view.start(); const before = chunks.at(-1);
view.checking(slugs[0]); view.complete({slug: slugs[0], remove: true, reason: 'Clean; branches preserved', details: []}); const during = chunks.at(-1);
columns = 36; rows = 8; const start = chunks.length;
view.checking(slugs[1]); const resized = chunks.slice(start).join('');
for (const slug of slugs) {view.checking(slug); view.complete({slug, remove: true, reason: 'Clean; branches preserved', details: []});}
const final = view.finish(); write(JSON.stringify({before, during, resized, after: chunks.slice(start).join(''), final}));`;
		const result = spawnSync("node", ["--input-type=module", "-e", script], { encoding: "utf8", env: { ...process.env, TERM: "xterm-256color" } });
		expect(result.status).toBe(0); const value = JSON.parse(result.stdout);
		expect(value.before.split("\n").findIndex((line) => line.startsWith("preview20"))).toBe(value.during.split("\n").findIndex((line) => line.startsWith("preview20")));
		expect(/\u001b\[\d+A/.test(value.resized)).toBe(false);
		expect([...value.after.matchAll(/\u001b\[(\d+)A/g)].every((match) => Number(match[1]) <= 6)).toBe(true);
		for (const slug of Array.from({length: 35}, (_, i) => `preview${i}`)) expect(value.final).toContain(slug);
		expect(value.final).toContain("Nothing changed"); expect(value.final.includes("…")).toBe(false);
	});

	it("reviews only gone-upstream resources interactively after the existing fetch/filter", () => {
		const fixture = createRepositoryFixture();
		try {
			const gone = startManagedSession(fixture).worktree;
			commitSessionWork(gone); git(gone, "push", "-u", "origin", "HEAD");
			const retained = startManagedSession(fixture, "retained").worktree;
			commitSessionWork(retained); git(retained, "push", "-u", "origin", "HEAD");
			mergeSessionAndDeleteRemoteBranch(fixture);
			const result = runFixtureOnTerminal(fixture, ["node", cliScript, "finish", "--gone", "--keep-branch"], "yes\n", "", { TERM: "xterm-256color", NO_COLOR: "1", TEST_PTY_ROWS: "80", TEST_PTY_COLUMNS: "240" });
			expect(result.status).toBe(0); expect(result.output.split("[y/N]").length).toBe(2);
			const plan = result.output.slice(0, result.output.indexOf("[y/N]"));
			expect(plan).toContain(gone); expect(plan.includes(retained)).toBe(false);
			expect(existsSync(gone)).toBe(false); expect(existsSync(retained)).toBe(true);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("finishes empty interactive bulk selection without a prompt or duplicate plan", () => {
		const fixture = createRepositoryFixture();
		try {
			writeConfig(fixture.checkout, "true");
			const result = runFixtureOnTerminal(fixture, ["node", cliScript, "finish", "--all", "--keep-branch", "--color=never"], "", "", { TERM: "xterm-256color", TEST_PTY_ROWS: "40", TEST_PTY_COLUMNS: "120" });
			expect(result.status).toBe(0); expect(result.answered).toBe(false);
			expect(result.output).toContain("No selected resources");
			expect(result.output.split("ASSET").length <= 2).toBe(true);
			expect(result.output.includes("[y/N]")).toBe(false);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("reports an empty explicit bulk selection with plain zero counts", () => {
		const fixture = createRepositoryFixture();
		try {
			writeConfig(fixture.checkout, "true");
			const result = runCli(fixture.checkout, ["finish", "--all", "--keep-branch", "--yes", "--color=never"]);
			expect(result.status).toBe(0); expect(result.stdout).toContain("No selected resources");
			expect(result.stdout).toContain("0 removed"); expect(result.stdout.includes("Waiting")).toBe(false);
			expect((result.stdout + result.stderr).includes("\u001b")).toBe(false);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	for (const mode of ["--all", "--gone"]) {
		it(`keeps unreadable bulk records visible without guessing a checkout path (${mode})`, () => {
			const fixture = createRepositoryFixture();
			try {
				writeConfig(fixture.checkout, "true");
				const record = sessionMetadataPath(fixture.checkout, "broken"); mkdirSync(dirname(record), { recursive: true });
				writeFileSync(record, "{broken fixture");
				const result = runCli(fixture.checkout, ["finish", mode, "--keep-branch", "--yes", "--verbose", "--color=never"]);
				expect(result.status).toBe(0);
				for (const word of ["broken", "Refused", "1 refused", "Unknown binding"]) expect(result.stdout).toContain(word);
				expect(result.stdout.includes(join(fixture.worktrees, "broken"))).toBe(false);
				expect(readFileSync(record, "utf8")).toBe("{broken fixture");
			} finally { rmSync(fixture.root, { recursive: true, force: true }); }
		});
	}

	it("preserves native fetch failure evidence and refuses gone-upstream cleanup before eligibility is known", () => {
		const fixture = createRepositoryFixture();
		try {
			const worktree = startManagedSession(fixture).worktree;
			const bin = join(fixture.root, "bin"); mkdirSync(bin);
			const executable = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
			writeFileSync(join(bin, "git"), `#!/bin/sh\nif [ "$1" = fetch ]; then printf 'bulk fetch stdout evidence\\n'; printf 'bulk fetch native failure\\n' >&2; exit 1; fi\nexec ${tomlString(executable)} "$@"\n`, { mode: 0o755 });
			const result = runCli(fixture.checkout, ["finish", "--gone", "--keep-branch", "--yes", "--color=never"], { PATH: `${bin}:${process.env.PATH}` });
			expect(result.status).toBe(1);
			for (const word of ["Could not fetch origin", "bulk fetch stdout evidence", "bulk fetch native failure"]) expect(result.stdout + result.stderr).toContain(word);
			expect(existsSync(worktree)).toBe(true); expect(existsSync(sessionMetadataPath(fixture.checkout, "git-hygiene"))).toBe(true);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("fetches gone-upstream eligibility without leaking successful native chatter or selecting a live upstream", () => {
		const fixture = createRepositoryFixture();
		try {
			const gone = startManagedSession(fixture).worktree;
			commitSessionWork(gone); git(gone, "push", "-u", "origin", "HEAD");
			const retained = startManagedSession(fixture, "retained").worktree;
			commitSessionWork(retained); git(retained, "push", "-u", "origin", "HEAD");
			mergeSessionAndDeleteRemoteBranch(fixture);
			const bin = join(fixture.root, "bin"); mkdirSync(bin);
			const executable = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
			writeFileSync(join(bin, "git"), `#!/bin/sh\nif [ "$1" = fetch ]; then printf 'BULK_FETCH_NOISE\\n'; printf 'BULK_FETCH_NOISE\\n' >&2; fi\nexec ${tomlString(executable)} "$@"\n`, { mode: 0o755 });
			const result = runCli(fixture.checkout, ["finish", "--gone", "--keep-branch", "--yes", "--color=never"], { PATH: `${bin}:${process.env.PATH}` });
			expect(result.status).toBe(0); expect(result.stdout).toContain("git-hygiene"); expect(result.stdout).toContain("1 removed");
			expect((result.stdout + result.stderr).includes("BULK_FETCH_NOISE")).toBe(false);
			expect(existsSync(gone)).toBe(false); expect(existsSync(retained)).toBe(true);
			expect(git(fixture.checkout, "branch", "--list", "agent/git-hygiene")).toContain("agent/git-hygiene");
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});
});

describe("agent-session finish", () => {
	it("refuses a stale finish preview receipt under the operation lock", () => {
		const fixture = createRepositoryFixture();
		try {
			const { worktree } = startManagedSession(fixture);
			const preview = runCli(fixture.checkout, [
				"git-hygiene",
				"finish",
				"--keep-branch",
				"--dry-run",
				"--json",
			]);
			expect(preview.status).toBe(0);
			const receipt = JSON.parse(preview.stdout).plan.receipt;
			expect(typeof receipt).toBe("string");
			const path = sessionMetadataPath(fixture.checkout, "git-hygiene");
			const metadata = JSON.parse(readFileSync(path, "utf8"));
			writeFileSync(
				path,
				JSON.stringify({ ...metadata, createdAt: "2099-01-01T00:00:00.000Z" }),
			);
			const result = runCli(fixture.checkout, [
				"git-hygiene",
				"finish",
				"--keep-branch",
				"--yes",
				"--expected",
				receipt,
			]);
			expect(result.status).toBe(1);
			expect(result.stderr).toContain("Finish target changed");
			expect(existsSync(worktree)).toBe(true);
			expect(existsSync(path)).toBe(true);
		} finally {
			rmSync(fixture.root, { recursive: true, force: true });
		}
	});
	it("refuses forced receipt use before any cleanup", () => {
		const fixture = createRepositoryFixture();
		try {
			const { worktree } = startManagedSession(fixture);
			const result = runCli(fixture.checkout, ["git-hygiene", "finish", "--keep-branch", "--force", "--expected", "a".repeat(64), "--yes"]);
			expect(result.status).toBe(64);
			expect(result.stderr).toContain("non-forced cleanup");
			expect(existsSync(worktree)).toBe(true);
		} finally {
			rmSync(fixture.root, { recursive: true, force: true });
		}
	});

	it("rejects dirty session work without deleting anything", () => {
		const fixture = createRepositoryFixture();
		try {
			const { worktree } = startManagedSession(fixture);
			writeFileSync(join(worktree, "unfinished.txt"), "unfinished\n");

			const result = runCli(fixture.checkout, [
				"git-hygiene",
				"finish",
				"--delete-branches",
				"--yes",
			]);

			expect(result.status).toBe(1);
			expect(result.stderr).toContain("Working tree is not clean");
			expect(existsSync(worktree)).toBe(true);
			expect(
				existsSync(sessionMetadataPath(fixture.checkout, "git-hygiene")),
			).toBe(true);
		} finally {
			rmSync(fixture.root, { recursive: true, force: true });
		}
	});

	it("refuses to remove the worktree containing the invoking shell", () => {
		const fixture = createRepositoryFixture();
		try {
			const { worktree } = startManagedSession(fixture);

			const result = runCli(worktree, [
				"git-hygiene",
				"finish",
				"--force",
				"--delete-branches",
				"--yes",
			]);

			expect(result.status).toBe(1);
			expect(result.stderr).toContain(
				"Cannot remove the worktree containing the current shell",
			);
			expect(existsSync(worktree)).toBe(true);
		} finally {
			rmSync(fixture.root, { recursive: true, force: true });
		}
	});

	it("force-finishes dirty unpublished work only after confirmation", () => {
		const fixture = createRepositoryFixture();
		try {
			const { worktree } = startManagedSession(fixture);
			writeFileSync(join(worktree, "discard-me.txt"), "unfinished\n");

			const unconfirmed = runCli(fixture.checkout, [
				"git-hygiene",
				"finish",
				"--force",
			]);
			expect(unconfirmed.status).toBe(1);
			expect(unconfirmed.stderr).toContain("Confirmation required");
			expect(existsSync(worktree)).toBe(true);

			const forced = runCli(fixture.checkout, [
				"git-hygiene",
				"finish",
				"--force",
				"--delete-branches",
				"--yes",
			]);
			expect(forced.status).toBe(0);
			expect(forced.stdout).toContain("Session force-finished locally");
			expect(existsSync(worktree)).toBe(false);
			expect(
				existsSync(sessionMetadataPath(fixture.checkout, "git-hygiene")),
			).toBe(false);
			expect(
				git(fixture.checkout, "branch", "--list", "agent/git-hygiene"),
			).toBe("");
		} finally {
			rmSync(fixture.root, { recursive: true, force: true });
		}
	});

	it("force-finishes an exactly targeted missing worktree registration", () => {
		const fixture = createRepositoryFixture();
		try {
			const { worktree } = startManagedSession(fixture);
			const { worktree: survivor } = startManagedSession(fixture, "survivor");
			rmSync(worktree, { recursive: true, force: true });
			rmSync(survivor, { recursive: true, force: true });

			const forced = runCli(fixture.checkout, [
				"git-hygiene",
				"finish",
				"--force",
				"--delete-branches",
				"--yes",
			]);

			expect(forced.status).toBe(0);
			expect(forced.stdout).toContain("Session force-finished locally");
			expect(
				existsSync(sessionMetadataPath(fixture.checkout, "git-hygiene")),
			).toBe(false);
			expect(
				git(fixture.checkout, "branch", "--list", "agent/git-hygiene"),
			).toBe("");
			expect(
				git(fixture.checkout, "worktree", "list", "--porcelain"),
			).toContain(survivor);
			expect(
				existsSync(sessionMetadataPath(fixture.checkout, "survivor")),
			).toBe(true);
		} finally {
			rmSync(fixture.root, { recursive: true, force: true });
		}
	});

	it("previews cleanup without fetching or removing local assets", () => {
		const fixture = createRepositoryFixture();
		try {
			const { worktree } = startManagedSession(fixture);
			advanceRemoteDefault(fixture);
			const trackedDefaultBefore = git(
				fixture.checkout,
				"rev-parse",
				"refs/remotes/origin/master",
			);

			const result = runCli(fixture.checkout, [
				"git-hygiene",
				"finish",
				"--dry-run",
				"--json",
			]);

			expect(result.status).toBe(0);
			const payload = JSON.parse(result.stdout) as {
				command: string;
				dryRun: boolean;
				plan: { slug: string; worktreePath: string; force: boolean };
			};
			expect(payload.command).toBe("finish");
			expect(payload.dryRun).toBe(true);
			expect(payload.plan.slug).toBe("git-hygiene");
			expect(payload.plan.worktreePath).toBe(worktree);
			expect(payload.plan.force).toBe(false);
			expect(result.stderr).toContain('"type":"progress"');
			expect(existsSync(worktree)).toBe(true);
			expect(
				existsSync(sessionMetadataPath(fixture.checkout, "git-hygiene")),
			).toBe(true);
			expect(
				git(fixture.checkout, "rev-parse", "refs/remotes/origin/master"),
			).toBe(trackedDefaultBefore);
		} finally {
			rmSync(fixture.root, { recursive: true, force: true });
		}
	});

	it("rejects unpublished work", () => {
		const fixture = createRepositoryFixture();
		try {
			const { worktree } = startManagedSession(fixture);
			commitSessionWork(worktree);

			const unpublished = runCli(fixture.checkout, [
				"git-hygiene",
				"finish",
				"--delete-branches",
				"--yes",
			]);
			expect(unpublished.status).toBe(1);
			expect(unpublished.stderr).toContain("Branch has no upstream");
			expect(existsSync(worktree)).toBe(true);
		} finally {
			rmSync(fixture.root, { recursive: true, force: true });
		}
	});

	it("removes a worktree while preserving its unpublished local branch", () => {
		const fixture = createRepositoryFixture();
		try {
			const { worktree } = startManagedSession(fixture);
			commitSessionWork(worktree);

			const result = runCli(fixture.checkout, [
				"git-hygiene",
				"finish",
				"--keep-branch",
				"--yes",
			]);

			expect(result.status).toBe(0);
			expect(result.stdout).toContain("1 branch preserved");
			expect(existsSync(worktree)).toBe(false);
			expect(
				git(fixture.checkout, "branch", "--list", "agent/git-hygiene"),
			).toContain("agent/git-hygiene");
		} finally {
			rmSync(fixture.root, { recursive: true, force: true });
		}
	});

	describe("bulk cleanup", () => {
		let fixture: ReturnType<typeof createRepositoryFixture>;
		let first: string;
		let second: string;
		let dirty: string;
		beforeEach(() => {
			fixture = createRepositoryFixture();
			writeConfig(fixture.checkout, createFakeAgent(fixture.root, join(fixture.root, "agent-log")));
			first = prepareFinishSession(fixture, "first").worktreePath;
			second = prepareFinishSession(fixture, "second").worktreePath;
			dirty = prepareFinishSession(fixture, "dirty").worktreePath;
			writeFileSync(join(dirty, "unfinished.txt"), "keep\n");
		});
		afterEach(() => {
			rmSync(fixture.root, { recursive: true, force: true });
		});

		it("keeps confirmed bulk worktree removal visible when a later branch effect is uncertain", () => {
			const bin = join(fixture.root, "bin"); mkdirSync(bin);
			const executable = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
			writeFileSync(join(bin, "git"), `#!/bin/sh\nif [ "$1" = branch ] && [ "$2" = -D ] && [ "$3" = agent/first ]; then printf 'interactive bulk branch failure\\n' >&2; exit 1; fi\nexec ${tomlString(executable)} "$@"\n`, { mode: 0o755 });
			const result = runFixtureOnTerminal(fixture, ["node", cliScript, "finish", "--all", "--delete-branches"], "yes\n", "", { PATH: `${bin}:${process.env.PATH}`, TERM: "xterm-256color", NO_COLOR: "1", TEST_PTY_ROWS: "80", TEST_PTY_COLUMNS: "240" });
			expect(result.status).toBe(0);
			for (const word of ["2 worktrees removed", "Uncertain", "Not attempted", "1 branch deleted", "interactive bulk branch failure"]) expect(result.output).toContain(word);
			expect(existsSync(first)).toBe(false); expect(existsSync(second)).toBe(false); expect(existsSync(dirty)).toBe(true);
			expect(git(fixture.checkout, "branch", "--list", "agent/first")).toContain("agent/first");
			expect(git(fixture.checkout, "branch", "--list", "agent/second")).toBe("");
			expect(existsSync(sessionMetadataPath(fixture.checkout, "first"))).toBe(true);
		});

		it("reuses one interactive bulk asset table and leaves blocked assets unattempted", () => {
			const result = runFixtureOnTerminal(fixture, ["node", cliScript, "finish", "--all", "--keep-branch"], "yes\n", "", { TERM: "xterm-256color", NO_COLOR: "1", TEST_PTY_ROWS: "80", TEST_PTY_COLUMNS: "240" });
			expect(result.status).toBe(0);
			const screen: string[][] = []; let row = 0, column = 0;
			for (const token of result.output.match(/\u001b\[[0-9;]*[A-Za-z]|[\s\S]/g) ?? []) {
				if (token.startsWith("\u001b[")) {
					if (token.endsWith("A")) row = Math.max(0, row - Number(token.slice(2, -1)));
					else if (token.endsWith("K")) screen[row] = [];
				} else if (token === "\r") column = 0;
				else if (token === "\n") row++;
				else { (screen[row] ??= [])[column++] = token; }
			}
			const visible = screen.map((line) => line.join("")).join("\n");
			expect(visible.split("ASSET").length).toBe(2);
			for (const word of ["Removed", "Preserved", "Not attempted", "2 worktrees removed"]) expect(visible).toContain(word);
			expect(visible.includes("Would remove")).toBe(false); expect(visible.includes("[y/N]")).toBe(false);
		});

		for (const answer of ["n\n", "\n", "EOF"]) {
			it(`does no destructive work during force bulk review when approval is ${JSON.stringify(answer)}`, () => {
				const metadata = readFileSync(sessionMetadataPath(fixture.checkout, "dirty"), "utf8");
				const result = runFixtureOnTerminal(fixture, ["node", cliScript, "finish", "--all", "--force", "--keep-branch"], answer, "", { TERM: "xterm-256color", NO_COLOR: "1", TEST_PTY_ROWS: "80", TEST_PTY_COLUMNS: "240" });
				expect(result.status).toBe(1); expect(result.output).toContain("Finish cancelled");
				for (const target of [first, second, dirty]) expect(existsSync(target)).toBe(true);
				expect(readFileSync(join(dirty, "unfinished.txt"), "utf8")).toBe("keep\n");
				expect(readFileSync(sessionMetadataPath(fixture.checkout, "dirty"), "utf8")).toBe(metadata);
			});
		}

		it("shows an explicit destructive force bulk plan with colour and removes only after its one approval", () => {
			const result = runFixtureOnTerminal(fixture, ["node", cliScript, "finish", "--all", "--force", "--keep-branch", "--color=always"], "yes\n", "", { TERM: "xterm-256color", NO_COLOR: "1", TEST_PTY_ROWS: "80", TEST_PTY_COLUMNS: "240" });
			expect(result.status).toBe(0); expect(result.output.split("[y/N]").length).toBe(2);
			expect(result.output.slice(0, result.output.indexOf("[y/N]"))).toContain("Force discards uncommitted and ignored local files");
			expect(/\u001b\[[0-9;]*m/.test(result.output)).toBe(true);
			expect(result.output).toContain("3 worktrees removed");
			for (const target of [first, second, dirty]) expect(existsSync(target)).toBe(false);
			for (const slug of ["first", "second", "dirty"]) expect(git(fixture.checkout, "branch", "--list", `agent/${slug}`)).toContain(`agent/${slug}`);
		});

		for (const force of [false, true]) {
			it(`refuses a physically replaced bulk checkout with unchanged tracked content (force=${force})`, () => {
				const result = runFixtureOnTerminal(fixture, ["node", cliScript, "finish", "--all", "--keep-branch", ...(force ? ["--force"] : [])], "yes\n", "replace-worktree", { TERM: "xterm-256color", NO_COLOR: "1", TEST_PTY_ROWS: "80", TEST_PTY_COLUMNS: "240" }, first);
				expect(result.status).toBe(0); expect(existsSync(first)).toBe(true); expect(existsSync(`${first}.moved`)).toBe(true);
				expect(result.output).toContain("changed"); expect(existsSync(second)).toBe(false);
				expect(existsSync(sessionMetadataPath(fixture.checkout, "first"))).toBe(true);
			});
		}

		it("refuses every reviewed bulk target when policy changes after approval", () => {
			const result = runFixtureOnTerminal(fixture, ["node", cliScript, "finish", "--all", "--keep-branch"], "yes\n", "policy", { TERM: "xterm-256color", NO_COLOR: "1", TEST_PTY_ROWS: "80", TEST_PTY_COLUMNS: "240" });
			expect(result.status).toBe(0); expect(result.output).toContain("0 worktrees removed");
			expect(result.output).toContain("changed");
			for (const target of [first, second, dirty]) expect(existsSync(target)).toBe(true);
		});

		it("refuses a changed interactive bulk target after approval while continuing unchanged targets", () => {
			const result = runFixtureOnTerminal(fixture, ["node", cliScript, "finish", "--all", "--keep-branch"], "yes\n", "head", { TERM: "xterm-256color", NO_COLOR: "1", TEST_PTY_ROWS: "80", TEST_PTY_COLUMNS: "240" }, first);
			expect(result.status).toBe(0); expect(existsSync(first)).toBe(true);
			expect(existsSync(second)).toBe(false); expect(existsSync(dirty)).toBe(true);
			expect(result.output).toContain("changed"); expect(result.output).toContain("1 worktree removed");
			expect(git(fixture.checkout, "branch", "--list", "agent/first")).toContain("agent/first");
		});

		it("does not turn interactive bulk approval into an artifact-disposal receipt", () => {
			const config = JSON.parse(readFileSync(runtimeConfigPath(fixture.checkout), "utf8"));
			config.disposable_paths = [".cache"]; writeFileSync(runtimeConfigPath(fixture.checkout), JSON.stringify(config));
			writeFileSync(join(fixture.checkout, ".git/info/exclude"), ".cache/\n");
			mkdirSync(join(first, ".cache")); const artifact = join(first, ".cache", "tasks.sqlite"); writeFileSync(artifact, "retain this database");
			const result = runFixtureOnTerminal(fixture, ["node", cliScript, "finish", "--all", "--keep-branch"], "yes\n", "", { TERM: "xterm-256color", NO_COLOR: "1", TEST_PTY_ROWS: "80", TEST_PTY_COLUMNS: "240" });
			expect(result.status).toBe(0); expect(existsSync(first)).toBe(true); expect(readFileSync(artifact, "utf8")).toBe("retain this database");
			expect(existsSync(second)).toBe(false);
			const plan = result.output.slice(0, result.output.indexOf("[y/N]"));
			for (const word of ["Artifact", "Blocked"]) expect(plan).toContain(word);
			expect(plan).toMatch(/preview\s+receipt/);
			expect(result.output.split("[y/N]").length).toBe(2);
		});

		it("reviews interactive bulk assets before one approval and retains honest final outcomes", () => {
			const result = runFixtureOnTerminal(fixture, ["node", cliScript, "finish", "--all", "--keep-branch"], "yes\n", "", { TERM: "xterm-256color", NO_COLOR: "1", TEST_PTY_ROWS: "80", TEST_PTY_COLUMNS: "240" });
			expect(result.status).toBe(0); expect(result.output.split("[y/N]").length).toBe(2);
			expect(existsSync(first)).toBe(false); expect(existsSync(second)).toBe(false); expect(existsSync(dirty)).toBe(true);
			for (const slug of ["first", "second", "dirty"]) expect(git(fixture.checkout, "branch", "--list", `agent/${slug}`)).toContain(`agent/${slug}`);
			const plan = result.output.slice(0, result.output.indexOf("[y/N]"));
			for (const word of ["ASSET", "ACTION", "Would remove", "Would preserve", first, second, "dirty"]) expect(plan).toContain(word);
			expect(result.output).toContain("2 worktrees removed");
			expect(result.output.includes("STARTED")).toBe(false);
		});

		it("updates bulk resource outcomes on a short terminal without introducing a confirmation prompt", () => {
			const result = runFixtureOnTerminal(fixture, ["node", cliScript, "finish", "--all", "--keep-branch", "--yes", "--color=never"], "", "", { TERM: "xterm-256color", TEST_PTY_ROWS: "10", TEST_PTY_COLUMNS: "36" });
			expect(result.status).toBe(0); expect(result.answered).toBe(false);
			for (const word of ["Checking", "Removing", "Removed", "Refused", "first", "second", "dirty"]) expect(result.output).toContain(word);
			const moves = [...result.output.matchAll(/\u001b\[(\d+)A/g)].map((match) => Number(match[1]));
			expect(moves.length > 0).toBe(true); expect(moves.every((height) => height <= 8)).toBe(true);
			expect(existsSync(first)).toBe(false); expect(existsSync(second)).toBe(false); expect(existsSync(dirty)).toBe(true);
		});

		it("keeps native bulk partial failures uncertain, continues other targets and retains original diagnostics", () => {
			const bin = join(fixture.root, "bin"); mkdirSync(bin);
			const executable = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
			writeFileSync(join(bin, "git"), `#!/bin/sh\nif [ "$1" = worktree ] && [ "$2" = remove ] && [ "$3" = ${tomlString(first)} ]; then rm "$3/README.md"; printf 'bulk stdout evidence\\n'; printf 'bulk native removal failed\\n' >&2; exit 1; fi\nexec ${tomlString(executable)} "$@"\n`, { mode: 0o755 });
			const result = runCli(fixture.checkout, ["finish", "--all", "--keep-branch", "--yes"], { PATH: `${bin}:${process.env.PATH}`, NO_COLOR: "1" });
			expect(result.status).toBe(0);
			for (const word of ["Removed", "Uncertain", "Refused", "1 removed", "1 uncertain", "1 refused"]) expect(result.stdout).toContain(word);
			for (const word of ["bulk stdout evidence", "bulk native removal failed"]) expect(result.stderr).toContain(word);
			expect(existsSync(first)).toBe(true); expect(existsSync(join(first, "README.md"))).toBe(false);
			expect(existsSync(second)).toBe(false); expect(existsSync(dirty)).toBe(true);
			for (const slug of ["first", "second", "dirty"]) expect(git(fixture.checkout, "branch", "--list", `agent/${slug}`)).toContain(`agent/${slug}`);
		});

		it("reports confirmed bulk worktree removal separately from uncertain later branch cleanup", () => {
			const bin = join(fixture.root, "bin"); mkdirSync(bin);
			const executable = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
			writeFileSync(join(bin, "git"), `#!/bin/sh\nif [ "$1" = branch ] && [ "$2" = -D ] && [ "$3" = agent/first ]; then printf 'bulk branch deletion failed\\n' >&2; exit 1; fi\nexec ${tomlString(executable)} "$@"\n`, { mode: 0o755 });
			const result = runCli(fixture.checkout, ["finish", "--all", "--delete-branches", "--yes"], { PATH: `${bin}:${process.env.PATH}`, NO_COLOR: "1" });
			expect(result.status).toBe(0); expect(result.stdout).toContain("Worktree removed; cleanup pending");
			expect(result.stdout).toContain("1 branch deletion confirmed"); expect(result.stderr).toContain("bulk branch deletion failed");
			expect(existsSync(first)).toBe(false); expect(existsSync(second)).toBe(false); expect(existsSync(dirty)).toBe(true);
			expect(git(fixture.checkout, "branch", "--list", "agent/first")).toContain("agent/first");
			expect(git(fixture.checkout, "branch", "--list", "agent/second")).toBe("");
			expect(existsSync(sessionMetadataPath(fixture.checkout, "first"))).toBe(true);
		});

		it("supports explicit bulk apply colour and verbose flags without styling pipes with cursor movement", () => {
			const result = runCli(fixture.checkout, ["finish", "--all", "--keep-branch", "--yes", "--color=always", "--verbose"], { NO_COLOR: "1" });
			expect(result.status).toBe(0); expect(/\u001b\[[0-9;]*m/.test(result.stdout)).toBe(true);
			expect(/\u001b\[\d+A/.test(result.stdout)).toBe(false);
			expect(result.stdout).toContain(first); expect(result.stdout).toContain("2 removed");
		});

		it("shows bulk apply outcomes as plain state rows and counts without changing legacy approval or exit behaviour", () => {
			const result = runCli(fixture.checkout, ["finish", "--all", "--keep-branch", "--yes"], { NO_COLOR: "1" });
			expect(result.status).toBe(0);
			expect(existsSync(first)).toBe(false); expect(existsSync(second)).toBe(false); expect(existsSync(dirty)).toBe(true);
			for (const slug of ["first", "second", "dirty"]) expect(git(fixture.checkout, "branch", "--list", `agent/${slug}`)).toContain(`agent/${slug}`);
			for (const word of ["SESSION", "STATE", "Removed", "Refused", "2 removed", "1 refused"]) expect(result.stdout).toContain(word);
			expect(result.stderr).toContain("Working tree is not clean");
			expect((result.stdout + result.stderr).includes("\u001b")).toBe(false);
			expect(result.stderr.includes("STARTED")).toBe(false);
			expect(result.stderr.includes("COMPLETED")).toBe(false);
		});

		it("keeps bulk preview JSON/events unchanged while exposing colour and blocker details in human verbose output", () => {
			const json = runCli(fixture.checkout, ["finish", "--all", "--keep-branch", "--dry-run", "--json", "--color=always", "--verbose"]);
			expect(json.status).toBe(0); expect((json.stdout + json.stderr).includes("\u001b")).toBe(false);
			expect(Object.keys(JSON.parse(json.stdout)).sort().join(",")).toBe("basedOnLocalRefs,command,dryRun,mode,plans,skipped,version");
			expect(JSON.parse(json.stdout).plans.length).toBe(3);
			expect(json.stderr.trim().split("\n").map((line) => JSON.parse(line)).every((event) => event.type === "progress" && event.command === "finish")).toBe(true);
			const human = runCli(fixture.checkout, ["finish", "--all", "--keep-branch", "--dry-run", "--color=always", "--verbose"], { NO_COLOR: "1" });
			expect(human.status).toBe(0); expect(/\u001b\[[0-9;]*m/.test(human.stdout)).toBe(true);
			expect(/\u001b\[\d+A/.test(human.stdout)).toBe(false); expect(human.stdout).toContain(first);
			expect(human.stdout).toContain("Uncommitted changes"); expect(human.stderr).toContain("STARTED inspect-bulk-finish");
		});

		it("redacts human verbose bulk preview errors without altering JSON failure evidence", () => {
			const preload = join(fixture.root, "preview-error.mjs");
			writeFileSync(preload, `import fs from 'node:fs'; import {syncBuiltinESMExports} from 'node:module';
const original = fs.readFileSync; fs.readFileSync = (file, ...args) => { if (String(file).endsWith('/agent-session/sessions/first.json')) throw new Error('Native evidence https://demo:secret@example.invalid/path'); return original(file, ...args); }; syncBuiltinESMExports();`);
			const env = { NODE_OPTIONS: `--import=${preload}` }, args = ["finish", "--all", "--keep-branch", "--dry-run", "--verbose", "--color=never"];
			const human = runCli(fixture.checkout, args, env), json = runCli(fixture.checkout, [...args, "--json"], env);
			expect(human.status).toBe(0); expect(json.status).toBe(0);
			expect((human.stdout + human.stderr).includes("secret")).toBe(false);
			expect(human.stdout).toContain("Native evidence https://[redacted]@example.invalid/path");
			expect(JSON.parse(json.stdout).skipped[0]).toContain("https://demo:secret@example.invalid/path");
			expect(existsSync(first)).toBe(true);
		});

		it("keeps artifact-bearing bulk proposals preserved unless force is explicitly previewed", () => {
			const config = JSON.parse(readFileSync(runtimeConfigPath(fixture.checkout), "utf8"));
			config.disposable_paths = [".cache"]; writeFileSync(runtimeConfigPath(fixture.checkout), JSON.stringify(config));
			writeFileSync(join(fixture.checkout, ".git/info/exclude"), ".cache/\n");
			mkdirSync(join(first, ".cache")); const artifact = join(first, ".cache", "tasks.sqlite"); writeFileSync(artifact, "preserve database");
			const normal = runCli(fixture.checkout, ["finish", "--all", "--keep-branch", "--dry-run"]);
			expect(normal.status).toBe(0); expect(normal.stdout).toContain("Artifact approval required");
			expect(normal.stdout).toContain("1 proposed removal");
			const forced = runCli(fixture.checkout, ["finish", "--all", "--keep-branch", "--force", "--dry-run"]);
			expect(forced.status).toBe(0); expect(forced.stdout).toContain("Force proposal discards"); expect(forced.stdout).toContain("3 proposed removals");
			expect(readFileSync(artifact, "utf8")).toBe("preserve database");
			for (const target of [first, second, dirty]) expect(existsSync(target)).toBe(true);
		});

		it("shows bulk preview activity live on a narrow terminal without asking for approval", () => {
			const result = runFixtureOnTerminal(fixture, ["node", cliScript, "finish", "--all", "--keep-branch", "--dry-run", "--color=never"], "", "", { TERM: "xterm-256color", TEST_PTY_ROWS: "10", TEST_PTY_COLUMNS: "36" });
			expect(result.status).toBe(0); expect(result.answered).toBe(false);
			for (const word of ["Checking", "Would remove", "Would preserve", "Nothing changed", "first", "second", "dirty"]) expect(result.output).toContain(word);
			expect([...result.output.matchAll(/\u001b\[(\d+)A/g)].every((match) => Number(match[1]) <= 8)).toBe(true);
			for (const target of [first, second, dirty]) expect(existsSync(target)).toBe(true);
		});

		it("states activity blockers in bulk preview without reconciling operations or granting force", () => {
			const record = sessionMetadataPath(fixture.checkout, "first"), metadata = JSON.parse(readFileSync(record, "utf8"));
			metadata.activeOperations = [{ id: "preview-activity", pid: process.pid, hostname: hostname(), startedAt: metadata.createdAt }];
			writeFileSync(record, JSON.stringify(metadata)); const before = readFileSync(record, "utf8");
			const result = runCli(fixture.checkout, ["finish", "--all", "--keep-branch", "--dry-run"]);
			expect(result.status).toBe(0); expect(result.stdout).toContain("Activity blocks cleanup"); expect(result.stdout).toContain("Would preserve");
			expect(result.stdout).toContain("1 proposed removal"); expect(result.stdout.includes("Force proposal")).toBe(false);
			expect(readFileSync(record, "utf8")).toBe(before); expect(existsSync(first)).toBe(true);
		});

		it("preserves conflicting bulk preview bindings even with an explicit force proposal", () => {
			git(first, "switch", "-c", "feat/borrowed-preview");
			const result = runCli(fixture.checkout, ["finish", "--all", "--keep-branch", "--force", "--dry-run"]);
			expect(result.status).toBe(0); expect(result.stdout).toContain("Would preserve"); expect(result.stdout).toContain("Binding needs inspection");
			expect(existsSync(first)).toBe(true); expect(git(first, "branch", "--show-current")).toBe("feat/borrowed-preview");
		});

		it("shows repository-wide cleanup preview as a read-only proposal table without phase logs", () => {
			const records = ["first", "second", "dirty"].map((slug) => [slug, readFileSync(sessionMetadataPath(fixture.checkout, slug), "utf8")]);
			const refs = git(fixture.checkout, "for-each-ref", "--format=%(refname):%(objectname)");
			const result = runCli(fixture.checkout, ["finish", "--all", "--keep-branch", "--dry-run"], { NO_COLOR: "1" });
			expect(result.status).toBe(0);
			for (const target of [first, second, dirty]) expect(existsSync(target)).toBe(true);
			for (const [slug, content] of records) expect(readFileSync(sessionMetadataPath(fixture.checkout, slug), "utf8")).toBe(content);
			expect(git(fixture.checkout, "for-each-ref", "--format=%(refname):%(objectname)")).toBe(refs);
			for (const word of ["SESSION", "PLAN", "first", "second", "dirty", "Would remove", "Would preserve", "Uncommitted changes", "Nothing changed"]) expect(result.stdout).toContain(word);
			expect((result.stdout + result.stderr).includes("\u001b")).toBe(false);
			expect(result.stderr.includes("STARTED")).toBe(false); expect(result.stderr.includes("COMPLETED")).toBe(false);
		});

		it("previews bulk cleanup and protects the invoking worktree without mutation", () => {
			const preview = runCli(fixture.checkout, [
				"finish",
				"--all",
				"--dry-run",
				"--json",
			]);
			expect(preview.status).toBe(0);
			expect(
				(JSON.parse(preview.stdout) as { plans: unknown[] }).plans.length,
			).toBe(3);
			expect(existsSync(first)).toBe(true);
			expect(existsSync(second)).toBe(true);
			expect(existsSync(dirty)).toBe(true);

			const protectedPreview = runCli(first, ["finish", "--all", "--dry-run"]);
			expect(protectedPreview.status).toBe(0);
			expect(protectedPreview.stderr.includes("SKIPPED")).toBe(false);
			expect(protectedPreview.stderr.includes("FAILED")).toBe(false);
			expect(protectedPreview.stdout).toContain("Current worktree");
			expect(protectedPreview.stdout).toContain("Would preserve");
			const details = runCli(first, ["finish", "--all", "--dry-run", "--verbose", "--color=never"]);
			expect(details.stdout).toContain("Cannot remove the worktree containing the current shell");
		});

		it("finishes all safe sessions while skipping dirty work", () => {
			const result = runCli(fixture.checkout, ["finish", "--all", "--delete-branches", "--yes"]);

			expect(result.status).toBe(0);
			expect(result.stdout).toContain("2 removed"); expect(result.stdout).toContain("1 refused");
			expect(result.stderr).toContain("Working tree is not clean");
			expect(existsSync(first)).toBe(false);
			expect(existsSync(second)).toBe(false);
			expect(existsSync(dirty)).toBe(true);

			const forced = runCli(fixture.checkout, [
				"finish",
				"--all",
				"--force",
				"--delete-branches",
				"--yes",
			]);
			expect(forced.status).toBe(0);
			expect(forced.stdout).toContain("1 removed"); expect(forced.stdout).toContain("0 refused");
			expect(existsSync(dirty)).toBe(false);
		});
	});

	it("finishes a merged session after its remote branch is deleted", () => {
		const fixture = createRepositoryFixture();
		try {
			const { worktree } = startManagedSession(fixture);
			commitSessionWork(worktree);
			git(worktree, "push", "-u", "origin", "HEAD");
			mergeSessionAndDeleteRemoteBranch(fixture);

			const result = runCli(fixture.checkout, [
				"git-hygiene",
				"finish",
				"--delete-branches",
				"--yes",
			]);

			expect(result.status).toBe(0);
			expect(result.stdout).toContain("1 branch deleted");
			expect(result.stdout.includes("Merged into:")).toBe(false);
			expect(existsSync(worktree)).toBe(false);
			expect(
				existsSync(sessionMetadataPath(fixture.checkout, "git-hygiene")),
			).toBe(false);
			expect(
				git(fixture.checkout, "branch", "--list", "agent/git-hygiene"),
			).toBe("");
		} finally {
			rmSync(fixture.root, { recursive: true, force: true });
		}
	});

	describe("gone-upstream cleanup", () => {
		let fixture: ReturnType<typeof createRepositoryFixture>;
		let worktree: string;
		let active: string;
		beforeAll(() => {
			fixture = createRepositoryFixture();
		});
		beforeAll(() => {
			worktree = startManagedSession(fixture).worktree;
			commitSessionWork(worktree);
			git(worktree, "push", "-u", "origin", "HEAD");
		});
		beforeAll(() => {
			active = startManagedSession(fixture, "active").worktree;
			commitSessionWork(active);
			git(active, "push", "-u", "origin", "HEAD");
		});
		beforeAll(() => {
			mergeSessionAndDeleteRemoteBranch(fixture);
		});
		afterAll(() => {
			rmSync(fixture.root, { recursive: true, force: true });
		});

		it("finishes all sessions whose upstream branches are gone", () => {
			const result = runCli(fixture.checkout, ["finish", "--gone", "--delete-branches", "--yes"]);

			expect(result.status).toBe(0);
			expect(result.stdout).toContain("1 removed"); expect(result.stdout).toContain("0 refused");
			expect(existsSync(worktree)).toBe(false);
			expect(existsSync(active)).toBe(true);
		});
	});

	it("finishes a pushed branch without requiring the latest default", () => {
		const fixture = createRepositoryFixture();
		try {
			const { worktree } = startManagedSession(fixture);
			commitSessionWork(worktree);
			git(worktree, "push", "-u", "origin", "HEAD");
			advanceRemoteDefault(fixture);

			const result = runCli(fixture.checkout, [
				"git-hygiene",
				"finish",
				"--delete-branches",
				"--yes",
			]);

			expect(result.status).toBe(0);
			expect(result.stdout).toContain("1 branch deleted");
			expect(git(fixture.remote, "rev-parse", "--verify", "refs/heads/agent/git-hygiene")).not.toBe("");
			expect(existsSync(worktree)).toBe(false);
		} finally {
			rmSync(fixture.root, { recursive: true, force: true });
		}
	});

	it("removes every published branch created in the managed worktree", () => {
		const fixture = createRepositoryFixture();
		try {
			const { worktree } = startManagedSession(fixture);
			commitSessionWork(worktree);
			git(worktree, "push", "-u", "origin", "HEAD");
			createOwnedBranch(worktree, "feat/first-slice");
			git(worktree, "push", "-u", "origin", "HEAD");

			createOwnedBranch(worktree, "fix/second-slice");
			commitSessionWork(worktree, "second slice\n");
			git(worktree, "push", "-u", "origin", "HEAD");

			const preview = runCli(fixture.checkout, [
				"git-hygiene",
				"finish",
				"--dry-run",
				"--json",
			]);
			expect(preview.status).toBe(0);
			const previewPayload = JSON.parse(preview.stdout) as {
				plan: { currentBranch: string; ownedBranches: string[] };
			};
			expect(previewPayload.plan.currentBranch).toBe("fix/second-slice");
			expect(previewPayload.plan.ownedBranches.join(",")).toBe(
				"agent/git-hygiene,feat/first-slice,fix/second-slice",
			);

			const result = runCli(fixture.checkout, [
				"git-hygiene",
				"finish",
				"--delete-branches",
				"--yes",
			]);

			expect(result.status).toBe(0);
			expect(result.stdout).toContain("Session finished locally");
			expect(result.stdout).toContain("3 branches deleted");
			expect(existsSync(worktree)).toBe(false);
			expect(
				git(fixture.checkout, "branch", "--list", "feat/first-slice"),
			).toBe("");
			expect(
				git(fixture.checkout, "branch", "--list", "fix/second-slice"),
			).toBe("");
			expect(
				git(
					fixture.checkout,
					"branch",
					"--remotes",
					"--list",
					"origin/feat/first-slice",
				),
			).toContain("origin/feat/first-slice");
			expect(
				git(
					fixture.checkout,
					"branch",
					"--remotes",
					"--list",
					"origin/fix/second-slice",
				),
			).toContain("origin/fix/second-slice");
		} finally {
			rmSync(fixture.root, { recursive: true, force: true });
		}
	});

	describe("pre-existing branch ownership", () => {
		let fixture: ReturnType<typeof createRepositoryFixture>;
		beforeAll(() => {
			fixture = createRepositoryFixture();
		});
		beforeAll(() => {
			git(fixture.checkout, "branch", "feat/pre-existing");
			const { worktree } = startManagedSession(fixture);
			commitSessionWork(worktree);
			git(worktree, "push", "-u", "origin", "HEAD");
			git(worktree, "switch", "feat/pre-existing");
			git(worktree, "switch", "agent/git-hygiene");
		});
		afterAll(() => {
			rmSync(fixture.root, { recursive: true, force: true });
		});

		it("preserves a pre-existing branch that was only checked out in the worktree", () => {
			const result = runCli(fixture.checkout, [
				"git-hygiene",
				"finish",
				"--delete-branches",
				"--yes",
			]);

			expect(result.status).toBe(0);
			expect(
				git(fixture.checkout, "branch", "--list", "agent/git-hygiene"),
			).toBe("");
			expect(
				git(fixture.checkout, "branch", "--list", "feat/pre-existing"),
			).toContain("feat/pre-existing");
		});
	});

	describe("unpublished branch ownership", () => {
		let fixture: ReturnType<typeof createRepositoryFixture>;
		let worktree: string;
		beforeAll(() => {
			fixture = createRepositoryFixture();
		});
		beforeAll(() => {
			worktree = startManagedSession(fixture).worktree;
			commitSessionWork(worktree);
			git(worktree, "push", "-u", "origin", "HEAD");
			createOwnedBranch(worktree, "fix/unpublished");
			git(worktree, "branch", "--set-upstream-to=origin/master", "fix/unpublished");
			commitSessionWork(worktree, "unpublished\n");
		});
		afterAll(() => {
			rmSync(fixture.root, { recursive: true, force: true });
		});

		it("rejects cleanup when any session-created branch has unpublished work", () => {
			const result = runCli(fixture.checkout, [
				"git-hygiene",
				"finish",
				"--delete-branches",
				"--yes",
			]);

			expect(result.status).toBe(1);
			expect(result.stderr).toContain("fix/unpublished");
			expect(result.stderr).toContain("has unpushed commits");
			expect(existsSync(worktree)).toBe(true);
			expect(
				git(fixture.checkout, "branch", "--list", "agent/git-hygiene"),
			).toContain("agent/git-hygiene");
			expect(
				git(fixture.checkout, "branch", "--list", "fix/unpublished"),
			).toContain("fix/unpublished");
		});
	});

	describe("forced branch ownership cleanup", () => {
		let fixture: ReturnType<typeof createRepositoryFixture>;
		let worktree: string;
		beforeAll(() => {
			fixture = createRepositoryFixture();
		});
		beforeAll(() => {
			worktree = startManagedSession(fixture).worktree;
			commitSessionWork(worktree);
			createOwnedBranch(worktree, "feat/unpublished-first");
			createOwnedBranch(worktree, "fix/unpublished-second");
			commitSessionWork(worktree, "unpublished second\n");
		});
		afterAll(() => {
			rmSync(fixture.root, { recursive: true, force: true });
		});

		it("force-removes every session-created branch with unpublished work", () => {
			const result = runCli(fixture.checkout, [
				"git-hygiene",
				"finish",
				"--force",
				"--delete-branches",
				"--yes",
			]);

			expect(result.status).toBe(0);
			expect(result.stdout).toContain("3 branches deleted");
			expect(existsSync(worktree)).toBe(false);
			expect(
				git(fixture.checkout, "branch", "--list", "feat/unpublished-first"),
			).toBe("");
			expect(
				git(fixture.checkout, "branch", "--list", "fix/unpublished-second"),
			).toBe("");
		});
	});

	it("keep-branch preserves every session-created branch", () => {
		const fixture = createRepositoryFixture();
		try {
			const { worktree } = startManagedSession(fixture);
			createOwnedBranch(worktree, "feat/preserved-first");
			createOwnedBranch(worktree, "fix/preserved-second");

			const result = runCli(fixture.checkout, [
				"git-hygiene",
				"finish",
				"--keep-branch",
				"--yes",
			]);

			expect(result.status).toBe(0);
			expect(result.stdout).toContain("3 branches preserved");
			for (const branch of ["agent/git-hygiene", "feat/preserved-first", "fix/preserved-second"]) expect(result.stdout).toContain(branch);
			expect(existsSync(worktree)).toBe(false);
			expect(
				git(fixture.checkout, "branch", "--list", "feat/preserved-first"),
			).toContain("feat/preserved-first");
			expect(
				git(fixture.checkout, "branch", "--list", "fix/preserved-second"),
			).toContain("fix/preserved-second");
		} finally {
			rmSync(fixture.root, { recursive: true, force: true });
		}
	});

	it("removes only local assets for handoff-ready work", () => {
		const fixture = createRepositoryFixture();
		try {
			const { worktree } = startManagedSession(fixture);
			commitSessionWork(worktree);
			git(worktree, "push", "-u", "origin", "HEAD");

			const unconfirmed = runCli(fixture.checkout, ["git-hygiene", "finish"]);
			expect(unconfirmed.status).toBe(1);
			expect(unconfirmed.stderr).toContain("Confirmation required");
			expect(existsSync(worktree)).toBe(true);

			const result = runCli(fixture.checkout, [
				"git-hygiene",
				"finish",
				"--delete-branches",
				"--yes",
			]);

			expect(result.status).toBe(0);
			expect(result.stdout).toContain("Session finished locally");
			expect(existsSync(worktree)).toBe(false);
			expect(
				existsSync(sessionMetadataPath(fixture.checkout, "git-hygiene")),
			).toBe(false);
			expect(
				git(fixture.checkout, "branch", "--list", "agent/git-hygiene"),
			).toBe("");
			expect(
				git(
					fixture.checkout,
					"branch",
					"--remotes",
					"--list",
					"origin/agent/git-hygiene",
				),
			).toContain("origin/agent/git-hygiene");
			expect(existsSync(resolve("scripts/agent-finish"))).toBe(false);
		} finally {
			rmSync(fixture.root, { recursive: true, force: true });
		}
	});
});

describe("remaining command presentation", () => {
	function setup() {
		const fixture = createRepositoryFixture();
		const agent = join(fixture.root, "agent");
		writeFileSync(agent, "#!/bin/sh\nprintf 'child stdout\\n'\nprintf '\\033[35mchild stderr\\033[0m\\n' >&2\nexit 7\n", { mode: 0o755 });
		writeConfig(fixture.checkout, agent);
		return { ...fixture, session: prepareFinishSession(fixture, "human") };
	}

	it("uses shared state summaries and presentation flags across metadata commands without changing JSON or protocols", () => {
		const fixture = setup();
		try {
			const legacy = prepareFinishSession(fixture, "legacy");
			writeFileSync(sessionMetadataPath(fixture.checkout, "legacy"), JSON.stringify({
				...legacy, version: 1, sessionId: undefined, parentSessionId: undefined, branches: undefined,
			}));
			git(fixture.checkout, "worktree", "add", "-b", "agent/recover", join(fixture.worktrees, "recover"));
			for (const args of [
				["uncreated", "create", "--dry-run"],
				["human", "branch", "create", "feat/presentation"],
				["legacy", "ownership", "--root", "--dry-run"],
				["human", "activity", "reconcile", "--dry-run"],
				["recover", "repair"],
			]) {
				const result = runCli(fixture.checkout, [...args, "--color=always", "--verbose"], { NO_COLOR: "1" });
				if (result.status !== 0) throw new Error(`${args.join(" ")}: ${result.stderr}`);
				expect(result.stdout).toContain("STATE"); expect(/\u001b\[[0-9;]*m/.test(result.stdout)).toBe(true);
				expect(/\u001b\[\d+A/.test(result.stdout + result.stderr)).toBe(false);
				expect(result.stdout.includes("ownership-v1.")).toBe(false);
				if (args.includes("--dry-run")) expect(result.stdout).toContain("Nothing changed");
			}
			for (const args of [["human", "branch", "create", "feat/protocol"], ["legacy", "ownership", "--root", "--dry-run"], ["human", "activity", "reconcile", "--dry-run"]]) {
				const result = runCli(fixture.checkout, [...args, "--json", "--color=always", "--verbose"]);
				expect(result.status).toBe(0); expect(JSON.parse(result.stdout).version).toBe(1); expect(result.stderr).toBe("");
				expect((result.stdout + result.stderr).includes("\u001b")).toBe(false);
			}
			for (const command of ["branch", "ownership", "activity", "repair", "launch", "resume", "global-finish"]) expect(runCli(fixture.checkout, ["__complete", `options:${command}`]).stdout).toContain("--verbose");
			const touch = runCli(fixture.checkout, ["human", "activity", "touch"]);
			expect(touch.status).toBe(0); expect(touch.stdout + touch.stderr).toBe("");
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("redacts human-owned argument errors while keeping protected JSON diagnostics original", () => {
		const fixture = createRepositoryFixture();
		try {
			const option = "--bad=https://demo:secret@example.invalid/path";
			const human = runCli(fixture.checkout, ["human", "launch", option]);
			expect(human.status).toBe(64); expect(human.stderr.includes("secret")).toBe(false); expect(human.stderr).toContain("https://[redacted]@example.invalid/path");
			const json = runCli(fixture.checkout, ["fresh", "create", option, "--json"]);
			expect(json.status).toBe(64); expect(json.stderr).toContain(option);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("retains native preparation failure evidence while leaving child streams and credentials untouched at their boundary", () => {
		const fixture = setup();
		try {
			const bin = join(fixture.root, "bin"); mkdirSync(bin);
			const executable = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
			writeFileSync(join(bin, "git"), `#!/bin/sh\nif [ "$1" = fetch ]; then printf 'fixture native fetch stdout\\n'; printf 'fatal: fixture denied https://demo:secret@example.invalid/path\\n' >&2; exit 1; fi\nexec ${tomlString(executable)} "$@"\n`, { mode: 0o755 });
			const result = runCli(fixture.checkout, ["human", "launch", "--color=never"], { PATH: `${bin}:${process.env.PATH}` });
			expect(result.status).toBe(1); expect(result.stderr).toContain("fixture native fetch stdout");
			expect(result.stderr).toContain("fatal: fixture denied https://[redacted]@example.invalid/path");
			expect((result.stdout + result.stderr).includes("secret")).toBe(false); expect(result.stdout.includes("child stdout")).toBe(false);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("keeps created-but-unrecorded branch evidence uncertain rather than claiming no changes", () => {
		const fixture = setup();
		try {
			const preload = join(fixture.root, "record-error.mjs");
			writeFileSync(preload, `import fs from 'node:fs'; import {syncBuiltinESMExports} from 'node:module';
const original = fs.renameSync; fs.renameSync = (from, to) => { if (String(to).endsWith('/agent-session/sessions/human.json')) throw new Error('fixture metadata EIO'); return original(from, to); }; syncBuiltinESMExports();`);
			const result = runCli(fixture.checkout, ["human", "branch", "create", "feat/unclaimed", "--color=never"], { NODE_OPTIONS: `--import=${preload}` });
			expect(result.status).toBe(1); expect(result.stderr).toContain("was created but ownership recording failed; preserved as unclaimed");
			expect(result.stderr).toContain("fixture metadata EIO"); expect(result.stdout.includes("Created")).toBe(false);
			expect(git(fixture.checkout, "branch", "--list", "feat/unclaimed")).toContain("feat/unclaimed");
			expect(JSON.parse(readFileSync(sessionMetadataPath(fixture.checkout, "human"), "utf8")).branches.some((branch: {name: string}) => branch.name === "feat/unclaimed")).toBe(false);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("keeps launch and resume handoffs compact without changing child streams or exit status", () => {
		const fixture = setup();
		try {
			for (const command of ["launch", "resume"]) {
				const result = runCli(fixture.checkout, ["human", command, "--color=never"]);
				expect(result.status).toBe(7); expect(result.stdout).toContain("child stdout\n"); expect(result.stderr).toContain("\u001b[35mchild stderr\u001b[0m\n");
				expect((result.stderr.match(/Launching/g) ?? []).length).toBe(1);
				expect(result.stderr.includes("STARTED")).toBe(false); expect(existsSync(fixture.session.worktreePath)).toBe(true);
			}
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});

	it("shows read-only historical assets as proposals without inferring ownership or changing refs", () => {
		const fixture = setup();
		try {
			git(fixture.session.worktreePath, "switch", "-c", "feat/reviewed-history");
			const refs = git(fixture.checkout, "for-each-ref", "--format=%(refname):%(objectname)");
			const args = ["human", "finish", "--branches", "--dry-run", "--delete-branches"];
			const human = runCli(fixture.checkout, [...args, "--color=never"]), json = runCli(fixture.checkout, [...args, "--json"]);
			expect(human.status).toBe(0);
			for (const text of ["Reviewed branch", "Would delete", "feat/reviewed-history", "does not establish ownership", "Nothing changed"]) expect(human.stdout).toContain(text);
			expect(human.stderr.includes("STARTED")).toBe(false); expect(JSON.parse(json.stdout).mode).toBe("worktree-branches");
			expect(git(fixture.checkout, "for-each-ref", "--format=%(refname):%(objectname)")).toBe(refs); expect(existsSync(fixture.session.worktreePath)).toBe(true);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});
});

describe("agent-session diagnostics and completions", () => {
	it("suggests corrections for unknown commands and options", () => {
		const unknownCommand = runCli(resolve("."), ["example", "finnish"]);
		expect(unknownCommand.status).toBe(64);
		expect(unknownCommand.stderr).toContain(
			"Unknown command 'finnish'. Did you mean 'finish'?",
		);

		const unknownOption = runCli(resolve("."), [
			"example",
			"finish",
			"--froce",
		]);
		expect(unknownOption.status).toBe(64);
		expect(unknownOption.stderr).toContain(
			"Unknown option '--froce' for 'finish'. Did you mean '--force'?",
		);
	});

	it("explains missing and conflicting finish selectors", () => {
		const missingSlug = runCli(resolve("."), ["create"]);
		expect(missingSlug.status).toBe(64);
		expect(missingSlug.stderr).toContain("Missing <task-slug> for 'create'.");

		const conflicting = runCli(resolve("."), ["example", "finish", "--gone"]);
		expect(conflicting.status).toBe(64);
		expect(conflicting.stderr).toContain(
			"Choose a finish selector: <task-slug> [--all], --all, or --gone.",
		);
	});

	it("completes a Zsh command on the first Tab invocation", () => {
		const completion = runCli(resolve("."), ["completion", "zsh"]);
		expect(completion.status).toBe(0);
		const completionDirectory = mkdtempSync(
			join(tmpdir(), "agent-session-zsh-completion-"),
		);
		try {
			writeFileSync(
				join(completionDirectory, "_agent_session"),
				completion.stdout,
			);
			const invocation = spawnSync(
				"zsh",
				[
					"-f",
					"-c",
					`fpath=("$COMPLETION_DIR" $fpath)
autoload -Uz compinit
compinit -D -i
_describe() { print -r -- "$1"; }
words=(agent-session "")
CURRENT=2
"\${_comps[agent-session]}"`,
				],
				{
					encoding: "utf8",
					env: { ...process.env, COMPLETION_DIR: completionDirectory },
				},
			);

			expect(invocation.status).toBe(0);
			expect(invocation.stdout).toBe("session or command\n");
		} finally {
			rmSync(completionDirectory, { recursive: true, force: true });
		}
	});

	it("exposes as as the same CLI with shell completions", () => {
		const alias = spawnSync("as", ["completion", "zsh"], {
			encoding: "utf8",
		});
		expect(alias.status).toBe(0);
		expect(alias.stdout).toContain("#compdef agent-session as");
		const direct = spawnSync("agent-session", [], { encoding: "utf8" });
		const short = spawnSync("as", [], { encoding: "utf8" });
		expect(short.status).toBe(direct.status);
		expect(short.stdout).toBe(direct.stdout);
		const candidates = spawnSync("as", ["__complete", "finish"], {
			encoding: "utf8",
		});
		expect(candidates.status).toBe(0);
		const zsh = spawnSync(
			"zsh",
			[
				"-f",
				"-c",
				`fpath=("$AGENT_SESSION_COMPLETION_ROOT/zsh/site-functions" $fpath)
	autoload -Uz compinit
	compinit -D -i
	[[ \${_comps[as]} == _agent_session && \${_comps[agent-session]} == _agent_session ]]`,
			],
			{
				encoding: "utf8",
			},
		);
		expect(zsh.status).toBe(0);
	});

	it("loads installed Bash and Fish completions for both command names", () => {
		const bash = spawnSync("bash", ["--noprofile", "--norc", "-c", `
source "$AGENT_SESSION_COMPLETION_ROOT/bash-completion/completions/as"
complete -p agent-session as
COMP_WORDS=(as lis); COMP_CWORD=1; _agent_session
[[ " \${COMPREPLY[*]} " == *" list "* ]] || exit 1
COMP_WORDS=(as list --ins); COMP_CWORD=2; _agent_session
[[ " \${COMPREPLY[*]} " == *" --inspect "* ]]
`], { encoding: "utf8" });
		expect(bash.status).toBe(0);
		const fish = spawnSync("fish", ["--no-config", "-c", `
source "$AGENT_SESSION_COMPLETION_ROOT/fish/vendor_completions.d/agent-session.fish"
source "$AGENT_SESSION_COMPLETION_ROOT/fish/vendor_completions.d/as.fish"
complete -C 'as lis'
complete -C 'agent-session lis'
complete -C 'as list --ins'
`], { encoding: "utf8" });
		expect(fish.status).toBe(0);
		expect(fish.stdout).toContain("list");
		expect(fish.stdout).toContain("--inspect");
	});

	it("generates Bash, Zsh, and Fish completion scripts", () => {
		const bash = runCli(resolve("."), ["completion", "bash"]);
		expect(bash.status).toBe(0);
		expect(bash.stdout).toContain(
			"complete -F _agent_session agent-session as",
		);

		const zsh = runCli(resolve("."), ["completion", "zsh"]);
		expect(zsh.status).toBe(0);
		expect(zsh.stdout).toContain("#compdef agent-session as");

		const fish = runCli(resolve("."), ["completion", "fish"]);
		expect(fish.status).toBe(0);
		expect(fish.stdout).toContain("complete -c agent-session");

		const fixture = createRepositoryFixture();
		try {
			startManagedSession(fixture);
			const candidates = runCli(fixture.checkout, ["__complete", "finish"]);
			expect(candidates.status).toBe(0);
			expect(candidates.stdout).toContain("git-hygiene");
		} finally {
			rmSync(fixture.root, { recursive: true, force: true });
		}
	});
});

describe("agent-session hardening", () => {
	it("rejects a dirty primary checkout before creating Git state", () => {
		const fixture = createRepositoryFixture();
		try {
			const fakeAgent = createFakeAgent(
				fixture.root,
				join(fixture.root, "agent-cwd"),
			);
			writeConfig(fixture.checkout, fakeAgent);
			writeFileSync(join(fixture.checkout, "user-work.txt"), "do not touch\n");

			const result = runCli(fixture.checkout, ["dirty-primary", "start"]);

			expect(result.status).toBe(1);
			expect(result.stderr).toContain("Primary checkout must be clean");
			expect(
				git(fixture.checkout, "branch", "--list", "agent/dirty-primary"),
			).toBe("");
		} finally {
			rmSync(fixture.root, { recursive: true, force: true });
		}
	});

	it("rolls back assets when worktree preparation fails", () => {
		const fixture = createRepositoryFixture();
		try {
			const fakeAgent = createFakeAgent(
				fixture.root,
				join(fixture.root, "agent-cwd"),
			);
			writeConfig(fixture.checkout, fakeAgent, ["false"]);

			const result = runCli(fixture.checkout, ["setup-failure", "start"]);
			const worktree = join(fixture.worktrees, "setup-failure");

			expect(result.status).toBe(1);
			expect(result.stderr).toContain("Worktree preparation failed");
			expect(existsSync(worktree)).toBe(false);
			expect(
				git(fixture.checkout, "branch", "--list", "agent/setup-failure"),
			).toBe("");
			expect(
				existsSync(sessionMetadataPath(fixture.checkout, "setup-failure")),
			).toBe(false);
		} finally {
			rmSync(fixture.root, { recursive: true, force: true });
		}
	});

	it("keeps a managed session when the configured agent fails to launch", () => {
		const fixture = createRepositoryFixture();
		try {
			const failingAgent = join(fixture.root, "failing-agent");
			writeFileSync(failingAgent, "#!/usr/bin/env bash\nexit 23\n");
			chmodSync(failingAgent, 0o755);
			writeConfig(fixture.checkout, failingAgent);

			const started = runCli(fixture.checkout, ["agent-failure", "start"]);
			expect(started.status).toBe(23);
			expect(started.stderr).toContain("remains available to resume");
			expect(
				existsSync(sessionMetadataPath(fixture.checkout, "agent-failure")),
			).toBe(true);

			const status = runCli(fixture.checkout, [
				"agent-failure",
				"list", "--inspect",
				"--json",
			]);
			expect(status.status).toBe(0);
			expect(status.stdout).toContain('"slug":"agent-failure"');
		} finally {
			rmSync(fixture.root, { recursive: true, force: true });
		}
	});

	it("refuses unmanaged branch collisions", () => {
		const fixture = createRepositoryFixture();
		try {
			const fakeAgent = createFakeAgent(
				fixture.root,
				join(fixture.root, "agent-cwd"),
			);
			writeConfig(fixture.checkout, fakeAgent);
			git(fixture.checkout, "branch", "agent/collision");

			const result = runCli(fixture.checkout, ["collision", "start"]);

			expect(result.status).toBe(1);
			expect(result.stderr).toContain("Refusing to modify unmanaged assets");
			expect(existsSync(join(fixture.worktrees, "collision"))).toBe(false);
		} finally {
			rmSync(fixture.root, { recursive: true, force: true });
		}
	});

	it("reports unsafe metadata as broken and refuses cleanup", () => {
		const fixture = createRepositoryFixture();
		try {
			startManagedSession(fixture);
			const metadataPath = sessionMetadataPath(fixture.checkout, "git-hygiene");
			const metadata = JSON.parse(readFileSync(metadataPath, "utf8")) as {
				branch: string;
				worktreePath: string;
			};
			metadata.branch = "master";
			metadata.worktreePath = realpathSync(fixture.checkout);
			writeFileSync(metadataPath, `${JSON.stringify(metadata)}\n`);

			const status = runCli(fixture.checkout, ["list", "--inspect", "--json"]);
			expect(status.status).toBe(0);
			expect(status.stdout).toContain('"state":"broken"');

			const finish = runCli(fixture.checkout, [
				"git-hygiene",
				"finish",
				"--delete-branches",
				"--yes",
			]);
			expect(finish.status).toBe(1);
			expect(finish.stderr).toContain("Unsafe session metadata");

			const forced = runCli(fixture.checkout, [
				"git-hygiene",
				"finish",
				"--force",
				"--delete-branches",
				"--yes",
			]);
			expect(forced.status).toBe(1);
			expect(forced.stderr).toContain("Unsafe session metadata");
			expect(existsSync(fixture.checkout)).toBe(true);
			expect(git(fixture.checkout, "branch", "--show-current")).toBe("master");
		} finally {
			rmSync(fixture.root, { recursive: true, force: true });
		}
	});

	it("reports an active lifecycle operation and blocks a competing start", () => {
		const fixture = createRepositoryFixture();
		try {
			const fakeAgent = createFakeAgent(
				fixture.root,
				join(fixture.root, "agent-cwd"),
			);
			writeConfig(fixture.checkout, fakeAgent);
			const lockDirectory = join(
				fixture.checkout,
				".git",
				"agent-session",
				"operation.lock",
			);
			mkdirSync(lockDirectory, { recursive: true });
			writeFileSync(
				join(lockDirectory, "owner.json"),
				`${JSON.stringify({ pid: process.pid, command: "resume", createdAt: new Date().toISOString() })}\n`,
			);

			const status = runCli(fixture.checkout, ["list", "--inspect", "--json"]);
			expect(status.status).toBe(0);
			expect(status.stdout).toContain('"command":"resume"');

			const started = runCli(fixture.checkout, ["collision", "start"]);
			expect(started.status).toBe(1);
			expect(started.stderr).toContain(
				"Another agent-session operation is active",
			);
			expect(git(fixture.checkout, "branch", "--list", "agent/collision")).toBe(
				"",
			);

			writeFileSync(
				join(lockDirectory, "owner.json"),
				`${JSON.stringify({ pid: 2_147_483_647, command: "stale", createdAt: new Date(0).toISOString() })}\n`,
			);
			const recovered = runCli(fixture.checkout, ["recovered", "start"]);
			expect(recovered.status).toBe(0);
			expect(existsSync(lockDirectory)).toBe(false);
		} finally {
			rmSync(fixture.root, { recursive: true, force: true });
		}
	});
});
