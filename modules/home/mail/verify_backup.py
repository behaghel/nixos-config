"""Weekly repository check and in-memory recovery of a Work mail sample."""

import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import subprocess
import sys
import tempfile
import time


DAY = 86400
REPO = 'rclone:mail-work-drive:nixos-config-work-mail'
SAMPLE = re.compile(r'recovered-\d+-([a-f0-9]{64}):2,[a-zA-Z]*')


def restic(*args):
    # Never inherit a terminal or emit backend diagnostics, paths or MIME.
    return subprocess.run(
        ['timeout', '--kill-after=30s', '15m', 'restic', '--no-cache',
         '--repo', REPO, *args],
        stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL, check=True,
    ).stdout


def sample_from_snapshot(work, snapshot):
    """Use a digest recorded at original recovery, not today's live file."""
    folder = work / 'recovered/cur'
    listing = restic('ls', '--json', snapshot, str(folder))
    rows = iter(map(json.loads, listing.splitlines()))
    meta = next(rows, {})
    if (meta.get('struct_type') != 'snapshot' or meta.get('id') != snapshot
            or meta.get('paths') != [str(work)]):
        raise ValueError('unexpected snapshot')
    samples = []
    for row in rows:
        if row.get('type') != 'file' or not 0 < row['size'] <= 1024 * 1024:
            continue
        path = Path(row['path'])
        match = SAMPLE.fullmatch(path.name)
        if path.parent == folder and match:
            samples.append((str(path), match[1]))
    if not samples:
        raise ValueError('no eligible recovered sample')
    return secrets.choice(samples)


def verify(work, snapshot):
    stage = 'check'
    try:
        restic('check', '--read-data-subset=64M')
        stage = 'snapshot'
        path, expected = sample_from_snapshot(work, snapshot)
        stage = 'sample'
        payload = restic('dump', snapshot, path)
        if hashlib.sha256(payload).hexdigest() != expected:
            return 'content-mismatch'
    except subprocess.CalledProcessError as error:
        if error.returncode in (124, 137):
            return stage + '-timeout'
        if error.returncode == 11:
            return 'locked'
        if error.returncode == 12:
            return 'credentials'
        return stage + '-failed'
    except (OSError, ValueError, TypeError, KeyError, AttributeError):
        return stage + '-failed'
    return 'ok'


def main(work, state, notifier):
    os.umask(0o077)
    now = int(time.time())
    report = state / 'verification.json'
    previous = json.loads(report.read_text()) if report.exists() else {}
    last = previous.get('last_success', 0)
    if last and 0 <= now - last < 7 * DAY:
        return 0
    # Do not repeatedly download packs on each hourly wake after a failure.
    if (previous.get('status') not in (None, 'ok', 'locked')
            and 0 <= now - previous['last_attempt'] < DAY):
        return 0
    backup = json.loads((state / 'status.json').read_text())
    if backup.get('status') != 'ok':
        return 0  # Today's backup is deferred or incomplete.
    snapshot = backup['snapshot_id']
    if re.fullmatch('[a-f0-9]{64}', snapshot):
        status = verify(work, snapshot)
    else:
        status = 'snapshot-failed'
    result = dict(status=status, last_attempt=now, last_success=last,
                  snapshot_id=previous.get('snapshot_id', ''))
    if status == 'ok':
        result.update(last_success=int(time.time()), snapshot_id=snapshot)
    with tempfile.NamedTemporaryFile('w', dir=state, delete=False) as tmp:
        json.dump(result, tmp)
        tmp.write('\n')
    Path(tmp.name).replace(report)
    print('work-mail-verification:', status)
    if status not in ('ok', 'locked') and status != previous.get('status'):
        subprocess.run([notifier, '-e',
                        'display notification "Check verification.json; '
                        'retry scheduled" with title "Work mail backup check failed"'],
                       check=False)
    return int(status not in ('ok', 'locked'))


if __name__ == '__main__':
    raise SystemExit(main(Path(sys.argv[1]), Path(sys.argv[2]), sys.argv[3]))
