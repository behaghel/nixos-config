// Run explicitly with a prepared local fork. No real credentials or tailnet.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { mobilePilot, preflight } from './mobile.mjs';

const fork = process.argv[2] ?? join(process.env.HOME, 'ws/pi-mobile');
const image = join(process.env.HOME, '.cache/gondolin/images/objects/54dcf475-f250-58af-9aec-79b62dab0ad1');
const home = mkdtempSync(join(tmpdir(), 'phone-guest-'));
process.env.HOME = process.env.TMPDIR = home;
process.env.PI_CODING_AGENT_DIR = join(home, 'agent');
process.env.PI_OFFLINE = '1';
process.chdir(home);

test('no competing exposure or fallback to HTTP', () => {
  const state = { BackendState: 'Running', Self: { DNSName: 'demo.example.ts.net.' }, CertDomains: ['demo.example.ts.net'] };
  assert.equal(preflight(state, {}), 'https://demo.example.ts.net:9443');
  assert.throws(() => preflight(state, {}, 'https://other.example.ts.net:9443'), /origin changed/);
  for (const key of ['TCP', 'Foreground', 'Web', 'AllowFunnel'])
    assert.throws(() => preflight(state, { [key]: { other: true } }));
  assert.throws(() => preflight({ ...state, CertDomains: [] }, {}));
  assert.throws(() => preflight({ ...state, BackendState: 'Stopped' }, {}));
});

test('suspended pairing follows only the resumed conversation, with its old deadline and replay protection', async t => {
  const { Phone, until } = await import(`${fork}/test/phone.ts`);
  const { checkpoint } = await import('./checkpoint.mjs');
  const { reviewQuit } = await import('./contribution.mjs');
  const { open } = await import('./runtime.mjs');
  const { ModelRuntime } = await import('@earendil-works/pi-coding-agent');
  const models = await ModelRuntime.create({ allowModelNetwork: false, modelsPath: null, refreshOnCreate: false });
  t.after(() => models.dispose());
  const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  models.registerProvider('fiction', { api: 'openai-completions', baseUrl: 'https://test.invalid', apiKey: 'fake',
    models: [{ id: 'test', name: 'test', reasoning: false, input: ['text'], cost, contextWindow: 128000, maxTokens: 1024 }] });
  const phone = new Phone();
  const source = { commit: 'a'.repeat(40), files: [] };
  const binding = { session: '01234567-89ab-4cde-8123-456789abcdef', cwd: '/audit', commit: source.commit, launcher: '/trusted' };
  let now = Date.now(), offers = 0, exposures = 0, status, rt, state, quitReview, turns = 0;
  async function close() { phone.close(); await rt?.dispose(); state?.close(); }
  t.after(close);
  async function boot(action) {
    state = checkpoint(join(home, 'saved'), action, binding);
    const mobile = await mobilePilot(fork, async port => {
      exposures++;
      phone.base = `http://127.0.0.1:${port}`;
      return { origin: 'https://demo.example.ts.net:9443', stop() {} };
    }, async url => {
      offers++;
      assert.ok((await phone.pair(phone.base + '/' + new URL(url).hash)).ok);
    }, () => now);
    quitReview = {};
    rt = await open({ models, model: models.getModel('fiction', 'test'), image, source, mobile, state, quitReview });
    rt.session.agent.streamFunction = () => { turns++; throw Error('Unexpected inference'); };
    await rt.session.bindExtensions({ mode: 'tui', uiContext: {
      setStatus(key, text) { if (key === 'phone') status = text; }, notify() {},
    } });
  }
  async function suspend(withPhone) {
    let choices;
    const ui = { notify() {}, select: async (_, items) => {
      choices = items;
      return items.find(i => i === (withPhone ? 'Suspend with phone' : 'Suspend and quit'));
    } };
    assert.ok(await reviewQuit(ui, quitReview.read, null, null, quitReview), choices.join(', '));
    await close();
  }
  await boot('start');
  await rt.session.executeBash('echo guest > marker');
  state.manager.appendMessage({ role: 'user', content: 'Keep April totals', timestamp: Date.now() });
  await rt.session.prompt('/phone share');
  await until(() => status?.includes('disconnected'));
  const expiry = status.split('until ')[1];
  const body = phone.body('hub');
  assert.equal((await phone.raw(body)).status, 200);
  const first = await phone.rpc('hub');
  await suspend(true);
  await assert.rejects(phone.rpc('hub'));
  now += 3600000;
  await boot('resume');
  const second = await phone.rpc('hub');
  assert.equal(offers, 1);
  assert.equal(second.machine.id, first.machine.id);
  assert.notEqual(second.agents[0].agent, first.agents[0].agent);
  assert.equal(status.split('until ')[1], expiry);
  assert.equal((await phone.raw(body)).status, 401);
  const agent = second.agents[0].agent;
  const snapshot = await phone.rpc('agent', { agent, m: 'snapshot' });
  assert.match(JSON.stringify(snapshot), /Keep April totals/);
  await assert.rejects(phone.rpc('agent', { agent: first.agents[0].agent, m: 'send', p: { text: 'Late' } }), /unavailable/i);
  assert.equal(turns, 0);
  rt.session.agent.streamFunction = async (_, context) => {
    turns++;
    const history = JSON.stringify(context.messages);
    const text = history.includes('Keep April totals') && history.includes('Include refunds') ? 'April with refunds' : 'Missing context';
    const message = { role: 'assistant', api: 'openai-completions', provider: 'fiction', model: 'test',
      content: [{ type: 'text', text }], timestamp: Date.now(), usage: { ...cost, totalTokens: 0, cost }, stopReason: 'stop' };
    return { async *[Symbol.asyncIterator]() { yield { type: 'done', reason: 'stop', message }; }, result: async () => message };
  };
  await phone.stream(undefined, agent);
  await phone.rpc('agent', { agent, m: 'send', p: { text: 'Include refunds' } });
  await phone.waitFor(e => JSON.stringify(e).includes('April with refunds'));
  await until(() => !rt.session.isStreaming);
  assert.equal((await rt.session.executeBash('cat marker')).output.trim(), 'guest');
  await suspend(false);
  await boot('resume');
  assert.equal(exposures, 2);
  assert.match(status, /private/);
  now = Date.now();
  await rt.session.prompt('/phone share');
  await until(() => status?.includes('disconnected'));
  await suspend(true);
  now += 7 * 86400000;
  await boot('resume');
  assert.equal(exposures, 3);
  assert.match(status, /expired/);
  now = Date.now();
  await rt.session.prompt('/phone share');
  await until(() => status?.includes('disconnected'));
  await rt.session.prompt('/phone off');
  assert.equal(quitReview.canKeepPhone(), false);
  await assert.rejects(quitReview.suspend(true), /unavailable/);
  await suspend(false);
  await boot('resume');
  assert.equal(exposures, 4);
  assert.match(status, /private/);
  assert.equal(turns, 1);
});

