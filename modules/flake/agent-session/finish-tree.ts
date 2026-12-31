import { createHash } from "node:crypto";
import { artifactSummary, type IgnoredDataInspection } from "./artifacts.ts";
import { BatchOutput, cleanupDiagnostic, cleanupReason } from "./batch-output.ts";
import { CleanupPreview, type CleanupProposal } from "./cleanup-preview.ts";
import { FinishOutput } from "./finish-output.ts";
import { previewFinish } from "./finish.ts";
import { assertPrimaryCheckout, ensureClean, git } from "./git.ts";
import { inspectExactResource, sessionBranchSets, sharedBranchClaims, snapshotExactResources } from "./inspection.ts";
import { captureProcesses, completeRemoval, inspectCandidate, journalStore, removeRetirementWorktree, residualRecord, rootKey, type Candidate, type Target, type Outcome } from "./retirement.ts";
import { CliError, progressReporter, withInspection, writeCommandResult, type InspectionProgress } from "./runtime.ts";
import { readMetadataInventory, validateSlug, withOperationLock } from "./sessions.ts";
import { inspectTreeBranches, assertTreeBranchUnchanged, deleteTreeBranch, type TreeBranch } from "./tree-branches.ts";
import type { PresentationOptions, ProgressReporter, SessionMetadata } from "./types.ts";

function selectSessionTree(records: SessionMetadata[], slug: string) {
	const target = records.find((record) => record.slug === slug);
	if (!target) throw new CliError(`No managed session: ${slug}`);
	const byId = new Map<string, SessionMetadata>();
	const skipped: string[] = [];
	const ancestryIssues: { slug: string; problem: string }[] = [];
	for (const record of records) {
		if (!record.sessionId) {
			skipped.push(`${record.slug}: unknown ancestry; explicit reviewed ownership mapping required; preserved.`);
			ancestryIssues.push({ slug: record.slug, problem: "Unknown ancestry; explicit reviewed ownership mapping required; preserved." });
			continue;
		}
		if (byId.has(record.sessionId)) throw new CliError("Duplicate session identity; recursive ownership is unresolved. No resources changed.");
		byId.set(record.sessionId, record);
	}
	// Check full ancestry, including orphans and cycles, without assigning an
	// old parent's surviving descendants to a newly reused slug.
	const unresolved = new Set<string>();
	for (const record of byId.values()) {
		const seen = new Set<string>();
		let current = record;
		while (current.sessionId) {
			if (seen.has(current.sessionId)) throw new CliError("Cyclic session ownership; no resources changed.");
			seen.add(current.sessionId);
			if (current.parentSessionId === null) break;
			const parent = byId.get(current.parentSessionId!);
			if (!parent) {
				unresolved.add(record.sessionId!);
				skipped.push(`${record.slug}: unresolved parent ${current.parentSessionId}; preserved.`);
				ancestryIssues.push({ slug: record.slug, problem: `Unresolved parent ${current.parentSessionId}; preserved.` });
				break;
			}
			current = parent;
		}
	}
	const selected: SessionMetadata[] = [];
	const visit = (record: SessionMetadata) => {
		if (!record.sessionId || unresolved.has(record.sessionId)) return;
		for (const child of records) {
			if (child.parentSessionId === record.sessionId) visit(child);
		}
		selected.push(record);
	};
	visit(target);
	const selectedSlugs = new Set(selected.map((record) => record.slug));
	const sharedBranches = sharedBranchClaims(records).filter((branch) => branch.claims.some((claim) => selectedSlugs.has(claim.slug)));
	return { target, selected, records, skipped, sharedBranches, ancestryIssues };
}

interface TreePreviewObserver {
	start(slugs: string[], ancestryIssues: { slug: string; problem: string }[]): void;
	checking(slug: string): void;
	planned(plan: Record<string, unknown>): void;
	failed(slug: string, problem: string): void;
	complete(candidate: Candidate): void;
}

