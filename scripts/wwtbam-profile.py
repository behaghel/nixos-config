"""Package the WWTBAM flow alongside a local annual scorecard."""

import argparse
import os
from pathlib import Path
import runpy
import shlex
import shutil
import subprocess
import zipfile

SOURCE = Path(__file__).resolve().parent
MODULES = SOURCE / 'show-control'


def launcher(root, name, mode):
    # Finder does not inherit the development shell's PATH.
    paths = [str(Path(shutil.which(tool)).parent)
             for tool in ('node', 'python3', 'magick')]
    path = root / (name + '.command')
    with path.open('x') as out:
        out.write('#!/bin/zsh\n')
        out.write(f'export PATH={shlex.quote(":".join(paths))}:"$PATH"\n')
        out.write('export WWTBAM_PACK="${0:A:h}"\n')
        if mode == 'live' and os.getenv('WWTBAM_MEET_CLOSE') == '1':
            out.write('export WWTBAM_MEET_CLOSE=1\n')
        out.write(f'node "$WWTBAM_PACK/controller/wwtbam-show.mjs" {mode}\n')
        out.write('if (( $? )); then read "?Show stopped. Press Return."; fi\n')
    path.chmod(0o700)


def bundle(root):
    # Copy only the runtime, never the annual assets or OBS credentials.
    subprocess.run(['node', SOURCE / 'wwtbam-show.mjs', 'list', root],
                   stdout=subprocess.DEVNULL, check=True)
    for name in ('controller', 'Practice.command', 'Show.command'):
        if (root / name).exists():
            raise SystemExit(f'Refusing to overwrite {root / name}')
    profile = root / 'Show.streamDeckProfile'
    if not profile.exists():
        generate = runpy.run_path(str(MODULES / 'stream_deck.py'))['profile']
        with zipfile.ZipFile(profile, 'x') as archive:
            generate(archive, 'Crowd Reveal')
        print('Import the new Show.streamDeckProfile on your Mini.')
    else:
        print('Keeping the existing Deck profile and its button URLs.')
    dest = root / 'controller'
    dest.mkdir(mode=0o700)
    shutil.copyfile(SOURCE / 'wwtbam-show.mjs', dest / 'wwtbam-show.mjs')
    modules = dest / MODULES.name
    modules.mkdir(mode=0o700)
    for path in [*MODULES.glob('*.mjs'), MODULES / 'obs-background.py',
                 MODULES / 'meet-close.py']:
        shutil.copyfile(path, modules / path.name)
    launcher(root, 'Practice', 'practice')
    launcher(root, 'Show', 'live')


if __name__ == '__main__':
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('pack', nargs='?', default=os.getenv('WWTBAM_PACK'))
    args = parser.parse_args()
    if not args.pack:
        parser.error('specify PACK_DIR or set WWTBAM_PACK')
    bundle(Path(args.pack).resolve())
