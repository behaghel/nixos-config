import { spawn, spawnSync } from "node:child_process";
import { launchManaged, managedExecution } from "./sandbox.ts";
import { captureProcesses } from "./retirement.ts";
import { interactiveLaunch } from "./pi.ts";
import { randomUUID } from "node:crypto";
import { captureCreatorConversation, creatorConversationMatches } from "./creator.ts";
import { resolvePullRequest, fetchPullRequestHead, assertPullRequestTarget, prepareReviewSource, borrowedReviewSource, pullRequestSummary } from "./github.ts";
import { existsSync, lstatSync, mkdirSync, realpathSync, symlinkSync } from "node:fs";
import { constants } from "node:os";
import { unrecordedRetirementHint } from "./arguments.ts";
import { dirname, join } from "node:path";
import {
	git,
	commonGitDirectory,
	assertPrimaryCheckout,
	ensureClean,
	localBranches,
	upstreamRemote,
	remoteDefaultBranch,
	cachedRemoteDefaultBranch,
	repositoryRoot,
} from "./git.ts";
import {
	loadConfig,
	validateSlug,
	readMetadata,
	metadataReader,
	readMetadataInventory,
	assertConfiguredWorktreePath,
	sessionDirectory,
	withOperationLock,
	metadataPath,
	sessionRecordExists,
	unrecordedWorktree,
	discoverManagedWorktrees,
	writeMetadata,
	withSessionActivity,
	beginSessionActivity,
	resolveWorktreeRoot,
	creationParentSessionId,
	branchCreationMessage,
	freshSessionBranchPrefix,
} from "./sessions.ts";
import {
	refreshMetadataRemote,
	inspectSession,
	statusCannotOperate,
	sessionBaseBranch,
	snapshotExactResources,
} from "./inspection.ts";
import {
	CliError,
	confirm,
	progressReporter,
	withPreparation,
	styleText,
	runPhase,
	writeCommandResult,
	resourceResult,
	cleanupDiagnostic,
	displayText,
	type InspectionProgress,
	run,
} from "./runtime.ts";
import type { LaunchOptions, ExecutionSelection, AgentSessionConfig, SessionMetadata, BranchOwnership, ProgressReporter, PullRequestSelection, PullRequestMetadata, PresentationOptions } from "./types.ts";

function linkLocalFiles(root: string, worktree: string, paths: string[]): void {
	for (const relativePath of paths) {
		if (
			relativePath.startsWith("/") ||
			relativePath.split("/").includes("..")
		) {
			throw new CliError(`Unsafe local_links path: ${relativePath}`);
		}
		const source = join(root, relativePath);
		const target = join(worktree, relativePath);
		if (!existsSync(source) && !lstatExists(source)) continue;
		if (existsSync(target) || lstatExists(target)) {
			throw new CliError(`Local link target already exists: ${target}`);
		}
		mkdirSync(dirname(target), { recursive: true });
		symlinkSync(source, target);
	}
}

function lstatExists(path: string): boolean {
	try {
		lstatSync(path);
		return true;
	} catch {
		return false;
	}
}

function executeConfigured(
	command: string[],
	cwd: string,
	environment: NodeJS.ProcessEnv = process.env,
	stdio: "pipe" | "inherit" | "capture" = "inherit",
): number {
	if (command.length === 0) return 0;
	const [executable, ...args] = command;
	if (!executable) return 0;
	const result = run(executable, args, cwd, stdio, environment);
	if (stdio === "inherit" && result.errorCode) process.stderr.write(`Configured command could not start: ${cleanupDiagnostic(result.errorCode)}\n`);
	if (stdio !== "inherit" && result.status !== 0) {
		const diagnostic = [result.stdout, result.stderr].filter(Boolean).join("\n");
		throw new CliError(`Configured command exited with status ${result.status}.${diagnostic ? `\n${diagnostic}` : ""}`);
	}
	return result.status;
}

