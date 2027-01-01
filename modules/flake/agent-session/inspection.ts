import { existsSync, lstatSync, realpathSync } from "node:fs";
import { basename, dirname, extname, join, resolve } from "node:path";
import { Worker } from "node:worker_threads";
import { assertReviewSource, pullRequestSummary } from "./github.ts";
import { sessionCommand } from "./arguments.ts";
import {
	commonGitDirectory,
	git,
	gitRaw,
	localBranches,
	reflogEntries,
	remoteDefaultBranch,
} from "./git.ts";
import {
	assertConfiguredWorktreePath,
	discoverManagedWorktrees,
	loadConfig,
	metadataReader,
	readMetadataInventory,
	readOperationLock,
	resolveWorktreeRoot,
	validateSlug,
	branchCreationMessage,
} from "./sessions.ts";
import { CliError, run, formatStateTable, formatLines, displayText, styleText, type InspectionProgress } from "./runtime.ts";
import type { AgentSessionConfig, SessionMetadata, SessionStatus, ManagedWorktree, PresentationOptions } from "./types.ts";

function brokenStatus(slug: string, problem: string): SessionStatus {
	return {
		version: 1,
		slug,
		branch: "",
		worktreePath: "",
		remote: "",
		defaultBranch: "",
		createdAt: "",
		conversation: null,
		initialBranch: "",
		currentBranch: null,
		ownedBranches: [],
		state: "broken",
		clean: false,
		fresh: false,
		publication: "unpublished",
		ahead: 0,
		behind: 0,
		problem,
	};
}

function unrecordedStatus(worktree: ManagedWorktree): SessionStatus {
	const clean =
		git(worktree.worktreePath, [
			"--no-optional-locks",
			"status",
			"--porcelain",
			"--untracked-files=all",
		]) === "";
	return {
		version: 1,
		slug: worktree.slug,
		branch: worktree.branch,
		worktreePath: worktree.worktreePath,
		remote: "",
		defaultBranch: "",
		createdAt: "",
		conversation: null,
		initialBranch: worktree.branch,
		currentBranch: worktree.branch,
		ownedBranches: [worktree.branch],
		state: "unrecorded",
		clean,
		fresh: false,
		publication: "unpublished",
		ahead: 0,
		behind: 0,
		problem: `Session metadata is missing. Recover with: ${sessionCommand(worktree.slug, "repair")}`,
	};
}

export function statusCannotOperate(status: SessionStatus): boolean {
	return ["broken", "orphaned", "unrecorded", "conflict"].includes(
		status.state,
	);
}

// Declared claims are not proof of ownership. Conflicting claims require
// review even when one claimant's creation evidence is missing or stale.
export function sharedBranchClaims(records: SessionMetadata[]) {
	const byBranch = new Map<string, { slug: string; sessionId: string | null; worktreePath: string }[]>();
	for (const record of records) {
		const names = record.branches ? record.branches.map((branch) => branch.name)
			: record.initialBranchOwned === false ? [] : [record.branch];
		for (const name of new Set(names)) {
			byBranch.set(name, [...(byBranch.get(name) ?? []), { slug: record.slug,
				sessionId: record.sessionId ?? null, worktreePath: record.worktreePath }]);
		}
	}
	return [...byBranch].filter(([, claims]) => claims.length > 1)
		.map(([name, claims]) => ({ name, claims })).sort((a, b) => a.name.localeCompare(b.name));
}

export function sessionBranchSets(metadata: SessionMetadata, cwd = metadata.worktreePath) {
	return branchSets(metadata, cwd);
}

