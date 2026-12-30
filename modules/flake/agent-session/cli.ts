#!/usr/bin/env node
import { CliError, styleText, withInspection, cleanupDiagnostic } from "./runtime.ts";
import { primaryRoot, repositoryRoot } from "./git.ts";
import { sessionDirectory, resolveSessionTarget } from "./sessions.ts";
import { create, createBranch, runInSession, launch, resume, start, repair } from "./lifecycle.ts";
import { browseInventory, showInventory } from "./inventory.ts";
import { showStatus, showExactStatus } from "./inspection.ts";
import { launchDisposable } from "./sandbox.ts";
import { doctor } from "./doctor.ts";
import { finish } from "./finish.ts";
import { finishBulk } from "./finish-bulk.ts";
import { finishSessionTree } from "./finish-tree.ts";
import { finishScopedSession, prepareMarkedFinish } from "./scoped-finish-review.ts";
import { finishWorktreeBranches } from "./finish-branches.ts";
import { batchFinish } from "./batch.ts";
import { reconcileActivity, touchActivity } from "./activity.ts";
import { mapOwnership } from "./ownership.ts";
import {
	commandNames,
	argumentError,
	didYouMean,
	parseCreateArguments,
	parseBranchArguments,
	parseActivityArguments,
	parseOwnershipArguments,
	parseStartArguments,
	parseSessionPresentation,
	parseFinishArguments,
	parseListArguments,
	parseBatchArguments,
	parseDoctorArguments,
	parseRequiredSlug,
	parseInvocation,
	legacySessionSyntax,
} from "./arguments.ts";
import { completionCandidates, completionScript } from "./completion.ts";

