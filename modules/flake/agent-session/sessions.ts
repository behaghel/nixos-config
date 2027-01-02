import {
	existsSync,
	linkSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { hostname } from "node:os";
import { randomUUID } from "node:crypto";
import {
	checkoutMatches,
	commonGitDirectory,
	git,
	primaryRoot,
	repositoryRoot,
	worktreeIsRegistered,
	worktreeRegistrations,
} from "./git.ts";
import { validDisposablePath, validGeneratedLink } from "./artifacts.ts";
import { CliError, run } from "./runtime.ts";
import { validExecution } from "./sandbox.ts";
import { validPeerGroup, validateSlug } from "./names.ts";
import { validPullRequest } from "./github.ts";
import type {
	AgentSessionConfig,
	ActiveOperation,
	SessionMetadata,
	OperationLock,
	ManagedWorktree,
} from "./types.ts";

function stringArray(value: unknown, field: string): string[] {
	if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
		throw new CliError(
			`Invalid devenv module configuration: ${field} must be an array of strings.`,
		);
	}
	return value as string[];
}

export { validateSlug };

export function loadConfig(_root: string): AgentSessionConfig {
	const path = process.env.AGENT_SESSION_CONFIG;
	if (!path) {
		throw new CliError(
			"Missing devenv module configuration for agent-session.",
		);
	}
	let raw: Record<string, unknown>;
	try {
		raw = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
	} catch (error) {
		throw new CliError(
			`Could not parse devenv module configuration: ${String(error)}`,
		);
	}
	if (raw.version !== 1 || typeof raw.worktree_root !== "string") {
		throw new CliError(
			"Invalid devenv module configuration: expected version 1 and worktree_root.",
		);
	}
	if (raw.harness !== undefined && raw.harness !== "pi") throw new CliError("Unsupported session harness.");
	let pullRequests: AgentSessionConfig["pullRequests"];
	if (raw.pullRequests !== undefined) {
		if (!raw.pullRequests || typeof raw.pullRequests !== "object" || Array.isArray(raw.pullRequests)) throw new CliError("Invalid pullRequests settings.");
		const { babysitting = null } = raw.pullRequests as Record<string, unknown>;
		if (babysitting !== null && babysitting !== "on" && babysitting !== "offer" && babysitting !== "off") {
			throw new CliError("Invalid pullRequests.babysitting: expected on, offer, off or null.");
		}
		pullRequests = { babysitting };
	}
	let peer: AgentSessionConfig["peer"];
	if (raw.peer !== undefined) {
		if (!raw.peer || typeof raw.peer !== "object" || Array.isArray(raw.peer)) throw new CliError("Invalid peer settings.");
		const { enable = null, defaultGroup = null } = raw.peer as Record<string, unknown>;
		if ((enable !== null && typeof enable !== "boolean") ||
			(defaultGroup !== null && !validPeerGroup(defaultGroup))) {
			throw new CliError("Invalid peer enable or defaultGroup setting.");
		}
		peer = { enable, defaultGroup };
	}
	const disposablePaths = raw.disposable_paths === undefined ? [] : stringArray(raw.disposable_paths, "disposable_paths");
	if (disposablePaths.some((path) => !validDisposablePath(path))) throw new CliError("Invalid disposable_paths: use exact non-traversing relative paths, without globs or .git components.");
	const generatedLinks = raw.generated_links === undefined ? {} : raw.generated_links;
	if (!generatedLinks || typeof generatedLinks !== "object" || Array.isArray(generatedLinks) ||
		Object.entries(generatedLinks).some(([path, target]) => typeof target !== "string" || !validGeneratedLink(path, target))) {
		throw new CliError("Invalid generated_links: expected exact relative paths mapped to canonical absolute targets.");
	}
	return {
		version: 1,
		generated_links: Object.fromEntries(Object.entries(generatedLinks).sort(([a], [b]) => a.localeCompare(b))) as Record<string, string>,
		disposable_paths: [...new Set(disposablePaths)].sort(),
		worktree_root: raw.worktree_root,
		harness: raw.harness ?? "pi",
		peer,
		pullRequests,
		agent_command: stringArray(raw.agent_command, "agent_command"),
		prepare_command: stringArray(raw.prepare_command, "prepare_command"),
		local_links: stringArray(raw.local_links, "local_links"),
	};
}

