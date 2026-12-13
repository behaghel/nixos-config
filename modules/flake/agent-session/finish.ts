import { createHash } from "node:crypto";
import { FinishOutput, type CleanupScope } from "./finish-output.ts";
import { inspectReconciliation } from "./activity.ts";
import { assertLocalWorktreeAbsent, assertNoWorktreeActivity, assertNotInvokingWorktree, runCleanupGit } from "./finish-guards.ts";
import { rootKey } from "./retirement.ts";
import { existsSync, unlinkSync } from "node:fs";
import { sessionCommand } from "./arguments.ts";
import { inspectIgnoredData, ignoredDataProblem, artifactSummary, type IgnoredDataInspection } from "./artifacts.ts";
import {
	git,
	worktreeIsRegistered,
	assertPrimaryCheckout,
	ensureClean,
	countRevisionRange,
} from "./git.ts";
import {
	validateSlug,
	loadConfig,
	readMetadata,
	assertConfiguredWorktreePath,
	metadataPath,
	withOperationLock,
	sessionRecordExists,
	unrecordedWorktree,
} from "./sessions.ts";
import {
	inspectSession,
	statusCannotOperate,
	refreshMetadataRemote,
	sessionBaseBranch,
	sessionBranchSets,
} from "./inspection.ts";
import {
	CliError,
	confirm,
	progressReporter,
	runPhase,
	writeCommandResult,
	withInspection,
	run,
} from "./runtime.ts";
import type { SessionMetadata, SessionStatus, ProgressReporter, PresentationOptions } from "./types.ts";

function previewUnrecordedFinish(root: string, invocationRoot: string, slug: string): Record<string, unknown> {
	assertPrimaryCheckout(root);
	const target = unrecordedWorktree(root, slug);
	assertNotInvokingWorktree(target, invocationRoot);
	return {
		slug, branch: target.currentBranch, initialBranch: null, currentBranch: target.currentBranch,
		head: target.head, ownedBranches: [], worktreePath: target.worktreePath,
		metadataPath: metadataPath(root, slug), force: true, keepBranch: true,
		state: "unrecorded", clean: null, allBranchesPreserved: true,
		uncommittedWorkWillBeDiscarded: true, detachedHeadMayBecomeUnreachable: target.currentBranch === null,
		remoteAssetsModified: false,
	};
}

export type CleanupOutput = Pick<FinishOutput, "plan" | "confirm" | "begin" | "starting" | "removedWorktree" | "completed" | "finish">;

function cleanupGit(root: string, args: string[], problem: string, output?: CleanupOutput, verbose = false, capture = false): void {
	runCleanupGit(root, args, problem, capture || Boolean(output && !verbose));
}

function forceFinishUnrecorded(root: string, invocationRoot: string, slug: string, yes: boolean, output?: CleanupOutput, verbose = false): void {
	assertPrimaryCheckout(root);
	const target = unrecordedWorktree(root, slug);
	assertNotInvokingWorktree(target, invocationRoot);
	if (output) output.plan({ slug, worktreePath: target.worktreePath, currentBranch: target.currentBranch, head: target.head, ownedBranches: [], keepBranch: true, unrecorded: true, force: true });
	else process.stderr.write(`Force-remove unrecorded worktree, including uncommitted and ignored local files:\n  worktree: ${target.worktreePath}\n  current branch: ${target.currentBranch ?? "detached HEAD"}\n  HEAD: ${target.head}\nAll branches will be preserved; no ownership metadata will be invented.\n`);
	if (!output && target.currentBranch === null) process.stderr.write("Warning: detached HEAD commits may become unreachable. Create a branch first if you need to retain them.\n");
	if (!yes) {
		if (!process.stdin.isTTY) throw new CliError(`Confirmation required. Re-run: ${sessionCommand(slug, "finish")} --force --keep-branch --yes`);
		if (!(output ? output.confirm(true) : confirm("Discard this unrecorded worktree and preserve all branches? [y/N]"))) throw new CliError("Cleanup cancelled.");
	}
	// Recheck absence and physical/Git identity after the confirmation wait. Do
	// not fall back to recorded cleanup if metadata appeared in the meantime.
	const current = unrecordedWorktree(root, slug);
	assertNotInvokingWorktree(current, invocationRoot);
	if (JSON.stringify(current) !== JSON.stringify(target)) throw new CliError("Unrecorded worktree target changed; obtain a fresh preview before cleanup.");
	output?.begin(); output?.starting("worktree", "Removing");
	cleanupGit(root, ["worktree", "remove", "--force", target.worktreePath], "Could not remove the unrecorded worktree; branches were not deleted.", output, verbose);
	output?.removedWorktree();
	const summary = "Unrecorded worktree removed locally. All branches preserved; no session record created or deleted. Remote assets were not modified.";
	if (output) output.finish(summary); else process.stdout.write(`${summary}\n`);
}

