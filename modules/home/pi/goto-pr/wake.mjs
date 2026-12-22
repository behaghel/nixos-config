// One launchd invocation at a time. Never start a model, deliver PR text or
// acknowledge feedback here. The resumed interactive extensions own delivery.
import { receiptDirectory, receipts } from "./deployment.ts";
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, readdirSync, renameSync, rmSync } from "node:fs";
import { dirname, join, basename } from "node:path";
import { pathToFileURL } from "node:url";
import { checkout, identity, loadAttention, root, version } from "./park.ts";

function deployed(task) {
  if (!task.deployments?.length) return false;
  const dir = receiptDirectory(task.common);
  if (!existsSync(dir)) return false;
  for (const ids of receipts(dir, task.repository).values())
    if (ids.some((id) => task.deployments.includes(id))) return true;
  return false;
}

export async function check(task, ops) {
  if (!ops.unchanged() || !ops.matching()) return "changed";
  if (ops.occupied()) return "busy";
  if (!deployed(task)) {
    // Never reinterpret old review data or discard it as a closed PR.
    if (!task.attention) return task.deployments?.length ? "waiting" : "manual resume required";
    const status = await ops.attention(task.attention, task.cwd);
    if (status === "closed" && task.deployments?.length) return "waiting";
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
  const result = herdr(task, "tab", "create", "--no-focus", "--workspace", task.workspace,
    "--cwd", task.cwd, "--label", basename(task.cwd));
  const pane = result.root_pane?.pane_id;
  if (!pane || !ready()) throw Error("Background tab created but target no longer ready");
  herdr(task, "agent", "start", `pr-${task.attention ? "session" : "deploy"}-${task.nonce.slice(0, 8)}`,
    "--kind", "pi", "--pane", pane, "--", "--session", task.file);
  const actual = herdr(task, "agent", "list").agents.find((a) => a.pane_id === pane);
  if (actual?.agent_session?.value !== task.file)
    throw Error("Could not confirm resumed session in Herdr");
}
function operations(path, task) {
  const { file, cwd } = task;
  const owns = (p) => existsSync(p) && JSON.parse(readFileSync(p, "utf8")).nonce === task.nonce;
  const unchanged = () => version(file) === task.version;
  const matching = () => Object.entries(checkout(cwd, !!task.common)).every(([k, v]) => v === task[k]);
  const starting = path + ".starting";
  return {
    unchanged,
    matching,
    occupied: () => occupied(task),
    attention: (ticket, dir) => loadAttention()?.checkAttention(ticket, dir) ?? "retry",
    claim() {
      if (!owns(path) || existsSync(starting)) return false;
      if (execFileSync("git", ["--no-optional-locks", "status", "--porcelain"], {cwd, timeout:5000}).length)
        return false;
      renameSync(path, starting);
      return owns(starting);
    },
    launch: () => launch(task, () => owns(starting) && unchanged() && matching() && !occupied(task)),
    retire() {
      if (owns(path)) rmSync(path);
    },
  };
}
export async function run() {
  if (!existsSync(root)) return;
  for (const name of readdirSync(root).filter((n) => /^[a-f0-9]{64}\.json$/.test(n))) {
    const path = join(root, name);
    const log = (text) => appendFileSync(join(root, "wake.log"),
      `${new Date().toISOString()} ${name.slice(0, 10)} ${text}\n`, {mode:0o600});
    try {
      const task = JSON.parse(readFileSync(path, "utf8"));
      try {
        process.kill(task.pid, 0);
        continue;
      } catch (e) {
        if (e.code !== "ESRCH") throw e;
      }
      const ops = operations(path, task);
      const status = await check(task, ops);
      if (["closed", "changed"].includes(status)) ops.retire();
      if (status !== "waiting") log(status);
    } catch (error) {
      log(error.message);
    }
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await run();
