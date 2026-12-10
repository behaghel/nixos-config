import { relative } from "node:path";
import { cleanupDiagnostic, cleanupReason } from "./batch-output.ts";
import { InteractiveTable, interactiveTableAvailable, observableTerminal } from "./interactive-table.ts";
import type { MarkedFinishReview } from "./inspection.ts";
import { scopedFinishDefaults } from "./preferences.ts";
import { CliError, confirm, formatStateTable, withInspection } from "./runtime.ts";
import { sessionRecordExists } from "./sessions.ts";
import {
	applyScopedFinishSelection, applyUnrecordedRelease, canReviewBranch, inspectScopedFinish, inspectUnrecordedRelease,
	type ScopedApplyProgress, type ScopedFinishDefaults, type ScopedFinishPlan, type ScopedSelection,
} from "./scoped-finish.ts";
import type { PresentationOptions, SessionMetadata } from "./types.ts";

function scopedFinishRows(root: string, plan: ScopedFinishPlan, defaults: ScopedFinishDefaults): string[][] {
	const { candidate, metadata, branches, unmerged, artifacts } = plan;
	const operations = candidate.processEvidence?.operations ?? [];
	const blockers = candidate.blockers.filter((blocker) => !["live-operation", "uncertain-operation"].includes(blocker.reason))
		.map((blocker) => blocker.reason === "live-cwd" ? `Processes using worktree: ${candidate.processEvidence?.pids.join(", ")}` : blocker.problem ?? cleanupReason(blocker.reason));
	for (const operation of operations) if (operation.state !== "interrupted") blockers.push(`Operation ${operation.state}: ${operation.id} (pid ${operation.pid}, ${operation.hostname})`);
	const interruption = operations.some((operation) => operation.state === "interrupted") ? ["Previous operation interrupted"] : [];
	if (candidate.git?.currentBranch === null) blockers.push("Detached HEAD; put the current commit on a branch before finishing.");
	if (plan.recordProblem) blockers.push(plan.recordProblem);
	if (plan.dirtyProblem) blockers.push(plan.dirtyProblem);
	const branchNames = new Set([...(candidate.git?.ownedBranches ?? []), ...(metadata?.branches?.map(({ name }) => name) ?? []),
		...(candidate.git?.currentBranch ? [candidate.git.currentBranch] : [])]);
	return [
		[candidate.worktreePath ? relative(root, candidate.worktreePath) : candidate.slug, "Worktree",
			plan.ready ? plan.dirtyEvidence ? "Review" : "Ready" : "Blocked", [...(plan.ready ? ["Remove"] : []), ...blockers, ...interruption].join(" · ")],
		...plan.changes.map(({ path, originalPath, status }) => [path, "Local change", plan.dirtyEvidence ? "Review" : "Keep",
			[...(plan.dirtyEvidence ? ["Discard"] : []), status.trim(), ...(originalPath ? [`From ${originalPath}`] : [])].join(" · ")]),
		...[...branchNames].map((name) => {
			const branch = branches.find((entry) => entry.name === name);
			if (branch && !branch.reason) return [name, "Local branch", "Ready", "Delete · merged"];
			if (branch && unmerged.includes(branch)) return [name, "Local branch", "Review", `Unmerged · ${branch.revision.slice(0, 12)}`];
			return [name, "Local branch", "Keep", branch?.reason ?? (defaults.keepBranches ? "personal preference"
				: plan.ready ? "not verified as owned by this session" : "worktree not ready")];
		}),
		...artifacts.map((path) => [path, "Local artifact", plan.ready ? "Ready" : "Keep", plan.ready ? "Remove · project policy" : "Worktree not ready"]),
		...(metadata ? [[metadata.slug, "Session record", plan.ready ? "Ready" : "Keep", plan.ready ? defaults.archiveRecord ? "Archive" : "Delete" : "Worktree not ready"]] : []),
	];
}

const scopedAssetHeaders = ["ASSET", "TYPE", "STATE", "DETAIL"];
const scopedAssetLayout = { table: true, wrapFirst: [3] };

function renderScopedRows(rows: string[][], options: PresentationOptions): string {
	if (!rows.length) return "";
	const colors: Record<string, number> = { Ready: 32, Review: 33, Blocked: 31, Keep: 2 };
	return formatStateTable(scopedAssetHeaders, rows.map((row) => row.map(cleanupDiagnostic)), options,
		(row, column) => column === 2 ? colors[rows[row]![2]!] : undefined, scopedAssetLayout);
}

