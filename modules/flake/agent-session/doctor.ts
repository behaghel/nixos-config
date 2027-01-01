import { existsSync, lstatSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { commonGitDirectory, git, primaryRoot, repositoryRoot } from "./git.ts";
import { loadConfig, metadataPath, metadataSlugs, readMetadata, assertConfiguredWorktreePath, readOperationLock, inspectActiveOperation, resolveSessionTarget, resolveWorktreeRoot, sessionDirectory, validateSlug } from "./sessions.ts";
import { run, formatStateTable, formatLines, styleText, type InspectionProgress } from "./runtime.ts";
import { sessionCommand, unrecordedRetirementHint } from "./arguments.ts";
import { peerDiagnostic, prDiagnostic } from "./pi.ts";
import type { AgentSessionConfig, SessionMetadata, PresentationOptions } from "./types.ts";

interface Check {
	id: string;
	status: "ok" | "info" | "warning" | "error";
	message: string;
	slug?: string;
	path?: string;
	code?: string;
}

function localPath(path: string): boolean {
	return path !== "" && path !== "." && !isAbsolute(path) && !path.split("/").includes("..");
}

function present(path: string): boolean {
	try { lstatSync(path); return true; } catch (error) {
		if (["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) return false;
		throw error;
	}
}

// Named verbose checks also read local peer preferences and provider metadata.
// do not reuse status inspection: git status can refresh the index or invoke a
// configured fsmonitor. Never include raw config/metadata errors in diagnostics.
export function doctor(target?: string, json = false, options: PresentationOptions = {}, progress?: InspectionProgress): number {
	const checks: Check[] = [];
	const add = (id: string, status: Check["status"], message: string, session?: string, path?: string, code?: string) =>
		checks.push({ id, status, message, ...(session ? { slug: session } : {}), ...(path ? { path } : {}), ...(code ? { code } : {}) });
	let slug = target;
	let unresolved = false;
	if (target === ".") {
		try { slug = resolveSessionTarget(target); } catch {
			unresolved = true;
			slug = undefined;
			add("current-target", "error", "Current-session binding cannot be trusted. Use repository-wide doctor or an explicit slug to inspect it; no target was guessed.");
		}
	}
	let config: AgentSessionConfig | undefined;
	try {
		const value = loadConfig("");
		resolveWorktreeRoot(process.cwd(), value.worktree_root);
		if (value.agent_command.length === 0) throw new Error("Missing agent command");
		if (value.local_links.some((path) => !localPath(path))) throw new Error("Invalid link path");
		config = value;
		add("configuration", "ok", "Module configuration and project-local paths are valid.");
	} catch {
		add("configuration", "error", "Module configuration is missing or invalid. Enter the project shell and check agentSession settings; configuration values are not printed.");
	}
	for (const [id, variable, paths] of [
		["shell-artifacts", "AGENT_SESSION_SHELL_ROOT", ["init.sh", "init.fish"]],
		["completion-artifacts", "AGENT_SESSION_COMPLETION_ROOT", ["bash-completion/completions/agent-session", "bash-completion/completions/as", "zsh/site-functions/_agent_session", "fish/vendor_completions.d/agent-session.fish", "fish/vendor_completions.d/as.fish"]],
	] as const) {
		const root = process.env[variable];
		if (!root) {
			add(id, "warning", `Integration location is not exported (${variable}). Re-enter the project shell.`);
			continue;
		}
		try {
			if (!paths.every((path) => statSync(join(root, path)).isFile())) throw new Error("Missing artifact");
			add(id, "ok", "Expected integration files are installed.");
		} catch {
			add(id, "error", "Integration files are missing or inaccessible. Re-enter the project shell or rebuild its pinned module.");
		}
	}
	add("shell-parent", "info", "Installed files do not prove parent-shell integration. Run type as in the parent shell and confirm it is a function before using as <slug> cd.");

	let root: string | undefined;
	try {
		root = primaryRoot(repositoryRoot());
		add("repository", "ok", "Current Git worktree and primary checkout are accessible.");
	} catch {
		add("repository", "error", "Cannot identify a primary checkout. Run doctor inside a Git worktree.");
	}
	if (root) {
		try {
			const lock = join(commonGitDirectory(root), "agent-session", "operation.lock");
			if (!present(lock)) add("lock", "ok", "No lifecycle operation lock is present.");
			else {
				const owner = readOperationLock(root);
				const pid = owner && Number.isSafeInteger(owner.pid) && owner.pid > 0 ? owner.pid : undefined;
				add("lock", "warning", pid
					? `A lifecycle lock records pid ${pid}. Verify the owning process manually; PID liveness and ownership are not established.`
					: "A lifecycle lock has no readable valid owner. Inspect it manually; doctor never removes locks.");
			}
		} catch {
			add("lock", "warning", "Cannot inspect the lifecycle lock. Check local Git-directory permissions manually.");
		}
	}
	if (root && config && !unresolved) {
		const primary = root;
		const settings = config;
		const ignored = run("git", ["check-ignore", "--quiet", "--no-index", "--", `${settings.worktree_root}/.agent-session-probe`], primary);
		add("worktree-root", ignored.status === 0 ? "ok" : "error", ignored.status === 0
			? "Configured worktree root is ignored by Git."
			: "Cannot confirm the worktree root is ignored. Check the primary checkout's .gitignore.");
		try {
			const configured = resolveWorktreeRoot(primary, settings.worktree_root);
			const canonical = existsSync(configured) ? realpathSync(configured) : configured;
			const candidates = new Set(metadataSlugs(primary));
			// Include registered slots even after a branch rename erased the agent/
			// naming clue. This is diagnostic evidence, never authority to repair.
			const registered = new Map<string, string | undefined>();
			for (const record of git(primary, ["worktree", "list", "--porcelain"]).split(/\n\n+/)) {
				const lines = record.split("\n");
				const path = lines.find((line) => line.startsWith("worktree "))?.slice("worktree ".length);
				if (!path) continue;
				const actual = existsSync(path) ? realpathSync(path) : resolve(path);
				if (dirname(actual) !== canonical) continue;
				const candidate = basename(actual);
				candidates.add(candidate);
				registered.set(candidate, lines.find((line) => line.startsWith("branch refs/heads/"))?.slice("branch refs/heads/".length));
			}
			for (const candidate of slug ? [slug] : [...candidates].sort()) {
				progress?.update(`Checking ${candidate}`);
				try { validateSlug(candidate); } catch {
					add("binding", "error", "A metadata filename or managed worktree slot has an invalid slug. Inspect local state manually.");
					continue;
				}
				const problem = (code: string, message: string) => add("binding", "error", message, candidate, undefined, code);
				if (!present(metadataPath(primary, candidate))) {
					if (registered.get(candidate) === `agent/${candidate}`) {
						problem("metadata-missing", `Session record is missing. After verifying ownership, restore it with: ${sessionCommand(candidate, "repair")}. This writes metadata without removing work or branches.`);
					} else if (registered.has(candidate)) {
						problem("metadata-missing-renamed", `Session record is missing. ${unrecordedRetirementHint(candidate)}`);
					} else problem("session-unknown", "No session record or registered managed slot was found. Check the explicit slug; no recovery target was identified.");
					continue;
				}
				let metadata: SessionMetadata;
				try { metadata = readMetadata(primary, candidate); } catch {
					problem("metadata-invalid", "Session record is unreadable, malformed or unsafe. Inspect or restore the record manually; do not overwrite it with repair or delete its worktree based on this record.");
					continue;
				}
				try { assertConfiguredWorktreePath(primary, settings, metadata); } catch {
					problem("metadata-path-mismatch", "Recorded worktree location does not match the configured slot. Verify whether configuration or location changed; do not delete or repair by guessing.");
					continue;
				}
				for (const operation of metadata.activeOperations ?? []) {
					const observation = inspectActiveOperation(operation);
					const next = observation.state === "interrupted"
						? ` Review with: ${sessionCommand(candidate, "activity reconcile")}. This acknowledges interruption, not successful completion.`
						: observation.state === "live" ? " The recorded PID exists and may be reused; verify it rather than clearing the record or killing a process based only on this PID."
						: " Verify the original host/process manually; uncertain activity cannot be acknowledged automatically.";
					add("activity", observation.state === "live" ? "info" : "error",
						`Managed operation ${operation.id} (pid ${operation.pid}, ${operation.hostname}, started ${operation.startedAt}): ${observation.state}.${next}`,
						candidate, undefined, `activity-${observation.state}`);
				}
				if (metadata.acknowledgedInterruptions?.length) add("activity-history", "info",
					`${metadata.acknowledgedInterruptions.length} interruption acknowledgement(s) retained; these are not completion records.`, candidate);
				if (!existsSync(metadata.worktreePath)) {
					problem("worktree-missing", "Recorded worktree directory is missing. Check whether it was moved; preserve remaining local branches before considering stale-record cleanup.");
					continue;
				}
				let worktree: string;
				try {
					worktree = sessionDirectory(primary, candidate);
					add("binding", "ok", "Recorded location and Git registration agree.", candidate);
				} catch {
					problem("git-binding-invalid", "Worktree exists but Git registration, root or repository membership does not agree. Inspect Git worktree registration before attempting repair or cleanup.");
					continue;
				}
				if (slug && options.verbose) {
					const pr = prDiagnostic(settings, metadata);
					if (pr) add("pr-babysitting", "info", pr, candidate);
					try { add("peers", "info", peerDiagnostic(settings, metadata), candidate); }
					catch { add("peers", "warning", "Cannot resolve peer preferences for this session.", candidate); }
				}
				for (const path of settings.local_links) {
					const source = join(primary, path);
					const target = join(worktree, path);
					if (!present(source)) {
						add("local-link", "ok", "Optional local source is absent; no link is required.", candidate, path);
						continue;
					}
					try {
						if (!lstatSync(target).isSymbolicLink() || realpathSync(target) !== realpathSync(source)) throw new Error("Invalid link");
						add("local-link", "ok", "Local link points to the configured source; contents were not read.", candidate, path);
					} catch {
						add("local-link", "error", "Local link is missing, conflicting or dangling. Inspect it manually; preserve existing files.", candidate, path);
					}
				}
			}
			if (!slug && candidates.size === 0) add("sessions", "ok", "No recorded sessions or registered managed worktree slots were found.");
		} catch {
			add("sessions", "error", "Cannot enumerate local session bindings. Check Git-directory and configured subtree permissions.");
		}
	} else {
		add("sessions", "info", "Binding and local-link checks require a valid repository, module configuration and any explicitly requested current target.");
	}
	const ok = !checks.some((check) => check.status === "error");
	const result = { version: 1, command: "doctor", ok, ...(slug ? { slug } : {}), checks };
	progress?.flush();
	if (json) process.stdout.write(`${JSON.stringify(result)}\n`);
	else {
		const errors = checks.filter((check) => check.status === "error").length;
		const warnings = checks.filter((check) => check.status === "warning").length;
		const passes = checks.filter((check) => check.status === "ok").length;
		const findings = options.verbose ? checks : checks.filter((check) => ["error", "warning"].includes(check.status));
		const labels: Record<string, string> = {
			configuration: "Configuration", "shell-artifacts": "Shell integration", "completion-artifacts": "Completions",
			"shell-parent": "Parent shell", repository: "Repository", lock: "Lifecycle lock", "worktree-root": "Worktree root",
			binding: "Session binding", peers: "Peer preferences", "pr-babysitting": "PR preferences", activity: "Activity", "activity-history": "Activity history", "local-link": "Local link", sessions: "Sessions",
		};
		const reasons: Record<string, string> = {
			"metadata-missing": "Record missing; review repair", "metadata-missing-renamed": "Record missing; manual review needed",
			"metadata-invalid": "Invalid record; inspect or restore manually", "metadata-path-mismatch": "Recorded location differs; inspect manually",
			"worktree-missing": "Worktree missing; inspect location", "git-binding-invalid": "Git registration differs; inspect manually",
			"session-unknown": "Session unknown; check the name", "activity-interrupted": "Interrupted operation; review reconciliation",
			"activity-foreign-host": "Operation on another host; inspect there", "activity-unknown": "Operation uncertain; inspect manually",
		};
		const reason = (check: Check) => {
			if (options.verbose) return check.message;
			if (check.code && reasons[check.code]) return reasons[check.code];
			if (check.id === "local-link") return "Link missing or conflicting; inspect manually";
			if (check.id === "lock") return "Lock needs review; verify its owning process";
			return check.message.split(/\.\s/)[0];
		};
		const colour = (check: Check) => check.status === "error" ? 31 : check.status === "warning" ? 33 : check.status === "ok" ? 32 : 2;
		const state = (check: Check) => check.status === "ok" ? "Pass" : check.status[0].toUpperCase() + check.status.slice(1);
		const rows: { cells: string[]; check: Check; count: number }[] = [];
		const grouped = new Map<string, typeof rows[number]>();
		for (const check of findings) {
			const cells = [check.slug ?? "Project", (labels[check.id] ?? check.id) + (check.path ? ` (${check.path})` : ""), state(check), reason(check)];
			const key = JSON.stringify(cells), previous = options.verbose ? undefined : grouped.get(key);
			if (previous) previous.count++;
			else { const row = { cells, check, count: 1 }; rows.push(row); grouped.set(key, row); }
		}
		process.stdout.write(formatLines([styleText(`Doctor · ${ok ? warnings ? "warnings found" : "no errors" : "needs attention"}`, errors ? 31 : warnings ? 33 : 32, options.color)]));
		if (rows.length) process.stdout.write("\n" + formatStateTable(["SESSION", "CHECK", "STATE", "REASON"], rows.map(({ cells, count }) =>
			[cells[0], cells[1] + (count > 1 ? ` ×${count}` : ""), ...cells.slice(2)]),
			options, (row, column) => column === 2 ? colour(rows[row].check) : column === 0 ? 1 : undefined));
		process.stdout.write(formatLines([...(findings.length ? [""] : []), `${errors} error${errors === 1 ? "" : "s"} · ${warnings} warning${warnings === 1 ? "" : "s"} · ${passes} checks passed`]));
	}
	return ok ? 0 : 1;
}
