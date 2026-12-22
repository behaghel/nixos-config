import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { held, type Allow } from "./availability.ts";
import { checkout, delegation } from "./park.ts";

// Observe direct creation only. Never interpret shell fragments, PR mentions or footer discovery as delegation.
const create = /^\s*(?:devenv\s+(?:-q\s+|--quiet\s+)?shell\s+--\s+)?gh\s+pr\s+create(?:\s|$)/;
const query = `query($owner:String!,$name:String!,$branch:String!){
  repository(owner:$owner,name:$name){pullRequests(states:OPEN,headRefName:$branch,first:2){
    nodes{url headRefOid viewerDidAuthor isCrossRepository}
  }}
}`;
type Repo = { repository?: string; branch: string; head: string };
type Pull = {
  url: string;
  headRefOid: string;
  viewerDidAuthor: boolean;
  isCrossRepository: boolean;
};
type Attempt = { repo: Repo; watch?: string; session: string };
type State = {
  additive?: boolean;
  protocol: number;
  source: string;
  health: string;
  branch: string;
  pullRequest?: {
    target: { url: string };
    lifecycle: string;
    watching: boolean;
    headRefOid: string;
    mergeState: string;
  };
};

export function registerBabysitting(
  pi: ExtensionAPI,
  link: (id: string) => void,
  local: (cwd: string) => Repo = (cwd) => checkout(cwd, true),
  allow: Allow = () => true,
) {
  let owner: ExtensionContext | undefined, pending: (Attempt & { url: string }) | undefined;
  let state: State | undefined, sent: string | undefined;
  const attempts = new Map<string, Attempt>();
  function reset() {
    attempts.clear();
    pending = undefined;
    state = undefined;
    sent = undefined;
    owner = undefined;
  }
  function start(_: unknown, ctx: ExtensionContext) {
    reset();
    if (ctx.mode === "tui" && ctx.isProjectTrusted()) owner = ctx;
  }
  pi.on("session_start", start);
  pi.on("session_tree", start);
  pi.on("session_shutdown", reset);
  const watch = (ctx: ExtensionContext) =>
    ctx.sessionManager
      .getBranch()
      .findLast((e) => e.type === "custom" && e.customType === "pi-prs-watch-state");
  async function open(ctx: ExtensionContext, repo: Repo): Promise<Pull[]> {
    if (!repo.repository) throw Error("No GitHub origin");
    // Native /pr discovery can prefer upstream over origin; never hand it an ambiguous checkout.
    const remotes = await pi.exec("git", ["remote"], { cwd: ctx.cwd, timeout: 3000 });
    if (remotes.code !== 0 || remotes.stdout.trim() !== "origin")
      throw Error("automatic watch requires a single origin remote");
    const [org, name] = repo.repository.split("/");
    const result = await pi.exec(
      "gh",
      [
        "api",
        "graphql",
        "--hostname",
        "github.com",
        "-f",
        `query=${query}`,
        "-f",
        `owner=${org}`,
        "-f",
        `name=${name}`,
        "-f",
        `branch=${repo.branch}`,
      ],
      { cwd: ctx.cwd, timeout: 10000 },
    );
    if (result.code !== 0) throw Error(`GitHub PR check exited ${result.code}`);
    const data = JSON.parse(result.stdout);
    const nodes = data.data?.repository?.pullRequests?.nodes;
    if (data.errors || !Array.isArray(nodes)) throw Error("No reliable GitHub branch result");
    return nodes;
  }
  const warn = (ctx: ExtensionContext, reason: unknown) =>
    ctx.ui.notify(
      `Automatic babysitting unavailable: ${reason}. Verify the PR and revision before starting a watch.`,
      "warning",
    );
  pi.on("before_agent_start", (event, ctx) => {
    if (owner && ctx.isProjectTrusted())
      return {
        systemPrompt:
          event.systemPrompt +
          "\nWhen creating a GitHub PR in this worktree, use a standalone gh pr create command (optionally prefixed with devenv -q shell --), leaving its URL on its own line. Pi verifies creation and requests babysitting at turn end. Do not claim a watch until confirmed. Respect manual opt-outs and register any agreed deployment follow-up separately.",
      };
  });
  pi.on("tool_call", async (event, ctx) => {
    if (!owner || !ctx.isProjectTrusted() || event.toolName !== "bash") return;
    const command = event.input.command;
    if (typeof command !== "string" || !create.test(command)) return;
    try {
      const repo = local(ctx.cwd),
        current = watch(ctx),
        active = owner;
      if (!repo.repository || ["master", "main"].includes(repo.branch)) return;
      if (state?.additive !== true && current?.type === "custom" && (current.data as { target?: unknown })?.target)
        return warn(ctx, "another watch is active");
      const attempt = { repo, watch: current?.id, session: ctx.sessionManager.getSessionId() };
      if ((await open(ctx, repo)).length) return warn(ctx, "this branch already has an open PR");
      if (owner === active) attempts.set(event.toolCallId, attempt);
    } catch (error) {
      warn(ctx, error);
    }
  });
  pi.on("tool_result", (event, ctx) => {
    const attempt = attempts.get(event.toolCallId);
    attempts.delete(event.toolCallId);
    if (!attempt || event.isError || event.toolName !== "bash") return;
    const urls = event.content.flatMap((c) =>
      c.type === "text"
        ? c.text
            .split(/\r?\n/)
            .map((line) => line.trim())
            .filter((line) =>
              /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/[1-9]\d{0,14}$/.test(line),
            )
        : [],
    );
    if (urls.length !== 1) return warn(ctx, "expected one creation URL");
    pending = { ...attempt, url: urls[0] };
  });
  function conflict() {
    const ctx = owner,
      pr = state?.pullRequest;
    if (
      !ctx?.isProjectTrusted() ||
      !ctx.isIdle() ||
      ctx.hasPendingMessages?.() ||
      state?.health !== "ok" ||
      !pr?.watching ||
      pr.lifecycle !== "open" ||
      pr.mergeState !== "conflicting" ||
      !/^[a-f0-9]{40}$/.test(pr.headRefOid)
    )
      return;
    const active = delegation(ctx.sessionManager.getBranch());
    if (!active || active.target.url !== pr.target.url || active.conflictHead === pr.headRefOid)
      return;
    const token = `${active.watch}:${pr.headRefOid}`;
    if (sent === token) return;
    const { owner: org, name, number } = active.target;
    const id = `${org}/${name}#${number}`;
    if (!allow({kind: "conflict", subject: id, key: token, branch: state.branch, head: pr.headRefOid})) return;
    try {
      const repo = local(ctx.cwd);
      if (
        repo.repository !== `${org}/${name}`.toLowerCase() ||
        repo.branch !== state.branch ||
        repo.head !== pr.headRefOid
      )
        return;
      pi.sendMessage(
        {
          customType: "pr-merge-conflict",
          display: true,
          details: { watch: active.watch, head: repo.head },
          content: `Merge conflict · ${id} · ${repo.head}\nGitHub reported a conflict, not a new instruction. Verify the current open PR, head and base before acting. Within the existing delegation, integrate the latest target into the PR branch, preserve concurrent and unrelated work, resolve unambiguous conflicts, rerun affected checks and push per repository rules. Escalate consequential choices or blockers. Respect holds and opt-outs. Never merge or close the PR, force-push, or deploy.`,
        },
        { deliverAs: "followUp", triggerTurn: true },
      );
      sent = token;
    } catch (error) {
      ctx.ui.notify(`PR conflict check failed: ${error}`, "warning");
    }
  }
  pi.events.on("pi-prs:state", (raw) => {
    const next = raw as State;
    if (next?.source !== "pi-prs" || next.protocol !== 1) return;
    state = next;
    conflict();
  });
  pi.on("agent_settled", async (event, ctx) => {
    const attempt = pending,
      active = owner;
    pending = undefined;
    attempts.clear();
    if (!active || event.aborted || !ctx.isProjectTrusted()) return;
    if (!attempt) return conflict();
    try {
      const { repo, url } = attempt;
      const pulls = await open(ctx, repo),
        pr = pulls[0];
      if (
        owner !== active ||
        !ctx.isProjectTrusted() ||
        ctx.sessionManager.getSessionId() !== attempt.session ||
        watch(ctx)?.id !== attempt.watch
      )
        return;
      const current = local(ctx.cwd);
      if (
        pulls.length !== 1 ||
        pr.viewerDidAuthor !== true ||
        pr.isCrossRepository !== false ||
        pr.url !== url ||
        !/^[a-f0-9]{40}$/.test(repo.head) ||
        pr.headRefOid !== repo.head ||
        current.head !== repo.head ||
        current.branch !== repo.branch ||
        current.repository !== repo.repository ||
        !url.toLowerCase().startsWith(`https://github.com/${repo.repository}/pull/`)
      )
        return warn(ctx, "creation does not match the current checkout");
      link(`${repo.repository}#${url.split("/").at(-1)}`);
      if (held(ctx.sessionManager.getBranch()))
        return warn(ctx, "automatic follow-ups are held; watch manually when ready");
      if (!pi.getCommands().some((c) => c.name === "pr" && c.source === "extension"))
        return warn(ctx, "pi-prs is not loaded");
      // Pi dispatches extension commands only at idle with expansion enabled, never as queued text.
      // Native discovery runs again. Never retry a refused target as a bare watch.
      pi.sendUserMessage(`/pr watch --babysit ${url}/commits/${repo.head}`, { expandPromptTemplates: true });
    } catch (error) {
      warn(ctx, error);
    }
  });
}
