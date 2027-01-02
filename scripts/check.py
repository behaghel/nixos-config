"""List or build flake checks for the current Nix system."""

import json
import os
from fnmatch import fnmatchcase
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
    'module-api': 'Public modules in a standalone consumer',
    'opencode-context7': 'OpenCode Context7 integration',
    'opencode-model-config-modes': 'OpenCode model configuration modes',
    'openwrt': 'OpenWrt configuration and exit tunnel',
    'pi-module': 'Pi Home Manager configuration and launcher',
    'pi-relative-paths': 'Pi relative-path extension',
    'public-profiles': 'Public profile inventory and activation policy',
    'shell-module': 'Shell configuration and Lix compatibility',
    'tmux-recovery': 'tmux session recovery',
    'workon-herdr': 'workon terminal selection and Herdr integration',
    'yknotify-context': 'YubiKey notification context and diagnostics',
    'user-trust': 'Managed accounts and Nix trust are independent',
    'zsh-direnv-completion': 'Zsh completion with direnv',
}


# Direct source and fixture dependencies. Shared inputs can select several
# checks. Unknown paths require an explicit choice, not a guessed success.
SOURCES = {
    'activation-receipt': ('modules/flake/activate-home.nix', 'modules/flake/toplevel.nix',
                           'scripts/activation-receipt.py', 'tests/test-activation-receipt.py'),
    'agent-session': ('modules/flake/agent-session/*', 'tests/agent-session.test.ts',
                      'tests/agent-session-runner*', 'tests/agent-session-templates.test.ts',
                      'tests/agent-session-finish-output.ts',
                      'tests/agent-session-git.test.ts', 'tests/agent-session-repository.ts',
                      'tests/agent-session-arguments.test.ts', 'tests/agent-session-ownership.test.ts',
                      'tests/agent-session-batch-receipt.test.ts',
                      'tests/agent-session-eligibility.test.ts', 'tests/agent-session-inactivity.test.ts',
                      'tests/agent-session-presentation.test.ts', 'tests/agent-session-retirement-journal.test.ts',
                      'marketplace/plugins/devenv-workflow/pi/session-activity.ts',
                      'templates/*', 'devenv.nix', 'AGENTS.md', '.gitignore'),
    'aws-session-once': ('modules/home/darwin/aws-session-once/*',
                         'tests/test-aws-session-once.py'),
    'file-associations': ('modules/home/file-associations/*',),
    'gpg-module': ('modules/home/gpg.nix', 'modules/home/darwin/yknotify/*'),
    'hammerspoon': ('modules/home/hammerspoon/*', 'tests/test-hammerspoon-*.lua'),
    'marketplace': ('marketplace/*', 'templates/*', 'AGENTS.md', 'scripts/pi_publish.py',
                    'tests/test-pi-publish.py', 'tests/agent-session-skill.test.mjs'),
    'mele-exit-node': ('configurations/nixos/mele-hub/*',),
    'module-api': ('modules/flake/exports.nix', 'modules/flake/activate-home.nix',
                   'modules/flake/nixpkgs.nix', 'modules/common/myusers.nix',
                   'modules/common/local-network.nix', 'modules/nixos/gui/fonts.nix',
                   'modules/darwin/utm-builder.nix', 'modules/darwin/default.nix',
                   'modules/nixos/default.nix', 'modules/home/me.nix', 'modules/home/dev.nix',
                   'modules/home/nix.nix', 'modules/home/default.nix',
                   'modules/lib/home-profile.nix', 'configurations/home/example.nix',
                   'overlays/default.nix'),
    'opencode-context7': ('modules/home/opencode/*', 'modules/home/pass-launchers.nix'),
    'opencode-model-config-modes': ('modules/home/opencode/*', 'modules/home/pass-launchers.nix'),
    'openwrt': ('modules/openwrt/*', 'configurations/openwrt/*', 'modules/home/ssh/*',
                'modules/flake/openwrt.nix', 'tests/test-openwrt-*.py'),
    'pi-module': ('modules/home/pi/*', 'modules/home/herdr/*', 'modules/home/tmux/*',
                  'modules/home/pass-launchers.nix'),
    'pi-relative-paths': ('modules/home/pi/relative-paths/*',),
    'public-profiles': ('configurations/darwin/*', 'configurations/home/*',
                        'modules/flake/exports.nix',
                        'modules/flake/activate-home.nix', 'modules/flake/toplevel.nix'),
    'shell-module': ('modules/home/shell/*',),
    'tmux-recovery': ('modules/home/tmux/*', 'tests/tmux-recovery.sh',
                      'tests/test-tmux-snapshot.py'),
    'workon-herdr': ('modules/home/tmux/*', 'modules/home/herdr/*'),
    'yknotify-context': ('modules/home/darwin/yknotify/*', 'tests/test-yknotify-*.py'),
    'user-trust': ('modules/common/myusers.nix',),
    'zsh-direnv-completion': ('modules/home/direnv/completions.zsh',
                              'tests/zsh-direnv-completion.sh'),
}


def git_paths(*args):
    data = subprocess.check_output(['git', *args])
    return [os.fsdecode(path) for path in data.split(b'\0') if path]


def changed_checks():
    untracked = git_paths('ls-files', '--others', '--exclude-standard', '-z')
    if untracked:
        raise SystemExit(f'Nix omits untracked files. Stage or ignore: {untracked!r}')

    selected = set()
    missing = []
    for path in git_paths('diff', '--name-only', '--no-renames', '-z', 'HEAD', '--'):
        matches = [name for name, patterns in SOURCES.items()
                   if path == f'tests/{name}.nix' or any(
                       fnmatchcase(path, pattern) for pattern in patterns)]
        if not matches:
            missing.append(path)
        else:
            print(f'{path!r}: {", ".join(matches)}', flush=True)
            selected.update(matches)
    if missing:
        raise SystemExit(f'No mapping for {missing!r}. Choose checks by name or run check all.')
    return sorted(selected)


def main(args):
    if args == ['all']:
        return subprocess.call(['nix', 'flake', 'check'])
    if args == ['changed']:
        args = changed_checks()
        if not args:
            print('No changes since HEAD.')
            return 0
    if args != ['list'] and (not args or any(
        name in ('all', 'list', 'changed') or not re.fullmatch(r'\w[\w-]*', name)
        for name in args
    )):
        raise SystemExit('usage: check list | changed | all | NAME [NAME ...]')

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
