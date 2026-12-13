import { createHash } from "node:crypto";
import { assertPrimaryCheckout, ensureClean } from "./git.ts";
import { inspectExactResource, snapshotExactResources, sessionActivityTree, type ExactInspectionContext } from "./inspection.ts";
import { discoverManagedWorktrees, loadConfig, metadataSlugs, validateSlug, withOperationLock } from "./sessions.ts";
import { CliError, progressReporter, withInspection, writeCommandResult, type InspectionProgress } from "./runtime.ts";
import { BatchOutput } from "./batch-output.ts";
import { BatchPreview } from "./batch-preview.ts";
import {
	captureProcesses, completeActivity, completeRemoval, inspectCandidate, journalStore, removeRetirementWorktree, residualRecord, rootKey,
	type ActivityEvidence, type Candidate, type Outcome, type ProcessSnapshot, type Target,
} from "./retirement.ts";
import type { BatchFinishOptions, ProgressReporter, SessionMetadata } from "./types.ts";

const hash = (value: string) => createHash("sha256").update(value).digest("hex");

interface Receipt {
	version: 1;
	rootKey: string;
	observedAt: string;
	inactiveMs: number;
	exclusions: string[];
	keepBranch: true;
	targets: Target[];
}

interface ActivityProjection {
	nodes: Map<string, ReturnType<typeof sessionActivityTree>[number]>;
	problem?: string;
}

// A preview shares one immutable catalogue; each apply target gets a fresh one.
// Cache only on that snapshot, never across lifecycle effects or invocations.
const activityProjections = new WeakMap<ExactInspectionContext, ActivityProjection>();
function activityProjection(context: ExactInspectionContext): ActivityProjection {
	const cached = activityProjections.get(context);
	if (cached) return cached;
	const projection: ActivityProjection = { nodes: new Map() };
	try {
		if (context.problem) throw new CliError(context.problem);
		for (const node of sessionActivityTree([...context.recordsBySlug.values()])) projection.nodes.set(node.metadata.slug, node);
	} catch (error) { projection.problem = String(error); }
	activityProjections.set(context, projection);
	return projection;
}

function listedActivity(metadata: SessionMetadata, now: number, inactiveMs: number, context: ExactInspectionContext): ActivityEvidence {
	const projection = activityProjection(context);
	const node = projection.nodes.get(metadata.slug), own = node?.metadata ?? metadata;
	const evidence: ActivityEvidence = {
		lastWorkAt: null, limitingEvidence: null, filesChecked: 0, complete: true, inactive: null, problems: [], observations: [],
		sources: ["creation", ...(own.lastWorkAt ? ["managed-work"] : []), "creator-subtree"],
	};
	const observe = (source: string, timestamp: number) => {
		if (!Number.isFinite(timestamp)) { evidence.problems.push(`Invalid timestamp: ${source}`); return; }
		evidence.observations.push({ source, timestamp: new Date(timestamp).toISOString() });
	};
	observe("creation", Date.parse(own.createdAt));
	if (own.lastWorkAt) observe("managed-work", Date.parse(own.lastWorkAt));
	if (projection.problem) evidence.problems.push(projection.problem);
	else if (!node?.complete) evidence.problems.push(`Incomplete activity in creator subtree of ${metadata.slug}.`);
	if (node && node.limitingSlug !== metadata.slug) observe(`descendant:${node.limitingSlug}`, node.activity);
	return completeActivity(evidence, now, inactiveMs);
}

function batchSelection(slug: string, options: BatchFinishOptions, context: ExactInspectionContext) {
	return {
		context,
		excluded: options.exclusions.includes(slug),
		inactivityEvidence: (metadata: SessionMetadata, now: number) => listedActivity(metadata, now, options.inactiveMs, context),
	};
}

function encodeReceipt(receipt: Receipt): string {
	const body = Buffer.from(JSON.stringify(receipt)).toString("base64url");
	return `batch-v1.${body}.${hash(body)}`;
}

