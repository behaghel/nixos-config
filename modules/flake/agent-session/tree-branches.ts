import { git, branchCheckedOutElsewhere, assertBranchRefsUnchanged, deleteBranchRef, type BranchRef } from "./git.ts";
import { readMetadata, readMetadataInventory } from "./sessions.ts";
import { sessionBaseBranch, sessionBranchSets } from "./inspection.ts";
import { CliError, run } from "./runtime.ts";
import type { Target } from "./retirement.ts";
import type { SessionMetadata } from "./types.ts";

export interface TreeBranch extends BranchRef {
	metadata: SessionMetadata;
	reason?: string;
	mergeStatus?: string;
}

// Branch deletion is a separate, terminal-only approval. The ordinary tree
// receipt continues to authorize branch-preserving worktree cleanup only.
export function inspectTreeBranches(root: string, targets: Target[], mergeBranches?: string[], manuallyReviewed = false): TreeBranch[] {
	const worktrees = new Set(targets.map((target) => target.worktreePath));
	const branches: TreeBranch[] = [];
	const primaryBranch = git(root, ["branch", "--show-current"]);
	for (const target of targets) {
		const metadata = readMetadata(root, target.slug);
		const owned = sessionBranchSets(metadata, root).owned;
		const baseNames = mergeBranches ?? [sessionBaseBranch(metadata)];
		const bases = baseNames.map((branch) => {
			const ref = `refs/heads/${branch}`;
			if (mergeBranches && run("git", ["check-ref-format", ref], root).status !== 0) throw new CliError(`Invalid mergeBranches entry: ${JSON.stringify(branch)}.`);
			return { ref, tip: run("git", ["show-ref", "--verify", "--hash", ref], root) };
		});
		const available = bases.filter(({ tip }) => tip.status === 0);
		for (const [name, revision] of Object.entries(target.branches)) {
			let reason: string | undefined;
			let base = available[0] ?? bases[0]!;
			if (!manuallyReviewed && !owned.includes(name)) reason = "unclaimed or unresolved ownership";
			else if ([primaryBranch, metadata.defaultBranch, sessionBaseBranch(metadata), ...baseNames].includes(name)) reason = "protected base branch";
			if ((!reason || manuallyReviewed) && branchCheckedOutElsewhere(root, name, worktrees)) {
				reason = [reason, "checked out outside the selected tree"].filter(Boolean).join(" · ");
			}
			if (manuallyReviewed && run("git", ["symbolic-ref", "--quiet", `refs/heads/${name}`], root).status !== 1) {
				reason = [reason, "symbolic or unreadable branch ref"].filter(Boolean).join(" · ");
			}
			let mergeProblem: string | undefined;
			if (!reason || manuallyReviewed) {
				if (!available.length) mergeProblem = mergeBranches ? "merge status unavailable" : `local merge base unavailable: ${base.ref}`;
				else {
					let merged = false, unknown = false;
					for (const candidate of available) {
						const check = run("git", ["merge-base", "--is-ancestor", revision, candidate.tip.stdout], root);
						if (check.status === 0) { base = candidate; merged = true; break; }
						if (check.status !== 1) unknown = true;
					}
					if (!merged) mergeProblem = unknown ? (mergeBranches ? "merge status unavailable" : `merge status unavailable for ${base.ref}`)
						: mergeBranches ? "unmerged" : `unmerged into ${base.ref}`;
				}
			}
			reason ??= mergeProblem;
			branches.push({ name, revision, baseRef: base.ref, baseRevision: base.tip.stdout, metadata, ...(reason ? { reason } : {}),
				...(manuallyReviewed ? { mergeStatus: mergeProblem ?? "merged" } : {}) });
		}
	}
	return branches;
}

export function treeBranchSummary(branches: TreeBranch[], deleteEligible: boolean): string {
	return branches.map((branch) => branch.reason
		? `  preserve: ${branch.name} (${branch.reason})\n`
		: deleteEligible ? `  delete: ${branch.name} @ ${branch.revision.slice(0, 12)} (merged into ${branch.baseRef} @ ${branch.baseRevision.slice(0, 12)})\n`
		: `  preserve: ${branch.name} (eligible for deletion; merged into ${branch.baseRef})\n`).join("");
}

export function deleteTreeBranch(root: string, branch: TreeBranch, allowUnmerged = false): void {
	assertTreeBranchUnchanged(root, branch, new Set(), allowUnmerged);
	deleteBranchRef(root, branch, allowUnmerged);
}

export function assertTreeBranchUnchanged(root: string, branch: TreeBranch, allowedWorktrees: Set<string>, allowUnmerged = false): void {
	assertBranchRefsUnchanged(root, branch, allowedWorktrees, allowUnmerged);
	if (!sessionBranchSets(branch.metadata, root).owned.includes(branch.name)) throw new CliError(`Branch ownership evidence changed: ${branch.name}; preserved.`);
	const claims = readMetadataInventory(root).filter((record) =>
		(record.branches?.some((entry) => entry.name === branch.name) ?? record.branch === branch.name) && record.sessionId !== branch.metadata.sessionId);
	if (claims.length) throw new CliError(`Branch has another session claim: ${branch.name}; preserved.`);
}
