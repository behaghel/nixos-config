import type { ExtensionAPI, SessionEntry } from "@earendil-works/pi-coding-agent";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { statSync, realpathSync, mkdirSync, rmSync, writeFileSync, renameSync } from "node:fs";
import { homedir } from "node:os";
import { join, sep } from "node:path";

import { outstanding, repository } from "./deployment.ts";

export const root = join(homedir(), ".pi", "agent", "pr-wake");
type Target = { url: string; host: string; owner: string; name: string; number: number };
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
  const seen: string[] = [];
  for (const e of entries) {
    if (e.type !== "custom_message") continue;
    const d = e.details as {
      target?: Target;
      feedback?: { id: string }[];
      failures?: { id: string }[];
    };
    if (d?.target?.url !== target.url) continue;
    const items =
      e.customType === "pi-prs-review-feedback"
        ? d.feedback
        : e.customType === "pi-prs-ci-failure"
          ? d.failures
          : undefined;
    for (const item of items ?? []) if (typeof item.id === "string") seen.push(item.id);
  }
  const conflict = entries
    .slice(i + 1)
    .findLast((e) => e.type === "custom_message" && e.customType === "pr-merge-conflict");
  const details =
    conflict?.type === "custom_message"
      ? (conflict.details as { watch: string; head: string })
      : undefined;
  return {
    target,
    seen,
    watch: entry.id,
    conflictHead: details && details.watch === entry.id ? details.head : undefined,
  };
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
  return {
    ...(deployments
      ? {
          repository: repository(git("remote", "get-url", "origin")),
          common: git("rev-parse", "--path-format=absolute", "--git-common-dir"),
        }
      : {}),
    tree: identity(cwd),
    gitDir: identity(git("rev-parse", "--absolute-git-dir")),
    branch: git("symbolic-ref", "--short", "HEAD"),
    head: git("rev-parse", "HEAD"),
  };
}
export function registerWake(pi: ExtensionAPI, held: (entries: readonly SessionEntry[]) => boolean) {
  let ticket: string | undefined;
  let binding: { url: string; branch: string } | undefined;
  pi.on("session_start", (_, ctx) => {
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
    if (held(entries)) return;
    const watch = binding && delegation(entries);
    const pending = ctx.isProjectTrusted() && outstanding(entries, session, true).size > 0;
    if ((!watch && !pending) || realpathSync(file) !== file) return;
    const cwd = realpathSync(ctx.cwd),
      repo = checkout(cwd, pending);
    if (["main", "master"].includes(repo.branch)) return;
    const review =
      watch && binding?.url === watch.target.url && binding.branch === repo.branch
        ? watch
        : undefined;
    const deployments = repo.repository ? parkedDeployments(entries, session, repo.repository) : [];
    if (!review && !deployments.length) return;
    const task = {
      ...review,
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
