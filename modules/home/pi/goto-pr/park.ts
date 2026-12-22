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

export type Binding = {
  cwd: string;
  session: string;
  branch: string;
  tree: string;
  gitDir: string;
};
export const boundCheckout = (cwd: string) => checkout(cwd, true, true);

export async function matchesPull(
  pi: Pick<ExtensionAPI, "exec">,
  binding: Binding,
  url: string,
  head: string,
) {
  const result = await pi.exec(
    "gh",
    [
      "pr",
      "view",
      url,
      "--json",
      "number,url,state,headRefOid,headRefName,viewerDidAuthor,isCrossRepository",
    ],
    { cwd: binding.cwd, timeout: 10000 },
  );
  if (result.code !== 0) throw Error(`GitHub PR verification exited ${result.code}`);
  const pr = JSON.parse(result.stdout);
  return (
    pr?.state === "OPEN" &&
    pr.url === url &&
    pr.number === Number(url.split("/").at(-1)) &&
    pr.viewerDidAuthor === true &&
    pr.isCrossRepository === false &&
    pr.headRefName === binding.branch &&
    pr.headRefOid === head
  );
}

// The initial SHA is not a permanent filter: a verified worktree may advance.
export function verifiedHead(
  binding: Binding,
  url: string,
  session: string,
  local = boundCheckout,
) {
  if (
    !binding ||
    !session ||
    session !== binding.session ||
    typeof binding.cwd !== "string" ||
    !binding.cwd.startsWith("/") ||
    /[\p{Cc}\p{Cf}]/u.test(binding.cwd)
  )
    return;
  try {
    const repo = local(binding.cwd);
    if (
      repo.root === binding.cwd &&
      repo.tree === binding.tree &&
      repo.gitDir === binding.gitDir &&
      repo.branch === binding.branch &&
      repo.repository &&
      /^[a-f\d]{40}$/.test(repo.head) &&
      url.toLowerCase().startsWith(`https://github.com/${repo.repository}/pull/`)
    )
      return repo.head;
  } catch {
    /* Missing, detached or replaced checkout: no authorization. */
  }
}

export function delegatedHead(
  entries: readonly SessionEntry[],
  binding: Binding,
  url: string,
  session: string,
  local = boundCheckout,
) {
  const active = sessionWatches(entries).some(
    (row) =>
      row?.babysit === true &&
      typeof row.url === "string" &&
      row.url.toLowerCase() === url.toLowerCase() &&
      row.binding?.cwd === binding.cwd &&
      row.binding.session === binding.session &&
      row.binding.branch === binding.branch &&
      row.binding.tree === binding.tree &&
      row.binding.gitDir === binding.gitDir,
  );
  if (active) return verifiedHead(binding, url, session, local);
}

export function parkedWatches(
  entries: readonly SessionEntry[],
  repo: string,
  session = "",
  local = boundCheckout,
) {
  const watches = new Map<string, { target: Target; seen: string[]; binding?: Binding }>();
  for (const row of sessionWatches(entries)) {
    if (row?.babysit !== true || typeof row.url !== "string") continue;
    const match = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/([1-9]\d{0,14})$/.exec(
      row.url,
    );
    if (!match) continue;
    if (
      row.binding
        ? !verifiedHead(row.binding, row.url, session, local)
        : `${match[1]}/${match[2]}`.toLowerCase() !== repo
    )
      continue;
    const number = Number(match[3]);
    const target = { host: "github.com", owner: match[1], name: match[2], number, url: row.url };
    watches.set(row.url.toLowerCase(), {
      target,
      seen: delivered(entries, target),
      ...(row.binding ? { binding: row.binding } : {}),
    });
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
export function checkout(cwd: string, deployments = false, verifyRoot = false) {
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
    ...(verifyRoot ? { root: realpathSync(git("rev-parse", "--show-toplevel")) } : {}),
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
    const multi =
      ctx.isProjectTrusted() && sessionWatches(entries).some((row) => row?.babysit === true);
    if ((!watch && !pending && !multi) || realpathSync(file) !== file) return;
    const cwd = realpathSync(ctx.cwd),
      repo = checkout(cwd, pending || multi);
    if (["main", "master"].includes(repo.branch)) return;
    const review =
      watch && binding?.url === watch.target.url && binding.branch === repo.branch
        ? watch
        : undefined;
    const deployments = repo.repository ? parkedDeployments(entries, session, repo.repository) : [];
    const watches =
      multi && repo.repository
        ? parkedWatches(entries, repo.repository, session).filter(
            (w) => w.target.url.toLowerCase() !== review?.target.url.toLowerCase(),
          )
        : [];
    if (!review && !deployments.length && !watches.length) return;
    const task = {
      ...review,
      session,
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
