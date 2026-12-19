"""Check local Work retention without syncing, indexing or repairing mail."""

import argparse
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import re
import subprocess
import time
from tempfile import NamedTemporaryFile
from collections import Counter


DAY = 86400


def indexed(home, name):
    root = home / ('.herbert/production/mu' if name == 'herbert' else '.cache/mu')
    if not (root / 'xapian').is_dir():
        raise ValueError('missing index')
    cmd = ['mu', 'find', '--fields=l']
    if name == 'herbert':
        cmd += ['--muhome', str(home / '.herbert/production/mu')]
    cmd += ['maildir:/work/history OR maildir:/work/recovered OR '
            'maildir:/work/archive']
    result = subprocess.run(cmd, capture_output=True, timeout=120)
    if result.returncode not in (0, 4):  # mu: no matches
        raise ValueError('index unavailable')
    return set(os.fsdecode(result.stdout).splitlines())


def inventory(work, name, **kwargs):
    # Reuse the read-only previews, never the tools' apply entry points.
    spec = importlib.util.spec_from_file_location(
        name, Path(__file__).with_name(name + '.py'))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    module.WORK = work
    module.DEST = work / 'recovered'
    return module.inventory(**kwargs)


def mailbox_stamp(work):
    stamps = []
    for box in ('inbox', 'history'):
        folder = work / box
        if (folder / '.mbsyncstate.journal').exists():
            raise ValueError('sync in progress')
        stamps.append((folder / '.mbsyncstate').stat().st_mtime_ns)
    for box in ('inbox', 'history', 'archive', 'recovered'):
        for part in ('cur', 'new'):
            stamps.append((work / box / part).stat().st_mtime_ns)
    return stamps


def fingerprint(pairs):
    return hashlib.sha256(json.dumps(pairs).encode()).hexdigest()


def history(work, report, issues):
    folder = work / 'history'
    raw = (folder / '.mbsyncstate').read_text()
    header, rows = raw.split('\n\n', 1)
    fields = dict(line.split() for line in header.splitlines())
    validity = [int(fields[k]) for k in ('FarUidValidity', 'NearUidValidity')]
    local, highest = map(int, (folder / '.uidvalidity').read_text().split())
    pulled = int(fields['MaxPulledUid'])
    pairs = sorted((int(near), int(far)) for far, near, *_ in
                   (line.split() for line in rows.splitlines()))
    near = {n for n, _ in pairs}
    far = {f for _, f in pairs}
    if (not pairs or min(near) < 1 or min(far) < 1 or local != validity[1]
            or max(near) > highest or max(far) > pulled
            or len(near) != len(pairs) or len(far) != len(pairs)):
        issues['invalid-state'] = 1
    old = report['baseline']
    if old and (validity != old['validity'] or pulled < old['pulled']
                or fingerprint(pairs[:old['count']]) != old['digest']):
        issues['mapping-changed'] = 1
    report['history_records'] = len(pairs)
    report['max_pulled_uid'] = pulled
    paths = {}
    ids = Counter()
    for box in ('history', 'archive', 'recovered'):
        count = 0
        for part in ('cur', 'new'):
            directory = work / box / part
            if directory.is_symlink() or directory.parent.is_symlink():
                raise ValueError('linked mailbox')
            for path in directory.iterdir():
                if path.name.startswith('.'):
                    continue
                if path.is_symlink() or not path.is_file():
                    raise ValueError('unexpected entry')
                info = path.stat()
                paths[str(path)] = info.st_ctime
                count += 1
                if not info.st_size:
                    issues['empty'] += 1
                if box == 'history':
                    match = re.search(r',U=(\d+)(?=[:,]|$)', path.name)
                    if match:
                        ids[int(match[1])] += 1
                    else:
                        issues['unmarked'] += 1
        report[box + '_files'] = count
    missing = sorted(near - ids.keys())
    report['gap_digest'] = fingerprint(missing)
    issues['missing-uid'] = len(missing)
    issues['duplicate-uid'] = sum(n - 1 for n in ids.values())
    issues['unexpected-uid'] = len(ids.keys() - near)
    if old and report['recovered_files'] < old['recovered']:
        issues['recovered-shrank'] = 1
    if not (issues['invalid-state'] or issues['mapping-changed']):
        report['baseline'] = dict(validity=validity, count=len(pairs),
                                  pulled=pulled, digest=fingerprint(pairs),
                                  recovered=max(old.get('recovered', 0),
                                                report['recovered_files']))
    return paths


