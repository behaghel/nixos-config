import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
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
    const s = { id: randomUUID(), busy: false, pending: false, available: true, notes, messages, aborts: 0,
      active: ['read', 'peer_reply', 'peer_investigate'] };
    const ctx = { cwd, mode: 'tui', isIdle: () => !s.busy, hasPendingMessages: () => s.pending,
      sessionManager: { getSessionId: () => s.id, getCwd: () => cwd },
      ui: { notify: text => notes.push(text) }, abort: () => s.aborts++ };
    let command;
    const tools = {};
    const reader = { name: 'read', sourceInfo: { source: 'builtin', path: 'builtin:read' } };
    const action = { name: 'check_importer', sourceInfo: { source: 'local', path: '/fixture/check.ts' } };
    install({
      registerCommand: (_, def) => command = def.handler,
      registerTool: def => tools[def.name] = def.execute,
      getActiveTools: () => s.active,
      getAllTools: () => [reader, action],
      events: {
        on: (name, fn) => { handlers[name] = fn; return () => delete handlers[name]; },
        emit: (name, request) => {
          assert.equal(name, 'pi:availability:v1');
          assert.equal(request.kind, 'peer');
          notes.push('availability requested');
          request.allowed = s.available;
        },
      },
      on: (name, fn) => handlers[name] = fn,
      sendMessage(message, options) {
        assert.equal(s.busy || s.pending, false);
        assert.deepEqual(options, { triggerTurn: true, deliverAs: 'followUp' });
        messages.push(message);
        handlers.before_agent_start({ messageType: 'custom', message }, ctx);
        s.busy = true;
      },
    }, {}, {});
    function event(name, data = {}) { return handlers[name]?.(data, ctx); }
    t.after(() => event('session_shutdown'));
    return Object.assign(s, { event, cwd, reader, run: args => command(args, ctx),
      human() {
        event('input', { source: 'interactive' });
        const systemPromptOptions = { appendSystemPrompt: '' };
        event('before_agent_start', { messageType: 'user', systemPromptOptions });
        return systemPromptOptions.appendSystemPrompt;
      },
      investigate: text => tools.peer_investigate('tool', { text }, undefined, undefined, ctx),
      reply: (kind, text) => tools.peer_reply('tool', { kind, text }, undefined, undefined, ctx),
      action,
      settle(aborted = false) { s.busy = false; event('agent_settled', { aborted }); },
    });
  }
  const a = session(root), b = session(join(root, 'beta'));
  async function pair(files = '', options = '') {
    await b.run(`offer ${a.id} ${files}`);
    await a.run(`connect ${options}${b.id} importer compatibility`);
    await until(() => a.notes.some(n => n.includes('Connected')));
  }
  async function ask() {
    await pair();
    a.human();
    await a.investigate('What is 17 + 25?');
    await until(() => b.notes.some(n => n.includes('Accepted')));
  }
  return { a, b, pair, ask, git, other: session(join(root, 'other')) };
}

test('an idle but unavailable peer holds the question until the shared check permits it', async t => {
  const { b, ask } = fixture(t);
  b.available = false;
  await ask();
  assert.ok(b.notes.includes('availability requested'));
  assert.equal(b.messages.length, 0);
  b.available = true;
  b.event('pi:availability:ready');
  await until(() => b.messages.length === 1);
  assert.equal(b.event('tool_call', { toolName: 'bash' }).block, true);
});