function showScopedFinish(root: string, plan: ScopedFinishPlan, defaults: ScopedFinishDefaults, options: PresentationOptions, showChildren = false): number {
	const rows = scopedFinishRows(root, plan, defaults);
	if (showChildren && plan.children.length) rows.push([plan.candidate.slug, "Child sessions", "Keep", `${plan.children.length} unselected · review individually or choose Finish all`]);
	const text = `Finish · ${plan.candidate.slug}\n\n` + renderScopedRows(rows, options);
	process.stdout.write(text);
	return text.split("\n").length - 1;
}

function approveScopedAssets(plan: ScopedFinishPlan): ScopedSelection | undefined {
	const discard = Boolean(plan.dirtyEvidence);
	if (discard && !confirm(`Discard the listed local changes in ${plan.candidate.slug}? [y/N]`)) return;
	const deleteUnmerged = new Set(plan.unmerged.filter((branch) =>
		confirm(`Delete unmerged branch ${branch.name} at ${branch.revision.slice(0, 12)}? [y/N]`)).map((branch) => branch.name));
	return { plan, discard, deleteUnmerged };
}

function reviewFinishChildren(root: string, invocationRoot: string, parent: ScopedFinishPlan, defaults: ScopedFinishDefaults, options: PresentationOptions): ScopedSelection[] {
	if (!confirm("Review child sessions? [y/N]")) return [];
	process.stdout.write(formatStateTable(["CHILD SESSION", "SELECTION"], parent.children.map(({ slug }) => [slug, "Unselected"]), options));
	const chosen = parent.children.filter(({ slug }) => confirm(`Select child ${slug}? [y/N]`));
	const selected: ScopedSelection[] = [];
	for (const child of chosen) {
		for (;;) {
			const plan = inspectScopedFinish(root, invocationRoot, child.slug, defaults, true);
			if (plan.metadata?.sessionId !== child.sessionId || plan.metadata?.parentSessionId !== parent.metadata?.sessionId) {
				throw new CliError(`Child ${child.slug} changed since selection. No local assets removed.`);
			}
			showScopedFinish(root, plan, defaults, options);
			if (plan.ready) {
				const approved = approveScopedAssets(plan);
				if (approved) selected.push(approved);
				break;
			}
			if (!confirm(`Recheck ${child.slug}? No deselects it. [y/N]`)) break;
		}
	}
	return selected;
}

function writeScopedFinished(slug: string, defaults: ScopedFinishDefaults): void {
	process.stdout.write(`Finished · ${slug}. ${defaults.archiveRecord ? "Archived session record." : "Deleted session record."} Remote assets unchanged.\n`);
}

function applyScopedSelection(root: string, invocationRoot: string, selected: ScopedSelection[], defaults: ScopedFinishDefaults, options: PresentationOptions, tableProgress?: ScopedApplyProgress): number {
	return withInspection("Checking finish plan", Boolean(tableProgress) || !process.stdin.isTTY || !process.stdout.isTTY, options, (lineProgress) => {
		let unattempted: string | undefined;
		try {
			return applyScopedFinishSelection(root, invocationRoot, selected, defaults, {
				...(tableProgress ?? lineProgress),
				finished: tableProgress ? tableProgress.finished : (slug) => writeScopedFinished(slug, defaults),
				notAttempted(slugs) {
					const note = `Not attempted: ${slugs.join(", ")}`;
					if (tableProgress) unattempted = note;
					else process.stderr.write(`${note}\n`);
				},
			});
		} catch (error) {
			if (unattempted) throw new CliError(`${error instanceof Error ? error.message : String(error)}\n${unattempted}`);
			throw error;
		}
	});
}

function scopedTableEntry(root: string, plan: ScopedFinishPlan, defaults: ScopedFinishDefaults, selected: boolean) {
	return { scope: plan, selected: selected && plan.ready && !plan.dirtyEvidence, expanded: false,
		keepBranches: new Set<string>(), discard: false, deleteUnmerged: new Set<string>(), reviewedDeletes: new Set<string>(), rows: scopedFinishRows(root, plan, defaults) };
}

type ScopedTableEntry = ReturnType<typeof scopedTableEntry>;