function operationLockDirectory(commonDirectory: string): string {
	return join(commonDirectory, "agent-session", "operation.lock");
}

export function readOperationLock(root: string): OperationLock | undefined {
	return readLockOwner(operationLockDirectory(commonGitDirectory(root)));
}

function readLockOwner(directory: string): OperationLock | undefined {
	const path = join(directory, "owner.json");
	if (!existsSync(path)) return undefined;
	try {
		const value = JSON.parse(
			readFileSync(path, "utf8"),
		) as Partial<OperationLock>;
		if (
			typeof value.pid === "number" &&
			typeof value.command === "string" &&
			typeof value.createdAt === "string"
		) {
			return value as OperationLock;
		}
	} catch {
		return undefined;
	}
	return undefined;
}

function processIsAlive(pid: number): boolean {
	if (!Number.isSafeInteger(pid) || pid <= 0) return true;
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

function acquireOperationLock(commonDirectory: string, command: string): () => void {
	const directory = operationLockDirectory(commonDirectory);
	mkdirSync(dirname(directory), { recursive: true });
	try {
		mkdirSync(directory);
	} catch {
		const owner = readLockOwner(directory);
		if (!owner || processIsAlive(owner.pid)) {
			const detail = owner
				? `${owner.command} (pid ${owner.pid})`
				: "unknown owner";
			throw new CliError(
				`Another agent-session operation is active: ${detail}.`,
			);
		}
		rmSync(directory, { recursive: true, force: true });
		try {
			mkdirSync(directory);
		} catch {
			throw new CliError("Another agent-session operation acquired the lock.");
		}
	}
	const owner: OperationLock = {
		pid: process.pid,
		command,
		createdAt: new Date().toISOString(),
	};
	writeFileSync(join(directory, "owner.json"), `${JSON.stringify(owner)}\n`);
	return () => rmSync(directory, { recursive: true, force: true });
}

export function withOperationLock<T>(
	root: string,
	command: string,
	operation: (commonDirectory: string) => T,
): T {
	const commonDirectory = commonGitDirectory(root);
	const release = acquireOperationLock(commonDirectory, command);
	try {
		return operation(commonDirectory);
	} finally {
		release();
	}
}

function sessionsDirectory(root: string, common = commonGitDirectory(root)): string {
	return join(common, "agent-session", "sessions");
}

export function metadataPath(root: string, slug: string, common?: string): string {
	return join(sessionsDirectory(root, common), `${slug}.json`);
}

export function writeMetadata(root: string, metadata: SessionMetadata, commonDirectory?: string): void {
	writeSessionMetadata(metadataPath(root, metadata.slug, commonDirectory), metadata);
}

function writeSessionMetadata(statePath: string, metadata: SessionMetadata): void {
	const temporaryState = `${statePath}.tmp.${process.pid}`;
	mkdirSync(dirname(statePath), { recursive: true });
	try {
		writeFileSync(temporaryState, `${JSON.stringify(metadata, null, 2)}\n`);
		renameSync(temporaryState, statePath);
	} finally {
		rmSync(temporaryState, { force: true });
	}
}

// Called under the lifecycle lock, only after native worktree removal.
export function archiveMetadata(root: string, metadata: SessionMetadata, interruptedOperations: ActiveOperation[] = []): void {
	const directory = join(dirname(sessionsDirectory(root)), "archive");
	mkdirSync(directory, { recursive: true });
	if (!lstatSync(directory).isDirectory()) throw new CliError("Session archive must be a directory, not a link.");
	const destination = join(directory, `${metadata.sessionId ?? randomUUID()}.json`);
	const temporary = join(directory, `.archive-${randomUUID()}.tmp`);
	writeFileSync(temporary, `${JSON.stringify({ ...metadata, ...(interruptedOperations.length ? {
		activeOperations: [], interruptedOperations: [...(metadata.interruptedOperations ?? []), ...interruptedOperations.map((operation) => ({ ...operation, outcome: "interrupted" }))],
	} : {}), finishedAt: new Date().toISOString() }, null, 2)}\n`, { flag: "wx", mode: 0o600 });
	try {
		linkSync(temporary, destination); // Never replace an earlier archive.
		unlinkSync(metadataPath(root, metadata.slug));
	} finally {
		unlinkSync(temporary);
	}
}

export function readMetadata(root: string, slug: string): SessionMetadata {
	return readSessionMetadata(root, slug, primaryRoot(root));
}

interface RepositoryTopology {
	primary: string;
	commonDirectory: string;
}

// Scope path discovery to one read pass. Never cache records across actions.
export function metadataReader(root: string, topology?: Partial<RepositoryTopology>) {
	const primary = topology?.primary ?? primaryRoot(root);
	const directory = sessionsDirectory(root, topology?.commonDirectory);
	const path = (slug: string) => join(directory, `${slug}.json`);
	return {
		slugs: () => slugsIn(directory),
		has: (slug: string) => existsSync(path(slug)),
		read: (slug: string) => readSessionMetadata(root, slug, primary, path(slug)),
	};
}

export function readMetadataInventory(root: string, topology?: RepositoryTopology): SessionMetadata[] {
	const reader = metadataReader(root, topology);
	return reader.slugs().map(reader.read);
}

function validActiveOperation(operation: ActiveOperation): boolean {
	return Boolean(operation && typeof operation.id === "string" && Number.isSafeInteger(operation.pid) && operation.pid > 0 &&
		typeof operation.hostname === "string" && typeof operation.startedAt === "string" && Number.isFinite(Date.parse(operation.startedAt)));
}

// ESRCH is evidence of absence. Foreign hosts, reused/live PIDs and all other
// probe failures remain unsettled; none can be acknowledged as an interruption.
export function inspectActiveOperation(operation: ActiveOperation): { state: "live" | "interrupted" | "foreign-host" | "unknown"; problem?: string } {
	if (operation.hostname !== hostname()) return { state: "foreign-host" };
	try { process.kill(operation.pid, 0); return { state: "live" }; }
	catch (error) {
		return (error as NodeJS.ErrnoException).code === "ESRCH" ? { state: "interrupted" }
			: { state: "unknown", problem: String(error) };
	}
}

function readSessionMetadata(root: string, slug: string, primary: string, path = metadataPath(root, slug)): SessionMetadata {
	if (!existsSync(path)) throw new CliError(`No managed session: ${slug}`);
	let value: unknown;
	try {
		value = JSON.parse(readFileSync(path, "utf8"));
	} catch (error) {
		throw new CliError(
			`Cannot read session metadata for ${slug}: ${String(error)}`,
		);
	}
	const metadata = value as Partial<SessionMetadata>;
	if (
		(metadata.version !== 1 && metadata.version !== 2 && metadata.version !== 3 && metadata.version !== 4 && metadata.version !== 5) ||
		(metadata.version >= 4 ? (
			!validExecution(metadata.version, metadata.execution) || metadata.pr !== undefined || metadata.initialBranchOwned !== true
		) : metadata.execution !== undefined) ||
		(metadata.version >= 3 && (!validSessionId(metadata.sessionId) || !Array.isArray(metadata.branches) || typeof metadata.initialBranchOwned !== "boolean")) ||
		(metadata.version < 3 && metadata.branches !== undefined) ||
		(metadata.peerGroup !== undefined && (metadata.execution || !validPeerGroup(metadata.peerGroup))) ||
		(metadata.creatorConversation !== undefined &&
			(metadata.version !== 3 || !metadata.creatorConversation ||
				!validSessionId(metadata.creatorConversation.parentSessionId) ||
				metadata.creatorConversation.parentSessionId === metadata.sessionId ||
				typeof metadata.creatorConversation.piSessionId !== "string" || !metadata.creatorConversation.piSessionId ||
				typeof metadata.creatorConversation.sessionFile !== "string" || !isAbsolute(metadata.creatorConversation.sessionFile) ||
				metadata.creatorConversation.sessionFile.includes("\u0000"))) ||
		((metadata.sessionId !== undefined || metadata.parentSessionId !== undefined) &&
			(!validSessionId(metadata.sessionId) ||
				(metadata.parentSessionId !== null && !validSessionId(metadata.parentSessionId)) ||
				metadata.sessionId === metadata.parentSessionId)) ||
		(metadata.branches !== undefined &&
			(!metadata.sessionId || !Array.isArray(metadata.branches) ||
				metadata.branches.some((branch) => !branch || typeof branch.name !== "string" ||
					!branch.name || branch.name.startsWith("-") || !validSessionId(branch.id) ||
					typeof branch.creationCommit !== "string" || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(branch.creationCommit)) ||
				new Set(metadata.branches.map((branch) => branch.name)).size !== metadata.branches.length ||
				new Set(metadata.branches.map((branch) => branch.id)).size !== metadata.branches.length)) ||
		(metadata.version === 2 && metadata.initialBranchOwned !== false) ||
		(metadata.version === 1 && metadata.initialBranchOwned === false) ||
		metadata.slug !== slug ||
		typeof metadata.branch !== "string" ||
		typeof metadata.worktreePath !== "string" ||
		typeof metadata.remote !== "string" ||
		typeof metadata.defaultBranch !== "string" ||
		typeof metadata.createdAt !== "string" ||
		(metadata.lastWorkAt !== undefined && (typeof metadata.lastWorkAt !== "string" || !Number.isFinite(Date.parse(metadata.lastWorkAt)))) ||
		(metadata.activeOperations !== undefined &&
			(!Array.isArray(metadata.activeOperations) || metadata.activeOperations.some((operation) => !validActiveOperation(operation)))) ||
		(metadata.interruptedOperations !== undefined && (!Array.isArray(metadata.interruptedOperations) || metadata.interruptedOperations.some((operation) =>
			!validActiveOperation(operation) || operation.outcome !== "interrupted" ||
			typeof operation.signal !== "string" || !Number.isFinite(Date.parse(operation.observedAt))))) ||
		(metadata.acknowledgedInterruptions !== undefined &&
			(!Array.isArray(metadata.acknowledgedInterruptions) || metadata.acknowledgedInterruptions.some((operation) =>
				!validActiveOperation(operation) || operation.outcome !== "interrupted" || typeof operation.acknowledgedAt !== "string" || !Number.isFinite(Date.parse(operation.acknowledgedAt))))) ||
		(metadata.initialBranchOwned !== undefined && typeof metadata.initialBranchOwned !== "boolean") ||
		(metadata.preexistingBranches !== undefined &&
			(!Array.isArray(metadata.preexistingBranches) ||
				metadata.preexistingBranches.some(
					(branch) => typeof branch !== "string",
				)))
	) {
		throw new CliError(`Invalid session metadata for ${slug}.`);
	}
	const canonicalWorktree = existsSync(metadata.worktreePath)
		? realpathSync(metadata.worktreePath)
		: resolve(metadata.worktreePath);
	if (
		(metadata.pr !== undefined
			? !validPullRequest(metadata.pr) ||
				metadata.branch !== (metadata.pr.mode === "independent" ? `agent/${slug}` : metadata.pr.headBranch) ||
				run("git", ["check-ref-format", "--branch", metadata.branch], root).status !== 0
			: metadata.branch !== `agent/${slug}` && !(
				metadata.version === 3 && metadata.initialBranchOwned === true && metadata.branch.startsWith(freshSessionBranchPrefix(slug)) &&
				/^[1-9][0-9]*$/.test(metadata.branch.slice(freshSessionBranchPrefix(slug).length)) &&
				metadata.branches?.some(({ name }) => name === metadata.branch))) ||
		(metadata.initialBranchOwned === false &&
			(metadata.pr?.mode !== "review" || !metadata.preexistingBranches?.includes(metadata.branch))) ||
		!isAbsolute(metadata.worktreePath) ||
		canonicalWorktree === primary
	) {
		throw new CliError(`Unsafe session metadata for ${slug}.`);
	}
	return metadata as SessionMetadata;
}

// `_fresh` is not a valid slug, so ordinary session branches cannot occupy this namespace.
export function freshSessionBranchPrefix(slug: string): string { return `agent/_fresh/${slug}/`; }

export function branchCreationMessage(sessionId: string, branchId: string): string {
	return `agent-session branch ${sessionId} ${branchId}`;
}

function validSessionId(value: unknown): value is string {
	return typeof value === "string" && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(value);
}

// Creation is rooted in the caller's verified managed binding, not a slug,
// directory prefix, environment variable or the primary checkout used for Git.
export function creationParentSessionId(root: string, caller = repositoryRoot()): string | null {
	if (caller === root) return null;
	if (primaryRoot(caller) !== root) throw new CliError("Creating checkout changed repositories.");
	const parent = currentSession(caller, root);
	if (!parent.sessionId) {
		throw new CliError(`Session ${parent.slug} has unknown ancestry; an explicitly reviewed ownership mapping is required before creating descendants.`);
	}
	return parent.sessionId;
}

// Hold the global lock only while updating evidence, never while work runs.
// A crashed or interrupted owner leaves a lease: polling must not erase it or
// invent a completion time. Preview refuses such uncertain activity evidence.
export function beginSessionActivity(root: string, slug: string, launch?: SessionMetadata, peerGroup?: string) {
	const operation = { id: randomUUID(), pid: process.pid, hostname: hostname(), startedAt: new Date().toISOString() };
	const binding = withOperationLock(root, "activity-start", (common) => {
		const path = metadataPath(root, slug, common);
		const metadata = launch ? readSessionMetadata(root, slug, primaryRoot(root), path)
			: verifiedSession(root, slug, { lockedCommonDirectory: common });
		// Check under the same lock as the activity claim, not just at argument parsing.
		if (!launch && metadata.execution) throw new CliError(`${(metadata.execution.mode ?? metadata.execution.profile) === "project" ? "Project" : "Restricted"} sessions do not support host run.`);
		if (launch && (launch.sessionId !== metadata.sessionId || launch.worktreePath !== metadata.worktreePath ||
			launch.createdAt !== metadata.createdAt || JSON.stringify(launch.execution) !== JSON.stringify(metadata.execution)))
			throw new CliError("Managed execution binding changed before launch.");
		if (launch && metadata.peerGroup !== launch.peerGroup) throw new CliError("Peer group changed before launch; retry to use the current choice.");
		writeSessionMetadata(path, {
			...metadata,
			...(peerGroup ? { peerGroup } : {}),
			lastWorkAt: operation.startedAt,
			activeOperations: [...(metadata.activeOperations ?? []), operation],
		});
		return metadata;
	});
	const settle = (interruption?: { signal: string; verify: (worktreePath: string) => void }) => withOperationLock(root, "activity-end", (common) => {
		const path = metadataPath(root, slug, common);
		const metadata = interruption ? verifiedSession(root, slug, { lockedCommonDirectory: common })
			: readSessionMetadata(root, slug, primaryRoot(root), path);
		if (metadata.sessionId !== binding.sessionId || metadata.createdAt !== binding.createdAt || metadata.worktreePath !== binding.worktreePath ||
			!(metadata.activeOperations ?? []).some((entry) => JSON.stringify(entry) === JSON.stringify(operation))) {
			throw new CliError("Managed activity binding changed before settlement.");
		}
		if (interruption) interruption.verify(metadata.worktreePath);
		const observedAt = new Date().toISOString();
		writeSessionMetadata(path, {
			...metadata,
			lastWorkAt: observedAt,
			activeOperations: (metadata.activeOperations ?? []).filter((entry) => entry.id !== operation.id),
			...(interruption ? { interruptedOperations: [...(metadata.interruptedOperations ?? []), { ...operation, outcome: "interrupted", signal: interruption.signal, observedAt }] } : {}),
		});
	});
	return { worktreePath: binding.worktreePath, settle };
}

export function withSessionActivity<T>(root: string, metadata: SessionMetadata, work: () => T, peerGroup?: string): T {
	const { settle } = beginSessionActivity(root, metadata.slug, metadata, peerGroup);
	try { return work(); }
	finally { settle(); }
}

export function metadataSlugs(root: string): string[] {
	return slugsIn(sessionsDirectory(root));
}

function slugsIn(directory: string): string[] {
	try {
		return readdirSync(directory)
			.filter((name) => name.endsWith(".json"))
			.sort()
			.map((name) => name.slice(0, -".json".length));
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		// ENOENT through a dangling store is not a complete empty inventory.
		assertMetadataStore(directory);
		return [];
	}
}

export function resolveWorktreeRoot(root: string, configured: string): string {
	if (
		isAbsolute(configured) ||
		configured.split("/").includes("..") ||
		configured === "." ||
		configured === ""
	) {
		throw new CliError(
			"agentSession.worktreeRoot must be a project-local relative subtree.",
		);
	}
	const worktreeRoot = resolve(root, configured);
	if (!worktreeRoot.startsWith(`${root}/`)) {
		throw new CliError(
			"agentSession.worktreeRoot must remain inside the primary checkout.",
		);
	}
	return worktreeRoot;
}

export function discoverManagedWorktrees(
	root: string,
	config: AgentSessionConfig,
): Map<string, ManagedWorktree> {
	const configuredRoot = resolveWorktreeRoot(root, config.worktree_root);
	const canonicalRoot = existsSync(configuredRoot)
		? realpathSync(configuredRoot)
		: configuredRoot;
	const discovered = new Map<string, ManagedWorktree>();
	for (const record of git(root, ["worktree", "list", "--porcelain"]).split(
		/\n\n+/,
	)) {
		const path = record
			.split("\n")
			.find((line) => line.startsWith("worktree "))
			?.slice("worktree ".length);
		const branchRef = record
			.split("\n")
			.find((line) => line.startsWith("branch refs/heads/"));
		const branch = branchRef?.slice("branch refs/heads/".length);
		if (!path || !branch?.startsWith("agent/")) continue;
		const slug = branch.slice("agent/".length);
		try {
			validateSlug(slug);
		} catch {
			continue;
		}
		const canonicalPath = existsSync(path) ? realpathSync(path) : resolve(path);
		if (canonicalPath !== join(canonicalRoot, slug)) continue;
		discovered.set(slug, {
			slug,
			branch,
			worktreePath: canonicalPath,
		});
	}
	return discovered;
}

export function assertConfiguredWorktreePath(
	root: string,
	config: AgentSessionConfig,
	metadata: SessionMetadata,
): void {
	const configuredRoot = resolveWorktreeRoot(root, config.worktree_root);
	const canonicalRoot = existsSync(configuredRoot)
		? realpathSync(configuredRoot)
		: configuredRoot;
	const expectedPath = join(canonicalRoot, metadata.slug);
	if (metadata.worktreePath !== expectedPath) {
		throw new CliError(`Unsafe session metadata for ${metadata.slug}.`);
	}
}

// ENOENT through a dangling store symlink is not a missing record.
function assertMetadataStore(store: string): void {
	for (const directory of [store, dirname(store)]) {
		try {
			const stat = lstatSync(directory);
			if (stat.isSymbolicLink() ? !existsSync(directory) : !stat.isDirectory()) throw new CliError("Invalid metadata store.");
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw new CliError("Cannot establish session metadata-store availability.");
		}
	}
}

// A dangling record or inaccessible metadata store is not evidence of absence.
export function sessionRecordExists(root: string, slug: string): boolean {
	validateSlug(slug);
	const path = metadataPath(root, slug);
	try { lstatSync(path); return true; } catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw new CliError(`Cannot establish session-record absence for ${slug}.`);
	}
	assertMetadataStore(dirname(path));
	return false;
}