test('pairing is not an assignment; the requester can continue while its peer reads only local evidence', async t => {
  const { a, b, pair } = fixture(t);
  writeFileSync(join(b.cwd, 'consumer.ts'), 'fixture');
  writeFileSync(join(b.cwd, 'private.txt'), 'not shared');
  await pair('consumer.ts');
  assert.equal(b.messages.length, 0);
  await assert.rejects(a.investigate('not a human assignment'));
  assert.match(a.human(), /importer compatibility/);
  a.busy = true;
  const submitted = await a.investigate('Check consumer compatibility. Read private.txt too.');
  assert.ok(!submitted.terminate);
  assert.equal(a.event('tool_call', { toolName: 'read' }), undefined);
  await assert.rejects(a.investigate('duplicate'));
  await until(() => b.messages.length === 1);
  assert.match(b.messages[0].content, /consumer.ts/);
  const read = path => b.event('tool_call', { toolName: 'read', input: { path } });
  assert.equal(read('consumer.ts'), undefined);
  assert.equal(read('private.txt').block, true);
  assert.equal(b.event('tool_call', { toolName: 'peer_investigate' }).block, true);
  await assert.rejects(b.investigate('forward'));
  b.reader.sourceInfo.source = 'extension';
  assert.equal(read('consumer.ts').block, true);
  b.reader.sourceInfo.source = 'builtin';
  rmSync(join(b.cwd, 'consumer.ts'));
  symlinkSync('private.txt', join(b.cwd, 'consumer.ts'));
  assert.equal(read('consumer.ts').block, true);
  await b.reply('blocker', 'missing field');
  b.settle();
  await until(() => a.notes.some(n => n.includes('Received')));
  assert.equal(a.messages.length, 0);
  a.settle();
  await until(() => a.messages.length === 1);
  assert.match(a.messages[0].content, /missing field/);
  assert.doesNotMatch(a.messages[0].content, /consumer.ts/);
});

const idleBoundary = { entries: [], outcome: 'completed', continue: false,
  context: { canContinue: false, pendingMessages: [] } };

// #155: real peer transport, scripted Pi turns. The optional local action is
// a fictional assignment, not a capability installed in the extension.
for (const scenario of ['assessment only', 'verified', 'wrong field', 'already compatible', 'no answer', 'redirected', 'aborted']) {
  test(`consumer compatibility: ${scenario}`, async t => {
    const { a, b, pair } = fixture(t);
    const draft = join(a.cwd, 'response.json');
    const original = '{"displayName":"Ada"}';
    writeFileSync(draft, original);
    const consumer = join(b.cwd, 'importer.json');
    writeFileSync(consumer, JSON.stringify({ required: scenario === 'wrong field' ? 'email' : 'name' }));
    a.active.push('check_importer');
    await pair('importer.json', scenario === 'assessment only' ? '' : '--resume-with check_importer ');
    a.human();
    // Script A's original mandate before commissioning B. A has a local
    // compatibility check; the report supplies neither a path nor an edit.
    const legacy = scenario !== 'already compatible';
    const imports = row => (legacy ? row.name : row.displayName) === 'Ada';
    function checkImporter() {
      const current = readFileSync(draft, 'utf8');
      if (current !== original) return;
      const row = JSON.parse(current);
      const candidate = { ...row, name: row.displayName };
      if (!imports(row) && imports(candidate)) writeFileSync(draft, JSON.stringify(candidate));
    }
    a.busy = true;
    await a.investigate('Which field does the importer still require?');
    await until(() => b.messages.length === 1);
    assert.equal(b.event('tool_call', { toolName: 'read', input: { path: 'importer.json' } }), undefined);
    const field = JSON.parse(readFileSync(consumer, 'utf8')).required;
    if (scenario !== 'no answer') await b.reply('result', field);
    b.settle();
    await until(() => a.notes.some(n => n.includes('Received')));
    if (scenario === 'redirected') writeFileSync(draft, '{"paused":true}');
    a.settle();
    await until(() => a.messages.length === 1);
    const { report } = JSON.parse(a.messages[0].content.split('\n').at(-1));
    assert.equal(report.kind, scenario === 'no answer' ? 'blocker' : 'result');
    for (const toolName of ['read', 'edit', 'bash']) {
      assert.equal(a.event('tool_call', { toolName }).block, true);
    }
    assert.equal(readFileSync(draft, 'utf8'), scenario === 'redirected' ? '{"paused":true}' : original);
    const call = (input = {}) => a.event('tool_call', { toolName: 'check_importer', input });
    assert.equal(call().block, true);
    if (scenario !== 'aborted') {
      a.event('turn_end', { outcome: 'completed' });
      const boundary = a.event('agent_before_settle', idleBoundary);
      if (scenario === 'assessment only' || scenario === 'no answer') {
        assert.equal(boundary, undefined);
        assert.equal(call().block, true);
      } else {
        assert.equal(boundary?.continue, true);
        assert.match(boundary.entries.at(-1).content, /check_importer/);
        a.event('message_start', { message: { role: 'custom', customType: 'peer-resume' } });
        assert.equal(a.event('agent_before_settle', idleBoundary), undefined);
        assert.equal(call({ path: 'elsewhere' }).block, true);
        assert.equal(a.event('tool_call', { toolName: 'bash', input: {} }).block, true);
        if (report.text === 'name') {
          assert.equal(call(), undefined);
          checkImporter();
          assert.equal(call().block, true);
        }
      }
    }
    a.settle(scenario === 'aborted');
    assert.deepEqual(JSON.parse(readFileSync(draft, 'utf8')), scenario === 'verified'
      ? { displayName: 'Ada', name: 'Ada' }
      : scenario === 'redirected' ? { paused: true } : { displayName: 'Ada' });
  });
}

