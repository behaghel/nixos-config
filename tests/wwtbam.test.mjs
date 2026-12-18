import test from 'node:test';
import assert from 'node:assert/strict';
import { entrance } from '../scripts/show-control/wwtbam.mjs';
import { keyed } from '../scripts/show-control/obs.mjs';

function rehearsal(ready = true) {
  const events = [];
  let now = 0;
  const rig = {
    clock: () => now,
    wait: async ms => { now += ms; },
    stage: async () => events.push('stage'),
    music: async () => events.push('music'),
    background: async () => events.push('green'),
    ready: async () => ready,
    reveal: async () => events.push(['reveal', now]),
  };
  return { rig, events };
}

test('hold the stage through the opening fade; reveal on the music cue', async () => {
  const {rig, events} = rehearsal();
  await entrance(rig, 300);
  assert.deepEqual(events, ['stage', 'music', 'green', ['reveal', 5000]]);
});

test('no automatic reveal on missing key or background error', async () => {
  const {rig, events} = rehearsal(false);
  await assert.rejects(entrance(rig, 300, 3000), /not ready/);
  assert.deepEqual(events, ['stage', 'music', 'green']);
  rig.background = async () => { throw Error('wrong app'); };
  await assert.rejects(entrance(rig, 300, 3000), /wrong app/);
  assert.equal(events.length, 5);
});

test('reject blank, opaque and unkeyed edges', () => {
  const alpha = Buffer.alloc(64 * 36);
  assert.equal(keyed(alpha), false);
  for (let i=0; i<alpha.length; i++) if (i%64 > 20 && i%64 < 44) alpha[i]=255;
  assert.equal(keyed(alpha), true);
  assert.equal(keyed(alpha.fill(255)), false);
});
