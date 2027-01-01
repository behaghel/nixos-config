import { describe, expect, it } from "bun:test";
import { selectSessionTree, sharedBranchClaims } from "../modules/flake/agent-session/ownership-tree.ts";
import type { SessionMetadata } from "../modules/flake/agent-session/types.ts";

// Identities are opaque here; validation of persisted UUIDs belongs to the reader.
function session(slug: string, parentSessionId: string | null = null): SessionMetadata {
	return { version: 3, slug, sessionId: `id-${slug}`, parentSessionId, branch: `agent/${slug}`,
		worktreePath: `/worktrees/${slug}`, remote: "origin", defaultBranch: "main",
		createdAt: "2026-01-01T00:00:00Z", conversation: null };
}

describe("recursive ownership", () => {
	it("selects descendants first in catalogue order, not by conversation provenance", () => {
		const parent = session("parent"), child = session("child", parent.sessionId);
		const other = session("other");
		other.creatorConversation = { parentSessionId: parent.sessionId!, piSessionId: "pi", sessionFile: "/other" };
		const records = [child, other, session("sibling", parent.sessionId), parent, session("leaf", child.sessionId)];
		expect(selectSessionTree(records, "parent").selected.map(r => r.slug)).toEqual(["leaf", "child", "sibling", "parent"]);
		expect(selectSessionTree(records, "child").selected.map(r => r.slug)).toEqual(["leaf", "child"]);
	});

	it("preserves every generation below a missing identity even after slug reuse", () => {
		const child = session("child", "old-parent"), leaf = session("leaf", child.sessionId);
		const records = [session("parent"), child, leaf];
		const result = selectSessionTree(records, "parent");
		expect(result.selected).toEqual([records[0]]);
		expect(result.ancestryIssues.map(issue => issue.slug)).toEqual(["child", "leaf"]);
		expect(selectSessionTree(records, "leaf").selected).toEqual([]);
	});

	it("never treats missing legacy ancestry as an independent root", () => {
		const legacy = session("legacy");
		delete legacy.sessionId;
		delete legacy.parentSessionId;
		legacy.version = 1;
		const result = selectSessionTree([legacy], "legacy");
		expect(result.selected).toEqual([]);
		expect(result.skipped[0]).toContain("unknown ancestry");
	});

	it("rejects duplicate identities and cycles even outside the requested subtree", () => {
		const root = session("root"), a = session("a"), b = session("b", a.sessionId);
		expect(() => selectSessionTree([root, a, { ...b, sessionId: a.sessionId }], "root")).toThrow("Duplicate session identity");
		expect(() => selectSessionTree([root, { ...a, parentSessionId: b.sessionId }, b], "root")).toThrow("Cyclic session ownership");
		expect(() => selectSessionTree([root], "absent")).toThrow("No managed session: absent");
	});

	it("counts a claimant once, excludes borrowed branches and scopes conflicts to selected sessions", () => {
		const root = session("root"), child = session("child", root.sessionId), outside = session("outside");
		const claim = { name: outside.branch, id: "recorded", creationCommit: "stale" };
		child.branches = [claim, claim];
		const borrowed = { ...session("borrowed"), branch: outside.branch, initialBranchOwned: false };
		expect(sharedBranchClaims([child, borrowed])).toEqual([]);
		const unrelated = session("unrelated");
		const result = selectSessionTree([root, child, outside, borrowed, unrelated,
			{ ...session("other"), branch: unrelated.branch }], "root");
		expect(result.sharedBranches.map(b => [b.name, b.claims.map(c => c.slug)])).toEqual([[outside.branch, ["child", "outside"]]]);
	});
});
