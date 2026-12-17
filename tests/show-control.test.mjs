import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRunner } from '../scripts/show-control/runner.mjs';
import { profilePaths } from '../scripts/show-control/stream-deck.mjs';
import { readPack } from '../scripts/show-control/scorecard.mjs';

test('silence bypasses the guard, interrupts a cue and keeps the cursor in place', async () => {
  const logs = [];
  const hold = Promise.withResolvers();
  const send = createRunner([{label:'intro'}], {
    async take(cue, stillRunning) {
      await hold.promise;
      stillRunning();
      logs.push('revealed');
    },
    async stop() { logs.push('stopped'); },
  }, line => logs.push(line));
  const taking = send('next');
  await send('stop');
  hold.resolve();
  await taking;
  assert.ok(logs.includes('stopped'));
  assert.ok(!logs.includes('revealed'));
  assert.match(logs.at(-1), /NOW READY.*NEXT intro/);
});

// Synthetic year: a new threshold and question count, no live OBS or private data.
function annualPack(t) {
  const dir = mkdtempSync(join(tmpdir(), 'show pack '));
  t.after(() => rmSync(dir, {recursive:true, force:true}));
  const hashes = [];
  function put(name, bytes) {
    writeFileSync(join(dir, name), bytes);
    hashes.push(`${createHash('sha256').update(bytes).digest('hex')}  ${name}`);
  }
  mkdirSync(join(dir, 'png'));
  const files = ['01-demo-question.png', '02-demo-crowd.png', '03-demo-result.png'];
  const header = Buffer.from('89504e470d0a1a0a0000000d494844520000078000000438', 'hex');
  for (const file of files) put(`png/${file}`, header);
  put('scorecard.json', JSON.stringify({files, thresholdPercent:10,
    questions:[{slug:'demo', crowd:115, benchmark:100, correct:false}]}));
  writeFileSync(join(dir, 'SHA256SUMS.txt'), hashes.join('\n'));
  return dir;
}

test('annual threshold comes from the pack; stale images are rejected', t => {
  const dir = annualPack(t);
  const pack = readPack(dir);
  assert.equal(pack.questions.length, 1);
  writeFileSync(pack.files[1], 'stale');
  assert.throws(() => readPack(dir), /Checksum mismatch/);
});

test('new controller runs independently and keeps the existing Mini profile', t => {
  const dir = annualPack(t);
  const previous = annualPack(t);
  // Render no icons: exercise the real profile format without macOS fonts.
  execFileSync('python3', ['-c', `
import runpy, sys, zipfile
profile = runpy.run_path('scripts/show-control/stream_deck.py')['profile']
with zipfile.ZipFile(sys.argv[1], 'x') as archive:
    profile(archive, 'Demo', render=lambda *_: b'')
`, join(previous, 'Show.streamDeckProfile')]);
  const profile = join(dir, 'Show.streamDeckProfile');
  const content = readFileSync(join(previous, 'Show.streamDeckProfile'));
  writeFileSync(profile, content);
  const page = JSON.parse(execFileSync('unzip', ['-p', profile, '*/Profiles/*/manifest.json']));
  assert.deepEqual([...profilePaths(page).values()], ['back','host','stop','replay','end','next']);
  execFileSync('python3', ['scripts/wwtbam-profile.py', dir]);
  assert.deepEqual(readFileSync(profile), content);
  const list = execFileSync(process.execPath, ['controller/wwtbam-show.mjs', 'list', dir], {cwd:dir, encoding:'utf8'});
  assert.equal(list.trim().split('\n').length, 8);
  assert.match(list, /RESULT Wrong Answer/);
});