export function inspectForcedFinish(root: string, invocationRoot: string, slug: string, keepBranch: boolean) {
	validateSlug(slug);
	assertPrimaryCheckout(root);
	const config = loadConfig(root);
	const metadata = readMetadata(root, slug);
	assertConfiguredWorktreePath(root, config, metadata);
	assertNotInvokingWorktree(metadata, invocationRoot);
	let ownedBranches = sessionBranchSets(metadata, root).owned;
	let currentBranch: string | null = null;
	if (existsSync(metadata.worktreePath)) {
		const status = inspectSession(metadata);
		if (statusCannotOperate(status)) {
			throw new CliError(
				status.problem ?? `Managed session ${slug} is unusable.`,
			);
		}
		ownedBranches = status.ownedBranches;
		currentBranch = status.currentBranch;
	}

	const scope: CleanupScope = { slug, worktreePath: metadata.worktreePath, metadataPath: metadataPath(root, slug), currentBranch, ownedBranches, keepBranch, force: true };
	return { metadata, scope };
}

export function forceFinishUnlocked(
	root: string,
	invocationRoot: string,
	slug: string,
	yes: boolean,
	keepBranch: boolean,
	output?: CleanupOutput,
	verbose = false,
): void {
	const { metadata, scope } = inspectForcedFinish(root, invocationRoot, slug, keepBranch);
	const { ownedBranches } = scope;
	const branchList = ownedBranches
		.map((branch) => `  branch:   ${branch}${keepBranch ? " (preserved)" : ""}`)
		.join("\n");
	if (output) output.plan(scope);
	else process.stderr.write(
		`Force-remove local session assets, including uncommitted or unpublished work:\n  worktree: ${metadata.worktreePath}${branchList ? `\n${branchList}` : ""}\n`,
	);
	if (!yes) {
		if (!process.stdin.isTTY) {
			throw new CliError(
				`Confirmation required. Re-run: ${sessionCommand(slug, "finish")} --force ${keepBranch ? "--keep-branch" : "--delete-branches"} --yes`,
			);
		}
		if (!(output ? output.confirm(true) : confirm("Discard local session assets? [y/N]"))) {
			throw new CliError("Cleanup cancelled.");
		}
	}

	output?.begin();
	if (existsSync(metadata.worktreePath)) {
		output?.starting("worktree", "Removing");
		cleanupGit(root, ["worktree", "remove", "--force", metadata.worktreePath], "Could not remove the local session worktree.", output, verbose);
		output?.removedWorktree();
	} else if (worktreeIsRegistered(root, metadata.worktreePath)) {
		output?.starting("worktree", "Unregistering");
		cleanupGit(root, ["worktree", "remove", "--force", metadata.worktreePath], "Could not remove the missing worktree registration.", output, verbose);
		output?.completed("worktree", "Unregistered");
	} else output?.completed("worktree", "Absent");
	if (!keepBranch) {
		for (const branch of ownedBranches) {
			output?.starting(`branch:${branch}`, "Deleting");
			cleanupGit(root, ["branch", "-D", branch], `Worktree removed, but local branch ${branch} could not be deleted.`, output, verbose);
			output?.completed(`branch:${branch}`, "Deleted");
		}
	}
	output?.starting("record", "Removing");
	unlinkSync(metadataPath(root, slug));
	output?.completed("record", "Removed");
	const disposition = keepBranch
		? ownedBranches.length === 1
			? `Local branch preserved: ${ownedBranches[0]}`
			: `Local branches preserved: ${ownedBranches.join(", ")}`
		: ownedBranches.length === 1
			? "Local branch deleted."
			: `${ownedBranches.length} local branches deleted.`;
	const summary = `Session force-finished locally. ${disposition} Remote assets were not modified.`;
	if (output) output.finish(summary); else process.stdout.write(`${summary}\nProject root: ${root}\n`);
}

