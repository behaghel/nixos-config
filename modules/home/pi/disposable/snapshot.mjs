import { execFileSync } from 'node:child_process';
import { lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { basename, join } from 'node:path';

const limit = 8 * 1024 * 1024;
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

// Trust the operator's Git installation, clone and agent-session metadata,
// not the checkout's files, index, export attributes or working tree links.
function binding(sessionId, cwd, profile) {
  const slug = basename(cwd);
  if (!/^[a-z0-9][a-z0-9.-]*$/.test(slug) || realpathSync(cwd) !== cwd ||
      !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(sessionId))
    throw Error(`Invalid ${profile} binding`);
  function git(args, input, maxBuffer = 1024 * 1024) {
    return execFileSync('git', args, {
      cwd, input, maxBuffer, timeout: 15000, stdio: ['pipe', 'pipe', 'pipe'],
      env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
        GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '', GIT_OPTIONAL_LOCKS: '0' },
    });
  }
  const value = (...args) => utf8.decode(git(args)).replace(/\n$/, '');
  if (value('rev-parse', '--show-toplevel') !== cwd || value('symbolic-ref', 'HEAD') !== `refs/heads/agent/${slug}`)
    throw Error('Wrong managed workspace binding');
  const common = value('rev-parse', '--path-format=absolute', '--git-common-dir');
  const record = JSON.parse(readFileSync(join(common, 'agent-session/sessions', `${slug}.json`), 'utf8'));
  const execution = record.execution;
  const matches = record.version === 4
    ? execution?.profile === profile && execution.mode === undefined && execution.launcherSha256 === undefined
    : record.version === 5 && execution?.mode === profile && typeof execution.profile === 'string' &&
      /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(execution.profile) && typeof execution.launcherSha256 === 'string' &&
      /^[a-f0-9]{64}$/.test(execution.launcherSha256) && typeof execution.executable === 'string' && execution.executable.startsWith('/');
  if (!matches || record.sessionId !== sessionId || record.slug !== slug || record.worktreePath !== cwd ||
      record.branch !== `agent/${slug}` || execution.harness !== 'pi')
    throw Error(`Wrong ${profile} session binding`);
  const commit = record.branches.find(branch => branch.name === record.branch)?.creationCommit;
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commit) || commit !== value('rev-parse', '--verify', 'HEAD^{commit}'))
    throw Error('Expected the managed creation commit');

  return { git, commit, record };
}

// Only a fresh trusted checkout. Starting from the creation tree keeps
// ignored/untracked host files out, without hiding new files the guest writes.
export function projectRoot(sessionId, cwd) {
  const { git, commit } = binding(sessionId, cwd, 'project');
  const tracked = utf8.decode(git(['ls-tree', '-r', '-t', '-z', '--name-only', commit])).split('\0');
  if (tracked.pop() !== '') throw Error('Invalid Project listing');
  const policy = join(cwd, '.agent-session-exclude');
  const stat = lstatSync(policy, { throwIfNoEntry: false });
  if (stat && (!stat.isFile() || stat.nlink !== 1 || stat.size > 16384)) throw Error('Invalid Project exclusion file');
  const exclusions = stat ? utf8.decode(readFileSync(policy)).split(/\r?\n/).filter(Boolean) : [];
  return projectView(cwd, tracked, exclusions);
}

export function privateName(name) {
  return name.startsWith('.') || /^(?:credentials?|secrets?|auth)(?:\.(?:json|ya?ml|toml|ini|xml|txt))?$/i.test(name) ||
    /^id_(?:rsa|dsa|ecdsa|ed25519)(?:\.|$)|\.(?:pem|p12|pfx|key|keystore|jks|kdbx)$/i.test(name);
}

