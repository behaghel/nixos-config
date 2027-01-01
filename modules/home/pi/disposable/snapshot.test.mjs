import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { join } from 'node:path';
import { test } from 'node:test';

const session = '01234567-89ab-4cde-8123-456789abcdef';
function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'restricted-test-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, 'audit');
  const git = (...args) => execFileSync('git', args, {
    cwd: root, env: { PATH: process.env.PATH, HOME: root, GIT_CONFIG_NOSYSTEM: '1' }, encoding: 'utf8',
  }).trim();
  git('init', '-q', '-b', 'master');
  writeFileSync(join(root, 'tool name'), Buffer.from([0, 255, 10]), { mode: 0o755 });
  writeFileSync(join(root, '.gitattributes'), '* export-ignore\n');
  git('add', '.');
  git('-c', 'user.email=test@example.invalid', '-c', 'user.name=Demo', 'commit', '-qm', 'initial');
  git('worktree', 'add', '-q', '-b', 'agent/audit', cwd);
  const dir = join(root, '.git/agent-session/sessions');
  mkdirSync(dir, { recursive: true });
  const record = (commit = git('rev-parse', 'HEAD'), profile = 'restricted') => writeFileSync(join(dir, 'audit.json'), JSON.stringify({
    version: 4, sessionId: session, worktreePath: cwd, slug: 'audit', branch: 'agent/audit',
    execution: { harness: 'pi', profile }, branches: [{ name: 'agent/audit', creationCommit: commit }],
  }));
  record();
  return { cwd, git, record };
}

test('named profiles use the recorded mode rather than interpreting the profile name as authority', async t => {
  const { snapshot, projectRoot } = await import('./snapshot.mjs');
  const { cwd, git } = fixture(t);
  const set = (mode, profile) => writeFileSync(join(cwd, '../.git/agent-session/sessions/audit.json'), JSON.stringify({
    version: 5, sessionId: session, worktreePath: cwd, slug: 'audit', branch: 'agent/audit',
    execution: { harness: 'pi', mode, profile, executable: '/trusted', launcherSha256: 'a'.repeat(64) },
    branches: [{ name: 'agent/audit', creationCommit: git('rev-parse', 'HEAD') }],
  }));
  set('restricted', 'project');
  assert.equal(snapshot(session, cwd).launcher, '/trusted');
  assert.throws(() => projectRoot(session, cwd), /binding/);
  set('project', 'restricted');
  assert.equal(projectRoot(session, cwd).root, cwd);
  assert.throws(() => snapshot(session, cwd), /binding/);
  set(undefined, 'restricted');
  assert.throws(() => snapshot(session, cwd), /binding/);
});

test('Project requires its own binding and protects a worktree without relying on its layout', async t => {
  const { projectRoot, snapshot } = await import('./snapshot.mjs');
  const { cwd, record } = fixture(t);
  const src = join(cwd, 'src');
  assert.throws(() => projectRoot(session, cwd), /binding/);
  record(undefined, 'project');
  assert.throws(() => snapshot(session, cwd), /binding/);
  symlinkSync('..', src);
  assert.throws(() => projectRoot(session, cwd), /Unsupported/);
  unlinkSync(src);
  mkdirSync(src);
  mkdirSync(join(src, 'nested'));
  const path = join(src, 'nested', 'alias');
  for (const link of [symlinkSync, linkSync]) {
    link(join(cwd, 'tool name'), path);
    assert.throws(() => projectRoot(session, cwd), /Unsupported/);
    rmSync(path);
  }
  const socket = createServer().listen(path);
  await once(socket, 'listening');
  try { assert.throws(() => projectRoot(session, cwd), /Unsupported/); }
  finally { socket.close(); await once(socket, 'close'); }
  writeFileSync(join(src, '.env'), 'private');
  writeFileSync(path, 'ok');
  const view = projectRoot(session, cwd);
  assert.equal(view.root, cwd);
  assert.ok(view.hidden.includes('.git'));
  assert.ok(view.hidden.includes('src/nested/alias'));
  assert.ok(view.hidden.includes('src'));
  assert.ok(!view.hidden.includes('tool name'));
  writeFileSync(join(cwd, '.agent-session-exclude'), 'tool name\n');
  assert.ok(projectRoot(session, cwd).hidden.includes('tool name'));
  writeFileSync(join(cwd, '.agent-session-exclude'), '../outside\n');
  assert.throws(() => projectRoot(session, cwd), /exclusion/);
});

test('only committed bytes and executable modes, independent of checkout files and archive filters', async t => {
  const { snapshot } = await import('./snapshot.mjs');
  const { cwd, git } = fixture(t);
  writeFileSync(join(cwd, 'tool name'), 'uncommitted');
  writeFileSync(join(cwd, '.secret'), 'untracked');
  git('-C', cwd, 'add', 'tool name');
  const result = snapshot(session, cwd);
  assert.equal(result.commit, git('rev-parse', 'HEAD'));
  assert.deepEqual(result.files.map(file => file.path), ['.gitattributes', 'tool name']);
  assert.equal(result.files[1].mode, '100755');
  assert.deepEqual(Buffer.from(result.files[1].data, 'base64'), Buffer.from([0, 255, 10]));
});

test('rejects wrong identity, moved HEAD, links, gitlinks and oversized imports', async t => {
  const { snapshot } = await import('./snapshot.mjs');
  const { cwd, git, record } = fixture(t);
  assert.throws(() => snapshot(session.replace('0', '1'), cwd), /binding/);
  assert.throws(() => snapshot(session, join(cwd, '..')), /binding/);
  const commit = () => git('-C', cwd, '-c', 'user.email=test@example.invalid', '-c', 'user.name=Demo', 'commit', '-qm', 'change');
  symlinkSync('/outside', join(cwd, 'link'));
  git('-C', cwd, 'add', 'link');
  commit();
  assert.throws(() => snapshot(session, cwd), /creation commit/);
  record(git('-C', cwd, 'rev-parse', 'HEAD'));
  assert.throws(() => snapshot(session, cwd), /unsupported/i);
  git('-C', cwd, 'rm', '-q', 'link');
  git('-C', cwd, 'update-index', '--add', '--cacheinfo', `160000,${git('rev-parse', 'HEAD')},nested`);
  commit();
  record(git('-C', cwd, 'rev-parse', 'HEAD'));
  assert.throws(() => snapshot(session, cwd), /unsupported/i);
  git('-C', cwd, 'update-index', '--force-remove', 'nested');
  writeFileSync(join(cwd, 'large'), Buffer.alloc(8 * 1024 * 1024 + 1));
  git('-C', cwd, 'add', 'large');
  commit();
  record(git('-C', cwd, 'rev-parse', 'HEAD'));
  assert.throws(() => snapshot(session, cwd), /limit/);
});

test('start-only adapters never substitute a fresh start for continuation', () => {
  for (const adapter of ['restricted', 'project']) for (const action of ['launch', 'resume']) {
    const result = spawnSync('/bin/bash', [new URL(`./${adapter}.sh`, import.meta.url).pathname, action, session, '/'], { encoding: 'utf8' });
    assert.equal(result.status, 64);
    assert.match(result.stderr, /start only/);
  }
});
