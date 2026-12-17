// Node 24, Python 3 and ImageMagick. No OBS scene or filter edits.
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { accessSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { setTimeout as wait } from 'node:timers/promises';

export const stage = 'WWTBAM: Soundboard';
export const presenter = 'WWTBAM: Presenter';
const camera = 'Logitech C930e - No BG';
const track = 'WWTBAM Entrance';
const helper = fileURLToPath(new URL('./obs-background.py', import.meta.url));
const config = `${homedir()}/Library/Application Support/obs-studio/plugin_config/obs-websocket/config.json`;

function requireState(ok, message) {
  if (!ok) throw Error(message);
}

// OBS WebSocket v5. One request at a time, no event subscriptions.
export async function connect() {
  const settings = JSON.parse(readFileSync(config, 'utf8'));
  requireState(settings.server_enabled, 'OBS: Tools → WebSocket Server Settings → Enable WebSocket server, then Apply.');
  requireState(settings.auth_required, 'Enable OBS WebSocket authentication first.');
  const socket = new WebSocket(`ws://127.0.0.1:${settings.server_port}`);
  function receive(op) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(Error('OBS timeout')), 3500);
      socket.onerror = socket.onclose = () => {
        clearTimeout(timer);
        reject(Error('OBS connection failed; check server and authentication.'));
      };
      socket.onmessage = ({data}) => {
        clearTimeout(timer);
        try {
          const msg = JSON.parse(data);
          requireState(msg.op === op, 'Unexpected OBS response');
          resolve(msg.d);
        } catch (error) { reject(error); }
      };
    });
  }
  const send = (op, d) => socket.send(JSON.stringify({op, d}));
  try {
    const {authentication} = await receive(0);
    requireState(authentication && settings.server_password, 'Missing OBS authentication');
    const hash = s => createHash('sha256').update(s).digest('base64');
    const secret = hash(settings.server_password + authentication.salt);
    send(1, {rpcVersion: 1, eventSubscriptions: 0, authentication: hash(secret + authentication.challenge)});
    await receive(2);
    let id = 0;
    async function request(requestType, requestData = {}) {
      const requestId = String(++id);
      send(6, {requestId, requestType, requestData});
      const reply = await receive(7);
      requireState(reply.requestId === requestId && reply.requestStatus.result,
        `${requestType}: ${reply.requestStatus.comment ?? 'request failed'}`);
      return reply.responseData;
    }
    return {request, close: () => socket.close()};
  } catch (error) {
    socket.close();
    throw error;
  }
}

// A keyed frame should have transparent sides and a substantial foreground.
export function keyed(alpha) {
  if (alpha.length !== 64 * 36) return false;
  let clear = 0, solid = 0;
  for (const [i, a] of alpha.entries()) {
    const x = i % 64;
    if ((x < 8 || x >= 56) && a < 32) clear++;
    if (x >= 16 && x < 48 && a > 224) solid++;
  }
  return clear > 0.65 * 16 * 36 && solid > 0.1 * 32 * 36;
}

export function background(mode) {
  execFileSync('python3', [helper, mode], {stdio: 'inherit', timeout: 5000});
}

export async function preflight(obs) {
  for (const [sceneName, required] of [
    [stage, ['WWTBAM Studio', track]],
    [presenter, [stage, 'WWTBAM Studio', camera]],
  ]) {
    const {sceneItems} = await obs('GetSceneItemList', {sceneName});
    const visible = sceneItems.filter(i => i.sceneItemEnabled);
    for (const name of required) {
      requireState(visible.some(i => i.sourceName === name), `Missing or hidden: ${name} in ${sceneName}`);
    }
    if (sceneName === stage) {
      requireState(visible.every(i => ['image_source', 'ffmpeg_source'].includes(i.inputKind)),
        'Unexpected source on the empty stage; check Soundboard.');
    }
  }
  const filter = await obs('GetSourceFilter', {sourceName: camera, filterName: 'Chroma Key'});
  requireState(filter.filterEnabled, 'Enable Chroma Key on the presenter camera.');
  const {inputSettings} = await obs('GetInputSettings', {inputName: track});
  accessSync(inputSettings.local_file);
  requireState(!(await obs('GetInputMute', {inputName: track})).inputMuted, 'Entrance is muted');
  const fade = await obs('GetCurrentSceneTransition');
  requireState(fade.transitionKind === 'fade_transition' && fade.transitionDuration > 0,
    'Select Fade in OBS Scene Transitions.');
  execFileSync('magick', ['-version']);
  return fade.transitionDuration;
}

export function controller(obs) {
  const change = sceneName => obs('SetCurrentProgramScene', {sceneName});
  async function onStage() {
    const state = await obs('GetCurrentProgramScene');
    requireState(state.currentProgramSceneName === stage, 'Not on the empty stage; refusing to reveal.');
  }
  return {
    clock: () => performance.now(), wait,
    stage: () => change(stage),
    music: () => obs('TriggerMediaInputAction', {
      inputName: track, mediaAction: 'OBS_WEBSOCKET_MEDIA_INPUT_ACTION_RESTART',
    }),
    background: async () => { await onStage(); background('on'); },
    ready: async () => {
      const {imageData} = await obs('GetSourceScreenshot', {
        sourceName: camera, imageFormat: 'png', imageWidth: 320, imageHeight: 180,
      });
      const input = Buffer.from(imageData.split(',')[1], 'base64');
      const alpha = execFileSync('magick', ['png:-', '-alpha', 'extract', '-resize', '64x36!', '-depth', '8', 'gray:-'], {input, timeout: 1500});
      return keyed(alpha);
    },
    reveal: async () => { await onStage(); await change(presenter); },
  };
}

const defaultSeconds = 5;

export async function entrance(rig, fade, cue = defaultSeconds * 1000) {
  await rig.stage();
  await rig.music();
  const deadline = rig.clock() + cue;
  await rig.wait(fade + 100);
  await rig.background();
  await rig.wait(Math.max(0, deadline - rig.clock() - 350));
  requireState(await rig.ready(), 'Camera not ready; check the keyed source before manual reveal.');
  await rig.wait(Math.max(0, deadline - rig.clock()));
  requireState(await rig.ready(), 'Camera not ready; holding the stage.');
  await rig.reveal();
}

async function main([command, seconds = defaultSeconds]) {
  requireState(['check', 'start', 'reveal'].includes(command), 'Usage: node scripts/wwtbam.mjs check | start [seconds] | reveal');
  const cue = Number(seconds) * 1000;
  requireState(cue >= 2000 && cue <= 60000, 'Cue must be 2–60 seconds');
  const {request, close} = await connect();
  try {
    const rig = controller(request);
    if (command === 'reveal') return await rig.reveal(); // deliberate manual override
    const fade = await preflight(request);
    if (command === 'check') {
      background('check');
      console.log(`OBS preflight passed. Fade: ${fade} ms. No scene or audio changes.`);
    } else {
      await entrance(rig, fade, cue);
      console.log('Presenter on air.');
    }
  } finally { close(); }
}

if (import.meta.main) main(process.argv.slice(2)).catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
