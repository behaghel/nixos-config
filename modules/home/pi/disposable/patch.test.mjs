import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { candidate, registerReview, savePatch } from './patch.mjs';
import { reviewQuit } from './contribution.mjs';

test('Restricted quit saves only the current displayed diff after desktop approval', async () => {
  const messages = [], saved = [];
  const choices = [];
  const ui = { notify(text) { messages.push(text); }, select: async (title, items) => {
    messages.push(title);
    assert.ok(!items.includes('Accept and sign'));
    return items[choices.shift()];
  } };
  const save = patch => { saved.push(patch); return '/tmp/example.patch'; };
  const read = async () => '+demo';
  for (const sequence of [[0], [1, 0], [1, -1]]) {
    choices.push(...sequence);
    assert.equal(await reviewQuit(ui, read, undefined, save), false);
  }
  let version = 0;
  choices.push(1, 1);
  assert.equal(await reviewQuit(ui, async () => String(++version), undefined, save), false);
  choices.push(1, 1);
  assert.equal(await reviewQuit(ui, read, undefined, () => { throw Error('disk full'); }), false);
  assert.deepEqual(saved, []);
  messages.length = 0;
  choices.push(1, 1);
  assert.equal(await reviewQuit(ui, read, undefined, save), true);
  assert.deepEqual(saved, ['+demo']);
  assert.match(messages.join('\n'), /\+demo[\s\S]*\/tmp\/example.patch/);
});

test('stale reviews, escape, refusal and unreadable changes stay in Pi', async () => {
  let patch = 'initial';
  const ui = { notify() {}, select: async (_, choices) => choices[1] };
  let signed = false, checks = 0;
  const decide = async (_, approve) => {
    patch = 'changed';
    signed = await approve('review');
    return signed ? 'checkpoint' : null;
  };
  const read = async () => { checks++; return patch; };
  assert.equal(await reviewQuit(ui, read, decide), false);
  assert.equal(checks, 2);
  assert.equal(signed, false);
  ui.select = async () => undefined;
  assert.equal(await reviewQuit(ui, read, assert.fail), false);
  assert.equal(await reviewQuit(ui, async () => { throw Error(); }, assert.fail), false);
  ui.select = async (_, choices) => choices[1];
  assert.equal(await reviewQuit(ui, read, async () => { throw Error(); }), false);
  assert.equal(await reviewQuit(ui, async () => '', assert.fail), true);
});

const file = (path, text, mode = '100644') => ({ path, mode, data: Buffer.from(text).toString('base64') });
const base = { commit: 'a'.repeat(40), files: [file('total', 'add\n'), file('old', 'gone'), file('mode', 'ok')] };
const changed = [file('total', 'subtract\n'), file('new/test', 'check'), file('mode', 'ok', '100755'), file('empty', '')];

test('exported bytes reproduce the reviewed additions, edits, deletions and modes in a separate scratch repo', t => {
  const root = mkdtempSync(join(tmpdir(), 'patch-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd: root, env: { HOME: root, PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1' } });
  git('init', '-q');
  for (const entry of base.files) writeFileSync(join(root, entry.path), Buffer.from(entry.data, 'base64'));
  const patch = candidate(base, changed);
  assert.equal(patch, candidate(base, [...changed].reverse()));
  const path = savePatch(base.commit, patch);
  assert.match(path, /^\/tmp\/pi-candidate-[a-zA-Z0-9]{6}\/[0-9a-f]{40}\.patch$/);
  t.after(() => rmSync(join(path, '..'), { recursive: true, force: true }));
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.equal(statSync(join(path, '..')).mode & 0o777, 0o700);
  assert.equal(readFileSync(path, 'utf8'), patch);
  git('apply', '--check', path);
  git('apply', path);
  assert.equal(existsSync(join(root, 'old')), false);
  for (const entry of changed) {
    assert.equal(readFileSync(join(root, entry.path)).toString('base64'), entry.data);
    assert.equal(Boolean(statSync(join(root, entry.path)).mode & 0o111), entry.mode === '100755');
  }
});

test('refuse the whole candidate on unsupported or ambiguous guest data', () => {
  assert.equal(candidate(base, base.files), '');
  assert.throws(() => candidate(base, [file('TOTAL', 'case-only rename')]));
  assert.throws(() => candidate(base, [file('dir', 'x'), file('dir/nested', 'x')]));
  assert.throws(() => candidate(base, [file('Dir/a', 'x'), file('dir/b', 'x')]));
  assert.throws(() => candidate(base, [file('wrong', 'x'.repeat(131073))]));
  assert.throws(() => candidate(base, [file('unsafe', 'a\r\nb')]));
  for (const entry of [file('../outside', 'x'), file('/absolute', 'x'), file('a/.Git/config', 'x'),
    file('a\nb', 'x'), file('a', 'binary\0'), file('a', '\x1b[2J'), file('a', '\u202e'),
    file('a', 'link', '120000'), file('a', 'x'.repeat(50000)), file('total', 'duplicate'), file('TOTAL', 'alias'),
    { path: 'a', mode: '100644', data: 'not base64' }, file('bad', Buffer.from([255]))]) {
    assert.throws(() => candidate(base, [...changed, entry]));
  }
});

function fixture() {
  const commands = {}, events = {}, messages = [], saved = [];
  const state = { files: changed, choice: 'Cancel', idle: true };
  const pi = { registerCommand(name, descriptor) { commands[name] = descriptor.handler; }, on(name, fn) { events[name] = fn; } };
  registerReview(pi, base, async () => state.files, (commit, patch) => { saved.push({ commit, patch }); return 'private.patch'; });
  const ctx = { mode: 'tui', hasUI: true, isIdle: () => state.idle, hasPendingMessages: () => false,
    ui: { notify: text => messages.push(text), select: async (_, choices) => {
      assert.equal(choices[0], 'Cancel'); state.onSelect?.(); return state.choice;
    } } };
  return { state, ctx, events, messages, saved, review: () => commands.changes('', ctx), exportPatch: (args = '') => commands['export-patch'](args, ctx) };
}

test('only a current, confirmed, single-use TUI review can export the displayed patch', async () => {
  const f = fixture();
  await f.exportPatch();
  await f.review();
  await f.exportPatch();
  f.state.choice = 'Save patch';
  await f.exportPatch();
  assert.equal(f.saved.length, 0);
  await f.review();
  f.state.files = [file('total', 'different')];
  await f.exportPatch();
  f.state.files = changed;
  await f.exportPatch();
  await f.review();
  f.state.onSelect = () => { f.state.files = []; };
  await f.exportPatch();
  f.state.onSelect = undefined;
  f.state.files = changed;
  await f.review();
  await f.exportPatch('/tmp/user-path');
  f.ctx.mode = 'rpc';
  await f.exportPatch();
  f.ctx.mode = 'tui';
  f.state.idle = false;
  await f.exportPatch();
  assert.equal(f.saved.length, 0);
  f.state.idle = true;
  await f.review();
  const displayed = f.messages.at(-1);
  await f.exportPatch();
  await f.exportPatch();
  assert.deepEqual(f.saved, [{ commit: base.commit, patch: candidate(base, changed) }]);
  assert.ok(displayed.includes(f.saved[0].patch));
  await f.review();
  f.state.onSelect = () => f.events.session_shutdown();
  await f.exportPatch();
  assert.equal(f.saved.length, 1);
});