function treePreviewProposal(slug: string, plan?: Record<string, unknown>, candidate?: Candidate): CleanupProposal {
	const ignored = plan?.ignoredData as IgnoredDataInspection | undefined;
	const unresolved = plan?.unresolvedBranches as string[] | undefined;
	const shared = plan?.sharedBranches as { name: string; claims: { slug: string }[] }[] | undefined;
	const remove = candidate ? Boolean(candidate.snapshot && plan) : Boolean(plan && ["ready", "stale"].includes(String(plan.state)) && plan.clean === true && ignored?.safe !== false && !unresolved?.length && !shared?.length);
	const reason = candidate ? candidate.reason === "eligible" ? plan ? "Checks passed; branches preserved" : "Scope inspection incomplete"
		: ({ "unresolved-ownership": "Ownership needs review", "shared-branch-claims": "Shared branch claims" }[candidate.reason] ?? cleanupReason(candidate.reason))
		: !plan ? "Scope inspection incomplete" : plan.clean === false ? "Uncommitted changes" : shared?.length ? "Shared branch claims" : unresolved?.length ? "Ownership needs review"
		: ignored?.safe === false ? "Ignored data needs review" : remove ? "Apply checks branch safety" : "Binding needs inspection";
	const path = plan?.worktreePath ?? candidate?.worktreePath;
	return { slug, remove, reason, details: [
		...(path ? [String(path)] : []),
		...(plan ? [`Recorded owned branches: ${(plan.ownedBranches as string[]).join(", ") || "none"}`] : []),
		...(unresolved?.length ? [`Unresolved branches preserved: ${unresolved.join(", ")}`] : []),
		...(shared?.map((branch) => `Shared branch preserved: ${branch.name}; claimants: ${branch.claims.map((claim) => claim.slug).join(", ")}`) ?? []),
		...(ignored?.approvedArtifacts.map((path) => `Artifact scope: ${path}; preview performs no disposal`) ?? []),
		...(ignored && !ignored.safe ? [ignoredDataProblem(ignored)] : []),
		...(candidate?.blockers.map((blocker) => blocker.problem ?? cleanupReason(blocker.reason)) ?? []),
		...(candidate?.git?.changes?.map((change) => `${change.status}: ${change.path}`) ?? []),
	] };
}

