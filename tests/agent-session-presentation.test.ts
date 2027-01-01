import assert from "node:assert/strict";
import { test } from "node:test";
import { formatCleanupDiagnostics, type CleanupOutcome } from "../modules/flake/agent-session/batch-output.ts";
import { CleanupPreview } from "../modules/flake/agent-session/cleanup-preview.ts";
import { formatLines, resourceResult } from "../modules/flake/agent-session/runtime.ts";

const plain = { color: "never" } as const;

test("redacts credentials and terminal instructions in verbose preview evidence without styling its body", () => {
	const view = new CleanupPreview(["fixture"], { ...plain, verbose: true }, "fixture");
	view.complete({ slug: "fixture", remove: false, reason: "Inspection incomplete", details: [
		"native error https://demo:secret@example.invalid/path", "Authorization: Bearer fixture-private-token", "\x1b[2Joriginal evidence",
	] });
	const text = view.finish();
	assert.doesNotMatch(text, /secret|fixture-private-token|\x1b/);
	assert.ok(text.includes("native error https://[redacted]@example.invalid/path"));
	assert.ok(text.includes("original evidence"));
});

test("treats shared summary details as data rather than terminal instructions or credential output", () => {
	const text = resourceResult("fixture", "Created", "safe detail", plain, ["\x1b[2Jnative note https://demo:secret@example.invalid/path"]);
	assert.doesNotMatch(text, /\x1b|secret/);
	assert.ok(text.includes("native note https://[redacted]@example.invalid/path"));
});

test("groups shared failures once without changing original evidence or claiming skipped work failed", () => {
	const problem = "\x1b[2Jnative failure\nAuthorization: Basic private-token";
	const outcomes: CleanupOutcome[] = [
		{ slug: "child", outcome: "uncertain", reason: "native-removal-unconfirmed", problem },
		{ slug: "parent", outcome: "refused", reason: "earlier-target-not-finished", problem },
		{ slug: "next", outcome: "refused", reason: "dirty", problem: "dirty" },
	];
	const original = JSON.stringify(outcomes);
	assert.equal(formatCleanupDiagnostics(outcomes, plain),
		"2 resources: Uncertain / Not attempted\nnative failure\nAuthorization: Basic [redacted]\n");
	assert.equal(JSON.stringify(outcomes), original);
});

test("styles only the diagnostic heading and escapes control characters in a single target", () => {
	const outcome: CleanupOutcome = { slug: "a\nb", outcome: "refused", reason: "dirty", problem: "local edits" };
	assert.equal(formatCleanupDiagnostics([outcome], { color: "always" }), "\x1b[31ma\\x0ab: Refused\x1b[0m\nlocal edits\n");
	assert.equal(formatCleanupDiagnostics([], plain), "");
});

test("wraps long styled identities without truncation or splitting Unicode code points", () => {
	assert.equal(formatLines(["  \x1b[31mab🧭cd\x1b[0m"], 5), "  ab🧭\n  cd\n");
});
