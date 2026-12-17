"""Build local Mini buttons and Finder launchers without editing Elgato data."""

import json
import os
from pathlib import Path
import secrets
import shlex
import shutil
import subprocess
import uuid
import zipfile

ROOT = Path(os.getenv('WWTBAM_PACK', Path.home() / 'Downloads/Hey-Veriff-2026'))
SOURCE = Path(__file__).resolve().parent
BUTTONS = [
    ('back', 'BACK', '#24436a'), ('host', 'HOST', '#275875'),
    ('stop', 'SILENCE', '#a52542'), ('replay', 'REPLAY', '#24436a'),
    ('end', 'FINALE', '#673787'), ('next', 'NEXT', '#017660'),
]


def icon(label, colour):
    return subprocess.check_output([
        'magick', '-size', '144x144', 'xc:' + colour, '-gravity', 'center',
        '-font', '/System/Library/Fonts/Supplemental/Arial Bold.ttf',
        '-pointsize', '28' if len(label) > 5 else '36', '-fill', 'white',
        '-annotate', '+0+0', label, 'png:-',
    ])


def profile(archive):
    folder = str(uuid.uuid4()).upper() + '.sdProfile/'
    page = str(uuid.uuid4())
    path = folder + 'Profiles/' + page.upper() + '/'
    archive.writestr(folder + 'manifest.json', json.dumps({
        'Device': {'Model': '20GAI9901', 'UUID': ''},
        'Name': 'Crowd Reveal', 'Version': '3.0',
        'Pages': {'Current': page, 'Default': page, 'Pages': [page]},
    }))
    actions = {}
    base = 'http://127.0.0.1:48937/' + secrets.token_hex(24) + '/'
    for i, (command, label, colour) in enumerate(BUTTONS):
        image = f'Images/{command}.png'
        archive.writestr(path + image, icon(label, colour))
        plugin = 'com.elgato.streamdeck.system.website'
        actions[f'{i % 3},{i // 3}'] = {
            'ActionID': str(uuid.uuid4()), 'LinkedTitle': True,
            'Name': 'Website', 'State': 0, 'UUID': plugin,
            'Plugin': {'Name': 'Website', 'UUID': plugin, 'Version': '1.0'},
            'Settings': {'openInBrowser': False, 'path': base + command},
            'States': [{'Image': image, 'Title': ''}],
        }
    archive.writestr(path + 'manifest.json', json.dumps({
        'Controllers': [{'Actions': actions, 'Type': 'Keypad'}],
    }))


def launcher(name, mode):
    # Use the verified binaries even when Finder starts a fresh shell.
    paths = [str(Path(shutil.which(tool)).parent)
             for tool in ('node', 'python3', 'magick')]
    path = ROOT / (name + '.command')
    with path.open('x') as out:
        out.write('#!/bin/zsh\n')
        out.write(f'export PATH={shlex.quote(":".join(paths))}:"$PATH"\n')
        out.write('export WWTBAM_PACK="${0:A:h}"\n')
        if mode == 'live' and os.getenv('WWTBAM_MEET_CLOSE') == '1':
            out.write('export WWTBAM_MEET_CLOSE=1\n')
        out.write(f'node "$WWTBAM_PACK/controller/wwtbam-show.mjs" {mode}\n')
        out.write('if (( $? )); then read "?Show stopped. Press Return."; fi\n')
    path.chmod(0o700)


def bundle():
    # The performance must not depend on the lifetime of the Git worktree.
    dest = ROOT / 'controller'
    dest.mkdir(mode=0o700)
    for name in ('wwtbam-show.mjs', 'wwtbam.mjs', 'obs-background.py',
                 'meet-close.py'):
        shutil.copyfile(SOURCE / name, dest / name)


if __name__ == '__main__':
    os.umask(0o077)
    with zipfile.ZipFile(ROOT / 'Show.streamDeckProfile', 'x') as archive:
        profile(archive)
    bundle()
    launcher('Practice', 'practice')
    launcher('Show', 'live')