function launchAgent(
	root: string,
	config: AgentSessionConfig,
	metadata: SessionMetadata,
	action: "start" | "launch" | "resume",
	additionalArguments: string[] = [],
	options: LaunchOptions = {},
	warnings: string[] = [],
	branch = metadata.branch,
): number {
	process.stderr.write(`${styleText(displayText(cleanupDiagnostic(`Launching · ${metadata.slug} · ${branch} · ${metadata.worktreePath}`)), 36, options.color, process.stderr.isTTY)}\n`);
	for (const warning of warnings) process.stderr.write(`${cleanupDiagnostic(warning)}\n`);
	if (metadata.execution && (options.peerGroup || options.noPeer)) throw new CliError("Peer options are unavailable for sandboxed sessions.");
	const agentStatus = withSessionActivity(root, metadata, () => {
		if (metadata.execution) {
			const { mode, profile } = metadata.execution;
			const label = (mode ?? profile) === "project" ? "Project" : "Restricted";
			process.stderr.write(`${label}${mode ? ` · profile ${profile}` : ""} · host run disabled\n`);
			return launchManaged(config, metadata, action);
		}
		if (action === "launch") return executeConfigured([...config.agent_command, ...additionalArguments], metadata.worktreePath);
		const { command, environment } = interactiveLaunch(config, metadata, additionalArguments, options);
		return executeConfigured(command, metadata.worktreePath, environment);
	}, options.peerGroup);
	if (agentStatus !== 0) {
		process.stderr.write(
			`Agent exited with status ${agentStatus}; the session remains available to resume.\n`,
		);
	}
	return agentStatus;
}

function prepareLaunch(
	root: string,
	commonDirectory: string,
	slug: string,
	resumeCurrentBranch = false,
): { config: AgentSessionConfig; metadata: SessionMetadata; warnings: string[]; branch: string } {
	validateSlug(slug);
	assertPrimaryCheckout(root);
	const config = loadConfig(root);
	ensureClean(root);
	const metadata = metadataReader(root, { primary: root, commonDirectory }).read(slug);
	assertConfiguredWorktreePath(root, config, metadata);
	const defaultBranch = refreshMetadataRemote(root, metadata);
	// Fetch may change repository evidence. Resume needs a fresh registration
	// and unique binding, but not a second scan of the same catalogue.
	const context = resumeCurrentBranch ? snapshotExactResources(root) : undefined;
	if (context) {
		const path = metadata.worktreePath;
		assertConfiguredWorktreePath(root, context.config, metadata);
		const bindings = context.bindingsByPath.get(path) ?? [];
		if (context.problem || context.primary !== root || context.commonDirectory !== commonDirectory ||
			!context.registrations?.has(path) || bindings.length !== 1 || JSON.stringify(bindings[0]) !== JSON.stringify(metadata)) {
			throw new CliError(`Cannot verify a unique managed worktree binding for ${slug}; no conversation was launched.`);
		}
	}
	const status = inspectSession(metadata, defaultBranch, resumeCurrentBranch,
		context ? { commonDirectory: context.commonDirectory, requireMatch: true } : undefined);
	if (statusCannotOperate(status)) {
		throw new CliError(
			status.problem ?? `Managed session ${slug} is unusable.`,
		);
	}
	const warnings = [];
	if (resumeCurrentBranch && status.currentBranch && !status.ownedBranches.includes(status.currentBranch)) {
		warnings.push(`Warning: current branch ${status.currentBranch} is not recorded as session-owned; resuming without switching branches.`);
	}
	if (!status.clean) warnings.push(`Warning: session ${slug} is dirty; work is preserved.`);
	if (!status.fresh) warnings.push(`Warning: session ${slug} has not integrated the latest ${metadata.remote}/${sessionBaseBranch(metadata, defaultBranch)}.`);
	return { config, metadata, warnings, branch: status.currentBranch ?? metadata.branch };
}

export function launch(
	root: string,
	slug: string,
	operation = "launch",
	additionalArguments: string[] = [],
	options: PresentationOptions = {},
): number {
	const prepared = withPreparation(operation, slug, false, options, (report) => runPhase(report, "inspect-launch", () =>
		withOperationLock(root, operation, common => prepareLaunch(root, common, slug))));
	return launchAgent(root, prepared.config, prepared.metadata, "launch", additionalArguments, options, prepared.warnings);
}

export function resume(root: string, slug: string, options: LaunchOptions = {}): number {
	const prepared = withPreparation("resume", slug, false, options, (report) => runPhase(report, "inspect-resume", () => withOperationLock(root, "resume", commonDirectory => {
		validateSlug(slug);
		const creator = metadataReader(root, { commonDirectory }).read(slug).creatorConversation;
		if (!creator) return { ...prepareLaunch(root, commonDirectory, slug, true), args: ["--continue"] };
		const parents = readMetadataInventory(root).filter((record) => record.sessionId === creator.parentSessionId);
		if (parents.length !== 1) throw new CliError("Creator worktree is missing or ambiguous; no substitute conversation was launched.");
		const parent = parents[0];
		try { sessionDirectory(root, parent.slug); }
		catch { throw new CliError(`Creator worktree ${parent.slug} is unavailable; no substitute conversation was launched.`); }
		if (!creatorConversationMatches(creator, parent.worktreePath)) {
			throw new CliError("Creator conversation is unavailable or no longer matches its recorded identity/worktree; no substitute conversation was launched.");
		}
		const target = prepareLaunch(root, commonDirectory, parent.slug, true);
		if (target.metadata.sessionId !== creator.parentSessionId || target.metadata.worktreePath !== parent.worktreePath) {
			throw new CliError("Creator worktree identity changed; no substitute conversation was launched.");
		}
		// Preparation can refresh remotes; the origin may disappear or change
		// while that runs. Never let an exact-session launch create a substitute.
		if (!creatorConversationMatches(creator, target.metadata.worktreePath)) {
			throw new CliError("Creator conversation changed during resume preparation; no substitute conversation was launched.");
		}
		return { ...target, args: ["--session", creator.sessionFile] };
	})));
	if (prepared.metadata.execution && prepared.args[0] === "--session")
		throw new CliError("Cannot redirect a creator conversation to a sandboxed session.");
	return launchAgent(root, prepared.config, prepared.metadata, "resume", prepared.args, options, prepared.warnings, prepared.branch);
}

