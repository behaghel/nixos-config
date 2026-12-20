import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { install } from './core.ts';

async function until(check: () => boolean) {
  for (let i = 0; i < 150 && !check(); i++) await sleep(10);
  assert.ok(check(), check.toString());
}

function fixture(t: TestContext) {
  const root = mkdtempSync('/tmp/peer-test-');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync('git', ['-C', root, ...args], { stdio: 'pipe' });
  git('init', '-b', 'alpha');
  git('worktree', 'add', '--orphan', '-b', 'beta', 'beta');
  git('init', '-b', 'other', 'other');
  function session(cwd: string) {
    const handlers = {}, notes: string[] = [], messages = [];
    const s = { id: randomUUID(), busy: false, pending: false, notes, messages, aborts: 0 };
    const ctx = { cwd, mode: 'tui', isIdle: () => !s.busy, hasPendingMessages: () => s.pending,
      sessionManager: { getSessionId: () => s.id, getCwd: () => cwd },
      ui: { notify: text => notes.push(text) }, abort: () => s.aborts++ };
    let command, reply;
    install({
      registerCommand: (_, def) => command = def.handler,
      registerTool: def => reply = def.execute,
      on: (name, fn) => handlers[name] = fn,
      sendMessage(message, options) {
        assert.equal(s.busy || s.pending, false);
        assert.deepEqual(options, { triggerTurn: true, deliverAs: 'followUp' });
        messages.push(message);
        handlers.before_agent_start({ messageType: 'custom', message }, ctx);
        s.busy = true;
      },
    }, {});
    function event(name, data = {}) { return handlers[name]?.(data, ctx); }
    t.after(() => event('session_shutdown'));
    return Object.assign(s, { event, run: args => command(args, ctx),
      reply: (kind, text) => reply('tool', { kind, text }, undefined, undefined, ctx),
      settle(aborted = false) { s.busy = false; event('agent_settled', { aborted }); },
    });
  }
  const a = session(root), b = session(join(root, 'beta'));
  async function ask() {
    await b.run(`offer ${a.id}`);
    await a.run(`ask ${b.id} What is 17 + 25?`);
    await until(() => b.notes.some(n => n.includes('Accepted')));
  }
  return { a, b, ask, git, other: session(join(root, 'other')) };
}

for (const kind of ['result', 'blocker']) test(`one live ${kind}, deferred in both directions`, async t => {
  const { a, b, ask } = fixture(t);
  b.busy = true;
  await ask();
  b.event('agent_end');
  assert.equal(b.messages.length, 0);
  b.pending = true;
  b.settle();
  await sleep(40);
  assert.equal(b.messages.length, 0);
  b.pending = false;
  b.settle();
  await until(() => b.messages.length === 1);
  assert.match(b.messages[0].content, /17 \+ 25/);
  assert.equal(b.event('tool_call', { toolName: 'bash' }).block, true);
  assert.equal(b.event('tool_call', { toolName: 'peer_reply' }), undefined);
  a.busy = true;
  await b.reply(kind, 'only this summary');
  b.settle();
  await until(() => a.notes.some(n => n.includes('Received')));
  assert.equal(a.messages.length, 0);
  a.settle();
  await until(() => a.messages.length === 1);
  assert.match(a.messages[0].content, new RegExp(kind));
  assert.match(a.messages[0].content, /only this summary/);
  assert.equal(a.event('tool_call', { toolName: 'peer_reply' }).block, true);
  a.settle();
  assert.equal(a.event('tool_call', { toolName: 'bash' }), undefined);
  await assert.rejects(b.reply(kind, 'again'));
});

for (const cause of ['cancel', 'exit', 'switch', 'branch', 'abort']) test(`held assignment dropped on ${cause}`, async t => {
  const { a, b, ask, git } = fixture(t);
  b.busy = true;
  await ask();
  if (cause === 'cancel') await a.run('cancel');
  if (cause === 'exit') a.event('session_shutdown');
  if (cause === 'switch') a.id = randomUUID();
  if (cause === 'branch') git('symbolic-ref', 'HEAD', 'refs/heads/changed');
  b.settle(cause === 'abort');
  await until(() => b.notes.some(n => n.includes('closed')));
  assert.equal(b.messages.length, 0);
  assert.equal(b.aborts, 0);
});

