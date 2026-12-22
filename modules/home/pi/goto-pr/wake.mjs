// One launchd invocation at a time. Never start a model, deliver PR text or
// acknowledge feedback here. The resumed interactive extensions own delivery.
import { receiptDirectory, receipts } from "./deployment.ts";
import { execFile, execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { appendFileSync, existsSync, readFileSync, readdirSync, renameSync, rmSync } from "node:fs";
import { dirname, join, basename } from "node:path";
import { pathToFileURL } from "node:url";
import { checkout, identity, root, version, verifiedHead, matchesPull } from "./park.ts";

export function loadPrs() {
  const agent = dirname(root),
    install = join(agent, "install");
  const release = readFileSync(join(install, "current-version"), "utf8").trim();
  const require = createRequire(import.meta.url);
  const jiti = require(join(install, "releases", release, "node_modules/jiti")).createJiti(
    import.meta.url,
  );
  const pkg = join(agent, "npm/node_modules/pi-prs");
  if (require(join(pkg, "package.json")).version !== "0.7.1")
    throw Error("Check pi-prs watch compatibility before enabling a new version");
  return Object.assign(
    {},
    ...["feedback", "ci", "discovery"].map((n) => jiti(join(pkg, "src", `${n}.ts`))),
  );
}
const pi = {
  exec: (command, args, options) =>
    new Promise((resolve) =>
      execFile(command, args, options, (err, stdout, stderr) =>
        resolve({ code: err?.code ?? (err ? -1 : 0), stdout, stderr }),
      ),
    ),
};
export function fresh(task, feedback, ci) {
  const seen = new Set(task.seen);
  return (
    ci.failures.some((f) => !seen.has(f.id)) ||
    feedback.openFeedback.some(
      (f) => !seen.has(f.id) && (!feedback.viewerLogin || f.author !== feedback.viewerLogin),
    )
  );
}
function deployed(task) {
  if (!task.deployments?.length) return false;
  const dir = receiptDirectory(task.common);
  if (!existsSync(dir)) return false;
  for (const ids of receipts(dir, task.repository).values())
    if (ids.some((id) => task.deployments.includes(id))) return true;
  return false;
}
async function reviewStatus(task, ops) {
  if (!task.target) return "waiting";
  const { ci, feedback } = await ops.observe();
  if (!ci) throw Error("Could not read GitHub checks");
  if (!ci.open) return task.deployments?.length ? "waiting" : "closed";
  if (ci.headRefOid !== task.head) return "head differs";
  if (!feedback) throw Error("Could not read GitHub feedback");
  const feedbackDue = fresh(task, feedback, ci);
  if (!feedbackDue && task.conflictHead === task.head) return "waiting";
  const { matches, conflicting } = await ops.samePR();
  if (!matches) return "PR differs";
  return feedbackDue || conflicting ? "ready" : "waiting";
}
// The saved checkout identifies the conversation, not the head of every PR.
// A closed or unavailable target must not mask another target's findings.
async function sessionStatus(task, ops) {
  const watches = task.watches;
  if (!watches?.length) return reviewStatus(task, ops);
  let status = task.target || task.deployments?.length ? "waiting" : "closed";
  let failure;
  try {
    if (task.target) status = await reviewStatus(task, ops);
    if (status === "ready") return status;
  } catch (error) {
    failure = error;
  }
  for (const watch of watches) {
    try {
      const { binding, target } = watch;
      if (binding && !ops.boundHead(binding, target.url, task.session)) {
        if (status === "closed") status = "waiting";
        continue;
      }
      const { ci, feedback } = await ops.observeWatch(target, binding?.cwd);
      if (!ci) throw Error("Could not read session PR checks");
      if (!ci.open) continue;
      if (status === "closed") status = "waiting";
      if (!feedback) throw Error("Could not read session PR feedback");
      if (feedback.lifecycle !== "open" || !/^[a-f\d]{40}$/i.test(ci.headRefOid)) continue;
      if (!fresh(watch, feedback, ci)) continue;
      if (
        binding &&
        (!(await ops.matchesPull(binding, target.url, ci.headRefOid)) ||
          ops.boundHead(binding, target.url, task.session) !== ci.headRefOid)
      )
        continue;
      return "ready";
    } catch (error) {
      failure = error;
    }
  }
  if (failure) throw failure;
  return status;
}
export async function check(task, ops) {
  if (!ops.unchanged() || !ops.matching()) return "changed";
  if (ops.occupied()) return "busy";
  if (!deployed(task)) {
    const status = await sessionStatus(task, ops);
    if (status !== "ready") return status;
  }
  if (!ops.unchanged() || !ops.matching() || ops.occupied() || !ops.claim()) return "cancelled";
  await ops.launch(task);
  return "launched";
}
function herdr(task, ...args) {
  if (identity(task.socket) !== task.server) throw Error("Herdr server changed");
  const stdout = execFileSync("herdr", args, {
    env: { ...process.env, HERDR_SOCKET_PATH: task.socket },
    encoding: "utf8",
    timeout: 45000,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const response = JSON.parse(stdout);
  if (!response.result) throw Error(response.error?.message || "Missing Herdr result");
  return response.result;
}
export function occupied(task) {
  return herdr(task, "agent", "list").agents.some((a) => {
    const s = a.agent_session;
    return (
      a.cwd === task.cwd ||
      a.foreground_cwd === task.cwd ||
      (a.agent === "pi" && (s?.kind !== "path" || dirname(s.value) === dirname(task.file)))
    );
  });
}
export function launch(task, ready = () => true) {
  const result = herdr(
    task,
    "tab",
    "create",
    "--no-focus",
    "--workspace",
    task.workspace,
    "--cwd",
    task.cwd,
    "--label",
    basename(task.cwd),
  );
  const pane = result.root_pane?.pane_id;
  if (!pane || !ready()) throw Error("Background tab created but target no longer ready");
  herdr(
    task,
    "agent",
    "start",
    `pr-${task.target?.number ?? task.watches?.[0]?.target.number ?? "deploy"}-${task.nonce.slice(0, 8)}`,
    "--kind",
    "pi",
    "--pane",
    pane,
    "--",
    "--session",
    task.file,
  );
  const actual = herdr(task, "agent", "list").agents.find((a) => a.pane_id === pane);
  if (actual?.agent_session?.value !== task.file)
    throw Error("Could not confirm resumed session in Herdr");
}
function operations(path, task, getPrs) {
  const { file, cwd, target, branch } = task;
  const owns = (p) => existsSync(p) && JSON.parse(readFileSync(p, "utf8")).nonce === task.nonce;
  const unchanged = () => version(file) === task.version;
  const matching = () =>
    Object.entries(checkout(cwd, !!task.deployments?.length || !!task.watches?.length)).every(
      ([k, v]) => v === task[k],
    );
  const starting = path + ".starting";
  return {
    unchanged,
    matching,
    occupied: () => occupied(task),
    async observe() {
      const prs = getPrs();
      const ci = (await prs.fetchCiSnapshot(pi, cwd, target)).value;
      const feedback =
        ci?.open && ci.headRefOid === task.head
          ? (await prs.fetchFeedback(pi, cwd, target)).value
          : undefined;
      return { ci, feedback };
    },
    boundHead: verifiedHead,
    matchesPull: (binding, url, head) => matchesPull(pi, binding, url, head),
    async observeWatch(other, worktree = cwd) {
      const prs = getPrs();
      const ci = (await prs.fetchCiSnapshot(pi, worktree, other)).value;
      const feedback = ci?.open ? (await prs.fetchFeedback(pi, worktree, other)).value : undefined;
      return { ci, feedback };
    },
    async samePR() {
      const pr = (await getPrs().discoverPullRequest(pi, cwd, branch)).pullRequest;
      return {
        matches:
          pr?.target.url === target.url && pr.lifecycle === "open" && pr.headRefOid === task.head,
        conflicting: pr?.mergeState === "conflicting",
      };
    },
    claim() {
      if (!owns(path) || existsSync(starting)) return false;
      if (
        execFileSync("git", ["--no-optional-locks", "status", "--porcelain"], {
          cwd,
          timeout: 5000,
        }).length
      )
        return false;
      renameSync(path, starting);
      return owns(starting);
    },
    launch: () =>
      launch(task, () => owns(starting) && unchanged() && matching() && !occupied(task)),
    retire() {
      if (owns(path)) rmSync(path);
    },
  };
}
export async function run() {
  if (!existsSync(root)) return;
  let prs;
  for (const name of readdirSync(root).filter((n) => /^[a-f0-9]{64}\.json$/.test(n))) {
    const path = join(root, name);
    const log = (text) =>
      appendFileSync(
        join(root, "wake.log"),
        `${new Date().toISOString()} ${name.slice(0, 10)} ${text}\n`,
        { mode: 0o600 },
      );
    try {
      const task = JSON.parse(readFileSync(path, "utf8"));
      try {
        process.kill(task.pid, 0);
        continue;
      } catch (e) {
        if (e.code !== "ESRCH") throw e;
      }
      const ops = operations(path, task, () => (prs ??= loadPrs()));
      const status = await check(task, ops);
      if (["closed", "changed"].includes(status)) ops.retire();
      if (status !== "waiting") log(status);
    } catch (error) {
      log(error.message);
    }
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await run();
