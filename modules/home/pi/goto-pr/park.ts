import type { ExtensionAPI, SessionEntry } from "@earendil-works/pi-coding-agent";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, statSync, realpathSync, mkdirSync, rmSync, writeFileSync, renameSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { dirname, join, sep } from "node:path";
import { outstanding, repository } from "./deployment.ts";

export const root = join(homedir(), ".pi", "agent", "pr-wake");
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
export function checkout(cwd: string, includeOrigin = false) {
  const git = (...args: string[]) =>
    execFileSync("git", ["--no-optional-locks", ...args], {
      cwd,
      encoding: "utf8",
      timeout: 3000,
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  const origin = includeOrigin && git("remote").split("\n").includes("origin")
    ? repository(git("remote", "get-url", "origin")) : undefined;
  return {
    ...(includeOrigin
      ? { repository: origin, common: git("rev-parse", "--path-format=absolute", "--git-common-dir") }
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
      pullRequest?: { target: {url: string}; watching: boolean; lifecycle: string };
    };
    if (state?.source !== "pi-prs" || state.protocol !== 1) return;
    const pr = state.pullRequest;
    binding = pr?.watching && pr.lifecycle === "open"
      ? { url: pr.target.url, branch: state.branch } : undefined;
  });
  pi.on("session_shutdown", (event, ctx) => {
    const { HERDR_ENV, HERDR_SOCKET_PATH: socket, HERDR_WORKSPACE_ID: workspace } = process.env;
    if (!ticket || event.reason !== "quit" || ctx.mode !== "tui" || HERDR_ENV !== "1" ||
        !socket || !workspace || !ctx.isProjectTrusted()) return;
    const file = ctx.sessionManager.getSessionFile();
    if (!file || realpathSync(file) !== file) return;
    const entries = ctx.sessionManager.getBranch();
    if (held(entries)) return;
    const cwd = realpathSync(ctx.cwd);
    let repo: ReturnType<typeof checkout>;
    try { repo = checkout(cwd, true); }
    catch { return; }
    if (["main", "master"].includes(repo.branch)) return;
    const deployments = repo.repository
      ? parkedDeployments(entries, ctx.sessionManager.getSessionId(), repo.repository) : [];
    let attention: unknown;
    try {
      const provider = loadAttention();
      if (!provider) throw Error("Install pi-prs with attention protocol 1");
      attention = provider.captureAttention(entries, {
        repository: repo.repository, branch: repo.branch, head: repo.head,
        url: binding?.branch === repo.branch ? binding.url : undefined,
      });
    } catch (error) {
      ctx.ui.notify(`PR wake unavailable: ${error}`, "warning");
    }
    if (!attention && !deployments.length) return;
    const task = {
      attention, deployments, ...repo, workspace, socket, server: identity(socket),
      cwd, file, version: version(file), pid: process.pid, nonce: randomUUID(),
    };
    mkdirSync(root, { recursive: true, mode: 0o700 });
    const tmp = ticket + "." + task.nonce;
    writeFileSync(tmp, JSON.stringify(task), { flag: "wx", mode: 0o600 });
    renameSync(tmp, ticket);
  });
}
