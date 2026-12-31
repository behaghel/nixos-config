// All Restricted pilots review changes before interactive exit. Only the
// fictional refund launcher supplies a verifier for signed checkpoints.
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

export async function reviewQuit(ui, read, send, save, lifecycle = {}) {
  const keep = message => { ui.notify(message); return false; };
  let patch;
  try { patch = await read(); } catch { /* still allow explicit discard */ }
  if (patch === '' && !lifecycle.suspend) return true;
  const action = send ? 'Review and submit changes' : 'Review and export';
  const choices = ['Continue working'];
  if (lifecycle.suspend) choices.push('Suspend and quit');
  const paired = lifecycle.suspend && lifecycle.canKeepPhone?.();
  if (paired) choices.push('Suspend with phone');
  if (patch) choices.push(action);
  const discard = lifecycle.suspend ? 'Discard session and quit' : 'Discard changes';
  choices.push(discard);
  const title = paired
    ? 'Suspend and quit disconnects the phone. Suspend with phone restores access on resume until the original expiry. Other exits remove the saved session.'
    : lifecycle.suspend
      ? 'Suspend saves files and Pi history privately on this Mac. Other exits remove the saved session.'
      : 'Quitting removes the guest workspace.';
  const choice = await ui.select((patch === undefined ? 'Cannot review these changes. ' : '') + title, choices);
  if ((choice === 'Suspend and quit' && lifecycle.suspend) || (choice === 'Suspend with phone' && paired)) {
    try {
      await lifecycle.suspend(choice === 'Suspend with phone');
      ui.notify('Session saved. Resume from the same managed workspace.');
      return true;
    } catch { return keep('Could not save this session. Guest retained; check file types, limits and storage.'); }
  }
  if (choice === discard) {
    try { lifecycle.forget?.(); return true; }
    catch { return keep('Could not remove the saved session. Guest retained.'); }
  }
  if (!patch || choice !== action) return keep('Continuing work.');
  if (!send) {
    ui.notify(`Guest changes against the imported commit:\n${patch}`);
    const confirmation = await ui.select('Save this patch in a private temporary file on the Mac? Nothing will be applied.',
      ['Continue working', 'Save patch and quit']);
    if (confirmation !== 'Save patch and quit') return keep('Continuing work.');
    try {
      if (await read() !== patch) return keep('Changes have moved. Review again before quitting.');
      const path = save(patch);
      try { lifecycle.forget?.(); }
      catch { return keep(`Saved patch: ${path}\nCould not remove the saved session. Guest retained.`); }
      ui.notify(`Saved patch: ${path}\nNothing applied. Remove the file after review.`);
      return true;
    } catch {
      return keep('Could not verify or save the patch. Guest retained.');
    }
  }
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
  const send = config.verifier && ((patch, approve) => submit(config.verifier, patch, approve));
  // In pinned Pi 1.12 the session_shutdown event is too late to cancel exit.
  mode.shutdown = async options => {
    if (options?.fromSignal) return shutdown(options);
    if (config.busy || mode.isShuttingDown) return;
    const { session } = mode;
    if (session.isStreaming || session.isBashRunning || session.isCompacting ||
        session.isRetrying || session.pendingMessageCount) {
      ui.notify('Stop active work before reviewing changes.', 'warning');
      return;
    }
    config.busy = true;
    try {
      if (await reviewQuit(ui, config.read, send, config.save, config)) await shutdown(options);
    } finally { config.busy = false; }
  };
}
