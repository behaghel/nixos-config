import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const launcher = fileURLToPath(new URL('./pi-peers.sh', import.meta.url));
const cli = fileURLToPath(new URL('../../../flake/agent-session/cli.ts', import.meta.url));

test('pi-peers scopes stock remote-pi at launch, without changing plain Pi', t => {
  const dir = mkdtempSync('/tmp/peers-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const env = { PATH: `${dir}:${process.env.PATH}`, HOME: dir, GIT_CONFIG_NOSYSTEM: '1', GIT_ALLOW_PROTOCOL: 'file',
    GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
    GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
    AGENT_SESSION_CONFIG: join(dir, 'config.json'), REMOTE_PI_HOME: '/ignored', REMOTE_PI_RELAY: 'https://public.example', REMOTE_PI_DIRECT_CONFIG: '{"auto_start_relay":true}' };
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
    return slug => JSON.parse(run(root, process.execPath, cli, slug, 'create', '--json')).session.worktreePath;
  }
  const first = clone('one project'), second = clone('two');
  const owner = first('owner'), worker = first('worker'), other = second('worker');
  // Capture the actual exec boundary without starting a live model.
  writeFileSync(join(dir, 'pi'), `#!/bin/sh\nprintf '%s\\n' "$REMOTE_PI_HOME" "$REMOTE_PI_DIRECT_CONFIG" "$REMOTE_PI_RELAY" "$@"\n`, { mode: 0o700 });
  const launch = (cwd, ...args) => run(cwd, 'bash', launcher, ...args).split('\n');
  assert.throws(() => launch(owner), /remote-pi@0.7.0/);
  const pkg = join(dir, '.pi/remote-pi-local/agent/npm/node_modules/remote-pi');
  mkdirSync(join(pkg, 'dist'), { recursive: true });
  writeFileSync(join(pkg, 'dist/index.js'), '');
  writeFileSync(join(pkg, 'package.json'), '{"name":"remote-pi","version":"0.7.0"}');
  const [scope, config, relay, ...args] = launch(owner);
  assert.equal(relay, 'https://local-only.invalid');
  const ts = join(dir, 'tailscale');
  const tailnet = (dns, suffix = 'fixture.ts.net') => writeFileSync(ts,
    `#!/bin/sh\necho '${JSON.stringify({ BackendState: 'Running', MagicDNSSuffix: suffix, Peer: { a: { DNSName: dns } } })}'\n`, { mode: 0o700 });
  tailnet('other.fixture.ts.net.');
  assert.throws(() => launch(owner, '--mobile'), /mele-hub/);
  tailnet('mele-hub.public.example.', 'public.example');
  assert.throws(() => launch(owner, '--mobile'), /mele-hub/);
  tailnet('mele-hub.fixture.ts.net.');
  const mobile = launch(owner, '--mobile');
  assert.notEqual(mobile[0], scope);
  assert.notEqual(mobile[0], launch(worker, '--mobile')[0]);
  assert.deepEqual(mobile.slice(1), [config, 'https://mele-hub.fixture.ts.net:9443', ...args]);
  assert.throws(() => launch(owner, '--mobile', '--peer-group', 'review'), /Usage/);
  assert.deepEqual(args, ['-e', join(pkg, 'dist/index.js'), '/remote-pi']);
  assert.deepEqual(JSON.parse(config), { agent_name: 'owner', auto_start_relay: false });
  const file = join(dir, 'creator conversation.jsonl');
  writeFileSync(file, '');
  for (const selection of [['--continue'], ['--session', file]]) {
    assert.deepEqual(launch(owner, ...selection), [scope, config, relay, '-e', join(pkg, 'dist/index.js'), ...selection, '/remote-pi']);
    assert.deepEqual(launch(owner, '--mobile', ...selection).slice(0, 3), mobile.slice(0, 3));
  }
  for (const invalid of [['--continue', 'prompt'], ['--session'], ['--session', '--print'], ['--session', file, 'prompt'], ['--print']]) {
    assert.throws(() => launch(owner, ...invalid), /Usage/);
  }
  assert.equal(launch(worker)[0], scope);
  assert.notEqual(launch(other)[0], scope);
  const shared = launch(owner, '--peer-group', 'review')[0];
  assert.notEqual(shared, scope);
  assert.equal(launch(other, '--peer-group', 'review')[0], shared);
  assert.notEqual(launch(other, '--peer-group', 'another')[0], shared);
  assert.throws(() => launch(owner, '--peer-group', '../bad'), /Usage/);
  assert.throws(() => launch(seed), /managed worktree/);
  writeFileSync(join(pkg, 'package.json'), '{"name":"remote-pi","version":"0.8.0"}');
  assert.throws(() => launch(owner), /remote-pi@0.7.0/);
});