export async function runInSession(root: string, slug: string, command: string[]): Promise<number> {
	const cwd = sessionDirectory(root, slug);
	const settle = beginSessionActivity(root, slug);
	let cancelled: NodeJS.Signals | undefined;
	let timer: ReturnType<typeof setTimeout> | undefined;
	let child: ReturnType<typeof spawn> | undefined;
	type RunResult = { code?: number | null; signal?: NodeJS.Signals | null; error?: Error; unconfirmed?: boolean };
	const { promise: result, resolve: resolveResult } = Promise.withResolvers<RunResult>();
	const cancel = (signal: NodeJS.Signals) => {
		if (cancelled) return;
		cancelled = signal;
		// Stay in the caller's foreground process group, preserving terminal I/O.
		// A signal to this PID alone still needs forwarding to the direct child.
		child?.kill(signal);
		timer = setTimeout(() => { child?.unref(); resolveResult({ unconfirmed: true }); }, 5000);
	};
	const onInt = () => cancel("SIGINT"), onTerm = () => cancel("SIGTERM");
	process.on("SIGINT", onInt);
	process.on("SIGTERM", onTerm);
	try {
		try {
			child = spawn("devenv", ["-q", "shell", "--", ...command], { cwd, stdio: "inherit" });
			child.once("error", (error) => resolveResult({ error }));
			child.once("close", (code, signal) => resolveResult({ code, signal }));
		} catch (error) { resolveResult({ error: error instanceof Error ? error : new Error(String(error)) }); }
		const exited = await result;
		const signal = cancelled ?? exited.signal;
		if (signal) {
			try {
				if (exited.unconfirmed || exited.error) throw new CliError("Child shutdown was not confirmed.");
				settle({ signal, verify(worktreePath) {
					const evidence = captureProcesses();
					if (evidence.problem) throw new CliError(evidence.problem);
					const remaining = evidence.entries.filter(({ pid, path }) => pid !== process.pid &&
						(path === worktreePath || path.startsWith(`${worktreePath}/`)));
					if (remaining.length) throw new CliError(`Processes still have cwd in the worktree: ${remaining.map(({ pid }) => pid).join(", ")}.`);
				} });
			} catch (error) {
				process.stderr.write(`Interrupted run left active for later verification: ${cleanupDiagnostic(error instanceof Error ? error.message : String(error))}\n`);
			}
			return 128 + constants.signals[signal];
		}
		settle();
		if (exited.error) throw new CliError(`Cannot run devenv: ${exited.error.message}`);
		return exited.code ?? 1;
	} finally {
		clearTimeout(timer);
		process.off("SIGINT", onInt);
		process.off("SIGTERM", onTerm);
	}
}

