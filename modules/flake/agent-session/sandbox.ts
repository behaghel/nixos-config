import { accessSync, closeSync, constants, fstatSync, openSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { CliError, run } from "./runtime.ts";
import type { AgentSessionConfig, ManagedProfile, ManagedExecution, SessionMetadata } from "./types.ts";

// Only the operator selects executables. A project can veto a harness mismatch,
// never supply an executable, flags, or an alternate policy path.
function launcher(profile: "disposable" | ManagedProfile) {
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
	if (!policy || typeof policy !== "object" || Object.keys(policy).some(key => !["harness", "disposable", "restricted", "project"].includes(key)) ||
		!("harness" in policy) || typeof policy.harness !== "string" || !policy.harness.trim()) throw invalid;
	const bindings = (policy as Record<string, unknown>)[profile];
	if (!bindings || typeof bindings !== "object" || Array.isArray(bindings) || !Object.hasOwn(bindings, policy.harness)) throw invalid;
	const executable = (bindings as Record<string, unknown>)[policy.harness];
	if (typeof executable !== "string" || !isAbsolute(executable) || executable.includes("\0")) throw invalid;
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

export function managedExecution(config: AgentSessionConfig, profile: ManagedProfile): ManagedExecution {
	const { harness, executable } = launcher(profile);
	if (config.agent_command.length !== 1 || config.agent_command[0] !== harness)
		throw new CliError(`Configured agent does not match the operator's ${profile} harness.`);
	if (!statSync(executable).isFile()) throw new CliError(`Expected a ${profile} launcher file.`);
	accessSync(executable, constants.X_OK);
	return { profile, harness, executable };
}

export function launchManaged(config: AgentSessionConfig, metadata: SessionMetadata, action: "start" | "launch" | "resume"): number {
	if (!metadata.execution) throw new CliError("Missing managed execution binding.");
	const current = managedExecution(config, metadata.execution.profile);
	if (!metadata.sessionId || current.harness !== metadata.execution?.harness || current.executable !== metadata.execution.executable)
		throw new CliError("Sandbox launcher binding changed; no agent launched.");
	return invoke(current.profile, current.executable, [action, metadata.sessionId, metadata.worktreePath]);
}
