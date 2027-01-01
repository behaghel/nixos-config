import { VM, nativeMounts } from '@earendil-works/gondolin';
import {
  createAgentSession, createAgentSessionRuntime, DefaultResourceLoader, SessionManager, SettingsManager,
  createReadToolDefinition, createWriteToolDefinition, createEditToolDefinition, createLsToolDefinition,
  createFindToolDefinition, createGrepToolDefinition, createBashToolDefinition,
} from '@earendil-works/pi-coding-agent';
import * as files from './node_modules/guest-files.mjs';

const cwd = '/workspace';

function guestShell(vm) {
  return {
    // Neither the host cwd nor Pi's shell environment crosses this boundary.
    async exec(command, _cwd, { onData, signal, timeout = 60 }) {
      const limit = AbortSignal.timeout(Math.max(1, Math.min(120000, Math.floor(timeout * 1000))));
      const proc = vm.exec(['/bin/bash', '-c', command], {
        cwd, signal: signal ? AbortSignal.any([signal, limit]) : limit, stdout: 'pipe', stderr: 'pipe',
      });
      try {
        // Drain both streams, but don't spill oversized output to a host file.
        let remaining = 32000;
        let lines = 1800;
        for await (const { data } of proc.output()) {
          if (!remaining) continue;
          let end = Math.min(remaining, data.length);
          for (let i = 0; i < end; i++) {
            if (data[i] === 10 && --lines === 0) { end = i; break; }
          }
          onData(data.subarray(0, end));
          remaining -= end;
          if (end < data.length || !remaining) {
            onData(Buffer.from('\n[guest output truncated]'));
            remaining = 0;
          }
        }
        return { exitCode: (await proc).exitCode };
      } catch (error) {
        if (signal?.aborted) throw Error('aborted');
        if (limit.aborted) throw Error(`timeout:${timeout}`);
        throw error;
      }
    },
  };
}

function guestTools(vm, operations) {
  const edit = createEditToolDefinition(cwd, { operations: files.createGondolinEditOps(vm, cwd) });
  // The pending native preview opens the path on the Mac. Render only the
  // header until the guest produces the actual diff for renderResult.
  const header = edit.renderCall;
  edit.renderCall = (args, theme, context) => header(args, theme, { ...context, argsComplete: false });
  return [
    edit,
    createBashToolDefinition(cwd, { operations, exposeSessionEnvironment: false }),
    createReadToolDefinition(cwd, { operations: files.createGondolinReadOps(vm, cwd) }),
    createWriteToolDefinition(cwd, { operations: files.createGondolinWriteOps(vm, cwd) }),
    createLsToolDefinition(cwd, { operations: files.createGondolinLsOps(vm, cwd) }),
    createFindToolDefinition(cwd, { operations: files.createGondolinFindOps(vm, cwd) }),
    // Pi's grep operations alone would still spawn host rg.
    { ...createGrepToolDefinition(cwd), execute: (_, args, signal) => files.executeGondolinGrep(vm, cwd, args, signal) },
  ];
}

async function projectMount({ root, hidden }) {
  const { privateName } = await import('./snapshot.mjs');
  const fold = path => path.normalize('NFC').toLowerCase();
  const blocked = new Set(hidden.map(fold));
  const parents = new Set(['']);
  for (const path of blocked) {
    const parts = path.split('/');
    while (parts.length > 1) { parts.pop(); parents.add(parts.join('/')); }
  }
  const provider = nativeMounts.host(root, { hide: hidden.map(path => `/${path}`) });
  const deny = () => { throw Object.assign(Error('Project operation denied'), { code: 'EACCES' }); };
  return { mounts: { '/workspace': provider }, hooks: {
    before({ op, path, oldPath, newPath }) {
      if (op === 'symlink' || op === 'link') deny();
      for (const raw of [path, oldPath, newPath]) {
        if (!raw || (raw !== '/workspace' && !raw.startsWith('/workspace/'))) continue;
        if (/\p{Default_Ignorable_Code_Point}/u.test(raw)) deny();
        const name = fold(raw.slice('/workspace/'.length));
        // Renaming a parent could expose hidden children under a new name;
        // changing its permissions could grant other host users access.
        if (['rename', 'chmod', 'rmdir'].includes(op) && parents.has(name)) deny();
        let prefix = '';
        for (const part of name.split('/')) {
          prefix = prefix ? `${prefix}/${part}` : part;
          if (privateName(part) || blocked.has(prefix)) deny();
        }
      }
    },
  } };
}