function approvedTableSelection({ scope: plan, discard, deleteUnmerged, keepBranches, reviewedDeletes }: ScopedTableEntry): ScopedSelection {
	return { plan, discard, deleteUnmerged, keepBranches, reviewedDeletes };
}

function tableAssetRow(entry: ScopedTableEntry, row: string[], confirming: boolean, qualify: boolean, outcome?: string): string[] {
	const [id, type, state, detail] = row as [string, string, string, string];
	const reviewed = type === "Local branch" ? entry.scope.reviewedBranches.find((branch) => branch.name === id) : undefined;
	if (reviewed) {
		const selected = entry.selected && entry.reviewedDeletes.has(id) && canReviewBranch(reviewed);
		const risks = ["Ownership unproven", reviewed.mergeStatus, reviewed.revision.slice(0, 12),
			...(!canReviewBranch(reviewed) && reviewed.reason !== reviewed.mergeStatus ? [reviewed.reason] : [])];
		return [id, type, outcome ?? (selected ? "Ready" : "Keep"),
			[...(selected ? ["Delete"] : []), ...risks, ...(!selected && !confirming && entry.selected && canReviewBranch(reviewed) ? ["Space: Delete"] : [])].join(" · ")];
	}
	const keep = !entry.selected || (type === "Local branch" && entry.keepBranches.has(id));
	const asset = qualify && (type === "Local artifact" || type === "Local change") ? `${entry.scope.candidate.slug}:${id}` : id;
	const approved = state === "Review" && !keep && (type === "Local branch" ? entry.deleteUnmerged.has(id) : entry.discard);
	const shownState = outcome ?? (approved ? "Ready" : state === "Ready" && keep ? "Keep" : state === "Review" && confirming ? "Keep" : state);
	let shownDetail = keep && state === "Ready" ? "Not selected" : detail;
	if (state === "Review" && type === "Worktree") {
		const count = entry.scope.changes.length;
		const discard = `Discard ${count} local change${count === 1 ? "" : "s"} and remove`;
		shownDetail = approved ? discard : confirming ? "Uncommitted changes · discard not selected" : `Uncommitted changes · Space: ${discard}`;
	} else if (state === "Review" && type === "Local branch") {
		shownDetail = approved ? `Delete · ${detail.replace(/^Unmerged/, "unmerged")}` : confirming || !entry.selected ? detail : `${detail} · Space: Delete`;
	}
	return [asset, type, shownState, shownDetail];
}

function toggleScopedTableAsset(entry: ScopedTableEntry, id: string | undefined, type: string | undefined): void {
	if (!entry.scope.ready) return;
	if (type === "Worktree") {
		entry.selected = !entry.selected;
		entry.discard = Boolean(entry.selected && entry.scope.dirtyEvidence);
	} else if (entry.selected && type === "Local branch" && id) {
		const selection = entry.scope.reviewedBranches.some((branch) => branch.name === id && canReviewBranch(branch)) ? entry.reviewedDeletes
			: entry.scope.unmerged.some((branch) => branch.name === id) ? entry.deleteUnmerged
			: entry.scope.branches.some((branch) => branch.name === id && !branch.reason) ? entry.keepBranches : undefined;
		if (selection && !selection.delete(id)) selection.add(id);
	}
}

function refreshTableSelection(entry: ScopedTableEntry, after: ScopedFinishPlan, root: string, defaults: ScopedFinishDefaults): boolean {
	const before = entry.scope;
	const oldIdentity = before.candidate.ignoredData?.worktreeIdentity;
	const newIdentity = after.candidate.ignoredData?.worktreeIdentity;
	const sameWorktree = oldIdentity && newIdentity && oldIdentity.device === newIdentity.device && oldIdentity.inode === newIdentity.inode;
	const sameDiscard = entry.discard && before.dirtyEvidence === after.dirtyEvidence && before.target?.fingerprint === after.target?.fingerprint;
	const staysSelected = entry.selected && after.ready && sameWorktree && (entry.discard ? sameDiscard : !after.dirtyEvidence);
	const sameBranch = (branch: (typeof after.branches)[number]) => before.branches.some((old) => old.name === branch.name && old.revision === branch.revision &&
		old.baseRef === branch.baseRef && old.baseRevision === branch.baseRevision && old.reason === branch.reason);
	const approvedBranches = new Set(after.unmerged.filter((branch) => staysSelected && entry.deleteUnmerged.has(branch.name) && sameBranch(branch)).map(({ name }) => name));
	const approvedReviewed = new Set(after.reviewedBranches.filter((branch) => staysSelected && entry.reviewedDeletes.has(branch.name) && canReviewBranch(branch) &&
		before.reviewedBranches.some((old) => JSON.stringify(old) === JSON.stringify(branch))).map(({ name }) => name));
	let cleared = (entry.selected && !staysSelected) || (entry.discard && !sameDiscard) || approvedBranches.size !== entry.deleteUnmerged.size ||
		approvedReviewed.size !== entry.reviewedDeletes.size;
	for (const branch of after.branches) if (!branch.reason && staysSelected && !sameBranch(branch) && !entry.keepBranches.has(branch.name)) {
		entry.keepBranches.add(branch.name);
		cleared = true;
	}
	entry.selected = Boolean(staysSelected);
	entry.discard = Boolean(staysSelected && after.dirtyEvidence && sameDiscard);
	entry.deleteUnmerged = approvedBranches;
	entry.reviewedDeletes = approvedReviewed;
	entry.scope = after;
	entry.rows = scopedFinishRows(root, after, defaults);
	return cleared;
}