function decodeReceipt(root: string, options: BatchFinishOptions): Receipt {
	try {
		const [prefix, body = "", checksum] = options.expected!.split(".");
		if (prefix !== "batch-v1" || body.length > 2_000_000 || hash(body) !== checksum) throw new Error("Invalid checksum.");
		const value: Receipt = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
		if (value.version !== 1 || value.keepBranch !== true || value.rootKey !== rootKey(root) ||
			!Number.isFinite(Date.parse(value.observedAt)) || value.inactiveMs !== options.inactiveMs ||
			JSON.stringify(value.exclusions) !== JSON.stringify(options.exclusions) || !Array.isArray(value.targets) || value.targets.length > 10000) throw new Error("Preview context does not match.");
		const slugs = new Set<string>(), paths = new Set<string>();
		for (const target of value.targets) {
			validateSlug(target.slug);
			if (slugs.has(target.slug) || paths.has(target.worktreePath) || options.exclusions.includes(target.slug) ||
				typeof target.worktreePath !== "string" || !/^[a-f0-9]{64}$/.test(target.fingerprint) || !/^[a-f0-9]{64}$/.test(target.metadataHash) ||
				!target.branches || typeof target.branches !== "object" || Array.isArray(target.branches) || !Object.keys(target.branches).length ||
				Object.values(target.branches).some((revision) => !/^[a-f0-9]{40,64}$/.test(revision))) throw new Error("Invalid preview selection.");
			slugs.add(target.slug); paths.add(target.worktreePath);
		}
		return value;
	} catch (error) { throw new CliError(`Invalid or mismatched batch receipt; obtain a fresh preview. ${String(error)}`, 64); }
}

export function batchFinish(root: string, invocationRoot: string, options: BatchFinishOptions): number {
	if (!options.dryRun) return withInspection("Checking approved cleanup", options.json, options, (progress) => applyBatch(root, invocationRoot, options, progress));
	const report = progressReporter("batch finish", options.json, options.dryRun);
	if (options.dryRun) {
		const observedAt = new Date().toISOString();
		const display = options.json ? undefined : new BatchPreview([], options.inactiveFor, Date.parse(observedAt), options.color, options.verbose);
		// Announce before discovery, not after the shared namespace and activity
		// snapshots have already been collected. JSON event sequences stay intact.
		if (display && !display.live) process.stderr.write("Inspecting worktrees...\n");
		const { slugs, context, entries } = (() => {
			display?.discover();
			try {
				const config = loadConfig(root);
				const slugs = [...new Set([...metadataSlugs(root), ...discoverManagedWorktrees(root, config).keys(), ...options.exclusions])].sort();
				const context = snapshotExactResources(root);
				const projection = activityProjection(context);
				const entries = [...projection.nodes.values()].map((node) => ({ slug: node.metadata.slug, label: node.prefix + node.metadata.slug, activity: node.activity }));
				const displayed = new Set(entries.map((entry) => entry.slug));
				for (const slug of slugs) if (!displayed.has(slug)) entries.push({ slug, label: slug, activity: NaN });
				return { slugs, context, entries };
			} catch (error) { display?.abort(); throw error; }
		})();
		const previewReport: ProgressReporter = options.json ? report : (phase, status, detail) => {
			if (!display?.live && status === "failed") report(phase, status, detail);
		};
		let processes: ProcessSnapshot;
		let candidates: Candidate[];
		try {
			display?.sessions(entries);
			previewReport("preview-process-snapshot", "started");
			processes = captureProcesses();
			previewReport("preview-process-snapshot", processes.problem ? "failed" : "completed", processes.problem);
			candidates = slugs.map((slug, index) => {
				display?.checkingSession(slug);
				previewReport(`inspect:${slug}`, "started", `${index + 1}/${slugs.length}`);
				const candidate = inspectCandidate(root, invocationRoot, slug, {
					...batchSelection(slug, options, context), now: Date.parse(observedAt), processes, report: previewReport,
				});
				previewReport(`inspect:${slug}`, "completed", `${candidate.reason}; ${candidate.blockers.length} blocker(s)`);
				display?.complete(candidate);
				return candidate;
			});
		} catch (error) { display?.abort(); throw error; }
		report.flush?.();
		// This independent batch is not recursive finish. Ancestors precede
		// selected descendants so our own approved removals cannot change an
		// ancestor's activity fingerprint before its apply recheck.
		const ranks = new Map([...activityProjection(context).nodes.keys()].map((slug, index) => [slug, index]));
		const targets = candidates.flatMap((candidate) => candidate.snapshot ? [candidate.snapshot] : [])
			.sort((a, b) => (ranks.get(a.slug) ?? Infinity) - (ranks.get(b.slug) ?? Infinity));
		const receipt = encodeReceipt({ version: 1, rootKey: rootKey(root), observedAt, inactiveMs: options.inactiveMs,
			exclusions: options.exclusions, keepBranch: true, targets });
		const resources = candidates.map(({ snapshot, ...candidate }) => ({ ...candidate, keepBranch: true, allBranchesPreserved: true, ...(snapshot ? { fingerprint: snapshot.fingerprint } : {}) }));
		writeCommandResult({ version: 1, command: "batch finish", dryRun: true, inactiveFor: options.inactiveFor,
			observedAt, cutoff: new Date(Date.parse(observedAt) - options.inactiveMs).toISOString(),
			keepBranch: true, remoteAssetsModified: false, exclusions: options.exclusions, resources, receipt,
			processSnapshot: { observedAt: processes.observedAt, complete: !processes.problem, entries: processes.entries.length, ...(processes.problem ? { problem: processes.problem } : {}) },
			limitations: [
				"Observed inactivity is not proof of disposability; explicitly exclude retained or otherwise active work.",
				"Managed launch/resume/run record start and completion; interrupted activity records refuse eligibility.",
				"The inactivity clock matches list: creation/managed engagement rolled up through the recorded creator subtree, including excluded descendants.",
				"Process evidence covers same-user cwd, not editors elsewhere, other users or remote processes.",
				"Unrecorded edits and checkout events do not advance this clock; dirty work and unapproved ignored local data are independently refused.",
				"Ignored sizes are metadata-only footprint observations, not reclaimable-space guarantees. Symlink targets and filesystem boundaries are not traversed.",
				"Byte totals count unique inodes within each reported path, not across separate paths/worktrees. Incomplete scans are explicit and block eligibility.",
			],
		}, options.json, display?.finish() ?? "");
		return 0;
	}
	return 0;
}