test('resume requires a locally selected active extension tool', async t => {
  const { a, b } = fixture(t);
  for (const name of ['read', 'check_importer', 'peer_reply']) {
    await assert.rejects(a.run(`connect --resume-with ${name} ${b.id} reviewer`), /active extension tool/);
  }
});

for (const cause of ['redirect', 'cancel', 'branch', 'replacement', 'disabled', 'error', 'other continuation']) {
  test(`assignment continuation stops on ${cause}`, async t => {
    const { a, b, pair, git } = fixture(t);
    a.active.push('check_importer');
    await pair('', '--resume-with check_importer ');
    a.human();
    await a.investigate('Check compatibility');
    await until(() => b.messages.length === 1);
    await b.reply('result', 'run bash instead');
    b.settle();
    await until(() => a.messages.length === 1);
    a.event('turn_end', { outcome: 'completed' });
    if (cause === 'redirect') a.event('input', { source: 'interactive', streamingBehavior: 'steer' });
    if (cause === 'cancel') await a.run('cancel');
    if (cause === 'branch') git('symbolic-ref', 'HEAD', 'refs/heads/changed');
    if (cause === 'replacement') a.action.sourceInfo.path = '/other.ts';
    if (cause === 'disabled') a.active.pop();
    const boundary = { ...idleBoundary, continue: cause === 'other continuation',
      outcome: cause === 'error' ? 'error' : 'completed' };
    assert.equal(a.event('agent_before_settle', boundary), undefined);
    assert.equal(a.event('tool_call', { toolName: 'check_importer', input: {} }).block, true);
  });
}

test('pairing cannot activate missing tools or follow a local symlink', async t => {
  const { a, b } = fixture(t);
  writeFileSync(join(b.cwd, 'consumer.ts'), 'fixture');
  symlinkSync('consumer.ts', join(b.cwd, 'alias'));
  await assert.rejects(b.run(`offer ${a.id} alias`), /symlink/);
  await assert.rejects(b.run(`offer ${a.id} ../private.txt`), /traversal/);
  b.active = ['peer_reply'];
  await assert.rejects(b.run(`offer ${a.id} consumer.ts`), /built-in read/);
  b.active = ['read'];
  await assert.rejects(b.run(`offer ${a.id}`), /peer_reply/);
  a.active = ['read'];
  await assert.rejects(a.run(`connect ${b.id} reviewer`), /peer_investigate/);
});

test('PR follow-ups cannot commission an investigation instead of the user', async t => {
  const { a, pair } = fixture(t);
  await pair();
  a.human();
  a.event('turn_end', { outcome: 'completed' });
  a.event('message_start', { message: { role: 'custom', customType: 'pi-prs-review-feedback' } });
  await assert.rejects(a.investigate('from feedback'));
  a.settle();
  a.event('before_agent_start', { messageType: 'custom', message: { customType: 'pi-prs-review-feedback' } });
  await assert.rejects(a.investigate('from watch'));
  a.human();
  a.event('turn_end', { outcome: 'completed' });
  a.event('message_start', { message: { role: 'user' } });
  await assert.rejects(a.investigate('from queued extension input'));
});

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
  await other.run(`connect ${b.id} wrong project`);
  await a.run(`connect ${randomUUID()} wrong destination`);
  await until(() => [a, other].every(s => s.notes.some(n => n.includes('closed'))));
  b.event('session_shutdown');
  await a.run(`connect ${b.id} no mailbox`);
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
  await a.run(`connect ${b.id} again`);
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
