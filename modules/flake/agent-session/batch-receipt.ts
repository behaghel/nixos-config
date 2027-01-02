import { createHash } from "node:crypto";
import { validateSlug } from "./names.ts";
import { CliError } from "./runtime.ts";
import type { BatchFinishOptions, RetirementTarget } from "./types.ts";

interface Receipt {
	version: 1;
	rootKey: string;
	observedAt: string;
	inactiveMs: number;
	exclusions: string[];
	keepBranch: true;
	targets: RetirementTarget[];
}

const hash = (value: string) => createHash("sha256").update(value).digest("hex");

export function encodeReceipt(receipt: Receipt): string {
	const body = Buffer.from(JSON.stringify(receipt)).toString("base64url");
	return `batch-v1.${body}.${hash(body)}`;
}

// Defer repository inspection until the envelope and checksum have passed.
export function decodeReceipt(options: Pick<BatchFinishOptions, "expected" | "inactiveMs" | "exclusions">, rootKey: () => string): Receipt {
	try {
		const match = /^batch-v1\.([A-Za-z0-9_-]+)\.([a-f0-9]{64})$/.exec(options.expected ?? "");
		if (!match || match[1].length > 2_000_000 || hash(match[1]) !== match[2]) throw new Error("Invalid checksum.");
		const value: Receipt = JSON.parse(Buffer.from(match[1], "base64url").toString("utf8"));
		if (value.version !== 1 || value.keepBranch !== true || value.rootKey !== rootKey() ||
			!Number.isFinite(Date.parse(value.observedAt)) || value.inactiveMs !== options.inactiveMs ||
			JSON.stringify(value.exclusions) !== JSON.stringify(options.exclusions) || !Array.isArray(value.targets) || value.targets.length > 10000) throw new Error("Preview context does not match.");
		const slugs = new Set<string>(), paths = new Set<string>();
		for (const target of value.targets) {
			validateSlug(target.slug);
			if (slugs.has(target.slug) || paths.has(target.worktreePath) || options.exclusions.includes(target.slug) ||
				typeof target.worktreePath !== "string" || !/^[a-f0-9]{64}$/.test(target.fingerprint) || !/^[a-f0-9]{64}$/.test(target.metadataHash) ||
				!target.branches || typeof target.branches !== "object" || Array.isArray(target.branches) || !Object.keys(target.branches).length ||
				Object.values(target.branches).some((revision) => !/^[a-f0-9]{40,64}$/.test(revision))) throw new Error("Invalid preview selection.");
			slugs.add(target.slug); paths.add(target.worktreePath);
		}
		return value;
	} catch (error) { throw new CliError(`Invalid or mismatched batch receipt; obtain a fresh preview. ${String(error)}`, 64); }
}

// Only for a still-present target, after fresh inspection under the operation lock.
export function replayRefusal(target: RetirementTarget, current: {
	reason: string; problem?: string; worktreePath?: string; snapshot?: RetirementTarget;
}) {
	if (current.reason !== "eligible") return { reason: current.reason, problem: current.problem };
	if (current.snapshot?.fingerprint !== target.fingerprint || current.worktreePath !== target.worktreePath) {
		return { reason: "changed-since-preview" };
	}
	return undefined;
}