// Interactive consent binds the observed scope, not a token the user must copy.
// Include refs and full binding metadata so a confirmation wait cannot approve
// changed commits or ownership merely because ignored artifacts stayed put.
function finishApprovalFingerprint(root: string, metadata: SessionMetadata, status: SessionStatus, ignoredData: IgnoredDataInspection): string {
	const branches = [...new Set([...status.ownedBranches, ...(status.currentBranch ? [status.currentBranch] : [])])].sort();
	const refs = branches.map((branch) => [branch, git(root, ["rev-parse", "--verify", `refs/heads/${branch}`])]);
	return createHash("sha256").update(JSON.stringify([
		metadata, status, ignoredData, refs,
		git(metadata.worktreePath, ["rev-parse", "--verify", "HEAD"]),
		git(metadata.worktreePath, ["rev-parse", "--absolute-git-dir"]),
	])).digest("hex");
}

function releaseInterruptionHistory(metadata: SessionMetadata) {
	return (metadata.interruptedOperations ?? []).map((operation) => ({ ...operation, state: "interrupted", outcome: "unknown" }));
}

function inspectReleaseInterruption(root: string, metadata: SessionMetadata) {
	if (!metadata.activeOperations?.length) { assertNoWorktreeActivity(metadata); return; }
	const plan = inspectReconciliation(root, metadata.slug);
	if (!plan.executionSupported || JSON.stringify(plan.metadata) !== JSON.stringify(metadata)) {
		throw new CliError(`Non-forced cleanup blocked.\n${plan.blockers.join("\n") || "Activity evidence or session binding changed."}\nNo local session assets were removed.`);
	}
	return { fingerprint: plan.fingerprint, operations: plan.operations.map(({ id, pid, hostname, startedAt }) =>
		({ id, pid, hostname, startedAt, state: "interrupted", outcome: "unknown" })) };
}

export function inspectExplicitFinish(root: string, invocationRoot: string, slug: string, {
	keepBranch, expected, report = () => {}, interactive = false, jsonRelease = false,
}: { keepBranch: boolean; expected?: string; report?: ProgressReporter; interactive?: boolean; jsonRelease?: boolean }) {
	validateSlug(slug);
	assertPrimaryCheckout(root);
	const config = loadConfig(root);
	ensureClean(root);
	const metadata = readMetadata(root, slug);
	assertConfiguredWorktreePath(root, config, metadata);
	assertNotInvokingWorktree(metadata, invocationRoot);
	const defaultBranch = keepBranch
		? metadata.defaultBranch
		: refreshMetadataRemote(root, metadata);
	const status = inspectSession(metadata, defaultBranch);
	if (statusCannotOperate(status)) {
		throw new CliError(
			status.problem ?? `Managed session ${slug} is unusable.`,
		);
	}
	if (!status.clean) {
		throw new CliError("Working tree is not clean.");
	}
	const interruption = jsonRelease ? inspectReleaseInterruption(root, metadata) : (assertNoWorktreeActivity(metadata), undefined);
	const metadataProgress = (path: string, entries: number) => report(`inspect-metadata-chunk:${slug}`, "completed", `${path}: ${entries} metadata entries scanned so far`);
	const ignoredData = inspectIgnoredData(root, metadata.worktreePath, config.local_links, config.disposable_paths, metadataProgress, config.generated_links);
	if (!ignoredData.safe) throw new CliError(`Non-forced cleanup refused: ${ignoredDataProblem(ignoredData)}`);
	if (ignoredData.approvedArtifacts.length && !expected && !interactive) throw new CliError("Artifact disposal requires terminal confirmation or a matching preview receipt: use finish --keep-branch --dry-run --json, then --keep-branch --expected <receipt> --yes.");
	const approval = interactive ? finishApprovalFingerprint(root, metadata, status, ignoredData) : undefined;
	if (expected && previewFinish(root, invocationRoot, slug, false, keepBranch, () => {}, null, ignoredData, jsonRelease).receipt !== expected) throw new CliError("Finish target changed; obtain a fresh preview before cleanup.");
	const diffCheck = run("git", ["diff", "--check"], metadata.worktreePath);
	if (diffCheck.status !== 0) {
		throw new CliError(diffCheck.stderr || "Git diff verification failed.");
	}
	const mergedDefault = `${metadata.remote}/${sessionBaseBranch(metadata, defaultBranch)}`;
	const branchChecks = status.ownedBranches.map((branch) => {
		const merged =
			run(
				"git",
				["merge-base", "--is-ancestor", branch, mergedDefault],
				metadata.worktreePath,
			).status === 0;
		const upstream = run(
			"git",
			["rev-parse", "--abbrev-ref", `${branch}@{upstream}`],
			metadata.worktreePath,
		);
		const ahead =
			upstream.status === 0
				? countRevisionRange(
						metadata.worktreePath,
						`${upstream.stdout}..${branch}`,
					)
				: 0;
		return { branch, merged, upstream, ahead };
	});
	if (!keepBranch) {
		for (const check of branchChecks) {
			if (check.merged) continue;
			if (check.upstream.status !== 0) {
				throw new CliError(
					`Branch has no upstream: ${check.branch}. Push it before finishing.`,
				);
			}
			if (check.ahead !== 0) {
				throw new CliError(`Branch ${check.branch} has unpushed commits.`);
			}
		}
	}

	const scope: CleanupScope = { slug, worktreePath: metadata.worktreePath, metadataPath: metadataPath(root, slug), currentBranch: status.currentBranch, ownedBranches: status.ownedBranches, keepBranch, ignoredData };
	report.flush?.();
	return { scope, metadata, defaultBranch, status, interruption, ignoredData, metadataProgress, approval, mergedDefault, branchChecks };
}