export function prepareMarkedFinish(root: string, invocationRoot: string, marked: SessionMetadata[], options: PresentationOptions,
	progress: (message: string) => void): MarkedFinishReview {
	const defaults = scopedFinishDefaults();
	type ReviewItem = { entry?: ScopedTableEntry; problem?: string; cleared?: boolean };
	const inspect = (record: SessionMetadata, index: number, update: (message: string) => void, previous?: ReviewItem): ReviewItem => {
		const label = `Checking ${index + 1}/${marked.length} · ${record.slug}`;
		update(label);
		const keep = (problem: string): ReviewItem => ({ problem, cleared: previous?.entry?.selected });
		try {
			let updatedAt = Date.now();
			const plan = inspectScopedFinish(root, invocationRoot, record.slug, defaults, true, (phase, status, detail) => {
				if (phase.startsWith("inspect-metadata-chunk:") && status === "completed" && detail && Date.now() - updatedAt >= 200) {
					updatedAt = Date.now();
					update(`${label} · ${cleanupDiagnostic(detail)}`);
				}
			});
			if (!plan.metadata || plan.metadata.sessionId !== record.sessionId || plan.metadata.createdAt !== record.createdAt ||
				plan.metadata.worktreePath !== record.worktreePath) return keep("Recorded session changed since marking; reopen the inventory.");
			const entry = previous?.entry ?? scopedTableEntry(root, plan, defaults, previous === undefined);
			return { entry, cleared: previous?.entry ? refreshTableSelection(entry, plan, root, defaults) : false };
		} catch (error) { return keep(error instanceof Error ? error.message : String(error)); }
	};
	let items = marked.map((record, index) => inspect(record, index, progress));
	const assetRows = () => items.flatMap(({ entry, problem }, index) => {
		if (entry?.scope.ready) return entry.rows.map((raw) => ({ entry, raw }));
		return [{ entry: undefined, raw: [marked[index]!.slug, "Session", "Blocked", problem || entry?.rows[0]?.[3] || "Worktree is not ready"] }];
	});
	const selected = () => items.flatMap(({ entry }) => entry?.selected ? [entry] : []);
	return {
		rows(confirming) { return assetRows().map(({ entry, raw }) => (entry ? tableAssetRow(entry, raw, confirming, true) : raw).map(cleanupDiagnostic)); },
		get finishCount() { return selected().length; },
		toggle(index) { const row = assetRows()[index]; if (row?.entry) toggleScopedTableAsset(row.entry, row.raw[0], row.raw[1]); },
		recheck(update) {
			items = marked.map((record, index) => inspect(record, index, update, items[index]!));
			return items.some(({ cleared }) => cleared);
		},
		apply: () => applyScopedSelection(root, invocationRoot, selected().map(approvedTableSelection), defaults, options),
	};
}