export function finishSessionTree(root: string, invocationRoot: string, slug: string, keepBranch: boolean, dryRun: boolean, json: boolean, expected?: string, options: PresentationOptions = {}): number {
	validateSlug(slug);
	if (expected && !dryRun) return withInspection("Checking approved recursive cleanup", json, options,
		(progress) => applySessionTree(root, invocationRoot, slug, expected, json, undefined, options, progress));
	if (!dryRun && !process.stdin.isTTY) throw new CliError("Recursive finish requires a terminal, or --keep-branch --expected <tree-receipt> --yes after a dry-run preview.");
	if (dryRun && json) {
		const preview = previewSessionTree(root, invocationRoot, slug, keepBranch, true);
		writeCommandResult(preview.value, true, preview.text);
		return 0;
	}
	if (dryRun) return withInspection("Inspecting recursive cleanup preview", false, options, (progress) => {
		if (options.verbose) progress.flush();
		const nativeReport = progressReporter("finish", false);
		const report: ProgressReporter = options.verbose ? (phase, status, detail) => nativeReport(phase, status, detail === undefined ? undefined : cleanupDiagnostic(detail)) : () => {};
		let display: CleanupPreview | undefined;
		const plans = new Map<string, Record<string, unknown>>(), results = new Map<string, CleanupProposal>(), problems = new Map<string, string>();
		const inspectedSlugs = new Set<string>();
		const complete = (proposal: CleanupProposal) => {
			if (problems.has(proposal.slug)) proposal.details.push(problems.get(proposal.slug)!);
			results.set(proposal.slug, proposal); display?.complete(proposal);
		};
		const observer: TreePreviewObserver = {
			start(slugs, ancestryIssues) {
				progress.flush(); display = new CleanupPreview(slugs, options, `recursive cleanup · ${slug}`, [
					keepBranch ? "Branches preserved; all selected resources must pass before apply" : "Branch deletion requested; apply rechecks all guards; no automated deletion receipt",
					...(ancestryIssues.length ? ["Unresolved ancestry remains outside the resolved tree selection"] : []),
				]); display.start();
				for (const issue of ancestryIssues) complete({ slug: issue.slug, remove: false, reason: "Ownership needs review", details: [issue.problem] });
			},
			checking(name) { inspectedSlugs.add(name); display?.checking(name); },
			planned(plan) { plans.set(String(plan.slug), plan); if (!keepBranch) complete(treePreviewProposal(String(plan.slug), plan)); },
			failed(name, problem) { problems.set(name, problem); complete({ slug: name, remove: false, reason: problem.startsWith("Non-forced cleanup blocked.") ? "Activity blocks cleanup" : "Scope inspection incomplete", details: [] }); },
			complete(candidate) { complete(treePreviewProposal(candidate.slug, plans.get(candidate.slug), candidate)); },
		};
		try {
			const preview = previewSessionTree(root, invocationRoot, slug, keepBranch, false, report, observer);
			const blocked = keepBranch ? !preview.value.executionSupported : [...inspectedSlugs].some((name) => !results.get(name)?.remove);
			if (blocked) for (const proposal of results.values()) {
				if (proposal.remove) { proposal.remove = false; proposal.reason = "Recursive scope blocked"; display?.complete(proposal); }
			}
			process.stdout.write(display?.finish() ?? "");
			return 0;
		} catch (error) {
			display?.abort();
			const failure = new CliError(cleanupDiagnostic(error instanceof Error ? error.message : String(error)), error instanceof CliError ? error.exitCode : 1);
			failure.cause = error; failure.color = options.color; throw failure;
		}
	});
	return withInspection("Inspecting recursive cleanup", false, options, (progress) => {
		const report: ProgressReporter = options.verbose ? progressReporter("finish", false) : () => {};
		if (options.verbose) progress.flush();
		const preview = previewSessionTree(root, invocationRoot, slug, true, false, report);
		if (!preview.token) { progress.flush(); process.stderr.write(preview.summary); throw new CliError("Recursive cleanup blocked; resolve the reported blockers first. No resources changed."); }
		const receipt = decodeTreeReceipt(root, slug, preview.token);
		const branches = inspectTreeBranches(root, receipt.targets);
		const deleteBranches = !keepBranch && branches.some((branch) => !branch.reason);
		const output = new FinishOutput(options);
		const scopes = preview.value.plans.map((plan) => ({ slug: String(plan.slug), worktreePath: String(plan.worktreePath), metadataPath: String(plan.metadataPath),
			currentBranch: plan.currentBranch as string | null, ownedBranches: plan.ownedBranches as string[], keepBranch: true, ignoredData: plan.ignoredData as IgnoredDataInspection }));
		progress.flush();
		output.planTree(slug, scopes, branches.map((branch) => ({ slug: branch.metadata.slug, name: branch.name, preserve: !deleteBranches || Boolean(branch.reason),
			detail: `${branch.name} (${branch.reason ?? (deleteBranches ? `merged into ${branch.baseRef} @ ${options.verbose ? branch.baseRevision : branch.baseRevision.slice(0, 12)}; branch @ ${options.verbose ? branch.revision : branch.revision.slice(0, 12)}` : "branch preservation requested")})` })));
		if (!output.confirm()) throw new CliError("Cleanup cancelled. No resources changed.");
		output.begin();
		try { return applySessionTree(root, invocationRoot, slug, preview.token, false, deleteBranches ? branches.filter((branch) => !branch.reason) : undefined, options, undefined, output); }
		catch (error) { output.abort(); throw error; }
	});
}

