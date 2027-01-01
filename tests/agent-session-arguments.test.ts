import { describe, expect, it } from "bun:test";
import {
	commandNames, globalCommandNames, parseBatchArguments, parseFinishArguments,
	parseInvocation, parseListArguments, parseStartArguments,
} from "../modules/flake/agent-session/arguments.ts";
import { CliError } from "../modules/flake/agent-session/runtime.ts";

function rejectsUsage(parse: () => unknown, reason: string) {
	try { parse(); } catch (error) {
		expect(error).toBeInstanceOf(CliError);
		expect(error).toMatchObject({ exitCode: 64 });
		expect((error as Error).message).toContain(reason);
		return;
	}
	throw new Error(`Expected usage error: ${reason}`);
}

describe("agent-session arguments", () => {
	it("requires an explicit escape to treat any current or retired command as a session", () => {
		for (const slug of [...commandNames, "status"]) {
			for (const tail of [["create"], ["list", "--inspect", "--json"]]) {
				expect(parseInvocation(["--", slug, ...tail])).toEqual({
					command: tail[0], args: [slug, ...tail.slice(1)], global: false,
				});
			}
			if (globalCommandNames.includes(slug)) expect(parseInvocation([slug, "cd"]).global).toBe(true);
			else rejectsUsage(() => parseInvocation([slug, "cd"]), slug === "status" ? "removed" : "Session commands");
		}
	});

	it("rejects malformed, forced or bulk guarded finish requests during parsing", () => {
		const receipt = "a".repeat(64);
		for (const [args, reason] of [
			[["git-hygiene", "--keep-branch", "--expected"], "requires one preview receipt"],
			[["git-hygiene", "--keep-branch", "--expected", "invalid"], "requires one preview receipt"],
			[["git-hygiene", "--expected", receipt], "explicit branch disposition"],
			[["git-hygiene", "--keep-branch", "--force", "--expected", receipt], "non-forced cleanup"],
			[["--all", "--keep-branch", "--expected", receipt, "--delete-branches"], "Receipt does not match"],
		] as const) rejectsUsage(() => parseFinishArguments([...args, "--yes", "--color=never"]), reason);
	});

	it("requires an exact path and rejects conflicting inspection selectors", () => {
		for (const [args, scoped, reason] of [
			[["--inspect", "--worktree"], false, "exactly one path"],
			[["--inspect", "--worktree", "/worktree", "--refresh"], false, "cannot be combined"],
			[["missing", "--inspect", "--worktree", "/worktree"], true, "cannot be combined"],
			[["--refresh"], false, "require list --inspect"],
		] as const) rejectsUsage(() => parseListArguments([...args, "--color=never"], scoped), reason);
	});

	it("requires a positive batch window and explicit preview or guarded apply", () => {
		for (const [tail, reason] of [
			[[], "requires --inactive-for"], [["--inactive-for", "0d"], "positive duration"],
			[["--inactive-for", "7d", "--force"], "--force"], [["--inactive-for", "7d"], "requires --expected"],
		] as const) rejectsUsage(() => parseBatchArguments(["finish", ...tail]), reason);
	});

	it("validates PR URLs, profiles and peer groups before launch", () => {
		const start = (...flags: string[]) => parseStartArguments(["topic", "--color=never", ...flags]);
		expect(start("--pr", "https://github.com/Owner/Repo/pull/42/").pr).toEqual({ repository: "owner/repo", number: 42 });
		rejectsUsage(() => start("--pr", "9007199254740992"), "positive PR number");
		expect(start("--profile", "x".repeat(64)).profile).toHaveLength(64);
		rejectsUsage(() => start("--profile", "x".repeat(65)), "--profile NAME");
		expect(start("--peer-group", "x".repeat(48)).peerGroup).toHaveLength(48);
		rejectsUsage(() => start("--peer-group", "x".repeat(49)), "--peer-group NAME");
		rejectsUsage(() => start("--profile", "agent", "--no-peer"), "ordinary interactive launch");
	});
});
