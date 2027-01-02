import { createHash } from "node:crypto";
import { closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CliError } from "./runtime.ts";
import type { RetirementTarget } from "./types.ts";

interface Journal {
	version: 1;
	receiptHash: string;
	started: Record<string, string>;
}

function checkDirectory(directory: string) {
	if (!lstatSync(directory).isDirectory()) throw new CliError("Invalid retirement journal directory.");
}

function persist(path: string, directory: string, journal: Journal) {
	mkdirSync(directory, { recursive: true });
	checkDirectory(directory);
	const temporary = `${path}.tmp.${process.pid}`;
	// Only clean up a file we successfully created. A collision is not ours.
	const fd = openSync(temporary, "wx", 0o600);
	try {
		try {
			writeFileSync(fd, `${JSON.stringify(journal)}\n`);
			fsyncSync(fd);
		} finally { closeSync(fd); }
		renameSync(temporary, path);
	} catch (error) {
		rmSync(temporary, { force: true });
		throw error;
	}
	const directoryFd = openSync(directory, "r");
	try { fsyncSync(directoryFd); } finally { closeSync(directoryFd); }
}

// The caller holds the operation lock across opening, starting and removal.
export function openJournal(directory: string, targets: readonly RetirementTarget[], token: string) {
	const receiptHash = createHash("sha256").update(token).digest("hex");
	const path = join(directory, `${receiptHash}.json`);
	const approved = new Map(targets.map(target => [target.slug, target.fingerprint]));
	let journal: Journal = { version: 1, receiptHash, started: {} };
	try {
		checkDirectory(directory);
		if (!lstatSync(path).isFile()) throw new CliError("Invalid retirement journal file.");
		const value: Journal = JSON.parse(readFileSync(path, "utf8"));
		if (value?.version !== 1 || value.receiptHash !== receiptHash || !value.started || typeof value.started !== "object" || Array.isArray(value.started) ||
			Object.entries(value.started).some(([slug, fingerprint]) => approved.get(slug) !== fingerprint)) {
			throw new CliError("Invalid retirement journal content.");
		}
		journal = value;
	} catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
	return {
		started: (target: RetirementTarget) => journal.started[target.slug] === target.fingerprint,
		start: (target: RetirementTarget) => {
			if (approved.get(target.slug) !== target.fingerprint) throw new CliError("Unapproved retirement journal target.");
			const next = { ...journal, started: { ...journal.started, [target.slug]: target.fingerprint } };
			persist(path, directory, next);
			journal = next;
		},
	};
}

interface RemovalEvidence {
	resourceState: string;
	evidence: { filesystem: string; registered: boolean | null };
	bindingSlugs: readonly string[];
}

// Do not touch metadata until the native checkout and its directory are gone
// and the remaining binding is unique. Re-read the path only for unchanged bytes.
export function matchesResidualRecord(target: RetirementTarget, exact: RemovalEvidence, metadataHash: () => string, recordedPath: () => string) {
	return exact.resourceState === "inconsistent" && exact.evidence.filesystem === "absent" && exact.evidence.registered === false &&
		exact.bindingSlugs.length === 1 && exact.bindingSlugs[0] === target.slug && metadataHash() === target.metadataHash &&
		recordedPath() === target.worktreePath;
}
