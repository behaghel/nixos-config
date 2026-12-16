"""Exercise the one-time recovery with an isolated home directory."""

import os
from pathlib import Path
import subprocess
import sys


SCRIPT = Path(__file__).resolve().parents[1] / 'modules/home/mail/recover.py'


def run(home, *args):
    return subprocess.run(
        [sys.executable, str(SCRIPT), *args],
        env={**os.environ, 'HOME': str(home)},
        capture_output=True, text=True,
    )


def fixture(home):
    work = home / 'Mail/work'
    for box in ('inbox', 'history', 'archive'):
        for part in ('cur', 'new', 'tmp'):
            (work / box / part).mkdir(parents=True)
    (work / 'history/.mbsyncstate').write_text('fixture state\n')
    source = work / 'inbox/cur/mail,U=7:2,FRST'
    source.write_bytes(b'Message-ID: <private@example.invalid>\r\n'
                       b'Content-Type: application/octet-stream\r\n\r\n\xff\x00')
    paired = work / 'inbox/cur/paired,U=8:2,ST'
    paired.write_bytes(b'Message-ID: <paired@example.invalid>\n\ncontent')
    (work / 'history/new/paired').write_bytes(paired.read_bytes())
    (work / 'inbox/cur/unknown:2,T').write_bytes(b'Subject: unknown\n\nfixture')
    return work, source


def test_preview_and_copy(tmp_path):
    work, source = fixture(tmp_path)
    original = source.read_bytes()
    preview = run(tmp_path)
    assert preview.returncode == 0, preview.stderr
    assert 'candidates=1' in preview.stdout and 'missing_id=1' in preview.stdout
    assert 'private@example' not in preview.stdout
    assert not (work / 'recovered').exists()
    receipt = preview.stdout.strip().split('plan=')[-1]
    result = run(tmp_path, '--apply', receipt)
    assert result.returncode == 0, result.stderr
    saved, = (work / 'recovered/cur').iterdir()
    assert saved.name.endswith(':2,FRS') and ',U=' not in saved.name
    assert saved.read_bytes() == source.read_bytes() == original
    assert saved.stat().st_ino != source.stat().st_ino
    assert not saved.stat().st_mode & 0o077
    assert (work / 'history/.mbsyncstate').read_text() == 'fixture state\n'
    assert 'candidates=0' in run(tmp_path).stdout
    assert run(tmp_path, '--apply', receipt).returncode != 0
    assert list((work / 'recovered/cur').iterdir()) == [saved]


def test_changed_content_and_missing_baseline_block_copy(tmp_path):
    work, source = fixture(tmp_path)
    receipt = run(tmp_path).stdout.strip().split('plan=')[-1]
    source.write_bytes(source.read_bytes() + b'changed')
    assert run(tmp_path, '--apply', receipt).returncode != 0
    assert not (work / 'recovered').exists()
    (work / 'history/.mbsyncstate').unlink()
    assert run(tmp_path).returncode != 0


def test_reject_destination_symlink(tmp_path):
    work, _ = fixture(tmp_path)
    (work / 'recovered').symlink_to(work / 'archive')
    assert run(tmp_path).returncode != 0