export function finishUnlocked(
	root: string,
	invocationRoot: string,
	slug: string,
	yes: boolean,
	keepBranch: boolean,
	expected?: string,
	report: ProgressReporter = () => {},
	output?: CleanupOutput,
	verbose = false,
	jsonRelease = false,
): void {
	const { scope, metadata, defaultBranch, status, interruption, ignoredData, metadataProgress, approval, mergedDefault, branchChecks } =
		inspectExplicitFinish(root, invocationRoot, slug, { keepBranch, expected, report, interactive: !yes && Boolean(process.stdin.isTTY), jsonRelease });
	const branchList = status.ownedBranches
		.map((branch) => `  branch:   ${branch} (${keepBranch ? "preserved" : "delete"})`)
		.join("\n");
	if (output) output.plan(scope);
	else if (!jsonRelease) process.stderr.write(
		`Ready to remove local session assets:\n  worktree: ${metadata.worktreePath}\n${branchList}\n${artifactSummary(ignoredData)}`,
	);
	if (!yes) {
		if (!process.stdin.isTTY) {
			throw new CliError(
				`Confirmation required. Re-run: ${sessionCommand(slug, "finish")} ${keepBranch ? "--keep-branch" : "--delete-branches"} --yes`,
			);
		}
		if (!(output ? output.confirm() : confirm(keepBranch ? "Remove local worktree and preserve branches? [y/N]" : "Delete local worktree and branch? [y/N]"))) {
			throw new CliError("Cleanup cancelled.");
		}
	}

	// Confirmation can wait while unmanaged work changes. Recheck the shared
	// ignored/link guard immediately before native removal; never unlink links
	// separately or follow their targets to make a refusal disappear.
	const currentConfig = loadConfig(root);
	const currentIgnoredData = inspectIgnoredData(root, metadata.worktreePath, currentConfig.local_links, currentConfig.disposable_paths, metadataProgress, currentConfig.generated_links);
	if (!currentIgnoredData.safe) throw new CliError(`Non-forced cleanup refused: ${ignoredDataProblem(currentIgnoredData)}`);
	if (JSON.stringify(currentIgnoredData) !== JSON.stringify(ignoredData) ||
		(expected && previewFinish(root, invocationRoot, slug, false, keepBranch, () => {}, null, currentIgnoredData, jsonRelease).receipt !== expected)) {
		throw new CliError("Finish target changed; obtain a fresh preview before cleanup.");
	}
	const currentMetadata = readMetadata(root, slug);
	assertConfiguredWorktreePath(root, currentConfig, currentMetadata);
	if (approval) {
		const currentStatus = inspectSession(currentMetadata, defaultBranch);
		if (finishApprovalFingerprint(root, currentMetadata, currentStatus, currentIgnoredData) !== approval) throw new CliError("Finish target changed; inspect it again before cleanup.");
	}
	// Managed starts are serialized by the lifecycle lock. Unmanaged writers
	// are not: take a fresh cwd snapshot after the wait and expensive rechecks.
	if (jsonRelease) {
		const currentInterruption = inspectReleaseInterruption(root, currentMetadata);
		if (currentInterruption?.fingerprint !== interruption?.fingerprint) throw new CliError("Finish activity evidence changed; no local assets removed.");
	} else assertNoWorktreeActivity(currentMetadata);
	report.flush?.();
	output?.begin(); output?.starting("worktree", "Removing");
	cleanupGit(root, ["worktree", "remove", metadata.worktreePath], "Could not remove the local session worktree.", output, verbose, jsonRelease);
	if (jsonRelease) {
		try {
			assertLocalWorktreeAbsent(root, metadata.worktreePath);
		} catch (error) { throw new CliError(`Worktree removal unconfirmed; session record retained. ${String(error)}`); }
	}
	output?.removedWorktree();
	if (!keepBranch) {
		for (const branch of status.ownedBranches) {
			output?.starting(`branch:${branch}`, "Deleting");
			cleanupGit(root, ["branch", "-D", branch], `Worktree removed, but local branch ${branch} could not be deleted.`, output, verbose);
			output?.completed(`branch:${branch}`, "Deleted");
		}
	}
	output?.starting("record", "Removing");
	unlinkSync(metadataPath(root, slug));
	output?.completed("record", "Removed");
	const onlyCheck = branchChecks.length === 1 ? branchChecks[0] : undefined;
	const disposition = status.ownedBranches.length === 0
		? "Borrowed branches preserved."
		: keepBranch
		? status.ownedBranches.length === 1
			? `Local branch preserved: ${status.ownedBranches[0]}`
			: `Local branches preserved: ${status.ownedBranches.join(", ")}`
		: branchChecks.length > 1
			? `${branchChecks.length} local branches deleted. Remote assets preserved.`
			: onlyCheck?.merged
				? `Merged into: ${mergedDefault}`
				: `Remote branch preserved: ${onlyCheck?.upstream.stdout ?? "none"}`;
	const summary = `Session finished locally. ${disposition}`;
	if (jsonRelease) writeCommandResult({ version: 1, command: "finish", dryRun: false, outcome: "finished", slug,
		worktreePath: metadata.worktreePath, keepBranch: true, remoteAssetsModified: false, interruptedOperations: [...releaseInterruptionHistory(metadata), ...(interruption?.operations ?? [])] }, true, "");
	else if (output) output.finish(summary); else process.stdout.write(`${summary}\nProject root: ${root}\n`);
}

