import { lstatSync } from "node:fs";
import { inspectWorktreeActivity } from "./retirement.ts";
import { gitRaw } from "./git.ts";
import { CliError, run } from "./runtime.ts";
import type { SessionMetadata } from "./types.ts";

export function assertNotInvokingWorktree(
	metadata: Pick<SessionMetadata, "worktreePath">,
	invocationRoot: string,
): void {
	if (metadata.worktreePath === invocationRoot) {
		throw new CliError(
			"Cannot remove the worktree containing the current shell. Run finish from another repository worktree.",
		);
	}
}

export function assertNoWorktreeActivity(metadata: Pick<SessionMetadata, "slug" | "worktreePath" | "activeOperations">, allowInterrupted = false) {
	const activity = inspectWorktreeActivity(metadata, undefined, allowInterrupted);
	if (!activity.blockers.length) return activity.operations;
	const problems = activity.blockers.map((blocker) => blocker.reason === "live-cwd"
		? `Processes using worktree ${metadata.worktreePath}: ${activity.pids.join(", ")}. Leave or stop that work before cleanup.`
		: blocker.problem ?? blocker.reason);
	throw new CliError(`Non-forced cleanup blocked.\n${problems.join("\n")}\nNo local session assets were removed.`);
}

export function assertLocalWorktreeAbsent(root: string, worktree: string): void {
	try { lstatSync(worktree); throw new CliError("Worktree path still exists."); }
	catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
	if (gitRaw(root, ["worktree", "list", "--porcelain", "-z"]).split("\0").includes(`worktree ${worktree}`)) throw new CliError("Worktree is still registered.");
}

export function runCleanupGit(root: string, args: string[], problem: string, capture = false): void {
	const result = run("git", args, root, capture ? "pipe" : "inherit");
	if (result.status !== 0) throw new CliError([problem, result.stdout, result.stderr, result.errorCode].filter(Boolean).join("\n"));
}
