import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { setTimeout as wait } from 'node:timers/promises';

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

export async function withOBS(fn) {
  const {request, close} = await connect();
  try { return await fn(request); } finally { close(); }
}

export async function current(obs) {
  return (await obs('GetCurrentProgramScene')).currentProgramSceneName;
}

export async function change(obs, sceneName) {
  if (await current(obs) !== sceneName) await obs('SetCurrentProgramScene', {sceneName});
}

export function media(obs, inputName, action) {
  return obs('TriggerMediaInputAction', {inputName, mediaAction: `OBS_WEBSOCKET_MEDIA_INPUT_ACTION_${action}`});
}

export async function stopTracks(obs, tracks) {
  const errors = [];
  for (const name of tracks) {
    try { await media(obs, name, 'STOP'); }
    catch (error) { errors.push(`${name}: ${error.message}`); }
  }
  requireState(!errors.length, errors.join('; '));
}

export function setImage(obs, inputName, file) {
  return obs('SetInputSettings', {inputName, inputSettings: {file}, overlay: true});
}

export async function showImage(obs, scene, inputName, file) {
  const onAir = await current(obs) === scene;
  if (onAir && (await obs('GetInputSettings', {inputName})).inputSettings.file === file) return;
  await setImage(obs, inputName, file);
  if (!onAir) {
    await wait(120); // load before fading in; no stale image
    await change(obs, scene);
  }
}

export function background(mode) {
  const helper = fileURLToPath(new URL('./obs-background.py', import.meta.url));
  execFileSync('python3', [helper, mode], {stdio: 'inherit', timeout: 5000});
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

export async function cameraReady(obs, sourceName) {
  const {imageData} = await obs('GetSourceScreenshot', {
    sourceName, imageFormat: 'png', imageWidth: 320, imageHeight: 180,
  });
  const input = Buffer.from(imageData.split(',')[1], 'base64');
  const alpha = execFileSync('magick', ['png:-', '-alpha', 'extract', '-resize', '64x36!', '-depth', '8', 'gray:-'], {input, timeout: 1500});
  return keyed(alpha);
}