function branchSets(metadata: SessionMetadata, cwd: string, observedBranch?: string, local = localBranches(cwd)) {
	const owned = new Set<string>();
	const unresolved = new Set<string>();
	if (metadata.branches) {
		for (const branch of metadata.branches) {
			if (!local.has(branch.name)) continue;
			const marker = branchCreationMessage(metadata.sessionId!, branch.id);
			const verified = reflogEntries(cwd, `refs/heads/${branch.name}`).some((entry) =>
				entry.summary === marker && entry.commit === branch.creationCommit);
			if (verified) owned.add(branch.name);
			else unresolved.add(branch.name);
		}
	} else if (metadata.initialBranchOwned !== false && local.has(metadata.branch)) {
		// Legacy metadata records only its initial branch. Never expand ownership
		// from timestamps, checkout messages or rename history.
		owned.add(metadata.branch);
	}
	const current = observedBranch ?? git(cwd, ["branch", "--show-current"]);
	if (current && !owned.has(current)) unresolved.add(current);
	const allowed = new Set(owned);
	if (metadata.initialBranchOwned === false || !metadata.branches) allowed.add(metadata.branch);
	return { owned: [...owned].sort(), allowed: [...allowed].filter((branch) => local.has(branch)),
		unresolved: [...unresolved].sort() };
}

export function sessionBaseBranch(metadata: SessionMetadata, defaultBranch = metadata.defaultBranch): string {
	return metadata.pr?.baseBranch ?? defaultBranch;
}

