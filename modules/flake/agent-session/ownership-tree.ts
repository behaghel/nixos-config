import { CliError } from "./runtime.ts";
import type { SessionMetadata } from "./types.ts";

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

// Selection uses one complete catalogue. Callers must refresh it before effects.
export function selectSessionTree(records: SessionMetadata[], slug: string) {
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
