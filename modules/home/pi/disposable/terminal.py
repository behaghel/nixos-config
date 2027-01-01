"""Exercise native Pi in a private PTY with fictional credentials, no prompts."""

import fcntl
import json
import os
from pathlib import Path
import pty
import re
import select
import shutil
import signal
import struct
import subprocess
import sys
import tempfile
import termios
import time

launcher = Path(__file__).resolve().with_name('launch.sh')
assets = Path('.cache/gondolin/images/objects/54dcf475-f250-58af-9aec-79b62dab0ad1')


def run(home, commands, expected_exit=0, script=launcher, args=(), extra=None):
    master, slave = pty.openpty()
    fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack('HHHH', 42, 150, 0, 0))
    env = dict(HOME=str(home), PATH=os.environ['PATH'], TERM='xterm-256color',
               FICTIONAL_HOST_ONLY='BLUEBERRY', PI_CODING_AGENT_DIR=str(home / 'wrong'))
    env.update(extra or {})
    proc = subprocess.Popen(['/bin/bash', script, *args], cwd=home, env=env,
                            stdin=slave, stdout=slave, stderr=slave, start_new_session=True)
    os.close(slave)
    try:
        frames = []
        for index, (command, expected) in enumerate(commands):
            if command:
                os.write(master, command.encode())
            end = time.monotonic() + 25
            data = b''
            text = ''
            while time.monotonic() < end:
                if select.select([master], [], [], 0.1)[0]:
                    try:
                        chunk = os.read(master, 65536)
                    except OSError:
                        break
                    if not chunk:
                        break
                    data += chunk
                text = re.sub(r'\x1b\[[0-?]*[ -/]*[@-~]', '', data.decode(errors='ignore'))
                # Drain the final frame until EOF so a full PTY cannot block exit.
                if index + 1 < len(commands) and expected and expected in text:
                    break
            if expected:
                assert expected in text, (expected, text[-800:])
            frames.append(text)
        assert proc.wait(timeout=5) == expected_exit
        return frames
    finally:
        if proc.poll() is None:
            os.killpg(proc.pid, signal.SIGTERM)
            proc.wait(timeout=5)
        os.close(master)