export interface UnrecordedWorktree {
	slug: string;
	worktreePath: string;
	currentBranch: string | null;
	head: string;
	gitDirectory: string;
	device: string;
	inode: string;
}

// Local topology identifies a retirement target, never session-owned branches.
export function unrecordedWorktree(root: string, slug: string): UnrecordedWorktree {
	validateSlug(slug);
	if (sessionRecordExists(root, slug)) throw new CliError(`Session metadata exists for ${slug}; unrecorded cleanup is refused.`);
	const config = loadConfig(root);
	const configured = resolveWorktreeRoot(root, config.worktree_root);
	if (run("git", ["check-ignore", "--quiet", "--no-index", "--", `${config.worktree_root}/.agent-session-probe`], root).status !== 0) {
		throw new CliError("Unrecorded cleanup requires a Git-ignored configured worktree root.");
	}
	const path = join(realpathSync(configured), slug);
	const stat = lstatSync(path, { bigint: true });
	if (
		!stat.isDirectory() || realpathSync(path) !== path || path === primaryRoot(root) ||
		!worktreeIsRegistered(root, path) || repositoryRoot(path) !== path ||
		commonGitDirectory(path) !== commonGitDirectory(root)
	) throw new CliError(`No valid registered worktree in the configured slot for ${slug}.`);
	const gitDirectory = realpathSync(git(path, ["rev-parse", "--absolute-git-dir"]));
	if (existsSync(join(gitDirectory, "locked"))) throw new CliError(`Registered worktree ${slug} is locked; cleanup is refused.`);
	const branch = git(path, ["branch", "--show-current"]) || null;
	return { slug, worktreePath: path, currentBranch: branch, head: git(path, ["rev-parse", "--verify", "HEAD"]), gitDirectory, device: stat.dev.toString(), inode: stat.ino.toString() };
}