export function createBranch(root: string, slug: string, name: string, json: boolean, options: PresentationOptions = {}, progress?: InspectionProgress): void {
	withOperationLock(root, "branch-create", () => {
		const cwd = sessionDirectory(root, slug);
		const metadata = readMetadata(root, slug);
		if (!metadata.sessionId || !metadata.branches) throw new CliError("Branch creation requires recorded session identity and branch ownership; legacy sessions need an explicitly reviewed mapping.");
		if (!name || name === "HEAD" || name.startsWith("-") || run("git", ["check-ref-format", `refs/heads/${name}`], cwd).status !== 0) {
			throw new CliError(`Invalid branch name: ${name}`, 64);
		}
		if (localBranches(root).has(name)) throw new CliError(`Local branch ${name} already exists; refusing to adopt it.`);
		if (metadata.branches.some((branch) => branch.name === name)) throw new CliError(`Branch ${name} has an earlier ownership record; refusing to reuse its identity.`);
		inspectCreationBranch(root, name);
		const branch: BranchOwnership = { name, id: randomUUID(), creationCommit: git(cwd, ["rev-parse", "--verify", "HEAD"]) };
		// An empty expected old value makes ref creation atomic against ordinary
		// concurrent Git commands too. The unique marker proves this incarnation;
		// deleting/recreating the name or losing its log cannot inherit ownership.
		git(cwd, ["update-ref", "--create-reflog", "-m", branchCreationMessage(metadata.sessionId, branch.id),
			`refs/heads/${name}`, branch.creationCommit, ""]);
		try {
			writeMetadata(root, { ...metadata, branches: [...metadata.branches, branch], lastWorkAt: new Date().toISOString() });
		} catch (error) {
			// Preserve the ref on uncertain recording, never delete concurrent work.
			throw new CliError(`Branch ${name} was created but ownership recording failed; preserved as unclaimed. ${String(error)}`);
		}
		progress?.flush();
		writeCommandResult({ version: 1, command: "branch", action: "create", slug, branch }, json,
			resourceResult(slug, "Created", `Session-owned branch: ${name}`, options, ["Current branch unchanged; switch explicitly when needed.", ...(options.verbose ? [`Creation commit: ${branch.creationCommit}`, `Ownership record: ${metadataPath(root, slug)}`] : [])]));
	});
}

function repairUnlocked(root: string, slug: string, options: PresentationOptions, progress?: InspectionProgress): SessionMetadata {
	validateSlug(slug);
	assertPrimaryCheckout(root);
	const config = loadConfig(root);
	if (sessionRecordExists(root, slug)) {
		throw new CliError(`Session metadata already exists: ${slug}`);
	}
	const worktree = discoverManagedWorktrees(root, config).get(slug);
	if (!worktree) {
		unrecordedWorktree(root, slug); // Establish a real local target before suggesting retirement.
		throw new CliError(unrecordedRetirementHint(slug));
	}
	const primaryBranch = git(root, ["branch", "--show-current"]);
	if (!primaryBranch) {
		throw new CliError("Primary checkout must be on a branch.");
	}
	const remote = upstreamRemote(root, primaryBranch);
	if (options.verbose) { progress?.flush(); process.stderr.write(`Inspecting ${remote} before repairing ${slug}...\n`); }
	const metadata: SessionMetadata = {
		version: 1,
		slug,
		branch: worktree.branch,
		worktreePath: worktree.worktreePath,
		remote,
		defaultBranch: remoteDefaultBranch(root, remote),
		createdAt: new Date().toISOString(),
		conversation: null,
	};
	writeMetadata(root, metadata);
	return metadata;
}

export function repair(root: string, slug: string, options: PresentationOptions = {}, progress?: InspectionProgress): void {
	const metadata = withOperationLock(root, "repair", () => repairUnlocked(root, slug, options, progress));
	progress?.flush();
	process.stdout.write(resourceResult(slug, "Repaired", metadata.worktreePath, options,
		["Session metadata repaired; legacy ownership still needs explicit review.", ...(options.verbose ? [`Branch: ${metadata.branch}`, `Remote: ${metadata.remote}`, `Record: ${metadataPath(root, slug)}`] : [])]));
}

