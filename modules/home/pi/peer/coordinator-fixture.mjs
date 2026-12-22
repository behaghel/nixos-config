// Two separate, scripted SDK processes. Only the test supervisor knows when
// to reopen the coordinator. No pending message or result is passed on launch.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { delegation } from '../goto-pr/park.ts';
import { held, registerAvailability } from '../goto-pr/availability.ts';
import { call, quit, sdkFixture, text } from './sdk-fixture.mjs';

const sdk = await import(process.env.FIXTURE_SDK);
const cwd = process.cwd(), host = process.env.FIXTURE_PROVIDER;
const url = 'https://github.com/sample/demo/pull/7';
const git = (...args) => execFileSync('git', ['--git-dir', join(host, 'provider.git'), ...args], { encoding: 'utf8' }).trim();
const head = () => git('rev-parse', 'refs/heads/producer');
const errors = [], notes = [];
const open = await sdkFixture(sdk, join(homedir(), 'agent-coordinator'), process.env.FIXTURE_EXTENSION, errors, notes);
const saved = process.argv[2];
const manager = saved ? sdk.SessionManager.open(saved) : sdk.SessionManager.create(cwd, join(homedir(), 'coord-history'));
assert.equal(manager.getCwd(), cwd);
const finish = Promise.withResolvers();
const commitment = 'fixture-review-follow-up';
const resume = `Verify the pending review outcome for ${url}.`;
let onJoined;
let reply, result, prior, requested = false, turns = 0;

// One disposable commitment. Session history records intent, not permission.
// A restored session waits for the launcher's ordinary /remote-pi command;
// it cannot infer a working connection from session_start alone.
function followUp(pi) {
  registerAvailability(pi);
  let interrupted = false;
  pi.on('input', () => { interrupted = true; });
  pi.on('session_shutdown', () => { interrupted = true; });
  pi.on('session_start', (_, ctx) => {
    onJoined = () => {
      const entries = ctx.sessionManager.getBranch();
      const intent = entries.findLast(e => e.type === 'custom' && e.customType === commitment)?.data;
      if (interrupted || ctx.mode !== 'tui' || !ctx.isProjectTrusted() || held(entries) ||
          !ctx.isIdle() || ctx.hasPendingMessages() || intent?.state !== 'pending' || intent.url !== url)
        return false;
      const grant = JSON.parse(readFileSync(join(host, 'coordinator-grant'), 'utf8'));
      if (!grant || grant.session !== ctx.sessionManager.getSessionId() || grant.file !== ctx.sessionManager.getSessionFile() ||
          grant.url !== url || grant.prior !== intent.prior) return false;
      prior = intent.prior;
      pi.appendEntry(commitment, { ...intent, state: 'checking' });
      pi.sendMessage({ customType: 'fixture-review-check', content: resume, display: true },
        { triggerTurn: true, deliverAs: 'followUp' });
      return true;
    };
  });
}
const session = await open({ cwd, manager, tools: saved ? ['list_peers', 'agent_send', 'verify_public'] : [],
  extensions: [followUp, pi => pi.registerTool({
    name: 'verify_public', label: 'Verify', description: 'Read only the assigned fictional PR',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    async execute() {
      const pull = JSON.parse(readFileSync(join(host, 'pull'), 'utf8'));
      const current = head();
      const valid = pull.repository === 'sample/demo' && pull.number === 7 && pull.open === true &&
        pull.branch === 'producer' && pull.author === 'Fixture App' && pull.base === 'main' &&
        reply === `${url} ${current}` && git('show', '-s', '--format=%P', current) === prior &&
        git('show', '-s', '--format=%an', current) === 'Fixture App' &&
        JSON.parse(git('show', `${current}:response.json`)).schemaVersion === 1 && head() === current;
      const state = valid ? 'verified' : 'blocked';
      pi.appendEntry(commitment, { state, url, prior });
      return { content: [text(state)], details: {} };
    },
  })],
  next(message) {
    turns++;
    if (!saved) return text('Follow-up pending.');
    const data = message.content[0].text;
    // Pi renders both extension input and mesh reports as user messages.
    if (!requested && data === resume) {
      requested = true;
      return call('list_peers', {});
    }
    if (message.toolName === 'list_peers') {
      assert.equal(data.split('\n').length, 1);
      return call('agent_send', { to: data, body: `Report verified revision of ${url}` });
    }
    if (message.toolName === 'agent_send') return text('Awaiting evidence.');
    if (message.toolName === 'verify_public') {
      result = data;
      finish.resolve();
      return text(data);
    }
    assert.equal(reply, undefined);
    assert.match(data, /message from "[^"]+" \(id=[^)]+\)/);
    reply = data.split('\n')[1];
    return call('verify_public', {});
  },
});
const inputs = () => session.messages.filter(m => m.role === 'user').length;
const initialInputs = inputs();
const assignment = `Recheck ${url} after review of `;
try {
  await session.prompt('/remote-pi');
  assert.ok(notes.some(n => n.includes('Joined local mesh')));
  const dispatched = onJoined();
  if (!saved) {
    assert.equal(dispatched, false);
    const intent = { state: 'pending', url, prior: head() };
    await session.prompt(assignment + intent.prior);
    if (process.env.FIXTURE_SCENARIO !== 'offline coordinator text only') manager.appendCustomEntry(commitment, intent);
    if (process.env.FIXTURE_SCENARIO === 'offline coordinator held') await session.prompt('/availability hold');
    if (process.env.FIXTURE_SCENARIO === 'offline coordinator cancelled')
      manager.appendCustomEntry(commitment, { ...intent, state: 'cancelled' });
  } else if (dispatched) {
    const timeout = setTimeout(() => finish.reject(Error('No verified result or blocker after reconnect')), 5000);
    try { await finish.promise; } finally { clearTimeout(timeout); }
    await session.waitForIdle();
    assert.deepEqual(session.messages.filter(m => m.role === 'toolResult').map(m => m.toolName),
      ['list_peers', 'agent_send', 'verify_public']);
    assert.equal(session.messages.find(m => m.toolName === 'agent_send').details.status, 'received');
  }
  assert.deepEqual(errors, []);
  assert.equal(delegation(manager.getBranch()), undefined);
  const inbox = session.messages.filter(m => m.customType === 'remote-pi:mesh-message');
  assert.equal(inbox.length, session.messages.filter(m => m.customType === 'fixture-review-check').length);
  assert.ok(inbox.length <= 1);
  const state = manager.getBranch().findLast(e => e.type === 'custom' && e.customType === commitment)?.data.state;
  process.stdout.write(JSON.stringify({ file: session.sessionFile, id: manager.getSessionId(), result,
    state, turns, newUserInputs: inputs() - initialInputs, inbox: inbox[0]?.content }));
} finally { await quit(session); }
