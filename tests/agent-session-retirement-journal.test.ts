import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { openJournal, matchesResidualRecord } from "../modules/flake/agent-session/retirement-journal.ts";

const one = { slug: "one", fingerprint: "a".repeat(64), worktreePath: "/worktrees/one", metadataHash: "b".repeat(64), branches: {} };
const two = { ...one, slug: "two", fingerprint: "c".repeat(64), worktreePath: "/worktrees/two" };
const token = "approved-preview";
const receiptHash = createHash("sha256").update(token).digest("hex");
function fixture(t: TestContext) {
	const root = mkdtempSync(join(tmpdir(), "journal-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const directory = join(root, "retirements"), path = join(directory, `${receiptHash}.json`);
	return { root, directory, path, open: () => openJournal(directory, [one, two], token) };
}

test("opens read-only until start and preserves prior targets across reopen", t => {
	const { directory, open } = fixture(t);
	const journal = open();
	assert.equal(journal.started(one), false);
	assert.throws(() => journal.start({ ...one, fingerprint: two.fingerprint }), /Unapproved/);
	assert.equal(existsSync(directory), false);
	journal.start(one);
	assert.equal(open().started(two), false);
	open().start(two);
	const replay = open();
	assert.equal(replay.started(one), true);
	assert.equal(replay.started(two), true);
	assert.equal(replay.started({ ...one, fingerprint: two.fingerprint }), false);
	assert.equal(openJournal(directory, [one], "other-preview").started(one), false);
	assert.deepEqual(readdirSync(directory), [`${receiptHash}.json`]);
});

test("rejects malformed, foreign and unapproved journal entries", t => {
	const { directory, path, open } = fixture(t);
	mkdirSync(directory);
	for (const change of [{ version: 2 }, { receiptHash: "wrong" }, { started: [] }, { started: null },
		{ started: { unknown: one.fingerprint } }, { started: { one: two.fingerprint } }]) {
		writeFileSync(path, JSON.stringify({ version: 1, receiptHash, started: {}, ...change }));
		assert.throws(open, /Invalid retirement journal content/);
	}
});

test("never follows a symlink at the journal directory or file", t => {
	const { root, directory, path, open } = fixture(t);
	symlinkSync(root, directory);
	assert.throws(open, /Invalid retirement journal directory/);
	rmSync(directory); mkdirSync(directory);
	symlinkSync(join(root, "missing"), path);
	assert.throws(open, /Invalid retirement journal file/);
});

test("a failed exclusive create cannot record a start or delete another writer's temporary file", t => {
	const { path, open } = fixture(t);
	const journal = open();
	journal.start(one);
	const temporary = `${path}.tmp.${process.pid}`;
	writeFileSync(temporary, "preserve");
	assert.throws(() => journal.start(two), { code: "EEXIST" });
	assert.equal(readFileSync(temporary, "utf8"), "preserve");
	assert.equal(journal.started(two), false);
	assert.equal(open().started(two), false);
	assert.equal(open().started(one), true);
});

test("requires confirmed absence and a unique binding before reading residual metadata", () => {
	const exact = { resourceState: "inconsistent", evidence: { filesystem: "absent", registered: false }, bindingSlugs: [one.slug] };
	const unexpected = () => assert.fail("unsafe metadata read");
	for (const change of [{ resourceState: "absent" }, { bindingSlugs: [] }, { bindingSlugs: [two.slug] },
		{ bindingSlugs: [one.slug, two.slug] }, { evidence: { filesystem: "present", registered: false } },
		{ evidence: { filesystem: "unknown", registered: false } }, { evidence: { filesystem: "absent", registered: null } },
		{ evidence: { filesystem: "absent", registered: true } }]) {
		assert.equal(matchesResidualRecord(one, { ...exact, ...change }, unexpected, unexpected), false);
	}
	assert.equal(matchesResidualRecord(one, exact, () => "changed", unexpected), false);
	assert.equal(matchesResidualRecord(one, exact, () => one.metadataHash, () => two.worktreePath), false);
	assert.equal(matchesResidualRecord(one, exact, () => one.metadataHash, () => one.worktreePath), true);
});
