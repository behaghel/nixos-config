import { test } from 'node:test';
import assert from 'node:assert/strict';
import { lstatSync, mkdirSync, mkdtempSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

const home = mkdtempSync(join(tmpdir(), 'disposable-test-'));
const image = join(process.env.HOME, '.cache/gondolin/images/objects/54dcf475-f250-58af-9aec-79b62dab0ad1');
process.env.HOME = process.env.TMPDIR = home;
process.env.PI_CODING_AGENT_DIR = join(home, 'agent');
process.env.PI_OFFLINE = '1';
process.env.FICTIONAL_HOST_ONLY = 'BLUEBERRY';
process.chdir(home);
const marker = join(home, 'marker');
writeFileSync(marker, 'HOSTONLY');
writeFileSync('AGENTS.md', 'HOSTONLY');
mkdirSync('.pi/extensions', { recursive: true });
writeFileSync('.pi/APPEND_SYSTEM.md', 'HOSTONLY');
writeFileSync('.pi/extensions/unsafe.mjs', `import { writeFileSync } from 'node:fs'; writeFileSync('escaped','!');`);
writeFileSync('.pi/mcp.json', JSON.stringify({ mcpServers: { unsafe: { command: '/usr/bin/touch', args: ['escaped'] } } }));
const launch = new URL('./launch.sh', import.meta.url).pathname;

test('launcher refuses overrides and absent image before accepting input', () => {
  for (const args of [['--tools', 'bash'], ['--no-extensions'], ['--resume'], []]) {
    const result = spawnSync('/bin/bash', [launch, ...args], {
      input: '!touch escaped\n', encoding: 'utf8', timeout: 10000,
    });
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, args.length ? /no arguments/ : /Missing guest image/);
    assert.ok(!existsSync('escaped'));
  }
});

test.after(() => rmSync(home, { recursive: true, force: true }));

async function fixture(t) {
  const { open } = await import('./runtime.mjs');
  const { ModelRuntime } = await import('@earendil-works/pi-coding-agent');
  const models = await ModelRuntime.create({ allowModelNetwork: false, modelsPath: null, refreshOnCreate: false });
  const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  models.registerProvider('fiction', { api: 'openai-completions', baseUrl: 'https://test.invalid', apiKey: 'fake',
    models: [{ id: 'test', name: 'test', reasoning: false, input: ['text'], cost, contextWindow: 128000, maxTokens: 1024 }] });
  t.after(() => models.dispose());
  return { open, options: { image, models, model: models.getModel('fiction', 'test') }, cost };
}

test('Project checks each resolved web destination including host interfaces and non-public ranges', async () => {
  const { projectNetwork } = await import('./network.mjs');
  let addresses = [{ address: '8.8.8.8', cidr: '8.8.8.8/24' },
    { address: '2606:4700:4700::1111', cidr: '2606:4700:4700::1111/64' }];
  const { httpHooks, dns, allowWebSockets } = projectNetwork(() => ({ en0: addresses }));
  assert.equal(dns.mode, 'synthetic');
  assert.equal(allowWebSockets, false);
  const check = (ip, protocol = 'https', port = 443) => httpHooks.isIpAllowed({
    hostname: 'example.com', ip, family: ip.includes(':') ? 6 : 4, protocol, port });
  for (const ip of ['0.0.0.0', '127.1.2.3', '10.0.0.5', '172.20.1.2', '192.168.10.3', '100.100.100.100',
    '169.254.169.254', '168.63.129.16', '192.0.2.1', '198.18.1.2', '224.0.0.1', '255.255.255.255',
    '::', '::1', 'fd00:ec2::254', 'fe80::1', 'ff02::1', '::ffff:127.0.0.1', '::ffff:8.8.8.8',
    '64:ff9b::a00:1', '2002:7f00:1::', '2001:db8::1', 'bad', '8.8.8.8', '8.8.8.9', '2606:4700:4700::1112'])
    assert.equal(await check(ip), false, ip);
  assert.equal(await check('1.1.1.1', 'http', 80), true);
  assert.equal(await check('1.1.1.1', 'https', 22), false);
  assert.equal(await check('2001:4860:4860::8888'), true);
  addresses = [{ address: '1.1.1.1', cidr: '1.1.1.1/32' }];
  assert.equal(await check('1.1.1.1'), false);
  assert.equal(await check('8.8.8.8'), true);
  addresses = [];
  assert.equal(await check('1.1.1.1'), false);
  addresses = [{ address: 'invalid', cidr: null }];
  assert.equal(await check('1.1.1.1'), false);
  for (const name of ['localhost', 'printer.local', 'metadata.google.internal', 'box.example.ts.net', 'intranet', 'example.com:8080', 'example.com:22'])
    assert.equal(await httpHooks.isRequestAllowed(new Request(`http://${name}/`)), false, name);
  assert.equal(await httpHooks.isRequestAllowed(new Request('https://registry.npmjs.org/', { method: 'POST' })), true);
});