function showScopedSelection(selected: ScopedSelection[], keep: string[], options: PresentationOptions): void {
	process.stdout.write(`\nFinish: ${selected.map(({ plan }) => plan.candidate.slug).join(", ")}\n`);
	if (keep.length) process.stdout.write(`Keep: ${keep.join(", ")}\n`);
	const qualify = selected.length > 1;
	const losses = selected.flatMap(({ plan, discard, deleteUnmerged }) => {
		const identifyPath = (path: string) => qualify ? `${plan.candidate.slug}:${path}` : path;
		return [
			...(discard ? plan.changes.map(({ path, originalPath }) => [identifyPath(path), "Local change", "Ready", originalPath ? `Discard · From ${identifyPath(originalPath)}` : "Discard"]) : []),
			...plan.unmerged.map((branch) => [branch.name, "Local branch", deleteUnmerged.has(branch.name) ? "Ready" : "Keep",
				`${deleteUnmerged.has(branch.name) ? "Delete · unmerged" : "Unmerged"} · ${branch.revision.slice(0, 12)}`]),
			...plan.artifacts.map((path) => [identifyPath(path), "Local artifact", "Ready", "Remove · project policy"]),
		];
	});
	process.stdout.write(renderScopedRows(losses, options));
}

function finishCascade(root: string, invocationRoot: string, parent: ScopedFinishPlan, defaults: ScopedFinishDefaults, options: PresentationOptions, rewind: () => boolean): number {
	let previous = new Map([[parent.candidate.slug, scopedFinishRows(root, parent, defaults)]]);
	for (;;) {
		const selected: ScopedSelection[] = [], keep: string[] = [];
		const reviewed = new Map<string, string[][]>();
		const seen = new Set<string>();
		const visit = (expected: SessionMetadata) => {
			const plan = inspectScopedFinish(root, invocationRoot, expected.slug, defaults, true);
			if (!expected.sessionId || seen.has(expected.sessionId) || plan.metadata?.sessionId !== expected.sessionId || plan.metadata.parentSessionId !== expected.parentSessionId) {
				throw new CliError(`Cannot verify cascade identity for ${expected.slug}. No local assets removed.`);
			}
			seen.add(expected.sessionId);
			for (const child of plan.children) visit(child);
			const slug = plan.candidate.slug;
			if (plan.ready) selected.push({ plan, discard: Boolean(plan.dirtyEvidence), deleteUnmerged: new Set(plan.unmerged.map(({ name }) => name)) });
			else keep.push(slug);
			const rows = scopedFinishRows(root, plan, defaults).map(([id, type, state, detail]) => {
				const path = type === "Local change" || type === "Local artifact";
				const asset = path && parent.children.length ? `${slug}:${id}` : id!;
				if (!plan.ready || state !== "Review") return [asset, type!, state!, detail!];
				return [asset, type!, "Ready", type === "Local branch" ? `Delete · ${detail!.replace(/^Unmerged/, "unmerged")}` : detail!];
			});
			reviewed.set(slug, rows);
		};
		visit(parent.metadata!);
		const inPlace = rewind();
		const rows = [...reviewed].flatMap(([slug, entries]) => {
			const prior = previous.get(slug);
			return inPlace || !prior ? entries : entries.filter((row) => !prior.some((old) =>
				old[1] === row[1] && old[2] === row[2] && old[3] === row[3] && (old[0] === row[0] || `${slug}:${old[0]}` === row[0])));
		});
		if (inPlace) process.stdout.write(`Finish · ${parent.candidate.slug}\n\n`);
		process.stdout.write(`\nFinish: ${selected.map(({ plan }) => plan.candidate.slug).join(", ") || "none"}\n`);
		if (keep.length) process.stdout.write(`Keep: ${keep.join(", ")}\n`);
		process.stdout.write(renderScopedRows(rows, options));
		previous = reviewed;
		if (keep.length && confirm("Recheck blocked sessions before confirming? [y/N]")) continue;
		if (!selected.length) throw new CliError("Nothing can finish. No local assets removed.");
		if (!confirm("Apply this plan? [y/N]")) throw new CliError("Finish cancelled. No local assets removed.");
		return applyScopedSelection(root, invocationRoot, selected, defaults, options);
	}
}

