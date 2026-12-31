import { InteractiveMode, ModelRuntime } from '@earendil-works/pi-coding-agent';
import { open } from './runtime.mjs';

const [, , image, authPath, profile, ...args] = process.argv;
let source, contribution, mobile, state, project;
if ((profile === 'persistent' && args.length === 4) || (profile === 'mobile-resume' && args.length === 6)) {
  const [dir] = args;
  const [action, session, cwd] = args.slice(-3);
  const { snapshot } = await import('./snapshot.mjs');
  source = snapshot(session, cwd);
  const { checkpoint } = await import('./checkpoint.mjs');
  const binding = { session, cwd, commit: source.commit, launcher: source.launcher };
  if (profile === 'mobile-resume') {
    const [, fork, tailscale] = args;
    const { mobilePilot, foreground } = await import('./mobile.mjs');
    mobile = await mobilePilot(fork, foreground(tailscale));
    binding.profile = profile;
  }
  state = checkpoint(dir, action, binding);
} else if (profile === 'mobile' && args.length === 5 && args[2] === 'start') {
  const [fork, tailscale, , id, cwd] = args;
  const { snapshot } = await import('./snapshot.mjs');
  source = snapshot(id, cwd);
  const { mobilePilot, foreground } = await import('./mobile.mjs');
  mobile = await mobilePilot(fork, foreground(tailscale));
} else if (profile === 'contribution' && args.length === 5 && args[2] === 'start') {
  const [python, repo, , id, cwd] = args;
  const { snapshot } = await import('./snapshot.mjs');
  source = snapshot(id, cwd);
  contribution = { python, cwd: repo, base: source.commit };
} else if (profile === 'project' && args.length === 2) {
  const { projectRoot } = await import('./snapshot.mjs');
  project = projectRoot(...args);
} else if (profile === 'restricted' && args.length === 2) {
  const { snapshot } = await import('./snapshot.mjs');
  source = snapshot(...args);
} else if (profile !== 'disposable' || args.length) throw Error('Invalid sandbox invocation');
const models = await ModelRuntime.create({ authPath, modelsPath: null, allowModelNetwork: false });
let runtime;
try {
  const model = models.getModel('openai-codex', 'gpt-6.3-astra');
  if (!model || !models.hasConfiguredAuth(model.provider)) throw Error('Dedicated Codex login required');
  const quitReview = source ? { verifier: contribution } : undefined;
  runtime = await open({ image, models, model, source, quitReview, mobile, state, project });
  const mode = new InteractiveMode(runtime);
  if (quitReview) {
    const { installReview } = await import('./contribution.mjs');
    installReview(mode, quitReview);
  }
  await mode.run();
} finally {
  await runtime?.dispose();
  models.dispose();
  state?.close();
}