def inspect(home, now, previous):
    issues = Counter()
    report = dict(checked_at=now, baseline=previous.get('baseline', {}),
                  unindexed={}, lag_since={})
    for job, relative, limit in (
            ('inbox', '.cache/mail-sync/accounts/work.json', DAY),
            ('history', '.cache/mail-sync/accounts/work-history.json', DAY),
            ('backup', '.local/state/work-mail-backup/status.json', 2 * DAY),
            ('verification', '.local/state/work-mail-backup/verification.json',
             9 * DAY)):
        try:
            last = int(json.loads((home / relative).read_text())['last_success'])
        except (OSError, KeyError, ValueError, TypeError):
            last = 0
        report[job + '_last_success'] = last
        if job == 'verification' and not last:
            # Allow the first scheduled check time to run after activation.
            since = previous.get('verification_missing_since', now)
            report['verification_missing_since'] = since
            if 0 <= now - since < 2 * DAY:
                continue
        if not last or not 0 <= now - last < limit:
            issues[job + '-stale'] = 1
    work = home / 'Mail/work'
    try:
        stamp = mailbox_stamp(work)
        paths = history(work, report, issues)
        copies, unidentified, _ = inventory(work, 'recover')
        issues['stranded'] = len(copies)
        issues['unidentified'] = unidentified
        for name in ('mu', 'herbert'):
            try:
                missing = paths.keys() - indexed(home, name)
            except (OSError, ValueError, subprocess.TimeoutExpired):
                issues[name + '-unavailable'] = 1
                continue
            report['unindexed'][name] = len(missing)
            if missing:
                since = previous.get('lag_since', {}).get(name, now)
                report['lag_since'][name] = since
                if (now - since >= 2 * DAY and
                        any(now - paths[p] >= 2 * DAY for p in missing)):
                    issues[name + '-lag'] = 1
        drift = None
        if not (issues['inbox-stale'] or issues['history-stale']):
            _, drift = inventory(work, 'reconcile', recent_since=now - DAY)
        if stamp != mailbox_stamp(work):
            raise ValueError('mail changed during audit')
        if drift is not None:
            report['flag_drift'] = drift
            issues['flag-drift'] = (drift['mirror'] + drift['complete']
                                    - drift['recent_unmatched'])
    except (OSError, ValueError, KeyError, SystemExit):
        report['baseline'] = previous.get('baseline', {})
        issues['audit-incomplete'] = 1
    report['issues'] = dict(+issues)
    return report


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--scheduled', action='store_true')
    args = parser.parse_args()
    home = Path.home()
    status = home / '.local/state/work-mail-audit/status.json'
    previous = json.loads(status.read_text()) if status.exists() else {}
    now = int(time.time())
    if (args.scheduled and 0 <= now - previous.get('checked_at', 0) < DAY
            and 'audit-incomplete' not in previous.get('issues', {})):
        return
    result = inspect(home, now, previous)
    if not args.scheduled:
        print(json.dumps(result, sort_keys=True))
    else:
        samples = previous.get('flag_history', [])
        if 'flag_drift' in result:
            samples.append({'checked_at': now, **result['flag_drift']})
        result['flag_history'] = samples[-7:]
        status.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        with NamedTemporaryFile('w', dir=status.parent, delete=False) as tmp:
            tmp.write(json.dumps(result) + '\n')
        Path(tmp.name).replace(status)
        worse = any(count > previous.get('issues', {}).get(key, 0)
                    for key, count in result['issues'].items())
        changed_gap = ('missing-uid' in result['issues'] and
                       result.get('gap_digest') != previous.get('gap_digest'))
        if worse or changed_gap:
            subprocess.run(['/usr/bin/osascript', '-e',
                            'display notification "Review work-mail-audit status" '
                            'with title "Work mail integrity"'], check=False)


if __name__ == '__main__':
    main()
