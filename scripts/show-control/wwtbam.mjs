// The flow owns OBS names, cue ordering, and the optional Meet handoff.
import { execFileSync } from 'node:child_process';
import { accessSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { setTimeout as wait } from 'node:timers/promises';
import { background, cameraReady, change, current, media, setImage, showImage, stopTracks, withOBS } from './obs.mjs';

const stage = 'WWTBAM: Soundboard';
export const presenter = 'WWTBAM: Presenter';
export const cards = 'WWTBAM: Cards';
const image = 'WWTBAM Card';
const camera = 'Logitech C930e - No BG';
const meeting = 'Scene CPTO';
const track = sound => `WWTBAM ${sound}`;
const tracks = ['Entrance', 'Transition', 'BG Question', 'BG Answer', 'Final Answer',
  'Correct Answer', 'Wrong Answer', 'The End'].map(track);
export const defaultSeconds = 5;

function check(ok, message) {
  if (!ok) throw Error(message);
}

export function cues({questions, files}) {
  const plan = [{label: 'ENTRANCE', kind: 'open', sound: 'Entrance'}];
  questions.forEach(({slug, correct}, i) => {
    const prefix = `Q${i + 1}/${questions.length} ${slug} · `;
    const [question, crowd, result] = files.slice(i * 3, i * 3 + 3);
    plan.push(
      {label: prefix + 'TRANSITION', sound: 'Transition'},
      {label: prefix + 'QUESTION', sound: 'BG Question', file: question, jump: String(i + 1)},
      {label: prefix + 'VOTE · invite chat', sound: 'BG Answer', file: question},
      {label: prefix + 'CROWD', sound: 'Final Answer', file: crowd},
      {label: prefix + 'RESULT', sound: correct ? 'Correct Answer' : 'Wrong Answer', file: result},
    );
  });
  plan.push({label: 'FAREWELL', sound: 'The End', jump: 'end'},
    {label: 'CLOSE · normal camera', kind: 'close', sound: null});
  return plan;
}

export function controller(obs) {
  async function onStage() {
    check(await current(obs) === stage, 'Not on the empty stage; refusing to reveal.');
  }
  return {
    clock: () => performance.now(), wait,
    stage: () => change(obs, stage),
    music: () => media(obs, track('Entrance'), 'RESTART'),
    background: async () => { await onStage(); background('on'); },
    ready: () => cameraReady(obs, camera),
    reveal: async () => { await onStage(); await change(obs, presenter); },
  };
}

export async function entrance(rig, fade, cue = defaultSeconds * 1000) {
  await rig.stage();
  await rig.music();
  const deadline = rig.clock() + cue;
  await rig.wait(fade + 100);
  await rig.background();
  await rig.wait(Math.max(0, deadline - rig.clock() - 350));
  check(await rig.ready(), 'Camera not ready; check the keyed source before manual reveal.');
  await rig.wait(Math.max(0, deadline - rig.clock()));
  check(await rig.ready(), 'Camera not ready; holding the stage.');
  await rig.reveal();
}

async function closeShow(obs, fade) {
  await change(obs, stage);
  await wait(fade + 150);
  background('off');
  await change(obs, meeting);
  if (process.env.WWTBAM_MEET_CLOSE !== '1') return;
  await wait(fade + 150);
  try {
    check(await current(obs) === meeting && (await obs('GetVirtualCamStatus')).outputActive,
      'Expected Scene CPTO and an active OBS Virtual Camera');
    const helper = fileURLToPath(new URL('./meet-close.py', import.meta.url));
    execFileSync('python3', [helper, 'close'], {stdio: 'inherit', timeout: 15000});
  } catch (error) {
    console.warn(`OBS restored. Check Meet camera and sharing manually: ${error.message}`);
  }
}

export const stopMusic = obs => stopTracks(obs, tracks);

export async function run(obs, cue, fade = 300) {
  await stopMusic(obs);
  if (cue.kind === 'open') return entrance(controller(obs), fade);
  if (cue.kind === 'close') return closeShow(obs, fade);
  if (cue.file) await showImage(obs, cards, image, cue.file);
  else await change(obs, presenter);
  await media(obs, track(cue.sound), 'RESTART');
}

export function actions(fade) {
  return {
    host: () => withOBS(obs => change(obs, presenter)),
    stop: () => withOBS(stopMusic),
    take: (cue, stillRunning) => withOBS(obs => run((...args) => {
      stillRunning();
      return obs(...args);
    }, cue, fade)),
  };
}

async function cardSource(obs) {
  const {sceneItems} = await obs('GetSceneItemList', {sceneName: cards});
  const visible = sceneItems.filter(i => i.sceneItemEnabled);
  check(visible.length === 2 && [presenter, image].every(n => visible.some(i => i.sourceName === n)), 'Check Cards scene sources');
  const source = await obs('GetInputSettings', {inputName: image});
  check(source.inputKind === 'image_source', 'Unexpected Cards input');
  return source.inputSettings.file;
}

export async function prepare(obs, pack) {
  const video = await obs('GetVideoSettings');
  check(video.baseWidth === 1920 && video.baseHeight === 1080, 'Expected 1080p canvas');
  for (const type of ['GetStreamStatus', 'GetRecordStatus', 'GetVirtualCamStatus']) {
    check(!(await obs(type)).outputActive, `Set up offline first: ${type} active`);
  }
  const {scenes} = await obs('GetSceneList');
  if (scenes.some(s => s.sceneName === cards)) {
    const previous = await cardSource(obs);
    if (previous === pack.files[0]) return;
    const state = await obs('GetSourceActive', {sourceName: image});
    check(!state.videoActive && !state.videoShowing, 'Switch away from the card before changing packs');
    await setImage(obs, image, pack.files[0]);
    return;
  }
  check(!(await obs('GetInputList')).inputs.some(i => i.inputName === image), `Name in use: ${image}`);
  await obs('CreateScene', {sceneName: cards});
  const slide = await obs('CreateInput', {sceneName: cards, inputName: image, inputKind: 'image_source',
    inputSettings: {file: pack.files[0], unload: false}, sceneItemEnabled: true});
  const host = await obs('CreateSceneItem', {sceneName: cards, sourceName: presenter, sceneItemEnabled: true});
  for (const [item, x, y, width] of [[slide, 0, 126, 1472], [host, 1472, 126, 448]]) {
    await obs('SetSceneItemTransform', {sceneName: cards, sceneItemId: item.sceneItemId,
      sceneItemTransform: {alignment: 5, positionX: x, positionY: y, scaleX: width / 1920, scaleY: width / 1920}});
  }
}

export async function preflight(obs) {
  for (const [sceneName, required] of [
    [stage, ['WWTBAM Studio', track('Entrance')]],
    [presenter, [stage, 'WWTBAM Studio', camera]],
  ]) {
    const {sceneItems} = await obs('GetSceneItemList', {sceneName});
    const visible = sceneItems.filter(i => i.sceneItemEnabled);
    for (const name of required) {
      check(visible.some(i => i.sourceName === name), `Missing or hidden: ${name} in ${sceneName}`);
    }
    if (sceneName === stage) {
      check(visible.every(i => ['image_source', 'ffmpeg_source'].includes(i.inputKind)),
        'Unexpected source on the empty stage; check Soundboard.');
    }
  }
  const filter = await obs('GetSourceFilter', {sourceName: camera, filterName: 'Chroma Key'});
  check(filter.filterEnabled, 'Enable Chroma Key on the presenter camera.');
  const inputName = track('Entrance');
  accessSync((await obs('GetInputSettings', {inputName})).inputSettings.local_file);
  check(!(await obs('GetInputMute', {inputName})).inputMuted, 'Entrance is muted');
  const fade = await obs('GetCurrentSceneTransition');
  check(fade.transitionKind === 'fade_transition' && fade.transitionDuration > 0, 'Select Fade in OBS Scene Transitions.');
  execFileSync('magick', ['-version']);
  return fade.transitionDuration;
}

export async function verify(obs, pack) {
  const fade = await preflight(obs);
  check(pack.files.includes(await cardSource(obs)), 'Card belongs to another pack. Run prepare offline.');
  const normal = await obs('GetSceneItemList', {sceneName: meeting});
  check(normal.sceneItems.some(i => i.sourceName === 'Logitech C930e - verbatim' && i.sceneItemEnabled), 'Check normal meeting camera');
  const board = await obs('GetSceneItemList', {sceneName: stage});
  for (const inputName of tracks) {
    check(board.sceneItems.some(i => i.sourceName === inputName && i.sceneItemEnabled), `Hidden: ${inputName}`);
    const {inputSettings} = await obs('GetInputSettings', {inputName});
    accessSync(inputSettings.local_file);
    check(inputSettings.restart_on_activate === false, `Disable restart on activation: ${inputName}`);
    check(!(await obs('GetInputMute', {inputName})).inputMuted, `Muted: ${inputName}`);
    const monitor = await obs('GetInputAudioMonitorType', {inputName});
    check(monitor.monitorType === 'OBS_MONITORING_TYPE_MONITOR_AND_OUTPUT', `Check monitoring: ${inputName}`);
  }
  console.log(`${pack.files.length} verified cards · ${tracks.length} monitored tracks · ${fade} ms fade`);
  return fade;
}
