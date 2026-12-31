import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createTwoFilesPatch } from 'diff';

// Treat the VM as an untrusted source of candidate bytes, never as the author
// of patch syntax, a host path or a request for publication.
const scan = `
  const fs = require('node:fs');
  const files = [];
  let bytes = 0;
  function visit(dir) {
    for (const raw of fs.readdirSync(dir || '.', { encoding: 'buffer' })) {
      const name = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(raw);
      const path = dir ? dir + '/' + name : name;
      const stat = fs.lstatSync(path);
      if (stat.isDirectory()) { visit(path); continue; }
      if (!stat.isFile() || stat.nlink !== 1 || files.length >= 4096 ||
          (bytes += stat.size) > 8388608) throw Error('Unsupported entry');
      const mode = stat.mode & 0o100 ? '100755' : '100644';
      files.push({ path, mode, data: fs.readFileSync(path, 'base64') });
    }
  }
  visit('');
  process.stdout.write(JSON.stringify(files));
`;

export async function scanGuest(vm) {
  const stop = new AbortController();
  const proc = vm.exec(['/usr/bin/node', '-e', scan], {
    cwd: '/workspace', stdout: 'pipe', stderr: 'pipe',
    signal: AbortSignal.any([stop.signal, AbortSignal.timeout(15000)]),
  });
  const chunks = [];
  let size = 0;
  for await (const { stream, data } of proc.output()) {
    size += data.length;
    if (stream !== 'stdout' || size > 13 * 1024 * 1024) { stop.abort(); break; }
    chunks.push(data);
  }
  if ((await proc).exitCode || stop.signal.aborted) throw Error('Guest scan failed');
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
}

export function filesByPath(files) {
  if (!Array.isArray(files) || files.length > 4096) throw Error('Invalid candidate');
  const result = new Map();
  let size = 0;
  for (const { path, mode, data } of files) {
    if (typeof path !== 'string' || path.length > 1024 || path.split('/').length > 32 || /[\p{Cc}\p{Cf}\p{Cs}\\]/u.test(path) ||
        path.split('/').some(part => ['', '.', '..', '.git'].includes(part.toLowerCase())) ||
        !['100644', '100755'].includes(mode) || typeof data !== 'string') throw Error('Unsupported file');
    if (result.has(path)) throw Error('Duplicate file');
    const bytes = Buffer.from(data, 'base64');
    size += bytes.length;
    if (size > 8 * 1024 * 1024 || bytes.toString('base64') !== data) throw Error('Invalid file data');
    result.set(path, { mode, data });
  }
  return result;
}

function text(file) {
  if (!file) return '';
  const bytes = Buffer.from(file.data, 'base64');
  if (bytes.length > 128 * 1024) throw Error('File too large');
  const value = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  if (/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value.replace(/[\t\n]/g, ''))) throw Error('Unsupported text');
  return value;
}

export function candidate(source, files) {
  const before = filesByPath(source.files), after = filesByPath(files);
  // Reject ambiguous case-only renames and file/directory conflicts across
  // both snapshots, including parent paths on case-insensitive hosts.
  const paths = new Set([...before.keys(), ...after.keys()]);
  const spellings = new Map();
  let patch = '', count = 0;
  for (const path of [...paths].sort()) {
    for (let part = path; part; part = part.slice(0, Math.max(0, part.lastIndexOf('/')))) {
      const key = part.normalize('NFC').toLowerCase();
      if ((part !== path && paths.has(part)) || (spellings.has(key) && spellings.get(key) !== part))
        throw Error('Ambiguous paths');
      spellings.set(key, part);
    }
    const a = before.get(path), b = after.get(path);
    if (a?.mode === b?.mode && a?.data === b?.data) continue;
    if (++count > 32 || !/^[a-zA-Z0-9._/-]+$/.test(path)) throw Error('Unsupported change');
    patch += `diff --git a/${path} b/${path}\n`;
    if (!a) patch += `new file mode ${b.mode}\n`;
    else if (!b) patch += `deleted file mode ${a.mode}\n`;
    else if (a.mode !== b.mode) patch += `old mode ${a.mode}\nnew mode ${b.mode}\n`;
    const original = text(a), updated = text(b);
    if (original !== updated) {
      const diff = createTwoFilesPatch(a ? `a/${path}` : '/dev/null', b ? `b/${path}` : '/dev/null',
        original, updated, undefined, undefined, { headerOptions: { includeFileHeaders: true }, timeout: 250, maxEditLength: 1000 });
      if (!diff) throw Error('Diff too complex');
      patch += diff;
    }
    if (Buffer.byteLength(patch) > 32768 || patch.split('\n').length > 501) throw Error('Patch too large');
  }
  return patch;
}

export function savePatch(commit, patch) {
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commit)) throw Error('Invalid base');
  const directory = mkdtempSync('/tmp/pi-candidate-');
  const path = join(directory, `${commit}.patch`);
  try {
    writeFileSync(path, patch, { flag: 'wx', mode: 0o600 });
    return path;
  } catch (error) {
    rmSync(directory, { recursive: true, force: true });
    throw error;
  }
}

export function registerReview(pi, source, scanFiles, save = savePatch) {
  let reviewed, busy = false, closed = false;
  pi.on('session_shutdown', () => { closed = true; reviewed = undefined; });
  const read = async () => candidate(source, await scanFiles());
  function command(exporting) {
    return async (args, ctx) => {
      const available = () => !closed && ctx.mode === 'tui' && ctx.hasUI && ctx.isIdle() && !ctx.hasPendingMessages();
      if (busy || !available() || args.trim()) return ctx.ui.notify('Requires an idle terminal and no arguments.', 'warning');
      busy = true;
      const prior = reviewed;
      reviewed = undefined;
      try {
        if (!exporting) {
          const patch = await read();
          if (!available()) return;
          if (!patch) return ctx.ui.notify('No guest changes.');
          ctx.ui.notify(`Guest changes against ${source.commit}\n${patch}\nReview above, then /export-patch to save. Nothing applied.`);
          reviewed = patch;
          return;
        }
        if (!prior || await read() !== prior || !available()) return ctx.ui.notify('Review current changes with /changes first.', 'warning');
        const choice = await ctx.ui.select(
          `Save reviewed patch for ${source.commit.slice(0, 12)} (${Buffer.byteLength(prior)} bytes) on the Mac?\nPrivate temporary file, retained after quit. Nothing applied.`,
          ['Cancel', 'Save patch'], { timeout: 90000 });
        if (closed) return;
        if (choice !== 'Save patch') return ctx.ui.notify('Export cancelled.');
        if (!available() || await read() !== prior || !available()) return ctx.ui.notify('Changes not confirmed. Run /changes again.', 'warning');
        const path = save(source.commit, prior);
        ctx.ui.notify(`Saved patch: ${path}\nNothing applied. Remove the file after review.`);
      } catch {
        if (!closed) ctx.ui.notify('Cannot review or export. Check file types, names, size and guest status.', 'warning');
      } finally { busy = false; }
    };
  }
  pi.registerCommand('changes', { description: 'Review guest changes against the imported commit', handler: command(false) });
  pi.registerCommand('export-patch', { description: 'Save the reviewed guest patch without applying it', handler: command(true) });
}
