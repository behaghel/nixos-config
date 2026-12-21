// Real Pi dispatch, scripted responses and a disposable, offline model store.
import assert from 'node:assert/strict';
import { join } from 'node:path';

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

  return async function start({ cwd, tools, extensions, next, flags = {}, trusted = true, active = tools, manager = sdk.SessionManager.inMemory(cwd) }) {
    const settingsManager = sdk.SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false } });
    settingsManager.setProjectTrusted(trusted);
    const loader = new sdk.DefaultResourceLoader({ cwd, agentDir, settingsManager,
      noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
      systemPrompt: 'Use only the fictional compatibility fixture.', extensionFactories: extensions,
      additionalExtensionPaths: [extension] });
    await loader.reload();
    assert.deepEqual(loader.getExtensions().errors, []);
    for (const [name, value] of Object.entries(flags)) loader.getExtensions().runtime.flagValues.set(name, value);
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
    assert.deepEqual(session.getActiveToolNames().sort(), active.toSorted());
    return session;
  };
}

export async function quit(session) {
  await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' });
  session.dispose();
}
