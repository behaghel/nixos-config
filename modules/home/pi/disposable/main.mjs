import { InteractiveMode, ModelRuntime } from '@earendil-works/pi-coding-agent';
import { open } from './runtime.mjs';

const [, , image, authPath, profile, ...args] = process.argv;
let source;
if (profile === 'restricted' && args.length === 2) {
  const { snapshot } = await import('./snapshot.mjs');
  source = snapshot(...args);
} else if (profile !== 'disposable' || args.length) throw Error('Invalid sandbox invocation');
const models = await ModelRuntime.create({ authPath, modelsPath: null, allowModelNetwork: false });
let runtime;
try {
  const model = models.getModel('openai-codex', 'gpt-6.3-astra');
  if (!model || !models.hasConfiguredAuth(model.provider)) throw Error('Dedicated Codex login required');
  runtime = await open({ image, models, model, source });
  await new InteractiveMode(runtime).run();
} finally {
  await runtime?.dispose();
  models.dispose();
}
