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
    (root / 'inbox/.mbsyncstate').write_text('baseline')
    (root / 'inbox/new/live:2,').write_text('Message-ID: <b>\n\ntwo')
    for path in ('.cache/mail-sync/accounts/work.json',
                 '.cache/mail-sync/accounts/work-history.json',
                 '.local/state/work-mail-backup/status.json',
                 '.local/state/work-mail-backup/verification.json'):
        target = tmp_path / path
        target.parent.mkdir(parents=True, exist_ok=True)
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


def test_detect_only_and_defer_recent_unmatched(home):
    work = home / 'Mail/work'
    (work / 'inbox/new/live:2,').rename(work / 'inbox/cur/live:2,FS')
    (work / 'archive/cur/private:2,F').write_text('Message-ID: <secret>\n\nx')
    (work / 'recovered/cur/saved:2,').write_text('Message-ID: <c>\n\ny')
    (work / 'recovered/cur/deleted:2,FT').write_text('Message-ID: <d>\n\nz')
    before = {p: p.read_bytes() for p in work.rglob('*') if p.is_file()}
    first = audit.inspect(home, 1000000, {})
    assert first['flag_drift'] == {
        'mirror': 1, 'complete': 2, 'recent_unmatched': 2, 'skipped': 0,
        'folders': {'archive': 1, 'history': 1, 'recovered': 1}}
    assert first['issues'] == {'flag-drift': 1}
    assert 'private' not in json.dumps(first) and 'secret' not in json.dumps(first)
    now = int(home.stat().st_ctime) + 2 * audit.DAY
    for p in home.rglob('*.json'):
        p.write_text(json.dumps({'last_success': now}))
    later = audit.inspect(home, now, first)
    assert later['issues'] == {'flag-drift': 3}
    assert later['flag_drift']['recent_unmatched'] == 0
    assert before == {p: p.read_bytes() for p in work.rglob('*') if p.is_file()}


def test_history_first_then_inbox_catches_up(home):
    live = home / 'Mail/work/inbox/new/live:2,'
    live.write_text('Message-ID: <other>\n\nother')
    first = audit.inspect(home, 1000000, {})
    assert first['flag_drift']['recent_unmatched'] == 1 and not first['issues']
    live.write_text('Message-ID: <b>\n\ntwo')
    later = audit.inspect(home, 1000001, first)
    assert later['flag_drift']['complete'] == 0 and not later['issues']


def test_stale_or_busy_inbox_cannot_confirm_flag_drift(home):
    report = home / '.cache/mail-sync/accounts/work.json'
    report.write_text('{"last_success":1}')
    result = audit.inspect(home, 1000000, {})
    assert result['issues'] == {'inbox-stale': 1}
    assert 'flag_drift' not in result
    report.write_text('{"last_success":999999}')
    (home / 'Mail/work/inbox/.mbsyncstate.journal').touch()
    result = audit.inspect(home, 1000000, {})
    assert 'flag_drift' not in result and 'audit-incomplete' in result['issues']


def test_keep_seven_scheduled_observations_without_identifiers(home, monkeypatch):
    monkeypatch.setenv('HOME', str(home))
    monkeypatch.setattr('sys.argv', ['audit', '--scheduled'])
    now = 1000000
    monkeypatch.setattr(audit.time, 'time', lambda: now)
    for _ in range(8):
        for path in (home / '.cache').rglob('*.json'):
            path.write_text(json.dumps({'last_success': now}))
        (home / '.local/state/work-mail-backup/status.json').write_text(
            json.dumps({'last_success': now}))
        audit.main()
        now += audit.DAY
    status = json.loads((home / '.local/state/work-mail-audit/status.json').read_text())
    samples = status['flag_history']
    assert len(samples) == 7
    assert samples[0]['checked_at'] == 1000000 + audit.DAY
    assert samples[-1] == {'checked_at': now - audit.DAY, **status['flag_drift']}
    assert 'plan' not in samples[0]


def test_verification_staleness_is_independent_of_daily_backups(home):
    (home / '.local/state/work-mail-backup/verification.json').unlink()
    first = audit.inspect(home, 1000000, {})
    assert 'verification-stale' not in first['issues']
    now = 1000000 + 2 * audit.DAY
    backup = home / '.local/state/work-mail-backup'
    (backup / 'status.json').write_text(json.dumps({'last_success': now}))
    missing = audit.inspect(home, now, first)
    assert 'verification-stale' in missing['issues']
    assert 'backup-stale' not in missing['issues']
    report = backup / 'verification.json'
    report.write_text(json.dumps({'last_success': now, 'status': 'ok'}))
    good = audit.inspect(home, now, missing)
    assert good['verification_last_success'] == now
    assert 'verification-stale' not in good['issues']
    late = audit.inspect(home, now + 9 * audit.DAY, good)
    assert 'verification-stale' in late['issues']


def test_invalid_state_does_not_replace_baseline(home):
    first = audit.inspect(home, 1000000, {})
    (home / 'Mail/work/history/.mbsyncstate').write_text('broken')
    result = audit.inspect(home, 1000001, first)
    assert 'audit-incomplete' in result['issues']
    assert result['baseline'] == first['baseline']
