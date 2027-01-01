import { describe, expect, it } from "bun:test";
import { realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { commonGitDirectory, worktreeRegistrations } from "../modules/flake/agent-session/git.ts";
import { advanceRemoteDefault, createRepositoryFixture, git } from "./agent-session-repository.ts";

describe("Git worktree discovery", () => {
	it("isolates seed pushes, checkout state and remotes between fixtures", () => {
		const first = createRepositoryFixture();
		const second = createRepositoryFixture();
		try {
			const original = git(second.checkout, "rev-parse", "HEAD");
			const advanced = advanceRemoteDefault(first);
			expect(git(first.remote, "rev-parse", "master")).toBe(advanced);
			expect(git(second.remote, "rev-parse", "master")).toBe(original);
			git(first.checkout, "pull", "--ff-only");
			expect(git(first.checkout, "rev-parse", "HEAD")).toBe(advanced);
			expect(git(second.checkout, "status", "--porcelain")).toBe("");
		} finally {
			for (const fixture of [first, second]) rmSync(fixture.root, { recursive: true, force: true });
		}
	});

	it("preserves quoted paths and refreshes registrations after removal", () => {
		const fixture = createRepositoryFixture();
		try {
			const primary = realpathSync(fixture.checkout);
			const linked = join(primary, ".worktrees", 'topic with "quotes" and\ttab');
			git(primary, "worktree", "add", "--detach", linked, "HEAD");
			const before = worktreeRegistrations(linked);
			expect(before.primary).toBe(primary);
			expect(before.registrations).toEqual(new Set([primary, linked]));
			expect(commonGitDirectory(linked)).toBe(commonGitDirectory(primary));
			git(primary, "worktree", "remove", linked);
			expect(worktreeRegistrations(primary).registrations).toEqual(new Set([primary]));
			expect(before.registrations.has(linked)).toBe(true);
		} finally { rmSync(fixture.root, { recursive: true, force: true }); }
	});
});
