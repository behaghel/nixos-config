// Real Pi dispatch and peer sockets; scripted model responses and fictional data.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { delegation } from '../goto-pr/park.ts';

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

const handoffs = ['authorized', 'revoked', 'review revoked', 'unrelated PR', 'moving head'];
for (const scenario of ['compatible correction', 'blocker', 'different finding', 'stale draft', ...handoffs]) {
  const publish = handoffs.includes(scenario);
  test(`Pi SDK peer continuation: ${scenario}`, {
    ...options, skip: options.skip || (publish && !process.env.PI_PEER_PUBLISHER),
  }, async t => {
    const base = join(homedir(), '.pi/agent/install');
    const version = readFileSync(join(base, 'current-version'), 'utf8').trim();
    const sdk = await import(join(base, 'releases', version, 'node_modules/@earendil-works/pi-coding-agent/dist/index.js'));
    const root = mkdtempSync(join(tmpdir(), 'peer-sdk-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const git = (...args) => execFileSync('git', ['-C', root, ...args], { stdio: 'pipe' });
    git('init', '-b', 'producer');
    git('worktree', 'add', '--orphan', '-b', 'consumer', 'consumer');
    const worker = join(root, 'consumer');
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
    const modelRuntime = await sdk.ModelRuntime.create({ authPath: join(root, 'auth.json'),
      modelsPath: join(root, 'models.json'), modelsStorePath: join(root, 'store.json'),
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

    async function start(cwd, next) {
      const settingsManager = sdk.SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false } });
      const loader = new sdk.DefaultResourceLoader({ cwd, agentDir: cwd, settingsManager,
        noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
        systemPrompt: 'Fixture', additionalExtensionPaths: [fileURLToPath(new URL('./index.ts', import.meta.url))],
        extensionFactories: [
          ...(trial ? [trial.extension] : []),
          ...(cwd === root ? [compatibilityTool] : []),
        ],
      });
      await loader.reload();
      assert.deepEqual(loader.getExtensions().errors, []);
      const { session } = await sdk.createAgentSession({ cwd, agentDir: cwd, modelRuntime,
        model: modelRuntime.getModel('local-test', 'fake'), settingsManager, resourceLoader: loader,
        sessionManager: sdk.SessionManager.inMemory(cwd),
        tools: cwd === root ? ['peer_investigate', 'check_importer'] : ['read', 'peer_reply'] });
      t.after(async () => {
        await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' });
        session.dispose();
      });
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
    assert.equal(watch?.target.url, scenario === 'authorized' ? 'https://github.com/sample/demo/pull/7' : undefined);
    assert.equal(delegation(b.sessionManager.getBranch()), undefined);
    if (['authorized', 'unrelated PR', 'review revoked'].includes(scenario)) {
      assert.equal(trial.peerRefused, true, 'reject B with the exact receipt before A requests the watch');
      assert.equal(git('rev-parse', 'HEAD').toString().trim(), trial.receipt.head);
    } else {
      assert.equal(git('rev-parse', 'HEAD').toString().trim(), trial.base);
    }
    assert.equal(trial.requests, ['authorized', 'unrelated PR'].includes(scenario) ? 1 : 0);
    assert.deepEqual(trial.effects(), scenario === 'revoked' ? [] : ['branch', 'pr']);
    assert.deepEqual(errors, []);
  });
}
