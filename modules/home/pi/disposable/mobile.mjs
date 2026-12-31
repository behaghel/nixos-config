// One fictional assignment, one pairing, one temporary Pi process. Never load
// the normal mobile extension, its voice integrations or its machine settings.
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

export function preflight(state, config) {
  const host = state.Self.DNSName.replace(/\.$/, '');
  if (state.BackendState !== 'Running' || !/^[a-z0-9.-]+\.ts\.net$/.test(host) ||
      !state.CertDomains.includes(host) || ['TCP', 'Web', 'Foreground', 'AllowFunnel'].some(k => Object.keys(config[k] ?? {}).length))
    throw Error('Check tailnet HTTPS and existing Serve configuration');
  return `https://${host}:9443`;
}

export function foreground(tailscale) {
  const status = (...args) => JSON.parse(execFileSync(tailscale, [...args, 'status', '--json'],
    { timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] }));
  return async (port, ended) => {
    const origin = preflight(status(), status('serve'));
    const base = `http://127.0.0.1:${port}`;
    const child = spawn(tailscale, ['serve', '--https=9443', base], { stdio: 'ignore' });
    const stop = () => child.kill('SIGINT');
    child.once('error', ended);
    child.once('exit', ended);
    try {
      for (let i = 0; i < 15; i++) {
        await sleep(350);
        if (child.exitCode !== null || child.signalCode) break;
        const entries = Object.values(status('serve').Foreground ?? {});
        const host = new URL(origin).host;
        if (entries.length === 1 && entries[0].TCP?.['9443']?.HTTPS &&
            entries[0].Web?.[host]?.Handlers?.['/']?.Proxy === base && !entries[0].AllowFunnel?.[host])
          return { origin, stop };
      }
      throw Error('Foreground HTTPS did not start');
    } catch (error) { stop(); throw error; }
  };
}

function showCode(qr, ctx, grant) {
  return ctx.ui.custom((_tui, _theme, _keys, done) => {
    grant.dismiss = () => done();
    return {
      invalidate() {}, handleInput() { done(); },
      render(width) {
        if (width < qr.width) return ['Widen terminal for QR'.slice(0, width)];
        return ['Scan privately · any key hides QR', ...qr.lines];
      },
    };
  });
}

export async function mobilePilot(fork, expose, pair) {
  const git = (...args) => execFileSync('git', ['-C', fork, ...args], { encoding: 'utf8', timeout: 5000 }).trim();
  if (git('rev-parse', 'HEAD') !== '1d549c3b1f7b4cf13cbf0e17596765877cde0c21' ||
      git('status', '--porcelain', '--untracked-files=all', '--', 'src', 'web', 'packages', 'package.json', 'package-lock.json'))
    throw Error('Expected the reviewed Pi Mobile fork and unchanged runtime files');
  process.env.PI_MOBILE_TAILSCALE = 'off';
  process.env.PI_MOBILE_DISCLOSURE = 'conversation';
  const load = name => import(pathToFileURL(`${fork}/src/${name}.ts`));
  const [{ Hub }, { Bridge }, { qrLines }] = await Promise.all(['hub', 'bridge', 'qr'].map(load));
  class ExpenseBridge extends Bridge {
    info() { return { ...super.info(), name: 'Expense tracker' }; }
  }
  let used = false;
  return function mobile(pi) {
    let active;
    function stop() {
      const grant = active;
      if (!grant) return;
      active = undefined;
      clearTimeout(grant.deadline);
      grant.dismiss?.();
      grant.endpoint?.stop();
      grant.bridge?.stop();
      grant.hub.close();
      grant.ui.setStatus('phone', 'Phone off');
    }
    pi.on('session_shutdown', stop);
    pi.on('session_before_tree', stop);
    pi.on('agent_start', () => active?.bridge?.agentStart());
    pi.on('agent_settled', e => active?.bridge?.agentSettled(!!e.aborted));
    pi.on('message_start', e => active?.bridge?.messageStart(e.message));
    pi.on('message_end', e => active?.bridge?.messageEnd(e.message));
    pi.on('session_compact', () => active?.bridge?.reset());
    pi.registerCommand('phone', {
      description: 'share this fictional conversation once, or off to disconnect',
      async handler(args, ctx) {
        if (args === 'off') { stop(); return ctx.ui.notify('Phone off. Guest retained.'); }
        if (args !== 'share' || ctx.mode !== 'tui' || !ctx.hasUI || used || !ctx.isIdle())
          return ctx.ui.notify('Use /phone share once while idle, or /phone off.', 'warning');
        used = true;
        const secret = randomBytes(32).toString('hex');
        const route = randomBytes(12).toString('hex');
        // Pinned fork dispatch point, tested over the sealed phone protocol.
        class TrialHub extends Hub {
          async deviceCall(device, method, p) {
            if (active?.hub !== this) throw Error('Phone unavailable');
            if (method === 'hub') return { ...await super.deviceCall(device, method, p), features: [], relay: false };
            if (method === 'focus') return super.deviceCall(device, method, p);
            if (method !== 'agent' || p?.agent !== route || !['snapshot', 'send', 'abort'].includes(p.m) ||
                (p.m === 'send' && (typeof p.p?.text !== 'string' || p.p.images?.length || /^\s*\//.test(p.p.text))))
              throw Error('Unavailable in the phone trial');
            return super.deviceCall(device, method, p);
          }
        }
        const config = { enabled: false, port: 0, tailscale: false };
        const hub = new TrialHub({ config, secret, machine: { id: route, name: 'Expense trial' } });
        const grant = active = { hub, ui: ctx.ui, deadline: setTimeout(stop, 30 * 60_000) };
        try {
          await hub.listen();
          if (active !== grant) return hub.close();
          config.port = hub.port;
          // Never wrap the real UI. In particular, patch export stays local.
          const context = { hasUI: false, ui: { notify() {} }, sessionManager: ctx.sessionManager,
            isIdle: () => ctx.isIdle(), hasPendingMessages: () => ctx.hasPendingMessages(), abort: () => ctx.abort() };
          const api = { sendUserMessage(text, options) {
            if (active !== grant) throw Error('Phone off');
            pi.sendUserMessage(text, { ...options, expandPromptTemplates: false });
          } };
          const bridge = grant.bridge = new ExpenseBridge(api, context, () => config, secret, route);
          bridge.onMessage = msg => {
            if (msg.t === 'paired' && active === grant) {
              grant.dismiss?.();
              ctx.ui.setStatus('phone', 'Phone paired · /phone off');
            }
          };
          bridge.start();
          for (let i = 0; !bridge.isLinked && i < 100; i++) await sleep(25);
          if (active !== grant || !bridge.isLinked || bridge.linkState.hubPid !== process.pid) throw Error('No local hub');
          bridge.onState = state => { if (state.kind !== 'linked') stop(); };
          grant.endpoint = await expose(hub.port, stop);
          if (active !== grant) return grant.endpoint.stop();
          const fragment = new URL(hub.createPairing().links[0].url).hash;
          const url = `${grant.endpoint.origin}/${fragment}`;
          ctx.ui.setStatus('phone', 'Sharing up to 30 min · /phone off');
          if (pair) await pair(url);
          else await showCode(qrLines(url), ctx, grant);
          grant.dismiss = undefined;
        } catch {
          stop();
          ctx.ui.notify('Phone trial stopped. Check fork, loopback and foreground HTTPS.', 'warning');
        }
      },
    });
  };
}