export function previewFinish(
	root: string,
	invocationRoot: string,
	slug: string,
	force: boolean,
	keepBranch: boolean,
	report: ProgressReporter,
	phase: string | null = "inspect-finish",
	observedIgnoredData?: IgnoredDataInspection,
	reviewInterruption = false,
): Record<string, unknown> {
	const inspect = () => {
		validateSlug(slug);
		assertPrimaryCheckout(root);
		const config = loadConfig(root);
		const metadata = readMetadata(root, slug);
		assertConfiguredWorktreePath(root, config, metadata);
		assertNotInvokingWorktree(metadata, invocationRoot);
		const status = inspectSession(metadata);
		let interruption: ReturnType<typeof inspectReleaseInterruption> = undefined;
		if (!force && !statusCannotOperate(status)) {
			if (reviewInterruption && metadata.activeOperations?.length) interruption = inspectReleaseInterruption(root, metadata);
			else assertNoWorktreeActivity(metadata);
		}
		const ignoredData = force ? undefined : observedIgnoredData ?? inspectIgnoredData(root, metadata.worktreePath, config.local_links, config.disposable_paths,
			(path, entries) => report(`inspect-metadata-chunk:${slug}`, "completed", `${path}: ${entries} metadata entries scanned so far`), config.generated_links);
		const interruptedOperations = reviewInterruption ? [...releaseInterruptionHistory(metadata), ...(interruption?.operations ?? [])] : [];
		const plan = {
			slug,
			branch: status.currentBranch ?? metadata.branch,
			initialBranch: metadata.branch,
			currentBranch: status.currentBranch,
			ownedBranches: status.ownedBranches,
			worktreePath: metadata.worktreePath,
			metadataPath: metadataPath(root, slug),
			force,
			keepBranch,
			state: status.state,
			clean: status.clean,
			remoteAssetsModified: false,
			...(ignoredData ? { ignoredData, artifactDisposalRequiresReceipt: ignoredData.approvedArtifacts.length > 0 } : {}),
			...(interruptedOperations.length ? { interruptedOperations } : {}),
		};
		if (force || !keepBranch || (interruption && (!status.clean || !ignoredData?.safe))) return plan;
		const head = existsSync(metadata.worktreePath)
			? run("git", ["rev-parse", "HEAD"], metadata.worktreePath)
			: null;
		return {
			...plan,
			receipt: createHash("sha256")
				.update(
					JSON.stringify([
						plan,
						metadata.createdAt,
						head?.status === 0 ? head.stdout : null,
						...(interruption ? [interruption.fingerprint, rootKey(root)] : []),
					]),
				)
				.digest("hex"),
		};
	};
	return phase ? runPhase(report, phase, inspect) : inspect();
}

