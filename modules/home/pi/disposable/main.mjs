import { InteractiveMode, ModelRuntime } from '@earendil-works/pi-coding-agent';
import { open } from './runtime.mjs';

const [, , image, authPath] = process.argv;
if (!image || !authPath || process.argv.length !== 4) throw Error('Use launch.sh');
const models = await ModelRuntime.create({ authPath, modelsPath: null, allowModelNetwork: false });
let runtime;
try {
  const model = models.getModel('openai-codex', 'gpt-6.3-astra');
  if (!model || !models.hasConfiguredAuth(model.provider)) throw Error('Dedicated Codex login required');
  runtime = await open({ image, models, model });
  await new InteractiveMode(runtime).run();
} finally {
  await runtime?.dispose();
  models.dispose();
}