// The directory name supplies only a candidate: persisted metadata, configured
// location and Git registration must all agree before it becomes a target.
export function resolveSessionTarget(target: string, cwd = process.cwd()): string {
	return target === "." ? currentSession(repositoryRoot(cwd)).slug : target;
}

// Resolve the caller once per dispatch. currentSession still checks registration,
// checkout identity and the common directory independently against the primary.
export function sessionInvocation(target: string) {
	const invocationRoot = repositoryRoot();
	const root = primaryRoot(invocationRoot);
	const slug = target === "." ? currentSession(invocationRoot, root).slug : target;
	return { invocationRoot, root, slug };
}

function currentSession(current: string, root = primaryRoot(current)) {
	if (current === root) {
		throw new CliError("The primary checkout has no current managed session; use an explicit slug.");
	}
	const slug = basename(current);
	try {
		validateSlug(slug);
	} catch {
		throw new CliError("Current worktree is not a managed session; use an explicit slug.");
	}
	const metadata = verifiedSession(root, slug, { current: true });
	if (metadata.worktreePath !== current) {
		throw new CliError("Current worktree does not match a recorded managed session; use an explicit slug.");
	}
	return metadata;
}

export function navigationDirectory(target: string): string {
	return target === "." ? currentSession(repositoryRoot()).worktreePath : sessionDirectory(primaryRoot(repositoryRoot()), target);
}

