"""List or build flake checks for the current Nix system."""

import json
import re
import subprocess
import sys


DESCRIPTIONS = {
    'activation-receipt': 'Home activation receipts',
    'agent-session': 'Managed worktrees and agent-session CLI',
    'aws-session-once': 'AWS session helper',
    'file-associations': 'Default applications and file associations',
    'gpg-module': 'GPG Home Manager configuration',
    'hammerspoon': 'Hammerspoon configuration',
    'marketplace': 'Plugin catalogue, Pi extensions and publishing',
    'mele-exit-node': 'MeLE exit-node configuration',
    'opencode-context7': 'OpenCode Context7 integration',
    'opencode-model-config-modes': 'OpenCode model configuration modes',
    'openwrt': 'OpenWrt configuration and exit tunnel',
    'pi-module': 'Pi Home Manager configuration and launcher',
    'pi-relative-paths': 'Pi relative-path extension',
    'shell-module': 'Shell configuration and Lix compatibility',
    'tmux-recovery': 'tmux session recovery',
    'workon-herdr': 'workon terminal selection and Herdr integration',
    'yknotify-context': 'YubiKey notification context and diagnostics',
    'zsh-direnv-completion': 'Zsh completion with direnv',
}


def main(args):
    if args == ['all']:
        return subprocess.call(['nix', 'flake', 'check'])
    if args != ['list'] and (not args or any(
        name in ('all', 'list') or not re.fullmatch(r'\w[\w-]*', name)
        for name in args
    )):
        raise SystemExit('usage: check list | all | NAME [NAME ...]')

    system = subprocess.check_output(
        ['nix', 'eval', '--impure', '--raw', '--expr', 'builtins.currentSystem'],
        text=True,
    ).strip()
    root = f'.#checks.{system}'
    if args == ['list']:
        names = subprocess.check_output([
            'nix', 'eval', '--json', root, '--apply', 'builtins.attrNames',
        ])
        for name in json.loads(names):
            print(f'{name:30} {DESCRIPTIONS.get(name, "")}')
        return 0

    return subprocess.call(['nix', 'build', '--no-link', '-L',
                            *(f'{root}.{name}' for name in args)])


if __name__ == '__main__':
    try:
        sys.exit(main(sys.argv[1:]))
    except subprocess.CalledProcessError as error:
        sys.exit(error.returncode)
