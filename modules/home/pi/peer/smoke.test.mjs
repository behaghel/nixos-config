// Real Pi dispatch and peer sockets; scripted model responses and fictional data.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { checkout, delegation, version as sessionVersion } from '../goto-pr/park.ts';
import { isDeepStrictEqual } from 'node:util';
import { check } from '../goto-pr/wake.mjs';

const options = { skip: !process.env.PI_PEER_SMOKE, timeout: 20000 };
const call = (name, args) => ({ type: 'toolCall', id: name, name, arguments: args });
const text = value => ({ type: 'text', text: value });
const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

function scripted(next) {
  return async (model, context) => {
    const part = next(context.messages.at(-1));
    const message = { role: 'assistant', content: [part], api: model.api, provider: model.provider,
      model: model.id, usage: { ...cost, totalTokens: 0, cost }, timestamp: Date.now(),
      stopReason: part.type === 'toolCall' ? 'toolUse' : 'stop' };
    return {
      async *[Symbol.asyncIterator]() { yield { type: 'done', reason: message.stopReason, message }; },
      result: async () => message,
    };
  };
}

const automatic = ['publisher interrupted', 'quit before readback'];
const recipients = ['competing session', 'independent watch', 'changed checkout', 'revoked after quit'];
const reviews = [...recipients, ...automatic, 'unwatch before quit', 'unconfirmed write', 'authorized', 'lost review grant', 'changed index'];
const handoffs = [...reviews, 'revoked', 'review revoked', 'unrelated PR', 'moving head'];
for (const scenario of ['compatible correction', 'blocker', 'different finding', 'stale draft', ...handoffs]) {
  const publish = handoffs.includes(scenario);
  const review = reviews.includes(scenario);
  test(`Pi SDK peer continuation: ${scenario}`, {
    ...options, skip: options.skip || (publish && !process.env.PI_PEER_PUBLISHER),
  }, async t => {
    const base = join(homedir(), '.pi/agent/install');
    const version = readFileSync(join(base, 'current-version'), 'utf8').trim();
    const sdk = await import(join(base, 'releases', version, 'node_modules/@earendil-works/pi-coding-agent/dist/index.js'));
    const sandbox = mkdtempSync(join(tmpdir(), 'peer-sdk-'));
    t.after(() => rmSync(sandbox, { recursive: true, force: true }));
    const root = join(sandbox, 'producer');
    const worker = join(sandbox, 'consumer');
    const git = (...args) => execFileSync('git', ['-C', root, ...args], { stdio: 'pipe' });
    execFileSync('git', ['init', '-q', '-b', 'producer', root]);
    git('worktree', 'add', '--orphan', '-b', 'consumer', worker);
    const draft = join(root, 'response.json');
    const original = '{"displayName":"Ada"}';
    writeFileSync(draft, original);
    const finding = scenario === 'different finding' ? 'Requires email' : 'Requires name';
    writeFileSync(join(worker, 'importer.txt'), finding);
    const imports = row => row.name === 'Ada';
    let trial;
    if (process.env.PI_PEER_PUBLISHER && scenario !== 'compatible correction') {
      const { publicationTrial } = await import('./publication-fixture.mjs');
      trial = await publicationTrial(t, root, scenario);
    }
    const errors = [], notes = [];
    let checks = 0;
    const modelRuntime = await sdk.ModelRuntime.create({ authPath: join(sandbox, 'auth.json'),
      modelsPath: join(sandbox, 'models.json'), modelsStorePath: join(sandbox, 'store.json'),
      refreshOnCreate: false, allowModelNetwork: false });
    modelRuntime.registerProvider('local-test', { api: 'openai-completions', baseUrl: 'https://test.invalid',
      apiKey: 'fixture', models: [{ id: 'fake', name: 'fake', reasoning: false, input: ['text'],
        cost, contextWindow: 128000, maxTokens: 1024 }] });

    function compatibilityTool(pi) {
      pi.registerTool({
        name: 'check_importer', label: 'Compatibility', description: 'Check the fixed local draft',
        parameters: { type: 'object', properties: {}, additionalProperties: false },
        async execute() {
          checks++;
          const current = readFileSync(draft, 'utf8');
          if (current !== original) return { content: [text('Draft changed')], details: {} };
          const row = JSON.parse(current);
          const candidate = { ...row, name: row.displayName };
          if (imports(row) || !imports(candidate)) throw Error('Compatibility fix not verified');
          writeFileSync(draft, JSON.stringify(candidate));
          return { content: [text('Verified compatibility correction')], details: { verified: true } };
        },
      });
    }

    const running = new Set();
    const activeHeads = [];
    const parked = new Map();
    async function quit(session) {
      if (!running.delete(session)) return;
      await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' });
      session.dispose();
    }
    async function start(cwd, next, file) {
      const settingsManager = sdk.SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false } });
      const loader = new sdk.DefaultResourceLoader({ cwd, agentDir: cwd, settingsManager,
        noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
        systemPrompt: 'Fixture', additionalExtensionPaths: [fileURLToPath(new URL('./index.ts', import.meta.url))],
        extensionFactories: [
          ...(trial ? [trial.extension] : []),
          ...(review && cwd === root ? [pi => {
            // Mirror the snapshot boundary without touching real Herdr tickets.
            pi.on('session_shutdown', (event, ctx) => {
              if (event.reason !== 'quit') return;
              const file = ctx.sessionManager.getSessionFile();
              if (file) parked.set(file, { tree: checkout(root), saved: sessionVersion(file),
                ticket: delegation(ctx.sessionManager.getBranch()) });
            });
            pi.events.on('pi-prs:state', ({ pullRequest }) => {
              if (pullRequest?.watching) activeHeads.push([pullRequest.target.url, pullRequest.headRefOid]);
            });
          }] : []),
          ...(cwd === root ? [compatibilityTool] : []),
        ],
      });
      await loader.reload();
      assert.deepEqual(loader.getExtensions().errors, []);
      const { session } = await sdk.createAgentSession({ cwd, agentDir: cwd, modelRuntime,
        model: modelRuntime.getModel('local-test', 'fake'), settingsManager, resourceLoader: loader,
        sessionManager: file ? sdk.SessionManager.open(file) : review && cwd === root
          ? sdk.SessionManager.create(cwd, join(sandbox, 'history')) : sdk.SessionManager.inMemory(cwd),
        tools: cwd === root ? ['peer_investigate', 'check_importer', ...(review ? ['check_review'] : [])]
          : ['read', 'peer_reply'] });
      running.add(session);
      t.after(() => quit(session));
      session.agent.streamFunction = scripted(next);
      await session.bindExtensions({ mode: 'tui', onError: err => errors.push(err),
        uiContext: { notify: note => notes.push(note) } });
      return session;
    }

    let relevant = false;
    const a = await start(root, message => {
      const data = JSON.stringify(message.content);
      if (message.role === 'toolResult' || data.includes('babysit')) return text('Tool finished');
      if (data.includes('Resume only the original assignment')) {
        return relevant ? call('check_importer', {}) : text('No corresponding local check');
      }
      if (data.includes('Peer data')) {
        relevant = data.includes('Requires name');
        return text('Assessment complete');
      }
      return call('peer_investigate', { text: 'Which field is required?' });
    });
    const b = await start(worker, message => {
      if (message.role !== 'toolResult') return call('read', { path: 'importer.txt' });
      if (scenario === 'stale draft') writeFileSync(draft, '{"paused":true}');
      if (scenario === 'blocker') return text('No answer');
      return call('peer_reply', { kind: 'result', text: message.content[0].text });
    });
    async function waitFor(check) {
      for (let i = 0; i < 250 && !check() && !errors.length; i++) await sleep(20);
      assert.deepEqual(errors, []);
      assert.ok(check(), JSON.stringify({ notes, a: a.messages, b: b.messages }));
    }
    trial?.authorize(a, b);
    await b.prompt(`/peer offer ${a.sessionManager.getSessionId()} importer.txt`);
    await a.prompt(`/peer connect --resume-with check_importer ${b.sessionManager.getSessionId()} compatibility`);
    await waitFor(() => notes.some(note => note.includes('Connected')));
    await a.prompt('Keep the response compatible with the importer.', { source: 'interactive' });
    await waitFor(() => a.messages.some(m => m.customType === 'live-peer'));
    await Promise.all([a.waitForIdle(), b.waitForIdle()]);
    assert.deepEqual(errors, []);
    const report = a.messages.find(m => m.customType === 'live-peer');
    assert.ok(report.content.includes(scenario === 'blocker' ? 'without submitting a reply' : finding));
    assert.equal(a.messages.filter(m => m.customType === 'peer-resume').length, scenario === 'blocker' ? 0 : 1);
    assert.equal(checks, scenario === 'blocker' || scenario === 'different finding' ? 0 : 1);
    assert.deepEqual(JSON.parse(readFileSync(draft, 'utf8')), scenario === 'stale draft' ? { paused: true }
      : publish || scenario === 'compatible correction' ? { displayName: 'Ada', name: 'Ada' } : { displayName: 'Ada' });
    if (!trial) return;
    if (!publish) {
      assert.deepEqual(trial.effects(), []);
      assert.equal(trial.requests, 0);
      return;
    }
    await waitFor(() => trial.finished || delegation(a.sessionManager.getBranch()) ||
      notes.some(note => note.includes('Cannot watch pull request')));
    await a.waitForIdle();
    const watch = delegation(a.sessionManager.getBranch());
    assert.equal(watch?.target.url, review ? 'https://github.com/sample/demo/pull/7' : undefined);
    assert.equal(delegation(b.sessionManager.getBranch()), undefined);
    if (review || ['unrelated PR', 'review revoked'].includes(scenario)) {
      assert.equal(trial.peerRefused, true, 'reject B with the exact receipt before A requests the watch');
      assert.equal(git('rev-parse', 'HEAD').toString().trim(), trial.receipt.head);
    } else {
      assert.equal(git('rev-parse', 'HEAD').toString().trim(), trial.base);
    }
    assert.equal(trial.requests, review || scenario === 'unrelated PR' ? 1 : 0);
    assert.deepEqual(trial.effects(), scenario === 'revoked' ? [] : ['branch', 'pr']);
    assert.deepEqual(errors, []);
    if (!review) return;
    const peerMessages = b.messages.length;

    const file = a.sessionFile;
    const id = a.sessionManager.getSessionId();
    const first = trial.receipt.head;
    await quit(a);
    let feedback = trial.review();
    let resumed;
    const reviewResponse = message => message.role !== 'toolResult' &&
      JSON.stringify(message.content).includes('schemaVersion')
      ? call('check_review', {}) : text('No further action');
    const wake = () => {
      const { saved, tree, ticket } = parked.get(file);
      const { head } = tree;
      return check({ ...ticket, head }, {
        unchanged: () => sessionVersion(file) === saved,
        matching: () => sdk.SessionManager.open(file).getSessionId() === id &&
          tree.head === head && isDeepStrictEqual(checkout(root), tree),
        occupied: () => [...running].some(session => session.sessionManager.getCwd() === root),
        claim: () => !git('status', '--porcelain').length,
        observe: async () => ({ ci: { open: true, headRefOid: trial.head, failures: [] }, feedback }),
        samePR: async () => ({ matches: trial.url === ticket.target.url, conflicting: false }),
        launch: async () => {
          resumed = await start(root, reviewResponse, file);
        },
      });
    };
    const delivered = session => session.messages.filter(m => m.customType === 'pi-prs-review-feedback')
      .flatMap(m => m.details.feedback.map(item => item.id));
    if (scenario === 'changed checkout') {
      git('switch', '-c', 'different');
      assert.equal(checkout(root).head, first);
      assert.equal(await wake(), 'changed');
      assert.equal(resumed, undefined);
      assert.deepEqual(delivered(b), []);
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
    assert.equal(resumed.sessionManager.getSessionId(), id);
    await waitFor(() => resumed.messages.some(m => m.customType === 'pi-prs-review-feedback'));
    await resumed.waitForIdle();
    assert.deepEqual(errors, []);
    if (recipients.includes(scenario)) {
      assert.deepEqual(delivered(b), []);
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
    if (automatic.includes(scenario)) {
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
      assert.equal(resumed.sessionManager.getSessionId(), id);
      await waitFor(() => activeHeads.some(([url, sha]) => url === watch.target.url && sha === head) &&
        resumed.messages.some(m => m.customType === 'pi-prs-review-feedback' && m.details.feedback[0].id === 'r2'));
      await resumed.waitForIdle();
      const restored = delegation(resumed.sessionManager.getBranch());
      assert.equal(restored.target.url, watch.target.url);
      assert.deepEqual(restored.seen, ['r1', 'r2']);
      assert.equal(trial.revisionSubmissions, 1);
      assert.deepEqual(trial.effects(), ['branch', 'pr', 'revision']);
      assert.equal(trial.requests, 1);
      assert.equal(b.messages.length, peerMessages);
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
    assert.equal(recovered.sessionManager.getSessionId(), id);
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
    assert.equal(b.messages.length, peerMessages);
    assert.equal(recovered.messages.filter(m => m.customType === 'pi-prs-review-feedback').length, 1);
    assert.equal(delegation(b.sessionManager.getBranch()), undefined);
    assert.deepEqual(trial.effects(), ['branch', 'pr', 'revision']);
    assert.equal(trial.requests, 1);
    assert.deepEqual(errors, []);
  });
}
