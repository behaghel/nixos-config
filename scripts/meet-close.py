"""Hand off a single Chrome Meet presentation to its selected camera."""

import ctypes as c
from pathlib import Path
import runpy
import subprocess
import sys
import time


def handoff(state, click, wait=time.sleep):
    on, presenting = state()
    if not presenting:
        return
    if not on:
        click('Turn on camera')
        for _ in range(10):
            wait(0.3)
            on, presenting = state()
            if not presenting:
                return
            if on:
                break
        if not on:
            raise RuntimeError('Camera not confirmed; leaving presentation up')
        wait(0.8)
    click('Stop presenting')
    for _ in range(6):
        wait(0.35)
        on, presenting = state()
        if on and not presenting:
            return
    raise RuntimeError('Check Meet camera and sharing manually')


def main(apply):
    ax = runpy.run_path(str(Path(__file__).with_name('obs-background.py')))
    bind, text, children = ax['bind'], ax['text'], ax['children']
    ptr = c.c_void_p
    type_id = bind('CFGetTypeID', c.c_ulong, ptr)
    url_id = bind('CFURLGetTypeID', c.c_ulong)()
    string = bind('CFURLGetString', ptr, ptr)
    app = ax['application'](int(subprocess.check_output(
        ['/usr/bin/pgrep', '-x', 'Google Chrome'])))

    def walk(element, boundary):
        role = text(element, 'Role')
        if role == boundary:
            yield element
        elif role not in ('AXStaticText', 'AXImage', 'AXTextField', 'AXWebArea'):
            for child in children(element):
                yield from walk(child, boundary)

    def url(area):
        value = ax['get'](area, 'URL')
        buf = c.create_string_buffer(4096)
        if value and type_id(value) == url_id and ax['copy_text'](
                string(value), buf, len(buf), ax['utf8']):
            return buf.value.split(b'?')[0].split(b'#')[0]
        return b''

    def meeting():
        matches = []
        for window in children(app, 'Windows'):
            if not (text(window, 'Title') or '').startswith('Meet - '):
                continue
            for area in walk(window, 'AXWebArea'):
                address = url(area)
                if address.startswith(b'https://meet.google.com/'):
                    matches.append((address, area))
        if len(matches) != 1:
            raise RuntimeError('Keep one Meet call visible in Chrome')
        return matches[0]

    address, _ = meeting()

    def controls():
        current, area = meeting()
        if current != address:
            raise RuntimeError('Meet tab changed')
        buttons = {}
        for button in (b for child in children(area) for b in walk(child, 'AXButton')):
            name = text(button, 'Title') or text(button, 'Description')
            if name in ('Turn on camera', 'Turn off camera', 'Stop presenting', 'Leave call'):
                if name in buttons:
                    raise RuntimeError('Ambiguous Meet buttons')
                buttons[name] = button
        if ('Leave call' not in buttons or
                ('Turn on camera' in buttons) == ('Turn off camera' in buttons)):
            raise RuntimeError('Cannot confirm Meet camera state')
        return buttons

    def state():
        buttons = controls()
        on = 'Turn off camera' in buttons
        sharing = 'Stop presenting' in buttons
        print(f'Meet: camera={on}, Stop presenting visible={sharing}', flush=True)
        return on, sharing

    def click(name):
        buttons = controls()
        if ('Stop presenting' not in buttons or name not in buttons or
                (name == 'Stop presenting' and 'Turn off camera' not in buttons)):
            raise RuntimeError('Meet controls changed; check manually')
        ax['press'](buttons[name])

    if apply:
        handoff(state, click)
    else:
        state()


if __name__ == '__main__':
    try:
        main(sys.argv[1:] == ['close'])
    except (RuntimeError, ValueError, subprocess.CalledProcessError) as error:
        sys.exit(f'Meet: {error}')
