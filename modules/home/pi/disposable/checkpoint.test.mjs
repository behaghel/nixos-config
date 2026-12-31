import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { checkpoint } from './checkpoint.mjs';
import { reviewQuit } from './contribution.mjs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const image = join(process.env.HOME, '.cache/gondolin/images/objects/54dcf475-f250-58af-9aec-79b62dab0ad1');

const session = '01234567-89ab-4cde-8123-456789abcdef';
const binding = { session, cwd: '/fiction/audit', commit: 'a'.repeat(40), launcher: '/trusted/adapter' };
const files = [{ path: 'example', mode: '100755', data: 'AP8=' }];

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'restricted-state-'));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const dir = join(root, 'state');
  const path = join(dir, `${session}.json`);
  return { root, dir, path, start: () => checkpoint(dir, 'start', binding),
    resume: (other = {}) => checkpoint(dir, 'resume', { ...binding, ...other }) };
}

test('one private checkpoint restores the exact Pi conversation leaf and workspace or refuses', t => {
  const { start, resume, path, dir } = fixture(t);
  assert.throws(resume, /checkpoint/i);
  const live = start();
  const sm = live.manager;
  const selected = sm.appendMessage({ role: 'user', content: 'Keep this branch', timestamp: Date.now() });
  sm.appendMessage({ role: 'user', content: 'Other branch', timestamp: Date.now() });
  sm.branch(selected);
  live.save(files);
  assert.throws(resume, /in use/);
  live.close();
  assert.equal(statSync(dir).mode & 0o777, 0o700);
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.throws(start, /already/);
  for (const mismatch of [{ cwd: '/other' }, { commit: 'b'.repeat(40) }, { launcher: '/other' }])
    assert.throws(() => resume(mismatch), /binding/);
  const restored = resume();
  assert.equal(restored.manager.getSessionId(), sm.getSessionId());
  assert.deepEqual(restored.manager.getEntries(), sm.getEntries());
  assert.equal(restored.manager.getLeafId(), selected);
  assert.deepEqual(restored.files, files);
  const prior = readFileSync(path);
  for (const bad of ['../escape', '/absolute', '.git/config', 'a//b'])
    assert.throws(() => restored.save([{ ...files[0], path: bad }]));
  assert.throws(() => restored.save([...files, { ...files[0], path: 'example/nested' }]));
  assert.throws(() => restored.save([{ ...files[0], path: 'x'.repeat(256) }]));
  assert.deepEqual(readFileSync(path), prior);
  restored.save([]);
  restored.close();
  const empty = resume();
  assert.deepEqual(empty.files, []);
  empty.forget();
  empty.close();
  assert.throws(resume, /checkpoint/i);
});

test('phone handoff is private, separate, single-use and bound to this exact suspension', t => {
  const { start, resume, path } = fixture(t);
  const grant = { device: 'fictional-device-marker' };
  const first = start();
  first.save(files, grant);
  first.close();
  const original = readFileSync(path);
  assert.ok(!original.includes(grant.device));
  const sidecar = `${path}.phone`;
  assert.equal(statSync(sidecar).mode & 0o777, 0o600);
  const stale = readFileSync(sidecar);
  const second = resume();
  assert.deepEqual(second.takePhone(), grant);
  assert.equal(second.takePhone(), undefined);
  second.close();
  const afterCrash = resume();
  assert.equal(afterCrash.takePhone(), undefined);
  afterCrash.save(files);
  afterCrash.close();
  writeFileSync(sidecar, stale, { mode: 0o600 });
  const changed = resume();
  assert.equal(changed.takePhone(), undefined);
  changed.save(files, grant);
  changed.close();
  writeFileSync(path, original);
  const rollback = resume();
  assert.equal(rollback.takePhone(), undefined);
  rollback.close();
});

test('persistent launcher refuses launch and extra arguments', () => {
  const script = fileURLToPath(new URL('./persistent.sh', import.meta.url));
  for (const args of [['launch', session, '/example'], ['resume', session, '/example', 'extra']]) {
    assert.equal(spawnSync('/bin/bash', [script, ...args]).status, 64);
  }
});

