import { CliError } from "./runtime.ts";
import type { SessionMetadata } from "./types.ts";

export interface ActivityEvidence {
	lastWorkAt: string | null;
	limitingEvidence: string | null;
	sources: string[];
	observations: { source: string; timestamp: string }[];
	filesChecked: number;
	complete: boolean;
	inactive: boolean | null;
	problems: string[];
}

interface ActivityNode {
	metadata: SessionMetadata;
	activity: number;
	complete: boolean;
	limitingSlug: string;
	prefix: string;
	children: ActivityNode[];
}

// One local engagement projection for list ordering/labels and inactivity age.
// Include the entire catalogue, even descendants excluded from removal.
export function sessionActivityTree(metadata: SessionMetadata[]): ActivityNode[] {
	const nodes: ActivityNode[] = metadata.map((record) => {
		const times = [Date.parse(record.createdAt)];
		if (record.lastWorkAt !== undefined) times.push(Date.parse(record.lastWorkAt));
		return { metadata: record, activity: Math.max(...times.filter(Number.isFinite)),
			complete: times.every(Number.isFinite), limitingSlug: record.slug, prefix: "", children: [] };
	});
	const byId = new Map<string, ActivityNode>();
	for (const node of nodes) {
		const id = node.metadata.sessionId;
		if (!id) continue;
		if (byId.has(id)) throw new CliError("Ambiguous session identities in creator tree; no inventory emitted.");
		byId.set(id, node);
	}
	const roots: ActivityNode[] = [];
	for (const node of nodes) {
		const creator = node.metadata.creatorConversation;
		const parent = creator ? byId.get(creator.parentSessionId) : undefined;
		if (parent) parent.children.push(node);
		else roots.push(node);
	}
	const visiting = new Set<ActivityNode>(), visited = new Set<ActivityNode>();
	function rollup(node: ActivityNode): number {
		if (visiting.has(node)) throw new CliError("Cycle in creator tree; no inventory emitted.");
		if (visited.has(node)) return node.activity;
		visiting.add(node);
		for (const child of node.children) {
			const activity = rollup(child);
			node.complete = node.complete && child.complete;
			if (activity > node.activity) { node.activity = activity; node.limitingSlug = child.limitingSlug; }
		}
		visiting.delete(node); visited.add(node);
		return node.activity;
	}
	// Visit every node so a cyclic component cannot disappear as a rootless tree.
	for (const node of nodes) rollup(node);
	const compare = (a: ActivityNode, b: ActivityNode) => b.activity - a.activity ||
		(a.metadata.slug < b.metadata.slug ? -1 : a.metadata.slug > b.metadata.slug ? 1 : 0);
	const ordered: ActivityNode[] = [];
	function append(node: ActivityNode, prefix = "", connector = "") {
		node.prefix = prefix + connector;
		ordered.push(node);
		const childPrefix = prefix + (connector ? connector === "└── " ? "    " : "│   " : "");
		const children = node.children.sort(compare);
		children.forEach((child, index) => append(child, childPrefix, index === children.length - 1 ? "└── " : "├── "));
	}
	for (const root of roots.sort(compare)) append(root);
	return ordered;
}

export function completeActivity(evidence: ActivityEvidence, now: number, inactiveMs: number): ActivityEvidence {
	for (const observation of evidence.observations) {
		if (!evidence.lastWorkAt || Date.parse(observation.timestamp) > Date.parse(evidence.lastWorkAt)) {
			evidence.lastWorkAt = observation.timestamp; evidence.limitingEvidence = observation.source;
		}
	}
	evidence.complete = evidence.problems.length === 0 && evidence.lastWorkAt !== null;
	evidence.inactive = evidence.complete ? Date.parse(evidence.lastWorkAt!) <= now - inactiveMs : null;
	return evidence;
}

export function listedActivity(metadata: SessionMetadata, now: number, inactiveMs: number, node?: ActivityNode, problem?: string): ActivityEvidence {
	const own = node?.metadata ?? metadata;
	const evidence: ActivityEvidence = {
		lastWorkAt: null, limitingEvidence: null, filesChecked: 0, complete: true, inactive: null, problems: [], observations: [],
		sources: ["creation", ...(own.lastWorkAt ? ["managed-work"] : []), "creator-subtree"],
	};
	const observe = (source: string, timestamp: number) => {
		if (!Number.isFinite(timestamp)) { evidence.problems.push(`Invalid timestamp: ${source}`); return; }
		evidence.observations.push({ source, timestamp: new Date(timestamp).toISOString() });
	};
	observe("creation", Date.parse(own.createdAt));
	if (own.lastWorkAt) observe("managed-work", Date.parse(own.lastWorkAt));
	if (problem) evidence.problems.push(problem);
	else if (!node?.complete) evidence.problems.push(`Incomplete activity in creator subtree of ${metadata.slug}.`);
	if (node && node.limitingSlug !== metadata.slug) observe(`descendant:${node.limitingSlug}`, node.activity);
	return completeActivity(evidence, now, inactiveMs);
}

// Passing this guard is necessary, never sufficient, for removal.
export function activityBlocker(evidence: ActivityEvidence, requireInactivity: boolean) {
	if (!evidence.complete) return "unknown-activity";
	if (requireInactivity && !evidence.inactive) return "recent-activity";
	return undefined;
}
