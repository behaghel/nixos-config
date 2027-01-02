import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { stripVTControlCharacters } from "node:util";
import { accessSync, constants, mkdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { personalPeer } from "./preferences.ts";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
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
	if (legacy === "1") return { enabled: true, source: "environment" };
	return { enabled: false, source: "built-in" };
}

// Keep the personal connector out of the peer transport. Preserve automatic
// use on peer launches; private launches require a separate explicit opt-in.
function piExecutable(worktree: string, peers: boolean): string {
	if ((process.env.PI_CONTRIBUTION ?? (peers ? "1" : "0")) !== "1") return "pi";
	const profile = join(homedir(), ".pi/contribution");
	const adapter = join(homedir(), ".local/libexec/agent-session/pi-contribution");
	try {
		if (!statSync(join(profile, "extension.ts")).isFile() || !statSync(join(profile, "connect")).isFile()) return "pi";
		accessSync(join(profile, "connect"), constants.X_OK);
	} catch { return "pi"; }
	if (!trustedWorktree(worktree)) return "pi";
	try {
		accessSync(adapter, constants.X_OK);
		if (statSync(adapter).isFile()) return adapter;
	} catch { /* The personal profile can predate the Home Manager adapter. */ }
	process.stderr.write("Contribution unavailable: missing personal pi-contribution adapter. Continuing without the connector.\n");
	return "pi";
}

function plainPi(config: AgentSessionConfig, session: SessionMetadata) {
	return !session.execution && config.harness === "pi" && config.agent_command.length === 1 && config.agent_command[0] === "pi";
}

export function prDiagnostic(config: AgentSessionConfig, session: SessionMetadata) {
	const mode = config.pullRequests?.babysitting;
	if (!mode || !plainPi(config, session)) return;
	return `PR babysitting: ${mode} (repository); check /pr auto in Pi for the effective setting`;
}

// Probe only trusted, opted-in launches. Unknown extension flags can prevent Pi
// from starting. Never retry a real session or execute Pi from doctor.
function prArguments(config: AgentSessionConfig, session: SessionMetadata, environment: NodeJS.ProcessEnv, verbose?: boolean): string[] {
	const mode = config.pullRequests?.babysitting;
	if (!mode) return [];
	if (verbose) process.stderr.write(`${prDiagnostic(config, session)}\n`);
	const skip = (reason: string) => {
		process.stderr.write(`PR babysitting unavailable: ${reason}. Leaving Pi preferences unchanged.\n`);
		return [];
	};
	if (!trustedWorktree(session.worktreePath)) return skip("no saved Pi trust for this worktree");
	const help = spawnSync("pi", ["--offline", "--help"], {
		cwd: session.worktreePath, env: environment, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 10000,
	});
	if (help.status !== 0 || !/^\s*--pr-auto\s+<value>(?:\s|$)/m.test(stripVTControlCharacters(help.stdout))) {
		return skip("could not confirm --pr-auto support; check your pi-prs installation");
	}
	return ["--pr-auto", mode];
}

// Read-only: doctor and the actual launch must describe the same decision.
function peerPlan(config: AgentSessionConfig, session: SessionMetadata, options: LaunchOptions) {
	if (!plainPi(config, session)) {
		return { mode: "excluded", summary: "Peers: not managed for this execution target" } as const;
	}
	const choice = peerChoice(config, session, options);
	if (!choice.enabled) return { mode: "off", summary: `Peers: off (${choice.source})` } as const;
	const group = choice.group ?? config.peer?.defaultGroup;
	const groupSource = choice.group ? choice.source : group ? "repository" : "built-in";
	const summary = `Peers: on (${choice.source}); group: ${group ?? "clone"} (${groupSource})`;
	const unavailable = (reason: string) => ({ mode: "unavailable", summary, reason } as const);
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
	const environment = { ...process.env };
	delete environment.PI_CONTRIBUTION_FD;
	delete environment.REMOTE_PI_HOME;
	delete environment.REMOTE_PI_DIRECT_CONFIG;
	const launchArgs = [...args, ...prArguments(config, session, environment, options.verbose)];
	const withoutPeers = () => ({ command: [piExecutable(session.worktreePath, false), ...launchArgs], environment });
	if (plan.mode === "off") return withoutPeers();

	const skip = (reason: string) => {
		process.stderr.write(`Peer collaboration unavailable: ${reason}. Starting Pi without peers.\n`);
		return withoutPeers();
	};
	if (plan.mode === "unavailable") return skip(plan.reason);
	const { home, entry } = plan;
	try { mkdirSync(home, { recursive: true, mode: 0o700 }); }
	catch { return skip("cannot prepare the local peer directory"); }
	environment.REMOTE_PI_HOME = home;
	environment.REMOTE_PI_DIRECT_CONFIG = JSON.stringify({ agent_name: session.slug, auto_start_relay: false });
	// Restore peer tools even when the resumed transcript previously disabled them.
	const command = [piExecutable(session.worktreePath, true), "-e", entry, "--tools", "+list_peers,+agent_send,+agent_request", ...launchArgs, "/remote-pi"];
	return { command, environment };
}
