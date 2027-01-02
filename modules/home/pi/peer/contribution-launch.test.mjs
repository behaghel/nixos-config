import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = process.env.PI_TEST_CLI ?? fileURLToPath(new URL('../../../flake/agent-session/cli.ts', import.meta.url));

test('managed Pi has a private contribution endpoint per launch, independent of peer and PR flags', t => {
  const dir = mkdtempSync('/tmp/as-contrib-');
  t.after(() => rmSync(dir, {recursive:true, force:true}));
  const env = { PATH:`${dir}:${process.env.PATH}`, HOME:dir, GIT_CONFIG_NOSYSTEM:'1', GIT_ALLOW_PROTOCOL:'file',
    GIT_AUTHOR_NAME:'Fixture', GIT_AUTHOR_EMAIL:'fixture@example.invalid',
    GIT_COMMITTER_NAME:'Fixture', GIT_COMMITTER_EMAIL:'fixture@example.invalid',
    AGENT_SESSION_CONFIG:join(dir,'config.json'), PROJECT_ONLY:'workspace', PI_CONTRIBUTION_FD:'900' };
  const run = (cwd, command, ...args) => execFileSync(command, args, {cwd,env,encoding:'utf8',stdio:'pipe'}).trim();
  const python = run(dir, 'python3', '-c', 'import sys; print(sys.executable)');
  const seed = join(dir,'seed'), root = join(dir,'checkout');
  run(dir, 'git', 'init', '-q', '-b', 'main', seed);
  writeFileSync(join(seed,'.gitignore'), '.worktrees/\n');
  run(seed, 'git', 'add', '.gitignore');
  run(seed, 'git', 'commit', '-qm', 'Fixture');
  run(dir, 'git', 'clone', '-q', seed, root);
  writeFileSync(env.AGENT_SESSION_CONFIG, JSON.stringify({version:1, worktree_root:'.worktrees',
    agent_command:['pi'], prepare_command:[], local_links:[], peer:{enable:true}, pullRequests:{babysitting:'offer'}}));
  const agent = join(dir,'.pi/agent'), profile = join(dir,'.pi/contribution');
  const extension = join(profile,'extension.ts');
  const pkg = join(dir,'.pi/remote-pi-local/agent/npm/node_modules/remote-pi');
  const adapter = join(dir,'.local/libexec/agent-session/pi-contribution');
  mkdirSync(join(agent,'bin'), {recursive:true});
  mkdirSync(profile, {mode:0o700});
  mkdirSync(join(pkg,'dist'), {recursive:true});
  mkdirSync(join(adapter,'..'), {recursive:true});
  writeFileSync(join(agent,'trust.json'), JSON.stringify({[run(root,'pwd','-P')]:true}));
  writeFileSync(join(pkg,'dist/index.js'), '');
  writeFileSync(join(pkg,'package.json'), '{"name":"remote-pi","version":"0.7.0"}');
  writeFileSync(join(dir,'pi'), `#!/bin/sh
if [ "$1" = --offline ]; then echo '  --pr-auto <value>'; exit; fi
printf 'plain:%s:%s\\n' "$PI_CONTRIBUTION_FD" "$*"
`, {mode:0o700});
  if (process.env.PI_TEST_ADAPTER) symlinkSync(process.env.PI_TEST_ADAPTER,adapter);
  else {
    const helper = fileURLToPath(new URL('./contribution-launch.py',import.meta.url));
    writeFileSync(adapter, `#!/bin/sh\nexec "${python}" -I "${helper}" "$@"\n`, {mode:0o700});
  }
  const launch = (...args) => run(root,process.execPath,cli,'owner',...args);
  assert.match(run(root,process.execPath,cli,'no-profile','start'), /^plain::.*--pr-auto offer \/remote-pi$/);
  writeFileSync(extension, '', {mode:0o600});
  writeFileSync(join(profile,'connect'), `#!${python} -I
import json, os, secrets, socket, sys
s = socket.socket(fileno=int(sys.argv[1]))
s.settimeout(4)
assert s.recv(32) == b'ready'
s.sendall(json.dumps([secrets.token_hex(16), os.getcwd(), os.getenv('PROJECT_ONLY')]).encode())
`, {mode:0o700});
  writeFileSync(join(agent,'bin/pi'), `#!${python} -I
import json, os, socket, sys
s = socket.socket(fileno=int(os.environ['PI_CONTRIBUTION_FD']))
s.settimeout(4)
s.sendall(b'ready')
print(json.dumps([sys.argv[1:], json.loads(s.recv(4096)), os.getenv('PROJECT_ONLY')]))
`, {mode:0o700});
  const peers = ['-e',join(pkg,'dist/index.js'),'--tools','+list_peers,+agent_send,+agent_request'];
  const launches = new Set();
  function connected(flags, expected) {
    const [argv,[nonce,cwd,inherited],project] = JSON.parse(launch(...flags));
    assert.deepEqual(argv,['-e',extension,...expected]);
    assert.equal(cwd,'/');
    assert.equal(inherited,null);
    assert.equal(project,'workspace');
    launches.add(nonce);
  }
  connected(['start'], [...peers,'--pr-auto','offer','/remote-pi']);
  connected(['resume'], [...peers,'--continue','--pr-auto','offer','/remote-pi']);
  assert.equal(launch('resume','--no-peer'), 'plain::--continue --pr-auto offer');
  env.PI_CONTRIBUTION = '1';
  connected(['resume','--no-peer'], ['--continue','--pr-auto','offer']);
  assert.equal(launches.size,3);
  chmodSync(extension,0o666);
  assert.match(launch('resume'), /^plain::.*\/remote-pi$/);
  chmodSync(extension,0o600);
  env.PI_CONTRIBUTION = '0';
  assert.match(launch('resume'), /^plain::.*\/remote-pi$/);
  env.PI_CONTRIBUTION = '1';
  writeFileSync(join(agent,'trust.json'), '{}');
  assert.equal(launch('resume'), 'plain::--continue');
});