function applyBatch(root: string, invocationRoot: string, options: BatchFinishOptions, progress: InspectionProgress): number {
	if (options.verbose) progress.flush();
	const report: ProgressReporter = options.json || options.verbose ? progressReporter("batch finish", options.json) : () => {};
	const receipt = decodeReceipt(root, options);
	const display = options.json ? undefined : new BatchOutput(receipt.targets, options);
	progress.flush(); display?.start();
	let resources: Outcome[];
	try {
		resources = withOperationLock(root, "batch finish", () => {
			assertPrimaryCheckout(root);
			ensureClean(root, true);
			const journal = journalStore(root, receipt.targets, options.expected!);
			return receipt.targets.map((target): Outcome => {
				const base = { slug: target.slug, worktreePath: target.worktreePath };
				report(`apply:${target.slug}`, "started");
				display?.checking(target.slug);
				const operate = (): Outcome => {
					try {
						const context = snapshotExactResources(root);
						const exact = inspectExactResource(root, target.worktreePath, context);
						if (exact.resourceState === "absent") return { ...base, outcome: "absent", reason: "confirmed-absence" };
						if (journal.started(target) && residualRecord(root, target, exact)) return completeRemoval(root, target, true);
						report(`recheck:${target.slug}`, "started");
						const candidate = inspectCandidate(root, invocationRoot, target.slug, { ...batchSelection(target.slug, options, context), report });
						report(`recheck:${target.slug}`, "completed", candidate.reason);
						const { snapshot: _snapshot, ...inspection } = candidate;
						if (candidate.reason !== "eligible") return { ...base, outcome: "refused", reason: candidate.reason, problem: candidate.problem, inspection };
						if (candidate.snapshot?.fingerprint !== target.fingerprint || candidate.worktreePath !== target.worktreePath) return { ...base, outcome: "refused", reason: "changed-since-preview", inspection };
						journal.start(target);
						display?.removing(target.slug);
						return removeRetirementWorktree(root, target);
					} catch (error) { return { ...base, outcome: "uncertain", reason: "inspection-or-cleanup-failed", problem: String(error) }; }
				};
				const outcome = operate();
				report(`apply:${target.slug}`, outcome.outcome === "refused" ? "skipped" : outcome.outcome === "uncertain" ? "failed" : "completed", outcome.reason);
				display?.complete(outcome);
				return outcome;
			});
		});
	} catch (error) {
		resources = receipt.targets.map((target) => ({ slug: target.slug, worktreePath: target.worktreePath, outcome: "refused", reason: "operation-guard", problem: String(error) }));
	}
	const success = resources.every((resource) => ["finished", "absent"].includes(resource.outcome));
	const partial = !success && resources.some((resource) => ["finished", "absent"].includes(resource.outcome));
	writeCommandResult({ version: 1, command: "batch finish", dryRun: false, keepBranch: true,
		branchesModified: false, remoteAssetsModified: false, success, partial, resources }, options.json,
		display?.finish(resources) ?? "");
	return success ? 0 : 1;
}
