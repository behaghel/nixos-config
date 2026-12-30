import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
  const wrapper = join(dir, 'pi-peers');
  const helper = fileURLToPath(new URL('./contribution-launch.py', import.meta.url));
  writeFileSync(wrapper, `contribution_launcher=(python3 -I "$1"); shift\n${readFileSync(launcher, 'utf8')}`);
  const launch = (cwd, ...args) => run(cwd, 'bash', wrapper, helper, ...args).split('\n');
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
  // Add peer tools even when the transcript removed them, without replacing its other tools.
  const peerArgs = ['-e', join(pkg, 'dist/index.js'), '--tools', '+list_peers,+agent_send,+agent_request'];
  assert.deepEqual(args, [...peerArgs, '/remote-pi']);
  assert.deepEqual(JSON.parse(config), { agent_name: 'owner', auto_start_relay: false });
  const file = join(dir, 'creator conversation.jsonl');
  writeFileSync(file, '');
  for (const selection of [['--continue'], ['--session', file]]) {
    assert.deepEqual(launch(owner, ...selection), [scope, config, relay, ...peerArgs, ...selection, '/remote-pi']);
    assert.deepEqual(launch(owner, '--mobile', ...selection), [...mobile.slice(0, 3), ...peerArgs, ...selection, '/remote-pi']);
  }
  for (const invalid of [['--continue', 'prompt'], ['--session'], ['--session', '--print'], ['--session', file, 'prompt'], ['--print'], ['--tools', '+bash']]) {
    assert.throws(() => launch(owner, ...invalid), /Usage/);
  }
  assert.equal(launch(worker)[0], scope);
  assert.notEqual(launch(other)[0], scope);
  const [shared, , groupRelay, ...groupArgs] = launch(owner, '--peer-group', 'review');
  assert.equal(groupRelay, relay);
  assert.deepEqual(groupArgs, args);
  assert.notEqual(shared, scope);
  assert.equal(launch(other, '--peer-group', 'review')[0], shared);
  assert.notEqual(launch(other, '--peer-group', 'another')[0], shared);
  assert.throws(() => launch(owner, '--peer-group', '../bad'), /Usage/);
  assert.throws(() => launch(seed), /managed worktree/);
  // Only an installed personal pair can participate, never a project executable.
  const profile = join(dir, '.pi/contribution');
  const extension = join(profile, 'extension.ts');
  const personal = join(dir, '.pi/agent/bin');
  mkdirSync(personal, {recursive: true});
  mkdirSync(profile, {mode: 0o700});
  writeFileSync(extension, '', {mode: 0o600});
  const localLaunch = [scope, config, relay, ...args];
  assert.deepEqual(launch(owner), localLaunch);
  const python = run(dir, 'python3', '-c', 'import sys; print(sys.executable)');
  writeFileSync(join(profile, 'connect'), `#!${python} -I
import json, os, secrets, socket, sys
s = socket.socket(fileno=int(sys.argv[1]))
s.settimeout(4)
assert s.recv(32) == b'ready'
s.sendall(json.dumps([secrets.token_hex(16), os.getcwd(), os.getenv('PROJECT_ONLY')]).encode())
`, {mode: 0o700});
  writeFileSync(join(personal, 'pi'), `#!${python} -I
import json, os, socket, sys
s = socket.socket(fileno=int(os.environ['PI_CONTRIBUTION_FD']))
s.settimeout(4)
s.sendall(b'ready')
print(json.dumps([sys.argv[1:], json.loads(s.recv(4096)), os.getenv('PROJECT_ONLY')]))
`, {mode: 0o700});
  env.PROJECT_ONLY = 'workspace';
  env.PI_CONTRIBUTION_FD = '900';
  const launches = new Set();
  for (const selection of [[], ['--continue'], ['--session', file]]) {
    const [argv, [nonce, cwd, inherited], project] = JSON.parse(launch(owner, ...selection)[0]);
    assert.deepEqual(argv, ['-e', extension, ...peerArgs, ...selection, '/remote-pi']);
    assert.equal(cwd, '/');
    assert.equal(inherited, null);
    assert.equal(project, 'workspace');
    launches.add(nonce);
  }
  assert.equal(launches.size, 3);
  chmodSync(extension, 0o666);
  assert.deepEqual(launch(owner), localLaunch);
  chmodSync(extension, 0o600);
  env.PI_CONTRIBUTION = '0';
  assert.deepEqual(launch(owner), localLaunch);
  writeFileSync(join(pkg, 'package.json'), '{"name":"remote-pi","version":"0.8.0"}');
  assert.throws(() => launch(owner), /remote-pi@0.7.0/);
});