async function finishInTable(root: string, invocationRoot: string, plan: ScopedFinishPlan, defaults: ScopedFinishDefaults, options: PresentationOptions): Promise<number> {
	const slug = plan.candidate.slug;
	const session = (scope: ScopedFinishPlan, selected: boolean) => scopedTableEntry(root, scope, defaults, selected);
	type Entry = ScopedTableEntry;
	type Row = { cells: string[]; entry?: Entry; group?: boolean; summary?: boolean };
	const parent = session(plan, true);
	const canSelectAll = () => Boolean(parent.scope.children.length || parent.scope.dirtyEvidence || parent.scope.unmerged.length);
	let children: Entry[] | undefined;
	let expanded = false, reviewing = false, apply = false, progress = "", notice = "";
	const finished: string[] = [];
	const outcomes = new Map<string, string>();
	const outcomeKey = (...parts: string[]) => JSON.stringify(parts);
	const selected = () => [...(children ?? [])].reverse().concat(parent).filter((entry) => entry.selected);
	const inspectChild = (child: SessionMetadata, owner: Entry): Entry => {
		const scope = inspectScopedFinish(root, invocationRoot, child.slug, defaults, true);
		if (scope.metadata?.sessionId !== child.sessionId || scope.metadata?.parentSessionId !== owner.scope.metadata?.sessionId) {
			throw new CliError(`Child ${child.slug} changed during review. No local assets removed.`);
		}
		return session(scope, false);
	};
	const selectAll = () => {
		const seen = new Set([parent.scope.metadata?.sessionId]);
		const descendants: Entry[] = [];
		const visit = (owner: Entry) => {
			for (const child of owner.scope.children) {
				if (seen.has(child.sessionId)) throw new CliError(`Unresolved ancestry for ${child.slug}. No local assets removed.`);
				seen.add(child.sessionId);
				const entry = inspectChild(child, owner);
				descendants.push(entry);
				visit(entry);
			}
		};
		visit(parent);
		children = descendants;
		expanded = true;
		for (const entry of [parent, ...descendants]) {
			entry.selected = entry.scope.ready;
			entry.discard = Boolean(entry.selected && entry.scope.dirtyEvidence);
			entry.deleteUnmerged = new Set(entry.selected ? entry.scope.unmerged.map(({ name }) => name) : []);
			entry.keepBranches.clear();
			entry.reviewedDeletes.clear();
		}
	};
	const recheck = () => {
		notice = "Rechecking worktrees…";
		table.draw();
		let cleared = false;
		for (const entry of [parent, ...(children ?? [])]) {
			const before = entry.scope;
			const after = inspectScopedFinish(root, invocationRoot, before.candidate.slug, defaults, true);
			if (!after.metadata || after.metadata.sessionId !== before.metadata?.sessionId ||
				after.metadata.parentSessionId !== before.metadata?.parentSessionId || after.metadata.createdAt !== before.metadata?.createdAt ||
				after.metadata.worktreePath !== before.metadata?.worktreePath) {
				throw new CliError(`Session ${before.candidate.slug} changed during review. No local assets removed.`);
			}
			if (refreshTableSelection(entry, after, root, defaults)) cleared = true;
		}
		notice = cleared ? "Rechecked. Changed actions were deselected." : "Rechecked. Selection unchanged.";
	};
	const assetRows = (entry: Entry): Row[] => entry.rows.map((row) => {
		const [id, type] = row;
		const name = entry.scope.candidate.slug;
		const outcome = outcomes.get(outcomeKey(name, type!, id!)) ?? outcomes.get(outcomeKey(name, type!));
		return { entry, cells: tableAssetRow(entry, row, reviewing, entry !== parent, outcome) };
	});
	const rows = (): Row[] => {
		const result = assetRows(parent);
		if ((parent.scope.children.length || children?.length) && !reviewing) result.push({ group: true, cells: [slug, "Child sessions", "", expanded ? "Left: Collapse" : `${(children?.length ?? parent.scope.children.length) - (children?.filter((child) => child.selected).length ?? 0)} unselected · Right: Expand`] });
		if (expanded || reviewing) for (const child of children ?? []) {
			const name = child.scope.candidate.slug;
			const needsDiscard = Boolean(child.scope.dirtyEvidence && !child.selected);
			const detail = !child.scope.ready ? child.rows[0]?.[3] || "Worktree not ready"
				: finished.includes(name) ? "Cleanup completed" : reviewing ? child.selected ? "Selected" : "Not selected"
					: needsDiscard ? "Uncommitted changes · Right: Show assets" : `${child.selected ? "Selected" : "Not selected"} · Right: Show assets`;
			result.push({ entry: child, summary: true, cells: [name, "Child session",
				finished.includes(name) ? "Finished" : child.selected ? "Ready" : !child.scope.ready ? "Blocked" : needsDiscard && !reviewing ? "Review" : "Keep", detail] });
			if (child.expanded || (reviewing && child.selected)) result.push(...assetRows(child));
		}
		return result;
	};
	const table = new InteractiveTable((index) => {
		const visible = rows();
		const focused = visible[index]?.cells;
		return {
			title: `${reviewing ? "Confirm finish" : "Finish"} · ${slug}`,
			headers: scopedAssetHeaders,
			rows: visible.map(({ cells }) => cells),
			footer: progress ? "Applying finish plan…" : reviewing ? "Finish selected assets? Y: Yes   Esc: Back   Q: Quit"
				: `Up/Down: Move  Space: Toggle  Enter: Finish  R: Recheck  Q: Quit${canSelectAll() ? "  A: Finish all" : ""}${parent.scope.children.length ? "  ←/→: Fold" : ""}`,
			detail: progress || notice || focused?.[3] || focused?.[0],
			cellColor(row, column) {
				if (column === 1) return 36;
				if (column !== 2) return;
				return ({ Ready: 32, Review: 33, Blocked: 31, Keep: 2, Removing: 33, Deleting: 33, Removed: 32, Deleted: 32, Archived: 32, Finished: 32 } as Record<string, number>)[visible[row]?.cells[2] ?? ""];
			},
		};
	}, options.color);
	try {
		table.open();
		await table.choose((key, index) => {
			if (key === "q") return true;
			if (key === "escape") { reviewing = false; return false; }
			if (key === "y" && reviewing) { apply = true; return true; }
			if (key === "return" || key === "enter") {
				if (selected().length) reviewing = true;
				return false;
			}
			if (reviewing) return false;
			notice = "";
			if (key === "r") { recheck(); return false; }
			if (key === "a" && canSelectAll()) { selectAll(); return false; }
			const row = rows()[index];
			if (!row) return false;
			if (row.group && (key === "right" || key === "left" || key === "space")) {
				expanded = key === "space" ? !expanded : key === "right";
				if (expanded && !children) children = parent.scope.children.map((child) => inspectChild(child, parent));
			}
			const entry = row.entry;
			if (!entry) return false;
			if (row.summary && (key === "right" || key === "left")) entry.expanded = key === "right";
			if (key === "space" && !(row.summary && entry.scope.dirtyEvidence && !entry.selected)) {
				toggleScopedTableAsset(entry, row.cells[0], row.summary ? "Worktree" : row.cells[1]);
			}
			return false;
		});
		if (!apply) return 0;
		applyScopedSelection(root, invocationRoot, selected().map(approvedTableSelection), defaults, options, {
			update(label) { progress = label; table.draw(); }, flush() {},
			asset(name, type, state, id) {
				outcomes.set(outcomeKey(name, type, ...(id === undefined ? [] : [id])), state);
				table.draw();
			},
			finished(name) { finished.push(name); table.draw(); },
		});
	} finally {
		table.close();
		for (const name of finished) writeScopedFinished(name, defaults);
	}
	return 0;
}

