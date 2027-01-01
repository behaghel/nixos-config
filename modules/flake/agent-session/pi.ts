import { createHash } from "node:crypto";
import { accessSync, constants, mkdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { personalPeer } from "./preferences.ts";
import { homedir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { commonGitDirectory } from "./git.ts";
import type { AgentSessionConfig, LaunchOptions, SessionMetadata } from "./types.ts";

// Pi's persisted trust decision is inherited from the nearest canonical parent.
// A prompt during Pi startup would be too late to authorize launch arguments.
function trustedWorktree(path: string): boolean {
	const agent = process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi/agent");
	try {
		const store = JSON.parse(readFileSync(join(agent, "trust.json"), "utf8").replace(/^\uFEFF/, ""));
		if (!store || typeof store !== "object" || Array.isArray(store) ||
			Object.values(store).some(value => value !== null && typeof value !== "boolean")) return false;
		let current = realpathSync(path);
		while (true) {
			if (typeof store[current] === "boolean") return store[current];
			const parent = dirname(current);
			if (parent === current) return false;
			current = parent;
		}
	} catch { return false; }
}

function remoteExtension(): string | undefined {
	const pkg = join(homedir(), ".pi/remote-pi-local/agent/npm/node_modules/remote-pi");
	try {
		const manifest = JSON.parse(readFileSync(join(pkg, "package.json"), "utf8"));
		const entry = join(pkg, "dist/index.js");
		if (manifest.name === "remote-pi" && manifest.version === "0.7.0" && statSync(entry).isFile()) return entry;
	} catch { /* Missing or incomplete personal installation. */ }
}

function peerChoice(config: AgentSessionConfig, session: SessionMetadata, options: LaunchOptions) {
	const legacy = process.env.AGENT_SESSION_PI_PEERS;
	if (options.noPeer || (legacy === "0" && !options.peerGroup)) return { enabled: false, source: "invocation" };
	if (options.peerGroup) return { enabled: true, source: "invocation", group: options.peerGroup };
	if (session.peerGroup) return { enabled: true, source: "session", group: session.peerGroup };
	const personal = personalPeer();
	if (personal === "never") return { enabled: false, source: "personal restriction" };
	if (config.peer?.enable != null) return { enabled: config.peer.enable, source: "repository" };
	if (personal) return { enabled: personal === "on", source: "personal" };
	if (legacy === "1") return { enabled: true, source: "environment", legacy: true };
	return { enabled: false, source: "built-in" };
}

function hasPersonalLauncher(cwd: string) {
	return (process.env.PATH ?? "").split(delimiter).some(dir => {
		const path = resolve(cwd, dir, "pi-peers");
		try { accessSync(path, constants.X_OK); return statSync(path).isFile(); }
		catch { return false; }
	});
}

// Read-only: doctor and the actual launch must describe the same decision.
function peerPlan(config: AgentSessionConfig, session: SessionMetadata, options: LaunchOptions) {
	if (session.execution || config.harness !== "pi" || config.agent_command.length !== 1 || config.agent_command[0] !== "pi") {
		return { mode: "excluded", summary: "Peers: not managed for this execution target" } as const;
	}
	const choice = peerChoice(config, session, options);
	if (!choice.enabled) return { mode: "off", summary: `Peers: off (${choice.source})` } as const;
	const group = choice.group ?? config.peer?.defaultGroup;
	const groupSource = choice.group ? choice.source : group ? "repository" : "built-in";
	const summary = `Peers: on (${choice.source}); group: ${group ?? "clone"} (${groupSource})`;
	const unavailable = (reason: string) => ({ mode: "unavailable", summary, reason } as const);
	if (choice.legacy && !group) return hasPersonalLauncher(session.worktreePath)
		? { mode: "legacy", summary } as const : unavailable("pi-peers not found on PATH");
	if (!trustedWorktree(session.worktreePath)) return unavailable("no saved Pi trust for this worktree");
	const entry = remoteExtension();
	if (!entry) return unavailable("remote-pi@0.7.0 missing from the personal remote-pi-local profile");
	const scope = group ? `group:${group}` : `clone:${commonGitDirectory(session.worktreePath)}`;
	const key = createHash("sha256").update(scope).digest("hex").slice(0, 24);
	const home = join(homedir(), ".pi/r", key);
	if (Buffer.byteLength(join(home, ".pi/remote/sessions/local/broker.sock")) >= 104) return unavailable("broker socket path too long");
	return { mode: "direct", summary, entry, home } as const;
}

export function peerDiagnostic(config: AgentSessionConfig, session: SessionMetadata) {
	const plan = peerPlan(config, session, {});
	if (plan.mode === "unavailable") return `${plan.summary}; unavailable: ${plan.reason}`;
	return plan.summary;
}

export function interactiveLaunch(config: AgentSessionConfig, session: SessionMetadata, args: string[], options: LaunchOptions) {
	const plain = { command: [...config.agent_command, ...args], environment: process.env };
	const plan = peerPlan(config, session, options);
	if (options.verbose) process.stderr.write(`${plan.summary}\n`);
	if (plan.mode === "excluded") return plain;
	if (plan.mode === "legacy") return { ...plain, command: ["pi-peers", ...args] };
	const environment = { ...process.env };
	delete environment.PI_CONTRIBUTION_FD;
	delete environment.REMOTE_PI_HOME;
	delete environment.REMOTE_PI_DIRECT_CONFIG;
	if (plan.mode === "off") return { ...plain, environment };

	const skip = (reason: string) => {
		process.stderr.write(`Peer collaboration unavailable: ${reason}. Starting plain Pi.\n`);
		return { command: plain.command, environment };
	};
	if (plan.mode === "unavailable") return skip(plan.reason);
	const { home, entry } = plan;
	try { mkdirSync(home, { recursive: true, mode: 0o700 }); }
	catch { return skip("cannot prepare the local peer directory"); }
	environment.REMOTE_PI_HOME = home;
	environment.REMOTE_PI_DIRECT_CONFIG = JSON.stringify({ agent_name: session.slug, auto_start_relay: false });
	// Restore peer tools even when the resumed transcript previously disabled them.
	const command = ["pi", "-e", entry, "--tools", "+list_peers,+agent_send,+agent_request", ...args, "/remote-pi"];
	return { command, environment };
}