test('no offer for another session, another clone or a restarted recipient', async t => {
  const { a, b, other } = fixture(t);
  await b.run(`offer ${a.id}`);
  other.id = a.id; // Same pair of Pi IDs, but a different Git common directory.
  await other.run(`ask ${b.id} wrong project`);
  await a.run(`ask ${randomUUID()} wrong destination`);
  await until(() => [a, other].every(s => s.notes.some(n => n.includes('closed'))));
  b.event('session_shutdown');
  await a.run(`ask ${b.id} no mailbox`);
  await until(() => a.notes.filter(n => n.includes('closed')).length === 2);
  assert.equal(b.messages.length, 0);
});

test('cancel a running question, keep tools gated until it actually stops', async t => {
  const { a, b, ask } = fixture(t);
  await ask();
  await until(() => b.messages.length === 1);
  await a.run('cancel');
  await until(() => b.aborts === 1);
  await assert.rejects(b.reply('result', 'late'));
  assert.equal(b.event('tool_call', { toolName: 'write' }).block, true);
  b.settle(true);
  assert.equal(b.event('tool_call', { toolName: 'write' }), undefined);
  assert.equal(a.messages.length, 0);
});

test('no automatic rearming and no reply to a later offer', async t => {
  const { a, b, ask } = fixture(t);
  await ask();
  await until(() => b.messages.length === 1);
  await b.reply('blocker', 'missing detail');
  await assert.rejects(b.reply('result', 'duplicate'));
  await until(() => a.messages.length === 1);
  await until(() => b.notes.some(n => n.includes('closed')));
  assert.equal(b.aborts, 0, 'successful handoff must not abort the finishing worker');
  await a.run('cancel');
  assert.equal(a.aborts, 1, 'stop a local assessment after the socket has closed');
  a.settle(true);
  b.settle();
  await a.run(`ask ${b.id} again`);
  await until(() => a.notes.filter(n => n.includes('closed')).length === 2);
  assert.equal(b.messages.length, 1);
});

for (const message of [
  { role: 'user' },
  { role: 'custom', customType: 'pi-prs-review-feedback' },
]) test(`queued ${message.role} request gets its own tools but cannot answer for the peer`, async t => {
  const { a, b, ask } = fixture(t);
  await ask();
  await until(() => b.messages.length === 1);
  const fixtureCall = () => b.event('tool_call', { toolName: 'fixture' });
  b.event('input', { streamingBehavior: 'followUp' });
  assert.equal(fixtureCall().block, true, 'queueing cannot unlock the peer response');
  b.event('turn_end', { outcome: 'completed' });
  b.event('turn_start');
  b.event('message_start', { message: { role: 'system' } });
  assert.equal(fixtureCall().block, true, 'context alone is not a new request');
  b.event('message_start', { message });
  assert.equal(fixtureCall(), undefined);
  await assert.rejects(b.reply('result', 'unrelated'));
  b.settle();
  await until(() => a.messages.length === 1);
  assert.match(a.messages[0].content, /blocker/);
  assert.doesNotMatch(a.messages[0].content, /unrelated/);
});

test('an open dialog defers the question; an unrelated run cannot reply', async t => {
  const { a, b, ask } = fixture(t);
  b.event('ui_prompt_start');
  await ask();
  await assert.rejects(b.reply('result', 'unrelated'));
  assert.equal(b.messages.length, 0);
  b.event('ui_prompt_end');
  await until(() => b.messages.length === 1);
  await assert.rejects(b.reply('result', 'x'.repeat(1501)));
  b.settle();
  await until(() => a.messages.length === 1);
  assert.match(a.messages[0].content, /blocker/);
  assert.doesNotMatch(a.messages[0].content, /unrelated|xxx/);
});
