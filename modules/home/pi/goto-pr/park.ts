import type { ExtensionAPI, SessionEntry } from "@earendil-works/pi-coding-agent";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, statSync, realpathSync, mkdirSync, rmSync, writeFileSync, renameSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { dirname, join, sep } from "node:path";

import { outstanding, repository } from "./deployment.ts";

export const root = join(homedir(), ".pi", "agent", "pr-wake");
type Target = { url: string; host: string; owner: string; name: string; number: number };

type AttentionProvider = {
  attentionProtocol: 1;
  captureAttention(entries: readonly SessionEntry[], checkout: {
    repository?: string; branch: string; head: string; url?: string;
  }): unknown;
  checkAttention(ticket: unknown, cwd: string): Promise<"ready" | "waiting" | "closed" | "retry">;
};

// Only the personal package is executable. Never load code from a ticket or worktree.
export function loadAttention(pkg = join(dirname(root), "git/github.com/behaghel/pi-prs")): AttentionProvider | undefined {
  const path = join(pkg, "src/attention.ts");
  if (!existsSync(path)) return;
  const provider = createRequire(path)(path);
  if (provider.attentionProtocol !== 1 || typeof provider.captureAttention !== "function" ||
      typeof provider.checkAttention !== "function") throw Error("Unsupported pi-prs attention provider");
  return provider;
}

// pi-prs 0.7.1 writes a watch entry before delivering the babysit prompt.
// A stop, a different watch or a subsequent plain restart breaks that delegation.
export function delegation(entries: readonly SessionEntry[]) {
  const i = entries.findLastIndex(
    (e) => e.type === "custom" && e.customType === "pi-prs-watch-state",
  );
  const entry = entries[i];
  if (
    entry?.type !== "custom" ||
    !entries
      .slice(i + 1)
      .some((e) => e.type === "custom_message" && e.customType === "pi-prs-babysit")
  )
    return;
  const data = entry.data as { version: number; target?: Target };
  const target = data?.target;
  if (
    data?.version !== 1 ||
    !target ||
    target.host !== "github.com" ||
    !/^[\w.-]+$/.test(target.owner) ||
    !/^[\w.-]+$/.test(target.name) ||
    !Number.isSafeInteger(target.number) ||
    target.url !== `https://github.com/${target.owner}/${target.name}/pull/${target.number}`
  )
    return;
  const conflict = entries
    .slice(i + 1)
    .findLast((e) => e.type === "custom_message" && e.customType === "pr-merge-conflict");
  const details =
    conflict?.type === "custom_message"
      ? (conflict.details as { watch: string; head: string })
      : undefined;
  return {
    target,
    seen: delivered(entries, target),
    watch: entry.id,
    conflictHead: details && details.watch === entry.id ? details.head : undefined,
  };
}

function delivered(entries: readonly SessionEntry[], target: Target) {
  const seen: string[] = [];
  for (const e of entries) {
    if (e.type !== "custom_message") continue;
    const d = e.details as {
      target?: Target;
      feedback?: { id: string }[];
      failures?: { id: string }[];
    };
    if (d?.target?.url?.toLowerCase() !== target.url.toLowerCase()) continue;
    const items =
      e.customType === "pi-prs-review-feedback"
        ? d.feedback
        : e.customType === "pi-prs-ci-failure"
          ? d.failures
          : undefined;
    for (const item of items ?? []) if (typeof item.id === "string") seen.push(item.id);
  }
  return seen;
}

// The fork writes complete snapshots. Never re-enrol cancelled watches by
// combining earlier lists, or count a notification as a delivered turn.
function sessionWatches(entries: readonly SessionEntry[]) {
  const latest = entries.findLast(
    (e) => e.type === "custom" && e.customType === "pi-prs-deferred-watches",
  );
  return latest?.type === "custom" && Array.isArray(latest.data) ? latest.data : [];
}