async function finishUnrecordedWithReview(root: string, invocationRoot: string, slug: string, options: PresentationOptions, showTable: boolean): Promise<number> {
	let plan: ReturnType<typeof inspectUnrecordedRelease>;
	const heading = `Finish · ${slug} · unrecorded worktree`;
	try { plan = inspectUnrecordedRelease(root, invocationRoot, slug); }
	catch (error) {
		process.stdout.write(`${heading}\n\n` + renderScopedRows([[slug, "Worktree", "Blocked", error instanceof Error ? error.message : String(error)]], options));
		throw new CliError("Unrecorded worktree could not be verified. No local assets removed.");
	}
	const { target } = plan;
	const rows = [
		[relative(root, target.worktreePath), "Worktree", "Review", `Remove · Git registration verified · HEAD ${target.head.slice(0, 12)}`],
		[slug, "Session record", "Keep", "Session record missing; managed activity history unavailable"],
		[target.currentBranch!, "Local branch", "Keep", "All branches preserved"],
		...plan.artifacts.map((path) => [path, "Local artifact", "Review", "Remove · project policy"]),
	];
	if (showTable) {
		let confirming = false, apply = false;
		const table = new InteractiveTable((index) => ({
			title: heading, headers: scopedAssetHeaders, rows,
			footer: confirming ? "Remove worktree and keep all branches? Y: Yes  Esc: Back  Q: Quit" : "Enter: Finish  Q: Quit",
			detail: rows[index]?.[3],
		}), options.color);
		try {
			table.open();
			await table.choose((key) => {
				if (key === "q") return true;
				if (key === "escape") confirming = false;
				if (key === "return" || key === "enter") confirming = true;
				if (key === "y" && confirming) { apply = true; return true; }
				return false;
			});
		} finally { table.close(); }
		if (!apply) return 0;
	} else {
		process.stdout.write(`${heading}\n\n` + renderScopedRows(rows, options));
		if (!process.stdin.isTTY || !process.stdout.isTTY || !process.stderr.isTTY) throw new CliError("Unrecorded worktree removal requires terminal confirmation.");
		if (!confirm("Remove this worktree and keep all branches? [y/N]")) return 0;
	}
	applyUnrecordedRelease(root, invocationRoot, slug, plan);
	process.stdout.write(`Finished · ${slug}. All branches preserved. No session record created.\n`);
	return 0;
}

