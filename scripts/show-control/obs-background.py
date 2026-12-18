"""Check or set the saved OBS camera background via macOS Accessibility."""

import ctypes as c
import subprocess
import sys
import time

ax = c.CDLL('/System/Library/Frameworks/ApplicationServices.framework/ApplicationServices')
ptr = c.c_void_p
long = c.c_long
utf8 = 0x08000100


def bind(name, result, *args):
    function = getattr(ax, name)
    function.restype = result
    function.argtypes = args
    return function


application = bind('AXUIElementCreateApplication', ptr, c.c_int)
attribute = bind('AXUIElementCopyAttributeValue', c.c_int, ptr, ptr, ptr)
action = bind('AXUIElementPerformAction', c.c_int, ptr, ptr)
string = bind('CFStringCreateWithCString', ptr, ptr, c.c_char_p, long)
copy_text = bind('CFStringGetCString', c.c_bool, ptr, ptr, long, long)
plain = bind('CFAttributedStringGetString', ptr, ptr)
number = bind('CFNumberGetValue', c.c_bool, ptr, long, ptr)
count = bind('CFArrayGetCount', long, ptr)
item = bind('CFArrayGetValueAtIndex', ptr, ptr, long)


def get(element, key):
    result = ptr()
    name = string(None, ('AX' + key).encode(), utf8)
    if element and attribute(element, name, c.byref(result)) == 0:
        return result.value


def children(element, key='Children'):
    array = get(element, key)
    return [item(array, i) for i in range(count(array))] if array else []


def text(element, key='Identifier'):
    value = get(element, key)
    if value and key == 'AttributedDescription':
        value = plain(value)
    buf = c.create_string_buffer(512)
    if value and copy_text(value, buf, len(buf), utf8):
        return buf.value.decode()


def checked(element):
    value = get(element, 'Value')
    result = c.c_int64()
    if not value or not number(value, 4, c.byref(result)):
        raise RuntimeError('Cannot read camera control state')
    return result.value == 1


def press(element):
    if action(element, string(None, b'AXPress', utf8)):
        raise RuntimeError('Accessibility press failed')


def find(elements, identifier):
    matches = [e for e in elements if text(e) == identifier]
    if len(matches) != 1:
        raise RuntimeError(f'Expected one {identifier}; check OBS and Accessibility')
    return matches[0]


def controls(app):
    window, = children(app, 'Windows')
    group, = children(window)
    rows = children(group)
    if text(find(rows, 'app-name'), 'AttributedDescription') != 'OBS Studio':
        raise RuntimeError('Select OBS Studio in Audio and Video Controls')
    for i, row in enumerate(rows):
        if (text(row, 'Role') == 'AXStaticText'
                and text(row, 'Value') == 'Logitech Webcam C930e'):
            if text(rows[i + 1], 'Role') == 'AXDisclosureTriangle':
                return rows[i + 1:]
    raise RuntimeError('Logitech Webcam C930e not found under OBS Studio')


def background(app):
    disclosure, *rows = controls(app)
    if not checked(disclosure):
        press(disclosure)
        time.sleep(0.35)
        rows = controls(app)[1:]
    for row in rows:
        if text(row, 'Role') == 'AXStaticText':
            break
        if text(row) == 'background-effects':
            for control in children(row):
                if (text(control, 'Role') == 'AXCheckBox'
                        and text(control, 'AttributedDescription') == 'Background'):
                    return control
    raise RuntimeError('No Background toggle for Logitech')


def main(mode):
    if subprocess.run(['/usr/bin/pgrep', '-ix', 'OBS'],
                      stdout=subprocess.DEVNULL).returncode:
        raise RuntimeError('Open OBS and activate the Logitech webcam first')
    if not bind('AXIsProcessTrusted', c.c_bool)():
        raise RuntimeError('Allow Accessibility access for the terminal')
    pid = int(subprocess.check_output(['/usr/bin/pgrep', '-x', 'ControlCenter']))
    app = application(pid)
    bar = get(app, 'ExtrasMenuBar') or get(app, 'MenuBar')
    menu = find(children(bar), 'com.apple.menuextra.audiovideo')
    if children(app, 'Windows'):
        raise RuntimeError('Close Control Centre first')
    press(menu)
    try:
        time.sleep(0.45)
        control = background(app)
        desired = {'on': True, 'off': False}.get(mode)
        if desired is not None and checked(control) != desired:
            press(control)
            time.sleep(0.35)
        active = checked(background(app))
        if desired is not None and active != desired:
            raise RuntimeError(f'Background did not turn {mode}')
        print('OBS Logitech background:', 'on' if active else 'off')
    finally:
        if children(app, 'Windows'):
            press(menu)


if __name__ == '__main__':
    try:
        main(sys.argv[1] if len(sys.argv) == 2 else 'check')
    except (RuntimeError, ValueError, IndexError) as error:
        sys.exit(f'Control Centre: {error}')