with tempfile.TemporaryDirectory() as temp:
    home = Path(temp)
    auth = home / '.pi-isle/agent/auth.json'
    auth.parent.mkdir(parents=True)
    fictional = json.dumps({'openai-codex': {
        'type': 'oauth', 'access': 'fiction', 'refresh': 'fiction',
        'expires': 4102444800000, 'accountId': 'fiction'}})
    auth.write_text(fictional)
    image = home / assets
    image.mkdir(parents=True)
    (image / 'manifest.json').write_text('{}')
    run(home, [(f'!touch {home}/escaped\r', 'at VM.create')], 1)
    assert not (home / 'escaped').exists()
    (image / 'manifest.json').unlink()
    image.rmdir()
    image.symlink_to(Path.home() / assets)
    # Remove only the adapter from an isolated launcher copy.
    broken = home / 'broken'
    (broken / 'node_modules').mkdir(parents=True)
    for name in ['launch.sh', 'boot.sh', 'main.mjs', 'runtime.mjs']:
        shutil.copyfile(launcher.with_name(name), broken / name)
    (broken / 'node_modules/@earendil-works').symlink_to(
        launcher.parent / 'node_modules/@earendil-works')
    run(home, [(f'!touch {home}/escaped\r', 'guest-files.mjs')], 1, broken / 'launch.sh')
    assert not (home / 'escaped').exists()
    auth.unlink()
    run(home, [('', 'Dedicated Codex login required')], 1)
    auth.write_text(fictional)
    ready = ('', 'guest offline')
    quit_pi = ('/quit\r', None)
    run(home, [ready, ('!touch marker; echo OS-$(uname -s)-END\r', 'OS-Linux-END'),
               ('!!echo NET-$(ls /sys/class/net)-END\r', 'NET-lo-END'),
               ('/new\r', 'fresh disposable workspace'), ('/reload\r', 'guest offline'),
               ('!test -e marker && echo KEPT-$(uname -s)-END\r', 'KEPT-Linux-END'),
               ('!echo START-$(uname -s); sleep 30\r', 'START-Linux'),
               ('\x1b', 'cancelled'), quit_pi])
    assert not (home / 'marker').exists()
    run(home, [ready, ('!!test ! -e marker && echo NEW-$(uname -s)-END\r', 'NEW-Linux-END'), quit_pi])
    print('Native Pi: failed boot, !, !!, replacement refusal, reload, cancellation and fresh VM passed')
    demo = launcher.parents[4] / 'tests/demo-pi-restricted.sh'
    frames = run(home, [('', 'public HTTP/S · LIVE worktree'),
                        ('!test ! -e src && test ! -e .git && test ! -e local.txt && echo NET-$(ls /sys/class/net)-END\r', 'NET-eth0 lo-END'),
                        ('!sed -i s/+/-/ lib/total.cjs && echo NET-$(./total)-END\r', 'NET-600-END'),
                        ('/quit\r', 'Primary unchanged. Removing demo.')], script=demo, args=('--project',))
    assert ' M lib/total.cjs' in frames[-1]
    print('Project: live source edit, isolated guest and unstaged host change passed')
    frames = run(home, [('', 'Restricted · Linux'),
               ('/changes\r', 'No guest changes'),
               ('!ln -s /etc/passwd link; echo CREATED-$(uname -s)\r', 'CREATED-Linux'),
               ('/changes\r', 'Cannot review'),
               ('!rm link; echo REMOVED-$(uname -s)\r', 'REMOVED-Linux'),
               ('!echo BEFORE-$(./total)-END\r', 'BEFORE-1000-END'),
               ('!!test ! -e .git && echo NET-$(ls /sys/class/net)-END\r', 'NET-lo-END'),
               ('!sed -i s/+/-/ src/total.cjs; echo AFTER-$(./total)-END\r', 'AFTER-600-END'),
               ('/reload\r', 'guest offline'),
               ('!echo STILL-$(./total)-END\r', 'STILL-600-END'),
               ('/changes\r', '+module.exports'),
               ('/export-patch\r', 'Save patch'),
               ('\r', 'Export cancelled'),
               ('/changes\r', '+module.exports'),
               ('/export-patch\r', 'Save patch'),
               ('\x1b[B\r', '.patch'),
               ('/quit\r', 'Review and export'),
               ('\x1b[B\x1b[B\r', 'Host checkout unchanged.')], script=demo)
    exported = re.search(r'/tmp/pi-candidate-[a-zA-Z0-9]{6}/[0-9a-f]{40}\.patch', frames[-3])
    assert exported, frames[-3][-500:]
    patch = Path(exported.group())
    try:
        assert '+module.exports = (price, refund) => price - refund;' in patch.read_text()
    finally:
        patch.unlink()
        patch.parent.rmdir()
    print('Restricted: manual patch export and clean host passed')
    contribution = ('--contribution',)
    start = ('', 'Restricted · Linux')
    quit_clean = ('/quit\r', 'Host checkout unchanged.')
    change = ('!sed -i s/+/-/ src/total.cjs; echo FIX-$(./total)-END\r', 'FIX-600-END')
    export_menu = ('/quit\r', 'Review and export')
    inspect = ('\x1b[B\r', 'Save patch and quit')
    finish = ('\x1b[B\r', 'Host checkout unchanged.')

    def check_export(frames, expected):
        assert expected in frames[-2]
        assert 'Accept and sign' not in frames[-2]
        saved = re.search(r'/tmp/pi-candidate-[a-zA-Z0-9]{6}/[0-9a-f]{40}\.patch', frames[-1])
        assert saved, frames[-1][-500:]
        path = Path(saved.group())
        try:
            assert expected in path.read_text()
        finally:
            path.unlink()
            path.parent.rmdir()

    frames = run(home, [start, change, export_menu, inspect, ('\r', 'Continuing work'),
                        ('!echo KEPT-$(./total)-END\r', 'KEPT-600-END'),
                        export_menu, inspect, finish], script=demo)
    check_export(frames, '+module.exports')
    menu = ('/quit\r', 'Review and submit changes')
    review = ('\x1b[B\r', 'Accept and sign')
    frames = run(home, [start, change, menu, ('\r', 'Continuing work'),
                        menu, review, ('\r', 'Returned for revision'),
                        ('!echo STILL-$(./total)-END\r', 'STILL-600-END'),
                        ('!sed -i s/price/amount/g src/total.cjs; echo NEW-$(./total)-END\r', 'NEW-600-END'),
                        menu, review, ('\x1b[B\r', 'Host checkout unchanged.')],
                 script=demo, args=contribution)
    assert 'price - refund' in frames[5] and 'amount - refund' in frames[-2]
    assert 'Verified signature, parent and complete tree:' in frames[-1]
    frames = run(home, [start, change, menu, ('\x1b[B\x1b[B\r', 'Host checkout unchanged.')],
                 script=demo, args=contribution)
    assert 'Verified signature' not in frames[-1]
    run(home, [start, ('!touch extra; echo EXTRA-$(uname -s)\r', 'EXTRA-Linux'), menu,
               ('\x1b[B\r', 'No verified checkpoint'),
               ('!test -f extra && rm extra; ln -s /etc/passwd link; echo LINK-$(uname -s)\r', 'LINK-Linux'),
               ('/quit\r', 'Cannot review these changes'), ('\r', 'Continuing work'),
               ('!rm link; echo CLEAN-$(uname -s)\r', 'CLEAN-Linux'), quit_clean],
        script=demo, args=contribution)
    print('Restricted: continue, reject, revise, sign, discard and unchanged exit passed')
    suspended = ('/quit\r', 'Suspend and quit')
    resume = ('\x1b[B\r', 'Suspended. Press Enter to resume')
    frames = run(home, [start, change,
                        ('!touch /tmp/transient; echo HISTORY-$(./total)-END\r', 'HISTORY-600-END'),
                        suspended, resume, ('\r', 'Resumed Restricted'),
                        ('!test ! -e /tmp/transient && echo FRESH-$(./total)-END\r', 'FRESH-600-END'),
                        ('/changes\r', '+module.exports'), suspended,
                        ('\x1b[B\x1b[B\r', 'Save patch and quit'), finish],
                 script=demo, args=('--resume',))
    assert 'HISTORY-600-END' in frames[5]
    check_export(frames, '+module.exports')
    print('Restricted: fresh process restored Pi history, guest files and original diff passed')
    if sys.argv[1:] == ['--mobile']:
        for flag in ('--mobile', '--mobile-resume'):
            run(home, [('', 'Confirm phone-only')], 64, demo, (flag,))
        fake = home / 'tailscale'
        fake.write_text('''#!/bin/bash
case "$*" in
  'status --json') echo '{"BackendState":"Running","Self":{"DNSName":"demo.example.ts.net."},"CertDomains":["demo.example.ts.net"]}' ;;
  'serve status --json') if test -f "$HOME/fake"; then cat "$HOME/fake"; else echo '{}'; fi ;;
  'serve --https=9443 http://127.0.0.1:'*)
    echo '{"Foreground":{"trial":{"TCP":{"9443":{"HTTPS":true}},"Web":{"demo.example.ts.net:9443":{"Handlers":{"/":{"Proxy":"'"$3"'"}}}}}}}' > "$HOME/fake"
    trap 'rm -f "$HOME/fake"; exit 0' INT TERM
    for ((i=0;i<200;i++)); do sleep 0.1; done ;;
  *) exit 1 ;;
esac
''')
        fake.chmod(0o700)
        opts = dict(PATH=f'{home}:{os.environ["PATH"]}', PILOT_PHONE_ONLY='confirmed',
                    PILOT_MOBILE_FORK=str(Path.home() / 'ws/pi-mobile'))
        assert shutil.which('tailscale', path=opts['PATH']) == str(fake)
        run(home, [start, ('!head -1 expenses.csv\r', 'date,currency'),
                   ('/phone share\r', 'Scan privately'), ('x', 'Phone awaiting scan'),
                   ('/phone off\r', 'Phone off. Guest retained.'),
                   ('/phone share\r', 'Scan privately'), ('x', 'Phone awaiting scan'),
                   ('/phone off\r', 'Phone off. Guest retained.'), quit_clean],
            script=demo, args=('--mobile',), extra=opts)
        frames = run(home, [('', 'review on quit'), ('/phone share\r', 'Scan privately'),
                            ('x', 'Phone awaiting scan'),
                            ('!echo net > report.txt; echo READY-$(uname -s)\r', 'READY-Linux'),
                            export_menu, inspect, finish], script=demo, args=('--mobile',), extra=opts)
        check_export(frames, '+net')
        frames = run(home, [start, ('/phone share\r', 'Scan privately'), ('x', 'Phone awaiting scan'),
                            ('!echo net > report.txt; echo READY-$(uname -s)\r', 'READY-Linux'),
                            suspended, resume, ('\r', 'Resumed Restricted'),
                            ('/phone status\r', 'Phone private'), suspended,
                            ('\x1b[B\x1b[B\r', 'Save patch and quit'), finish],
                     script=demo, args=('--mobile-resume',), extra=opts)
        assert 'Suspend with phone' not in frames[4]
        check_export(frames, '+net')
        print('Mobile: opt-in, simulated Serve, private resume and desktop quit export passed')
