import { resolve, join } from 'node:path';
import { background, withOBS } from './show-control/obs.mjs';
import { createRunner } from './show-control/runner.mjs';
import { listen } from './show-control/stream-deck.mjs';
import { readPack } from './show-control/scorecard.mjs';
import { actions, cues, prepare, verify } from './show-control/wwtbam.mjs';

async function main(mode, dir = process.env.WWTBAM_PACK) {
  if (!dir || !['list', 'practice', 'prepare', 'check', 'live'].includes(mode)) {
    throw Error('Usage: node scripts/wwtbam-show.mjs list|practice|prepare|check|live PACK_DIR (or set WWTBAM_PACK)');
  }
  const root = resolve(dir);
  const pack = readPack(root);
  const plan = cues(pack);
  if (mode === 'list') return plan.forEach(c => console.log(c.label, c.sound ?? 'silence'));
  let outputs;
  if (mode === 'practice') {
    console.log('PRACTICE ONLY — no OBS actions.');
  } else {
    const fade = await withOBS(async obs => {
      if (mode === 'prepare') await prepare(obs, pack);
      return verify(obs, pack);
    });
    if (mode === 'prepare') return;
    if (mode === 'check') return background('check');
    console.log('LIVE — controls affect OBS. Checking the camera without switching it.');
    try { background('check'); }
    catch {
      console.warn('Camera check failed. Select OBS Studio in Control Centre and grant Terminal Accessibility. Manual fallback: on the empty stage enable green, inspect the camera, then press P.');
    }
    outputs = actions(fade);
  }
  const shortcuts = plan.map(c => c.jump).filter(key => /^[1-9]$/.test(key));
  listen(join(root, 'Show.streamDeckProfile'), createRunner(plan, outputs), shortcuts);
}

main(...process.argv.slice(2)).catch(error => { console.error(error.message); process.exitCode = 1; });
