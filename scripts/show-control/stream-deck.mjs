import { execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { emitKeypressEvents } from 'node:readline';

const keys = {space:'next', return:'next', b:'back', r:'replay', p:'host', s:'stop', f:'end'};
const commands = new Set(Object.values(keys));
const host = '127.0.0.1';
const port = 48937;

export function profilePaths(page) {
  const paths = new Map();
  for (const action of Object.values(page.Controllers[0].Actions)) {
    const url = new URL(action.Settings.path);
    const [, token, command, ...extra] = url.pathname.split('/');
    if (url.origin !== `http://${host}:${port}` || extra.length || !/^[a-f0-9]{48}$/.test(token) || !commands.has(command)) {
      throw Error('Unexpected Deck command');
    }
    paths.set(url.pathname, command);
  }
  if (new Set(paths.values()).size !== commands.size) throw Error('Incomplete Deck profile');
  return paths;
}

export function listen(profile, handle, shortcuts) {
  console.log('Space/Return next · B back · R replay · P host · S silence · F finale · Q quit');
  if (shortcuts.length) console.log(`Jump keys: ${shortcuts.join(' ')}`);
  if (process.stdin.isTTY) {
    emitKeypressEvents(process.stdin);
    process.stdin.setRawMode(true);
    process.stdin.on('keypress', (_, key) => {
      if (!key) return;
      if (key.name === 'q' || (key.ctrl && key.name === 'c')) process.exit();
      if (keys[key.name]) handle(keys[key.name]);
      else if (shortcuts.includes(key.name)) handle(key.name);
    });
  }
  let paths;
  try {
    const page = JSON.parse(execFileSync('/usr/bin/unzip', ['-p', profile, '*/Profiles/*/manifest.json']));
    paths = profilePaths(page);
  } catch {
    console.warn('Missing or invalid local profile; keyboard only.');
    return;
  }
  const server = createServer((req, res) => {
    const key = paths.get(req.url);
    if (!key || req.method !== 'GET' || req.headers.host !== `${host}:${port}` || req.headers.origin) {
      return res.writeHead(404).end();
    }
    res.writeHead(200, {'Cache-Control':'no-store'}).end('OK');
    handle(key);
  });
  server.on('error', () => { console.error(`Port ${port} busy. Quit the other show controller first.`); process.exit(1); });
  server.listen(port, host, () => console.log('Stream Deck listener ready on this Mac.'));
}
