"""Local refund rehearsal only. Never run candidate code or publish a ref."""

import os
from pathlib import Path
import re
import stat
import subprocess
import sys
import tempfile


FILE = 'src/total.cjs'
EMAIL = 'reviewer@example.invalid'


def run(cwd, *args, data=None, index=None):
    # No inherited Git config, agent sockets, user identity or signing agent.
    env = dict(PATH=os.environ['PATH'], HOME=str(cwd.parent), LC_ALL='C',
               GIT_CONFIG_GLOBAL='/dev/null', GIT_CONFIG_NOSYSTEM='1',
               GIT_NO_REPLACE_OBJECTS='1', GIT_ALLOW_PROTOCOL='file')
    if index:
        env['GIT_INDEX_FILE'] = str(index)
    return subprocess.run(args, cwd=cwd, env=env, input=data or b'',
                          capture_output=True, check=True, timeout=15).stdout


def git(repo, *args, **kwargs):
    return run(repo, 'git', '-c', 'core.hooksPath=/dev/null', *args,
               **kwargs).decode('ascii').strip()


def read_export(path, base):
    match = re.fullmatch(r'/tmp/pi-candidate-[A-Za-z0-9_]{6,8}/([a-f0-9]{40})\.patch', path)
    if not match or match[1] != base:
        raise ValueError('Expected the export for the original demo commit')
    flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
    directory = os.open(os.path.dirname(path), flags | os.O_DIRECTORY)
    try:
        info = os.fstat(directory)
        if info.st_uid != os.getuid() or stat.S_IMODE(info.st_mode) != 0o700:
            raise ValueError('Not a private export directory')
        fd = os.open(os.path.basename(path), flags, dir_fd=directory)
        with os.fdopen(fd, 'rb') as stream:
            info = os.fstat(fd)
            if (not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or
                    info.st_uid != os.getuid() or stat.S_IMODE(info.st_mode) != 0o600):
                raise ValueError('Not a private regular export')
            patch = stream.read(32769)
    finally:
        os.close(directory)
    if len(patch) > 32768:
        raise ValueError('Oversized export')
    return patch


def candidate(repo, base, path):
    if git(repo, 'rev-parse', 'HEAD') != base:
        raise ValueError('Demo base moved')
    patch = read_export(path, base)
    original = run(repo, 'git', 'show', f'{base}:{FILE}')
    prefix = (f'diff --git a/{FILE} b/{FILE}\n--- a/{FILE}\n+++ b/{FILE}\n'
              '@@ -1,1 +1,1 @@\n-').encode() + original + b'+'
    replacement = patch.removeprefix(prefix)
    if (original != b'module.exports = (price, refund) => price + refund;\n' or
            not patch.startswith(prefix) or replacement == original or
            not re.fullmatch(rb'[ -~]{1,120}\n', replacement)):
        raise ValueError('Only a single printable refund line may change')
    return patch, replacement


def verify(work, commit, base, tree):
    repo = work / 'review'
    git(repo, '-c', 'gpg.format=ssh', '-c',
        f'gpg.ssh.allowedSignersFile={work / "allowed"}', 'verify-commit', commit)
    if git(repo, 'show', '-s', '--format=%P:%T', commit) != f'{base}:{tree}':
        raise ValueError('Unexpected checkpoint parent or tree')


def admit(repo, base, path, decide, work):
    patch, line = candidate(repo, base, path)
    review = (f'\nLocal rehearsal only. Base: {base}\n{patch.decode("ascii")}\n'
              'Apply in a throwaway clone and sign with a disposable key?\n'
              'Type apply to approve, anything else cancels: ')
    if decide(review) != 'apply':
        return None
    if candidate(repo, base, path) != (patch, line):
        raise ValueError('Candidate changed since review')

    clone = work / 'review'
    git(work, 'clone', '-q', '--no-local', '--no-checkout', str(repo), 'review')
    git(clone, 'remote', 'remove', 'origin')
    git(clone, 'checkout', '-q', '--detach', base)
    # Derive the entire expected tree independently of git apply and its index.
    index = work / 'expected.index'
    git(clone, 'read-tree', base, index=index)
    blob = git(clone, 'hash-object', '-w', '--stdin', data=line)
    git(clone, 'update-index', '--cacheinfo', '100644', blob, FILE, index=index)
    tree = git(clone, 'write-tree', index=index)
    git(clone, 'apply', '--index', '--whitespace=error', '-', data=patch)
    if git(clone, 'write-tree') != tree:
        raise ValueError('Applied tree differs from review')

    key = work / 'identity'
    run(work, 'ssh-keygen', '-q', '-t', 'ed25519', '-N', '', '-C', EMAIL, '-f', str(key))
    public = key.with_suffix('.pub').read_text()
    (work / 'allowed').write_text(f'{EMAIL} namespaces="git" {public}')
    git(clone, '-c', 'user.name=Demo Reviewer', '-c', f'user.email={EMAIL}',
        '-c', 'gpg.format=ssh', '-c', f'user.signingKey={key}',
        'commit', '-qS', '-m', 'Review fictional refund calculation')
    commit = git(clone, 'rev-parse', 'HEAD')
    verify(work, commit, base, tree)
    return commit


def main():
    if len(sys.argv) != 2 or not sys.stdin.isatty() or not sys.stdout.isatty():
        raise ValueError('Run from the interactive refund demo')
    path = input('Paste the exported patch path (Enter to skip): ')
    if path:
        with tempfile.TemporaryDirectory() as work:
            commit = admit(Path.cwd(), sys.argv[1], path, input, Path(work).resolve())
        if commit:
            print(f'Verified signature, parent and complete tree: {commit}')
            print('Temporary clone and key removed. Nothing published.')
            return
    print('Cancelled. No checkpoint created.')


if __name__ == '__main__':
    try:
        main()
    except (OSError, EOFError, ValueError, subprocess.SubprocessError) as error:
        sys.exit(f'Rehearsal refused: {error}' if isinstance(error, ValueError)
                 else 'Rehearsal failed. No verified checkpoint.')
