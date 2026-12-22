import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { registerWake } from "./park.ts";
import { held, registerAvailability } from "./availability.ts";
import { registerCheckoutConflicts } from "./babysit.ts";
import { registerDeployment } from "./deployment.ts";

// One local navigation record per Pi session, never keyed by branch or pane.
// Herdr supplies live pane identities at lookup time. No transcript scans.
type RecordData = {
  name: string;
  links: string[];
  current?: string;
  status?: string;
  deployed?: string[];
};
type Agent = { agent: string; pane_id: string; agent_session?: { kind: string; value: string } };
type Target = { host: string; owner: string; name: string; number: number };
type State = {
  protocol: number;
  source: string;
  health: string;
  pullRequest?: {
    target: Target;
    watching: boolean;
    lifecycle: string;
    ci?: { state: string };
    unresolvedThreadCount: number;
  };
};
const qualified = /^(?:[\w.-]+\/)?[\w.-]+\/[\w.-]+#[1-9]\d*$/;
const clean = (s: string) => s.replace(/[\p{Cc}\p{Cf}]/gu, "").slice(0, 120);
function key(t?: Target) {
  if (!t?.host || !t.owner || !t.name || !Number.isSafeInteger(t.number)) return;
  const id =
    `${t.host === "github.com" ? "" : t.host + "/"}${t.owner}/${t.name}#${t.number}`.toLowerCase();
  if (qualified.test(id)) return id;
}

