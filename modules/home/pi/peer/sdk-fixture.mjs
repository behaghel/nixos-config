// Real Pi dispatch, scripted responses and a disposable, offline model store.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { loadAttention } from '../goto-pr/park.ts';

// The synthetic publisher controls this checkout; use the installed provider
// to decide whether the saved history actually delegates its PR.
export function delegation(entries, head = '') {
  const url = entries.findLast(e => e.type === 'custom' && e.customType === 'pi-prs-watch-state')?.data?.target?.url;
  if (!url) return;
  const base = process.env.FIXTURE_AGENT;
  const provider = loadAttention(base && join(base, 'git/github.com/behaghel/pi-prs'));
  assert.ok(provider, 'install the portable pi-prs fork');
  const ticket = provider.captureAttention(entries, {url, branch:'producer', head});
  const watch = ticket?.watches.find(w => w.checkout && w.target.url === url);
  if (watch) return {target:watch.target, seen:watch.feedbackIds, ticket};
}

const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
export const call = (name, args) => ({ type: 'toolCall', id: name, name, arguments: args });
export const text = value => ({ type: 'text', text: value });

export async function sdkFixture(sdk, agentDir, extension, errors, notes) {
  const modelRuntime = await sdk.ModelRuntime.create({ authPath: join(agentDir, 'auth.json'),
    modelsPath: join(agentDir, 'models.json'), modelsStorePath: join(agentDir, 'store.json'),
    refreshOnCreate: false, allowModelNetwork: false });
  modelRuntime.registerProvider('local-test', { api: 'openai-completions', baseUrl: 'https://test.invalid',
    apiKey: 'fixture', models: [{ id: 'fake', name: 'fake', reasoning: false, input: ['text'],
      cost, contextWindow: 128000, maxTokens: 1024 }] });

  return async function start({ cwd, tools, extensions, next, manager = sdk.SessionManager.inMemory(cwd) }) {
    const settingsManager = sdk.SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false } });
    const loader = new sdk.DefaultResourceLoader({ cwd, agentDir, settingsManager,
      noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
      systemPrompt: 'Use only the fictional compatibility fixture.', extensionFactories: extensions,
      additionalExtensionPaths: [extension] });
    await loader.reload();
    assert.deepEqual(loader.getExtensions().errors, []);
    const { session } = await sdk.createAgentSession({ cwd, agentDir, modelRuntime,
      model: modelRuntime.getModel('local-test', 'fake'), settingsManager, resourceLoader: loader,
      sessionManager: manager, tools });
    session.agent.streamFunction = async (model, context) => {
      const part = await next(context.messages.at(-1));
      const message = { role: 'assistant', content: [part], api: model.api, provider: model.provider,
        model: model.id, usage: { ...cost, totalTokens: 0, cost }, timestamp: Date.now(),
        stopReason: part.type === 'toolCall' ? 'toolUse' : 'stop' };
      return { async *[Symbol.asyncIterator]() { yield { type: 'done', reason: message.stopReason, message }; },
        result: async () => message };
    };
    await session.bindExtensions({ mode: 'tui', onError: err => errors.push(err),
      uiContext: { notify: note => notes.push(note), setStatus() {}, setWidget() {} } });
    assert.deepEqual(session.getActiveToolNames().sort(), tools.toSorted());
    return session;
  };
}

export async function quit(session) {
  await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' });
  session.dispose();
}