export function projectView(root, tracked, exclusions) {
  if (exclusions.some(path => path.split('/').some(part => !part || part === '.' || part === '..' || /[\x00-\x1f\\*?]/.test(part))))
    throw Error('Invalid Project exclusion path');
  const allowed = new Set(tracked.map(path => path.normalize('NFC')));
  const hidden = new Set(exclusions);
  const excluded = new Set(exclusions.map(path => path.normalize('NFC').toLowerCase()));
  const device = lstatSync(root).dev;
  const directories = [root];
  let count = 0;
  while (directories.length) {
    const dir = directories.pop();
    const info = lstatSync(dir);
    if (!info.isDirectory() || info.dev !== device) throw Error('Unsupported Project directory');
    for (const name of readdirSync(dir, { encoding: 'buffer' })) {
      const part = utf8.decode(name);
      if (++count > 10000 || /[\x00-\x1f\\]/.test(part)) throw Error('Unsupported Project entry');
      const path = join(dir, part);
      const relative = path.slice(root.length + 1);
      const stat = lstatSync(path);
      if (stat.dev !== device || !(stat.isDirectory() || (stat.isFile() && stat.nlink === 1)))
        throw Error('Unsupported Project file');
      if (privateName(part) || excluded.has(relative.normalize('NFC').toLowerCase())) hidden.add(relative);
      else {
        if (!allowed.has(relative.normalize('NFC'))) hidden.add(relative);
        if (stat.isDirectory()) directories.push(path);
      }
    }
  }
  return { root, hidden: [...hidden] };
}

export function snapshot(sessionId, cwd) {
  const { git, commit, record } = binding(sessionId, cwd, 'restricted');
  // Pin all reads to the verified object, not HEAD. Use raw blobs rather than
  // git archive, which honors export-ignore and export-subst from the tree.
  const entries = utf8.decode(git(['ls-tree', '-r', '-z', '-l', commit])).split('\0');
  if (entries.pop() !== '' || entries.length > 4096) throw Error('Snapshot entry limit exceeded');
  let total = 0;
  const manifest = entries.map(entry => {
    const match = /^(100644|100755) blob ([a-f0-9]+) +([0-9]+)\t(.+)$/u.exec(entry);
    if (!match) throw Error('Unsupported snapshot entry (regular files only)');
    const [, mode, id, length, path] = match;
    if (/[\x00-\x1f\x7f]/.test(path) || path.split('/').some(part => ['', '.', '..', '.git'].includes(part.toLowerCase())))
      throw Error('Unsupported snapshot path');
    total += Number(length);
    if (total > limit) throw Error('Snapshot byte limit exceeded');
    return { path, mode, id, size: Number(length) };
  });
  const batch = git(['cat-file', '--batch'], manifest.map(file => `${file.id}\n`).join(''), limit + 1024 * 1024);
  let offset = 0;
  const files = manifest.map(({ path, mode, id, size }) => {
    const header = Buffer.from(`${id} blob ${size}\n`);
    if (!batch.subarray(offset, offset + header.length).equals(header)) throw Error('Unexpected snapshot blob');
    offset += header.length;
    const data = batch.toString('base64', offset, offset + size);
    offset += size;
    if (batch[offset++] !== 10) throw Error('Incomplete snapshot blob');
    return { path, mode, data };
  });
  if (offset !== batch.length) throw Error('Unexpected snapshot data');
  return { commit, files, launcher: record.execution.executable };
}

// The empty VM receives data over stdin. No host paths, shared directory,
// repository objects or project-supplied code participate in materialization.
export async function importSnapshot(vm, source) {
  const result = await vm.exec(['/usr/bin/node', '-e', `
    const fs = require('node:fs'), path = require('node:path');
    for (const file of JSON.parse(fs.readFileSync(0, 'utf8'))) {
      fs.mkdirSync(path.dirname(file.path), { recursive: true });
      fs.writeFileSync(file.path, Buffer.from(file.data, 'base64'), { flag: 'wx', mode: file.mode === '100755' ? 0o755 : 0o644 });
    }
  `], { cwd: '/workspace', stdin: Buffer.from(JSON.stringify(source.files)), signal: AbortSignal.timeout(30000) });
  if (result.exitCode !== 0) throw Error('Guest snapshot import failed');
}
