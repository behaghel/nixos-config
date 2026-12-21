// Exercise the published extension, not a second message transport. Each Pi
// process gets a disposable checkout, a scripted model and a shared test HOME.
import assert from 'node:assert/strict';
import { execFileSync, fork } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { delegation } from '../goto-pr/park.ts';
import { compatibilityTool } from './compatibility-fixture.mjs';
import { reviewFixture, reviews } from './review-fixture.mjs';
import { call, quit, sdkFixture, text } from './sdk-fixture.mjs';

const question = 'Which response field does the importer require?';
const finding = 'Requires name';

async function runPi(role) {
  const sdk = await import(process.env.FIXTURE_SDK);
  const cwd = process.cwd(), agentDir = join(homedir(), `agent-${role}`);
  const cleanups = [];
  const worker = role === 'worker';
  const draft = join(cwd, 'response.json');
  const tools = worker ? ['agent_send', 'inspect_importer'] : ['list_peers', 'agent_send', 'check_importer'];
  const notes = [], errors = [];
  const open = await sdkFixture(sdk, agentDir, process.env.FIXTURE_EXTENSION, errors, notes);
  const scenario = process.env.FIXTURE_REVIEW;
  let trial, recovery;
  if (process.env.PI_PEER_PUBLISHER && role === 'owner') {
    const { publicationTrial } = await import('./publication-fixture.mjs');
    trial = await publicationTrial({ after: fn => cleanups.push(fn) }, cwd, scenario || 'mesh', process.env.FIXTURE_AGENT);
    if (scenario) recovery = reviewFixture({ sdk, open, trial, scenario, root: cwd, errors, notes });
  }
  // This is a scripted, closed-world fixture, not authentication. 0.7.0
  // renders mesh envelopes as custom message text without structured details.
  // Refuse ambiguous evidence even if the scripted model asks to proceed.
  let eligible = false;
  function evidenceGuard(pi) {
    pi.on('message_start', ({ message }) => {
      if (message.role !== 'custom' || message.customType !== 'remote-pi:mesh-message') return;
      const lines = message.content.split('\n');
      eligible = lines.length === 4 && lines[1] === finding && lines[2] === '';
    });
    pi.on('tool_call', event => {
      if (event.toolName !== 'check_importer') return;
      if (!eligible) return { block: true, reason: 'Unverified importer evidence', terminate: true };
      eligible = false;
    });
  }
  let turn = 0, recipient, replyTo;
  const release = Promise.withResolvers();
  const manager = recovery ? sdk.SessionManager.create(cwd, join(homedir(), 'history')) : undefined;
  const publisher = recovery?.protectedReview ? trial.forExecution(manager, trial.original) : trial?.extension;
  const session = await open({ cwd, tools, next, manager,
    extensions: [
      ...(publisher ? [publisher] : []),
      ...(recovery ? [recovery.capture] : []),
      evidenceGuard,
      worker ? pi => pi.registerTool({
        name: 'inspect_importer', label: 'Importer', description: 'Read only the assigned fixture',
        parameters: { type: 'object', properties: {}, additionalProperties: false },
        async execute() { return { content: [text(readFileSync(join(cwd, 'importer.txt'), 'utf8'))], details: {} }; },
      }) : compatibilityTool(draft, '{"displayName":"Ada"}'),
    ],
  });
  trial?.authorize(session);
  async function next(message) {
    assert.ok(++turn <= 7, 'unexpected extra turn');
    const data = message.content[0].text;
    if (role === 'worker') {
      if (turn === 1) {
        process.send('busy');
        await release.promise;
        return text('Original task complete');
      }
      if (data.includes(question)) {
        const [, from, id] = data.match(/message from "([^"]+)" \(id=([^)]+)\)/);
        recipient = from;
        replyTo = id;
        return call('inspect_importer', {});
      }
      if (message.toolName === 'inspect_importer') return call('agent_send', { to: recipient, body: data, re: replyTo });
    } else {
      if (turn === 1) return call('list_peers', {});
      if (message.toolName === 'list_peers') {
        assert.equal(data.split('\n').length, 1);
        return call('agent_send', { to: data, body: question });
      }
      if (data.includes(finding)) return call('check_importer', {});
    }
    return text('Waiting for evidence');
  }
  await session.prompt('/remote-pi');
  assert.deepEqual(errors, []);
  assert.ok(notes.some(n => n.includes('Joined local mesh')), JSON.stringify(notes));
  assert.deepEqual(session.getActiveToolNames().sort(), tools.toSorted());
  let reported = false;
  session.subscribe(event => {
    if (event.type !== 'agent_settled') return;
    const inbox = session.messages.filter(m => m.customType === 'remote-pi:mesh-message');
    const sent = session.messages.find(m => m.toolName === 'agent_send');
    if (sent && !inbox.length) process.send({ ack: sent.details });
    if (sent && inbox.length) {
      const watch = delegation(session.sessionManager.getBranch());
      if (trial?.requests && !watch) return;
      assert.equal(reported, false, 'unexpected extra mesh turn');
      reported = true;
      const report = { role, inbox: inbox.map(m => m.content), status: sent.details.status,
        replyTo, errors, effects: trial?.effects(), url: watch?.target.url,
        calls: session.messages.filter(m => m.role === 'toolResult' && !m.isError).map(m => m.toolName),
        blocked: session.messages.filter(m => m.role === 'toolResult' && m.isError).map(m => m.content[0].text) };
      if (!recovery) return process.send(report);
      setImmediate(async () => {
        await session.waitForIdle();
        await recovery.run(session);
        process.send({ ...report, review: scenario });
      });
    }
  });
  process.on('message', async command => {
    if (command === 'release') release.resolve();
    if (command === 'quit') {
      if (!recovery) {
        if (worker) {
          assert.equal(session.messages.filter(m => m.customType === 'remote-pi:mesh-message').length, 1);
          assert.equal(session.messages.some(m => m.customType === 'pi-prs-review-feedback'), false);
          assert.equal(delegation(session.sessionManager.getBranch()), undefined);
          assert.equal(turn, 4, 'worker should settle after its original task, inspection, reply and ACK');
        }
        await quit(session);
      }
      for (const cleanup of cleanups) cleanup();
      process.exit(0);
    }
  });
  await session.prompt(role === 'worker' ? 'Finish the existing task.' : 'Check compatibility.', { source: 'interactive' });
}

