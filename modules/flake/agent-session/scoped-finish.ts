import { createHash } from "node:crypto";
import { existsSync, lstatSync, readlinkSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { inspectIgnoredData, ignoredDataProblem } from "./artifacts.ts";
import { inspectCandidate, rootKey, type Candidate } from "./batch.ts";
import { assertLocalWorktreeAbsent, assertNoWorktreeActivity, assertNotInvokingWorktree, runCleanupGit } from "./finish-guards.ts";
import { assertBranchRefsUnchanged, assertPrimaryCheckout, deleteBranchRef, ensureClean, git, gitRaw } from "./git.ts";
import { sessionBaseBranch, sharedBranchClaims, snapshotExactResources } from "./inspection.ts";
import { scopedFinishDefaults } from "./preferences.ts";
import { CliError, run, type InspectionProgress } from "./runtime.ts";
import { archiveMetadata, metadataPath, readMetadata, readMetadataInventory, unrecordedWorktree, withOperationLock } from "./sessions.ts";
import { assertTreeBranchUnchanged, deleteTreeBranch, inspectTreeBranches, type TreeBranch } from "./tree-branches.ts";
import type { BatchFinishOptions, ProgressReporter, SessionMetadata } from "./types.ts";

const scopedInspectionOptions: BatchFinishOptions = {
	inactiveFor: "explicit-tree", inactiveMs: 0, exclusions: [], json: false, dryRun: true, yes: false,
};

function assertNoWorktreeGitOperation(gitDirectory: string): void {
	if (["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "rebase-merge", "rebase-apply", "sequencer", "BISECT_START"].some((name) => existsSync(join(gitDirectory, name)))) {
		throw new CliError("A Git operation is in progress; complete or abort it before finishing.");
	}
}

function dirtyFinishEvidence(worktree: string, changes: NonNullable<NonNullable<Candidate["git"]>["changes"]>): string {
	assertNoWorktreeGitOperation(git(worktree, ["rev-parse", "--absolute-git-dir"]));
	const paths = [...new Set(changes.flatMap(({ path, originalPath }) => originalPath ? [path, originalPath] : [path]))].sort();
	const files = paths.map((path) => {
		const parts = path.split("/");
		let current = worktree;
		for (const [index, part] of parts.entries()) {
			if (!part || part.includes("\uFFFD") || [".", "..", ".git"].includes(part.toLowerCase())) throw new CliError(`Cannot safely review changed path: ${path}`);
			current = join(current, part);
			let stat;
			try { stat = lstatSync(current, { bigint: true }); }
			catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return [path, "absent"]; throw error; }
			if (index < parts.length - 1 && stat.isDirectory()) continue;
			if (index === parts.length - 1) {
				if (stat.isSymbolicLink()) return [path, "link", readlinkSync(current, { encoding: "buffer" }).toString("hex")];
				if (stat.isFile()) return [path, stat.mode.toString(), git(worktree, ["hash-object", "--no-filters", "--", current])];
			}
			throw new CliError(`Cannot safely review changed path: ${path}`);
		}
	});
	return createHash("sha256").update(JSON.stringify([changes, files, gitRaw(worktree, ["ls-files", "--stage", "-z"])])).digest("hex");
}

export function inspectScopedFinish(root: string, invocationRoot: string, slug: string, defaults: ReturnType<typeof scopedFinishDefaults>, reviewDirty = false, report?: ProgressReporter) {
	assertPrimaryCheckout(root);
	ensureClean(root);
	const context = snapshotExactResources(root);
	const candidate = inspectCandidate(root, invocationRoot, slug, scopedInspectionOptions,
		Date.now(), undefined, report, context, false, "worktree-history", reviewDirty, true);
	const target = candidate.snapshot;
	const changes = candidate.git?.changes ?? [];
	let dirtyEvidence: string | undefined, dirtyProblem: string | undefined;
	if (reviewDirty && target && changes.length) {
		try { dirtyEvidence = dirtyFinishEvidence(target.worktreePath, changes); }
		catch (error) { dirtyProblem = error instanceof Error ? error.message : String(error); }
	}
	const metadata = context.recordsBySlug.get(slug);
	const branchClaims = sharedBranchClaims([...context.recordsBySlug.values()]);
	const shared = new Set(branchClaims.filter(({ claims }) => claims.some((claim) => claim.slug === slug)).map(({ name }) => name));
	const branches = target && !defaults.keepBranches ? inspectTreeBranches(root, [target], defaults.mergeBranches).map((branch) => {
		const reason = metadata?.version !== 3 ? "legacy ownership is not verified"
			: shared.has(branch.name) ? "shared ownership claim" : branch.reason;
		return { ...branch, reason };
	}) : [];
	const unmerged = branches.filter((branch) => branch.reason === "unmerged");
	const knownNames = [...new Set([...(metadata?.branches?.map(({ name }) => name) ?? []), ...(candidate.git?.currentBranch ? [candidate.git.currentBranch] : [])])];
	const reviewedRefs = target && metadata ? Object.fromEntries(knownNames.flatMap((name) => {
		if (metadata.version === 3 && candidate.git?.ownedBranches.includes(name)) return [];
		const tip = target.branches[name] ?? run("git", ["show-ref", "--verify", "--hash", `refs/heads/${name}`], root).stdout;
		return /^[a-f0-9]{40,64}$/.test(tip) ? [[name, tip]] : [];
	})) : {};
	const reviewedBranches = target && Object.keys(reviewedRefs).length ? inspectTreeBranches(root, [{ ...target, branches: reviewedRefs }], defaults.mergeBranches, true).map((branch) =>
		otherSessionReferences(context.recordsBySlug.values(), slug, branch.name) ? { ...branch,
			reason: [branch.reason === branch.mergeStatus ? undefined : branch.reason, "referenced by another session"].filter(Boolean).join(" · ") } : branch) : [];
	const artifacts = candidate.ignoredData?.approvedArtifacts ?? [];
	const detached = candidate.git?.currentBranch === null;
	// A detached tip can become unreachable even though the checkout is clean.
	const record = metadata ? lstatSync(metadataPath(root, slug), { bigint: true }) : undefined;
	const duplicateIdentity = metadata?.sessionId && [...context.recordsBySlug.values()].some((entry) =>
		entry.slug !== slug && entry.sessionId === metadata.sessionId);
	const recordProblem = record && (!record.isFile() || !process.getuid || record.uid !== BigInt(process.getuid()))
		? "Session record is not a regular file owned by the current user."
		: duplicateIdentity ? "Session identity is claimed by another record." : undefined;
	const ready = Boolean(target && record && !recordProblem && !detached && !dirtyProblem);
	const children = metadata?.sessionId && !duplicateIdentity && !context.problem ? [...context.recordsBySlug.values()]
		.filter((entry) => entry.sessionId && entry.parentSessionId === metadata.sessionId)
		.sort((a, b) => a.slug.localeCompare(b.slug)) : [];
	return { candidate, target, metadata, branches, unmerged, reviewedBranches, artifacts, ready, recordProblem, children, changes, dirtyEvidence, dirtyProblem,
		rootIdentity: ready ? JSON.stringify([rootKey(root), record!.dev.toString(), record!.ino.toString()]) : undefined };
}

export type ScopedFinishPlan = ReturnType<typeof inspectScopedFinish>;
export type ScopedFinishDefaults = ReturnType<typeof scopedFinishDefaults>;

export type ScopedSelection = { plan: ScopedFinishPlan; discard: boolean; deleteUnmerged: Set<string>; keepBranches?: Set<string>; reviewedDeletes?: Set<string> };

function otherSessionReferences(records: Iterable<SessionMetadata>, slug: string, name: string): boolean {
	for (const record of records) if (record.slug !== slug && (record.branch === name || record.branches?.some((entry) => entry.name === name))) return true;
	return false;
}

export function canReviewBranch(branch: TreeBranch): boolean { return !branch.reason || branch.reason === "unmerged"; }

function scopedReviewedDeletes(selection: ScopedSelection): TreeBranch[] {
	return selection.plan.reviewedBranches.filter((branch) => selection.reviewedDeletes?.has(branch.name) && canReviewBranch(branch));
}

function assertReviewedBranch(root: string, branch: TreeBranch, allowedWorktrees: Set<string>, defaults: ScopedFinishDefaults): void {
	const metadata = readMetadata(root, branch.metadata.slug);
	if (metadata.sessionId !== branch.metadata.sessionId || metadata.createdAt !== branch.metadata.createdAt || metadata.worktreePath !== branch.metadata.worktreePath ||
		[metadata.defaultBranch, sessionBaseBranch(metadata), git(root, ["branch", "--show-current"]), ...defaults.mergeBranches].includes(branch.name) ||
		otherSessionReferences(readMetadataInventory(root), metadata.slug, branch.name) ||
		run("git", ["symbolic-ref", "--quiet", `refs/heads/${branch.name}`], root).status !== 1) {
		throw new CliError(`Branch protection or session binding changed: ${branch.name}; preserved.`);
	}
	assertBranchRefsUnchanged(root, branch, allowedWorktrees, branch.reason === "unmerged");
}

function scopedBranchDeletes(selection: ScopedSelection) {
	return selection.plan.branches.filter((branch) => !selection.keepBranches?.has(branch.name) &&
		(!branch.reason || selection.deleteUnmerged.has(branch.name)));
}

// All selected scopes must still agree before the first native effect. Recheck
// a target again just before its own effect: Git and unmanaged processes don't
// take our lifecycle lock.
function assertScopedFinishUnchanged(root: string, invocationRoot: string, selection: ScopedSelection, defaults: ScopedFinishDefaults): void {
	const { plan, discard, deleteUnmerged } = selection;
	const current = inspectScopedFinish(root, invocationRoot, plan.candidate.slug, defaults, discard);
	if (!current.ready || current.dirtyEvidence !== plan.dirtyEvidence || current.target?.fingerprint !== plan.target?.fingerprint || current.rootIdentity !== plan.rootIdentity ||
		JSON.stringify(current.branches) !== JSON.stringify(plan.branches) || JSON.stringify(defaults) !== JSON.stringify(scopedFinishDefaults())) {
		throw new CliError(`Finish readiness or scope changed for ${plan.candidate.slug}; review it again.`);
	}
	const allowedWorktrees = new Set([plan.target!.worktreePath]);
	for (const branch of scopedBranchDeletes(selection)) {
		assertTreeBranchUnchanged(root, branch, allowedWorktrees, deleteUnmerged.has(branch.name));
	}
	for (const branch of scopedReviewedDeletes(selection)) {
		if (!current.reviewedBranches.some((entry) => JSON.stringify(entry) === JSON.stringify(branch))) {
			throw new CliError(`Reviewed branch changed: ${branch.name}; review it again.`);
		}
		assertReviewedBranch(root, branch, allowedWorktrees, defaults);
	}
}

export type ScopedApplyProgress = Pick<InspectionProgress, "update" | "flush"> & {
	asset?(slug: string, type: string, state: string, id?: string): void;
	finished?(slug: string): void;
	notAttempted?(slugs: string[]): void;
};

function applyScopedFinish(root: string, selection: ScopedSelection, defaults: ScopedFinishDefaults, progress: ScopedApplyProgress): void {
	const { plan, discard } = selection;
	const { target, metadata } = plan;
	const slug = plan.candidate.slug;
	progress.update(`Removing worktree · ${slug}`);
	const interrupted = assertNoWorktreeActivity(metadata!, true).map(({ id, pid, hostname, startedAt }) => ({ id, pid, hostname, startedAt }));
	progress.asset?.(slug, "Worktree", "Removing");
	runCleanupGit(root, ["worktree", "remove", ...(discard ? ["--force"] : []), target!.worktreePath], `Could not remove the local worktree for ${slug}.`, Boolean(progress.asset));
	progress.asset?.(slug, "Worktree", "Removed");
	progress.asset?.(slug, "Local artifact", "Removed");
	try {
		for (const branch of scopedBranchDeletes(selection)) {
			progress.asset?.(slug, "Local branch", "Deleting", branch.name);
			progress.update(`Deleting branch · ${branch.name}`);
			deleteTreeBranch(root, branch, selection.deleteUnmerged.has(branch.name));
			progress.asset?.(slug, "Local branch", "Deleted", branch.name);
		}
		for (const branch of scopedReviewedDeletes(selection)) {
			progress.asset?.(slug, "Local branch", "Deleting", branch.name);
			progress.update(`Deleting reviewed branch · ${branch.name}`);
			assertReviewedBranch(root, branch, new Set(), defaults);
			deleteBranchRef(root, branch, branch.reason === "unmerged");
			progress.asset?.(slug, "Local branch", "Deleted", branch.name);
		}
		progress.update(`${defaults.archiveRecord ? "Archiving" : "Deleting"} record · ${slug}`);
		if (defaults.archiveRecord) archiveMetadata(root, metadata!, interrupted);
		else unlinkSync(metadataPath(root, slug));
		progress.asset?.(slug, "Session record", defaults.archiveRecord ? "Archived" : "Deleted");
	} catch (error) {
		throw new CliError(`Worktree for ${slug} removed, but finish did not complete: ${error instanceof Error ? error.message : String(error)}\nInspect the remaining local assets before retrying.`);
	}
	progress.flush();
}

export function applyScopedFinishSelection(root: string, invocationRoot: string, selected: ScopedSelection[], defaults: ScopedFinishDefaults, progress: ScopedApplyProgress): number {
	const check = (entry: ScopedSelection, index: number, label: string) => {
		progress.update(`${label} ${index + 1}/${selected.length} · ${entry.plan.candidate.slug}`);
		assertScopedFinishUnchanged(root, invocationRoot, entry, defaults);
	};
	progress.update("Checking finish plan");
	return withOperationLock(root, "finish", () => {
		try { for (const [index, entry] of selected.entries()) check(entry, index, "Checking"); }
		catch (error) { throw new CliError(`${error instanceof Error ? error.message : String(error)} No local assets removed.`); }
		for (const [index, entry] of selected.entries()) {
			try {
				if (selected.length > 1) check(entry, index, "Rechecking");
				applyScopedFinish(root, entry, defaults, progress);
				progress.finished?.(entry.plan.candidate.slug);
			} catch (error) {
				progress.flush();
				const remaining = selected.slice(index + 1).map(({ plan }) => plan.candidate.slug);
				if (remaining.length) progress.notAttempted?.(remaining);
				throw error;
			}
		}
		return 0;
	});
}

export function inspectUnrecordedRelease(root: string, invocationRoot: string, slug: string) {
	assertPrimaryCheckout(root);
	ensureClean(root, true);
	const target = unrecordedWorktree(root, slug);
	assertNotInvokingWorktree(target, invocationRoot);
	const context = snapshotExactResources(root);
	if (context.problem) throw new CliError(`Cannot verify the session binding catalogue: ${context.problem}`);
	if (context.recordsBySlug.has(slug) || context.bindingsByPath.has(target.worktreePath) || !context.registrations?.has(target.worktreePath)) {
		throw new CliError("The worktree binding is ambiguous or changed; nothing can be removed.");
	}
	const { worktreePath, currentBranch, gitDirectory } = target;
	const checkout = lstatSync(worktreePath, { bigint: true });
	const native = lstatSync(gitDirectory, { bigint: true });
	const uid = process.getuid?.();
	if (uid === undefined || checkout.uid !== BigInt(uid) || native.uid !== BigInt(uid) || !native.isDirectory()) {
		throw new CliError("Cannot verify same-user ownership of the worktree and Git registration.");
	}
	if (!currentBranch || git(root, ["rev-parse", "--verify", `refs/heads/${currentBranch}`]) !== target.head) {
		throw new CliError("HEAD is not retained by the checked-out local branch; nothing can be removed.");
	}
	assertNoWorktreeGitOperation(gitDirectory);
	if (gitRaw(worktreePath, ["--no-optional-locks", "status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignore-submodules=none"])) {
		throw new CliError("Uncommitted changes; unrecorded worktrees cannot discard local work here.");
	}
	if (gitRaw(worktreePath, ["ls-files", "--stage", "-z"]).split("\0").some((entry) => entry.startsWith("160000 "))) {
		throw new CliError("Submodule worktrees require separate review.");
	}
	const config = context.config;
	const ignored = inspectIgnoredData(root, worktreePath, config.local_links, config.disposable_paths, undefined, config.generated_links);
	if (!ignored.safe) throw new CliError(ignoredDataProblem(ignored));
	assertNoWorktreeActivity(target);
	return { target, artifacts: ignored.approvedArtifacts, fingerprint: createHash("sha256").update(JSON.stringify([
		rootKey(root), target, native.dev.toString(), native.ino.toString(), ignored,
	])).digest("hex") };
}

export function applyUnrecordedRelease(root: string, invocationRoot: string, slug: string, plan: ReturnType<typeof inspectUnrecordedRelease>): void {
	withOperationLock(root, "finish", () => {
		try {
			const current = inspectUnrecordedRelease(root, invocationRoot, slug);
			if (current.fingerprint !== plan.fingerprint) throw new CliError("Reviewed worktree changed; review it again.");
		} catch (error) { throw new CliError(`${error instanceof Error ? error.message : String(error)} No local assets removed.`); }
		const { worktreePath } = plan.target;
		runCleanupGit(root, ["worktree", "remove", worktreePath], "Could not remove the unrecorded worktree; inspect its current state.");
		try { assertLocalWorktreeAbsent(root, worktreePath); }
		catch (error) { throw new CliError(`Worktree removal unconfirmed. ${String(error)}`); }
	});
}
