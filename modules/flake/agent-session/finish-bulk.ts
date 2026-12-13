import { createHash } from "node:crypto";
import { existsSync, lstatSync } from "node:fs";
import { ignoredDataProblem, type IgnoredDataInspection } from "./artifacts.ts";
import { BatchOutput, cleanupDiagnostic, type CleanupOutcome } from "./batch-output.ts";
import { rootKey } from "./retirement.ts";
import { CleanupPreview, type CleanupProposal } from "./cleanup-preview.ts";
import { FinishOutput, type CleanupScope } from "./finish-output.ts";
import { finishUnlocked, forceFinishUnlocked, inspectExplicitFinish, inspectForcedFinish, previewFinish, type CleanupOutput } from "./finish.ts";
import { assertPrimaryCheckout, branchUpstreamIsGone, git } from "./git.ts";
import { sessionRemotes } from "./inspection.ts";
import { CliError, confirm, progressReporter, run, runPhase, withInspection, writeCommandResult, type InspectionProgress } from "./runtime.ts";
import { metadataSlugs, readMetadata, withOperationLock } from "./sessions.ts";
import type { PresentationOptions, ProgressReporter, SessionMetadata } from "./types.ts";

function confirmBulkFinish(mode: "all" | "gone", count: number, yes: boolean, keepBranch: boolean) {
	if (yes || count === 0) return;
	if (!process.stdin.isTTY) {
		throw new CliError(
			`Confirmation required. Re-run: agent-session finish --${mode} ${keepBranch ? "--keep-branch" : "--delete-branches"} --yes`,
		);
	}
	if (!confirm(`Finish ${count} local session(s)? [y/N]`)) {
		throw new CliError("Finish cancelled.");
	}
}

/** Observe existing cleanup callbacks without selecting scope or approving work. */
function observeBulkCleanup(slug: string, worktreePath: string | undefined, display: BatchOutput | undefined, deleted: () => void, assets?: FinishOutput) {
	let started = false, worktreeRemoved = false;
	const output: CleanupOutput = {
		plan(scope: CleanupScope) { worktreePath = scope.worktreePath; },
		confirm: () => false,
		begin: () => {},
		starting(id, state) { started = true; display?.removing(slug); assets?.starting(id, state, slug); },
		removedWorktree() { worktreeRemoved = true; assets?.removedWorktree(slug); },
		completed(id, state) { if (id.startsWith("branch:") && state === "Deleted") deleted(); assets?.completed(id, state, slug); },
		finish: () => {},
	};
	return { output, result(error?: unknown): CleanupOutcome {
		return { slug, worktreePath, outcome: error ? started ? "uncertain" : "refused" : "finished",
			reason: error ? worktreeRemoved ? "partial-cleanup" : started ? "cleanup-not-confirmed" : "bulk-refused" : "confirmed-removal",
			...(error ? { problem: error instanceof Error ? error.message : String(error) } : {}) };
	} };
}

function bulkScopeSnapshot(root: string, invocationRoot: string, slug: string, force: boolean, keepBranch: boolean, report: ProgressReporter) {
	const plan = previewFinish(root, invocationRoot, slug, force, keepBranch, report, null);
	const metadata = readMetadata(root, slug);
	const names = [...new Set([...(plan.ownedBranches as string[]), ...(plan.currentBranch ? [String(plan.currentBranch)] : [])])].sort();
	const refs = names.map((name) => [name, git(root, ["rev-parse", "--verify", `refs/heads/${name}`])]);
	const head = existsSync(metadata.worktreePath) ? git(metadata.worktreePath, ["rev-parse", "HEAD"]) : null;
	const physical = existsSync(metadata.worktreePath) ? lstatSync(metadata.worktreePath, { bigint: true }) : undefined;
	const fingerprint = createHash("sha256").update(JSON.stringify([rootKey(root), metadata, plan, refs, head,
		physical ? [physical.dev.toString(), physical.ino.toString(), physical.mode.toString()] : null])).digest("hex");
	const scope: CleanupScope = { slug, worktreePath: String(plan.worktreePath), metadataPath: String(plan.metadataPath),
		currentBranch: plan.currentBranch as string | null, ownedBranches: plan.ownedBranches as string[], keepBranch, force,
		ignoredData: plan.ignoredData as IgnoredDataInspection | undefined };
	return { fingerprint, scope };
}