test('phone continues a desktop assignment using real guest tools, never desktop controls', async t => {
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const { Phone, until } = await import(`${fork}/test/phone.ts`);
  const { open } = await import('./runtime.mjs');
  const { ModelRuntime } = await import('@earendil-works/pi-coding-agent');
  const models = await ModelRuntime.create({ allowModelNetwork: false, modelsPath: null, refreshOnCreate: false });
  t.after(() => models.dispose());
  const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  models.registerProvider('fiction', { api: 'openai-completions', baseUrl: 'https://test.invalid', apiKey: 'fake',
    models: [{ id: 'test', name: 'test', reasoning: false, input: ['text'], cost, contextWindow: 128000, maxTokens: 1024 }] });
  const phone = new Phone();
  let paired = false, stopped = false, now = Date.now(), pairing = phone;
  const day = 86400000;
  const endpoints = [];
  const mobile = await mobilePilot(fork, async (port, ended) => {
    endpoints.push(ended);
    return { origin: `http://127.0.0.1:${port}`, stop() { stopped = true; } };
  }, async url => { paired = (await pairing.pair(url)).ok; }, () => now);
  const source = { commit: 'a'.repeat(40), files: [{ path: 'expenses.csv', mode: '100644', data: Buffer.from('800,200').toString('base64') }] };
  const quitReview = {};
  const rt = await open({ models, model: models.getModel('fiction', 'test'), image, source, mobile, quitReview });
  t.after(async () => { phone.close(); await rt.dispose(); });
  const s = rt.session;
  const notices = [];
  let status;
  await s.bindExtensions({ mode: 'tui', uiContext: {
    setStatus(key, text) { if (key === 'phone') status = text; }, notify(text) { notices.push(text); },
  } });
  let turns = 0;
  s.agent.streamFunction = async (_, context) => {
    turns++;
    const tool = turns === 2;
    const history = JSON.stringify(context.messages);
    const text = turns === 1 ? 'How should I treat refunds?' :
      history.includes('Subtract refunds') && history.includes('Desktop budget') && history.includes('HIDDEN-600') ? 'Net: 600' : 'Missing context';
    const message = { role: 'assistant', api: 'openai-completions', provider: 'fiction', model: 'test',
      content: tool ? [{ type: 'toolCall', id: 'calc', name: 'bash', arguments: {
        command: `test "$(ls /sys/class/net)" = lo && test "$(cat expenses.csv)" = 800,200 && echo HIDDEN-600 > result && cat result` } }]
        : [{ type: 'text', text }], timestamp: Date.now(), usage: { ...cost, totalTokens: 0, cost }, stopReason: tool ? 'toolUse' : 'stop' };
    return { async *[Symbol.asyncIterator]() { yield { type: 'done', reason: message.stopReason, message }; }, result: async () => message };
  };
  await s.prompt('Desktop budget');
  assert.equal(paired, false);
  await s.prompt('/phone share');
  assert.ok(paired, notices.join('\n'));
  const roster = await phone.rpc('hub');
  assert.equal(roster.agents.length, 1);
  assert.equal(roster.agents[0].name, 'Expense tracker');
  const agent = roster.agents[0].agent;
  const call = (m, p = {}) => phone.rpc('agent', { agent, m, p });
  await phone.stream(undefined, agent);
  await until(() => status?.startsWith('Phone connected · until'));
  phone.close();
  await until(() => status?.startsWith('Phone disconnected · until'));
  now += 2 * 3600000;
  await phone.stream(undefined, agent);
  await until(() => status?.startsWith('Phone connected · until'));
  await s.prompt('/phone status');
  assert.match(notices.at(-1), /^Phone connected · until/);
  now += 5 * day;
  await s.prompt('/phone renew');
  assert.ok(notices.at(-1).includes(new Date(now + 7 * day).toISOString()));
  now += 3 * day; // Beyond the original expiry, still within renewal.
  assert.match(JSON.stringify(await call('snapshot')), /How should I treat refunds/);
  for (const m of ['pair', 'push', 'devices', 'vapid', 'revoke']) await assert.rejects(phone.rpc(m), /unavailable/i);
  for (const m of ['answer', 'tool', 'voice', 'commands']) await assert.rejects(call(m), /unavailable/i);
  await assert.rejects(call('send', { text: '/export-patch' }), /unavailable/i);
  quitReview.busy = true;
  await assert.rejects(call('answer', { value: 'Save patch and quit' }), /unavailable/i);
  await assert.rejects(call('send', { text: 'Change the files during review' }), /unavailable/i);
  await assert.rejects(call('abort'), /unavailable/i);
  quitReview.busy = false;
  assert.equal(turns, 1);
  await call('send', { text: 'Subtract refunds' });
  await phone.waitFor(e => JSON.stringify(e).includes('Net: 600'), 10000);
  await until(() => !s.isStreaming);
  assert.equal(turns, 3);
  assert.doesNotMatch(JSON.stringify([roster, phone.events, await call('snapshot')]), /HIDDEN|\/workspace|expenses.csv/);
  assert.equal((await s.executeBash('cat result')).output.trim(), 'HIDDEN-600');
  assert.equal(existsSync('result'), false);
  await s.prompt('/phone off');
  assert.ok(stopped);
  await assert.rejects(call('snapshot'));
  await assert.rejects(call('send', { text: 'No' }));
  assert.equal((await s.executeBash('cat result')).output.trim(), 'HIDDEN-600');
  assert.equal(turns, 3);
  const second = pairing = new Phone();
  t.after(() => second.close());
  paired = false;
  now = Date.now();
  await s.prompt('/phone share');
  assert.ok(paired, notices.join('\n'));
  endpoints[0](); // A delayed Serve exit must not close a newer grant.
  const replacement = await second.rpc('hub');
  assert.equal(replacement.machine.id, roster.machine.id);
  const next = replacement.agents[0].agent;
  assert.notEqual(next, agent);
  phone.base = second.base;
  await assert.rejects(phone.rpc('hub'), /401/);
  await assert.rejects(second.rpc('agent', { agent, m: 'snapshot' }), /unavailable/i);
  await second.stream(undefined, next);
  await until(() => status?.startsWith('Phone connected · until'));
  second.close();
  await until(() => status?.includes('disconnected · until'));
  assert.match(JSON.stringify(await second.rpc('agent', { agent: next, m: 'snapshot' })), /Net: 600/);
  await second.stream(undefined, next);
  await until(() => status?.startsWith('Phone connected · until'));
  now += 7 * day;
  await assert.rejects(second.rpc('hub'));
  await until(() => status?.includes('expired'));
  await s.prompt('/phone renew');
  assert.match(notices.at(-1), /\/phone share/);
  assert.equal((await s.executeBash('cat result')).output.trim(), 'HIDDEN-600');
  assert.equal(turns, 3);
});
