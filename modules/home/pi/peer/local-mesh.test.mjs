// Real managed worktrees, remote-pi's local broker and isolated Pi SDK sessions.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { call, quit, sdkFixture, text } from './sdk-fixture.mjs';

const cli = fileURLToPath(new URL('../../../flake/agent-session/cli.ts', import.meta.url));
const extension = fileURLToPath(new URL('./local-mesh.ts', import.meta.url));
const options = { skip: !process.env.PI_REMOTE_PI, timeout: 20000 };

async function fixture(t) {
  const base = join(homedir(), '.pi/agent/install');
  const version = readFileSync(join(base, 'current-version'), 'utf8').trim();
  const sdk = await import(join(base, 'releases', version, 'node_modules/@earendil-works/pi-coding-agent/dist/index.js'));
  const dir = mkdtempSync(join(tmpdir(), 'mesh-'));
  const sessions = new Set(), errors = [], notes = [];
  t.after(async () => {
    for (const session of sessions) await quit(session);
    rmSync(dir, { recursive: true, force: true });
    assert.deepEqual(errors, []);
  });
  const env = { PATH: process.env.PATH, HOME: dir, GIT_CONFIG_NOSYSTEM: '1', GIT_ALLOW_PROTOCOL: 'file',
    GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
    GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
    AGENT_SESSION_CONFIG: join(dir, 'config.json') };
  const run = (cwd, command, ...args) => execFileSync(command, args, { cwd, env, encoding: 'utf8', stdio: 'pipe' }).trim();
  writeFileSync(env.AGENT_SESSION_CONFIG, JSON.stringify({ version: 1, worktree_root: '.worktrees',
    agent_command: ['false'], prepare_command: [], local_links: [], disposable_paths: [], generated_links: {} }));
  const seed = join(dir, 'seed');
  run(dir, 'git', 'init', '-q', '-b', 'main', seed);
  writeFileSync(join(seed, '.gitignore'), '.worktrees/\n');
  run(seed, 'git', 'add', '.gitignore');
  run(seed, 'git', 'commit', '-qm', 'Fixture');
  function clone(name) {
    const root = join(dir, name);
    run(dir, 'git', 'clone', '-q', seed, root);
    return slug => slug ? JSON.parse(run(root, process.execPath, cli, slug, 'create', '--json')).session.worktreePath : root;
  }
  const open = await sdkFixture(sdk, join(dir, 'agent'), extension, errors, notes);
  async function start(cwd, next, flags = {}, { trusted = true, inactive = false } = {}) {
    const session = await open({ cwd, next: next ?? (message => message.role === 'toolResult' ? text('Done') : call('list_peers', {})),
      tools: ['list_peers', 'agent_send'], extensions: [], flags, trusted, active: inactive ? [] : undefined });
    sessions.add(session);
    return session;
  }
  async function peers(session) {
    await session.prompt('Who is available?');
    const result = session.messages.findLast(m => m.toolName === 'list_peers');
    assert.ok(result?.details?.peers, JSON.stringify({ notes, errors, result }));
    return result.details.peers;
  }
  return { clone, start, peers, run };
}

test('linked worktrees discover one another but another clone of the same origin does not', options, async t => {
  const { clone, start, peers } = await fixture(t);
  const first = clone('one'), second = clone('two');
  const a = await start(first('owner'));
  const b = await start(first('reviewer'));
  const c = await start(second('reviewer'));
  assert.equal((await peers(a)).length, 1);
  assert.equal((await peers(b)).length, 1);
  assert.deepEqual(await peers(c), []);
  await b.prompt('/mesh off');
  assert.deepEqual(b.getActiveToolNames(), []);
  // leave() closes the client before the broker observes its disconnect.
  await delay(50);
  assert.deepEqual(await peers(a), []);
});

test('only matching explicit groups cross clones; opted-out, unmanaged and untrusted sessions stay out', options, async t => {
  const { clone, start, peers } = await fixture(t);
  const one = clone('one'), two = clone('two');
  const group = { 'peer-group': `fixture-${process.pid}` };
  const a = await start(one('owner'), undefined, group);
  const b = await start(two('reviewer'), undefined, group);
  await start(one('ordinary'));
  await start(one('disabled'), undefined, { ...group, 'no-peers': true }, { inactive: true });
  await start(one(), undefined, group, { inactive: true });
  await start(one('untrusted'), undefined, group, { trusted: false, inactive: true });
  assert.equal((await peers(a)).length, 1);
  assert.match((await peers(b))[0], /owner@owner$/);
});

test('a replaced managed worktree cannot use the old session to discover peers', options, async t => {
  const { clone, start, run } = await fixture(t);
  const tree = clone('one');
  const path = tree('owner');
  const owner = await start(path);
  await start(tree('worker'));
  const common = run(path, 'git', 'rev-parse', '--git-common-dir');
  const file = join(common, 'agent-session/sessions/owner.json');
  const record = JSON.parse(readFileSync(file, 'utf8'));
  writeFileSync(file, JSON.stringify({ ...record, sessionId: crypto.randomUUID() }));
  await owner.prompt('Who is available?');
  assert.deepEqual(owner.messages.find(m => m.toolName === 'list_peers').details.peers, []);
});

test('native addressed send queues a follow-up behind a busy worker and carries a correlated reply', options, async t => {
  const { clone, start } = await fixture(t);
  const tree = clone('one');
  const busy = Promise.withResolvers(), release = Promise.withResolvers(), replied = Promise.withResolvers();
  let request;
  const worker = await start(tree('worker'), async message => {
    if (message.role === 'user' && !request) {
      busy.resolve();
      await release.promise;
      request = 'ready';
      return text('Original task finished');
    }
    if (message.role === 'toolResult') return text('Sent');
    request = JSON.parse(message.content[0].text.split('\n').at(-1));
    return call('agent_send', { to: request.from, re: request.id, body: '42' });
  });
  const owner = await start(tree('owner'), message => {
    if (message.role === 'toolResult') {
      if (message.toolName === 'list_peers') return call('agent_send', { to: message.details.peers[0], body: '17 + 25?' });
      return text('Waiting');
    }
    if (message.content[0].text.includes('"body":"42"')) {
      replied.resolve(JSON.parse(message.content[0].text.split('\n').at(-1)));
      return text('Verified');
    }
    return call('list_peers', {});
  });
  const task = worker.prompt('Finish a separate task');
  await busy.promise;
  try {
    await owner.prompt('Ask the worker');
    assert.equal(owner.messages.find(m => m.toolName === 'agent_send')?.details.status, 'received');
    assert.equal(request, undefined);
  } finally { release.resolve(); }
  await task;
  const reply = await replied.promise;
  assert.equal(request.body, '17 + 25?');
  assert.equal(reply.re, request.id);
  assert.equal(reply.body, '42');
  await owner.agent.waitForIdle();
});