export function finish(
	root: string,
	invocationRoot: string,
	slug: string,
	yes: boolean,
	force: boolean,
	keepBranch: boolean,
	dryRun: boolean,
	json: boolean,
	expected?: string,
	options: PresentationOptions & { deleteBranches?: boolean } = {},
): void {
	withInspection("Inspecting cleanup", json, options, (progress) => {
		const output = json ? undefined : new FinishOutput(options);
		if (options.verbose) progress.flush();
		const report = json || options.verbose ? progressReporter("finish", json) : Object.assign(((phase: string, status: string) => {
			if (!output?.started && (status === "started" || phase.startsWith("inspect-metadata-chunk:"))) progress.update("Inspecting cleanup");
		}) as ProgressReporter, { flush: () => progress.flush() });
		const assertUnrecordedChoice = () => {
			if (options.deleteBranches) throw new CliError("--delete-branches is unsupported for unrecorded cleanup; all local branches must be preserved.", 64);
		};
		try {
			if (dryRun) {
				if (force && !sessionRecordExists(root, slug)) assertUnrecordedChoice();
				const plan = force && !sessionRecordExists(root, slug)
					? runPhase(report, "inspect-finish", () => previewUnrecordedFinish(root, invocationRoot, slug))
					: previewFinish(root, invocationRoot, slug, force, keepBranch, report, undefined, undefined, json && keepBranch && !force);
				progress.flush();
				writeCommandResult({ version: 1, command: "finish", dryRun: true, plan }, json, output?.preview(plan) ?? "");
				return;
			}
			runPhase(report, "cleanup", () => withOperationLock(root, "finish", () => {
				// Unrecorded retirement remains exclusive to this explicit-slug path.
				if (force) {
					progress.flush();
					if (!sessionRecordExists(root, slug)) {
						assertUnrecordedChoice();
						if (expected) throw new CliError("Forced unrecorded cleanup does not accept a recorded-session receipt.");
						return forceFinishUnrecorded(root, invocationRoot, slug, yes, output, options.verbose);
					}
					if (expected && previewFinish(root, invocationRoot, slug, force, keepBranch, report, null).receipt !== expected) throw new CliError("Finish target changed; obtain a fresh preview before cleanup.");
					return forceFinishUnlocked(root, invocationRoot, slug, yes, keepBranch, output, options.verbose);
				}
				return finishUnlocked(root, invocationRoot, slug, yes, keepBranch, expected, report, output, options.verbose, json);
			}));
		} catch (error) { progress.flush(); output?.abort(); throw error; }
	});
}