function previewCreate(
	root: string,
	slug: string,
	report: ProgressReporter,
	selection?: PullRequestSelection,
	freshBranch = false,
): Record<string, unknown> {
	return runPhase(report, "inspect-create", () => {
		validateSlug(slug);
		assertPrimaryCheckout(root);
		const config = loadConfig(root);
		creationParentSessionId(root);
		ensureClean(root, selection !== undefined);
		const currentBranch = git(root, ["branch", "--show-current"]);
		if (!currentBranch) {
			throw new CliError("Primary checkout must be on a branch.");
		}
		const remote = upstreamRemote(root, currentBranch);
		if (selection?.repository) assertPullRequestTarget(root, remote, selection);
		const defaultBranch = selection === undefined
			? remoteDefaultBranch(root, remote)
			: cachedRemoteDefaultBranch(root, remote);
		if (currentBranch !== defaultBranch) {
			throw new CliError(`Primary checkout must be on ${defaultBranch}.`);
		}
		const configuredWorktreeRoot = resolveWorktreeRoot(
			root,
			config.worktree_root,
		);
		if (
			run(
				"git",
				[
					"check-ignore",
					"--quiet",
					"--",
					`${config.worktree_root}/.agent-session-probe`,
				],
				root,
			).status !== 0
		) {
			throw new CliError(
				`Configured worktree root must be Git-ignored: ${config.worktree_root}`,
			);
		}
		const canonicalRoot = existsSync(configuredWorktreeRoot)
			? realpathSync(configuredWorktreeRoot)
			: configuredWorktreeRoot;
		const worktreePath = join(canonicalRoot, slug);
		if (sessionRecordExists(root, slug)) {
			throw new CliError(`Session already exists: ${slug}`);
		}
		if (existsSync(worktreePath) || lstatExists(worktreePath)) {
			throw new CliError(
				`Refusing to modify unmanaged assets at ${worktreePath}.`,
			);
		}
		const branch = freshBranch ? chooseFreshBranch(root, slug, remote)
			: selection === undefined || selection.mode === "independent" ? `agent/${slug}` : null;
		if (!freshBranch && branch !== null && (
			run(
				"git",
				["show-ref", "--verify", "--quiet", `refs/heads/${branch}`],
				root,
			).status === 0 ||
			run(
				"git",
				["show-ref", "--verify", "--quiet", `refs/remotes/${remote}/${branch}`],
				root,
			).status === 0
		)) {
			throw new CliError(
				`Refusing to modify unmanaged assets for branch ${branch}.${selection ? "" : " Use create --fresh-branch to preserve it and create a separate branch."}`,
			);
		}
		return {
			slug,
			branch,
			worktreePath,
			remote,
			defaultBranch,
			base: selection === undefined ? `${remote}/${defaultBranch}` : null,
			...(selection === undefined ? {} : {
				pr: { number: selection.number, resolved: false, mode: selection.mode ?? "review", repository: null,
					url: null, baseBranch: null, headBranch: null, headCommit: null },
				trustRequired: true,
			}),
			agentLaunch: false,
			prepareCommand: config.prepare_command,
			localLinks: config.local_links,
		};
	});
}

function inspectCreationBranch(root: string, branch: string, independentRemote?: string, pr?: PullRequestMetadata): boolean {
	const occupied = git(root, ["worktree", "list", "--porcelain"]).split(/\n\n+/)
		.find((record) => record.split("\n").includes(`branch refs/heads/${branch}`));
	if (occupied) {
		const path = occupied.split("\n").find((line) => line.startsWith("worktree "))?.slice(9);
		throw new CliError(`PR branch ${branch} is already checked out at ${path}.`);
	}
	if (localBranches(root).has(branch)) {
		if (pr?.mode === "review") {
			borrowedReviewSource(root, branch, pr);
			return true;
		}
		throw new CliError(`Refusing to adopt preexisting local branch ${branch}.`);
	}
	if (independentRemote && run("git", ["show-ref", "--verify", "--quiet", `refs/remotes/${independentRemote}/${branch}`], root).status === 0) {
		throw new CliError(`Refusing to modify unmanaged assets for branch ${branch}.`);
	}
	const branchPattern = branch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	if (run("git", ["config", "--get-regexp", `^branch\\.${branchPattern}\\.`], root).status === 0) {
		throw new CliError(`Refusing to overwrite preexisting local branch configuration for ${branch}.`);
	}
	return false;
}

function chooseFreshBranch(root: string, slug: string, remote: string): string {
	const prefix = freshSessionBranchPrefix(slug);
	const refs = git(root, ["for-each-ref", "--format=%(refname)", "refs/heads/agent", `refs/remotes/${remote}/agent`]).split("\n");
	const config = run("git", ["config", "--name-only", "--get-regexp", "^branch\\.agent/_fresh/"], root);
	if (config.status !== 0 && config.status !== 1) throw new CliError(`Cannot inspect fresh branch configuration: ${config.stderr}`);
	const configured = config.stdout.split("\n");
	for (let index = 1; index <= 1024; index++) {
		const name = `${prefix}${index}`;
		const occupied = [`refs/heads/${name}`, `refs/remotes/${remote}/${name}`].some((ref) =>
			refs.some((existing) => existing && (existing === ref || existing.startsWith(`${ref}/`) || ref.startsWith(`${existing}/`))));
		if (!occupied && !configured.some((key) => key.startsWith(`branch.${name}.`))) return name;
	}
	throw new CliError(`No free fresh branch slot under ${prefix}. Existing refs and configuration were preserved.`);
}

