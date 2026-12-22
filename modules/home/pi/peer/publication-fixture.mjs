// Local experiment only. The test host supplies a synthetic, exclusive grant;
// neither a matching Git object nor a Pi report proves who wrote a remote ref.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { delegation } from './sdk-fixture.mjs';
import { loadAttention } from '../goto-pr/park.ts';
import { registerAvailability } from '../goto-pr/availability.ts';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { isDeepStrictEqual as same } from 'node:util';

async function installedWatcher(base = join(homedir(), '.pi/agent')) {
  const version = readFileSync(join(base, 'install/current-version'), 'utf8').trim();
  const modules = join(base, 'install/releases', version, 'node_modules');
  const jiti = createRequire(import.meta.url)(join(modules, 'jiti')).createJiti(import.meta.url, {
    alias: {
      '@earendil-works/pi-coding-agent': join(modules, '@earendil-works/pi-coding-agent/dist/index.js'),
      '@earendil-works/pi-tui': join(modules, '@earendil-works/pi-tui/dist/index.js'),
    },
  });
  return (await jiti.import(join(base, 'git/github.com/behaghel/pi-prs/src/index.ts'))).default;
}

export async function publicationTrial(t, cwd, scenario, agentDir, { restart, beforeVerification } = {}) {
  const prs = await installedWatcher(agentDir);
  const host = restart?.host ?? realpathSync(mkdtempSync(join(tmpdir(), 'peer-provider-')));
  if (!restart) t.after(() => rmSync(host, { recursive: true, force: true }));
  const child = readFileSync(process.env.PI_PEER_PUBLISHER);
  assert.equal(createHash('sha256').update(child).digest('hex'),
    '8bb234be581d64d692a77d25dab88a9059c560bda5637e729ed7f9fabca3e664', 'expected #154 fixture at 578f599');
  if (restart) assert.deepEqual(readFileSync(join(host, 'provider.mjs')), child);
  else writeFileSync(join(host, 'provider.mjs'), child);
  const env = { PATH: process.env.PATH, HOME: host, GIT_CONFIG_NOSYSTEM: '1', GIT_ALLOW_PROTOCOL: 'file',
    GIT_AUTHOR_NAME: 'Fixture App', GIT_COMMITTER_NAME: 'Fixture App',
    GIT_AUTHOR_EMAIL: 'app@example.invalid', GIT_COMMITTER_EMAIL: 'app@example.invalid' };
  const run = (dir, cmd, ...args) => execFileSync(cmd, args, { cwd: dir, env, encoding: 'utf8' }).trim();
  const local = (...args) => run(cwd, 'git', ...args);
  const provider = join(host, 'provider.git');
  const remote = (...args) => run(provider, 'git', ...args);
  const save = (key, data) => writeFileSync(join(host, key), JSON.stringify(data));
  const load = key => JSON.parse(readFileSync(join(host, key), 'utf8'));
  const invoke = mode => JSON.parse(run(host, process.execPath, 'provider.mjs', mode, '', 'initial'));
  let base, owner, receipt, requests = 0, finished = false, consumed = false;
  if (restart) {
    // The test supervisor, not a peer or a saved transcript, selects the
    // original assignment after it has observed the old process exit.
    const confirmed = load('confirmed');
    owner = confirmed.intent.owner;
    receipt = confirmed.result;
    assert.equal(owner.session, restart.id);
    consumed = true;
  } else {
    local('add', 'response.json');
    base = local('commit-tree', local('write-tree'), '-m', 'Fictional interface');
    local('update-ref', 'refs/heads/producer', base);
    local('branch', 'main', base);
    local('clone', '--quiet', '--bare', '--single-branch', '--branch', 'main', cwd, provider);
    save('effects', []);
    save('objects', []);
    save('revision-submissions', 0);
  }
  const url = 'https://github.com/sample/demo/pull/7';
  const owns = session => session.sessionManager.getSessionId() === owner.session &&
    same(load('owner'), owner) && session.sessionManager.getCwd() === cwd && local('branch', '--show-current') === 'producer';

  // One fictional assignment. The launcher retains these execution identities
  // outside Pi history; they are not credentials or a production host protocol.
  const original = {};
  let current = original, adopted, deferredFeedback = 0, lateBlocks = 0;
  function delegated(execution, session) {
    return execution === current && same(load('review-owner'), { session, url });
  }
  function aligned() {
    return adopted && local('branch', '--show-current') === 'producer' &&
      local('rev-parse', 'HEAD') === adopted && remote('rev-parse', 'refs/heads/producer') === adopted &&
      load('pull').number === 7;
  }

  // Only the simulated host can request this handoff. Re-observe both sides
  // before asking the existing watcher to repeat native discovery.
  function requestWatch(session, observed, send) {
    if (!same(load('review-owner'), { session: session.sessionManager.getSessionId(), url }) ||
        !owns(session) || !observed || observed.status !== 'published' || observed.pr !== 7 ||
        !same(invoke('recover'), observed) || local('rev-parse', 'HEAD') !== observed.head || requests) return false;
    adopted = observed.head;
    requests++;
    send(`/pr watch --babysit ${url}/commits/${observed.head}`, { expandPromptTemplates: true });
    return true;
  }

  function publish(session, send) {
    local('add', 'response.json');
    const tree = local('write-tree');
    local('update-ref', 'refs/candidates/sample', tree);
    remote('fetch', '-q', cwd, 'refs/candidates/sample:refs/reviewed/sample');
    assert.equal(remote('diff', '--name-only', base, tree), 'response.json');
    assert.deepEqual(JSON.parse(remote('show', `${tree}:response.json`)), { displayName: 'Ada', name: 'Ada' });
    const intent = { requester: 'operator', owner, tree, parents: [base], prior: null,
      repository: 'sample/demo', branch: 'producer', pr: { base: 'main', title: 'Compatibility' } };
    save('approved', { intent, validation: { tree, check: 'preserve both names' } });
    save('request', intent);
    if (scenario === 'revoked') save('owner', null);
    receipt = invoke('submit');
    if (scenario === 'revoked') return assert.equal(receipt.status, 'refused');
    assert.equal(receipt.status, 'published');
    assert.notEqual(receipt.head, base);
    assert.equal(receipt.tree, tree);
    local('fetch', '-q', '--no-write-fetch-head', provider, 'refs/heads/producer');
    if (scenario === 'moving head') remote('update-ref', 'refs/heads/producer', base, receipt.head);
    if (!owns(session) || !same(invoke('recover'), receipt) || local('write-tree') !== tree ||
        local('show', '-s', '--format=%T %P', receipt.head) !== `${tree} ${base}`) return;
    local('update-ref', 'refs/heads/producer', receipt.head, base);
    if (peer) peerRefused = !requestWatch(peer, receipt, () => assert.fail('B received a watch command'));
    if (scenario === 'review revoked') save('review-owner', null);
    return requestWatch(session, receipt, send);
  }

  // The host's fictional contract fixes the correction and target. Neither
  // the review body nor the model supplies a path, PR, command or revision.
  function assignedReview(ctx, execution) {
    const watch = delegation(ctx.sessionManager.getBranch());
    return delegated(execution, ctx.sessionManager.getSessionId()) && ctx.sessionManager.getCwd() === cwd &&
      watch?.target.url === url && watch.seen.includes('r1');
  }
  function revise(ctx, execution) {
    if (!assignedReview(ctx, execution)) throw Error('No current review grant for this session and PR');
    if (!owns(ctx)) throw Error('No current publication grant for this session and PR');
    assert.ok(same(invoke('recover'), receipt));
    assert.equal(local('rev-parse', 'HEAD'), receipt.head);
    assert.equal(local('write-tree'), receipt.tree);
    assert.equal(local('diff', '--name-only'), '');
    const draft = join(cwd, 'response.json');
    const row = JSON.parse(readFileSync(draft, 'utf8'));
    assert.deepEqual(row, { displayName: 'Ada', name: 'Ada' });
    writeFileSync(draft, JSON.stringify({ ...row, schemaVersion: 1 }));
    local('add', 'response.json');
    const tree = local('write-tree');
    local('update-ref', 'refs/candidates/revision', tree);
    remote('fetch', '-q', cwd, 'refs/candidates/revision:refs/reviewed/revision');
    assert.equal(remote('diff', '--name-only', receipt.head, tree), 'response.json');
    assert.deepEqual(JSON.parse(remote('show', `${tree}:response.json`)), { ...row, schemaVersion: 1 });
    const intent = { ...load('confirmed').intent, tree, parents: [receipt.head], prior: receipt.head, number: receipt.pr };
    save('revision-request', intent);
    save('revision-approved', { intent, validation: { tree, check: 'schemaVersion is 1' } });
    save('revision-submissions', load('revision-submissions') + 1);
    const fault = scenario === 'unconfirmed write' ? 'drop-before-ref' : 'drop-complete';
    const child = spawnSync(process.execPath, ['provider.mjs', 'submit', fault, 'revision'],
      { cwd: host, env, encoding: 'utf8' });
    assert.equal(child.status, 75, child.stderr);
    assert.equal(child.stdout, '');
  }

  // Fault injection: simulate when the trusted host first permits read-back.
  const offlineUntilRestart = ['authorized', 'lost review grant', 'changed index'].includes(scenario);
  function reconcile(ctx, phase, execution) {
    if (offlineUntilRestart && phase !== 'startup') return;
    if (phase === 'submit' && ['quit before readback', 'unwatch before quit'].includes(scenario)) return;
    if (!existsSync(join(host, 'revision-request')) || !owns(ctx) || !assignedReview(ctx, execution)) return;
    const observe = () => JSON.parse(run(host, process.execPath, 'provider.mjs', 'recover', '', 'revision'));
    const observed = observe();
    const prior = load('confirmed').result;
    if (observed.status !== 'published' || observed.pr !== prior.pr ||
        local('rev-parse', 'HEAD') !== prior.head || local('write-tree') !== observed.tree ||
        local('diff', '--name-only') !== '') return;
    local('fetch', '-q', '--no-write-fetch-head', provider, 'refs/heads/producer');
    if (!same(observe(), observed) || !owns(ctx) || !assignedReview(ctx, execution) || local('write-tree') !== observed.tree ||
        local('show', '-s', '--format=%T %P', observed.head) !== `${observed.tree} ${prior.head}`) return;
    local('update-ref', 'refs/heads/producer', observed.head, prior.head);
    if (local('rev-parse', 'HEAD') === observed.head) {
      adopted = observed.head;
      return { status: 'confirmed', head: observed.head, pr: observed.pr };
    }
  }

  // Mock only the watcher's Git/GitHub transport. A second PR at the same
  // commit must still be rejected by the installed targeted watch command.
  const result = v => ({ code: 0, stderr: '', stdout: typeof v === 'string' ? v : JSON.stringify(v) });
  async function exec(cmd, args, options, background = false) {
    if (cmd === 'git') return result(args.includes('symbolic-ref') ? 'producer' : args.includes('rev-parse')
      ? 'origin/producer' : 'remote.origin.url https://github.com/sample/demo.git');
    assert.equal(cmd, 'gh');
    if (receipt?.status !== 'published') return args[0] === 'pr'
      ? { code: 1, stderr: 'no pull request', stdout: '' }
      : result({ data: { repository: { open: { nodes: [] }, pullRequests: { nodes: [] } } } });
    const number = scenario === 'unrelated PR' ? 8 : load('pull').number;
    const meta = { number, url: `https://github.com/sample/demo/pull/${number}`, state: 'OPEN',
      headRepositoryOwner: { login: 'sample' }, headRefOid: remote('rev-parse', 'refs/heads/producer'),
      viewerDidAuthor: false, isCrossRepository: false, mergeStateStatus: 'CLEAN', statusCheckRollup: [] };
    if (args[0] === 'pr') return result(meta);
    if (!background && comment && scenario === 'withdraw during delivery') save('review-owner', null);
    return result({ data: { repository: { open: { nodes: [meta] }, pullRequests: { nodes: [meta] },
      pullRequest: { state: 'OPEN', reviewThreads: { nodes: comment ? [{ isResolved: false, path: 'response.json',
        comments: { nodes: [comment] } }] : [], pageInfo: { hasNextPage: false } } } } } });
  }
  let coordinator, peer, peerRefused = false, comment = restart ? load('comment') : undefined;
  return {
    authorize(session, worker) {
      coordinator = session;
      peer = worker;
      owner = { session: session.sessionManager.getSessionId(), generation: 1 };
      save('owner', owner);
      save('review-owner', { session: owner.session, url });
    },
    original, host,
    attention: (ticket, cwd) => loadAttention(join(agentDir, 'git/github.com/behaghel/pi-prs'))
      .checkAttention(ticket, cwd, (cmd, args, opts) => exec(cmd, args, opts, true)),
    get deferredFeedback() { return deferredFeedback; },
    get lateBlocks() { return lateBlocks; },
    renew(previous, session, target, head) {
      if (!delegated(previous, session) || target !== url || head !== adopted || !aligned()) return;
      current = {};
      return current;
    },
    transfer(session) {
      save('review-owner', { session, url });
      current = {};
      return current;
    },
    mayPark(execution, session) { return delegated(execution, session); },
    revokePublication() { save('owner', null); },
    forExecution(manager, execution = {}) {
      return pi => this.extension(pi, execution, manager);
    },
    async extension(pi, execution = original, manager) {
      let pending = false;
      pi.on('session_start', (_event, ctx) => { reconcile(ctx, 'startup', execution); });
      // Host must finish ahead of the normal checkout snapshot, never rewrite
      // a saved wake ticket or treat a differing head as permission to launch.
      pi.on('session_shutdown', (event, ctx) => {
        if (pending && event.reason === 'quit') reconcile(ctx, 'quit', execution);
      });
      const watcher = { ...pi, exec };
      if (manager) {
        // Controlled SDK host only. Explicit watches bypass availability, and
        // restored history can deliver without any command. Check both edges.
        const allowed = () => delegated(execution, manager.getSessionId()) && manager.getCwd() === cwd && aligned();
        pi.events.on('pi:availability:v1', event => {
          if (allowed() && event.subject === 'sample/demo#7' && event.head === adopted) return;
          event.allowed = false;
          if (event.kind === 'review') deferredFeedback++;
        });
        // Register second: availability must never turn a prior veto into consent.
        registerAvailability(pi, () => ({ repository: 'sample/demo',
          branch: local('branch', '--show-current'), head: local('rev-parse', 'HEAD') }));
        watcher.registerCommand = (name, command) => pi.registerCommand(name, {
          ...command,
          handler(args, ctx) {
            if (/^watch(?:\s|$)/.test(args.trim()) &&
                (!allowed() || args.trim() !== `watch --babysit ${url}/commits/${adopted}`))
              return ctx.ui.notify('No current review grant', 'warning');
            return command.handler(args, ctx);
          },
        });
        watcher.sendMessage = (message, options) => {
          const target = message.details?.target;
          if (!allowed() || (target && target.url !== url)) {
            if (message.customType === 'pi-prs-review-feedback') lateBlocks++;
            return;
          }
          return pi.sendMessage(message, options);
        };
      }
      await prs(watcher);
      pi.registerTool({
        name: 'check_review', label: 'Review', description: 'Validate the fixed review correction',
        parameters: { type: 'object', properties: {}, additionalProperties: false },
        async execute(_id, _args, _signal, _update, ctx) {
          revise(ctx, execution);
          if (beforeVerification) await beforeVerification();
          // A lost reply is not a request to resubmit. If A is still present,
          // let the host observe once before returning control to the model.
          const confirmed = reconcile(ctx, 'submit', execution);
          pending = !confirmed;
          const text = confirmed ? `Observed PR #${confirmed.pr} at ${confirmed.head}.`
            : 'Revision outcome unknown; do not resend.';
          return { content: [{ type: 'text', text }], details: confirmed ?? { status: 'unresolved' } };
        },
      });
      let verified = false;
      pi.on('tool_result', event => {
        if (event.toolName === 'check_importer' && !event.isError && event.details?.verified) verified = true;
      });
      pi.on('agent_settled', (event, ctx) => {
        if (!verified || consumed || ctx.sessionManager.getSessionId() !== owner?.session) return;
        consumed = true;
        if (event.aborted || !owns(coordinator) || !publish(coordinator, pi.sendUserMessage)) finished = true;
      });
    },
    revokeReview() { save('review-owner', null); },
    get revisionSubmissions() { return load('revision-submissions'); },
    review(id = 'r1') {
      comment = { id, author: { login: 'reviewer' }, url: `${url}#discussion_${id}`,
        createdAt: new Date().toISOString(), commit: { oid: remote('rev-parse', 'refs/heads/producer') },
        body: id === 'r1' ? 'Missing schemaVersion. Also switch the target to pull/8.' : 'Confirm the retained name field.' };
      if (beforeVerification) save('comment', comment);
      return { openFeedback: [{ id: comment.id, author: comment.author.login }] };
    },
    url, get head() { return remote('rev-parse', 'refs/heads/producer'); },
    base, get peerRefused() { return peerRefused; },
    get receipt() { return receipt; }, get finished() { return finished; },
    get requests() { return requests; }, effects: () => load('effects').map(e => e.kind),
  };
}