export async function main(args: string[]): Promise<number> {
	let humanError = true;
	try {
		const invocation = parseInvocation(args);
		const { command, args: rest } = invocation;
		const protocol = ["run", "cd", "completion", "__complete"].includes(command) || command === "activity" && rest[1] === "touch";
		const json = ["create", "branch", "ownership", "activity", "list", "doctor", "finish", "batch"].includes(command) && rest.includes("--json");
		humanError = !protocol && !json;
		if (command === "cd") {
			const slug = resolveSessionTarget(parseRequiredSlug(command, rest));
			process.stdout.write(`${sessionDirectory(primaryRoot(repositoryRoot()), slug)}\n`);
			return 0;
		}
		if (command === "run") {
			const slug = parseRequiredSlug(command, rest.slice(0, 1));
			const target = rest.slice(1);
			if (!target[0]) throw argumentError("Missing <command> for 'run'.");
			return await runInSession(primaryRoot(repositoryRoot()), resolveSessionTarget(slug), target);
		}
		if (command === "activity") {
			const options = parseActivityArguments(rest);
			if (options.action === "touch") {
				const invocationRoot = repositoryRoot();
				return touchActivity(primaryRoot(invocationRoot), resolveSessionTarget(options.slug, invocationRoot));
			}
			return withInspection("Inspecting activity reconciliation", options.json, options, (progress) => {
				const invocationRoot = repositoryRoot();
				return reconcileActivity(primaryRoot(invocationRoot), resolveSessionTarget(options.slug, invocationRoot), options.dryRun, options.json, options, progress);
			});
		}
		if (command === "ownership") {
			const options = parseOwnershipArguments(rest);
			return withInspection(options.dryRun ? "Inspecting ownership mapping" : "Mapping reviewed ownership", options.json, options, (progress) => {
				mapOwnership(primaryRoot(repositoryRoot()), { ...options, slug: resolveSessionTarget(options.slug) }, progress);
				return 0;
			});
		}
		if (command === "branch") {
			const options = parseBranchArguments(rest);
			return withInspection("Creating session-owned branch", options.json, options, (progress) => {
				createBranch(primaryRoot(repositoryRoot()), resolveSessionTarget(options.slug), options.name, options.json, options, progress);
				return 0;
			});
		}
		if (command === "create") {
			const options = parseCreateArguments(rest);
			return create(
				primaryRoot(repositoryRoot()),
				options.slug,
				options.dryRun,
				options.json,
				options.pr,
				options.trustPr,
				options,
			);
		}
		if (command === "sandbox") {
			if (rest.length !== 1 || rest[0] !== "disposable")
				throw argumentError("Expected 'agent-session sandbox disposable' with no other arguments.");
			return launchDisposable();
		}
		if (command === "completion") {
			if (rest.length === 0) {
				throw argumentError("Missing <shell> for 'completion'.");
			}
			if (rest.length > 1) {
				throw argumentError(
					`Unexpected argument '${rest[1]}' for 'completion'.`,
				);
			}
			process.stdout.write(completionScript(rest[0] ?? ""));
			return 0;
		}
		if (command === "__complete") {
			if (rest.length !== 1) return 0;
			const candidates = completionCandidates(rest[0] ?? "");
			if (candidates.length > 0) {
				process.stdout.write(`${candidates.join("\n")}\n`);
			}
			return 0;
		}
		if (command === "launch") {
			const options = parseSessionPresentation("launch", rest);
			const slug = resolveSessionTarget(options.slug);
			return launch(primaryRoot(repositoryRoot()), slug, "launch", [], options);
		}
		if (command === "start") {
			const options = parseStartArguments(rest);
			const root = primaryRoot(repositoryRoot());
			return start(root, options.slug, options.launchConfiguredAgent, options.pr, options.trustPr, { color: options.color, verbose: options.verbose });
		}
		if (command === "resume") {
			const options = parseSessionPresentation("resume", rest);
			return resume(primaryRoot(repositoryRoot()), resolveSessionTarget(options.slug), options);
		}
		if (command === "batch") {
			const options = parseBatchArguments(rest);
			const invocationRoot = repositoryRoot();
			return batchFinish(primaryRoot(invocationRoot), invocationRoot, options);
		}
		if (command === "list") {
			const options = parseListArguments(rest, !invocation.global);
			if (!options.inspect && !options.json && options.interactive !== false) {
				const { invocationRoot, root } = withInspection("Reading session inventory", false, options, () => {
					const invocationRoot = repositoryRoot();
					return { invocationRoot, root: primaryRoot(invocationRoot) };
				});
				return await browseInventory(root, options, (marked, progress) => prepareMarkedFinish(root, invocationRoot, marked, options, progress));
			}
			return withInspection(options.inspect ? "Inspecting sessions" : "Reading session inventory", options.json, options, (progress) => {
				if (!options.inspect) {
					showInventory(primaryRoot(repositoryRoot()), options.json, options, progress);
					return 0;
				}
				if (options.worktree) {
					showExactStatus(primaryRoot(repositoryRoot()), options.worktree, options.json, options, progress);
					return 0;
				}
				showStatus(primaryRoot(repositoryRoot()),
					options.slug === undefined ? undefined : resolveSessionTarget(options.slug),
					options.json, options.refresh, options, progress);
				return 0;
			});
		}
		if (command === "doctor") {
			const options = parseDoctorArguments(rest);
			if (invocation.global && options.slug) throw legacySessionSyntax(command);
			return withInspection("Checking session health", options.json, options, (progress) => doctor(options.slug, options.json, options, progress));
		}
		if (command === "repair") {
			const options = parseSessionPresentation("repair", rest);
			return withInspection("Repairing session metadata", false, options, (progress) => {
				repair(primaryRoot(repositoryRoot()), options.slug, options, progress);
				return 0;
			});
		}
		if (command === "finish") {
			const options = parseFinishArguments(rest);
			if (invocation.global && options.slug) throw legacySessionSyntax(command);
			const invocationRoot = repositoryRoot();
			const root = primaryRoot(invocationRoot);
			if (options.scopedReview) {
				return await finishScopedSession(root, invocationRoot, resolveSessionTarget(options.slug!, invocationRoot), options);
			} else if (options.branches) {
				return finishWorktreeBranches(root, invocationRoot, resolveSessionTarget(options.slug!, invocationRoot), options.keepBranch, options.dryRun, options.json, options);
			} else if (options.slug && options.all) {
				return finishSessionTree(root, invocationRoot, resolveSessionTarget(options.slug, invocationRoot),
					options.keepBranch, options.dryRun, options.json, options.expected, options);
			} else if (options.all || options.gone) {
				finishBulk(
					root,
					invocationRoot,
					options.all ? "all" : "gone",
					options.yes,
					options.force,
					options.keepBranch,
					options.dryRun,
					options.json,
					options,
				);
			} else {
				finish(
					root,
					invocationRoot,
					resolveSessionTarget(options.slug ?? "", invocationRoot),
					options.yes,
					options.force,
					options.keepBranch,
					options.dryRun,
					options.json,
					options.expected,
					options,
				);
			}
			return 0;
		}
		if (!command) throw argumentError("Missing command.");
		throw argumentError(
			`Unknown command '${command}'.${didYouMean(command, commandNames)}`,
		);
	} catch (error) {
		if (error instanceof CliError) {
			const diagnostic = humanError ? cleanupDiagnostic(error.message) : error.message;
			const [headline, ...details] = diagnostic.split("\n");
			const message = error.color === undefined ? diagnostic
				: [styleText(headline, 31, error.color, process.stderr.isTTY), ...details].join("\n");
			process.stderr.write(`${message}\n`);
			return error.exitCode;
		}
		process.stderr.write(`${humanError ? cleanupDiagnostic(String(error)) : String(error)}\n`);
		return 1;
	}
}

if (import.meta.main) {
	// Let pending stdout/stderr writes drain before Node exits, including JSON
	// responses larger than a pipe buffer. An immediate exit can truncate them.
	process.exitCode = await main(process.argv.slice(2));
}