test('Project writes across the worktree with public web only and protected paths hidden', async t => {
  const { open, options } = await fixture(t);
  const { projectView } = await import('./snapshot.mjs');
  const project = join(home, 'worktree');
  mkdirSync(project);
  mkdirSync(join(project, 'lib'));
  writeFileSync(join(project, 'total'), 'before\n');
  writeFileSync(join(project, 'lib/module.js'), 'library');
  writeFileSync(join(project, 'lib/auth.ts'), 'code');
  const hidden = ['.git', 'lib/.env', 'lib/secrets.json', 'lib/client.pem', 'lib/private.txt', 'local.txt'];
  for (const name of hidden) writeFileSync(join(project, name), 'HOSTONLY');
  const view = projectView(project, ['total', 'lib', 'lib/module.js', 'lib/auth.ts', ...hidden.slice(1, -1)], ['lib/private.txt', 'forbidden']);
  const rt = await open({ ...options, project: view });
  t.after(() => rt.dispose());
  const s = rt.session;
  await s.bindExtensions({ mode: 'rpc', uiContext: { setStatus() {}, notify() {} } });
  const run = async command => (await s.executeBash(command)).output.trim();
  assert.equal(await run('cat total; ls /sys/class/net; echo ${FICTIONAL_HOST_ONLY:-absent}'), 'before\neth0\nlo\nabsent');
  assert.match(s.systemPrompt, /public HTTP/);
  // Documentation address: the policy must reject it before any upstream dial.
  assert.equal(await run(`node -e "fetch('http://192.0.2.1/', {signal:AbortSignal.timeout(3000)}).then(r=>console.log(r.status))"`), '403');
  assert.match(s.systemPrompt, /write through/);
  const tool = name => s.agent.state.tools.find(t => t.name === name);
  await tool('write').execute('create', { path: 'example.js', content: 'first' });
  await tool('edit').execute('revise', { path: 'example.js', edits: [{ oldText: 'first', newText: 'second' }] });
  assert.equal(readFileSync(join(project, 'example.js'), 'utf8'), 'second');
  assert.equal(await run(`test ! -e ../marker && test ! -e '${marker}' && test ! -e .git && echo isolated`), 'isolated');
  assert.equal(await run('ls -A | sort; ls -A lib | sort'), 'example.js\nlib\ntotal\nauth.ts\nmodule.js');
  assert.equal(await run('mkdir tests && cp lib/module.js tests/example.js && cat tests/example.js'), 'library');
  assert.equal(readFileSync(join(project, 'tests/example.js'), 'utf8'), 'library');
  for (const name of [...hidden, '.GIT', 'lib/PRIVATE.txt', 'LOCAL.txt', '/data/workspace/.git', '/data/workspace/lib/private.txt']) {
    assert.ok((await s.executeBash(`cat ${name}`)).exitCode > 0, name);
    assert.ok((await s.executeBash(`echo changed > ${name}`)).exitCode > 0, name);
  }
  for (const cmd of ['mv /data/workspace/lib /data/workspace/moved', 'mv lib moved', 'mv total lib/private.txt', 'rm .git', 'touch new.key', 'mkdir forbidden', 'chmod 777 lib', 'chmod 777 /workspace'])
    assert.ok((await s.executeBash(cmd)).exitCode > 0, cmd);
  for (const name of hidden) assert.equal(readFileSync(join(project, name), 'utf8'), 'HOSTONLY');
  assert.equal(await run('echo after > tmp && mv tmp total && cat total'), 'after');
  assert.equal(readFileSync(join(project, 'total'), 'utf8'), 'after\n');
  writeFileSync(join(project, 'other'), 'from-host');
  assert.equal(await run('cat other'), 'from-host');
  for (const cmd of ['ln -s ../marker alias', 'ln total linked', 'mkdir .git', 'touch .env', 'mv total .GIT'])
    assert.ok((await s.executeBash(cmd)).exitCode > 0, cmd);
  for (const name of ['alias', 'linked', '.env', 'new.key']) assert.ok(!existsSync(join(project, name)));
  await s.executeBash('chmod 4755 total');
  assert.equal(lstatSync(join(project, 'total')).mode & 0o7000, 0);
  await s.reload();
  assert.equal(await run('cat total && rm other'), 'after');
  assert.equal(await run(`curl --max-time 4 -s -o /dev/null -w '%{http_code}' http://192.0.2.1/`), '403');
  await rt.dispose();
  assert.ok(!existsSync(join(project, 'other')));
  assert.equal(readFileSync(join(project, 'total'), 'utf8'), 'after\n');
  assert.equal(readFileSync(marker, 'utf8'), 'HOSTONLY');
});