export async function open({ image, models, model, source, quitReview, mobile, state, project }) {
  if (project && (source || quitReview || mobile || state)) throw Error('Incompatible Project options');
  const profile = project ? 'Project' : state?.files ? 'Resumed Restricted' : source ? 'Restricted' : 'Disposable';
  const revision = source ? ` · ${source.commit.slice(0, 12)}` : '';
  const access = project ? 'public HTTP/S · LIVE worktree'
    : `guest offline${revision} · ${quitReview ? 'review on quit' : 'discarded on exit'}`;
  const status = `${profile} · Linux · ${access}`;
  const network = project ? (await import('./network.mjs')).projectNetwork() : {};
  // Gondolin 0.15.0's krun runner adds an implicit host socket transport
  // when the network device is absent. Never auto-select a backend here.
  const vm = await VM.create({ sandbox: { imagePath: image, vmm: project ? 'krun' : 'qemu', netEnabled: !!project }, ...network,
    vfs: project ? await projectMount(project) : null, cpus: 1, memory: '512M', startTimeoutMs: 20000, sessionLabel: `Pi ${profile}` });
  try {
    const workspace = project ? 'test -d /workspace' : 'mkdir /workspace';
    const interfaces = project ? 'eth0\nlo' : 'lo';
    const ready = await vm.exec(`set -e; test "$(ls -1 /sys/class/net)" = "${interfaces}"; ${workspace}; uname -sm`);
    if (ready.exitCode || ready.stdout.trim() !== 'Linux aarch64') throw Error('Guest preflight failed');
    if (!project) {
      // A loopback-only interface list does not exclude virtio-vsock (19).
      // Check the trusted base image before importing any workspace or history.
      const devices = await vm.exec('cat /sys/bus/virtio/devices/*/device');
      const ids = devices.stdout.trim().split(/\s+/);
      if (devices.exitCode || ids.some(id => !/^(?:0x)?[0-9a-f]+$/i.test(id) || Number.parseInt(id, 16) === 19))
        throw Error('Offline guest device check failed');
    }
    if (source) {
      const { importSnapshot } = await import('./snapshot.mjs');
      await importSnapshot(vm, state?.files ? state : source);
    }
    const operations = guestShell(vm);
    const customTools = guestTools(vm, operations);
    const tools = customTools.map(t => t.name).sort();
    const agentDir = process.env.PI_CODING_AGENT_DIR;
    const settingsManager = SettingsManager.inMemory();
    const review = source ? await import('./patch.mjs') : undefined;
    let phone;
    if (quitReview) {
      quitReview.read = async () => review.candidate(source, await review.scanGuest(vm));
      quitReview.save = patch => review.savePatch(source.commit, patch);
      if (state) {
        quitReview.canKeepPhone = () => phone?.paired();
        quitReview.suspend = async withPhone => {
          const files = await review.scanGuest(vm);
          // No event-loop gap between capturing replay state and closing the hub.
          state.save(files, withPhone ? phone.capture() : undefined);
          phone?.stop();
        };
        quitReview.forget = state.forget;
      }
    }
    function controls(pi) {
      if (mobile) phone = mobile(pi, () => !!quitReview?.busy, state);
      if (review) review.registerReview(pi, source, () => review.scanGuest(vm));
      pi.on('session_start', (_, ctx) => ctx.ui.setStatus('gondolin', status));
      pi.on('session_shutdown', async ({ reason }) => { if (reason !== 'reload') await vm.close(); });
      const refuse = (_, ctx) => {
        ctx.ui.notify(project ? 'Project edits persist on the host. Session replacement disabled.' : source ? 'Restricted start only. Use /quit to review guest changes.' : 'Quit and relaunch for a fresh disposable workspace.', 'warning');
        return { cancel: true };
      };
      pi.on('session_before_switch', refuse);
      pi.on('session_before_fork', refuse);
      pi.on('user_bash', () => ({ operations }));
      pi.registerCommand('gondolin', { description: 'Guest status', handler: (_, ctx) => ctx.ui.notify(`${status} · ${cwd}`) });
    }
    const resourceLoader = new DefaultResourceLoader({
      cwd: process.cwd(), agentDir, settingsManager, extensionFactories: [{ name: `gondolin-${profile.toLowerCase()}`, factory: controls }],
      noExtensions: true, noSkills: true, noThemes: true, noPromptTemplates: true, noContextFiles: true,
      appendSystemPrompt: [],
      systemPrompt: project ? 'You are in a Project Linux VM with public HTTP and HTTPS access. Do not send private data. /workspace is the managed worktree root. Changes write through to the host immediately. No Git, links or dotfiles. Other guest files are temporary.' : `You are a coding agent in a ${profile.toLowerCase()} Linux VM. Work in ${cwd}.${source ? ` The files are a copy of commit ${source.commit}, without Git history.` : ''} No guest network or host mounts. Files are discarded on exit.`,
    });
    await resourceLoader.reload();
    const loaded = resourceLoader.getExtensions();
    if (loaded.errors.length || loaded.extensions.length !== 1) throw Error(`${profile} controls unavailable`);
    return await createAgentSessionRuntime(async opts => {
      if (opts.sessionStartEvent?.reason !== 'startup' && opts.sessionStartEvent) throw Error('Session replacement disabled');
      const services = { ...opts, resourceLoader, settingsManager, modelRuntime: models };
      const result = await createAgentSession({ ...services, model, tools, customTools });
      const { session } = result;
      if (session.getActiveToolNames().sort().join() !== tools.join() ||
          session.getAllTools().some(t => t.sourceInfo.source !== 'sdk')) throw Error('Unexpected Pi tools');
      // executeBash normally defaults to local execution if user_bash is
      // absent. Pin the backend independently of all reloadable hooks.
      const execute = session.executeBash.bind(session);
      session.executeBash = (command, chunk, options) => execute(command, chunk, { ...options, operations });
      return { ...result, services, diagnostics: [] };
    }, { cwd, agentDir, sessionManager: state?.manager ?? SessionManager.inMemory(cwd) });
  } catch (error) {
    await vm.close();
    throw error;
  }
}