function previewSessionTree(root: string, invocationRoot: string, slug: string, keepBranch: boolean, json: boolean, reporter?: ProgressReporter, observer?: TreePreviewObserver) {
	const { target, selected, skipped, sharedBranches, ancestryIssues } = selectSessionTree(readMetadataInventory(root), slug);
	// Keep the structured diagnostics compatible, but don't present unrelated
	// unknown ancestry as though it belonged to the user's selected tree.
	const scopedIssues = ancestryIssues.filter((issue) => issue.slug === slug);
	const scopedSkipped = scopedIssues.map((issue) => `${issue.slug}: ${issue.problem}`);
	observer?.start([...selected.map((record) => record.slug), ...scopedIssues.map((issue) => issue.slug)], scopedIssues);
	const plans: Record<string, unknown>[] = [];
	const report = reporter ?? progressReporter("finish", json);
	for (const record of selected) {
		observer?.checking(record.slug);
		try {
			const plan = previewFinish(root, invocationRoot, record.slug, false, keepBranch, report);
			const branchSets = sessionBranchSets(record);
			const shared = sharedBranches.filter((branch) => branch.claims.some((claim) => claim.slug === record.slug));
			const sharedNames = new Set(shared.map((branch) => branch.name));
			const ownedBranches = branchSets.owned.filter((name) => !sharedNames.has(name));
			const unresolvedBranches = [...new Set([...branchSets.unresolved, ...sharedNames])].sort();
			const { receipt: _receipt, ...inspection } = plan;
			plans.push({ ...inspection, sessionId: record.sessionId, parentSessionId: record.parentSessionId,
				ownedBranches, unresolvedBranches, branchOwnership: record.branches ? "recorded" : "legacy-initial-only",
				sharedBranches: shared });
			observer?.planned(plans[plans.length - 1]);
		} catch (error) {
			observer?.failed(record.slug, error instanceof Error ? error.message : String(error));
			const problem = `${record.slug}: ${error instanceof Error ? error.message : String(error)}; preserved.`;
			skipped.push(problem);
			scopedSkipped.push(problem);
		}
	}
	const resourceText = plans.map((plan) => {
		const branches = (plan.ownedBranches as string[]).join(", ") || "none";
		const unresolvedBranches = plan.unresolvedBranches as string[];
		const shared = plan.sharedBranches as typeof sharedBranches;
		const sharedText = shared.map((branch) => `    shared branch claim (preserve): ${branch.name}; claimants: ${branch.claims.map((claim) => claim.slug).join(", ")}\n`).join("");
		return `  ${plan.slug}: ${plan.worktreePath}\n    recorded owned branches: ${branches}\n${sharedText}${artifactSummary(plan.ignoredData as IgnoredDataInspection | undefined)}${unresolvedBranches.length ? `    unresolved branch ownership (preserve): ${unresolvedBranches.join(", ")}\n` : ""}`;
	}).join("");
	const observedAt = new Date().toISOString();
	const context = keepBranch ? snapshotExactResources(root) : undefined;
	const processes = keepBranch ? captureProcesses() : undefined;
	const candidates = keepBranch ? selected.map((record) => {
		observer?.checking(record.slug);
		const candidate = inspectCandidate(root, invocationRoot, record.slug, { now: Date.parse(observedAt), processes, report, context });
		if (record.version < 3) {
			candidate.reason = "unresolved-ownership";
			candidate.problem = "Legacy ownership needs an explicitly reviewed mapping; preserved.";
			candidate.blockers.push({ reason: candidate.reason, problem: candidate.problem });
			delete candidate.snapshot;
		}
		const shared = sharedBranches.filter((branch) => branch.claims.some((claim) => claim.slug === record.slug));
		if (shared.length) {
			const problem = `Shared branch claims: ${shared.map((branch) => `${branch.name} (${branch.claims.map((claim) => claim.slug).join(", ")})`).join("; ")}; preserved pending review.`;
			candidate.blockers.push({ reason: "shared-branch-claims", problem });
			if (candidate.reason === "eligible") candidate.reason = "shared-branch-claims";
			candidate.problem = [candidate.problem, problem].filter(Boolean).join("; ");
			delete candidate.snapshot;
		}
		observer?.complete(candidate);
		return candidate;
	}) : [];
	const executable = keepBranch && !sharedBranches.length && selected.length > 0 && selected.every((record) => record.version >= 3) &&
		plans.length === selected.length && candidates.every((candidate) => candidate.snapshot);
	const token = executable ? encodeTreeReceipt({ version: 1, slug, sessionId: target.sessionId!, rootKey: rootKey(root),
		observedAt, keepBranch: true, targets: candidates.map((candidate, index) => ({ ...candidate.snapshot!,
			sessionId: selected[index]!.sessionId!, parentSessionId: selected[index]!.parentSessionId! })) }) : undefined;
	const resources = candidates.map(({ snapshot, ...candidate }) => ({ ...candidate, ...(snapshot ? { fingerprint: snapshot.fingerprint } : {}) }));
	const summary = `Selected tree for ${slug}: ${plans.map((plan) => plan.slug).join(" -> ") || "no resolved resources"}.\n${resourceText}${resources.filter((resource) => resource.reason !== "eligible").map((resource) => `  ${resource.slug}: ${resource.problem ?? resource.reason}\n`).join("")}${scopedSkipped.length ? `Preserved/unresolved:\n${scopedSkipped.map((problem) => `  - ${problem}`).join("\n")}\n` : ""}`;
	return {
		value: { version: 1, command: "finish", mode: "session-all", dryRun: true,
			slug, sessionId: target.sessionId ?? null, executionSupported: executable, plans, skipped, resources, sharedBranches,
			...(token ? { receipt: token } : {}), keepBranch, remoteAssetsModified: false },
		token, summary,
		text: `Recursive preview only. ${summary}No resources changed.\n`,
	};
}

