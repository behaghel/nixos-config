import test from 'node:test';
import assert from 'node:assert/strict';
import { cues, run, stopMusic, cards, presenter, prepare } from '../scripts/show-control/wwtbam.mjs';
import { readPack } from '../scripts/show-control/scorecard.mjs';
import { guard, nextIndex, createRunner } from '../scripts/show-control/runner.mjs';

const questions = [true, false].map((correct, i) => ({slug: `q${i}`, correct}));
const files = ['a', 'b', 'c', 'd', 'e', 'f'];
const plan = cues({questions, files});

test('one transition, four manual beats per question and a separate send-off', () => {
  assert.deepEqual(plan.map(c => c.sound), [
    'Entrance', 'Transition', 'BG Question', 'BG Answer', 'Final Answer',
    'Correct Answer', 'Transition', 'BG Question', 'BG Answer',
    'Final Answer', 'Wrong Answer', 'The End', null,
  ]);
  assert.deepEqual(plan.filter(c => c.file).map(c => c.file), ['a','a','b','c','d','d','e','f']);
});

function fake(scene = presenter) {
  const calls = [];
  const obs = async (type, data) => {
    calls.push({type, ...data});
    if (type === 'GetCurrentProgramScene') return {currentProgramSceneName: scene};
    if (type === 'GetInputSettings') return {inputSettings:{file:'a'}};
  };
  return {obs, calls};
}

test('select explicit card before taking the scene, stop previous tracks first', async () => {
  const {obs,calls} = fake();
  await run(obs, plan[2]);
  const writes = calls.filter(c => c.type.startsWith('Set'));
  assert.equal(writes[0].inputSettings.file, 'a');
  assert.equal(writes[1].sceneName, cards);
  const actions = calls.filter(c => c.mediaAction);
  assert.equal(actions.filter(c => c.mediaAction.endsWith('STOP')).length, 8);
  assert.equal(actions.at(-1).inputName, 'WWTBAM BG Question');
});

test('vote keeps the same image on air, no scene transition', async () => {
  const {obs,calls} = fake(cards);
  await run(obs, plan[3]);
  assert.ok(!calls.some(c => c.type.startsWith('Set')));
});

test('silence tries every soundtrack even when one is missing', async () => {
  const stopped = [];
  await assert.rejects(stopMusic(async (_, {inputName}) => {
    stopped.push(inputName);
    if (stopped.length === 2) throw Error('missing');
  }), /missing/);
  assert.equal(new Set(stopped).size, 8);
});

test('guard rejects double presses and busy requests without advancing', async () => {
  let now = 0;
  const calls = [];
  const send = guard(async key => calls.push(key), () => now);
  const first = send('next');
  await send('next');
  await first;
  now = 100;
  await send('next');
  now = 1000;
  await send('next');
  assert.deepEqual(calls, ['next','next']);
});

test('38 cues from entrance to close; every question can be recovered directly', () => {
  const all = cues({
    questions: Array.from({length: 7}, (_, i) => ({slug: `mock-${i}`, correct: i % 2 === 0})),
    files: Array.from({length: 21}, (_, i) => `image-${i}`),
  });
  assert.equal(all.length, 38);
  for (let q = 1; q <= 7; q++) {
    const index = nextIndex(all, -1, String(q));
    assert.equal(all[index].file, `image-${3 * (q - 1)}`);
    assert.equal(all[nextIndex(all, index, 'back')].sound, 'Transition');
    assert.equal(all[nextIndex(all, index, 'next')].sound, 'BG Answer');
    assert.equal(all[nextIndex(all, index, 'replay')].file, all[index].file);
  }
  assert.equal(all[nextIndex(all, 1, 'end')].sound, 'The End');
  assert.equal(all.at(-1).sound, null);
});

test('a failed card update must not trigger the answer sound', async () => {
  const {obs,calls} = fake(cards);
  await assert.rejects(run(async (type, data) => {
    if (type === 'SetInputSettings') throw Error('unavailable');
    return obs(type, data);
  }, plan[5]), /unavailable/);
  assert.ok(!calls.some(c => c.mediaAction?.endsWith('RESTART')));
});

test('back from ready never starts the show; back from entrance never replays it', () => {
  assert.equal(nextIndex(plan, -1, 'back'), -1);
  assert.equal(nextIndex(plan, 0, 'back'), -1);
});

test('a different flow can use the runner without OBS, question arithmetic or the Deck', async () => {
  const steps = [{label:'welcome'}, {label:'talk', jump:'1'}, {label:'bye', jump:'end'}];
  const taken = [];
  let now = 0;
  const send = createRunner(steps, {take: async cue => taken.push(cue.label)}, () => {}, () => now);
  await send('1');
  now += 1000;
  await send('end');
  assert.deepEqual(taken, ['talk', 'bye']);
});

test('numeric and finale shortcuts follow their cues even if the flow changes', () => {
  const longer = [{label:'intro'}, ...plan];
  assert.equal(nextIndex(longer, -1, '2'), 8);
  assert.equal(nextIndex(longer, -1, '3'), -1);
  assert.equal(nextIndex(longer, -1, 'end'), longer.length - 2);
});

test('offline rollover loads the new opening card without rebuilding the scene', async () => {
  const writes = [];
  const obs = async (type, data) => {
    if (type === 'GetSceneList') return {scenes:[{sceneName:cards}]};
    if (type === 'GetVideoSettings') return {baseWidth:1920,baseHeight:1080};
    if (type === 'GetSceneItemList') return {sceneItems:[presenter, 'WWTBAM Card'].map(sourceName => ({sourceName,sceneItemEnabled:true}))};
    if (type === 'GetInputSettings') return {inputKind:'image_source',inputSettings:{file:'last-year.png'}};
    if (type === 'GetSourceActive') return {videoActive:false,videoShowing:false};
    if (type.endsWith('Status')) return {outputActive:false};
    writes.push({type,...data});
  };
  await prepare(obs, {files:['new-year.png']});
  assert.deepEqual(writes.map(w => w.type), ['SetInputSettings']);
  assert.equal(writes[0].inputSettings.file, 'new-year.png');
  await assert.rejects(prepare((t,d) => t === 'GetVirtualCamStatus' ? {outputActive:true} : obs(t,d), {files:['other.png']}), /offline/);
  assert.equal(writes.length, 1);
});

test('an incomplete pack fails before OBS is contacted', () => {
  assert.throws(() => readPack('/nonexistent/wwtbam'), /ENOENT/);
});
