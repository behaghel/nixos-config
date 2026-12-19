"""Preview one-time Work Maildir flag changes; never contact the provider."""

import argparse
from collections import Counter, defaultdict
import ctypes
from email.parser import BytesHeaderParser
import hashlib
import itertools
import json
import os
from pathlib import Path
import re
import sys


WORK = Path.home() / 'Mail/work'
RETAINED = ('archive', 'history', 'recovered')


def require(condition, reason):
    if not condition:
        raise SystemExit(reason)


def identity(path):
    with path.open('rb') as stream:
        lines = itertools.takewhile(lambda line: line not in (b'\n', b'\r\n'),
                                    stream)
        headers = BytesHeaderParser().parsebytes(b''.join(lines))
    ids = headers.get_all('Message-ID', [])
    if len(ids) == 1:
        match = re.fullmatch(r'<([^<>\s]+)>', ids[0].strip())
        if match:
            return match[1]
    return None


def digest(path):
    data = path.read_bytes()
    # Compare copies without transport line endings or isync's extra header.
    # Bind the reviewed plan to the *unmodified* bytes as well.
    head, sep, body = data.replace(b'\r\n', b'\n').partition(b'\n\n')
    head = b'\n'.join(line for line in head.split(b'\n')
                      if not line.startswith(b'X-TUID: '))
    return hashlib.sha256(head + sep + body).digest(), hashlib.sha256(data).digest()


def inventory(*, recent_since=None):
    groups = defaultdict(list)
    plan = hashlib.sha256()
    for folder in (WORK.parent, WORK):
        require(not folder.is_symlink(), 'Linked mail root.')
    for box in ('inbox', *RETAINED):
        root = WORK / box
        require(not root.is_symlink(), 'Linked mailbox.')
        if box in ('inbox', 'history'):
            state = root / '.mbsyncstate'
            require(not state.is_symlink() and state.is_file()
                    and state.stat().st_size, 'Missing sync baseline.')
            require(not (root / '.mbsyncstate.journal').exists(),
                    'Sync journal present. Wait for a clean sync.')
            plan.update(hashlib.sha256(state.read_bytes()).digest())
        for part in ('cur', 'new'):
            folder = root / part
            require(not folder.is_symlink(), 'Linked Maildir data.')
            for path in sorted(folder.iterdir()):
                if path.name.startswith('.'):
                    continue
                require(not path.is_symlink() and path.is_file()
                        and path.stat().st_size, 'Unsafe or empty mail file.')
                _, _, flags = path.name.partition(':2,')
                if 'T' in flags:
                    continue
                require(re.fullmatch('[a-zA-Z]*', flags), 'Unexpected flags.')
                plan.update(os.fsencode(path.relative_to(WORK)) + b'\0')
                mid = identity(path)
                require(mid or box != 'inbox', 'Unidentified active Inbox mail.')
                groups[mid].append((box, path, set(flags)))
    require(any(box == 'inbox' for group in groups.values()
                for box, _, _ in group), 'No active Inbox baseline.')
    changes = []
    destinations = set()
    counts = Counter()
    skipped = mirror = complete = recent = 0
    for mid, group in groups.items():
        if not mid:
            skipped += len(group)
            continue
        active = [flags for box, _, flags in group if box == 'inbox']
        wanted = active[0] & set('SF') if active else {'S'}
        candidates = [(box, p, f) for box, p, f in group
                      if box != 'inbox' and f & set('SF') != wanted]
        if not candidates:
            continue
        if len({box for box, _, _ in group}) != len(group):
            skipped += len(candidates)
            continue
        hashes = {p: digest(p) for _, p, _ in group}
        if len({normal for normal, _ in hashes.values()}) != 1:
            skipped += len(candidates)
            continue
        for box, path, flags in candidates:
            suffix = ''.join(sorted((flags - set('SF')) | wanted))
            name = path.name.partition(':2,')[0] + ':2,' + suffix
            target = WORK / box / 'cur' / name
            require(not os.path.lexists(target) and target not in destinations,
                    'Destination collision. No plan available.')
            destinations.add(target)
            original = hashes[path][1]
            for item in (path, target):
                plan.update(os.fsencode(item.relative_to(WORK)) + b'\0')
            plan.update(original)
            changes.append((path, target, original))
            counts[box] += 1
            if active:
                mirror += 1
            else:
                complete += 1
                if recent_since is not None and path.stat().st_ctime > recent_since:
                    recent += 1
    summary = dict(complete=complete, mirror=mirror, folders=counts,
                   skipped=skipped)
    if recent_since is not None:
        summary['recent_unmatched'] = recent
    else:
        summary['plan'] = plan.hexdigest()
    return changes, summary


def rename_exclusive(source, target):
    # os.rename can silently replace mail. Fail closed without native support.
    libc = ctypes.CDLL(None, use_errno=True)
    src, dst = os.fsencode(source), os.fsencode(target)
    if sys.platform == 'darwin' and hasattr(libc, 'renamex_np'):
        result = libc.renamex_np(src, dst, 0x4)  # RENAME_EXCL
    elif sys.platform == 'linux' and hasattr(libc, 'renameat2'):
        result = libc.renameat2(-100, src, -100, dst, 1)  # RENAME_NOREPLACE
    else:
        raise SystemExit('Exclusive rename unavailable.')
    if result:
        code = ctypes.get_errno()
        raise OSError(code, os.strerror(code))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--apply', metavar='PLAN', help='reviewed preview digest')
    parser.add_argument('--backup', metavar='ID',
                        help='confirm a verified pre-change restic snapshot ID')
    args = parser.parse_args()
    changes, report = inventory()
    if args.apply is not None:
        require(args.apply == report['plan'], 'Plan changed. Preview again.')
        require(re.fullmatch('[a-f0-9]{8,64}', args.backup or ''),
                'Confirm a fresh verified snapshot with --backup ID.')
        require(changes, 'No changes to apply.')
        report['backup'] = args.backup
        report['applied'] = 0
        for source, target, expected in changes:
            require(not source.is_symlink() and digest(source)[1] == expected,
                    'Source changed. Stop and preview again.')
            rename_exclusive(source, target)
            require(digest(target)[1] == expected, 'Content verification failed.')
            report['applied'] += 1
    print(json.dumps(report, sort_keys=True))


if __name__ == '__main__':
    try:
        main()
    except OSError as error:
        raise SystemExit(f'Stopped: {error.strerror}. Preview again.') from None
