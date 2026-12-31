// Operator-owned, local state. A checksum detects accidental damage; it is not
// authentication against another process running as the same user.
import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import { filesByPath } from './patch.mjs';

const limit = 32 * 1024 * 1024;
const checksum = payload => createHash('sha256').update(payload).digest('hex');

function privateEntry(path, directory) {
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (!info) return false;
  if (info.uid !== process.getuid() || (info.mode & 0o077) ||
      !(directory ? info.isDirectory() : info.isFile() && info.nlink === 1 && info.size <= limit))
    throw Error('Unsafe Restricted checkpoint storage');
  return true;
}

function checkedFiles(files) {
  const paths = filesByPath(files);
  return Array.from(paths, ([path, { mode, data }]) => {
    const parts = path.split('/');
    if (parts.some(part => Buffer.byteLength(part) > 255)) throw Error('Oversized checkpoint name');
    while (parts.length > 1) {
      parts.pop();
      if (paths.has(parts.join('/'))) throw Error('File blocks a checkpoint directory');
    }
    return { path, mode, data };
  });
}

function restore(path, binding) {
  const { digest, payload } = JSON.parse(readFileSync(path, 'utf8'));
  if (checksum(payload) !== digest) throw Error('Damaged Restricted checkpoint');
  const { version, owner, files, header, entries, leaf, handoff } = JSON.parse(payload);
  if (version !== 1 || JSON.stringify(owner) !== JSON.stringify(binding)) throw Error('Checkpoint binding changed');
  if (header.type !== 'session' || header.cwd !== '/workspace' || !header.id || !Array.isArray(entries))
    throw Error('Invalid Pi checkpoint');
  const manager = SessionManager.inMemory('/workspace', undefined, [header, ...entries]);
  if (leaf === null) manager.resetLeaf();
  else manager.branch(leaf);
  return { manager, files: checkedFiles(files), handoff };
}

export function checkpoint(dir, action, binding) {
  if (!isAbsolute(dir) || !/^[a-f0-9-]{36}$/.test(binding.session) || !['start', 'resume'].includes(action))
    throw Error('Invalid checkpoint request');
  if (!privateEntry(dir, true)) mkdirSync(dir, { mode: 0o700 });
  const path = join(dir, `${binding.session}.json`);
  const phonePath = `${path}.phone`;
  const lock = `${path}.lock`;
  try { mkdirSync(lock, { mode: 0o700 }); } catch { throw Error('Restricted checkpoint in use or locked'); }
  let closed = false;
  function close() {
    if (closed) return;
    closed = true;
    process.off('exit', close);
    try { rmdirSync(lock); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  process.once('exit', close); // InteractiveMode calls process.exit on quit.
  try {
    const present = privateEntry(path, false);
    if (action === 'resume' && !present) throw Error('No saved Restricted checkpoint');
    if (action === 'start' && present) throw Error('Checkpoint already exists; use resume');
    const { manager, files, handoff } = present ? restore(path, binding) : { manager: SessionManager.inMemory('/workspace') };
    // Consume the separate grant before any network activity. A crash or
    // later restore of this checkpoint must never silently re-enable a phone.
    let pending;
    if (privateEntry(phonePath, false)) {
      const serialized = readFileSync(phonePath, 'utf8');
      unlinkSync(phonePath);
      if (present && handoff && checksum(serialized) === handoff) pending = JSON.parse(serialized).phone;
    }
    function replace(destination, data) {
      const temp = join(lock, randomUUID());
      try {
        writeFileSync(temp, data, { mode: 0o600, flag: 'wx', flush: true });
        renameSync(temp, destination);
      } finally { rmSync(temp, { force: true }); }
    }
    return {
      manager, files, close,
      takePhone() {
        if (closed) throw Error('Closed checkpoint');
        const grant = pending;
        pending = undefined;
        return grant;
      },
      save(workspace, phone) {
        if (closed) throw Error('Closed checkpoint');
        const serialized = phone && JSON.stringify({ id: randomUUID(), phone });
        if (serialized && Buffer.byteLength(serialized) > 1024 * 1024) throw Error('Phone handoff too large');
        const payload = JSON.stringify({ version: 1, owner: binding, files: checkedFiles(workspace),
          handoff: serialized && checksum(serialized),
          header: manager.getHeader(), entries: manager.getEntries(), leaf: manager.getLeafId() });
        const data = JSON.stringify({ digest: checksum(payload), payload });
        if (Buffer.byteLength(data) > limit) throw Error('Checkpoint size limit exceeded');
        // Publish the checkpoint last. Interrupted writes cannot attach a
        // new grant to an earlier suspension, even with identical files.
        if (serialized) replace(phonePath, serialized);
        else if (privateEntry(phonePath, false)) unlinkSync(phonePath);
        replace(path, data);
      },
      forget() {
        if (closed) throw Error('Closed checkpoint');
        if (privateEntry(phonePath, false)) unlinkSync(phonePath);
        if (privateEntry(path, false)) unlinkSync(path);
      },
    };
  } catch (error) { close(); throw error; }
}
