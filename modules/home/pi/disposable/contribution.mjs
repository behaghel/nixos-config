// Only the fictional refund launcher opts in. Keep Pi's normal quit and all
// signal-driven teardown paths intact outside this interactive rehearsal.
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const helper = fileURLToPath(new URL('../../../../tests/synthetic_contribution.py', import.meta.url));

async function submit({ python, cwd, base }, patch, approve) {
  const child = spawn(python, ['-I', helper, base], {
    cwd, stdio: ['pipe', 'pipe', 'ignore'], timeout: 120000,
  });
  const done = new Promise(resolve => {
    child.once('error', () => resolve(false));
    child.once('close', code => resolve(code === 0));
  });
  child.stdin.on('error', () => child.kill());
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  try {
    child.stdin.write(JSON.stringify(patch) + '\n');
    const { review } = JSON.parse((await lines.next()).value);
    if (typeof review !== 'string' || !review.includes(patch)) throw Error('Missing host review');
    const accepted = await approve(review);
    child.stdin.end(accepted ? 'true\n' : 'false\n');
    const { commit } = JSON.parse((await lines.next()).value);
    if (!await done || (accepted ? !/^[a-f0-9]{40}$/.test(commit) : commit !== null))
      throw Error('Invalid checkpoint result');
    return commit;
  } finally {
    child.stdin.destroy();
    await done;
  }
}

export async function reviewQuit(ui, read, send) {
  const keep = message => { ui.notify(message); return false; };
  let patch;
  try { patch = await read(); } catch { /* still allow explicit discard */ }
  if (patch === '') return true;
  const choice = await ui.select(patch ? 'Guest changes are not saved.' : 'Cannot review these changes.',
    patch ? ['Continue working', 'Review and submit changes', 'Discard changes']
      : ['Continue working', 'Discard changes']);
  if (choice === 'Discard changes') return true;
  if (!patch || choice !== 'Review and submit changes') return keep('Continuing work.');
  try {
    const commit = await send(patch, async review => {
      const decision = await ui.select(review, ['Reject and revise', 'Accept and sign'], { timeout: 90000 });
      if (decision !== 'Accept and sign') return false;
      if (await read() !== patch) throw Error('Stale changes');
      return true;
    });
    if (!commit) return keep('Returned for revision. Nothing signed.');
    ui.notify(`Verified signature, parent and complete tree: ${commit}\nTemporary clone and key removed. Nothing published.`);
    return true;
  } catch {
    return keep('No verified checkpoint. Review current changes with /changes. Only one refund line may change.');
  }
}

export function installReview(mode, config) {
  const shutdown = mode.shutdown.bind(mode);
  const ui = mode.createExtensionUIContext();
  let reviewing = false;
  // In pinned Pi 1.12 the session_shutdown event is too late to cancel exit.
  mode.shutdown = async options => {
    if (options?.fromSignal) return shutdown(options);
    if (reviewing || mode.isShuttingDown) return;
    const { session } = mode;
    if (session.isStreaming || session.isBashRunning || session.isCompacting ||
        session.isRetrying || session.pendingMessageCount) {
      ui.notify('Stop active work before reviewing changes.', 'warning');
      return;
    }
    reviewing = true;
    try {
      if (await reviewQuit(ui, config.read, (patch, approve) => submit(config, patch, approve)))
        await shutdown(options);
    } finally { reviewing = false; }
  };
}
