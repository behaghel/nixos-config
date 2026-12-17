// Standalone entrance rehearsal; no scorecard or Stream Deck required.
import { background, withOBS } from './show-control/obs.mjs';
import { controller, defaultSeconds, entrance, preflight } from './show-control/wwtbam.mjs';

async function main(command, seconds = defaultSeconds) {
  if (!['check', 'start', 'reveal'].includes(command)) {
    throw Error('Usage: node scripts/wwtbam.mjs check | start [seconds] | reveal');
  }
  const cue = Number(seconds) * 1000;
  if (!(cue >= 2000 && cue <= 60000)) throw Error('Cue must be 2–60 seconds');
  await withOBS(async obs => {
    const rig = controller(obs);
    if (command === 'reveal') return rig.reveal();
    const fade = await preflight(obs);
    if (command === 'check') {
      background('check');
      console.log(`OBS preflight passed. Fade: ${fade} ms. No scene or audio changes.`);
    } else {
      await entrance(rig, fade, cue);
      console.log('Presenter on air.');
    }
  });
}

main(...process.argv.slice(2)).catch(error => { console.error(error.message); process.exitCode = 1; });
