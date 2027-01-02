export interface AgentSessionConfig {
	version: number;
	worktree_root: string;
	agent_command: string[];
	harness?: "pi";
	peer?: { enable: boolean | null; defaultGroup: string | null };
	pullRequests?: { babysitting: "on" | "offer" | "off" | null };
	prepare_command: string[];
	local_links: string[];
	disposable_paths: string[];
	generated_links: Record<string, string>;
}

export type PullRequestMode = "review" | "independent";

export interface PullRequestSelection {
	number: number;
	repository?: string;
	mode?: PullRequestMode;
}

export interface PullRequestMetadata {
	number: number;
	url: string;
	repository: string;
	baseBranch: string;
	headBranch: string;
	headCommit: string;
	state: "OPEN" | "CLOSED" | "MERGED";
	isDraft: boolean;
	mode: PullRequestMode;
	trustedHeadCommit: string;
	sourceRepository?: string | null;
	sourceRemote?: string;
	sourceBranchMissing?: boolean;
}

export interface ActiveOperation {
	id: string;
	pid: number;
	hostname: string;
	startedAt: string;
}

export interface RunInterruption extends ActiveOperation {
	outcome: "interrupted";
	signal: string;
	observedAt: string;
}

export interface AcknowledgedInterruption extends ActiveOperation {
	outcome: "interrupted";
	acknowledgedAt: string;
}

export interface BranchOwnership {
	name: string;
	id: string;
	creationCommit: string;
}

export interface CreatorConversation {
	parentSessionId: string;
	piSessionId: string;
	sessionFile: string;
}

export type ManagedMode = "restricted" | "project";
export interface ExecutionSelection {
	sandbox?: ManagedMode;
	profile?: string;
}
export type ManagedExecution = { harness: string; executable: string } & (
	// Version 4 called the mode "profile". Never reinterpret it as a name.
	| { mode?: undefined; profile: ManagedMode; launcherSha256?: undefined }
	| { mode: ManagedMode; profile: string; launcherSha256: string }
);

export interface SessionMetadata {
	version: 1 | 2 | 3 | 4 | 5;
	execution?: ManagedExecution;
	peerGroup?: string;
	slug: string;
	branch: string;
	worktreePath: string;
	remote: string;
	defaultBranch: string;
	createdAt: string;
	// Absent on legacy records: ancestry is unknown, not a root assumption.
	sessionId?: string;
	parentSessionId?: string | null;
	branches?: BranchOwnership[];
	lastWorkAt?: string;
	activeOperations?: ActiveOperation[];
	interruptedOperations?: RunInterruption[];
	acknowledgedInterruptions?: AcknowledgedInterruption[];
	conversation: null;
	// Pi navigation provenance only; never substitutes for resource ancestry.
	creatorConversation?: CreatorConversation;
	preexistingBranches?: string[];
	initialBranchOwned?: boolean;
	pr?: PullRequestMetadata;
}

export interface OwnershipOptions extends PresentationOptions {
	slug: string;
	parent: string | null;
	dryRun: boolean;
	json: boolean;
	yes: boolean;
	expected?: string;
}

export type ColorMode = "auto" | "always" | "never";

export interface LaunchOptions extends PresentationOptions {
	peerGroup?: string;
	noPeer?: boolean;
}

export interface PresentationOptions {
	color?: ColorMode;
	verbose?: boolean;
}

export interface RetirementTarget {
	slug: string;
	worktreePath: string;
	metadataHash: string;
	branches: Record<string, string>;
	fingerprint: string;
}

export interface BatchFinishOptions extends PresentationOptions {
	inactiveFor: string;
	inactiveMs: number;
	exclusions: string[];
	json: boolean;
	dryRun: boolean;
	yes: boolean;
	expected?: string;
}

export interface OperationLock {
	pid: number;
	command: string;
	createdAt: string;
}

export interface SessionStatus extends SessionMetadata {
	initialBranch: string;
	currentBranch: string | null;
	ownedBranches: string[];
	state:
		| "ready"
		| "dirty"
		| "stale"
		| "dirty-stale"
		| "orphaned"
		| "unrecorded"
		| "conflict"
		| "broken";
	clean: boolean;
	fresh: boolean;
	publication: "unpublished" | "unpushed" | "behind" | "diverged" | "published";
	ahead: number;
	behind: number;
	problem?: string;
}

export type ProgressStatus = "started" | "completed" | "failed" | "skipped";

export interface ProgressReporter {
	(phase: string, status: ProgressStatus, detail?: string): void;
	flush?: () => void;
}

export interface ManagedWorktree {
	slug: string;
	branch: string;
	worktreePath: string;
}

export interface ReflogEntry {
	timestamp: string;
	commit: string;
	summary: string;
}