// Navigation and ad-hoc commands inspect only local Git evidence. Unlike launch,
// they neither fetch nor require the primary checkout or session to be clean.
export function sessionDirectory(root: string, slug: string): string {
	return verifiedSession(root, slug).worktreePath;
}

export function verifiedSession(root: string, slug: string, { current, lockedCommonDirectory }: {
	current?: boolean; lockedCommonDirectory?: string;
} = {}): SessionMetadata {
	validateSlug(slug);
	const { primary, registrations } = worktreeRegistrations(root);
	const commonDirectory = lockedCommonDirectory ?? commonGitDirectory(root);
	const records = metadataReader(root, { primary, commonDirectory });
	if (current && !records.has(slug)) {
		throw new CliError("Current worktree has no recorded managed session; use an explicit slug to inspect or repair it.");
	}
	const config = loadConfig(root);
	const metadata = records.read(slug);
	assertConfiguredWorktreePath(root, config, metadata);
	if (!existsSync(metadata.worktreePath)) {
		throw new CliError(`Managed worktree is missing for session ${slug}.`);
	}
	const path = realpathSync(metadata.worktreePath);
	if (
		path !== metadata.worktreePath ||
		!registrations.has(path) ||
		!checkoutMatches(path, commonDirectory)
	) {
		throw new CliError(`Managed worktree is invalid for session ${slug}.`);
	}
	// External writers need not honor our lock. Never update a replacement
	// record or discard new activity while verifying the native checkout.
	if (lockedCommonDirectory && JSON.stringify(records.read(slug)) !== JSON.stringify(metadata)) {
		throw new CliError("Session metadata changed during checkout verification; retry with the current binding.");
	}
	return metadata;
}
