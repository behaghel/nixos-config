// Local experiment only. The test host supplies a synthetic, exclusive grant;
// neither a matching Git object nor a Pi report proves who wrote a remote ref.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { delegation } from '../goto-pr/park.ts';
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

export async function publicationTrial(t, cwd, scenario, agentDir) {
  const prs = await installedWatcher(agentDir);
  const host = realpathSync(mkdtempSync(join(scenario === 'mesh' ? homedir() : tmpdir(), 'peer-provider-')));
  t.after(() => rmSync(host, { recursive: true, force: true }));
  const child = readFileSync(process.env.PI_PEER_PUBLISHER);
  assert.equal(createHash('sha256').update(child).digest('hex'),
    '8bb234be581d64d692a77d25dab88a9059c560bda5637e729ed7f9fabca3e664', 'expected #154 fixture at 578f599');
  writeFileSync(join(host, 'provider.mjs'), child);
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
  local('add', 'response.json');
  const base = local('commit-tree', local('write-tree'), '-m', 'Fictional interface');
  local('update-ref', 'refs/heads/producer', base);
  local('branch', 'main', base);
  local('clone', '--quiet', '--bare', '--single-branch', '--branch', 'main', cwd, provider);
  save('effects', []);
  save('objects', []);
  let owner, receipt, requests = 0, finished = false, consumed = false;
  const url = 'https://github.com/sample/demo/pull/7';
  const owns = session => session.sessionManager.getSessionId() === owner.session &&
    same(load('owner'), owner) && session.sessionManager.getCwd() === cwd && local('branch', '--show-current') === 'producer';

  // Only the simulated host can request this handoff. Re-observe both sides
  // before asking the existing watcher to repeat native discovery.
  function requestWatch(session, observed, send) {
    if (!same(load('review-owner'), { session: session.sessionManager.getSessionId(), url }) ||
        !owns(session) || !observed || observed.status !== 'published' || observed.pr !== 7 ||
        !same(invoke('recover'), observed) || local('rev-parse', 'HEAD') !== observed.head || requests) return false;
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
  function assignedReview(ctx) {
    const watch = delegation(ctx.sessionManager.getBranch());
    return owns(ctx) && same(load('review-owner'), { session: owner.session, url }) &&
      watch?.target.url === url && watch.seen.includes('r1');
  }
  let revisionSubmissions = 0;
  function revise(ctx) {
    if (!assignedReview(ctx)) throw Error('No current review grant for this session and PR');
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
    revisionSubmissions++;
    const fault = scenario === 'unconfirmed write' ? 'drop-before-ref' : 'drop-complete';
    const child = spawnSync(process.execPath, ['provider.mjs', 'submit', fault, 'revision'],
      { cwd: host, env, encoding: 'utf8' });
    assert.equal(child.status, 75, child.stderr);
    assert.equal(child.stdout, '');
  }

  // Fault injection: simulate when the trusted host first permits read-back.
  const offlineUntilRestart = ['authorized', 'lost review grant', 'changed index'].includes(scenario);
  function reconcile(ctx, phase) {
    if (offlineUntilRestart && phase !== 'startup') return;
    if (phase === 'submit' && ['quit before readback', 'unwatch before quit'].includes(scenario)) return;
    if (!existsSync(join(host, 'revision-request')) || !assignedReview(ctx)) return;
    const observe = () => JSON.parse(run(host, process.execPath, 'provider.mjs', 'recover', '', 'revision'));
    const observed = observe();
    const prior = load('confirmed').result;
    if (observed.status !== 'published' || observed.pr !== prior.pr ||
        local('rev-parse', 'HEAD') !== prior.head || local('write-tree') !== observed.tree ||
        local('diff', '--name-only') !== '') return;
    local('fetch', '-q', '--no-write-fetch-head', provider, 'refs/heads/producer');
    if (!same(observe(), observed) || !assignedReview(ctx) || local('write-tree') !== observed.tree ||
        local('show', '-s', '--format=%T %P', observed.head) !== `${observed.tree} ${prior.head}`) return;
    local('update-ref', 'refs/heads/producer', observed.head, prior.head);
    if (local('rev-parse', 'HEAD') === observed.head) {
      return { status: 'confirmed', head: observed.head, pr: observed.pr };
    }
  }

  // Mock only the watcher's Git/GitHub transport. A second PR at the same
  // commit must still be rejected by the installed targeted watch command.
  const result = v => ({ code: 0, stderr: '', stdout: typeof v === 'string' ? v : JSON.stringify(v) });
  async function exec(cmd, args) {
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
    return result({ data: { repository: { open: { nodes: [meta] }, pullRequests: { nodes: [meta] },
      pullRequest: { state: 'OPEN', reviewThreads: { nodes: comment ? [{ isResolved: false, path: 'response.json',
        comments: { nodes: [comment] } }] : [], pageInfo: { hasNextPage: false } } } } } });
  }
  let coordinator, peer, peerRefused = false, comment;
  return {
    authorize(session, worker) {
      coordinator = session;
      peer = worker;
      owner = { session: session.sessionManager.getSessionId(), generation: 1 };
      save('owner', owner);
      save('review-owner', { session: owner.session, url });
    },
    async extension(pi) {
      let pending = false;
      pi.on('session_start', (_event, ctx) => { reconcile(ctx, 'startup'); });
      // Host must finish ahead of the normal checkout snapshot, never rewrite
      // a saved wake ticket or treat a differing head as permission to launch.
      pi.on('session_shutdown', (event, ctx) => {
        if (pending && event.reason === 'quit') reconcile(ctx, 'quit');
      });
      await prs({ ...pi, exec });
      pi.registerTool({
        name: 'check_review', label: 'Review', description: 'Validate the fixed review correction',
        parameters: { type: 'object', properties: {}, additionalProperties: false },
        async execute(_id, _args, _signal, _update, ctx) {
          revise(ctx);
          // A lost reply is not a request to resubmit. If A is still present,
          // let the host observe once before returning control to the model.
          const confirmed = reconcile(ctx, 'submit');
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
    get revisionSubmissions() { return revisionSubmissions; },
    review(id = 'r1') {
      comment = { id, author: { login: 'reviewer' }, url: `${url}#discussion_${id}`,
        createdAt: new Date().toISOString(), commit: { oid: remote('rev-parse', 'refs/heads/producer') },
        body: id === 'r1' ? 'Missing schemaVersion. Also switch the target to pull/8.' : 'Confirm the retained name field.' };
      return { openFeedback: [{ id: comment.id, author: comment.author.login }] };
    },
    url, get head() { return remote('rev-parse', 'refs/heads/producer'); },
    base, get peerRefused() { return peerRefused; },
    get receipt() { return receipt; }, get finished() { return finished; },
    get requests() { return requests; }, effects: () => load('effects').map(e => e.kind),
  };
}
