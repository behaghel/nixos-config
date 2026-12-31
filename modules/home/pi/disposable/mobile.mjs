// One fictional assignment, one phone at a time, one temporary Pi process. Never load
// the normal mobile extension, its voice integrations or its machine settings.
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const week = 7 * 86400000;

export function preflight(state, config, expectedOrigin) {
  const host = state.Self.DNSName.replace(/\.$/, '');
  if (state.BackendState !== 'Running' || !/^[a-z0-9.-]+\.ts\.net$/.test(host) ||
      !state.CertDomains.includes(host) || ['TCP', 'Web', 'Foreground', 'AllowFunnel'].some(k => Object.keys(config[k] ?? {}).length))
    throw Error('Check tailnet HTTPS and existing Serve configuration');
  const origin = `https://${host}:9443`;
  if (expectedOrigin && origin !== expectedOrigin) throw Error('Phone origin changed');
  return origin;
}

export function foreground(tailscale) {
  let previous;
  const status = (...args) => JSON.parse(execFileSync(tailscale, [...args, 'status', '--json'],
    { timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] }));
  return async (port, ended, expectedOrigin) => {
    // A fast off → share can race the previous foreground process releasing
    // its listener. Wait for our own child only; never reset an existing Serve.
    if (previous) await Promise.race([previous, sleep(2000, undefined, { ref: false })]);
    const origin = preflight(status(), status('serve'), expectedOrigin);
    const base = `http://127.0.0.1:${port}`;
    const child = spawn(tailscale, ['serve', '--https=9443', base], { stdio: 'ignore' });
    const stop = () => child.kill('SIGINT');
    previous = new Promise(resolve => child.once('close', resolve));
    process.once('exit', stop);
    child.once('close', () => process.off('exit', stop));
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

export async function mobilePilot(fork, expose, pair, now = Date.now) {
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
  const { stateDir, DeviceStore, OfferStore, PushStore } = await load('store');
  // Fleet replaces its stale entry by machine id. Rotate the agent route on
  // every connection so a delayed action cannot target a replacement runtime.
  const machine = { id: randomBytes(12).toString('hex'), name: 'Expense trial' };
  return function mobile(pi, reviewing, state) {
    let active, status = 'Phone private · /phone share';
    function display(grant) {
      if (active !== grant) return;
      const state = grant.paired ? (grant.connected ? 'connected' : 'disconnected') : 'awaiting scan';
      status = `Phone ${state} · until ${new Date(grant.expires).toISOString()} · /phone off`;
      grant.ui.setStatus('phone', status);
    }
    function stop(grant, reason) {
      if (!grant || grant !== active) return;
      active = undefined;
      clearTimeout(grant.deadline);
      grant.dismiss?.();
      grant.endpoint?.stop();
      grant.bridge?.stop();
      grant.hub.close();
      rmSync(grant.dir, { recursive: true, force: true });
      status = `Phone ${reason} · /phone share`;
      grant.ui.setStatus('phone', status);
    }
    // Mac sleep can delay timers. Also check the absolute deadline at ingress
    // and before flushing any queued conversation data to an open stream.
    function current(grant) {
      if (!grant || grant !== active) return false;
      if (now() < grant.expires) return true;
      stop(grant, grant.paired ? 'sharing expired' : 'QR expired');
      return false;
    }
    function schedule(grant) {
      clearTimeout(grant.deadline);
      if (!current(grant)) return;
      grant.deadline = setTimeout(() => schedule(grant), Math.min(30000, grant.expires - now()));
    }
    pi.on('session_start', async (_, ctx) => {
      const prior = state?.takePhone();
      if (prior && ctx.mode === 'tui' && ctx.hasUI) {
        if (prior.expires <= now()) status = 'Phone sharing expired · /phone share';
        else if (prior.conversation === ctx.sessionManager.getSessionId() &&
                 Number.isSafeInteger(prior.expires) && prior.expires <= now() + week &&
                 prior.device?.role === 'control' && prior.seen && prior.origin && prior.machine) {
          machine.id = prior.machine;
          return command.handler('share', ctx, prior);
        }
      }
      ctx.ui.setStatus('phone', status);
    });
    pi.on('session_shutdown', () => stop(active, 'off'));
    pi.on('session_before_tree', () => stop(active, 'off'));
    pi.on('agent_start', () => active?.bridge?.agentStart());
    pi.on('agent_settled', e => active?.bridge?.agentSettled(!!e.aborted));
    pi.on('message_start', e => active?.bridge?.messageStart(e.message));
    pi.on('message_end', e => active?.bridge?.messageEnd(e.message));
    pi.on('session_compact', () => active?.bridge?.reset());
    const command = {
      description: 'share, status, renew for seven days, or off to revoke',
      async handler(args, ctx, prior) {
        if (ctx.mode !== 'tui' || !ctx.hasUI) return;
        current(active);
        if (args === 'off') { stop(active, 'off'); return ctx.ui.notify('Phone off. Guest retained.'); }
        if (!args || args === 'status') return ctx.ui.notify(status);
        if (args === 'renew' && active?.paired) {
          active.expires = now() + week;
          schedule(active);
          display(active);
          return ctx.ui.notify(status);
        }
        if (args !== 'share' || active || !ctx.isIdle())
          return ctx.ui.notify(`${status}. Use /phone share while idle, /phone renew when paired, or /phone off before replacing a phone.`, 'warning');
        const secret = randomBytes(32).toString('hex');
        const route = randomBytes(12).toString('hex');
        // Pinned fork dispatch point, tested over the sealed phone protocol.
        class TrialHub extends Hub {
          async handle(req, res) {
            if (!current(grant)) return res.destroy();
            return super.handle(req, res);
          }
          flush(client) { if (current(grant)) super.flush(client); }
          async deviceCall(device, method, p) {
            if (!current(grant)) throw Error('Phone unavailable');
            if (method === 'hub') return { ...await super.deviceCall(device, method, p), features: [], relay: false };
            if (method === 'focus') return super.deviceCall(device, method, p);
            if ((reviewing() && p?.m !== 'snapshot') || method !== 'agent' || p?.agent !== route || !['snapshot', 'send', 'abort'].includes(p.m) ||
                (p.m === 'send' && (typeof p.p?.text !== 'string' || p.p.images?.length || /^\s*\//.test(p.p.text))))
              throw Error('Unavailable in the phone trial');
            return super.deviceCall(device, method, p);
          }
        }
        const config = { enabled: false, port: 0, tailscale: false };
        // Hub defaults otherwise reuse devices.json across successive shares.
        const dir = mkdtempSync(join(stateDir(), 'grant-'));
        const devices = new DeviceStore(dir);
        if (prior) {
          devices.add(prior.device);
          writeFileSync(join(dir, 'seen.json'), JSON.stringify(prior.seen), { flag: 'wx', mode: 0o600 });
        }
        const hub = new TrialHub({ config, secret, machine, devices,
          push: new PushStore(dir), offers: new OfferStore(dir) });
        const grant = active = { hub, dir, devices, ui: ctx.ui, paired: !!prior, expires: prior?.expires ?? now() + 600000 };
        try {
          await hub.listen();
          if (active !== grant) return hub.close();
          config.port = hub.port;
          // Never wrap the real UI. In particular, patch export stays local.
          const context = { hasUI: false, ui: { notify() {} }, sessionManager: ctx.sessionManager,
            isIdle: () => ctx.isIdle(), hasPendingMessages: () => ctx.hasPendingMessages(), abort: () => ctx.abort() };
          const api = { sendUserMessage(text, options) {
            if (!current(grant) || reviewing()) throw Error('Phone unavailable');
            pi.sendUserMessage(text, { ...options, expandPromptTemplates: false });
          } };
          const bridge = grant.bridge = new ExpenseBridge(api, context, () => config, secret, route);
          bridge.onMessage = msg => {
            if (msg.t === 'paired' && current(grant)) {
              grant.paired = true;
              grant.expires = now() + week;
              grant.dismiss?.();
              schedule(grant);
              display(grant);
            }
          };
          bridge.start();
          for (let i = 0; !bridge.isLinked && i < 100; i++) await sleep(25);
          if (active !== grant || !bridge.isLinked || bridge.linkState.hubPid !== process.pid) throw Error('No local hub');
          bridge.onState = state => {
            if (state.kind !== 'linked') return stop(grant, 'hub disconnected');
            grant.connected = state.clients.count > 0;
            display(grant);
          };
          if (!current(grant)) return;
          grant.endpoint = await expose(hub.port, () => stop(grant, 'HTTPS stopped'), prior?.origin);
          if (!current(grant)) return grant.endpoint.stop();
          if (prior) {
            schedule(grant);
            display(grant);
            return;
          }
          const pairing = hub.createPairing();
          const fragment = new URL(pairing.links[0].url).hash;
          const url = `${grant.endpoint.origin}/${fragment}`;
          grant.expires = pairing.expiresAt;
          schedule(grant);
          display(grant);
          if (pair) await pair(url);
          else await showCode(qrLines(url), ctx, grant);
          grant.dismiss = undefined;
        } catch {
          stop(grant, 'setup failed');
          ctx.ui.notify('Phone trial stopped. Check fork, loopback and foreground HTTPS. Retry /phone share.', 'warning');
        }
      },
    };
    pi.registerCommand('phone', { ...command, handler: (args, ctx) => command.handler(args, ctx) });
    return {
      paired: () => current(active) && active.paired,
      capture() {
        if (!current(active) || !active.paired || !state) throw Error('Phone unavailable');
        const devices = active.devices.list();
        if (devices.length !== 1) throw Error('Expected one paired phone');
        // Preserve the pinned hub’s in-memory replay record, not a possibly
        // stale best-effort disk cache. No QR, bridge secret or push settings.
        return { conversation: state.manager.getSessionId(), machine: machine.id,
          origin: active.endpoint.origin, expires: active.expires, device: devices[0],
          seen: Object.fromEntries(active.hub.replay.seen) };
      },
      stop: () => stop(active, 'off'),
    };
  };
}
