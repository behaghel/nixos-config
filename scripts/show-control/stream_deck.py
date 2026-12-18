"""Build a local six-button Stream Deck Mini profile."""

import json
import secrets
import subprocess
import uuid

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


def profile(archive, name, render=icon):
    folder = str(uuid.uuid4()).upper() + '.sdProfile/'
    page = str(uuid.uuid4())
    path = folder + 'Profiles/' + page.upper() + '/'
    archive.writestr(folder + 'manifest.json', json.dumps({
        'Device': {'Model': '20GAI9901', 'UUID': ''},
        'Name': name, 'Version': '3.0',
        'Pages': {'Current': page, 'Default': page, 'Pages': [page]},
    }))
    actions = {}
    base = 'http://127.0.0.1:48937/' + secrets.token_hex(24) + '/'
    for i, (command, label, colour) in enumerate(BUTTONS):
        image = f'Images/{command}.png'
        archive.writestr(path + image, render(label, colour))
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
