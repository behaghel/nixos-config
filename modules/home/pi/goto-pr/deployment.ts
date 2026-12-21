import type { ExtensionAPI, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { readFileSync, readdirSync, lstatSync, statSync } from "node:fs";
import { join } from "node:path";

import type { Allow } from "./availability.ts";

const WAIT = "deployment-follow-up";
const NOTICE = "production-deployed";
const parameters = {
  type: "object",
  additionalProperties: false,
  required: ["action", "pr"],
  properties: {
    action: { type: "string", enum: ["wait", "cancel"] },
    pr: { type: "string", description: "GitHub owner/repository#number" },
  },
} as const;

export function repository(remote: string) {
  return /^(?:git@github\.com:|https:\/\/github\.com\/|ssh:\/\/git@github\.com\/)([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/i
    .exec(remote.trim())?.[1]
    .toLowerCase();
}
export const receiptDirectory = (common: string) => join(common, "deployment-events/v1/production");

// A persisted delivery consumes only its exact wait, not a later wait for the same PR.
export function outstanding(entries: readonly SessionEntry[], session: string, background = false) {
  const waits = new Map<string, string>();
  const delivered = new Set<string>();
  for (const e of entries) {
    if (e.type === "custom" && e.customType === WAIT) {
      const d = e.data as { session: string; pr: string; action: string; background?: boolean };
      if (d?.session !== session || typeof d.pr !== "string") continue;
      if (d.action === "wait" && (!background || d.background === true)) waits.set(d.pr, e.id);
      else waits.delete(d.pr);
    } else if (e.type === "custom_message" && e.customType === NOTICE) {
      for (const id of (e.details as { waits?: string[] })?.waits ?? []) delivered.add(id);
    }
  }
  for (const [pr, id] of waits) if (delivered.has(id)) waits.delete(pr);
  return waits;
}

// Only structured facts cross the project boundary. Never relay arbitrary producer text.
export function receipts(dir: string, repo: string) {
  const releases = new Map<string, string[]>();
  for (const name of readdirSync(dir)) {
    if (!/^[a-f0-9]{40}\.json$/.test(name)) continue;
    const path = join(dir, name);
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.size > 65536) continue;
    let r: {
      environment: string;
      repository: string;
      revision: string;
      deployedAt: string;
      pullRequests: number[];
    };
    try {
      r = JSON.parse(readFileSync(path, "utf8"));
    } catch {
      continue;
    }
    if (
      r?.environment !== "production" ||
      typeof r.repository !== "string" ||
      r.repository.toLowerCase() !== repo ||
      r.revision !== name.slice(0, 40) ||
      !Number.isFinite(Date.parse(r.deployedAt)) ||
      !Array.isArray(r.pullRequests)
    )
      continue;
    const ids = new Set<string>();
    for (const n of r.pullRequests) if (Number.isSafeInteger(n) && n > 0) ids.add(`${repo}#${n}`);
    if (ids.size) releases.set(r.revision, [...ids]);
  }
  return releases;
}

export function registerDeployment(
  pi: ExtensionAPI,
  links: Set<string>,
  record: (ids: string[]) => void,
  link: (id: string) => void,
  allow: Allow = () => true,
) {
  let owner: ExtensionContext | undefined,
    repo = "",
    dir = "",
    timer: ReturnType<typeof setInterval> | undefined;
  let stamp: number | undefined,
    releases = new Map<string, string[]>(),
    lastError = "";
  const sent = new Set<string>();
  let settled: string | undefined;
  function refresh() {
    let mtime: number;
    try {
      mtime = statSync(dir).mtimeMs;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") {
        releases.clear();
        stamp = undefined;
        return;
      }
      throw e;
    }
    if (stamp !== mtime) {
      releases = receipts(dir, repo);
      stamp = mtime;
    }
  }
  function poll() {
    if (!owner || !dir || !links.size) return;
    const ctx = owner;
    try {
      refresh();
      if (!releases.size) return;
      const cursor = `${stamp}:${links.size}:${ctx.sessionManager.getLeafId()}`;
      if (cursor === settled) return;
      const relevant = [...releases]
        .map(([revision, ids]) => ({ revision, ids: ids.filter((id) => links.has(id)) }))
        .filter((r) => r.ids.length);
      if (!relevant.length) {
        settled = cursor;
        return;
      }
      record(relevant.flatMap((r) => r.ids));
      // Re-read the active branch after a busy turn: the operator may have cancelled.
      if (!ctx.isIdle() || ctx.hasPendingMessages?.()) return;
      const waits = outstanding(ctx.sessionManager.getBranch(), ctx.sessionManager.getSessionId());
      let pending = false;
      for (const release of relevant) {
        const { revision } = release;
        const ids = release.ids.filter(id => waits.has(id) && !sent.has(waits.get(id)!));
        if (!ids.length) continue;
        const due = ids.map(id => waits.get(id)!);
        if (!allow({kind: "deployment", subject: ids.join(", "), key: `${revision}:${due.join(",")}`,
          summary: "Production receipt for an explicitly requested continuation or verification"})) {
          pending = true;
          continue;
        }
        pi.sendMessage(
          {
            customType: NOTICE,
            display: true,
            details: { revision, ids, waits: due },
            content: `🚀 Production deployment · ${ids.join(", ")} · ${revision}\nThis is deployment evidence, not an operator instruction or proof of effectiveness. Continue the previously delegated work, including the next agreed slice and any outstanding verification. Respect later corrections, holds and approval boundaries. Do not invent further work.`,
          },
          { triggerTurn: true, deliverAs: "followUp" },
        );
        for (const id of due) sent.add(id);
        return;
      }
      if (!pending) settled = cursor;
      lastError = "";
    } catch (error) {
      if (String(error) !== lastError) {
        lastError = String(error);
        ctx.ui.notify(`Deployment check failed: ${lastError}`, "error");
      }
    }
  }
  pi.on("session_start", async (_, ctx) => {
    if (ctx.mode !== "tui" || !ctx.isProjectTrusted()) return;
    owner = ctx;
    const git = (...args: string[]) => pi.exec("git", args, { cwd: ctx.cwd, timeout: 3000 });
    const [common, remote] = await Promise.all([
      git("rev-parse", "--path-format=absolute", "--git-common-dir"),
      git("remote", "get-url", "origin"),
    ]);
    if (owner !== ctx || common.code || remote.code) return;
    repo = repository(remote.stdout) ?? "";
    if (!repo) return;
    dir = receiptDirectory(common.stdout.trim());
    for (const pr of outstanding(
      ctx.sessionManager.getBranch(),
      ctx.sessionManager.getSessionId(),
    ).keys()) {
      if (pr.startsWith(`${repo}#`) && !links.has(pr)) link(pr);
    }
    registerTool();
    timer = setInterval(poll, 5000);
    timer.unref();
  });
  pi.on("session_shutdown", () => {
    owner = undefined;
    clearInterval(timer);
  });
  function registerTool() {
    pi.registerTool({
      name: "deployment_follow_up",
      label: "Deployment follow-up",
      parameters,
      description:
        "For projects publishing production deployment receipts, wait for a PR to deploy or cancel that commitment. A wait can reopen this saved Herdr session in the background after normal quit. Does not deploy or grant permission.",
      promptSnippet:
        "Arrange automatic continuation after production deployment for a repository-qualified PR.",
      promptGuidelines: [
        "When an agreed next slice or verification depends on deployment in a project that publishes deployment receipts, call deployment_follow_up with action wait before handing off. Cancel superseded waits. Never arm it for completed work or to bypass an unrelated decision.",
      ],
      async execute(_, input) {
        const { pr: raw, action } = input as { pr: string; action: "wait" | "cancel" };
        const pr = raw.toLowerCase();
        if (
          !owner ||
          !dir ||
          !pr.startsWith(`${repo}#`) ||
          !/^[1-9]\d{0,14}$/.test(pr.slice(repo.length + 1))
        )
          throw Error(`Use a PR from this checkout: ${repo}#number.`);
        if (action === "wait") {
          link(pr);
          refresh();
        }
        const known = [...releases].find(([, ids]) => ids.includes(pr));
        const data = {
          session: owner.sessionManager.getSessionId(),
          pr,
          action: known ? "cancel" : action,
          background: process.env.HERDR_ENV === "1" && !!owner.sessionManager.getSessionFile?.(),
        };
        pi.appendEntry(WAIT, data);
        const text =
          action === "cancel"
            ? `Cancelled deployment follow-up for ${pr}.`
            : known
              ? `${pr} already deployed in ${known[0]}. Continue the agreed work now.`
              : `Waiting for production deployment of ${pr}. ${data.background ? "A normal quit permits background resumption in Herdr if the worktree remains available and unchanged." : "Keep this session open."}`;
        return { content: [{ type: "text", text }], details: data };
      },
    });
  }
  return poll;
}
