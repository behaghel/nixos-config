import { expect, it } from "bun:test";
import { canSnapshot, cleanupDecision } from "../modules/flake/agent-session/eligibility.ts";

const priority = [
	"excluded", "invoking-worktree", "unresolved-resource", "dirty", "uncertain-operation",
	"live-operation", "unknown-process-evidence", "live-cwd", "other-owner", "ignored-local-data",
	"unknown-activity", "recent-activity", "worktree-locked", "submodules", "unresolved-evidence",
];

it("requires a complete inspection before reporting eligibility or preparing a snapshot", () => {
	expect(cleanupDecision([], true)).toEqual({ reason: "eligible", blockers: [] });
	expect(canSnapshot([], true, false)).toBe(true);
	expect(cleanupDecision([], false).reason).toBe("unresolved-evidence");
	expect(canSnapshot([], false, true)).toBe(false);
	expect(cleanupDecision([{ reason: "excluded" }], false).reason).toBe("excluded");
});

it("ranks every pair independently of evidence collection order without dropping either blocker", () => {
	for (const [index, reason] of priority.entries()) {
		for (const lower of priority.slice(index + 1)) {
			const expected = [{ reason }, { reason: lower }];
			for (const blockers of [expected, [...expected].reverse()]) {
				expect(cleanupDecision(blockers, true)).toEqual({ reason, blockers: expected, problem: `${reason}; ${lower}` });
			}
		}
	}
});

it("preserves diagnostics in observation order within a priority and leaves input untouched", () => {
	const blockers = [{ reason: "unresolved-evidence", problem: "status failed" }, { reason: "dirty" },
		{ reason: "unresolved-evidence", problem: "native inspection failed" }];
	expect(cleanupDecision(blockers, false).problem).toBe("dirty; status failed; native inspection failed");
	expect(blockers[0].problem).toBe("status failed");
});

it("dirty review permits a snapshot, not eligibility or bypass of any other blocker", () => {
	const dirty = [{ reason: "dirty" }];
	expect(cleanupDecision(dirty, true).reason).toBe("dirty");
	expect(canSnapshot(dirty, true, true)).toBe(true);
	expect(canSnapshot(dirty, false, true)).toBe(false);
	for (const reason of [...priority, "future-blocker"]) {
		expect(canSnapshot([{ reason }], true, false)).toBe(false);
		if (reason !== "dirty") expect(canSnapshot([...dirty, { reason }], true, true)).toBe(false);
	}
});