interface TreeTarget extends Target { sessionId: string; parentSessionId: string | null }
interface TreeReceipt {
	version: 1;
	slug: string;
	sessionId: string;
	rootKey: string;
	observedAt: string;
	keepBranch: true;
	targets: TreeTarget[];
}

const digest = (value: string) => createHash("sha256").update(value).digest("hex");
function encodeTreeReceipt(receipt: TreeReceipt): string {
	const body = Buffer.from(JSON.stringify(receipt)).toString("base64url");
	return `tree-v1.${body}.${digest(body)}`;
}

function decodeTreeReceipt(root: string, slug: string, token: string): TreeReceipt {
	try {
		const [prefix, body = "", checksum] = token.split(".");
		if (prefix !== "tree-v1" || body.length > 2_000_000 || digest(body) !== checksum) throw new Error("Invalid receipt encoding.");
		const receipt: TreeReceipt = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
		if (receipt.version !== 1 || receipt.slug !== slug || receipt.keepBranch !== true || receipt.rootKey !== rootKey(root) ||
			!Number.isFinite(Date.parse(receipt.observedAt)) || !Array.isArray(receipt.targets) || !receipt.targets.length || receipt.targets.length > 10000) throw new Error("Preview context changed.");
		const slugs = new Set<string>(), paths = new Set<string>(), ids = new Set<string>();
		for (const target of receipt.targets) {
			validateSlug(target.slug);
			if (typeof target.sessionId !== "string" || (target.parentSessionId !== null && typeof target.parentSessionId !== "string") ||
				slugs.has(target.slug) || paths.has(target.worktreePath) || ids.has(target.sessionId) || typeof target.worktreePath !== "string" ||
				!/^[a-f0-9]{64}$/.test(target.fingerprint) || !/^[a-f0-9]{64}$/.test(target.metadataHash) ||
				!target.branches || typeof target.branches !== "object" || Array.isArray(target.branches) || !Object.keys(target.branches).length ||
				Object.values(target.branches).some((revision) => !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(revision))) throw new Error("Invalid target identity.");
			slugs.add(target.slug); paths.add(target.worktreePath); ids.add(target.sessionId);
		}
		if (receipt.targets.at(-1)!.slug !== slug || receipt.targets.at(-1)!.sessionId !== receipt.sessionId) throw new Error("Root identity changed.");
		return receipt;
	} catch (error) { throw new CliError(`Invalid or mismatched tree receipt; obtain a fresh preview. ${String(error)}`, 64); }
}