function createSession(
	root: string,
	slug: string,
	report: ProgressReporter = progressReporter("create", false),
	json = false,
	selection?: PullRequestSelection,
	trustPr = false,
	verbose = false,
	freshBranch = false,
	executionChoice?: ExecutionSelection,
): { config: AgentSessionConfig; metadata: SessionMetadata } {
	validateSlug(slug);
	assertPrimaryCheckout(root);
	const config = loadConfig(root);
	const execution = executionChoice ? managedExecution(config, executionChoice) : undefined;
	ensureClean(root);
	const caller = repositoryRoot();
	const parentSessionId = creationParentSessionId(root, caller);
	// Never redirect a sandboxed resume to the creating agent's host conversation.
	const creatorConversation = execution ? undefined : captureCreatorConversation(parentSessionId, caller);
	const preexistingBranches = [...localBranches(root)].sort();

	const currentBranch = git(root, ["branch", "--show-current"]);
	if (!currentBranch)
		throw new CliError("Primary checkout must be on a branch.");
	const remote = upstreamRemote(root, currentBranch);
	if (selection?.repository) assertPullRequestTarget(root, remote, selection);
	const stdio = json ? "pipe" : verbose ? "inherit" : "capture";
	const defaultBranch = runPhase(report, "remote-sync", () => {
		const fetch = run("git", ["fetch", "--prune", remote], root, stdio);
		if (fetch.status !== 0) {
			const diagnostic = fetch.stderr || fetch.stdout;
			throw new CliError(`Failed to fetch remote ${remote}.${diagnostic ? `\n${diagnostic}` : ""}`);
		}
		return remoteDefaultBranch(root, remote);
	});
	if (currentBranch !== defaultBranch) {
		throw new CliError(`Primary checkout must be on ${defaultBranch}.`);
	}

	const pr = selection === undefined ? undefined : runPhase(report, "pr-resolve", () =>
		resolvePullRequest(root, remote, selection),
	);
	const configuredWorktreeRoot = resolveWorktreeRoot(
		root,
		config.worktree_root,
	);
	if (
		run(
			"git",
			[
				"check-ignore",
				"--quiet",
				"--",
				`${config.worktree_root}/.agent-session-probe`,
			],
			root,
		).status !== 0
	) {
		throw new CliError(
			`Configured worktree root must be Git-ignored: ${config.worktree_root}`,
		);
	}
	mkdirSync(configuredWorktreeRoot, { recursive: true });
	const worktreeRoot = realpathSync(configuredWorktreeRoot);
	const worktreePath = join(worktreeRoot, slug);
	if (sessionRecordExists(root, slug))
		throw new CliError(`Session already exists: ${slug}`);
	if (existsSync(worktreePath) || lstatExists(worktreePath)) {
		throw new CliError(
			`Refusing to modify unmanaged assets at ${worktreePath}.`,
		);
	}
	const branch = pr?.mode === "review" ? pr.headBranch : freshBranch ? chooseFreshBranch(root, slug, remote) : `agent/${slug}`;
	let borrowed = false;
	if (pr) {
		borrowed = inspectCreationBranch(root, branch, pr.mode === "independent" ? remote : undefined, pr);
		if (borrowed && !preexistingBranches.includes(branch)) throw new CliError("PR branch appeared during creation; inspect it and retry.");
		runPhase(report, "pr-fetch", () => fetchPullRequestHead(root, remote, pr));
		if (!trustPr) runPhase(report, "pr-trust", () => {
			if (!process.stdin.isTTY) throw new CliError("PR execution requires explicit trust. Inspect the PR and re-run with --trust-pr.");
			report.flush?.();
			const accepted = confirm(`Trust ${pullRequestSummary(pr)} at commit ${pr.headCommit}? Its environment and preparation can execute code. [y/N]`);
			process.stderr.write("\n");
			if (!accepted) throw new CliError("PR creation cancelled; no PR code was executed.");
			// Confirmation can wait indefinitely; do not populate a slot or alter
			// branch configuration that appeared while the user was deciding.
			if (sessionRecordExists(root, slug) || lstatExists(worktreePath) ||
				git(root, ["branch", "--show-current"]) !== currentBranch) {
				throw new CliError("PR creation target changed during confirmation. Inspect it and retry.");
			}
			ensureClean(root);
			if (inspectCreationBranch(root, branch, pr.mode === "independent" ? remote : undefined, pr) !== borrowed) {
				throw new CliError("PR branch ownership changed during confirmation; inspect it and retry.");
			}
		});
	} else if (freshBranch) {
		inspectCreationBranch(root, branch, remote);
	} else if (
		run(
			"git",
			["show-ref", "--verify", "--quiet", `refs/heads/${branch}`],
			root,
		).status === 0 ||
		run(
			"git",
			["show-ref", "--verify", "--quiet", `refs/remotes/${remote}/${branch}`],
			root,
		).status === 0
	) {
		throw new CliError(
			`Refusing to modify unmanaged assets for branch ${branch}. Use create --fresh-branch to preserve it and create a separate branch.`,
		);
	}

	const sessionId = randomUUID();
	const initialOwnership: BranchOwnership | undefined = borrowed ? undefined : {
		name: branch, id: randomUUID(), creationCommit: git(root, ["rev-parse", pr?.headCommit ?? `${remote}/${defaultBranch}`]),
	};
	let created = false;
	let createdBranch = false;
	let recorded = false;
	let createdSourceRemote: string | undefined;
	try {
		if (pr?.mode === "review") runPhase(report, "pr-source", () => {
			const source = prepareReviewSource(root, remote, slug, pr, borrowed ? borrowedReviewSource(root, branch, pr) : undefined);
			if (borrowed) borrowedReviewSource(root, branch, pr);
			if (source.created) createdSourceRemote = source.remote;
			pr.sourceRemote = source.remote;
			if (source.missing) pr.sourceBranchMissing = true;
		});
		runPhase(report, "worktree-create", () => {
			if (initialOwnership) {
				git(root, ["update-ref", ...(freshBranch ? ["--no-deref"] : []), "--create-reflog", "-m", branchCreationMessage(sessionId, initialOwnership.id),
					`refs/heads/${branch}`, initialOwnership.creationCommit, ""]);
				createdBranch = true;
			}
			const added = run(
				"git",
				[
					"worktree",
					"add",
					worktreePath, branch,
				],
				root,
				stdio,
			);
			if (added.status !== 0) {
				const diagnostic = added.stderr || added.stdout;
				throw new CliError(`Could not create the agent worktree.${diagnostic ? `\n${diagnostic}` : ""}`);
			}
		});
		created = true;
		if (pr?.mode === "review" && !borrowed) runPhase(report, "pr-track", () => {
			if (pr.sourceBranchMissing) {
				git(root, ["config", `branch.${branch}.remote`, pr.sourceRemote!]);
				git(root, ["config", `branch.${branch}.merge`, `refs/heads/${pr.headBranch}`]);
			} else {
				git(root, ["branch", `--set-upstream-to=${pr.sourceRemote}/${branch}`, branch]);
			}
			if (git(root, ["config", "--get", `branch.${branch}.merge`]) !== `refs/heads/${pr.headBranch}` ||
				git(root, ["config", "--get", `branch.${branch}.remote`]) !== pr.sourceRemote) {
				throw new CliError("Conflicting PR source tracking; refusing to target another source branch.");
			}
			git(root, ["config", `branch.${branch}.pushRemote`, pr.sourceRemote!]);
		});
		if (!execution) runPhase(report, "worktree-prepare", () => {
			linkLocalFiles(root, worktreePath, config.local_links);
			try {
				const status = executeConfigured(config.prepare_command, worktreePath, process.env, stdio);
				if (status !== 0) throw new CliError(`Configured command exited with status ${status}.`);
			} catch (error) {
				throw new CliError(`Worktree preparation failed.\n${error instanceof Error ? error.message : String(error)}`);
			}
		});

		const metadata: SessionMetadata = {
			// Older launchers must not treat a named profile as a mode-only binding.
			version: execution?.mode ? 5 : execution ? 4 : 3,
			...(execution ? { execution } : {}),
			sessionId,
			parentSessionId,
			branches: initialOwnership ? [initialOwnership] : [],
			slug,
			branch,
			worktreePath,
			remote,
			defaultBranch,
			createdAt: new Date().toISOString(),
			conversation: null,
			...(creatorConversation ? { creatorConversation } : {}),
			preexistingBranches,
			initialBranchOwned: !borrowed,
			...(pr ? { pr } : {}),
		};
		// Discover the store after preparation, then validate the record we
		// actually published without rediscovering its directory.
		const commonDirectory = runPhase(report, "metadata-record", () => {
			const common = commonGitDirectory(root);
			writeMetadata(root, metadata, common);
			return common;
		});
		recorded = true;
		return { config, metadata: metadataReader(root, { commonDirectory }).read(slug) };
	} finally {
		if (created && !recorded) {
			const removed = run(
				"git",
				["worktree", "remove", "--force", worktreePath],
				root,
				stdio,
			);
			if (!json && removed.status !== 0) {
				report.flush?.();
				process.stderr.write(`Worktree cleanup could not be confirmed at ${worktreePath}; inspect it before retrying.\n${[removed.stdout, removed.stderr].filter(Boolean).join("\n")}\n`);
			}
		}
		if (createdBranch && !recorded && initialOwnership) {
			const head = run("git", ["rev-parse", "--verify", `refs/heads/${branch}`], root);
			// Keep native branch-deletion safeguards: update-ref -d would bypass
			// protection for a branch still checked out after failed removal.
			if (head.status === 0 && head.stdout === initialOwnership.creationCommit) {
				const deleted = run("git", ["branch", "-D", branch], root, stdio);
				if (!json && deleted.status !== 0) process.stderr.write(`Branch cleanup could not be confirmed for ${branch}; inspect it before retrying.\n${[deleted.stdout, deleted.stderr].filter(Boolean).join("\n")}\n`);
			} else process.stderr.write(`Branch ${branch} changed during preparation; preserved for review.\n`);
		}
		if (!recorded && createdSourceRemote) git(root, ["remote", "remove", createdSourceRemote]);
	}
}

