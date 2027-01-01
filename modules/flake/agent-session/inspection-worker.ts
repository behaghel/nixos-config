// Only read-only list inspection is dispatched here. Refreshes, approvals
// and mutations stay in the CLI process.
import { parentPort, workerData } from "node:worker_threads";
import { inspectSession } from "./inspection.ts";
import type { SessionMetadata } from "./types.ts";

for (const record of workerData.records as SessionMetadata[]) {
	parentPort!.postMessage(inspectSession(record, record.defaultBranch, false, workerData.snapshot));
}
