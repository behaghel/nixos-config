import { accessSync, closeSync, constants, fstatSync, openSync, readFileSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { CliError, run } from "./runtime.ts";
import type { AgentSessionConfig, ExecutionSelection, ManagedMode, ManagedExecution, SessionMetadata } from "./types.ts";

export function validProfileName(name: unknown): name is string {
	return typeof name === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(name);
}

function validMode(mode: unknown): mode is ManagedMode {
	return mode === "restricted" || mode === "project";
}

function validPath(path: unknown): path is string {
	return typeof path === "string" && isAbsolute(path) && !path.includes("\0");
}

export function validExecution(version: number, entry?: ManagedExecution): boolean {
	if (!entry || typeof entry.harness !== "string" || !entry.harness.trim() || !validPath(entry.executable)) return false;
	if (version === 4) return !Object.hasOwn(entry, "mode") && !Object.hasOwn(entry, "launcherSha256") && validMode(entry.profile);
	return version === 5 && validMode(entry.mode) && validProfileName(entry.profile) &&
		typeof entry.launcherSha256 === "string" && /^[a-f0-9]{64}$/.test(entry.launcherSha256);
}

// Only the operator selects executables. A project can veto a harness mismatch,
// never supply an executable, flags, or an alternate policy path.
function readPolicy(profile: string) {
	const xdg = process.env.XDG_CONFIG_HOME;
	const directory = xdg && isAbsolute(xdg) ? xdg : join(homedir(), ".config");
	const path = join(directory, "agent-session", "sandbox.json");
	let policy: unknown;
	try {
		const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
		try {
			const file = fstatSync(fd);
			if (!file.isFile() || file.uid !== process.getuid?.() || file.mode & 0o022)
				throw new CliError(`Expected an operator-owned sandbox policy without group or other write access: ${path}`, 64);
			policy = JSON.parse(readFileSync(fd, "utf8"));
		} finally { closeSync(fd); }
	} catch (error) {
		if (error instanceof CliError) throw error;
		if (error instanceof SyntaxError) throw new CliError(`Invalid JSON in ${path}.`, 64);
		throw new CliError(`Cannot read ${profile} sandbox policy ${path}.\n${String(error)}`, 64);
	}
	const invalid = new CliError(`Expected a harness and matching absolute ${profile} launcher in ${path}.`, 64);
	if (!policy || typeof policy !== "object" || Object.keys(policy).some(key => !["harness", "disposable", "restricted", "project", "profiles"].includes(key)) ||
		!("harness" in policy) || typeof policy.harness !== "string" || !policy.harness.trim()) throw invalid;
	return policy as Record<string, unknown> & { harness: string };
}

function launcher(profile: "disposable" | ManagedMode) {
	const policy = readPolicy(profile);
	const invalid = new CliError(`Expected a harness and matching absolute ${profile} launcher in sandbox.json.`, 64);
	const bindings = policy[profile];
	if (!bindings || typeof bindings !== "object" || Array.isArray(bindings) || !Object.hasOwn(bindings, policy.harness)) throw invalid;
	const executable = (bindings as Record<string, unknown>)[policy.harness];
	if (!validPath(executable)) throw invalid;
	return { harness: policy.harness, executable };
}

function invoke(profile: string, executable: string, args: string[]): number {
	const result = run(executable, args, "/", "inherit", {
		HOME: homedir(), TERM: process.env.TERM, LANG: process.env.LANG,
		PATH: `${dirname(process.execPath)}:/usr/bin:/bin:/usr/sbin:/sbin`,
	});
	if (result.errorCode) throw new CliError(`Cannot start ${profile} launcher ${executable}: ${result.errorCode}`);
	return result.status;
}

export function launchDisposable(): number {
	return invoke("disposable", launcher("disposable").executable, []);
}

function namedLauncher(name: string, requested?: ManagedMode) {
	const { harness, profiles } = readPolicy(name);
	if (!validProfileName(name) || !profiles || typeof profiles !== "object" || Array.isArray(profiles) || !Object.hasOwn(profiles, name))
		throw new CliError(`Unknown operator execution profile: ${name}.`, 64);
	const entry = (profiles as Record<string, unknown>)[name];
	if (!entry || typeof entry !== "object" || Object.keys(entry).some(k => !["mode", "harness", "executable"].includes(k)) ||
		!("mode" in entry) || !validMode(entry.mode) || !("harness" in entry) || entry.harness !== harness ||
		!("executable" in entry) || !validPath(entry.executable))
		throw new CliError(`Invalid or incompatible operator execution profile: ${name}.`, 64);
	if (requested && requested !== entry.mode)
		throw new CliError(`Profile ${name} requires ${entry.mode}, not ${requested}.`, 64);
	return { mode: entry.mode, harness, executable: entry.executable };
}

export function managedExecution(config: AgentSessionConfig, { sandbox, profile }: ExecutionSelection): ManagedExecution {
	const selected = profile !== undefined ? namedLauncher(profile, sandbox) : sandbox && { mode: sandbox, ...launcher(sandbox) };
	if (!selected) throw new CliError("Missing execution selection.");
	const { mode, harness, executable } = selected;
	if (config.agent_command.length !== 1 || config.agent_command[0] !== harness)
		throw new CliError(`Configured agent does not match the operator's ${mode} harness.`);
	if (!statSync(executable).isFile()) throw new CliError(`Expected a ${mode} launcher file.`);
	accessSync(executable, constants.X_OK);
	if (!profile) return { profile: mode, harness, executable };
	const launcherSha256 = createHash("sha256").update(readFileSync(executable)).digest("hex");
	return { mode, profile, harness, executable, launcherSha256 };
}

export function launchManaged(config: AgentSessionConfig, metadata: SessionMetadata, action: "start" | "launch" | "resume"): number {
	if (!metadata.execution) throw new CliError("Missing managed execution binding.");
	const saved = metadata.execution;
	const current = managedExecution(config, saved.mode !== undefined
		? { sandbox: saved.mode, profile: saved.profile }
		: { sandbox: saved.profile });
	if (!metadata.sessionId || current.harness !== saved.harness || current.executable !== saved.executable || current.launcherSha256 !== saved.launcherSha256)
		throw new CliError("Sandbox launcher binding changed; no agent launched.");
	return invoke(current.mode ?? current.profile, current.executable, [action, metadata.sessionId, metadata.worktreePath]);
}