function prepareSession(
	root: string, slug: string, report: ProgressReporter, json: boolean,
	selection?: PullRequestSelection, trustPr = false, verbose = false, freshBranch = false, executionChoice?: ExecutionSelection,
): { config: AgentSessionConfig; metadata: SessionMetadata; reused: boolean } {
	if (executionChoice && (selection || sessionRecordExists(root, slug)))
		throw new CliError("Sandboxed execution requires a fresh session; existing sessions cannot be converted.");
	if (selection && sessionRecordExists(root, slug)) {
		return runPhase(report, "session-reuse", () => {
			const config = loadConfig(root);
			const metadata = readMetadata(root, slug);
			const primaryBranch = git(root, ["branch", "--show-current"]);
			const repository = assertPullRequestTarget(root, upstreamRemote(root, primaryBranch), selection);
			if (!metadata.pr || metadata.pr.repository !== repository || metadata.pr.number !== selection.number ||
				metadata.pr.mode !== (selection.mode ?? "review")) {
				throw new CliError(`Session ${slug} is bound to a different PR or branch mode; refusing to convert it.`);
			}
			sessionDirectory(root, slug);
			const status = inspectSession(metadata);
			if (statusCannotOperate(status)) throw new CliError(status.problem ?? `Session ${slug} is unusable.`);
			return { config, metadata, reused: true };
		});
	}
	if (selection && !trustPr && !process.stdin.isTTY) {
		throw new CliError("PR execution requires explicit trust. Inspect the PR and re-run with --trust-pr.");
	}
	return { ...createSession(root, slug, report, json, selection, trustPr, verbose, freshBranch, executionChoice), reused: false };
}

