// Two separate, scripted SDK processes. Only the test supervisor knows when
// to reopen the coordinator. No pending message or result is passed on launch.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { delegation } from '../goto-pr/park.ts';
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
const resume = 'Resume the outstanding review check.';
let reply, result, requested = false;
const session = await open({ cwd, manager, tools: saved ? ['list_peers', 'agent_send', 'verify_public'] : [],
  extensions: [pi => pi.registerTool({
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
      return { content: [text(valid ? 'verified' : 'blocked')], details: {} };
    },
  })],
  next(message) {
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
const assignment = `Recheck ${url} after review of `;
let prior;
try {
  await session.prompt('/remote-pi');
  assert.ok(notes.some(n => n.includes('Joined local mesh')));
  if (!saved) {
    await session.prompt(assignment + head());
  } else {
    const task = session.messages.find(m => m.role === 'user')?.content[0]?.text;
    assert.ok(task?.startsWith(assignment));
    prior = task.slice(assignment.length);
    assert.match(prior, /^[a-f0-9]{40}$/);
    assert.equal(session.messages.some(m => m.customType === 'remote-pi:mesh-message'), false);
    await session.prompt(resume, { source: 'extension' });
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
  assert.equal(inbox.length, saved ? 1 : 0);
  process.stdout.write(JSON.stringify({ file: session.sessionFile, id: manager.getSessionId(), result, inbox: inbox[0]?.content }));
} finally { await quit(session); }
