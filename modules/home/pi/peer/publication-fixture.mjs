// Local experiment only. The test host supplies a synthetic, exclusive grant;
// neither a matching Git object nor a Pi report proves who wrote a remote ref.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { isDeepStrictEqual as same } from 'node:util';

async function installedWatcher() {
  const base = join(homedir(), '.pi/agent');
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

export async function publicationTrial(t, cwd, scenario) {
  const prs = await installedWatcher();
  const host = realpathSync(mkdtempSync(join(tmpdir(), 'peer-provider-')));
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
    peerRefused = !requestWatch(peer, receipt, () => assert.fail('B received a watch command'));
    if (scenario === 'review revoked') save('review-owner', null);
    return requestWatch(session, receipt, send);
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
      pullRequest: { state: 'OPEN', reviewThreads: { nodes: [], pageInfo: { hasNextPage: false } } } } } });
  }
  let coordinator, peer, peerRefused = false;
  return {
    authorize(session, worker) {
      coordinator = session;
      peer = worker;
      owner = { session: session.sessionManager.getSessionId(), generation: 1 };
      save('owner', owner);
      save('review-owner', { session: owner.session, url });
    },
    async extension(pi) {
      await prs({ ...pi, exec });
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
    base, get peerRefused() { return peerRefused; },
    get receipt() { return receipt; }, get finished() { return finished; },
    get requests() { return requests; }, effects: () => load('effects').map(e => e.kind),
  };
}
