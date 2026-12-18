// A flow supplies ordered cues with labels and optional jump keys. The runner
// owns the cursor; only a successful cue advances it. No hardware in practice.
export function nextIndex(plan, index, key) {
  if (key === 'next') return index + 1;
  if (key === 'back') return Math.max(-1, index - 1);
  if (key === 'replay') return index;
  return plan.findIndex(cue => cue.jump === key);
}

export function guard(send, clock = () => performance.now()) {
  let busy = false, after = -Infinity;
  return async key => {
    if (busy || clock() < after) return false;
    busy = true;
    try { await send(key); return true; }
    finally { busy = false; after = clock() + 550; }
  };
}

export function createRunner(plan, actions = {}, log = console.log, clock) {
  let index = -1;
  let generation = 0;
  const status = () => log(`NOW ${plan[index]?.label ?? 'READY'}    →    NEXT ${plan[index + 1]?.label ?? 'finished'}`);
  const send = guard(async key => {
    const started = generation;
    function stillRunning() {
      if (started !== generation) throw Error('Interrupted by silence');
    }
    if (key === 'host') {
      await actions.host?.();
      stillRunning();
      if (index < 0) index = 0;
      log('Presenter override; replay to restore the current cue.');
    } else {
      const target = nextIndex(plan, index, key);
      const cue = plan[target];
      if (!cue) throw Error('No cue here.');
      log(`Taking ${cue.label} …`);
      await actions.take?.(cue, stillRunning);
      stillRunning();
      index = target;
    }
    status();
  }, clock);
  status();
  return async key => {
    try {
      // Emergency silence bypasses both the debounce and a running cue.
      if (key === 'stop') {
        generation++;
        await actions.stop?.();
        log('Music stopped.');
        status();
      } else if (!await send(key)) log('Ignored rapid press.');
    } catch (error) {
      log(`HOLD: ${error.message}`);
      status();
    }
  };
}