function reportCreated(metadata: SessionMetadata, json = false, reused = false, options: PresentationOptions = {}): void {
	writeCommandResult(
		{ version: 1, command: "create", dryRun: false, session: metadata },
		json,
		`${styleText(`Ready · ${metadata.slug}${reused ? " (reused)" : ""}`, 32, options.color)}\n  Branch: ${metadata.branch}\n  Worktree: ${metadata.worktreePath}\n${metadata.pr ? `  PR: ${pullRequestSummary(metadata.pr)}; base: ${metadata.pr.baseBranch}\n` : ""}`,
	);
}

export function create(
	root: string,
	slug: string,
	dryRun: boolean,
	json: boolean,
	selection?: PullRequestSelection,
	trustPr = false,
	options: PresentationOptions & { freshBranch?: boolean } = {},
): number {
	if (dryRun) {
		const plan = withPreparation("create", slug, json, options, (report) => previewCreate(root, slug, report, selection, options.freshBranch));
		writeCommandResult(
			{ version: 1, command: "create", dryRun: true, plan },
			json,
			resourceResult(slug, selection ? "Would prepare" : "Would create", selection === undefined
				? `${String(plan.branch)} at ${String(plan.worktreePath)} from ${String(plan.base)}.`
				: `Would prepare PR #${selection.number} at ${String(plan.worktreePath)}. ${selection.mode === "independent" ? `Independent branch ${String(plan.branch)} requested; PR identity and head are unresolved` : "PR identity, branch and head are unresolved"}; offline preview uses cached ${String(plan.remote)}/${String(plan.defaultBranch)} for the primary-checkout guard. Execution requires trust.`, options, ["Nothing changed"]),
		);
		return 0;
	}
	const prepared = withPreparation("create", slug, json, options, (report) => withOperationLock(root, "create", () =>
		prepareSession(root, slug, report, json, selection, trustPr, options.verbose, options.freshBranch),
	));
	reportCreated(prepared.metadata, json, prepared.reused, options);
	return 0;
}

export function start(
	root: string,
	slug: string,
	launchConfiguredAgent: boolean,
	selection?: PullRequestSelection,
	trustPr = false,
	options: LaunchOptions & ExecutionSelection = {},
): number {
	const prepared = withPreparation("start", slug, false, options, (report) => withOperationLock(root, "start", () =>
		prepareSession(root, slug, report, false, selection, trustPr, options.verbose, false,
			options.sandbox || options.profile ? options : undefined),
	));
	if (launchConfiguredAgent) {
		return launchAgent(root, prepared.config, prepared.metadata, "start", [], options);
	}
	reportCreated(prepared.metadata, false, prepared.reused, options);
	return 0;
}
