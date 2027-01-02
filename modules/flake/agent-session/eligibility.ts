export interface CleanupBlocker {
	reason: string;
	problem?: string;
}

const priority = [
	"excluded", "invoking-worktree", "unresolved-resource", "dirty", "uncertain-operation",
	"live-operation", "unknown-process-evidence", "live-cwd", "other-owner", "ignored-local-data",
	"unknown-activity", "recent-activity", "worktree-locked", "submodules", "unresolved-evidence",
];

// Priority determines the summary only. Keep every observation, including
// multiple failures of the same kind, in the detailed evidence.
export function cleanupDecision(observed: readonly CleanupBlocker[], inspectionComplete: boolean) {
	const blockers = [...observed].sort((a, b) => priority.indexOf(a.reason) - priority.indexOf(b.reason));
	if (!inspectionComplete && !blockers.length) blockers.push({ reason: "unresolved-evidence" });
	return {
		reason: blockers[0]?.reason ?? "eligible",
		blockers,
		...(blockers.length ? { problem: blockers.map(item => item.problem ?? item.reason).join("; ") } : {}),
	};
}

// Review may fingerprint dirty work for a later approval, never waive a blocker.
export function canSnapshot(blockers: readonly CleanupBlocker[], inspectionComplete: boolean, reviewDirty: boolean) {
	return inspectionComplete && blockers.every(({ reason }) => reviewDirty && reason === "dirty");
}