export default function gotoPr(pi: ExtensionAPI) {
  registerWake(pi, held);
  const navigation = install(
    pi,
    join(process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent"), "goto-pr"),
    process.env.HERDR_ENV === "1",
  );
  const allow = registerAvailability(pi);
  registerDeployment(pi, navigation.links, navigation.record, navigation.link, allow);
  registerCheckoutConflicts(pi, allow);
  pi.events.on("pi-prs:created", raw => {
    const id = key(raw as Target);
    if (id) navigation.link(id);
  });
}

export function install(pi: ExtensionAPI, dir: string, inside: boolean) {
  const path = (file: string) => join(dir, createHash("sha256").update(file).digest("hex") + ".json");
  function read(file: string): RecordData | undefined {
    try {
      return JSON.parse(readFileSync(path(file), "utf8"));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    }
  }
  let ctx: ExtensionContext | undefined;
  let file: string | undefined;
  const links = new Set<string>();
  const deployed = new Set<string>();
  let current: string | undefined, status: string | undefined, last: string | undefined;
  function save() {
    if (!ctx || !file || !links.size) return false;
    const name = clean(ctx.sessionManager.getSessionName() || basename(ctx.cwd));
    const json = JSON.stringify({ name, links: [...links], current, status, deployed: [...deployed] });
    if (json === last) return true;
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const dest = path(file),
        temp = dest + "." + randomUUID();
      writeFileSync(temp, json, { mode: 0o600, flag: "wx" });
      renameSync(temp, dest);
      last = json;
      return true;
    } catch (e) {
      ctx.ui.notify(`Cannot save PR links: ${e}`, "error");
      return false;
    }
  }
  pi.on("session_start", (_, context) => {
    if (context.mode !== "tui") return;
    ctx = context;
    file = ctx.sessionManager.getSessionFile();
    if (!file) return;
    const previous = read(file);
    for (const id of previous?.links ?? []) links.add(id);
    for (const id of previous?.deployed ?? []) deployed.add(id);
    // Import explicit watches from before installation, not arbitrary PR mentions.
    for (const entry of ctx.sessionManager.getBranch()) {
      if (entry.type !== "custom" || entry.customType !== "pi-prs-watch-state") continue;
      const data = entry.data as { version: number; target?: Target };
      const id = data?.version === 1 && key(data.target);
      if (id) links.add(id);
    }
    save();
  });
  pi.on("session_info_changed", () => {
    save();
  });
  pi.on("session_shutdown", () => {
    ctx = undefined;
  });
  pi.events.on("pi-prs:state", (raw) => {
    const event = raw as State;
    if (!ctx || event?.source !== "pi-prs" || event.protocol !== 1) return;
    const pr = event.pullRequest;
    current = key(pr?.target);
    status = undefined;
    if (current && pr) {
      links.add(current);
      status =
        event.health !== "ok"
          ? "stale"
          : [
              pr.watching ? "watching" : pr.lifecycle,
              pr.ci && `CI ${pr.ci.state}`,
              pr.unresolvedThreadCount && `${pr.unresolvedThreadCount} unresolved`,
            ]
              .filter(Boolean)
              .join(" · ");
    }
    ctx.ui.setStatus("goto-pr", pr && status ? `#${pr.target.number} · ${clean(status)}` : undefined);
    save();
  });

  async function herdr(...args: string[]) {
    const result = await pi.exec("herdr", ["agent", ...args], { timeout: 3000 });
    if (result.code !== 0)
      throw new Error(result.stderr.trim() || `herdr agent ${args[0]} exited ${result.code}`);
    return result.stdout;
  }
  async function rows() {
    const agents: Agent[] = JSON.parse(await herdr("list")).result.agents;
    return agents.flatMap((a) => {
      if (a.agent !== "pi" || a.agent_session?.kind !== "path") return [];
      const session = a.agent_session.value,
        pane = a.pane_id;
      const data = read(session);
      if (!data) return [];
      return data.links
        .filter((id) => qualified.test(id))
        .map((id) => {
          const detail = data.deployed?.includes(id)
            ? "deployed"
            : id === data.current
              ? clean(data.status || "current")
              : "linked";
          const label = `${id}  ·  ${clean(data.name)}  ·  ${detail}  ·  ${pane}`;
          return { id, label, session, pane };
        });
    });
  }
  pi.registerCommand("goto-pr", {
    description:
      "Focus a live Herdr Pi pane: [number | owner/repo#123 | search]. Associate another PR: link owner/repo#123",
    async getArgumentCompletions(prefix) {
      if (!inside || prefix.startsWith("link ")) return null;
      try {
        const hits = (await rows()).filter((r) =>
          r.label.toLowerCase().includes(prefix.trim().toLowerCase()),
        );
        return hits.length ? hits.map((r) => ({ value: r.id, label: r.label })) : null;
      } catch {
        return null;
      } // The command reports Herdr errors, not every keystroke.
    },
    async handler(args, context) {
      const ui = context.ui;
      if (!inside || context.mode !== "tui")
        return ui.notify("Use /goto-pr in a Herdr Pi pane.", "warning");
      const q = args.trim().toLowerCase();
      if (/^link(?:\s|$)/.test(q)) {
        const id = q.slice(4).trim();
        if (!qualified.test(id) || !file)
          return ui.notify("Use /goto-pr link owner/repo#123 in a saved session.", "warning");
        links.add(id);
        if (save()) ui.notify(`Linked ${id} for navigation only.`, "info");
        return;
      }
      try {
        const number = /^#?(\d+)$/.exec(q)?.[1];
        const exact = number || qualified.test(q);
        const hits = (await rows()).filter((r) =>
          number ? r.id.endsWith("#" + number) : exact ? r.id === q : r.label.toLowerCase().includes(q),
        );
        if (!hits.length)
          return ui.notify(
            "No matching live Pi pane. /reload the target session or use /goto-pr link owner/repo#123 there.",
            "warning",
          );
        const choice =
          exact && hits.length === 1
            ? hits[0].label
            : await ui.select(
                "Go to PR · live Pi sessions",
                hits.map((r) => r.label),
              );
        const hit = hits.find((r) => r.label === choice);
        if (!hit) return;
        const valid = (await rows()).some(
          (r) => r.pane === hit.pane && r.session === hit.session && r.id === hit.id,
        );
        if (!valid) return ui.notify("The target session changed. Run /goto-pr again.", "warning");
        await herdr("focus", hit.pane);
      } catch (e) {
        ui.notify(`Cannot navigate: ${e}`, "error");
      }
    },
  });
  return {
    links,
    link(id: string) {
      links.add(id);
      save();
    },
    record(ids: string[]) {
      const before = deployed.size;
      for (const id of ids) deployed.add(id);
      if (before !== deployed.size) save();
    },
  };
}