test('idle suspension is explicit even on a clean tree and failed saves do not exit', async () => {
  let saved = 0;
  const lifecycle = { suspend() { saved++; throw Error('disk full'); } };
  const ui = { notify() {}, select: async (_, choices) => choices[0] };
  assert.equal(await reviewQuit(ui, async () => '', null, null, lifecycle), false);
  assert.equal(saved, 0);
  ui.select = async (_, choices) => choices[1];
  assert.equal(await reviewQuit(ui, async () => '', null, null, lifecycle), false);
  assert.equal(saved, 1);
});

test('resumed model sees prior turns; fresh VM restores binary edits, deletions and the original base', async t => {
  const { root, start, resume } = fixture(t);
  const prior = process.env;
  process.env = { ...prior, HOME: root, TMPDIR: root };
  t.after(() => { process.env = prior; });
  process.env.PI_CODING_AGENT_DIR = join(root, 'agent');
  process.env.PI_OFFLINE = '1';
  const { ModelRuntime } = await import('@earendil-works/pi-coding-agent');
  const { open } = await import('./runtime.mjs');
  const models = await ModelRuntime.create({ allowModelNetwork: false, modelsPath: null, refreshOnCreate: false });
  t.after(() => models.dispose());
  const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  models.registerProvider('fiction', { api: 'openai-completions', baseUrl: 'https://test.invalid', apiKey: 'fake',
    models: [{ id: 'test', name: 'test', reasoning: false, input: ['text'], cost, contextWindow: 128000, maxTokens: 1024 }] });
  let turns = 0, history;
  async function boot(state) {
    const quitReview = {};
    const runtime = await open({ image, models, model: models.getModel('fiction', 'test'),
      source: { commit: binding.commit, files: [{ path: 'old', mode: '100644', data: 'b2xkCg==' }] }, state, quitReview });
    const s = runtime.session;
    s.agent.streamFunction = async (_, context) => {
      turns++;
      history = JSON.stringify(context.messages);
      const message = { role: 'assistant', api: 'openai-completions', provider: 'fiction', model: 'test',
        content: [{ type: 'text', text: 'Recorded the April decision.' }], timestamp: Date.now(),
        usage: { ...cost, totalTokens: 0, cost }, stopReason: 'stop' };
      return { async *[Symbol.asyncIterator]() { yield { type: 'done', reason: 'stop', message }; }, result: async () => message };
    };
    await s.bindExtensions({ mode: 'rpc', uiContext: { setStatus() {}, notify() {} } });
    return { s, quitReview, async close() { await runtime.dispose(); state.close(); } };
  }
  const first = await boot(start());
  try {
    await first.s.prompt('Attribute refunds to April.');
    assert.equal((await first.s.executeBash(`rm old; printf '\\000\\377' > binary; chmod +x binary`)).exitCode, 0);
    await first.quitReview.suspend();
  } finally { await first.close(); }
  const second = await boot(resume());
  try {
    assert.equal(turns, 1);
    await second.s.prompt('What month?');
    assert.equal(turns, 2);
    assert.match(history, /Attribute refunds to April/);
    assert.match(history, /Recorded the April decision/);
    const result = await second.s.executeBash('test ! -e old && test -x binary && base64 binary; ls /sys/class/net');
    assert.equal(result.output.trim(), 'AP8=\nlo');
    await second.s.executeBash('rm binary');
    assert.match(await second.quitReview.read(), /deleted file mode/);
  } finally { await second.close(); }
});

test('never follow links or reset silently on corrupt data', t => {
  const { root, start, resume, path } = fixture(t);
  const live = start();
  live.save(files);
  live.close();
  const stored = readFileSync(path, 'utf8');
  writeFileSync(path, stored.replace('AP8=', 'AQI='));
  assert.throws(resume, /checkpoint/i);
  writeFileSync(path, '{');
  assert.throws(resume);
  rmSync(path);
  const outside = join(root, 'canary');
  writeFileSync(outside, stored, { mode: 0o600 });
  symlinkSync(outside, path);
  assert.throws(resume);
  assert.throws(start);
  assert.equal(readFileSync(outside, 'utf8'), stored);
});