export async function finishScopedSession(root: string, invocationRoot: string, slug: string, options: PresentationOptions & { requireInteractive?: boolean }): Promise<number> {
	const terminals = [process.stdin.isTTY, process.stdout.isTTY, process.stderr.isTTY];
	const interactive = terminals.every(Boolean);
	const showTable = interactive && !options.verbose && interactiveTableAvailable();
	if (options.requireInteractive && !showTable) throw new CliError("Interactive finish requires a capable terminal. No local assets removed.");
	if (!interactive && terminals.some(Boolean)) throw new CliError("Finish cannot confirm with partially redirected terminal streams. No local assets removed.");
	if (!sessionRecordExists(root, slug)) return await finishUnrecordedWithReview(root, invocationRoot, slug, options, showTable);
	const defaults = scopedFinishDefaults();
	for (;;) {
		const plan = inspectScopedFinish(root, invocationRoot, slug, defaults, interactive);
		if (showTable && plan.metadata) return await finishInTable(root, invocationRoot, plan, defaults, options);
		if (options.requireInteractive) throw new CliError(`Cannot open the finish table for ${slug}. No local assets removed.`);
		const canReviewCascade = plan.children.length > 0 || (plan.ready && Boolean(plan.dirtyEvidence || plan.unmerged.length));
		const terminal = interactive && canReviewCascade && !options.verbose ? observableTerminal() : undefined;
		const height = showScopedFinish(root, plan, defaults, options, interactive);
		const question = plan.children.length ? "Review Finish all (including descendants)? [y/N]" : "Review all pending changes? [y/N]";
		let simpleEcho = false;
		if (interactive && canReviewCascade && confirm(question, (simple) => { simpleEcho = simple; })) {
			return finishCascade(root, invocationRoot, plan, defaults, options, () => {
				if (!simpleEcho || !terminal) return false;
				simpleEcho = false;
				const after = observableTerminal();
				if (!after || after.columns !== terminal.columns || after.rows !== terminal.rows || height + 2 >= after.rows ||
					question.length + 4 >= after.columns || (process.stdout.columns || 80) !== after.columns) return false;
				process.stdout.write(`\r\x1b[${height + 1}A\x1b[J`);
				return true;
			});
		}
		if (!plan.ready) {
			if (interactive && confirm("Recheck readiness? [y/N]")) continue;
			throw new CliError("Finish blocked. No local assets removed.");
		}
		const unreviewed = plan.dirtyEvidence || plan.unmerged.length;
		if (unreviewed && !interactive) throw new CliError("Confirmation required. Run finish in a terminal to review these assets.");
		const own = interactive ? approveScopedAssets(plan) : { plan, discard: false, deleteUnmerged: new Set<string>() };
		if (!own) throw new CliError("Finish cancelled. No local assets removed.");
		const reviewChildren = interactive && plan.children.length > 0;
		const children = reviewChildren ? reviewFinishChildren(root, invocationRoot, plan, defaults, options) : [];
		const selected = [...children, own];
		if (interactive) {
			if (unreviewed || reviewChildren) {
				const keep = plan.children.filter((child) => !children.some(({ plan }) => plan.metadata?.sessionId === child.sessionId));
				showScopedSelection(selected, keep.map(({ slug }) => slug), options);
			}
			if (!confirm("Apply the listed cleanup? [y/N]")) throw new CliError("Finish cancelled. No local assets removed.");
		}
		return applyScopedSelection(root, invocationRoot, selected, defaults, options);
	}
}
