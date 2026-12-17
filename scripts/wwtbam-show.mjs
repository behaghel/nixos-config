// Local live-show runner. No slide contents or credentials leave this Mac.
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { accessSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'node:http';
import { emitKeypressEvents } from 'node:readline';
import { setTimeout as wait } from 'node:timers/promises';
import { background, connect, controller, entrance, preflight, presenter, stage } from './wwtbam.mjs';

export const cards = 'WWTBAM: Cards';
const image = 'WWTBAM Card';
const meeting = 'Scene CPTO';
const sounds = ['Entrance', 'Transition', 'BG Question', 'BG Answer', 'Final Answer',
  'Correct Answer', 'Wrong Answer', 'The End'];
const root = process.env.WWTBAM_PACK || join(homedir(), 'Downloads', 'Hey-Veriff-2026');

function check(ok, message) {
  if (!ok) throw Error(message);
}

export function readPack(dir) {
  const hashes = new Map(readFileSync(join(dir, 'SHA256SUMS.txt'), 'utf8').trim().split(/\r?\n/)
    .map(line => [line.slice(66), line.slice(0, 64)]));
  function verified(name) {
    const bytes = readFileSync(join(dir, name));
    check(createHash('sha256').update(bytes).digest('hex') === hashes.get(name), `Checksum mismatch: ${name}`);
    return bytes;
  }
  const {questions, files, thresholdPercent} = JSON.parse(verified('scorecard.json'));
  check(questions.length > 0 && files.length === questions.length * 3 && thresholdPercent === 20, 'Incomplete scorecard');
  const phases = ['question', 'crowd', 'result'];
  for (const [i, file] of files.entries()) {
    const q = questions[Math.floor(i / 3)];
    check(/^[a-z0-9-]+$/.test(q.slug) && file === `${String(i + 1).padStart(2, '0')}-${q.slug}-${phases[i % 3]}.png`, `Unexpected card ${i + 1}`);
    check(q.benchmark > 0 && Number.isFinite(q.crowd) &&
      q.correct === (100 * Math.abs(q.crowd - q.benchmark) / q.benchmark <= thresholdPercent), `Bad verdict: ${q.slug}`);
    const png = verified(`png/${file}`);
    check(png.toString('hex', 0, 8) === '89504e470d0a1a0a' && png.readUInt32BE(16) === 1920 && png.readUInt32BE(20) === 1080, `Bad image: ${file}`);
  }
  return {questions, files: files.map(f => join(dir, 'png', f))};
}

export function cues({questions, files}) {
  const plan = [{label: 'ENTRANCE', sound: 'Entrance'}];
  questions.forEach(({slug, correct}, i) => {
    const prefix = `Q${i + 1}/${questions.length} ${slug}`;
    function add(label, sound, offset) {
      const file = offset === undefined ? null : files[i * 3 + offset];
      plan.push({label: `${prefix} · ${label}`, sound, file});
    }
    add('TRANSITION', 'Transition');
    add('QUESTION', 'BG Question', 0);
    add('VOTE · invite chat', 'BG Answer', 0);
    add('CROWD', 'Final Answer', 1);
    add('RESULT', correct ? 'Correct Answer' : 'Wrong Answer', 2);
  });
  plan.push({label: 'FAREWELL', sound: 'The End'}, {label: 'CLOSE · normal camera', sound: null});
  return plan;
}

const media = (obs, sound, action) => obs('TriggerMediaInputAction', {
  inputName: `WWTBAM ${sound}`, mediaAction: `OBS_WEBSOCKET_MEDIA_INPUT_ACTION_${action}`,
});

export async function stopMusic(obs) {
  const errors = [];
  for (const name of sounds) {
    try { await media(obs, name, 'STOP'); }
    catch (error) { errors.push(`${name}: ${error.message}`); }
  }
  check(!errors.length, errors.join('; '));
}

async function current(obs) {
  return (await obs('GetCurrentProgramScene')).currentProgramSceneName;
}

async function change(obs, sceneName) {
  if (await current(obs) !== sceneName) await obs('SetCurrentProgramScene', {sceneName});
}

async function setCard(obs, file) {
  await obs('SetInputSettings', {inputName: image, inputSettings: {file}, overlay: true});
}

export async function run(obs, cue, fade = 300) {
  await stopMusic(obs);
  if (cue.sound === 'Entrance') return entrance(controller(obs), fade);
  if (!cue.sound) {
    await change(obs, stage);
    await wait(fade + 150);
    background('off');
    await change(obs, meeting);
    if (process.env.WWTBAM_MEET_CLOSE === '1') {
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
    return;
  }
  if (cue.file) {
    const onCards = await current(obs) === cards;
    if (!onCards || (await obs('GetInputSettings', {inputName: image})).inputSettings.file !== cue.file) {
      await setCard(obs, cue.file);
      if (!onCards) await wait(120); // load before fading in; no stale result
    }
    if (!onCards) await change(obs, cards);
  } else {
    await change(obs, presenter);
  }
  await media(obs, cue.sound, 'RESTART');
}

// Only add a new scene and input. Never repurpose the old screen-share scene.
async function prepare(obs, pack) {
  const {scenes} = await obs('GetSceneList');
  check(!scenes.some(s => s.sceneName === cards), `${cards} already exists. Use check instead.`);
  check(!(await obs('GetInputList')).inputs.some(i => i.inputName === image), `Name in use: ${image}`);
  const video = await obs('GetVideoSettings');
  check(video.baseWidth === 1920 && video.baseHeight === 1080, 'Expected 1080p canvas');
  for (const type of ['GetStreamStatus', 'GetRecordStatus', 'GetVirtualCamStatus']) {
    check(!(await obs(type)).outputActive, `Set up offline first: ${type} active`);
  }
  await obs('CreateScene', {sceneName: cards});
  const slide = await obs('CreateInput', {sceneName: cards, inputName: image, inputKind: 'image_source',
    inputSettings: {file: pack.files[0], unload: false}, sceneItemEnabled: true});
  const host = await obs('CreateSceneItem', {sceneName: cards, sourceName: presenter, sceneItemEnabled: true});
  for (const [item, x, y, width] of [[slide, 0, 126, 1472], [host, 1472, 126, 448]]) {
    await obs('SetSceneItemTransform', {sceneName: cards, sceneItemId: item.sceneItemId,
      sceneItemTransform: {alignment: 5, positionX: x, positionY: y, scaleX: width / 1920, scaleY: width / 1920}});
  }
  console.log('Added Cards scene: slides on the left, Presenter on the right.');
}

async function verify(obs, pack) {
  const fade = await preflight(obs);
  const {sceneItems} = await obs('GetSceneItemList', {sceneName: cards});
  const visible = sceneItems.filter(i => i.sceneItemEnabled);
  check(visible.length === 2 && [presenter, image].every(n => visible.some(i => i.sourceName === n)), 'Check Cards scene sources');
  const source = await obs('GetInputSettings', {inputName: image});
  check(source.inputKind === 'image_source' && pack.files.includes(source.inputSettings.file), 'Unexpected Cards input');
  const normal = await obs('GetSceneItemList', {sceneName: meeting});
  check(normal.sceneItems.some(i => i.sourceName === 'Logitech C930e - verbatim' && i.sceneItemEnabled), 'Check normal meeting camera');
  const board = await obs('GetSceneItemList', {sceneName: stage});
  for (const sound of sounds) {
    const inputName = `WWTBAM ${sound}`;
    check(board.sceneItems.some(i => i.sourceName === inputName && i.sceneItemEnabled), `Hidden: ${inputName}`);
    const {inputSettings} = await obs('GetInputSettings', {inputName});
    accessSync(inputSettings.local_file);
    check(inputSettings.restart_on_activate === false, `Disable restart on activation: ${inputName}`);
    check(!(await obs('GetInputMute', {inputName})).inputMuted, `Muted: ${inputName}`);
    const monitor = await obs('GetInputAudioMonitorType', {inputName});
    check(monitor.monitorType === 'OBS_MONITORING_TYPE_MONITOR_AND_OUTPUT', `Check monitoring: ${inputName}`);
  }
  console.log(`${pack.files.length} verified cards · ${sounds.length} monitored tracks · ${fade} ms fade`);
  return fade;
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

async function withOBS(fn) {
  const {request, close} = await connect();
  try { return await fn(request); } finally { close(); }
}

export function nextIndex(plan, index, key) {
  if (key === 'next') return index + 1;
  if (key === 'back') return Math.max(-1, index - 1);
  if (key === 'end') return plan.length - 2;
  if (/^[1-9]$/.test(key)) return (Number(key) - 1) * 5 + 2;
  return index;
}

async function live(plan, fade, dry) {
  let index = -1, generation = 0;
  const status = () => console.log(`NOW ${plan[index]?.label ?? 'READY'}    →    NEXT ${plan[index + 1]?.label ?? 'finished'}`);
  const send = guard(async key => {
    const started = generation;
    const target = nextIndex(plan, index, key);
    if (key === 'host') {
      if (!dry) await withOBS(obs => change(obs, presenter));
      if (index < 0) index = 0;
      console.log('Presenter override; replay to restore the current card.');
    } else {
      const cue = plan[target];
      check(cue, 'No cue here. Use 1–7 to jump to a question.');
      console.log(`Taking ${cue.label} …`);
      if (!dry) await withOBS(obs => run((...args) => {
        check(started === generation, 'Interrupted by silence');
        return obs(...args);
      }, cue, fade));
      if (generation === started) index = target;
    }
    status();
  });
  async function handle(key) {
    try {
      if (key === 'stop') {
        generation++;
        if (!dry) await withOBS(stopMusic);
        console.log('Music stopped.');
        status();
      } else if (!await send(key)) console.log('Ignored rapid press.');
    } catch (error) { console.error(`HOLD: ${error.message}`); status(); }
  }
  if (dry) console.log('PRACTICE ONLY — no OBS actions.');
  else {
    console.log('LIVE — controls affect OBS. Checking the camera without switching it.');
    try { background('check'); }
    catch {
      console.warn('Camera check failed. Select OBS Studio in Control Centre and grant Terminal Accessibility. Manual fallback: on the empty stage enable green, inspect the camera, then press P.');
    }
  }
  console.log('Space/Return next · B back · R replay · P presenter/override · S silence · F farewell · 1–7 question · Q quit');
  if (process.stdin.isTTY) {
    emitKeypressEvents(process.stdin);
    process.stdin.setRawMode(true);
    process.stdin.on('keypress', (_, key) => {
      if (!key) return;
      if (key.name === 'q' || (key.ctrl && key.name === 'c')) process.exit();
      const action = {space:'next', return:'next', b:'back', r:'replay', p:'host', s:'stop', f:'end'}[key.name];
      if (action) handle(action);
      else if (/^[1-7]$/.test(key.name)) handle(key.name);
    });
  }
  const profile = join(root, 'Show.streamDeckProfile');
  try {
    // Use the random capability embedded in the locally generated profile.
    const page = JSON.parse(execFileSync('/usr/bin/unzip', ['-p', profile, '*/Profiles/*/manifest.json']));
    const paths = new Map();
    for (const action of Object.values(page.Controllers[0].Actions)) {
      const {pathname} = new URL(action.Settings.path);
      check(/^\/[a-f0-9]{48}\/(next|host|back|stop|replay|end)$/.test(pathname), 'Unexpected Deck command');
      paths.set(pathname, pathname.split('/').at(-1));
    }
    check(paths.size === 6, 'Incomplete Deck profile');
    const server = createServer((req, res) => {
      const key = paths.get(req.url);
      if (!key || req.method !== 'GET' || req.headers.host !== '127.0.0.1:48937' || req.headers.origin) {
        return res.writeHead(404).end();
      }
      res.writeHead(200, {'Cache-Control':'no-store'}).end('OK');
      handle(key);
    });
    server.on('error', () => { console.error('Port 48937 busy. Quit the other show controller first.'); process.exit(1); });
    server.listen(48937, '127.0.0.1', () => console.log('Stream Deck listener ready on this Mac.'));
  } catch { console.warn('No local profile; keyboard only.'); }
  status();
}

async function main(mode) {
  const pack = readPack(root);
  const plan = cues(pack);
  if (mode === 'practice') return live(plan, 0, true);
  if (mode === 'list') return plan.forEach(c => console.log(c.label, c.sound ?? 'silence'));
  check(['prepare','check','live'].includes(mode), 'Use prepare | check | list | practice | live');
  const fade = await withOBS(async obs => {
    if (mode === 'prepare') await prepare(obs, pack);
    return verify(obs, pack);
  });
  if (mode === 'check') background('check');
  if (mode === 'live') await live(plan, fade, false);
}

if (import.meta.main) main(process.argv[2]).catch(error => { console.error(error.message); process.exitCode = 1; });