function reviewBulkScope(root: string, invocationRoot: string, slug: string, force: boolean, keepBranch: boolean, report: ProgressReporter): { slug: string; scope?: CleanupScope; fingerprint?: string; problem?: string } {
	let scope: CleanupScope | undefined;
	try {
		// Bulk confirmation is not authority to dispose of ignored artifacts.
		scope = force ? inspectForcedFinish(root, invocationRoot, slug, keepBranch).scope
			: inspectExplicitFinish(root, invocationRoot, slug, { keepBranch, report }).scope;
		return { slug, ...bulkScopeSnapshot(root, invocationRoot, slug, force, keepBranch, report) };
	} catch (error) {
		if (!scope) { try { scope = bulkScopeSnapshot(root, invocationRoot, slug, force, keepBranch, report).scope; } catch { /* No approved physical scope: keep a blocked binding row. */ } }
		return { slug, scope, problem: error instanceof Error ? error.message : String(error) };
	}
}

function bulkPreviewProposal(slug: string, plan: Record<string, unknown>): CleanupProposal {
	const ignored = plan.ignoredData as IgnoredDataInspection | undefined;
	const force = plan.force === true;
	const ready = ["ready", "stale"].includes(String(plan.state));
	const forceBinding = force && (!existsSync(String(plan.worktreePath)) || !["broken", "orphaned", "unrecorded", "conflict"].includes(String(plan.state)));
	const remove = forceBinding || !force && ready && plan.clean === true && ignored?.safe !== false && !ignored?.approvedArtifacts.length;
	const reason = force ? forceBinding ? "Force proposal; apply rechecks" : "Binding needs inspection" : plan.clean === false ? "Uncommitted changes" : !ready ? "Binding needs inspection"
		: plan.clean !== true ? "Cleanliness unknown" : ignored?.safe === false ? "Ignored data needs review" : ignored?.approvedArtifacts.length ? "Artifact approval required"
		: plan.keepBranch === true ? "Clean; branches preserved" : "Clean; apply checks branch safety";
	return { slug, remove, reason, details: [String(plan.worktreePath), `State: ${String(plan.state)}`,
		`Recorded owned branches: ${(plan.ownedBranches as string[]).join(", ") || "none"}`,
		...(ignored && !ignored.safe ? [ignoredDataProblem(ignored)] : []),
		...(ignored?.approvedArtifacts.map((path) => `Artifact scope: ${path}; bulk disposal requires a separate supported approval`) ?? [])] };
}

function inspectBulkPreview(root: string, invocationRoot: string, mode: "all" | "gone", force: boolean, keepBranch: boolean, report: ProgressReporter,
	observer?: { start(slugs: string[]): void; checking(slug: string): void; complete(result: CleanupProposal): void }) {
	const plans: Record<string, unknown>[] = [], skipped: string[] = [];
	runPhase(report, "inspect-bulk-finish", () => {
		const slugs = metadataSlugs(root); observer?.start(slugs);
		for (const slug of slugs) {
			observer?.checking(slug);
			try {
				const metadata = readMetadata(root, slug);
				if (mode === "gone" && !branchUpstreamIsGone(root, metadata.branch)) {
					observer?.complete({ slug, remove: false, reason: "Upstream not gone", details: [metadata.worktreePath, "Based on local refs; no fetch performed"] });
					continue;
				}
				const plan = previewFinish(root, invocationRoot, slug, force, keepBranch, report, null);
				plans.push(plan); observer?.complete(bulkPreviewProposal(slug, plan));
			} catch (error) {
				const detail = error instanceof Error ? error.message : String(error);
				const problem = `${slug}: ${detail}`; skipped.push(problem);
				report(`inspect-finish:${slug}`, "skipped", problem);
				observer?.complete({ slug, remove: false, reason: detail.includes("current shell") ? "Current worktree" : detail.startsWith("Non-forced cleanup blocked.") ? "Activity blocks cleanup" : "Inspection incomplete", details: [detail] });
			}
		}
	});
	return { plans, skipped };
}

