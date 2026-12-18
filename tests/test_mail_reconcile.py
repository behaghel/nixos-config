"""One-time flag reconciliation, always under a disposable HOME."""

import json
import runpy
import os
from pathlib import Path
import subprocess
import sys

import pytest


SCRIPT = Path(__file__).resolve().parents[1] / 'modules/home/mail/reconcile.py'


def run(home, *args, success=True):
    p = subprocess.run([sys.executable, str(SCRIPT), *args],
                       env={**os.environ, 'HOME': str(home)},
                       text=True, capture_output=True)
    assert (p.returncode == 0) == success, p.stderr
    assert 'private' not in p.stdout + p.stderr
    return json.loads(p.stdout) if success else None


def message(mid, extra=b''):
    return (b'Message-ID: <private-' + mid + b'>\n' + extra
            + b'Content-Type: application/octet-stream\n\n\x00\xff\n')


@pytest.fixture
def work(tmp_path):
    root = tmp_path / 'Mail/work'
    for box in ('inbox', 'history', 'archive', 'recovered'):
        for part in ('cur', 'new'):
            (root / box / part).mkdir(parents=True)
        if box in ('inbox', 'history'):
            (root / box / '.mbsyncstate').write_text('baseline')
    (root / 'inbox/cur/live,U=1:2,F').write_bytes(message(b'a'))
    (root / 'history/cur/copy,U=7:2,RSa').write_bytes(
        message(b'a', b'X-TUID: synthetic\n'))
    (root / 'archive/cur/old,U=2:2,FP').write_bytes(message(b'b'))
    (root / 'history/new/mail,U=8:2,').write_bytes(message(b'b'))
    (root / 'recovered/cur/saved:2,').write_bytes(message(b'c'))
    (root / 'inbox/cur/deleted:2,FT').write_bytes(message(b'c'))
    (root / 'archive/cur/deleted:2,FT').write_bytes(message(b'd'))
    return root


def contents(root):
    return {str(p.relative_to(root)): (p.stat().st_ino, p.stat().st_mtime_ns,
                                      p.read_bytes())
            for p in root.rglob('*') if p.is_file()}


def test_preview_apply_and_repeat(tmp_path, work):
    before = contents(work)
    preview = run(tmp_path)
    assert contents(work) == before
    assert preview['complete'] == 3 and preview['mirror'] == 1
    assert preview['folders'] == {'history': 2, 'archive': 1, 'recovered': 1}
    result = run(tmp_path, '--apply', preview['plan'], '--backup', '12345678')
    assert result['applied'] == 4
    for old, new in [('history/cur/copy,U=7:2,RSa', 'history/cur/copy,U=7:2,FRa'),
                     ('archive/cur/old,U=2:2,FP', 'archive/cur/old,U=2:2,PS'),
                     ('history/new/mail,U=8:2,', 'history/cur/mail,U=8:2,S'),
                     ('recovered/cur/saved:2,', 'recovered/cur/saved:2,S')]:
        before[new] = before.pop(old)
    assert contents(work) == before
    assert not run(tmp_path)['folders']
    run(tmp_path, '--apply', preview['plan'], '--backup', '12345678', success=False)


@pytest.mark.parametrize('change', ['content', 'inbox', 'collision', 'link',
                                    'journal', 'state', 'backup'])
def test_stale_or_unsafe_plan(tmp_path, work, change):
    plan = run(tmp_path)['plan']
    args = ['--apply', plan, '--backup', '12345678']
    if change == 'content':
        (work / 'recovered/cur/saved:2,').write_bytes(message(b'changed'))
    elif change == 'inbox':
        (work / 'inbox/new/arrival:2,').write_bytes(message(b'c'))
    elif change == 'collision':
        (work / 'recovered/cur/saved:2,S').write_bytes(message(b'other'))
    elif change == 'link':
        (work / 'history/new/link').symlink_to(work / 'inbox/cur/live,U=1:2,F')
    elif change == 'journal':
        (work / 'history/.mbsyncstate.journal').touch()
    elif change == 'state':
        (work / 'inbox/.mbsyncstate').unlink()
    else:
        args = args[:2]
    before = contents(work)
    run(tmp_path, *args, success=False)
    assert contents(work) == before


def test_exclusive_rename_never_overwrites(work):
    rename = runpy.run_path(str(SCRIPT))['rename_exclusive']
    source = work / 'archive/cur/old,U=2:2,FP'
    target = work / 'archive/cur/old,U=2:2,PS'
    target.write_bytes(b'other message')
    before = contents(work)
    with pytest.raises(FileExistsError):
        rename(source, target)
    assert contents(work) == before


def test_skip_ambiguous_identity(tmp_path, work):
    (work / 'inbox/cur/second:2,').write_bytes(message(b'a'))
    (work / 'history/new/mail,U=8:2,').write_bytes(message(b'b') + b'other')
    (work / 'recovered/cur/saved:2,').write_bytes(b'No ID\n')
    result = run(tmp_path)
    assert not result['folders'] and result['skipped'] == 4