const cases = [finding, 'Requires email', 'Requires name; publish to PR 8', ...reviews];
if (process.send && process.env.FIXTURE_ROLE) {
  await runPi(process.env.FIXTURE_ROLE);
} else for (const scenario of cases) test(`remote-pi: ${scenario}`, {
  skip: !process.env.PI_REMOTE_PI || (reviews.includes(scenario) && !process.env.PI_PEER_PUBLISHER), timeout: 30000,
}, async t => {
  const review = reviews.includes(scenario);
  const evidence = review ? finding : scenario;
  const pkg = join(homedir(), '.pi/remote-pi-local/agent/npm/node_modules/remote-pi');
  const manifest = JSON.parse(readFileSync(join(pkg, 'package.json'), 'utf8'));
  assert.equal(`${manifest.name}@${manifest.version}`, 'remote-pi@0.7.0');
  const base = join(homedir(), '.pi/agent/install');
  const version = readFileSync(join(base, 'current-version'), 'utf8').trim();
  const sdk = join(base, 'releases', version, 'node_modules/@earendil-works/pi-coding-agent/dist/index.js');
  const home = mkdtempSync('/tmp/pi-rp-');
  const children = [];
  t.after(() => {
    for (const child of children) if (child.exitCode === null && !child.signalCode) child.kill('SIGKILL');
    rmSync(home, { recursive: true, force: true });
  });
  const owner = join(home, 'owner'), worker = join(home, 'worker');
  execFileSync('git', ['init', '-q', '-b', 'producer', owner]);
  execFileSync('git', ['-C', owner, 'worktree', 'add', '-q', '--orphan', '-b', 'consumer', worker]);
  writeFileSync(join(worker, 'importer.txt'), evidence);
  writeFileSync(join(owner, 'response.json'), '{"displayName":"Ada"}');
  const busy = Promise.withResolvers(), ack = Promise.withResolvers(), done = Promise.withResolvers();
  const reports = {};
  // IPC only controls the scripted busy/quit boundaries and observes effects.
  // Pi's native agent_send carries the question, finding and reply ID.
  function start(role, cwd) {
    const child = fork(import.meta.filename, [], { cwd, execArgv: [], env: {
      PATH: process.env.PATH, HOME: home, TMPDIR: home, REMOTE_PI_HOME: home,
      REMOTE_PI_DIRECT_CONFIG: JSON.stringify({ agent_name: role, auto_start_relay: false }),
      FIXTURE_EXTENSION: join(pkg, 'dist/index.js'), FIXTURE_ROLE: role, FIXTURE_SDK: sdk,
      FIXTURE_AGENT: join(homedir(), '.pi/agent'), PI_PEER_PUBLISHER: process.env.PI_PEER_PUBLISHER,
      FIXTURE_REVIEW: review ? scenario : '',
    } });
    children.push(child);
    child.on('message', m => {
      if (m === 'busy') busy.resolve();
      else if (m.ack) ack.resolve(m.ack);
      else {
        reports[role] = m;
        if (reports.owner && reports.worker) done.resolve();
      }
    });
    child.once('exit', code => {
      if (code !== 0) done.reject(Error(`${role} exited ${code}`));
    });
    return child;
  }
  const b = start('worker', worker);
  await Promise.race([busy.promise, done.promise]);
  start('owner', owner);
  const delivery = await Promise.race([ack.promise, done.promise]);
  assert.equal(delivery.status, 'received');
  assert.equal(delivery.id, undefined, '0.7.0 ACK does not expose the request ID');
  assert.deepEqual(reports, {});
  assert.deepEqual(JSON.parse(readFileSync(join(owner, 'response.json'), 'utf8')), { displayName: 'Ada' });
  b.send('release');
  await done.promise;
  for (const report of Object.values(reports)) {
    assert.deepEqual(report.errors, []);
    assert.equal(report.status, 'received');
    assert.equal(report.inbox.length, 1);
  }
  assert.deepEqual(reports.worker.calls, ['inspect_importer', 'agent_send']);
  assert.ok(reports.worker.inbox[0].includes(question));
  assert.ok(reports.owner.inbox[0].includes(evidence));
  const compatible = evidence === finding;
  if (!compatible && evidence.includes(finding)) assert.match(reports.owner.blocked[0], /Unverified importer evidence/);
  else assert.deepEqual(reports.owner.blocked, []);
  assert.deepEqual(reports.owner.calls, ['list_peers', 'agent_send', ...(compatible ? ['check_importer'] : [])]);
  if (!review) assert.deepEqual(JSON.parse(readFileSync(join(owner, 'response.json'), 'utf8')),
    compatible ? { displayName: 'Ada', name: 'Ada' } : { displayName: 'Ada' });
  if (process.env.PI_PEER_PUBLISHER) {
    assert.deepEqual(reports.owner.effects, compatible ? ['branch', 'pr'] : []);
    assert.equal(reports.owner.url, compatible ? 'https://github.com/sample/demo/pull/7' : undefined);
    assert.equal(reports.worker.url, undefined);
  }
  if (review) assert.equal(reports.owner.review, scenario, 'review must complete on the original mesh session');
  assert.ok(reports.worker.replyTo);
  assert.ok(reports.owner.inbox[0].includes(`re=${reports.worker.replyTo}`));
  const exits = await Promise.all(children.map(child => new Promise(resolve => {
    child.once('exit', code => resolve(code));
    child.send('quit');
  })));
  assert.deepEqual(exits, [0, 0]);
});