export function finishBulk(
	root: string,
	invocationRoot: string,
	mode: "all" | "gone",
	yes: boolean,
	force: boolean,
	keepBranch: boolean,
	dryRun: boolean,
	json: boolean,
	options: PresentationOptions = {},
): void {
	const stateFirst = !dryRun;
	const report: ProgressReporter = !stateFirst || options.verbose ? progressReporter("finish", json) : () => {};
	if (dryRun) {
		const inspect = (progress?: InspectionProgress) => {
			if (options.verbose) progress?.flush();
			let display: CleanupPreview | undefined;
			const observer = json ? undefined : {
				start(slugs: string[]) {
					progress?.flush();
					display = new CleanupPreview(slugs, options, mode === "gone" ? "gone-upstream cleanup" : "repository-wide cleanup", [
						keepBranch ? "Branches preserved" : "Branch deletion requested; apply rechecks eligibility",
						...(mode === "gone" ? ["Based on local refs; no fetch performed"] : []),
						...(force ? ["Force proposal discards uncommitted and ignored data; deleting branches may discard unpublished work"] : []),
					]); display.start();
				},
				checking(slug: string) { display?.checking(slug); },
				complete(result: CleanupProposal) { display?.complete(result); },
			};
			try {
				const previewReport: ProgressReporter = json ? report : options.verbose
					? (phase, status, detail) => report(phase, status, detail === undefined ? undefined : cleanupDiagnostic(detail)) : () => {};
				const { plans, skipped } = inspectBulkPreview(root, invocationRoot, mode, force, keepBranch, previewReport, observer);
				writeCommandResult({ version: 1, command: "finish", dryRun: true, mode, plans, skipped, basedOnLocalRefs: mode === "gone" }, json, display?.finish() ?? "");
			} catch (error) {
				display?.abort();
				if (json) throw error;
				const failure = new CliError(cleanupDiagnostic(error instanceof Error ? error.message : String(error)), error instanceof CliError ? error.exitCode : 1);
				failure.cause = error; failure.color = options.color;
				throw failure;
			}
		};
		if (json) inspect(); else withInspection("Inspecting cleanup preview", false, options, inspect);
		return;
	}
	const apply = (progress?: InspectionProgress) => runPhase(report, "bulk-cleanup", () =>
		withOperationLock(root, "finish", () => {
			assertPrimaryCheckout(root);
			const slugs = metadataSlugs(root);
			let candidates = slugs;
			const preflightSkipped: string[] = [];
			const outcomes: CleanupOutcome[] = [];
			if (mode === "gone") {
				const records: SessionMetadata[] = [];
				for (const slug of slugs) {
					try {
						records.push(readMetadata(root, slug));
					} catch (error) {
						if (stateFirst) outcomes.push({ slug, outcome: "refused", reason: "unresolved-evidence", problem: error instanceof Error ? error.message : String(error) });
						preflightSkipped.push(
							`${slug}: ${error instanceof Error ? error.message : String(error)}`,
						);
					}
				}
				for (const remote of new Set(records.flatMap(sessionRemotes))) {
					const fetched = run(
						"git",
						["fetch", "--prune", remote],
						root,
						stateFirst && !options.verbose ? "pipe" : "inherit",
					);
					if (fetched.status !== 0) {
						throw new CliError([`Could not fetch ${remote}.`, ...(stateFirst && !options.verbose ? [fetched.stdout, fetched.stderr, fetched.errorCode] : [])].filter(Boolean).join("\n"));
					}
				}
				candidates = records
					.filter((record) => branchUpstreamIsGone(root, record.branch))
					.map((record) => record.slug);
			}
			if (!yes && !process.stdin.isTTY) confirmBulkFinish(mode, candidates.length, yes, keepBranch);
			if (!yes && !candidates.length && !outcomes.length) {
				progress?.flush();
				process.stdout.write(new BatchOutput([], options, "Bulk cleanup", { emptyLabel: "No selected resources" }).finish([]));
				return;
			}
			const reviews = !yes ? candidates.map((slug) => reviewBulkScope(root, invocationRoot, slug, force, keepBranch, report)) : [];
			const assets = !yes ? new FinishOutput(options) : undefined;
			if (assets) {
				progress?.flush();
				assets.planBulk(mode === "gone" ? "gone-upstream bulk" : "bulk", [...reviews, ...outcomes.filter((outcome) => !candidates.includes(outcome.slug)).map((outcome) => ({ slug: outcome.slug, problem: outcome.problem }))], force);
				if (candidates.length && !assets.confirm(force)) throw new CliError("Finish cancelled.");
				assets.begin();
				for (const outcome of outcomes) assets.bulkResource(outcome);
			}
			const entries = stateFirst ? slugs.filter((slug) => candidates.includes(slug) || outcomes.some((outcome) => outcome.slug === slug)).map((slug) => {
				try { return { slug, worktreePath: readMetadata(root, slug).worktreePath }; } catch { return { slug }; }
			}) : [];
			let deletedBranches = 0;
			const display = yes ? new BatchOutput(entries, options, `Bulk ${mode === "gone" ? "gone-upstream " : ""}cleanup`, {
				disposition: () => keepBranch ? "branches preserved" : `${deletedBranches} branch deletion${deletedBranches === 1 ? "" : "s"} confirmed`, emptyLabel: "No selected resources",
			}) : undefined;
			progress?.flush(); display?.start();
			for (const outcome of outcomes) display?.complete(outcome);
			let finished = 0;
			const skipped = [...preflightSkipped];
			for (const slug of candidates) {
				display?.checking(slug);
				const observer = observeBulkCleanup(slug, entries.find((entry) => entry.slug === slug)?.worktreePath, display, () => deletedBranches++, assets);
				try {
					if (assets) {
						const reviewed = reviews.find((review) => review.slug === slug)!;
						if (reviewed.problem) throw new CliError(reviewed.problem);
						if (bulkScopeSnapshot(root, invocationRoot, slug, force, keepBranch, report).fingerprint !== reviewed.fingerprint) throw new CliError("Bulk target changed; review a fresh plan. No resources changed for this target.");
					}
					if (force) {
						forceFinishUnlocked(root, invocationRoot, slug, true, keepBranch, observer?.output, options.verbose);
					} else {
						finishUnlocked(root, invocationRoot, slug, true, keepBranch, undefined, report, observer?.output, options.verbose);
					}
					finished += 1;
					if (observer) { const outcome = observer.result(); outcomes.push(outcome); display?.complete(outcome); assets?.bulkResource(outcome); }
				} catch (error) {
					if (observer) { const outcome = observer.result(error); outcomes.push(outcome); display?.complete(outcome); assets?.bulkResource(outcome); }
					skipped.push(
						`${slug}: ${error instanceof Error ? error.message : String(error)}`,
					);
				}
			}
			if (assets) { process.stdout.write(assets.finishBulk(outcomes)); return; }
			if (display) { process.stdout.write(display.finish(outcomes)); return; }
			for (const problem of skipped) {
				process.stderr.write(`[agent-session] SKIPPED ${problem}\n`);
			}
			process.stdout.write(
				`Finished ${finished} session(s); skipped ${skipped.length}.\n`,
			);
		}),
	);
	if (stateFirst) withInspection("Inspecting bulk cleanup", false, options, (progress) => { if (options.verbose) progress.flush(); apply(progress); });
	else apply();
}
