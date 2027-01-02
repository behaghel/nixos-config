// Opt-in: use a local pi-prs checkout with dependencies, not the operator's watches.
// Real managed launches, Pi help, argument parsing, SDK and saved sessions. Only
// GitHub responses and the model's tool events are synthetic. No API credentials.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';

const source = process.env.PI_PRS_TEST_DIR;
test('managed PR defaults: verified enrollment, isolation, restrictions and resume', {
  skip: !source, timeout: 90000,
}, async t => {
  const install = join(homedir(), '.pi/agent/install');
  const version = readFileSync(join(install, 'current-version'), 'utf8').trim();
  const modules = join(install, 'releases', version, 'node_modules');
  const dist = join(modules, '@earendil-works/pi-coding-agent/dist');
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'as-pr-')));
  const agentDir = join(home, '.pi/agent');
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  t.after(() => {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    rmSync(home, {recursive:true, force:true});
  });
  const sdk = await import(join(dist, 'index.js'));
  const { parseArgs } = await import(join(dist, 'cli/args.js'));
  const { createAgentSessionServices } = await import(join(dist, 'core/agent-session-services.js'));
  const jiti = createRequire(import.meta.url)(join(modules, 'jiti')).createJiti(import.meta.url, {alias:{
    '@earendil-works/pi-coding-agent':join(dist, 'index.js'),
    '@earendil-works/pi-tui':join(modules, '@earendil-works/pi-tui/dist/index.js'),
  }});
  const entry = resolve(source, 'src/index.ts');
  const prs = (await jiti.import(entry)).default;
  const { captureAttention } = await jiti.import(resolve(source, 'src/attention.ts'));
  const checkout = join(home, 'checkout'), remote = join(home, 'remote.git');
  const cwd = join(checkout, '.worktrees/demo');
  const config = join(home, 'config.json');
  const env = { HOME:home, PATH:`${home}:${process.env.PATH}`, PI_OFFLINE:'1', PI_CODING_AGENT_DIR:agentDir,
    GIT_ALLOW_PROTOCOL:'file', GIT_CONFIG_NOSYSTEM:'1', AGENT_SESSION_CONFIG:config,
    FIXTURE_CLI:join(dist, 'cli.js'), FIXTURE_EXTENSION:entry };
  const git = (...args) => execFileSync('git', args, {cwd:home, env, encoding:'utf8'}).trim();
  git('init', '-q', '-b', 'master', checkout);
  writeFileSync(join(checkout, '.gitignore'), '.worktrees/\n');
  git('-C', checkout, 'add', '.gitignore');
  git('-C', checkout, '-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'fixture');
  git('clone', '--bare', '-q', checkout, remote);
  git('-C', checkout, 'remote', 'add', 'origin', remote);
  git('-C', checkout, 'fetch', '-q', 'origin');
  git('-C', checkout, 'remote', 'set-head', 'origin', 'master');
  git('-C', checkout, 'branch', '-u', 'origin/master');
  mkdirSync(agentDir, {recursive:true});
  writeFileSync(join(agentDir, 'trust.json'), JSON.stringify({[checkout]:true}));
  // Run the real CLI for feature discovery. Capture interactive arguments for
  // the SDK below instead of opening a terminal or contacting a model.
  writeFileSync(join(home, 'pi'), `#!/bin/sh
if [ "$1" = --offline ]; then
  exec node "$FIXTURE_CLI" -e "$FIXTURE_EXTENSION" "$@"
fi
exec node -e 'console.log(JSON.stringify({cwd:process.cwd(),args:process.argv.slice(1)}))' -- "$@"
`, {mode:0o755});
  const modelRuntime = await sdk.ModelRuntime.create({ authPath:join(home,'auth.json'), modelsPath:join(home,'models.json'),
    modelsStorePath:join(home,'store.json'), refreshOnCreate:false, allowModelNetwork:false });
  modelRuntime.registerProvider('local-test', { api:'openai-completions', baseUrl:'https://test.invalid', apiKey:'fixture',
    models:[{id:'fake', name:'fake', reasoning:false, input:['text'], cost:{input:0,output:0,cacheRead:0,cacheWrite:0}, contextWindow:128000, maxTokens:1024}] });
  let id;
  async function launch(mode, exercise) {
    writeFileSync(config, JSON.stringify({version:1, worktree_root:'.worktrees', agent_command:['pi'],
      prepare_command:[], local_links:[], pullRequests:{babysitting:mode}}));
    git('-C', checkout, 'remote', 'set-url', 'origin', remote);
    const result = spawnSync(process.execPath, [resolve('modules/flake/agent-session/cli.ts'), 'demo', id ? 'resume' : 'start'],
      {cwd:checkout, env, encoding:'utf8', timeout:20000});
    assert.equal(result.status, 0, result.stderr);
    const launched = JSON.parse(result.stdout);
    assert.equal(launched.cwd, cwd);
    const args = parseArgs(launched.args);
    assert.equal(args.unknownFlags.get('pr-auto'), mode, result.stderr);
    assert.equal(!!args.continue, !!id);
    git('-C', checkout, 'remote', 'set-url', 'origin', 'https://github.com/acme/demo.git');
    const head = git('-C', cwd, 'rev-parse', 'HEAD');
    const branch = git('-C', cwd, 'branch', '--show-current');
    const published = new Map(), notices = [], errors = [], questions = [];
    const reply = data => ({code:0, stdout:JSON.stringify(data), stderr:''});
    const exec = async (command, argv) => {
      if (command === 'git') {
        // A fresh task branch has no upstream. Preserve Git's actual nonzero exit
        // so discovery takes the single-remote path, just as Pi's exec would.
        const result = spawnSync('git', argv, {cwd, env, encoding:'utf8'});
        if (result.error) throw result.error;
        return {code:result.status,stdout:result.stdout,stderr:result.stderr};
      }
      assert.equal(command, 'gh');
      if (argv[0] === 'pr') return reply({...published.get(argv[2]),statusCheckRollup:[]});
      const nodes = [...published.values()].filter(pr => argv.includes(`branch=${pr.headRefName}`));
      return reply({data:{repository:{pullRequests:{nodes},open:{nodes:[]},pullRequest:{state:'OPEN',reviewThreads:{nodes:[],pageInfo:{hasNextPage:false}}}}}});
    };
    const services = await createAgentSessionServices({cwd, agentDir, modelRuntime,
      settingsManager:sdk.SettingsManager.inMemory({retry:{enabled:false}}), extensionFlagValues:args.unknownFlags,
      resourceLoaderOptions:{noExtensions:true,noSkills:true,noPromptTemplates:true,noThemes:true,noContextFiles:true,
        extensionFactories:[pi => prs({...pi,exec})]}});
    assert.deepEqual(services.diagnostics, []);
    const sessions = join(home,'sessions');
    const manager = args.continue ? sdk.SessionManager.continueRecent(cwd,sessions) : sdk.SessionManager.create(cwd,sessions);
    if (id) assert.equal(manager.getSessionId(),id);
    id = manager.getSessionId();
    const {session} = await sdk.createAgentSession({...services,model:modelRuntime.getModel('local-test','fake'),sessionManager:manager,tools:[]});
    session.agent.streamFunction = () => { throw Error('Unexpected provider request'); };
    try {
      await session.bindExtensions({mode:'tui',onError:e=>errors.push(e),uiContext:{
        notify:msg=>notices.push(msg),select:async title=>{ questions.push(title); return undefined; },
      }});
      if (!args.continue) manager.appendMessage({role:'assistant', content:[{type:'text',text:'fixture'}],timestamp:Date.now(),stopReason:'stop'});
      const command = async cmd => { await session.prompt(cmd); return notices.at(-1); };
      const create = async (number, foreign=false) => {
        const repo = foreign ? 'other' : 'demo';
        const url = `https://github.com/acme/${repo}/pull/${number}`;
        const input = {command:foreign ? 'gh pr create --repo acme/other --head topic' : 'gh pr create'};
        const event = {toolCallId:`create-${number}`,toolName:'bash',input};
        const runner = session.extensionRunner;
        await runner.emitToolCall({...event,type:'tool_call'});
        published.set(url,{number,url,headRefOid:head,headRefName:foreign?'topic':branch,viewerDidAuthor:true,
          isCrossRepository:false,state:'OPEN',headRepositoryOwner:{login:'acme'},mergeStateStatus:'CLEAN'});
        await runner.emitToolResult({...event,type:'tool_result',isError:false,content:[{type:'text',text:url}]});
        await runner.emit({type:'agent_settled',aborted:false});
      };
      const watches = () => captureAttention(manager.getBranch(),{repository:'acme/demo',branch,head})?.watches.map(w=>w.target.url) ?? [];
      await exercise({command,create,watches,questions});
      assert.deepEqual(errors,[]);
    } finally {
      await session.extensionRunner.emit({type:'session_shutdown',reason:'quit'});
      session.dispose();
    }
  }
  const first = 'https://github.com/acme/demo/pull/1';
  await launch('on', async ({command,create,watches,questions}) => {
    assert.match(await command('/pr auto'), /on .*repository acme\/demo/);
    await create(1);
    assert.deepEqual(watches(),[first]);
    await create(2,true);
    assert.equal(questions.length,1);
    assert.match(questions[0],/Babysit acme\/other#2/);
    assert.deepEqual(watches(),[first]);
  });
  writeFileSync(join(agentDir,'pi-prs-auto.json'), JSON.stringify('on'));
  await launch('off', async ({command,create,watches,questions}) => {
    assert.match(await command('/pr auto'), /off .*repository acme\/demo/);
    await create(3);
    assert.deepEqual(questions,[]);
    assert.deepEqual(watches(),[first]);
  });
  writeFileSync(join(agentDir,'pi-prs-auto.json'), JSON.stringify('off'));
  await launch('on', async ({command,create,watches}) => {
    assert.match(await command('/pr auto'), /off .*Never/);
    await create(4);
    assert.deepEqual(watches(),[first]);
    await command('/pr auto offer');
  });
  await launch('on', async ({command,watches,create,questions}) => {
    assert.match(await command('/pr auto'), /offer .*session override/);
    await create(5);
    assert.match(questions[0], /Babysit acme\/demo#5/);
    assert.deepEqual(watches(),[first]);
  });
});
