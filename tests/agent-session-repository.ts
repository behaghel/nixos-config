// Real, isolated Git repositories shared by capability and packaged CLI tests.
import { afterAll } from "bun:test";
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export function git(cwd: string, ...args: string[]): string {
	const result = spawnSync("git", args, { cwd, encoding: "utf8", env: process.env });
	if (result.status !== 0) {
		throw new Error(`git ${args.join(" ")} failed: ${result.error?.message ?? result.stderr}`);
	}
	return result.stdout.trim();
}

function fixturePaths(prefix: string) {
	const root = mkdtempSync(join(tmpdir(), prefix));
	const remote = join(root, "remote.git");
	const seed = join(root, "seed");
	const checkout = join(root, "checkout");
	const worktrees = join(checkout, ".worktrees");
	return { root, remote, seed, checkout, worktrees };
}

function initializeRepository() {
	const fixture = fixturePaths("agent-session-template-");
	const { root, remote, seed, checkout } = fixture;
	git(root, "init", "--bare", remote);
	git(root, "init", seed);
	git(seed, "config", "user.name", "Agent Session Test");
	git(seed, "config", "user.email", "agent-session@example.invalid");
	writeFileSync(join(seed, "README.md"), "# Fixture\n");
	writeFileSync(join(seed, ".gitignore"), ".worktrees/\n");
	git(seed, "add", "README.md", ".gitignore");
	git(seed, "-c", "commit.gpgsign=false", "commit", "-m", "Initial fixture");
	git(seed, "branch", "-M", "master");
	git(seed, "remote", "add", "origin", remote);
	git(seed, "push", "-u", "origin", "master");
	git(remote, "symbolic-ref", "HEAD", "refs/heads/master");
	git(root, "clone", remote, checkout);
	git(checkout, "config", "user.name", "Agent Session Test");
	git(checkout, "config", "user.email", "agent-session@example.invalid");
	return fixture;
}

// One untouched template per worker. Copy files (never hard-link writable Git
// state) and redirect both remotes before handing a checkout to a test.
let repositoryTemplate: ReturnType<typeof fixturePaths> | undefined;
afterAll(() => {
	if (repositoryTemplate) rmSync(repositoryTemplate.root, { recursive: true, force: true });
	repositoryTemplate = undefined;
});

export function createRepositoryFixture(prefix = "agent-session-") {
	repositoryTemplate ??= initializeRepository();
	const fixture = fixturePaths(prefix);
	try {
		cpSync(repositoryTemplate.root, fixture.root, { recursive: true });
		for (const cwd of [fixture.seed, fixture.checkout]) git(cwd, "remote", "set-url", "origin", fixture.remote);
		return fixture;
	} catch (error) {
		rmSync(fixture.root, { recursive: true, force: true });
		throw error;
	}
}

export function advanceRemoteDefault(fixture: ReturnType<typeof createRepositoryFixture>): string {
	git(fixture.seed, "pull", "--rebase", "origin", "master");
	writeFileSync(join(fixture.seed, "LATEST.md"), `${Date.now()}\n`);
	git(fixture.seed, "add", "LATEST.md");
	git(fixture.seed, "-c", "commit.gpgsign=false", "commit", "-m", "Advance remote default");
	git(fixture.seed, "push", "origin", "master");
	return git(fixture.seed, "rev-parse", "HEAD");
}
