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
import tempfile
import termios
import time

launcher = Path(__file__).resolve().with_name('launch.sh')
assets = Path('.cache/gondolin/images/objects/54dcf475-f250-58af-9aec-79b62dab0ad1')


def run(home, commands, expected_exit=0, script=launcher, args=()):
    master, slave = pty.openpty()
    fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack('HHHH', 42, 150, 0, 0))
    env = dict(HOME=str(home), PATH=os.environ['PATH'], TERM='xterm-256color',
               FICTIONAL_HOST_ONLY='BLUEBERRY', PI_CODING_AGENT_DIR=str(home / 'wrong'))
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
               ('/quit\r', 'Host checkout unchanged.')], script=demo)
    exported = re.search(r'/tmp/pi-candidate-[a-zA-Z0-9]{6}/[0-9a-f]{40}\.patch', frames[-2])
    assert exported, frames[-2][-500:]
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
