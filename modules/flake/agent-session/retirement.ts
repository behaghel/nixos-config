import { createHash } from "node:crypto";
import { closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { sessionCommand } from "./arguments.ts";
import { inspectIgnoredData, ignoredDataProblem, type IgnoredDataInspection } from "./artifacts.ts";
import { commonGitDirectory, git, gitRaw } from "./git.ts";
import { inspectExactResource, type ExactInspectionContext } from "./inspection.ts";
import { assertConfiguredWorktreePath, inspectActiveOperation, loadConfig, metadataPath, readMetadata } from "./sessions.ts";
import { CliError, run } from "./runtime.ts";
import type { ProgressReporter, SessionMetadata } from "./types.ts";

export interface Target {
	slug: string;
	worktreePath: string;
	metadataHash: string;
	branches: Record<string, string>;
	fingerprint: string;
}

export interface ActivityEvidence {
	lastWorkAt: string | null;
	limitingEvidence: string | null;
	sources: string[];
	observations: { source: string; timestamp: string }[];
	filesChecked: number;
	complete: boolean;
	inactive: boolean | null;
	problems: string[];
}

export interface ProcessSnapshot {
	observedAt: string;
	entries: { pid: number; path: string }[];
	problem?: string;
}

export interface Candidate {
	slug: string;
	worktreePath?: string;
	reason: string;
	problem?: string;
	blockers: { reason: string; problem?: string }[];
	inspectionComplete: boolean;
	activity?: ActivityEvidence;
	ignoredData?: IgnoredDataInspection;
	resource?: { state: string; evidence: unknown; bindingSlugs: string[] };
	git?: { state: string; currentBranch: string | null; ownedBranches: string[]; clean: boolean | null; changes: { status: string; path: string; originalPath?: string }[] | null };
	processEvidence?: { observedAt: string; source: string; pids: number[]; operations: unknown[]; problem?: string };
	snapshot?: Target;
}

export interface Outcome {
	slug: string;
	worktreePath: string;
	outcome: "finished" | "absent" | "refused" | "uncertain";
	reason: string;
	problem?: string;
	inspection?: Omit<Candidate, "snapshot">;
}

// Same-user cwd evidence supplements managed activity records, not arbitrary
// editors with cwd elsewhere, detached jobs, other users or remote processes.
function processDirectories(): { pid: number; path: string }[] {
	if (!process.getuid) throw new CliError("Process cwd evidence is unavailable on this platform.");
	const result = run("lsof", ["-n", "-P", "-a", "-d", "cwd", "-u", String(process.getuid()), "-F0pn"], process.cwd());
	if (result.status !== 0 || result.stderr) throw new CliError("Cannot establish process cwd evidence; check lsof availability and permissions.");
	const directories: { pid: number; path: string }[] = [];
	let pid: number | undefined;
	let hasCwd = false;
	for (const raw of result.stdout.split("\0")) {
		const field = raw.replace(/^\n/, "");
		if (!field) continue;
		if (/^p\d+$/.test(field)) {
			if (pid !== undefined && !hasCwd) throw new CliError("Incomplete process cwd evidence.");
			pid = Number(field.slice(1)); hasCwd = false;
			if (!Number.isSafeInteger(pid) || pid <= 0) throw new CliError("Unrecognized process cwd evidence.");
		} else if (field === "fcwd" && pid !== undefined) {
			continue;
		} else if (field.startsWith("n/") && pid !== undefined && !hasCwd) {
			directories.push({ pid, path: field.slice(1) }); hasCwd = true;
		} else throw new CliError("Unrecognized process cwd evidence.");
	}
	if (pid !== undefined && !hasCwd) throw new CliError("Incomplete process cwd evidence.");
	if (!directories.length) throw new CliError("Process cwd evidence was empty or unrecognized.");
	return directories;
}

export function completeActivity(evidence: ActivityEvidence, now: number, inactiveMs: number): ActivityEvidence {
	for (const observation of evidence.observations) {
		if (!evidence.lastWorkAt || Date.parse(observation.timestamp) > Date.parse(evidence.lastWorkAt)) {
			evidence.lastWorkAt = observation.timestamp; evidence.limitingEvidence = observation.source;
		}
	}
	evidence.complete = evidence.problems.length === 0 && evidence.lastWorkAt !== null;
	evidence.inactive = evidence.complete ? Date.parse(evidence.lastWorkAt!) <= now - inactiveMs : null;
	return evidence;
}

// Explicit non-age cleanup retains its existing conservative inspection evidence.
function latestObservedWork(metadata: SessionMetadata, branches: string[], now: number, inactiveMs: number): ActivityEvidence {
	const evidence: ActivityEvidence = {
		lastWorkAt: null, limitingEvidence: null, filesChecked: 0, complete: true, inactive: null, problems: [], observations: [],
		sources: ["creation", ...(metadata.lastWorkAt ? ["managed-work"] : []), "checkout-and-owned-branch-reflogs", "working-file-mtimes"],
	};
	const observe = (source: string, timestamp: number) => {
		if (!Number.isFinite(timestamp) || Math.abs(timestamp) > 8.64e15) { evidence.problems.push(`Invalid timestamp: ${source}`); return; }
		evidence.observations.push({ source, timestamp: new Date(timestamp).toISOString() });
	};
	observe("creation", Date.parse(metadata.createdAt));
	if (metadata.lastWorkAt) observe("managed-work", Date.parse(metadata.lastWorkAt));
	// Reflog event time, not the commit timestamp: checking out an old commit
	// is recent activity even though its author/committer dates are old.
	for (const revision of ["HEAD", ...branches]) {
		try {
			const entries = git(metadata.worktreePath, ["reflog", "show", "--date=unix", "--format=%gD", revision]);
			let latest: number | undefined;
			for (const entry of entries ? entries.split("\n") : []) {
				const match = entry.match(/@\{(\d+)\}$/);
				if (!match) throw new CliError("Unrecognized reflog activity evidence.");
				latest = Math.max(latest ?? 0, Number(match[1]) * 1000);
			}
			if (latest !== undefined) observe(`reflog:${revision}`, latest);
		} catch (error) { evidence.problems.push(`reflog:${revision}: ${String(error)}`); }
	}
	try {
		const files = gitRaw(metadata.worktreePath, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"]);
		let latestFile: { path: string; timestamp: number } | undefined;
		for (const file of [...new Set(files.split("\0").filter(Boolean))].sort()) {
			try {
				const timestamp = lstatSync(join(metadata.worktreePath, file)).mtimeMs;
				evidence.filesChecked++;
				if (!latestFile || timestamp > latestFile.timestamp) latestFile = { path: file, timestamp };
			} catch (error) { evidence.problems.push(`file:${file}: ${String(error)}`); }
		}
		if (latestFile) observe(`file:${latestFile.path}`, latestFile.timestamp);
	} catch (error) { evidence.problems.push(`working-file-mtimes: ${String(error)}`); }
	return completeActivity(evidence, now, inactiveMs);
}

export function captureProcesses(): ProcessSnapshot {
	const observedAt = new Date().toISOString();
	try { return { observedAt, entries: processDirectories() }; }
	catch (error) { return { observedAt, entries: [], problem: String(error) }; }
}

// Shared by batch and single-session non-forced cleanup. Every unsettled
// operation blocks: PID absence means interruption, not successful completion.
export function inspectWorktreeActivity(metadata: Pick<SessionMetadata, "slug" | "worktreePath" | "activeOperations">, snapshot = captureProcesses(), allowInterrupted = false) {
	const blockers: Candidate["blockers"] = [];
	const operations = (metadata.activeOperations ?? []).map((operation) => {
		const observation = inspectActiveOperation(operation);
		if (!allowInterrupted || observation.state !== "interrupted") blockers.push({ reason: observation.state === "live" ? "live-operation" : "uncertain-operation",
			problem: `Managed operation ${operation.id} (pid ${operation.pid}, ${operation.hostname}): ${observation.state}${observation.problem ? ` (${observation.problem})` : ""}${observation.state === "interrupted" ? `; review with ${sessionCommand(metadata.slug, "activity reconcile")}` : ""}` });
		return { ...operation, ...observation };
	});
	const pids = snapshot.entries.filter((entry) => entry.path === metadata.worktreePath || entry.path.startsWith(`${metadata.worktreePath}/`)).map((entry) => entry.pid);
	if (snapshot.problem) blockers.push({ reason: "unknown-process-evidence", problem: snapshot.problem });
	if (pids.length) blockers.push({ reason: "live-cwd" });
	return { snapshot, operations, pids, blockers };
}

function workingChanges(worktree: string) {
	const fields = gitRaw(worktree, ["--no-optional-locks", "status", "--porcelain=v1", "-z", "--untracked-files=all"]).split("\0");
	const changes: { status: string; path: string; originalPath?: string }[] = [];
	for (let index = 0; index < fields.length; index++) {
		const field = fields[index]!;
		if (!field) continue;
		if (field.length < 4 || field[2] !== " ") throw new CliError("Unrecognized working-tree status evidence.");
		const status = field.slice(0, 2);
		const change: { status: string; path: string; originalPath?: string } = { status, path: field.slice(3) };
		if (/[RC]/.test(status)) {
			const originalPath = fields[++index];
			if (!originalPath) throw new CliError("Incomplete rename/copy status evidence.");
			change.originalPath = originalPath;
		}
		changes.push(change);
	}
	return changes;
}

function hash(value: string): string {
	return createHash("sha256").update(value).digest("hex");
}

function identity(path: string): string[] {
	const stat = lstatSync(path, { bigint: true });
	return [stat.dev.toString(), stat.ino.toString()];
}

export function rootKey(root: string): string {
	const common = commonGitDirectory(root);
	return hash(JSON.stringify([root, identity(root), common, identity(common), loadConfig(root)]));
}

function metadataHash(root: string, slug: string, commonDirectory?: string): string {
	const path = commonDirectory ? join(commonDirectory, "agent-session", "sessions", `${slug}.json`) : metadataPath(root, slug);
	return hash(readFileSync(path, "utf8"));
}

interface CandidateInspection {
	now?: number;
	processes?: ProcessSnapshot;
	report?: ProgressReporter;
	context?: ExactInspectionContext;
	branchScope?: "owned" | "worktree-history";
	reviewDirty?: boolean;
	allowInterrupted?: boolean;
	excluded?: boolean;
	// Only age-selected cleanup supplies this. Explicit finish uses its own
	// conservative reflog and working-file evidence with no age requirement.
	inactivityEvidence?: (metadata: SessionMetadata, now: number) => ActivityEvidence;
}

export function inspectCandidate(root: string, invocationRoot: string, slug: string, {
	now = Date.now(), processes, report, context: sharedContext, branchScope = "owned",
	reviewDirty = false, allowInterrupted = false, excluded = false, inactivityEvidence,
}: CandidateInspection = {}): Candidate {
	const candidate: Candidate = { slug, reason: "eligible", blockers: [], inspectionComplete: true };
	const block = (reason: string, problem?: string) => candidate.blockers.push({ reason, ...(problem ? { problem } : {}) });
	const finish = () => {
		const priority = ["excluded", "invoking-worktree", "unresolved-resource", "dirty", "uncertain-operation", "live-operation", "unknown-process-evidence", "live-cwd", "other-owner", "ignored-local-data", "unknown-activity", "recent-activity", "worktree-locked", "submodules", "unresolved-evidence"];
		candidate.blockers.sort((a, b) => priority.indexOf(a.reason) - priority.indexOf(b.reason));
		candidate.reason = candidate.blockers[0]?.reason ?? "eligible";
		if (candidate.blockers.length) candidate.problem = candidate.blockers.map((item) => item.problem ?? item.reason).join("; ");
		return candidate;
	};
	if (excluded) {
		block("excluded"); candidate.inspectionComplete = false;
		return finish();
	}
	try {
		const config = sharedContext?.config ?? loadConfig(root);
		const metadata = sharedContext ? sharedContext.recordsBySlug.get(slug) : readMetadata(root, slug);
		if (!metadata) throw new CliError(`No managed session: ${slug}`);
		assertConfiguredWorktreePath(root, config, metadata);
		candidate.worktreePath = metadata.worktreePath;
		if (metadata.worktreePath === invocationRoot) block("invoking-worktree");
		const exact = inspectExactResource(root, metadata.worktreePath, sharedContext);
		candidate.resource = { state: exact.resourceState, evidence: exact.evidence, bindingSlugs: exact.bindingSlugs };
		const status = exact.sessions[0];
		// Historical selection does not manufacture branch ownership. It permits
		// review of a different checked-out branch only after proving the same
		// uniquely bound native worktree. Every other resource/activity guard stays.
		const reviewedConflict = branchScope === "worktree-history" && status?.state === "conflict" && status.currentBranch &&
			exact.bindingSlugs.length === 1 && exact.bindingSlugs[0] === slug &&
			exact.evidence.registered === true && exact.evidence.filesystem === "present" &&
			realpathSync(git(metadata.worktreePath, ["rev-parse", "--show-toplevel"])) === metadata.worktreePath;
		if (exact.resourceState !== "present" && !reviewedConflict) block("unresolved-resource", exact.problem);
		// A returned session proves the physical checkout identity, even when its
		// current branch conflicts. Without it, do not inspect an unsafe path.
		if (!status) { candidate.inspectionComplete = false; return finish(); }
		candidate.git = { state: status.state, currentBranch: status.currentBranch, ownedBranches: status.ownedBranches, clean: null, changes: null };
		try {
			const changes = status.clean ? [] : workingChanges(metadata.worktreePath);
			candidate.git.clean = changes.length === 0; candidate.git.changes = changes;
			if (changes.length) block("dirty");
		} catch (error) { candidate.inspectionComplete = false; block("unresolved-evidence", `Working-tree status unavailable: ${String(error)}`); }
		candidate.activity = inactivityEvidence ? inactivityEvidence(metadata, now) : latestObservedWork(metadata, status.ownedBranches, now, 0);
		if (!candidate.activity.complete) { candidate.inspectionComplete = false; block("unknown-activity", candidate.activity.problems.join("; ")); }
		else if (inactivityEvidence && !candidate.activity.inactive) block("recent-activity");
		candidate.ignoredData = inspectIgnoredData(root, metadata.worktreePath, config.local_links, config.disposable_paths,
			(path, entries) => report?.(`inspect-metadata-chunk:${slug}`, "completed", `${path}: ${entries} metadata entries scanned so far`), config.generated_links);
		if (!candidate.ignoredData.complete) candidate.inspectionComplete = false;
		if (!candidate.ignoredData.safe) block("ignored-local-data", ignoredDataProblem(candidate.ignoredData));
		const stat = lstatSync(metadata.worktreePath);
		if (process.getuid && stat.uid !== process.getuid()) block("other-owner");
		let gitDirectory: string | undefined;
		try {
			gitDirectory = realpathSync(git(metadata.worktreePath, ["rev-parse", "--absolute-git-dir"]));
			try { lstatSync(join(gitDirectory, "locked")); block("worktree-locked"); }
			catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
			if (git(metadata.worktreePath, ["ls-files", "--stage"]).split("\n").some((line) => line.startsWith("160000 "))) block("submodules", "Submodule worktrees require separate review.");
		} catch (error) { candidate.inspectionComplete = false; block("unresolved-evidence", `Native worktree evidence unavailable: ${String(error)}`); }
		// Preview shares one observed process catalogue. Apply captures a fresh
		// one here, after potentially expensive metadata work, for each target.
		const activity = inspectWorktreeActivity(metadata, processes, allowInterrupted);
		candidate.processEvidence = { observedAt: activity.snapshot.observedAt, source: processes ? "preview-snapshot" : "apply-recheck", pids: activity.pids, operations: activity.operations, ...(activity.snapshot.problem ? { problem: activity.snapshot.problem } : {}) };
		if (activity.snapshot.problem) candidate.inspectionComplete = false;
		for (const blocker of activity.blockers) block(blocker.reason, blocker.problem);
		if (candidate.blockers.every(({ reason }) => reviewDirty && reason === "dirty")) {
			const branches = Object.fromEntries([...new Set([...status.ownedBranches, status.currentBranch!])].sort()
				.map((branch) => [branch, git(root, ["rev-parse", "--verify", `refs/heads/${branch}`])]));
			const snapshot = { slug, worktreePath: metadata.worktreePath, metadataHash: metadataHash(root, slug, sharedContext?.commonDirectory), branches };
			const fingerprint = hash(JSON.stringify([
				snapshot, identity(metadata.worktreePath), gitDirectory, identity(gitDirectory!),
				git(metadata.worktreePath, ["rev-parse", "--verify", "HEAD"]), candidate.activity, candidate.ignoredData,
			]));
			candidate.snapshot = { ...snapshot, fingerprint };
		}
	} catch (error) { candidate.inspectionComplete = false; block("unresolved-evidence", String(error)); }
	return finish();
}

interface Journal {
	version: 1;
	receiptHash: string;
	started: Record<string, string>;
}

export function journalStore(root: string, targets: readonly Target[], token: string) {
	const directory = join(commonGitDirectory(root), "agent-session", "retirements");
	const receiptHash = hash(token);
	const path = join(directory, `${receiptHash}.json`);
	let journal: Journal = { version: 1, receiptHash, started: {} };
	try {
		const stat = lstatSync(directory);
		if (!stat.isDirectory() || stat.isSymbolicLink()) throw new CliError("Invalid retirement journal directory.");
		try {
			const file = lstatSync(path);
			if (!file.isFile() || file.isSymbolicLink()) throw new CliError("Invalid retirement journal file.");
			const value = JSON.parse(readFileSync(path, "utf8")) as Journal;
			if (value.version !== 1 || value.receiptHash !== receiptHash || !value.started || typeof value.started !== "object" || Array.isArray(value.started) ||
				Object.entries(value.started).some(([slug, fingerprint]) => !targets.some((target) => target.slug === slug && target.fingerprint === fingerprint))) throw new CliError("Invalid retirement journal content.");
			journal = value;
		} catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
	} catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
	return {
		started: (target: Target) => journal.started[target.slug] === target.fingerprint,
		start: (target: Target) => {
			mkdirSync(directory, { recursive: true });
			if (!lstatSync(directory).isDirectory() || lstatSync(directory).isSymbolicLink()) throw new CliError("Invalid retirement journal directory.");
			journal.started[target.slug] = target.fingerprint;
			const temporary = `${path}.tmp.${process.pid}`;
			let fd: number | undefined;
			try {
				fd = openSync(temporary, "wx", 0o600);
				writeFileSync(fd, `${JSON.stringify(journal)}\n`);
				fsyncSync(fd);
				closeSync(fd); fd = undefined;
				renameSync(temporary, path);
				const directoryFd = openSync(directory, "r");
				try { fsyncSync(directoryFd); } finally { closeSync(directoryFd); }
			} finally {
				if (fd !== undefined) closeSync(fd);
				rmSync(temporary, { force: true });
			}
		},
	};
}

export function residualRecord(root: string, target: Target, exact: ReturnType<typeof inspectExactResource>): boolean {
	return exact.resourceState === "inconsistent" && exact.evidence.filesystem === "absent" && exact.evidence.registered === false &&
		exact.bindingSlugs.length === 1 && exact.bindingSlugs[0] === target.slug && metadataHash(root, target.slug) === target.metadataHash &&
		readMetadata(root, target.slug).worktreePath === target.worktreePath;
}

// Call only after the workflow has revalidated its approval and journaled the start.
export function removeRetirementWorktree(root: string, target: Target): Outcome {
	const removed = run("git", ["worktree", "remove", "--", target.worktreePath], root);
	return removed.status === 0 ? completeRemoval(root, target, false)
		: { slug: target.slug, worktreePath: target.worktreePath, outcome: "uncertain", reason: "native-removal-unconfirmed",
			problem: [removed.stdout, removed.stderr, removed.errorCode].filter(Boolean).join("\n") };
}

export function completeRemoval(root: string, target: Target, reconciled: boolean): Outcome {
	const base = { slug: target.slug, worktreePath: target.worktreePath };
	const exact = inspectExactResource(root, target.worktreePath);
	if (!residualRecord(root, target, exact)) return { ...base, outcome: "uncertain", reason: "residual-evidence-changed", problem: exact.problem ?? "Expected unique unchanged metadata and confirmed native/filesystem absence." };
	for (const [branch, revision] of Object.entries(target.branches)) {
		if (git(root, ["rev-parse", "--verify", `refs/heads/${branch}`]) !== revision) return { ...base, outcome: "uncertain", reason: "branch-evidence-changed" };
	}
	unlinkSync(metadataPath(root, target.slug));
	const confirmed = inspectExactResource(root, target.worktreePath);
	return confirmed.resourceState === "absent"
		? { ...base, outcome: "finished", reason: reconciled ? "reconciled-removal" : "confirmed-removal" }
		: { ...base, outcome: "uncertain", reason: "removal-not-confirmed", problem: confirmed.problem };
}