function trackingStatus(worktree: string, branch: string) {
	const output = gitRaw(worktree, ["--no-optional-locks", "status", "--porcelain=v2", "-z",
		"--branch", "--ahead-behind", "--untracked-files=all"]);
	let head: string | undefined;
	let counts: RegExpMatchArray | null = null;
	let clean = true;
	// Only the leading headers are metadata. A rename's second path can
	// look exactly like a header, so stop at the first changed entry.
	for (const field of output.split("\0")) {
		if (!field) break;
		if (!field.startsWith("# ")) { clean = false; break; }
		if (field.startsWith("# branch.head ")) head = field.slice("# branch.head ".length);
		if (field.startsWith("# branch.ab ")) {
			counts = field.match(/^# branch\.ab \+(\d+) -(\d+)$/);
			if (!counts) throw new CliError("Git did not report exact upstream counts.");
		}
	}
	if (head !== branch) throw new CliError("Session branch changed during inspection.");
	// Git omits branch.ab for both unconfigured and gone upstreams.
	const ahead = Number(counts?.[1] ?? 0), behind = Number(counts?.[2] ?? 0);
	const publication: SessionStatus["publication"] = !counts ? "unpublished"
		: ahead && behind ? "diverged" : ahead ? "unpushed" : behind ? "behind" : "published";
	return { clean, publication, ahead, behind };
}

interface BranchSnapshot {
	commonDirectory: string;
	local: Set<string>;
}

function checkoutIdentity(worktree: string, snapshot?: BranchSnapshot) {
	const result = run("git", ["rev-parse", "--show-toplevel",
		...(snapshot ? ["--path-format=absolute", "--git-common-dir"] : []), "--symbolic-full-name", "HEAD"], worktree);
	// Ref names cannot contain newlines, but worktree paths can.
	const separator = result.stdout.lastIndexOf("\n");
	const ref = result.stdout.slice(separator + 1);
	if (result.status === 0 && separator > 0 && ref.startsWith("refs/heads/")) {
		const paths = result.stdout.slice(0, separator);
		const branch = ref.slice("refs/heads/".length);
		if (!snapshot) return { root: paths, branch };
		// Never apply the primary's refs to a replacement repository.
		if (paths === `${worktree}\n${snapshot.commonDirectory}`) return { root: worktree, branch, local: snapshot.local };
	}
	// Detached, unborn or ambiguous HEAD: retain the original conflict diagnostics.
	const root = run("git", ["rev-parse", "--show-toplevel"], worktree);
	const branch = run("git", ["branch", "--show-current"], worktree);
	return { root: root.status === 0 ? root.stdout : null, branch: branch.status === 0 ? branch.stdout : "" };
}

export function inspectSession(
	metadata: SessionMetadata,
	defaultBranch = metadata.defaultBranch,
	allowUnownedAttachedBranch = false,
	snapshot?: BranchSnapshot,
): SessionStatus {
	if (!existsSync(metadata.worktreePath)) {
		return {
			...metadata,
			defaultBranch,
			initialBranch: metadata.branch,
			currentBranch: null,
			ownedBranches: [],
			state: "orphaned",
			clean: false,
			fresh: false,
			publication: "unpublished",
			ahead: 0,
			behind: 0,
			problem: `Managed worktree is missing. Recover with: ${sessionCommand(metadata.slug, "finish")} --force`,
		};
	}
	const { root, branch, local } = checkoutIdentity(metadata.worktreePath, snapshot);
	const { owned: ownedBranches, allowed: allowedBranches } = branchSets(metadata, metadata.worktreePath, branch, local);
	if (
		!root || realpathSync(root) !== metadata.worktreePath || !branch ||
		(!allowedBranches.includes(branch) && !allowUnownedAttachedBranch)
	) {
		const currentBranch = branch || null;
		return {
			...metadata,
			defaultBranch,
			initialBranch: metadata.branch,
			currentBranch,
			ownedBranches,
			state: "conflict",
			clean: false,
			fresh: false,
			publication: "unpublished",
			ahead: 0,
			behind: 0,
			problem: [
				"Session branch conflict.",
				`Saved initial branch: ${metadata.branch}`,
				`Current branch: ${currentBranch ?? "detached HEAD"}`,
				`Session-owned branches: ${ownedBranches.join(", ") || "none"}`,
			].join(" "),
		};
	}

	const { clean, publication, ahead, behind } = trackingStatus(metadata.worktreePath, branch);
	const fresh =
		run(
			"git",
			[
				"merge-base",
				"--is-ancestor",
				`${metadata.remote}/${sessionBaseBranch(metadata, defaultBranch)}`,
				"HEAD",
			],
			metadata.worktreePath,
		).status === 0;
	const state = !clean
		? fresh
			? "dirty"
			: "dirty-stale"
		: fresh
			? "ready"
			: "stale";
	return {
		...metadata,
		branch,
		defaultBranch,
		initialBranch: metadata.branch,
		currentBranch: branch,
		ownedBranches,
		state,
		clean,
		fresh,
		publication,
		ahead,
		behind,
	};
}

export function sessionRemotes(metadata: SessionMetadata): string[] {
	return [...new Set([metadata.remote, ...(metadata.pr?.mode === "review" && metadata.pr.sourceRemote ? [metadata.pr.sourceRemote] : [])])];
}

export function refreshMetadataRemote(
	root: string,
	metadata: SessionMetadata,
): string {
	if (metadata.pr?.mode === "review") assertReviewSource(root, metadata.pr.sourceRemote ?? metadata.remote, metadata.pr);
	for (const remote of sessionRemotes(metadata)) {
		const fetch = run("git", ["fetch", "--prune", remote], root);
		if (fetch.status !== 0) {
			const failure = new CliError(`Failed to fetch remote ${remote}.`);
			failure.cause = fetch; throw failure;
		}
	}
	return remoteDefaultBranch(root, metadata.remote);
}

function inventoryActivityTime(metadata: SessionMetadata): number {
	return Math.max(...[metadata.createdAt, metadata.lastWorkAt ?? ""]
		.map((timestamp) => Date.parse(timestamp)).filter(Number.isFinite));
}

// One local engagement projection for list ordering/labels and inactivity age.
export function sessionActivityTree(metadata: SessionMetadata[]) {
	type Node = { metadata: SessionMetadata; activity: number; complete: boolean; limitingSlug: string; prefix: string; children: Node[] };
	const nodes: Node[] = metadata.map((record) => ({ metadata: record, activity: inventoryActivityTime(record),
		complete: Number.isFinite(Date.parse(record.createdAt)) && (record.lastWorkAt === undefined || Number.isFinite(Date.parse(record.lastWorkAt))),
		limitingSlug: record.slug, prefix: "", children: [] }));
	const byId = new Map<string, Node>();
	for (const node of nodes) {
		const id = node.metadata.sessionId;
		if (!id) continue;
		if (byId.has(id)) throw new CliError("Ambiguous session identities in creator tree; no inventory emitted.");
		byId.set(id, node);
	}
	const roots: Node[] = [];
	for (const node of nodes) {
		const creator = node.metadata.creatorConversation;
		const parent = creator ? byId.get(creator.parentSessionId) : undefined;
		if (parent) parent.children.push(node);
		else roots.push(node);
	}
	const visiting = new Set<Node>(), visited = new Set<Node>();
	function rollup(node: Node): number {
		if (visiting.has(node)) throw new CliError("Cycle in creator tree; no inventory emitted.");
		if (visited.has(node)) return node.activity;
		visiting.add(node);
		for (const child of node.children) {
			const activity = rollup(child);
			node.complete = node.complete && child.complete;
			if (activity > node.activity) { node.activity = activity; node.limitingSlug = child.limitingSlug; }
		}
		visiting.delete(node); visited.add(node);
		return node.activity;
	}
	// Visit every node so a cyclic component cannot disappear as a rootless tree.
	for (const node of nodes) rollup(node);
	const compare = (a: Node, b: Node) => b.activity - a.activity ||
		(a.metadata.slug < b.metadata.slug ? -1 : a.metadata.slug > b.metadata.slug ? 1 : 0);
	const ordered: Node[] = [];
	function append(node: Node, prefix = "", connector = "") {
		node.prefix = prefix + connector;
		ordered.push(node);
		const childPrefix = prefix + (connector ? connector === "└── " ? "    " : "│   " : "");
		const children = node.children.sort(compare);
		children.forEach((child, index) => append(child, childPrefix, index === children.length - 1 ? "└── " : "├── "));
	}
	for (const root of roots.sort(compare)) append(root);
	return ordered;
}

// Resolve aliases even when the final component is missing, without treating
// dangling symlinks or inaccessible ancestors as evidence of absence.
function canonicalResourcePath(path: string): string {
	const absolute = resolve(path);
	try {
		lstatSync(absolute);
		return realpathSync(absolute);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		try {
			if (lstatSync(absolute).isSymbolicLink()) throw new CliError("Target is a dangling symlink.");
		} catch (probe) {
			if ((probe as NodeJS.ErrnoException).code !== "ENOENT") throw probe;
		}
		const parent = dirname(absolute);
		if (parent === absolute) throw error;
		return join(canonicalResourcePath(parent), basename(absolute));
	}
}

export interface ExactInspectionContext {
	root: string;
	config: AgentSessionConfig;
	configuredRoot: string;
	commonDirectory: string;
	registrations: Set<string> | null;
	recordsBySlug: Map<string, SessionMetadata>;
	bindingsByPath: Map<string, SessionMetadata[]>;
	problem?: string;
}

// A preview may share this read-only namespace snapshot. Standalone inspection
// and every apply target create a fresh one; never reuse it across effects.
export function snapshotExactResources(root: string): ExactInspectionContext {
	const config = loadConfig(root);
	const context: ExactInspectionContext = {
		root, config, configuredRoot: canonicalResourcePath(resolveWorktreeRoot(root, config.worktree_root)),
		commonDirectory: commonGitDirectory(root), registrations: null, recordsBySlug: new Map(), bindingsByPath: new Map(),
	};
	try {
		// Git lists the primary first. Use the same registration snapshot for
		// metadata validation, including paths that need quoting without -z.
		const paths = gitRaw(root, ["worktree", "list", "--porcelain", "-z"])
			.split("\0").filter((field) => field.startsWith("worktree ")).map((field) => field.slice("worktree ".length));
		if (!paths[0]) throw new CliError("Git did not report a primary worktree.");
		context.registrations = new Set(paths.map((path) => resolve(path)));
		const topology = { primary: realpathSync(paths[0]), commonDirectory: context.commonDirectory };
		for (const record of readMetadataInventory(root, topology)) {
			context.recordsBySlug.set(record.slug, record);
			const path = canonicalResourcePath(record.worktreePath);
			context.bindingsByPath.set(path, [...(context.bindingsByPath.get(path) ?? []), record]);
		}
	} catch (error) { context.problem = String(error); }
	return context;
}

export function inspectExactResource(root: string, path: string, sharedContext?: ExactInspectionContext) {
	let worktreePath = resolve(path);
	let resourceState: "present" | "absent" | "inconsistent" | "unknown" = "unknown";
	const evidence: { filesystem: string; metadata: string; registered: boolean | null } = {
		filesystem: "unknown", metadata: "unknown", registered: null,
	};
	const sessions: SessionStatus[] = [];
	let bindingSlugs: string[] = [];
	let problem: string | undefined;
	try {
		worktreePath = canonicalResourcePath(path);
		const context = sharedContext ?? snapshotExactResources(root);
		if (context.root !== root) throw new CliError("Inspection snapshot belongs to another repository.");
		const { config, configuredRoot } = context;
		const slug = basename(worktreePath);
		validateSlug(slug);
		if (worktreePath !== join(configuredRoot, slug)) throw new CliError("Target is outside the configured managed-worktree slots.");
		try {
			const stat = lstatSync(worktreePath);
			evidence.filesystem = stat.isDirectory() ? "present" : "not-directory";
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			evidence.filesystem = "absent";
		}
		evidence.registered = context.registrations?.has(worktreePath) ?? null;
		if (context.problem) throw new CliError(context.problem);
		// A directory name supplies a slot, not ownership or absence proof.
		// Read binding metadata, never unrelated checkout Git state. Ambiguous,
		// moved or unreadable records must not manufacture an absent resource.
		const ownRecord = context.recordsBySlug.get(slug);
		const bindings = context.bindingsByPath.get(worktreePath) ?? [];
		bindingSlugs = bindings.map((binding) => binding.slug);
		const recorded = ownRecord !== undefined;
		evidence.metadata = recorded || bindings.length ? "recorded" : "absent";
		if (bindings.length > 1 || (bindings.length === 1 && bindings[0]?.slug !== slug) || (ownRecord && !bindings.includes(ownRecord))) {
			resourceState = "inconsistent";
			problem = "Managed bindings are moved or ambiguous for this exact path. Inspect the binding catalogue; no resources were changed.";
		} else if (!recorded && !evidence.registered && evidence.filesystem === "absent") {
			resourceState = "absent";
		} else if (recorded && evidence.registered && evidence.filesystem === "present") {
			const metadata = ownRecord!;
			assertConfiguredWorktreePath(root, config, metadata);
			if (canonicalResourcePath(metadata.worktreePath) !== worktreePath || commonGitDirectory(worktreePath) !== context.commonDirectory) {
				throw new CliError("Managed metadata and native checkout identity do not agree.");
			}
			const status = inspectSession(metadata);
			sessions.push(status);
			resourceState = statusCannotOperate(status) ? "inconsistent" : "present";
			problem = status.problem;
		} else {
			resourceState = "inconsistent";
			problem = "Filesystem, managed record and Git registration do not agree. Inspect with doctor; no resources were changed.";
		}
	} catch (error) {
		problem = `Cannot establish exact resource state: ${String(error)} No resources were changed.`;
	}
	return { version: 1, worktreePath, resourceState, evidence, bindingSlugs, sessions, ...(problem ? { problem } : {}) };
}

export function showExactStatus(root: string, path: string, json: boolean, options: PresentationOptions = {}, progress?: InspectionProgress): void {
	const result = inspectExactResource(root, path);
	progress?.flush();
	if (json) process.stdout.write(`${JSON.stringify(result)}\n`);
	else {
		const state = result.resourceState[0].toUpperCase() + result.resourceState.slice(1);
		const colour = result.resourceState === "present" ? 32 : result.resourceState === "absent" ? 2 : 31;
		process.stdout.write(formatStateTable(["WORKTREE", "STATE"], [[result.worktreePath, state]], options, (_row, column) => column === 1 ? colour : undefined, { table: true }));
		process.stdout.write(formatLines(["", "1 resource inspected",
			...(options.verbose && result.problem ? result.problem.split("\n").map((line) => `  ${displayText(line)}`) : []),
		]));
	}
}

// Amortize worker startup over at least three sessions per worker. Only the
// read-only, local Git phase overlaps; refresh and cleanup remain sequential.
const inspectionWorkers = 4;
async function inspectMany(root: string, commonDirectory: string, records: SessionMetadata[], progress?: InspectionProgress) {
	const statuses = new Map<string, SessionStatus>();
	const snapshot = records.length > 1 ? { commonDirectory, local: localBranches(root) } : undefined;
	if (records.length < 3 * inspectionWorkers) {
		for (const record of records) {
			progress?.update(`Inspecting ${record.slug}`);
			statuses.set(record.slug, inspectSession(record, record.defaultBranch, false, snapshot));
		}
		return statuses;
	}
	const workers: Worker[] = [];
	try {
		await Promise.all(Array.from({ length: inspectionWorkers }, (_, index) => new Promise<void>((resolve, reject) => {
			const worker = new Worker(new URL(`./inspection-worker${extname(import.meta.filename)}`, import.meta.url), {
				workerData: { records: records.filter((_, position) => position % inspectionWorkers === index), snapshot },
			});
			workers.push(worker);
			worker.on("message", (status: SessionStatus) => {
				statuses.set(status.slug, status);
				progress?.update(`Inspected ${statuses.size}/${records.length} · ${status.slug}`);
			});
			worker.once("error", (error) => reject(new CliError(error instanceof Error ? error.message : String(error))));
			worker.once("exit", (code) => code ? reject(new CliError(`Inspection worker exited with status ${code}`)) : resolve());
		})));
		return statuses;
	} finally {
		await Promise.all(workers.map((worker) => worker.terminate()));
	}
}

export async function showStatus(
	root: string,
	slug: string | undefined,
	json: boolean,
	refresh: boolean,
	options: PresentationOptions = {},
	progress?: InspectionProgress,
): Promise<void> {
	if (slug) validateSlug(slug);
	const config = loadConfig(root);
	const discovered = discoverManagedWorktrees(root, config);
	// The CLI already resolved root to the primary checkout for this inspection.
	const commonDirectory = commonGitDirectory(root);
	const records = metadataReader(root, { primary: root, commonDirectory });
	if (slug && !records.has(slug) && !discovered.has(slug)) {
		throw new CliError(`No managed session: ${slug}`);
	}
	const slugs = slug ? [slug] : [...new Set([...records.slugs(), ...discovered.keys()])].sort();
	const refreshedDefaults = new Map<string, string>();
	const pending: SessionMetadata[] = [];
	const immediate = slugs.map((sessionSlug) => {
		if (refresh) progress?.update(`Inspecting ${sessionSlug}`);
		if (!records.has(sessionSlug)) {
			const worktree = discovered.get(sessionSlug);
			return worktree
				? unrecordedStatus(worktree)
				: brokenStatus(sessionSlug, `No managed session: ${sessionSlug}`);
		}
		let metadata: SessionMetadata;
		try {
			metadata = records.read(sessionSlug);
		} catch (error) {
			const problem =
				error instanceof CliError
					? error.message
					: `Invalid session: ${sessionSlug}`;
			return brokenStatus(sessionSlug, problem);
		}
		if (!refresh) {
			pending.push(metadata);
			return undefined;
		}
		const key = JSON.stringify(sessionRemotes(metadata));
		const defaultBranch = refreshedDefaults.get(key) ?? refreshMetadataRemote(root, metadata);
		refreshedDefaults.set(key, defaultBranch);
		return inspectSession(metadata, defaultBranch);
	});
	const inspected = await inspectMany(root, commonDirectory, pending, progress);
	const statuses = immediate.map((status, i) => {
		const row = status ?? inspected.get(slugs[i]);
		if (!row) throw new CliError(`Incomplete inspection for ${slugs[i]}.`);
		return row;
	});
	const operation = readOperationLock(root) ?? null;
	progress?.flush();
	if (json) {
		process.stdout.write(
			`${JSON.stringify({ version: 1, operation, sessions: statuses })}\n`,
		);
		return;
	}
	if (operation) process.stdout.write(formatLines([
		styleText(`Operation active: ${displayText(operation.command)} (pid ${operation.pid})`, 33, options.color),
	]));
	if (statuses.length === 0) {
		process.stdout.write("No managed agent sessions.\n");
		return;
	}
	const special: Partial<Record<SessionStatus["state"], string>> = {
		broken: "Metadata needs inspection", orphaned: "Worktree missing", unrecorded: "Metadata missing", conflict: "Branch conflict",
	};
	const needsAttention = (session: SessionStatus) => session.state !== "ready" || ["unpushed", "behind", "diverged"].includes(session.publication);
	const colour = (session: SessionStatus) => special[session.state] ? 31 : needsAttention(session) ? 33 : 32;
	const state = (session: SessionStatus) => special[session.state] ?? [
		session.clean ? "Clean" : "Dirty", session.fresh ? "Fresh" : "Stale",
		session.publication[0].toUpperCase() + session.publication.slice(1),
	].join(" · ");
	const prDetail = (session: SessionStatus) => session.pr
		? [`  PR: ${displayText(pullRequestSummary(session.pr))}; base: ${displayText(session.pr.baseBranch)}`] : [];
	const details = (session: SessionStatus) => [
		`  Current branch: ${displayText(session.currentBranch ?? "unknown")}`,
		`  Initial branch: ${displayText(session.initialBranch || "unknown")}`,
		`  Owned branches: ${displayText(session.ownedBranches.join(", ") || "none")}`,
		...(session.problem ? session.problem.split("\n").map((line) => `  ${displayText(line)}`) : []),
	];
	const hasPr = statuses.some((session) => session.pr);
	process.stdout.write(formatStateTable(["SESSION", "BRANCH", "STATE", ...(hasPr ? ["PR"] : [])], statuses.map((session) =>
		[session.slug, (session.currentBranch ?? session.branch) || "unknown", state(session),
			...(hasPr ? [session.pr ? `#${session.pr.number} · ${session.pr.state}${session.pr.isDraft ? " · DRAFT" : ""}` : "—"] : [])]), options,
		(row, column) => column === 2 ? colour(statuses[row]) : column === 0 ? 1 : column === 3 ? 36 : undefined,
		{ table: true, shortenColumns: [1] }));
	if (slug && statuses[0].pr) process.stdout.write(formatLines(prDetail(statuses[0])));
	const count = statuses.filter(needsAttention).length;
	process.stdout.write(formatLines(["", `${statuses.length} session${statuses.length === 1 ? "" : "s"} · ${count} ${count === 1 ? "needs" : "need"} attention`]));
	if (options.verbose) for (const session of statuses) process.stdout.write(formatLines([
		"", `${displayText(session.slug)}:`, `  Worktree: ${displayText(session.worktreePath) || "unknown"}`, ...(!slug ? prDetail(session) : []), ...details(session),
	]));
}