function applySessionTree(root: string, invocationRoot: string, slug: string, token: string, json: boolean, branchesToDelete?: TreeBranch[], options?: PresentationOptions, progress?: InspectionProgress, treeOutput?: FinishOutput): number {
	const receipt = decodeTreeReceipt(root, slug, token);
	const display = options && !json && !treeOutput ? new BatchOutput(receipt.targets, options, "Recursive cleanup") : undefined;
	progress?.flush(); display?.start();
	const report: ProgressReporter = !options || json || options.verbose ? progressReporter("recursive finish", json) : () => {};
	const branchResources: { name: string; outcome: "deleted" | "refused"; problem?: string }[] = [];
	let resources: Outcome[];
	try {
		resources = withOperationLock(root, "recursive finish", () => {
			assertPrimaryCheckout(root); ensureClean(root, true);
			const journal = journalStore(root, receipt.targets, token);
			const scope = () => {
				if (receipt.rootKey !== rootKey(root)) throw new CliError("Tree configuration changed; obtain a fresh preview.");
				const context = snapshotExactResources(root);
				if (context.problem) throw new CliError(context.problem);
				// Claims and ancestry must describe the same complete catalogue.
				const records = [...context.recordsBySlug.values()];
				const approvedSlugs = new Set(receipt.targets.map((target) => target.slug));
				const shared = sharedBranchClaims(records).filter((branch) => branch.claims.some((claim) => approvedSlugs.has(claim.slug)));
				if (shared.length) throw new CliError(`Shared branch claims changed or remain unresolved: ${shared.map((branch) => `${branch.name} (${branch.claims.map((claim) => claim.slug).join(", ")})`).join("; ")}; resources preserved.`);
				const states = receipt.targets.map((target) => {
					// Only a journaled attempt can be absent or partially removed.
					// inspectCandidate checks live Git state at preflight and again
					// for the individual target before removal.
					const recovery = journal.started(target) ? inspectExactResource(root, target.worktreePath, context) : undefined;
					if (recovery?.resourceState === "absent") return { target, kind: "absent" as const };
					const record = context.recordsBySlug.get(target.slug);
					if (!record || record.sessionId !== target.sessionId || record.parentSessionId !== target.parentSessionId || record.version < 3) throw new CliError(`Tree ownership changed: ${target.slug}; approved parent ${target.parentSessionId ?? "root"}, current parent ${record ? record.parentSessionId ?? "root" : "unknown"}. Resource preserved.`);
					if (recovery && residualRecord(root, target, recovery)) {
						for (const [branch, revision] of Object.entries(target.branches)) {
							if (git(root, ["rev-parse", "--verify", `refs/heads/${branch}`]) !== revision) throw new CliError(`Branch evidence changed: ${branch}.`);
						}
						return { target, kind: "residual" as const };
					}
					return { target, kind: "present" as const };
				});
				const remaining = states.filter((state) => state.kind !== "absent").map((state) => state.target.sessionId);
				const allIds = new Set(receipt.targets.map((target) => target.sessionId));
				for (const record of records) {
					if (record.parentSessionId && allIds.has(record.parentSessionId) && !allIds.has(record.sessionId!)) throw new CliError("New descendant appeared; obtain a fresh tree preview.");
				}
				const current = remaining.length ? selectSessionTree(records, slug).selected.map((record) => record.sessionId) : [];
				if (JSON.stringify(current) !== JSON.stringify(remaining)) throw new CliError("Tree selection changed; obtain a fresh preview.");
				return { context, states };
			};
			// Refuse the whole operation before the first native effect when any
			// approved target has already changed. Explicit scope needs no age cutoff.
			const initial = scope();
			for (const branch of branchesToDelete ?? []) assertTreeBranchUnchanged(root, branch, new Set(receipt.targets.map((target) => target.worktreePath)));
			for (const state of initial.states) {
				if (state.kind !== "present") continue;
				display?.checking(state.target.slug);
				const candidate = inspectCandidate(root, invocationRoot, state.target.slug, { report, context: initial.context });
				if (candidate.snapshot?.fingerprint !== state.target.fingerprint) throw new CliError(`${state.target.slug}: ${candidate.problem ?? "changed since preview"}`);
			}
			const outcomes: Outcome[] = [];
			let stopped = false;
			for (const target of receipt.targets) {
				const base = { slug: target.slug, worktreePath: target.worktreePath };
				if (stopped) {
					const outcome: Outcome = { ...base, outcome: "refused", reason: "earlier-target-not-finished" };
					outcomes.push(outcome); display?.complete(outcome); treeOutput?.treeResource(outcome); continue;
				}
				display?.checking(target.slug);
				let outcome: Outcome;
				let cleanupStarted = false;
				try {
					const current = scope(), state = current.states.find((entry) => entry.target.slug === target.slug)!;
					if (state.kind === "absent") outcome = { ...base, outcome: "absent", reason: "confirmed-absence" };
					else if (state.kind === "residual") {
						cleanupStarted = true;
						outcome = completeRemoval(root, target, true);
					}
					else {
						const candidate = inspectCandidate(root, invocationRoot, target.slug, { report, context: current.context });
						if (candidate.snapshot?.fingerprint !== target.fingerprint) throw new CliError(candidate.problem ?? "Changed since preview.");
						scope();
						journal.start(target);
						cleanupStarted = true;
						display?.removing(target.slug);
						treeOutput?.starting("worktree", "Removing", target.slug);
						outcome = removeRetirementWorktree(root, target);
					}
				} catch (error) { outcome = { ...base, outcome: cleanupStarted ? "uncertain" : "refused",
					reason: cleanupStarted ? "cleanup-not-confirmed" : "revalidation-failed", problem: String(error) }; }
				outcomes.push(outcome);
				display?.complete(outcome); treeOutput?.treeResource(outcome);
				stopped = !["finished", "absent"].includes(outcome.outcome);
				report(`apply:${target.slug}`, stopped ? "failed" : "completed", outcome.reason);
			}
			// Delete branches only after the complete tree has been removed safely.
			// A partial worktree cleanup never authorizes branch deletion.
			if (!stopped) {
				for (const branch of branchesToDelete ?? []) {
					if (branchResources.some((result) => result.outcome === "refused")) {
						branchResources.push({ name: branch.name, outcome: "refused", problem: "Earlier branch deletion failed; preserved." });
						continue;
					}
					try {
						if (receipt.rootKey !== rootKey(root)) throw new CliError("Tree configuration changed; branch preserved.");
						treeOutput?.starting(`branch:${branch.name}`, "Deleting", branch.metadata.slug);
						deleteTreeBranch(root, branch);
						branchResources.push({ name: branch.name, outcome: "deleted" });
						treeOutput?.completed(`branch:${branch.name}`, "Deleted", branch.metadata.slug);
					} catch (error) { branchResources.push({ name: branch.name, outcome: "refused", problem: String(error) }); }
				}
			}
			return outcomes;
		});
	} catch (error) {
		resources = receipt.targets.map((target) => ({ slug: target.slug, worktreePath: target.worktreePath,
			outcome: "refused", reason: "tree-preflight", problem: String(error) }));
	}
	const success = resources.every((resource) => ["finished", "absent"].includes(resource.outcome)) && branchResources.every((branch) => branch.outcome === "deleted");
	const partial = !success && resources.some((resource) => ["finished", "absent"].includes(resource.outcome));
	writeCommandResult({ version: 1, command: "finish", mode: "session-all", dryRun: false, keepBranch: branchesToDelete === undefined,
		branchesModified: branchResources.some((branch) => branch.outcome === "deleted"), remoteAssetsModified: false, success, partial, resources, branchResources }, json,
		treeOutput?.finishTree(resources, branchResources) ?? display?.finish(resources) ?? `${resources.map((resource) => `${resource.slug}: ${resource.outcome} (${resource.reason})${resource.problem ? `: ${resource.problem}` : ""}`).join("\n")}\n${branchResources.map((branch) => `${branch.name}: ${branch.outcome}${branch.problem ? `: ${branch.problem}` : ""}\n`).join("")}`);
	return success ? 0 : 1;
}
