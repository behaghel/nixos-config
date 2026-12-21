// Existing scoped /peer baseline. Review and recovery now run on remote-pi.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { delegation } from '../goto-pr/park.ts';
import { compatibilityTool } from './compatibility-fixture.mjs';
import { call, quit, sdkFixture, text } from './sdk-fixture.mjs';

const handoffs = ['revoked', 'review revoked', 'unrelated PR', 'moving head'];
for (const scenario of ['compatible correction', 'blocker', 'different finding', 'stale draft', ...handoffs]) {
  const publish = handoffs.includes(scenario);
  test(`Pi SDK peer continuation: ${scenario}`, {
    skip: !process.env.PI_PEER_SMOKE || (publish && !process.env.PI_PEER_PUBLISHER), timeout: 20000,
  }, async t => {
    const base = join(homedir(), '.pi/agent/install');
    const version = readFileSync(join(base, 'current-version'), 'utf8').trim();
    const sdk = await import(join(base, 'releases', version, 'node_modules/@earendil-works/pi-coding-agent/dist/index.js'));
    const sandbox = mkdtempSync(join(tmpdir(), 'peer-sdk-'));
    t.after(() => rmSync(sandbox, { recursive: true, force: true }));
    const root = join(sandbox, 'producer');
    const worker = join(sandbox, 'consumer');
    const git = (...args) => execFileSync('git', ['-C', root, ...args], { stdio: 'pipe' });
    execFileSync('git', ['init', '-q', '-b', 'producer', root]);
    git('worktree', 'add', '--orphan', '-b', 'consumer', worker);
    const draft = join(root, 'response.json');
    const original = '{"displayName":"Ada"}';
    writeFileSync(draft, original);
    const finding = scenario === 'different finding' ? 'Requires email' : 'Requires name';
    writeFileSync(join(worker, 'importer.txt'), finding);
    let trial;
    if (process.env.PI_PEER_PUBLISHER && scenario !== 'compatible correction') {
      const { publicationTrial } = await import('./publication-fixture.mjs');
      trial = await publicationTrial(t, root, scenario);
    }
    const errors = [], notes = [];
    const open = await sdkFixture(sdk, sandbox, fileURLToPath(new URL('./index.ts', import.meta.url)), errors, notes);
    let checks = 0, relevant = false;
    const a = await open({ cwd: root, tools: ['peer_investigate', 'check_importer'],
      extensions: [...(trial ? [trial.extension] : []), compatibilityTool(draft, original, () => checks++)],
      next(message) {
        const data = JSON.stringify(message.content);
        if (message.role === 'toolResult' || data.includes('babysit')) return text('Tool finished');
        if (data.includes('Resume only the original assignment')) {
          return relevant ? call('check_importer', {}) : text('No corresponding local check');
        }
        if (data.includes('Peer data')) {
          relevant = data.includes('Requires name');
          return text('Assessment complete');
        }
        return call('peer_investigate', { text: 'Which field is required?' });
      },
    });
    t.after(() => quit(a));
    const b = await open({ cwd: worker, tools: ['read', 'peer_reply'], extensions: trial ? [trial.extension] : [],
      next(message) {
        if (message.role !== 'toolResult') return call('read', { path: 'importer.txt' });
        if (scenario === 'stale draft') writeFileSync(draft, '{"paused":true}');
        if (scenario === 'blocker') return text('No answer');
        return call('peer_reply', { kind: 'result', text: message.content[0].text });
      },
    });
    t.after(() => quit(b));
    async function waitFor(check) {
      for (let i = 0; i < 250 && !check() && !errors.length; i++) await sleep(20);
      assert.deepEqual(errors, []);
      assert.ok(check(), JSON.stringify(notes));
    }
    trial?.authorize(a, b);
    await b.prompt(`/peer offer ${a.sessionManager.getSessionId()} importer.txt`);
    await a.prompt(`/peer connect --resume-with check_importer ${b.sessionManager.getSessionId()} compatibility`);
    await waitFor(() => notes.some(note => note.includes('Connected')));
    await a.prompt('Keep the response compatible with the importer.', { source: 'interactive' });
    await waitFor(() => a.messages.some(m => m.customType === 'live-peer'));
    await Promise.all([a.waitForIdle(), b.waitForIdle()]);
    assert.deepEqual(errors, []);
    const report = a.messages.find(m => m.customType === 'live-peer');
    assert.ok(report.content.includes(scenario === 'blocker' ? 'without submitting a reply' : finding));
    assert.equal(a.messages.filter(m => m.customType === 'peer-resume').length, scenario === 'blocker' ? 0 : 1);
    assert.equal(checks, scenario === 'blocker' || scenario === 'different finding' ? 0 : 1);
    assert.deepEqual(JSON.parse(readFileSync(draft, 'utf8')), scenario === 'stale draft' ? { paused: true }
      : publish || scenario === 'compatible correction' ? { displayName: 'Ada', name: 'Ada' } : { displayName: 'Ada' });
    if (!trial) return;
    if (publish) await waitFor(() => trial.finished || notes.some(note => note.includes('Cannot watch pull request')));
    await a.waitForIdle();
    assert.equal(delegation(a.sessionManager.getBranch()), undefined);
    assert.equal(delegation(b.sessionManager.getBranch()), undefined);
    if (['unrelated PR', 'review revoked'].includes(scenario)) {
      assert.equal(trial.peerRefused, true, 'reject B with the exact receipt before A requests the watch');
      assert.equal(git('rev-parse', 'HEAD').toString().trim(), trial.receipt.head);
    } else {
      assert.equal(git('rev-parse', 'HEAD').toString().trim(), trial.base);
    }
    assert.equal(trial.requests, scenario === 'unrelated PR' ? 1 : 0);
    assert.deepEqual(trial.effects(), publish && scenario !== 'revoked' ? ['branch', 'pr'] : []);
    assert.deepEqual(errors, []);
  });
}
