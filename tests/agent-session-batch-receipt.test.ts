import { expect, it } from "bun:test";
import { decodeReceipt, encodeReceipt, replayRefusal } from "../modules/flake/agent-session/batch-receipt.ts";

const target = { slug: "one", worktreePath: "/worktrees/one", metadataHash: "a".repeat(64),
	fingerprint: "b".repeat(64), branches: { "agent/one": "c".repeat(40) } };
const receipt = { version: 1 as const, rootKey: "root", observedAt: "2026-01-08T00:00:00Z", inactiveMs: 86400000,
	exclusions: ["keep"], keepBranch: true as const, targets: [target] };
const decode = (expected: string) => decodeReceipt({ ...receipt, expected }, () => receipt.rootKey);

it("round-trips the v1 approval, including an empty selection and ordered targets", () => {
	const second = { ...target, slug: "two", worktreePath: "/worktrees/two" };
	for (const targets of [[], [second, target]]) {
		const approval = { ...receipt, targets };
		expect(decode(encodeReceipt(approval))).toEqual(approval);
	}
});

it("rejects malformed envelopes before looking up the repository or opening a journal", () => {
	const token = encodeReceipt(receipt);
	const wrongChecksum = token.slice(0, -1) + (token.endsWith("0") ? "1" : "0");
	let calls = 0;
	for (const expected of ["", token + ".", token + ".extra", token + "x", wrongChecksum, token.replace("batch-v1", "tree-v1")]) {
		expect(() => decodeReceipt({ ...receipt, expected }, () => { calls++; return receipt.rootKey; })).toThrow("fresh preview");
	}
	expect(calls).toBe(0);
});

it("binds approvals to the repository, inactivity policy, exclusions and branch preservation", () => {
	for (const change of [{ rootKey: "foreign" }, { inactiveMs: 1 }, { exclusions: [] }, { observedAt: "invalid" },
		{ version: 2 }, { keepBranch: false }]) {
		expect(() => decode(encodeReceipt(Object.assign({}, receipt, change)))).toThrow("Preview context does not match");
	}
});

it("rejects duplicate, excluded and malformed selections before apply", () => {
	for (const targets of [[target, { ...target, slug: "two" }], [target, { ...target, worktreePath: "/other" }],
		...[{ slug: "keep" }, { slug: "../one" }, { fingerprint: "short" }, { metadataHash: "short" },
			{ branches: {} }, { branches: { main: "bad" } }].map(change => [{ ...target, ...change }])]) {
		expect(() => decode(encodeReceipt({ ...receipt, targets }))).toThrow("fresh preview");
	}
});

it("requires a fresh matching eligible snapshot and preserves the actual blocker first", () => {
	const current = { reason: "eligible", worktreePath: target.worktreePath, snapshot: target };
	expect(replayRefusal(target, current)).toBeUndefined();
	for (const change of [{ snapshot: undefined }, { worktreePath: "/other" },
		{ snapshot: { ...target, fingerprint: "d".repeat(64) } }]) {
		expect(replayRefusal(target, { ...current, ...change })).toEqual({ reason: "changed-since-preview" });
	}
	const blocked = { reason: "dirty", problem: "local edits" };
	expect(replayRefusal(target, blocked)).toEqual(blocked);
});
