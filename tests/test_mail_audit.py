"""Exercise the Work audit against isolated Maildirs and index results."""

import importlib.util
import json
from pathlib import Path

import pytest


MODULE = Path(__file__).resolve().parents[1] / 'modules/home/mail/audit.py'
spec = importlib.util.spec_from_file_location('audit', MODULE)
audit = importlib.util.module_from_spec(spec)
spec.loader.exec_module(audit)


@pytest.fixture
def home(tmp_path, monkeypatch):
    root = tmp_path / 'Mail/work'
    for box in ('history', 'inbox', 'recovered', 'archive'):
        for part in ('cur', 'new'):
            (root / box / part).mkdir(parents=True)
    hist = root / 'history'
    (hist / '.uidvalidity').write_text('2\n2\n')
    (hist / '.mbsyncstate').write_text(
        'FarUidValidity 1\nNearUidValidity 2\nMaxPulledUid 4\n'
        'MaxPushedUid 2\n\n3 1 S\n4 2 \n')
    (hist / 'cur/a,U=1:2,S').write_text('Message-ID: <a>\n\none')
    (hist / 'new/b,U=2:2,').write_text('Message-ID: <b>\n\ntwo')
    for path in ('.cache/mail-sync/accounts/work-history.json',
                 '.local/state/work-mail-backup/status.json'):
        target = tmp_path / path
        target.parent.mkdir(parents=True)
        target.write_text(json.dumps({'last_success': 999999}))
    monkeypatch.setattr(audit, 'indexed', lambda home, name: {
        str(p) for p in root.glob('*/*/*')})
    return tmp_path


def test_preview_and_persistent_regression(home):
    first = audit.inspect(home, 1000000, {})
    assert first['issues'] == {} and first['history_files'] == 2
    assert not (home / '.local/state/work-mail-audit').exists()
    hist = home / 'Mail/work/history'
    state = hist / '.mbsyncstate'
    state.write_text(state.read_text().replace('3 1 S', '5 1 S'))
    result = audit.inspect(home, 1000001, first)
    assert 'mapping-changed' in result['issues']
    assert result['baseline'] == first['baseline']
    assert 'mapping-changed' in audit.inspect(home, 1000002, result)['issues']


def test_anomalies_and_stranded_original(home):
    work = home / 'Mail/work'
    cur = work / 'history/cur'
    (cur / 'a,U=1:2,S').rename(cur / 'orphan:2,S')
    (cur / 'duplicate,U=2:2,').touch()
    (cur / 'unpaired,U=9:2,').write_text('other')
    (work / 'inbox/cur/private:2,T').write_text('Message-ID: <private>\n\nsecret')
    result = audit.inspect(home, 1000000, {})
    for issue in ('missing-uid', 'unmarked', 'duplicate-uid', 'empty',
                  'unexpected-uid', 'stranded'):
        assert result['issues'][issue] == 1
    assert 'private' not in json.dumps(result)
    assert 'secret' not in json.dumps(result)


def test_index_lag_and_stale_jobs(home, monkeypatch):
    monkeypatch.setattr(audit, 'indexed', lambda home, name: set())
    result = audit.inspect(home, 1000000, {})
    assert result['unindexed'] == {'mu': 2, 'herbert': 2}
    assert not result['issues']
    later = audit.inspect(home, int(home.stat().st_ctime) + 300000, result)
    for key in ('mu-lag', 'herbert-lag', 'backup-stale', 'history-stale'):
        assert key in later['issues']


def test_new_record_is_progress_not_regression(home):
    first = audit.inspect(home, 1000000, {})
    hist = home / 'Mail/work/history'
    state = hist / '.mbsyncstate'
    state.write_text(state.read_text().replace('PulledUid 4', 'PulledUid 7')
                     + '7 3 S\n')
    (hist / '.uidvalidity').write_text('2\n3\n')
    (hist / 'cur/c,U=3:2,S').write_text('three')
    later = audit.inspect(home, 1000001, first)
    assert not later['issues'] and later['baseline']['count'] == 3
    (hist / '.mbsyncstate.journal').touch()
    busy = audit.inspect(home, 1000002, first)
    assert busy['baseline'] == first['baseline']
    assert 'audit-incomplete' in busy['issues']


def test_daily_schedule_alerts_only_on_change(home, monkeypatch):
    monkeypatch.setenv('HOME', str(home))
    monkeypatch.setattr('sys.argv', ['audit', '--scheduled'])
    now = 1000000
    monkeypatch.setattr(audit.time, 'time', lambda: now)
    alerts = []
    monkeypatch.setattr(audit.subprocess, 'run',
                        lambda cmd, **kw: alerts.append(cmd))
    audit.main()
    status = home / '.local/state/work-mail-audit/status.json'
    assert not alerts and not (status.stat().st_mode & 0o077)
    (home / 'Mail/work/history/cur/a,U=1:2,S').unlink()
    now += 3700
    audit.main()
    assert not alerts
    for _ in range(2):
        now += audit.DAY
        for path in home.rglob('*.json'):
            if path != status:
                path.write_text(json.dumps({'last_success': now}))
        audit.main()
    assert len(alerts) == 1
    assert json.loads(status.read_text())['issues'] == {'missing-uid': 1}


def test_invalid_state_does_not_replace_baseline(home):
    first = audit.inspect(home, 1000000, {})
    (home / 'Mail/work/history/.mbsyncstate').write_text('broken')
    result = audit.inspect(home, 1000001, first)
    assert 'audit-incomplete' in result['issues']
    assert result['baseline'] == first['baseline']
