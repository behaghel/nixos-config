"""Run Home Manager once and report successful production activations to Pi."""

from datetime import datetime, timezone
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile


REPOSITORY = 'behaghel/nixos-config'
# Last confirmed activation before receipts were introduced (PR #161).
BASELINE = '685c4d5cedd439871bef3b6cf7621d59603dc274'


def git(*args):
    return subprocess.check_output(['git', *args], text=True).strip()


def checkout(revision):
    if (git('branch', '--show-current') != 'master'
            or git('rev-parse', 'HEAD') != revision
            or git('status', '--porcelain', '--untracked-files=normal')):
        return None
    remote = git('remote', 'get-url', 'origin').lower().removesuffix('.git')
    if remote not in {prefix + REPOSITORY for prefix in (
        'git@github.com:', 'https://github.com/', 'ssh://git@github.com/',
    )}:
        return None
    return Path(git('rev-parse', '--git-common-dir')).resolve()


def publish(common, revision, baseline):
    directory = common / 'deployment-events/v1/production'
    destination = directory / f'{revision}.json'
    if destination.exists():
        return

    # Walk back to the nearest deployed ancestor, not the newest file by date.
    # Never count nested topic merges or infer inclusion from arbitrary PR text.
    history = git('log', '--first-parent', '--format=%H %P%x09%s',
                  f'{baseline}..{revision}')
    numbers = []
    for line in history.splitlines():
        commits, _, subject = line.partition('\t')
        head, *parents = commits.split()
        if (directory / f'{head}.json').is_file():
            break
        if len(parents) == 2:
            match = re.fullmatch(r'Merge pull request #([1-9]\d*) from .+',
                                 subject)
        else:
            match = re.search(r' \(#([1-9]\d*)\)$', subject)
        if match:
            numbers.append(int(match[1]))
    else:
        if not history or not parents or parents[0] != baseline:
            raise ValueError('no deployment baseline on first-parent history')

    receipt = {
        'repository': REPOSITORY,
        'environment': 'production',
        'revision': revision,
        'deployedAt': datetime.now(timezone.utc).isoformat(timespec='seconds'),
        'pullRequests': list(dict.fromkeys(reversed(numbers))),
    }
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=directory, mode='w') as temp:
        json.dump(receipt, temp)
        temp.flush()
        # Atomic publication without replacing a concurrent activation receipt.
        try:
            os.link(temp.name, destination)
        except FileExistsError:
            return
    print(f"Deployment {revision[:10]}: PRs {receipt['pullRequests']}")


def activate(revision, baseline, host, command):
    common = None
    if host == 'F2400216' and re.fullmatch('[a-f0-9]{40}', revision):
        try:
            common = checkout(revision)
        except (OSError, ValueError, subprocess.CalledProcessError) as error:
            print(f'Skipping deployment receipt: {error}', file=sys.stderr)

    result = subprocess.run(command, check=False)
    if result.returncode == 0 and common is not None:
        try:
            if checkout(revision) != common:
                raise ValueError('checkout changed during activation')
            publish(common, revision, baseline)
        except (OSError, ValueError, subprocess.CalledProcessError) as error:
            print(f'Activated, but no deployment receipt: {error}',
                  file=sys.stderr)
    return result.returncode


if __name__ == '__main__':
    host = os.uname().nodename.split('.')[0]
    sys.exit(activate(sys.argv[1], BASELINE, host, sys.argv[2:]))
