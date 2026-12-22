import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Allow } from "./availability.ts";
import { checkout, delegation } from "./park.ts";

type Repo = { repository?: string; branch: string; head: string };
type State = {
  checkoutConflicts?: boolean;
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

// Compatibility for older pins only. Native providers own the entire decision,
// including deferrals: never turn a veto into a second delivery attempt.
export function registerCheckoutConflicts(
  pi: ExtensionAPI,
  allow: Allow,
  local: (cwd: string) => Repo = (cwd) => checkout(cwd, true),
) {
  let owner: ExtensionContext | undefined;
  let state: State | undefined, sent: string | undefined;
  function reset() {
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
    state = next.checkoutConflicts === true ? undefined : next;
    conflict();
  });
  pi.on("agent_settled", event => {
    if (!event.aborted) conflict();
  });
}
