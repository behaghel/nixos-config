import { expect, it } from "bun:test";
import { activityBlocker, listedActivity, sessionActivityTree } from "../modules/flake/agent-session/inactivity.ts";
import type { SessionMetadata } from "../modules/flake/agent-session/types.ts";

const now = Date.parse("2026-01-08T00:00:00Z"), week = 7 * 86400000;
const at = (offset: number) => new Date(now - week + offset).toISOString();
function session(slug: string, creator?: string): SessionMetadata {
	return {
		version: 3, slug, sessionId: slug, branch: `agent/${slug}`, worktreePath: `/worktrees/${slug}`,
		remote: "origin", defaultBranch: "main", createdAt: at(0), conversation: null,
		creatorConversation: creator ? { parentSessionId: creator, piSessionId: "pi", sessionFile: "/pi" } : undefined,
	};
}

function evidence(target: SessionMetadata, ...others: SessionMetadata[]) {
	const nodes = sessionActivityTree([target, ...others]);
	return listedActivity(target, now, week, nodes.find(node => node.metadata.slug === target.slug));
}

it("includes the exact cutoff and blocks even one millisecond of newer work", () => {
	for (const offset of [-1, 0, 1, week + 1]) {
		const result = evidence({ ...session("root"), createdAt: at(offset) });
		expect(result.inactive).toBe(offset <= 0);
		expect(activityBlocker(result, true)).toBe(offset <= 0 ? undefined : "recent-activity");
		expect(activityBlocker(result, false)).toBeUndefined();
	}
});

it("uses the latest engagement and keeps creation as the tie breaker", () => {
	for (const offset of [-1, 0, 1]) {
		const result = evidence({ ...session("root"), lastWorkAt: at(offset) });
		expect(result.lastWorkAt).toBe(at(Math.max(0, offset)));
		expect(result.limitingEvidence).toBe(offset > 0 ? "managed-work" : "creation");
	}
});

it("rolls up creator descendants, not ownership alone, in the same order used by list", () => {
	const root = session("root"), child = session("child", "root");
	const leaf = { ...session("leaf", "child"), lastWorkAt: at(2) };
	const other = { ...session("other"), parentSessionId: "root", lastWorkAt: at(1) };
	expect(sessionActivityTree([other, child, root, leaf]).map(n => n.metadata.slug)).toEqual(["root", "child", "leaf", "other"]);
	expect(evidence(root, other).inactive).toBe(true);
	const result = evidence(root, child, leaf, other);
	expect(result.limitingEvidence).toBe("descendant:leaf");
	expect(result.lastWorkAt).toBe(at(2));
	expect(activityBlocker(result, true)).toBe("recent-activity");
});

it("never turns partial or missing evidence into permission to clean up", () => {
	const root = session("root");
	for (const result of [
		evidence({ ...root, createdAt: "invalid" }),
		evidence({ ...root, lastWorkAt: "invalid" }),
		evidence(root, { ...session("child", "root"), lastWorkAt: "invalid" }),
		listedActivity(root, now, week, undefined),
		listedActivity(root, now, week, undefined, "catalogue unavailable"),
	]) {
		expect(result.complete).toBe(false);
		expect(result.inactive).toBeNull();
		expect(result.problems.length).toBeGreaterThan(0);
		expect(activityBlocker(result, true)).toBe("unknown-activity");
		expect(activityBlocker(result, false)).toBe("unknown-activity");
	}
});

it("rejects duplicate identities and rootless creator cycles", () => {
	expect(() => sessionActivityTree([session("a"), { ...session("b"), sessionId: "a" }])).toThrow("Ambiguous session identities");
	expect(() => sessionActivityTree([session("a", "b"), session("b", "a")])).toThrow("Cycle in creator tree");
});