export function parkedWatches(entries: readonly SessionEntry[], repo: string) {
  const watches = new Map<number, { target: Target; seen: string[] }>();
  for (const row of sessionWatches(entries)) {
    if (row?.babysit !== true || typeof row.url !== "string") continue;
    const match = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/([1-9]\d{0,14})$/.exec(
      row.url,
    );
    if (!match || `${match[1]}/${match[2]}`.toLowerCase() !== repo) continue;
    const number = Number(match[3]);
    const target = { host: "github.com", owner: match[1], name: match[2], number, url: row.url };
    watches.set(number, { target, seen: delivered(entries, target) });
  }
  return [...watches.values()];
}
export function identity(path: string) {
  const s = statSync(path);
  return `${s.dev}:${s.ino}`;
}
export function version(file: string) {
  const s = statSync(file);
  return `${identity(file)}:${s.size}:${s.mtimeMs}`;
}
export function parkedDeployments(entries: readonly SessionEntry[], session: string, repo: string) {
  return [...outstanding(entries, session, true).keys()].filter(
    (pr) => pr.startsWith(`${repo}#`) && /^[1-9]\d{0,14}$/.test(pr.slice(repo.length + 1)),
  );
}
export function checkout(cwd: string, deployments = false) {
  const git = (...args: string[]) =>
    execFileSync("git", ["--no-optional-locks", ...args], {
      cwd,
      encoding: "utf8",
      timeout: 3000,
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  // Independent PRs do not require an origin. Still detect an origin added
  // after quit, and fail closed on Git errors rather than guessing identity.
  const origin = deployments && git("remote").split("\n").includes("origin")
    ? repository(git("remote", "get-url", "origin")) : undefined;
  return {
    ...(deployments
      ? {
          repository: origin,
          common: git("rev-parse", "--path-format=absolute", "--git-common-dir"),
        }
      : {}),
    tree: identity(cwd),
    gitDir: identity(git("rev-parse", "--absolute-git-dir")),
    branch: git("symbolic-ref", "--short", "HEAD"),
    head: git("rev-parse", "HEAD"),
  };
}
export function registerWake(
  pi: ExtensionAPI,
  held: (entries: readonly SessionEntry[]) => boolean,
) {
  let ticket: string | undefined;
  let binding: { url: string; branch: string } | undefined;
  pi.on("session_start", (_, ctx) => {
    ticket = undefined;
    binding = undefined;
    const file = ctx.sessionManager.getSessionFile();
    if (!file?.startsWith(join(homedir(), ".pi", "agent", "sessions") + sep)) return;
    ticket = join(root, createHash("sha256").update(file).digest("hex") + ".json");
    // Manual resume/reload takes precedence over a pending background launch.
    rmSync(ticket, { force: true });
    rmSync(ticket + ".starting", { force: true });
  });
  pi.events.on("pi-prs:state", (raw) => {
    const state = raw as {
      source: string;
      protocol: number;
      branch: string;
      pullRequest?: { target: Target; watching: boolean; lifecycle: string };
    };
    if (state?.source !== "pi-prs" || state.protocol !== 1) return;
    const pr = state.pullRequest;
    binding =
      pr?.watching && pr.lifecycle === "open"
        ? { url: pr.target.url, branch: state.branch }
        : undefined;
  });
  pi.on("session_shutdown", (event, ctx) => {
    const { HERDR_ENV, HERDR_SOCKET_PATH: socket, HERDR_WORKSPACE_ID: workspace } = process.env;
    if (
      !ticket ||
      event.reason !== "quit" ||
      ctx.mode !== "tui" ||
      HERDR_ENV !== "1" ||
      !socket ||
      !workspace
    )
      return;
    const file = ctx.sessionManager.getSessionFile();
    if (!file) return;
    const entries = ctx.sessionManager.getBranch(),
      session = ctx.sessionManager.getSessionId();
    if (held(entries) || !ctx.isProjectTrusted() || realpathSync(file) !== file) return;
    const pending = outstanding(entries, session, true).size > 0;
    let provider: AttentionProvider | undefined;
    let legacy = false;
    try {
      provider = loadAttention();
      legacy = !provider;
    } catch (error) {
      ctx.ui.notify(`PR wake unavailable: ${error}`, "warning");
      if (!pending) return;
    }
    // Compatibility only for installations predating the portable provider.
    const watch = legacy && binding && delegation(entries);
    const multi = legacy && sessionWatches(entries).some((row) => row?.babysit === true);
    if (!provider && !watch && !pending && !multi) return;
    const cwd = realpathSync(ctx.cwd);
    let repo: ReturnType<typeof checkout>;
    try { repo = checkout(cwd, !!provider || pending || multi); }
    catch { return; }
    if (["main", "master"].includes(repo.branch)) return;
    const review =
      watch && binding?.url === watch.target.url && binding.branch === repo.branch
        ? watch
        : undefined;
    const deployments = repo.repository ? parkedDeployments(entries, session, repo.repository) : [];
    const watches =
      multi && repo.repository
        ? parkedWatches(entries, repo.repository).filter(
            (w) => w.target.url.toLowerCase() !== review?.target.url.toLowerCase(),
          )
        : [];
    let attention: unknown;
    try {
      attention = provider?.captureAttention(entries, {
        repository: repo.repository, branch: repo.branch, head: repo.head,
        url: binding?.branch === repo.branch ? binding.url : undefined,
      });
    } catch (error) {
      ctx.ui.notify(`PR wake unavailable: ${error}`, "warning");
    }
    if (!attention && !review && !deployments.length && !watches.length) return;
    const task = {
      ...review,
      attention,
      watches,
      deployments,
      ...repo,
      workspace,
      socket,
      server: identity(socket),
      cwd,
      file,
      version: version(file),
      pid: process.pid,
      nonce: randomUUID(),
    };
    mkdirSync(root, { recursive: true, mode: 0o700 });
    const tmp = ticket + "." + task.nonce;
    writeFileSync(tmp, JSON.stringify(task), { flag: "wx", mode: 0o600 });
    renameSync(tmp, ticket);
  });
}