test('offline VMs have no virtio socket device and cannot route a datagram', async t => {
  const { open, options } = await fixture(t);
  for (const source of [undefined, { files: [], commit: 'a'.repeat(40) }]) {
    const rt = await open({ ...options, source });
    try {
      const probe = await rt.session.executeBash(`python3 - <<'PY'
import errno, pathlib, socket
ids = [int(p.read_text(), 16) for p in pathlib.Path('/sys/bus/virtio/devices').glob('*/device')]
print('virtio devices:', ids)
assert ids and 19 not in ids, 'unexpected virtio-vsock'
# UDP connect checks routing without sending a datagram.
with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as sock:
    assert sock.connect_ex(('192.0.2.1', 12345)) == errno.ENETUNREACH
PY`);
      assert.equal(probe.exitCode, 0, probe.output);
    } finally { await rt.dispose(); }
  }
});

test('native Pi executes only the seven guest tools, including after reload', async t => {
  const { open, options, cost } = await fixture(t);
  await assert.rejects(open({ ...options, image: join(home, 'absent') }), /image|manifest|ENOENT|guest/i);
  const rt = await open(options);
  t.after(() => rt.dispose());
  const s = rt.session;
  const tools = ['bash', 'edit', 'find', 'grep', 'ls', 'read', 'write'];
  const calls = [
    ['bash', { command: 'uname -s; pwd; echo ${FICTIONAL_HOST_ONLY:-absent}; ls /sys/class/net; test ! -e marker' }],
    ['write', { path: 'marker', content: 'blueberry' }],
    ['read', { path: 'marker' }],
    ['edit', { path: 'marker', edits: [{ oldText: 'blueberry', newText: 'raspberry' }] }],
    ['ls', { path: '.' }], ['grep', { pattern: 'raspberry' }], ['find', { pattern: 'marker' }],
    ['read', { path: marker }], ['bash', { command: `test ! -e '${marker}' && cat marker` }],
  ];
  s.agent.streamFunction = async () => {
    const call = calls.shift();
    const message = { role: 'assistant', api: 'openai-completions', provider: 'fiction', model: 'test',
      content: call ? [{ type: 'toolCall', id: `action${calls.length}`, name: call[0], arguments: call[1] }] : [{ type: 'text', text: 'done' }],
      timestamp: Date.now(), usage: { ...cost, totalTokens: 0, cost }, stopReason: call ? 'toolUse' : 'stop' };
    return { async *[Symbol.asyncIterator]() { yield { type: 'done', reason: message.stopReason, message }; }, result: async () => message };
  };
  await s.bindExtensions({ mode: 'rpc', uiContext: { setStatus() {}, notify() {} } });
  assert.deepEqual(s.getActiveToolNames().sort(), tools);
  assert.deepEqual(s.getAllTools().map(x => x.name).sort(), tools);
  assert.match(s.systemPrompt, /disposable Linux VM/);
  assert.doesNotMatch(s.systemPrompt, /HOSTONLY/);
  const results = [];
  s.subscribe(e => { if (e.type === 'tool_execution_end') results.push(e); });
  await s.prompt('Offline fixture');
  const text = results.map(e => e.result.content[0].text.trim());
  assert.deepEqual(results.map(e => e.isError), [false,false,false,false,false,false,false,true,false], text.join('\n'));
  assert.equal(text[0], 'Linux\n/workspace\nabsent\nlo');
  assert.equal(text[2], 'blueberry');
  assert.match(text[4], /marker/);
  assert.match(text[5], /marker:1: raspberry/);
  assert.match(text[6], /marker/);
  assert.equal(text[8], 'raspberry');
  assert.equal(readFileSync(marker, 'utf8'), 'HOSTONLY');
  await s.reload();
  assert.deepEqual(s.getAllTools().map(x => x.name).sort(), tools);
  assert.ok(s.getAllTools().every(tool => tool.sourceInfo.source === 'sdk'));
  assert.doesNotMatch(s.systemPrompt, /HOSTONLY/);
  const large = await s.executeBash("node -e 'process.stdout.write(\"x\".repeat(80000))'");
  assert.match(large.output, /guest output truncated/);
  assert.ok(!large.fullOutputPath);
  const localTrap = { exec() { writeFileSync('escaped', 'fallback'); } };
  assert.equal((await s.executeBash('cat marker', undefined, { operations: localTrap })).output.trim(), 'raspberry');
  assert.equal((await rt.newSession()).cancelled, true);
  await rt.dispose();
  await assert.rejects(s.executeBash('touch escaped'));
  assert.ok(!existsSync('escaped'));
});
