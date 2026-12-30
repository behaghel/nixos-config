import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { CliError, run } from "./runtime.ts";

// Executable selection is operator policy, not a project setting or a user
// interface preference. Do not look up a repository or load its agent command.
function disposableLauncher(): string {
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
		throw new CliError(`Cannot read disposable sandbox policy ${path}.\n${String(error)}`, 64);
	}
	if (policy && typeof policy === "object" && Object.keys(policy).length === 2 &&
		"harness" in policy && typeof policy.harness === "string" && policy.harness.trim() &&
		"disposable" in policy && policy.disposable && typeof policy.disposable === "object" &&
		!Array.isArray(policy.disposable) && Object.hasOwn(policy.disposable, policy.harness)) {
		const executable = (policy.disposable as Record<string, unknown>)[policy.harness];
		if (typeof executable === "string" && isAbsolute(executable) && !executable.includes("\0")) return executable;
	}
	throw new CliError(`Expected a harness and matching absolute disposable launcher in ${path}.`, 64);
}

export function launchDisposable(): number {
	const executable = disposableLauncher();
	// The trusted adapter owns confinement. No ambient project PATH, agent
	// credentials, peer preferences, session identity or arbitrary CLI arguments.
	const result = run(executable, [], "/", "inherit", {
		HOME: homedir(), TERM: process.env.TERM, LANG: process.env.LANG,
		PATH: `${dirname(process.execPath)}:/usr/bin:/bin:/usr/sbin:/sbin`,
	});
	if (result.errorCode) throw new CliError(`Cannot start disposable launcher ${executable}: ${result.errorCode}`);
	return result.status;
}
