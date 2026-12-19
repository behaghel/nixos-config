"""Exercise the daily work backup without real mail, Drive or Keychain."""

import hashlib
import json
import os
from pathlib import Path
import subprocess

import pytest


SCRIPT = Path(__file__).resolve().parents[1] / 'modules/home/mail/backup.sh'


@pytest.fixture(scope='module')
def tools():
    paths = subprocess.check_output(
        ['nix', 'build', '--no-link', '--print-out-paths', '--inputs-from', '.',
         'nixpkgs#flock', 'nixpkgs#coreutils', 'nixpkgs#jq', 'nixpkgs#restic'],
        cwd=SCRIPT.parents[3], text=True,
    ).splitlines()
    return ':'.join([*(f'{path}/bin' for path in paths), os.environ['PATH']])


@pytest.fixture
def job(tmp_path, tools):
    work = tmp_path / 'Mail/work'
    for folder in ('inbox', 'history', 'archive', 'recovered'):
        (work / folder / 'cur').mkdir(parents=True)
    (work / 'history/.mbsyncstate').write_text('fixture')
    (work / 'recovered/cur/sample:2,S').write_text('sample message')
    (tmp_path / 'Mail/personal').mkdir()
    log = tmp_path / 'calls'
    fake = tmp_path / 'restic'
    fake.write_text('''#!/bin/sh
printf '%s\\n' "$RESTIC_PASSWORD_COMMAND" "$@" >> "$HOME/calls"
echo "private diagnostic ${DETAIL:-}" >&2
echo '{"message_type":"summary","snapshot_id":"0123456789abcdef"}'
exit "${RESULT:-0}"
''')
    fake.chmod(0o700)
    env = dict(HOME=str(tmp_path), PATH=f'{tmp_path}:{tools}',
               source_dir=str(work), sync_lock=str(tmp_path / 'sync.lock'),
               state_dir=str(tmp_path / 'state'), reader='/fixture/reader',
               notifier='true')
    report = tmp_path / 'state/status.json'

    def run(**extra):
        proc = subprocess.run(['bash', str(SCRIPT)], env={**env, **extra},
                              capture_output=True, timeout=15)
        assert b'private diagnostic' not in proc.stdout + proc.stderr
        return proc.returncode

    return run, log, report, work


def test_scope_and_daily_gate(job):
    run, log, report, work = job
    assert run() == 0
    args = log.read_text().splitlines()
    assert args[0] == '/fixture/reader veriff/mail-backup/restic'
    assert args[1:] == ['--no-cache', '--repo',
                        'rclone:mail-work-drive:nixos-config-work-mail',
                        'backup', '--json', str(work)]
    status = json.loads(report.read_text())
    assert status['status'] == 'ok' and status['last_success'] > 0
    assert status['snapshot_id'] == '0123456789abcdef'
    assert run() == 0 and log.read_text().splitlines() == args
    status['last_success'] = 1
    report.write_text(json.dumps(status))
    assert run(RESULT='3') != 0
    assert json.loads(report.read_text())['last_success'] == 1
    assert run() == 0
    assert log.read_text().splitlines() == args * 3


@pytest.mark.parametrize(('detail', 'category'), [
    ('dial tcp: no such host', 'network'),
    ('wrong password or no key found', 'credentials'),
    ('repository is already locked', 'locked'),
    ('unknown failure', 'unknown'),
])
def test_redacted_failure(job, detail, category):
    run, _, report, _ = job
    assert run(RESULT='1', DETAIL=detail) != 0
    status = json.loads(report.read_text())
    assert status['status'] == 'restic-error-1'
    assert status['diagnostic'] == category
    assert 'private diagnostic' not in report.read_text()
    assert status['last_success'] == 0


def test_real_encrypted_restore(job, tools, tmp_path):
    """Substitute a disposable local repository and a dummy password reader."""
    run, _, report, work = job
    reader = tmp_path / 'reader'
    reader.write_text('#!/bin/sh\necho dummy-fixture-password\n')
    reader.chmod(0o700)
    env = dict(HOME=str(tmp_path), PATH=tools,
               RESTIC_PASSWORD_COMMAND=str(reader))
    repo = tmp_path / 'repo'

    def restic(*args):
        subprocess.run(['restic', '--no-cache', '--repo', str(repo), *args],
                       env=env, check=True, timeout=30)

    restic('init')
    mail = b'Message-ID: <private@example.invalid>\n\nprivate diagnostic'
    digest = hashlib.sha256(mail).hexdigest()
    sample = work / 'recovered/cur' / f'recovered-1-{digest}:2,S'
    sample.write_bytes(mail)
    (tmp_path / 'restic').write_text('''#!/bin/sh
set -eu
[ "$3" = rclone:mail-work-drive:nixos-config-work-mail ] || exit 65
shift 3
export PATH="${PATH#*:}"
exec restic --no-cache --repo "$HOME/repo" "$@"
''')
    assert run(reader=str(reader)) == 0
    restic('check', '--read-data')
    target = tmp_path / 'restore'
    restic('restore', json.loads(report.read_text())['snapshot_id'],
           '--verify', '--target', str(target))
    restored = target / str(work).lstrip('/')
    for path in work.rglob('*'):
        if path.is_file():
            assert (restored / path.relative_to(work)).read_bytes() == path.read_bytes()
    assert not (restored.parent / 'personal').exists()

    # Verify from the encrypted snapshot, not by reading the live message.
    sample.unlink()
    result = report.with_name('verification.json')
    verify = SCRIPT.with_name('verify_backup.py')

    def check(success=True):
        proc = subprocess.run(
            ['python3', '-IB', str(verify), str(work), str(report.parent),
             'true'], env={**env, 'PATH': f'{tmp_path}:{tools}'},
            capture_output=True, timeout=60)
        assert (proc.returncode == 0) == success, proc.stderr
        assert b'private' not in proc.stdout + proc.stderr
        assert digest not in result.read_text()
        return json.loads(result.read_text())

    verified = check()
    assert verified['status'] == 'ok' and verified['last_success'] > 0
    assert verified['snapshot_id'] == json.loads(report.read_text())['snapshot_id']
    assert not sample.exists()
    assert check() == verified
    # Restic can faithfully restore a file that was already damaged at backup.
    sample.write_bytes(b'private diagnostic: damaged before backup')
    report.unlink()
    assert run(reader=str(reader)) == 0
    verified['last_success'] = 1
    result.write_text(json.dumps(verified))
    mismatch = check(False)
    assert mismatch['status'] == 'content-mismatch'
    assert mismatch['snapshot_id'] == verified['snapshot_id']
    assert check() == mismatch  # no hourly retries of a failed data check
    # A missing pack must prevent a new success, even on an earlier good run.
    result.write_text(json.dumps(verified))
    pack = next(p for p in (repo / 'data').glob('*/*') if p.is_file())
    pack.rename(tmp_path / 'missing-pack')
    failed = check(False)
    assert failed['status'] == 'check-failed' and failed['last_success'] == 1


def test_incomplete_source(job):
    run, log, report, work = job
    (work / 'history/.mbsyncstate').unlink()
    assert run() != 0 and not log.exists()
    assert json.loads(report.read_text())['status'] == 'source-incomplete'


@pytest.mark.parametrize('suffix', ['', '.history'])
def test_busy_sync_defers_backup(job, suffix):
    import fcntl
    run, log, report, work = job
    with (work.parents[1] / ('sync.lock' + suffix)).open('w') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        assert run() == 0 and not log.exists()
        assert json.loads(report.read_text())['status'] == 'sync-busy'
    assert run() == 0 and log.exists()
