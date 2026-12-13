import { matchesGlob } from "node:path";
import { sessionActivityTree } from "./inspection.ts";
import { InteractiveTable, interactiveTableAvailable } from "./interactive-table.ts";
import { formatActivityTime, formatStateTable, type InspectionProgress } from "./runtime.ts";
import { readMetadataInventory } from "./sessions.ts";
import type { PresentationOptions, SessionMetadata } from "./types.ts";

export interface MarkedFinishReview {
	rows(confirming: boolean): string[][];
	finishCount: number;
	toggle(row: number): void;
	recheck(progress: (message: string) => void): boolean;
	apply(): number;
}

export async function browseInventory(root: string, options: PresentationOptions, prepareFinish: (marked: SessionMetadata[], progress: (message: string) => void) => MarkedFinishReview): Promise<number> {
	if (!interactiveTableAvailable()) { showInventory(root, false, options); return 0; }
	const records = sessionActivityTree(readMetadataInventory(root));
	const children = new Set(records.flatMap((node) => node.children));
	const roots = records.filter((node) => !children.has(node));
	const collapsed = new Set<(typeof records)[number]>();
	const marked = new Set<(typeof records)[number]>();
	let pattern: { text: string; inverse: boolean } | undefined;
	let review: MarkedFinishReview | undefined;
	let confirm = false, apply = false, checking = false, notice = "";
	const now = Date.now();
	const visible = () => {
		const result: typeof records = [];
		const visit = (node: (typeof records)[number]) => {
			result.push(node);
			if (!collapsed.has(node)) node.children.forEach(visit);
		};
		roots.forEach(visit);
		return result;
	};
	const table = new InteractiveTable((index) => {
		if (review) {
			const rows = review.rows(confirm);
			const count = review.finishCount;
			return {
				title: `Finish ${count} · Keep ${marked.size - count} · ${marked.size} marked`,
				headers: ["ASSET", "TYPE", "STATE", "DETAIL"], rows,
				footer: checking ? "Rechecking marked sessions · no changes applied" : confirm ? "Y: Apply   Esc: Back   Q: Quit"
					: "Space: Toggle  R: Recheck  Enter: Confirm  Esc: Back  Q: Quit",
				detail: notice || rows[index]?.[3],
				cellColor: (row, column) => column === 2 ? ({ Ready: 32, Review: 33, Blocked: 31, Keep: 2 } as Record<string, number>)[rows[row]?.[2] ?? ""] : undefined,
			};
		}
		const rows = visible();
		const folded = marked.size - rows.filter((node) => marked.has(node)).length;
		return {
			title: `${records.length} ${records.length === 1 ? "Session" : "Sessions"} · recorded inventory · ${marked.size} marked${folded ? ` · ${folded} folded` : ""}`,
			headers: ["SESSION", "BRANCH", "LAST ACTIVE", ...(options.verbose ? ["WORKTREE"] : [])],
			rows: rows.map((node) => {
				const { metadata, activity, prefix } = node;
				return [`${marked.has(node) ? "* " : ""}${prefix}${metadata.slug}${collapsed.has(node) ? " [+]" : ""}`, metadata.branch, formatActivityTime(activity, now),
					...(options.verbose ? [metadata.worktreePath] : [])];
			}),
			detail: notice || (rows[index]?.metadata.worktreePath ?? "No recorded agent sessions."),
			footer: pattern ? `${pattern.inverse ? "Mark non-matching" : "Mark matching"}: ${pattern.text}`
				: checking ? "Building finish review · no changes applied" : "Space: Mark M: Match I: Nonmatch C: Clear F: Finish marked Q: Quit",
			cellColor: (_row, column) => column === 2 ? 36 : undefined,
		};
	}, options.color);
	try {
		table.open();
		await table.choose((key, index, text) => {
			if (pattern) {
				if (key === "escape") { pattern = undefined; notice = ""; }
				else if (key === "backspace") pattern.text = pattern.text.slice(0, -1);
				else if (key === "return" || key === "enter") {
					const { text: glob, inverse } = pattern;
					pattern = undefined;
					if (!glob) { notice = "No pattern entered; marks unchanged."; return false; }
					const matches = records.filter(({ metadata }) => matchesGlob(metadata.slug, glob) !== inverse);
					const count = marked.size;
					matches.forEach((node) => marked.add(node));
					notice = `${marked.size - count} marks added.`;
				} else if (text && /^[ -~]+$/.test(text)) pattern.text = (pattern.text + text).slice(0, 256);
				return false;
			}
			if (key === "q") return true;
			if (review) {
				if (key === "escape") { notice = ""; if (confirm) confirm = false; else review = undefined; }
				if (key === "space" && !confirm) { notice = ""; review?.toggle(index); }
				if (key === "r" && !confirm) {
					checking = true;
					try {
						const cleared = review.recheck((message) => { notice = message; table.draw(); });
						notice = cleared ? "Rechecked. Changed actions were deselected." : "Rechecked. Selection unchanged.";
					} finally { checking = false; }
				}
				if ((key === "return" || key === "enter") && review?.finishCount) confirm = true;
				if (key === "y" && confirm) { apply = true; return true; }
				return false;
			}
			if (key === "escape") return true;
			notice = "";
			const node = visible()[index];
			if (key === "left" && node?.children.length) collapsed.add(node);
			if (key === "right" && node) collapsed.delete(node);
			if (key === "space" && node && !marked.delete(node)) marked.add(node);
			if (key === "m" || key === "i") { pattern = { text: "", inverse: key === "i" }; notice = "Glob against session slugs · Enter: Mark · Esc: Cancel"; }
			if (key === "c") marked.clear();
			if (key === "f") {
				if (marked.size) {
					checking = true;
					const update = (message: string) => { notice = message; table.draw(); };
					update("Checking marked sessions…");
					try {
						review = prepareFinish(records.filter((entry) => marked.has(entry)).map(({ metadata }) => metadata), update);
					} finally { checking = false; notice = ""; }
				} else notice = "Mark at least one session first.";
			}
			return false;
		}, () => Boolean(pattern));
	} finally { table.close(); }
	return apply ? review!.apply() : 0;
}

// Binding inventory, not a claim about live Git state or cleanup eligibility.
// Read every record before output: an unreadable record cannot prove absence.
export function showInventory(root: string, json: boolean, options: PresentationOptions = {}, progress?: InspectionProgress): void {
	const records = sessionActivityTree(readMetadataInventory(root));
	const sessions = records.map(({ metadata: { slug, branch, worktreePath } }) =>
		({ slug, branch, worktreePath }));
	progress?.flush();
	if (json) {
		process.stdout.write(`${JSON.stringify({ version: 1, command: "list", sessions })}\n`);
		return;
	}
	if (!sessions.length) {
		process.stdout.write("No recorded agent sessions.\n");
		return;
	}
	const now = Date.now();
	const headers = ["SESSION", "BRANCH", "LAST ACTIVE", ...(options.verbose ? ["WORKTREE"] : [])];
	const rows = records.map(({ metadata, activity, prefix }) =>
		[prefix + metadata.slug, metadata.branch, formatActivityTime(activity, now), ...(options.verbose ? [metadata.worktreePath] : [])]);
	process.stdout.write(formatStateTable(headers, rows, options, (_row, column) => column === 0 ? 1 : column === 2 ? 36 : 2));
}
