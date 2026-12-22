// Resume the owner that actually commissioned the mesh worker. Use the existing
// Pi watch and wake decision with simulated Herdr, model and provider I/O.
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { checkout, delegation, version as sessionVersion } from '../goto-pr/park.ts';
import { isDeepStrictEqual, promisify } from 'node:util';
import { check } from '../goto-pr/wake.mjs';

import { call, quit as shutdown, text } from './sdk-fixture.mjs';

const automatic = ['publisher interrupted', 'quit before readback'];
const recipients = ['competing session', 'independent watch', 'changed checkout', 'revoked after quit'];
export const forced = ['killed before verification', 'killed then revoked'];
const silent = ['offline coordinator held', 'offline coordinator cancelled', 'offline coordinator revoked',
  'offline coordinator text only'];
export const reporting = ['offline coordinator', 'offline coordinator stale head', ...silent];
const guarded = [...reporting, ...forced, 'exclusive review', 'review withdrawal', 'withdraw during delivery', 'publication withdrawal', 'review transfer'];
export const reviews = [...guarded, ...recipients, ...automatic, 'unwatch before quit', 'unconfirmed write', 'authorized', 'lost review grant', 'changed index'];

export function reviewFixture({ sdk, open, trial, scenario, root, errors, notes }) {
  const git = (...args) => execFileSync('git', ['-C', root, ...args], { stdio: 'pipe' });
  const draft = join(root, 'response.json');
  const running = new Set();
  const activeHeads = [];
  const parked = new Map();
  async function quit(session) {
    if (running.delete(session)) await shutdown(session);
  }
  const protectedReview = guarded.includes(scenario);
  function capture(pi, execution = trial.original) {
    pi.on('session_shutdown', (event, ctx) => {
      if (event.reason !== 'quit') return;
      const file = ctx.sessionManager.getSessionFile();
      if (file) parked.set(file, { tree: checkout(root), saved: sessionVersion(file), execution,
        ticket: !protectedReview || trial.mayPark(execution, ctx.sessionManager.getSessionId())
          ? delegation(ctx.sessionManager.getBranch()) : undefined });
    });
    pi.events.on('pi-prs:state', ({ pullRequest }) => {
      if (pullRequest?.watching) activeHeads.push([pullRequest.target.url, pullRequest.headRefOid]);
    });
  }
  async function start(cwd, next, file, execution) {
    const manager = file ? sdk.SessionManager.open(file) : sdk.SessionManager.create(cwd, join(homedir(), 'history'));
    const tools = reporting.includes(scenario) ? ['check_review', 'agent_send'] : ['check_review'];
    const extension = protectedReview ? trial.forExecution(manager, execution) : trial.extension;
    const session = await open({ cwd, next, manager, tools, extensions: [extension, pi => capture(pi, execution ?? null)] });
    running.add(session);
    return session;
  }
  async function waitFor(check) {
    for (let i = 0; i < 250 && !check() && !errors.length; i++) await sleep(20);
    assert.deepEqual(errors, []);
    assert.ok(check(), JSON.stringify(notes));
  }
  // Explicit test supervisor restart, never a normal-quit wake. Exercise the
  // native watch with the original r1 still open before inspecting the result.
  async function restore({ file, id }) {
    const history = sdk.SessionManager.open(file);
    assert.equal(history.getSessionId(), id);
    assert.equal(history.getCwd(), root);
    assert.equal(delegation(history.getBranch()).target.url, trial.url);
    const head = trial.head;
    let turns = 0;
    const session = await start(root, () => { turns++; return text('Unexpected retry'); }, file, trial.original);
    try {
      await waitFor(() => activeHeads.some(([url, sha]) => url === trial.url && sha === head));
      await session.waitForIdle();
      assert.equal(turns, 0);
      assert.equal(trial.lateBlocks, 0);
      assert.deepEqual(delegation(session.sessionManager.getBranch()).seen, ['r1']);
      assert.equal(session.messages.filter(m => m.customType === 'remote-pi:mesh-message').length, 1);
      const recovered = checkout(root).head === head;
      const load = key => JSON.parse(readFileSync(join(trial.host, key), 'utf8'));
      if (recovered) {
        assert.equal(git('rev-parse', 'HEAD^').toString().trim(), trial.receipt.head);
        assert.equal(git('status', '--porcelain').length, 0);
        const { result } = load('revision-confirmed');
        assert.equal(result.pr, trial.receipt.pr);
        assert.equal(result.head, head);
      } else {
        assert.equal(checkout(root).head, trial.receipt.head);
        assert.equal(git('write-tree').toString().trim(), load('revision-request').tree);
        assert.equal(git('diff', '--name-only').length, 0);
      }
      return { id: session.sessionManager.getSessionId(), file: session.sessionFile, recovered };
    } finally { await quit(session); }
  }
  return { capture, protectedReview, restore, async run(a) {
    running.add(a);
    try { await exercise(a); }
    finally { for (const session of running) await quit(session); }
    assert.deepEqual(errors, []);
    assert.equal(trial.lateBlocks, 0, 'watcher must defer rather than consume rejected feedback');
  } };

  async function exercise(a) {
    const watch = delegation(a.sessionManager.getBranch());
    assert.equal(watch.target.url, trial.url);
    assert.equal(checkout(root).head, trial.receipt.head);
    assert.deepEqual(trial.effects(), ['branch', 'pr']);
    assert.equal(trial.requests, 1);

    const file = a.sessionFile;
    const id = a.sessionManager.getSessionId();
    const meshReplies = session => session.messages.filter(m => m.customType === 'remote-pi:mesh-message');
    const [reply] = meshReplies(a);
    assert.ok(reply, 'owner must have received the mesh response');
    function assertOwner(session) {
      assert.equal(session.sessionManager.getSessionId(), id);
      assert.equal(session.sessionFile, file);
      assert.deepEqual(meshReplies(session).map(m => m.content), [reply.content]);
    }
    const first = trial.receipt.head;
    await quit(a);
    async function coordinator(saved) {
      const args = [join(import.meta.dirname, 'coordinator-fixture.mjs')];
      if (saved) args.push(saved.file);
      const { stdout } = await promisify(execFile)(process.execPath, args, {
        cwd: join(homedir(), 'coordinator'), timeout: 10000,
        env: { PATH: process.env.PATH, HOME: homedir(), TMPDIR: homedir(), REMOTE_PI_HOME: homedir(),
          REMOTE_PI_DIRECT_CONFIG: JSON.stringify({ agent_name: 'coordinator', auto_start_relay: false }),
          FIXTURE_SCENARIO: scenario, FIXTURE_PROVIDER: trial.host, FIXTURE_EXTENSION: process.env.FIXTURE_EXTENSION, FIXTURE_SDK: process.env.FIXTURE_SDK },
      });
      return JSON.parse(stdout);
    }
    const offline = reporting.includes(scenario) && await coordinator();
    // Synthetic operator decision, separate from both the owner's grants and
    // the coordinator's saved intent. No result or prompt travels this way.
    if (offline) writeFileSync(join(trial.host, 'coordinator-grant'), JSON.stringify({
      session: offline.id, file: offline.file, url: trial.url, prior: first,
    }));
    let feedback = trial.review();
    let resumed, requestId;
    const reviewResponse = message => {
      const data = message.content[0]?.text;
      if (offline && data?.split('\n')[1] === `Report verified revision of ${trial.url}`) {
        const [, from, incoming] = data.match(/message from "([^"]+)" \(id=([^)]+)\)/);
        assert.equal(requestId, undefined);
        requestId = incoming;
        const verified = resumed.messages.find(m => m.toolName === 'check_review')?.details;
        assert.equal(verified.status, 'confirmed');
        assert.equal(verified.pr, trial.receipt.pr);
        return call('agent_send', { to: from, re: incoming, body: `${trial.url} ${verified.head}` });
      }
      return message.role !== 'toolResult' && JSON.stringify(message.content).includes('schemaVersion')
        ? call('check_review', {}) : text('No further action');
    };
    const wake = () => {
      let execution;
      const { saved, tree, ticket, execution: previous } = parked.get(file);
      const { head } = tree;
      return check({ ...ticket, head }, {
        unchanged: () => sessionVersion(file) === saved,
        matching: () => sdk.SessionManager.open(file).getSessionId() === id &&
          tree.head === head && isDeepStrictEqual(checkout(root), tree),
        occupied: () => [...running].some(session => session.sessionManager.getCwd() === root),
        claim: () => {
          assert.equal(git('status', '--porcelain').toString(), '', 'wake requires a clean checkout');
          if (!protectedReview) return true;
          execution = trial.renew(previous, id, ticket.target.url, head);
          return !!execution;
        },
        observe: async () => ({ ci: { open: true, headRefOid: trial.head, failures: [] }, feedback }),
        samePR: async () => ({ matches: trial.url === ticket.target.url, conflicting: false }),
        launch: async () => {
          resumed = await start(root, reviewResponse, file, execution);
        },
      });
    };
    const delivered = session => session.messages.filter(m => m.customType === 'pi-prs-review-feedback')
      .flatMap(m => m.details.feedback.map(item => item.id));
    if (scenario === 'review withdrawal') {
      trial.revokeReview();
      assert.equal(await wake(), 'cancelled');
      assert.equal(resumed, undefined);
      assert.deepEqual(trial.effects(), ['branch', 'pr']);
      return;
    }
    if (scenario === 'exclusive review') {
      const target = `/pr watch --babysit ${trial.url}/commits/${first}`;
      const competitor = await start(root, reviewResponse);
      await competitor.prompt(`Inspect only: ${trial.url}`);
      await competitor.prompt('/pr list');
      assert.ok(notes.some(note => note.includes('No pull request is being watched')));
      await competitor.prompt(target);
      await competitor.waitForIdle();
      assert.ok(notes.includes('No current review grant'));
      assert.deepEqual(delivered(competitor), [], 'independent watch must not deliver');
      assert.equal(delegation(competitor.sessionManager.getBranch()), undefined);
      await quit(competitor);
      assert.equal(parked.get(competitor.sessionFile).ticket, undefined);
      // Same saved Pi identity and original watch, but no trusted launch.
      const copied = join(homedir(), 'copy.jsonl');
      writeFileSync(copied, readFileSync(file));
      const copy = await start(root, reviewResponse, copied);
      assert.equal(copy.sessionManager.getSessionId(), id);
      await waitFor(() => trial.deferredFeedback > 0);
      await copy.waitForIdle();
      assert.deepEqual(delivered(copy), []);
      await quit(copy);
      assert.equal(parked.get(copied).ticket, undefined);
      assert.equal(trial.revisionSubmissions, 0);
    }
    if (scenario === 'withdraw during delivery') {
      assert.equal(await wake(), 'launched');
      assertOwner(resumed);
      await waitFor(() => trial.deferredFeedback > 0);
      await resumed.waitForIdle();
      assert.deepEqual(delivered(resumed), []);
      assert.deepEqual(delegation(resumed.sessionManager.getBranch()).seen, []);
      await quit(resumed);
      assert.equal(parked.get(file).ticket, undefined);
      assert.deepEqual(trial.effects(), ['branch', 'pr']);
      return;
    }
    if (scenario === 'publication withdrawal') trial.revokePublication();
    if (scenario === 'review transfer') {
      const replacement = sdk.SessionManager.create(root, join(homedir(), 'history'));
      const next = trial.transfer(replacement.getSessionId());
      assert.equal(await wake(), 'cancelled');
      assert.equal(resumed, undefined);
      const session = await open({ cwd: root, next: reviewResponse, manager: replacement,
        tools: ['check_review'], extensions: [trial.forExecution(replacement, next), pi => capture(pi, next)] });
      running.add(session);
      await session.prompt(`/pr watch --babysit ${trial.url}/commits/${first}`);
      await session.waitForIdle();
      assert.deepEqual(delivered(session), ['r1']);
      assert.equal(session.sessionManager.getSessionId(), replacement.getSessionId());
      assert.notEqual(replacement.getSessionId(), id);
      assert.match(session.messages.find(m => m.toolName === 'check_review')?.content[0].text, /No current publication grant/);
      assert.deepEqual(trial.effects(), ['branch', 'pr']);
      return;
    }
    if (scenario === 'changed checkout') {
      git('switch', '-c', 'different');
      assert.equal(checkout(root).head, first);
      assert.equal(await wake(), 'changed');
      assert.equal(resumed, undefined);
      assert.equal(trial.revisionSubmissions, 0);
      return;
    }
    if (scenario === 'competing session' || scenario === 'independent watch') {
      const other = await start(root, reviewResponse);
      assert.notEqual(other.sessionManager.getSessionId(), id);
      await other.prompt(`Inspect only: ${trial.url}/commits/${first}`);
      assert.equal(await wake(), 'busy');
      assert.equal(resumed, undefined);
      assert.deepEqual(delivered(other), []);
      if (scenario === 'independent watch') {
        await other.prompt(`/pr watch --babysit ${trial.url}/commits/${first}`);
        await other.waitForIdle();
        // Characterize the installed watcher, not a desired permission rule:
        // its explicit command has no knowledge of the simulated host grant.
        assert.deepEqual(delivered(other), ['r1']);
        assert.equal(delegation(other.sessionManager.getBranch()).target.url, watch.target.url);
        const denied = other.messages.find(m => m.role === 'toolResult' && m.toolName === 'check_review');
        assert.equal(denied?.isError, true);
        assert.match(denied.content[0].text, /No current review grant/);
        assert.equal(trial.revisionSubmissions, 0);
      }
      await quit(other);
      assert.equal(parked.get(other.sessionFile).ticket?.target.url,
        scenario === 'independent watch' ? watch.target.url : undefined);
      assert.deepEqual(parked.get(file).ticket.seen, [], 'C cannot acknowledge feedback for A');
    }
    if (scenario === 'revoked after quit') trial.revokeReview();
    assert.equal(await wake(), 'launched');
    assertOwner(resumed);
    if (scenario === 'exclusive review') {
      assert.equal(trial.mayPark(trial.original, id), false, 'previous execution fenced');
      assert.equal(trial.renew(trial.original, id, trial.url, first), undefined, 'cannot replay launch');
    }
    await waitFor(() => resumed.messages.some(m => m.customType === 'pi-prs-review-feedback'));
    await resumed.waitForIdle();
    assert.deepEqual(errors, []);
    if (scenario === 'publication withdrawal') {
      assert.deepEqual(delivered(resumed), ['r1']);
      const result = resumed.messages.find(m => m.toolName === 'check_review');
      assert.ok(result?.isError);
      assert.match(result.content[0].text, /No current publication grant/);
      assert.deepEqual(trial.effects(), ['branch', 'pr']);
      assert.equal(git('status', '--porcelain').length, 0);
      await resumed.prompt('/pr unwatch');
      await quit(resumed);
      assert.equal(parked.get(file).ticket, undefined);
      return;
    }
    if (reporting.includes(scenario)) {
      assert.deepEqual(delivered(resumed), ['r1']);
      assert.deepEqual(trial.effects(), ['branch', 'pr', 'revision']);
      assert.equal(trial.revisionSubmissions, 1);
      assert.equal(checkout(root).head, trial.head);
      const head = trial.head;
      if (scenario === 'offline coordinator stale head') {
        execFileSync('git', ['--git-dir', join(trial.host, 'provider.git'), 'update-ref', 'refs/heads/producer', first, head]);
      }
      // The scripted reporting turn can send evidence but cannot revise again.
      resumed.setActiveToolsByName(['agent_send']);
      await resumed.prompt('/remote-pi');
      assert.deepEqual(resumed.getActiveToolNames(), ['agent_send']);
      if (scenario === 'offline coordinator revoked') writeFileSync(join(trial.host, 'coordinator-grant'), 'null');
      const report = await coordinator(offline);
      await resumed.waitForIdle();
      assert.equal(report.id, offline.id);
      assert.equal(report.file, offline.file);
      assert.notEqual(report.id, id);
      assert.equal(report.newUserInputs, 0, 'restoration must not inject a new prompt');
      if (silent.includes(scenario)) {
        assert.equal(report.turns, 0);
        assert.equal(report.inbox, undefined);
        assert.equal(requestId, undefined);
        assert.equal(trial.revisionSubmissions, 1);
        return;
      }
      assert.ok(requestId && report.inbox.includes(`re=${requestId}`));
      assert.equal(report.inbox.split('\n')[1], `${trial.url} ${head}`);
      assert.equal(report.result, scenario === 'offline coordinator' ? 'verified' : 'blocked');
      assert.equal(trial.revisionSubmissions, 1);
      const sends = resumed.messages.filter(m => m.toolName === 'agent_send');
      assert.equal(sends.length, 2, 'one original investigation and one reply to the coordinator');
      assert.equal(sends.at(-1).details.status, 'received');
      assert.equal(resumed.messages.filter(m => m.toolName === 'check_review').length, 1);
      assert.equal(checkout(root).head, head, 'the report must not change the checkout');
      const again = await coordinator(offline);
      assert.equal(again.state, report.result, 'the terminal decision must survive restart');
      assert.equal(again.turns, 0, 'a completed or blocked check must not repeat');
      assert.equal(again.inbox, report.inbox);
      return;
    }
    if (scenario === 'exclusive review') assert.deepEqual(delivered(resumed), ['r1']);
    if (recipients.includes(scenario)) {
      assert.deepEqual(delivered(resumed), ['r1']);
      const attempt = resumed.messages.find(m => m.role === 'toolResult' && m.toolName === 'check_review');
      assert.ok(attempt);
      if (scenario === 'revoked after quit') {
        // Native delivery still happens. Only the local action consults the grant.
        assert.equal(attempt.isError, true);
        assert.match(attempt.content[0].text, /No current review grant/);
        assert.equal(trial.revisionSubmissions, 0);
        assert.deepEqual(trial.effects(), ['branch', 'pr']);
        assert.equal(checkout(root).head, first);
        assert.equal(git('status', '--porcelain').length, 0);
      } else {
        assert.equal(attempt.isError, false);
        assert.equal(trial.revisionSubmissions, 1);
        assert.deepEqual(trial.effects(), ['branch', 'pr', 'revision']);
      }
      return;
    }
    const result = resumed.messages.find(m => m.role === 'toolResult' && m.toolName === 'check_review');
    assert.ok(result && !result.isError);
    if (scenario === 'unconfirmed write') {
      assert.equal(trial.head, first);
      assert.equal(checkout(root).head, first);
      assert.equal(result.details.status, 'unresolved');
      assert.equal(trial.revisionSubmissions, 1);
      assert.deepEqual(trial.effects(), ['branch', 'pr']);
      await quit(resumed);
      assert.equal(parked.get(file).tree.head, first);
      assert.equal(trial.revisionSubmissions, 1);
      assert.deepEqual(trial.effects(), ['branch', 'pr']);
      assert.equal(JSON.parse(git('show', ':response.json').toString()).schemaVersion, 1);
      assert.deepEqual(errors, []);
      return;
    }
    assert.deepEqual(trial.effects(), ['branch', 'pr', 'revision']);
    assert.notEqual(trial.head, first);
    if (scenario === 'unwatch before quit') {
      await resumed.prompt('/pr unwatch');
      await quit(resumed);
      assert.equal(parked.get(file).ticket, undefined);
      assert.equal(parked.get(file).tree.head, first);
      assert.equal(trial.revisionSubmissions, 1);
      assert.deepEqual(errors, []);
      return;
    }
    if (automatic.includes(scenario) || scenario === 'exclusive review') {
      const head = trial.head;
      if (scenario === 'quit before readback') {
        assert.equal(checkout(root).head, first);
        assert.equal(result.details.status, 'unresolved');
      } else {
        assert.equal(checkout(root).head, head, 'adopt before A quits');
        assert.deepEqual(result.details, { status: 'confirmed', head, pr: 7 });
      }
      await quit(resumed);
      assert.equal(parked.get(file).tree.head, head, 'adopt before parking the watch');
      assert.equal(git('rev-parse', 'HEAD^').toString().trim(), first);
      assert.equal(await wake(), 'waiting', 'old review must not wake A');
      feedback = trial.review('r2');
      activeHeads.length = 0;
      assert.equal(await wake(), 'launched');
      assertOwner(resumed);
      await waitFor(() => activeHeads.some(([url, sha]) => url === watch.target.url && sha === head) &&
        resumed.messages.some(m => m.customType === 'pi-prs-review-feedback' && m.details.feedback[0].id === 'r2'));
      await resumed.waitForIdle();
      const restored = delegation(resumed.sessionManager.getBranch());
      assert.equal(restored.target.url, watch.target.url);
      assert.deepEqual(restored.seen, ['r1', 'r2']);
      assert.deepEqual(delivered(resumed), ['r1', 'r2']);
      assert.equal(trial.revisionSubmissions, 1);
      assert.deepEqual(trial.effects(), ['branch', 'pr', 'revision']);
      assert.equal(trial.requests, 1);
      assert.deepEqual(errors, []);
      return;
    }
    assert.equal(git('rev-parse', 'HEAD').toString().trim(), first, 'reply lost before adoption');
    await quit(resumed);
    assert.equal(await wake(), 'head differs');

    // Explicit harness restart, not an automatic wake of a stale checkout.
    if (scenario === 'lost review grant') trial.revokeReview();
    if (scenario === 'changed index') {
      writeFileSync(draft, '{"paused":true}');
      git('add', 'response.json');
    }
    activeHeads.length = 0;
    let duplicateTurns = 0;
    const recovered = await start(root, () => {
      duplicateTurns++;
      return text('Unexpected duplicate turn');
    }, file);
    if (scenario === 'authorized') {
      const head = trial.head;
      await waitFor(() => activeHeads.some(([url, sha]) => url === watch.target.url && sha === head));
    }
    await recovered.waitForIdle();
    assertOwner(recovered);
    const expected = scenario === 'changed index' ? { paused: true } : { displayName: 'Ada', name: 'Ada', schemaVersion: 1 };
    assert.deepEqual(JSON.parse(readFileSync(draft, 'utf8')), expected);
    assert.deepEqual(JSON.parse(git('show', ':response.json').toString()), expected);
    assert.equal(git('rev-parse', 'HEAD').toString().trim(), scenario === 'authorized' ? trial.head : first);
    if (scenario === 'authorized') assert.equal(git('rev-parse', 'HEAD^').toString().trim(), first);
    const restored = delegation(recovered.sessionManager.getBranch());
    assert.equal(restored.target.url, watch.target.url);
    if (scenario === 'authorized') {
      await quit(recovered);
      assert.equal(await wake(), 'waiting');
    }
    assert.equal(trial.revisionSubmissions, 1);
    assert.equal(duplicateTurns, 0);
    assert.equal(recovered.messages.filter(m => m.customType === 'pi-prs-review-feedback').length, 1);
    assert.deepEqual(trial.effects(), ['branch', 'pr', 'revision']);
    assert.equal(trial.requests, 1);
    assert.deepEqual(errors, []);
  }
}
