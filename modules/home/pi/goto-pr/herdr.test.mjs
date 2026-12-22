// Opt-in: use only the disposable server and offline Pi. Never attach to the
// operator's Herdr session or read the operator's pending wake tickets.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import test from 'node:test';

async function until(read) {
  for (let i = 0; i < 100; i++) {
    const value = read();
    if (value) return value;
    await sleep(50);
  }
  assert.fail(`Timed out: ${read}`);
}

test('Herdr: normal quit, real background wake, same saved Pi session', {
  skip: process.env.PI_HERDR_SMOKE !== '1' && process.env.PI_HERDR_DISPLAY !== '1', timeout: 100000,
}, async t => {
  const installed = join(homedir(), '.pi/agent');
  const release = readFileSync(join(installed, 'install/current-version'), 'utf8').trim();
  const dist = join(installed, 'install/releases', release, 'node_modules/@earendil-works/pi-coding-agent/dist');
  const { SessionManager } = await import(join(dist, 'index.js'));
  const home = realpathSync(mkdtempSync('/tmp/pi-herdr-'));
  const bin = join(home, 'bin'), cwd = join(home, 'work'), socket = join(home, 'api.sock');
  const agent = join(home, '.pi/agent'), tickets = join(agent, 'pr-wake');
  // tmux supplies an isolated terminal for a real Herdr client, not a
  // coordination channel. Only inspect the disposable client's notification.
  const display = process.env.PI_HERDR_DISPLAY === '1';
  const terminal = join(home, 'display.sock');
  let server;
  t.after(async () => {
    if (display && existsSync(terminal)) {
      try { tmux('kill-server'); } catch (error) { t.diagnostic(error.message); }
    }
    if (server && server.exitCode === null && !server.signalCode) {
      server.kill('SIGTERM');
      await new Promise(resolve => server.once('exit', resolve));
    }
    rmSync(home, { recursive: true, force: true });
  });
  mkdirSync(bin);
  for (const cmd of ['herdr', 'git', 'bash', ...(display ? ['tmux'] : [])]) {
    symlinkSync(execFileSync('which', [cmd], { encoding: 'utf8' }).trim(), join(bin, cmd));
  }
  const env = {
    HOME: home, XDG_RUNTIME_DIR: home, TMPDIR: home, PATH: `${bin}:/usr/bin:/bin`,
    HERDR_CONFIG_PATH: join(home, 'config.toml'), HERDR_SOCKET_PATH: socket,
    TERM: 'xterm-256color', SHELL: join(bin, 'bash'), PI_OFFLINE: '1',
    GIT_CONFIG_NOSYSTEM: '1', GIT_ALLOW_PROTOCOL: 'file',
    PI_DIST: dist, PI_STATE: join(installed, 'extensions/herdr-agent-state.ts'),
    PI_GOTO: join(import.meta.dirname, 'index.ts'),
  };
  const run = (cmd, ...args) => execFileSync(cmd, args, { cwd: home, env, encoding: 'utf8', timeout: 45000 });
  const tmux = (...args) => run('tmux', '-S', terminal, '-f', '/dev/null', ...args);
  const screen = () => tmux('capture-pane', '-p');
  const herdr = (...args) => {
    assert.ok(statSync(socket).isSocket());
    return JSON.parse(run('herdr', ...args)).result;
  };
  writeFileSync(join(home, '.bashrc'), 'export PATH="$HOME/bin:/usr/bin:/bin"\n');
  writeFileSync(env.HERDR_CONFIG_PATH, `onboarding = false
[update]
version_check = false
manifest_check = false
[terminal]
shell_mode = "non_login"
[ui.toast]
delivery = "${display ? 'herdr' : 'off'}"
delay_seconds = 1
[ui.sound]
enabled = false
`);
  // Reuse a signed commit without loading project settings, packages or hooks.
  run('git', 'clone', '-q', '--shared', '--no-checkout', process.cwd(), cwd);
  run('git', '-C', cwd, 'sparse-checkout', 'set', '--no-cone', '/README.md');
  run('git', '-C', cwd, 'read-tree', '-mu', 'HEAD');
  run('git', '-C', cwd, 'switch', '-qc', 'fixture-review');
  assert.equal(run('git', '-C', cwd, 'status', '--porcelain').length, 0);
  run('git', '-C', cwd, 'remote', 'set-url', 'origin', 'https://github.com/sample/demo.git');
  const head = run('git', '-C', cwd, 'rev-parse', 'HEAD').trim();
  const target = { host: 'github.com', owner: 'sample', name: 'demo', number: 7, url: 'https://github.com/sample/demo/pull/7' };
  mkdirSync(join(agent, 'npm/node_modules'), { recursive: true });
  symlinkSync(join(installed, 'install'), join(agent, 'install'));
  symlinkSync(join(installed, 'npm/node_modules/pi-prs'), join(agent, 'npm/node_modules/pi-prs'));
  const meta = { number: target.number, url: target.url, headRefOid: head, state: 'OPEN',
    mergeStateStatus: 'CLEAN', headRepositoryOwner: { login: target.owner }, statusCheckRollup: [] };
  const thread = { isResolved: false, path: 'README.md', comments: { nodes: [{ id: 'r1', author: { login: 'reviewer' },
    url: `${target.url}#discussion_r1`, createdAt: new Date().toISOString(), commit: { oid: head }, body: 'Check the title.' }] } };
  const graph = { data: { repository: { open: { nodes: [meta] }, pullRequest: { state: 'OPEN',
    reviewThreads: { nodes: [thread], pageInfo: { hasNextPage: false } } } } } };
  writeFileSync(join(bin, 'gh'), `#!/bin/sh
case "$1" in
  pr) echo '${JSON.stringify(meta)}' ;;
  api) echo '${JSON.stringify(graph)}' ;;
  *) exit 1 ;;
esac
`, { mode: 0o700 });
  const history = SessionManager.create(cwd, join(agent, 'sessions', 'fixture'));
  history.appendMessage({ role: 'assistant', content: [{ type: 'text', text: 'Fixture review' }],
    api: 'openai-completions', provider: 'fixture', model: 'offline', stopReason: 'stop', timestamp: Date.now(),
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { total: 0 } } });
  history.appendCustomEntry('pi-prs-watch-state', { version: 1, target });
  history.appendCustomMessageEntry('pi-prs-babysit', 'Fixture review', false);
  const file = history.getSessionFile();
  writeFileSync(join(home, 'state.mjs'), `import { appendFileSync } from 'node:fs';
export default pi => {
  pi.registerCommand('fixture-blocked', { handler: async () => {
    pi.events.emit('herdr:blocked', { active: true, label: 'Review 7 paused' });
  } });
  pi.on('session_start', (_, ctx) => {
    if (ctx.sessionManager.getSessionFile() !== ${JSON.stringify(file)}) return;
    appendFileSync(process.env.HOME + '/starts', ctx.sessionManager.getSessionId() + '\\n');
    pi.events.emit('pi-prs:state', { source: 'pi-prs', protocol: 1, health: 'ok', branch: 'fixture-review',
      pullRequest: { target: ${JSON.stringify(target)}, watching: true, lifecycle: 'open' } });
  });
};`);
  writeFileSync(join(bin, 'pi'), `#!/bin/sh
exec "${process.execPath}" "$PI_DIST/cli.js" --offline --no-tools --no-extensions --no-skills --no-context-files --no-prompt-templates --no-themes -e "$PI_STATE" -e "$PI_GOTO" -e "$HOME/state.mjs" "$@"
`, { mode: 0o700 });
  server = spawn('herdr', ['server'], { cwd: home, env, stdio: 'ignore' });
  await until(() => existsSync(socket));
  const layout = herdr('workspace', 'create', '--cwd', cwd, '--label', 'fixture');
  const pane = layout.root_pane.pane_id;
  if (display) {
    tmux('new-session', '-d', '-x', '150', '-y', '42', join(bin, 'herdr'));
    await until(() => screen().includes('fixture'));
  }
  herdr('agent', 'start', 'fixture', '--kind', 'pi', '--pane', pane, '--', '--session', file);
  const agents = () => herdr('agent', 'list').agents;
  const initial = agents().find(a => a.pane_id === pane);
  assert.equal(initial?.agent_session?.value, file);
  herdr('agent', 'prompt', pane, '/quit');
  const ticket = await until(() => existsSync(tickets) && readdirSync(tickets).find(n => n.endsWith('.json')));
  await until(() => !agents().length);
  const saved = JSON.parse(readFileSync(join(tickets, ticket), 'utf8'));
  assert.equal(saved.file, file);
  assert.equal(saved.socket, socket);
  assert.equal(saved.head, head);
  assert.equal(saved.target.url, target.url);
  const wake = () => run(process.execPath, join(import.meta.dirname, 'wake.mjs'));
  const log = () => readFileSync(join(tickets, 'wake.log'), 'utf8');
  // A different session in the checkout must neither inherit the review nor
  // lose the parked owner's ticket. Wait for Herdr to release the shell, too.
  herdr('agent', 'start', 'other', '--kind', 'pi', '--pane', pane, '--', '--no-session');
  wake();
  assert.match(log(), / busy\n$/);
  assert.deepEqual(agents().map(a => a.pane_id), [pane]);
  assert.deepEqual(JSON.parse(readFileSync(join(tickets, ticket), 'utf8')), saved);
  herdr('agent', 'prompt', pane, '/quit');
  await until(() => !agents().length);
  assert.equal(run('git', '-C', cwd, 'status', '--porcelain'), '');
  wake();
  assert.match(log(), / launched\n$/);
  assert.equal(agents().length, 1);
  const [restored] = agents();
  assert.equal(restored.agent_session.value, file);
  assert.notEqual(restored.pane_id, pane);
  assert.equal(restored.focused, false);
  assert.deepEqual(readdirSync(tickets), ['wake.log']);
  wake();
  assert.equal(log().match(/ launched\n/g)?.length, 1);
  assert.deepEqual(agents().map(a => a.pane_id), [restored.pane_id]);
  assert.deepEqual(readFileSync(join(home, 'starts'), 'utf8').trim().split('\n'), [history.getSessionId(), history.getSessionId()]);
  herdr('agent', 'start', 'navigator', '--kind', 'pi', '--pane', pane, '--', '--no-session');
  assert.equal(agents().find(a => a.pane_id === pane)?.focused, true);
  if (display) {
    // A watch alone is not a request for attention. Exercise the installed
    // integration with a fictional blocker, not a direct notification command.
    assert.match(restored.name, /^pr-7-/);
    assert.ok(!screen().includes('pi needs attention'));
    herdr('agent', 'prompt', restored.pane_id, '/fixture-blocked');
    await until(() => agents().some(a => a.pane_id === restored.pane_id && a.agent_status === 'blocked'));
    await until(() => {
      const frame = screen();
      return frame.includes('pi needs attention') && frame.includes(restored.name);
    });
    assert.equal(agents().find(a => a.pane_id === pane)?.focused, true);
  }
  herdr('agent', 'prompt', pane, '/goto-pr sample/demo#7');
  await until(() => agents().some(a => a.pane_id === restored.pane_id && a.focused));
});
