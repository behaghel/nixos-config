"""Exercise the default activation boundary without applying a configuration."""

import json
import os
from pathlib import Path
import runpy
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch


helper = os.environ.get('RECEIPT_HELPER') or (
    Path(__file__).resolve().parents[1] / 'scripts/activation-receipt.py'
)
activate = runpy.run_path(str(helper))['activate']


def git(*args):
    return subprocess.check_output(['git', *args], text=True).strip()


class ActivationTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.addCleanup(os.chdir, Path.cwd())
        os.chdir(temp.name)
        self.enterContext(patch.dict(os.environ, {
            'GIT_CONFIG_GLOBAL': os.devnull, 'GIT_CONFIG_NOSYSTEM': '1',
        }))
        git('init', '-q', '-b', 'master')
        git('config', 'user.name', 'Fixture')
        git('config', 'user.email', 'fixture@example.com')
        git('remote', 'add', 'origin', 'git@github.com:behaghel/nixos-config.git')
        git('commit', '-qm', 'Baseline', '--allow-empty')
        self.base = git('rev-parse', 'HEAD')
        self.directory = Path('.git/deployment-events/v1/production')
        self.merge(42)

    def merge(self, number):
        git('switch', '-qc', f'topic-{number}')
        git('commit', '-qm', 'Merge pull request #999 from other/topic',
            '--allow-empty')
        git('switch', '-q', 'master')
        git('merge', '--no-ff', '-q', '-m',
            f'Merge pull request #{number} from acme/topic', f'topic-{number}')
        self.rev = git('rev-parse', 'HEAD')

    def run_fake(self, code='pass', host='test-mac'):
        return activate(
            self.rev, self.base, host, [sys.executable, '-c', code],
            repository='behaghel/nixos-config', branch='master',
            production_host='test-mac',
        )

    def test_other_project_requires_its_own_origin_branch_and_host(self):
        def run():
            return activate(
                self.rev, self.base, 'fixture-mac', [sys.executable, '-c', 'pass'],
                repository='acme/example', branch='main',
                production_host='fixture-mac',
            )

        self.assertEqual(run(), 0)
        git('remote', 'set-url', 'origin', 'git@github.com:acme/example.git')
        self.assertEqual(run(), 0)
        self.assertFalse(self.directory.exists())
        git('branch', '-m', 'main')
        git('remote', 'set-url', 'origin', 'git@github.com:acme/other.git')
        self.assertEqual(run(), 0)
        git('remote', 'set-url', 'origin', 'git@github.com:acme/example.git')
        self.assertEqual(self.run_fake(host='fixture-mac'), 0)
        self.assertFalse(self.directory.exists())
        self.assertEqual(run(), 0)
        path = self.directory / f'{self.rev}.json'
        receipt = json.loads(path.read_text())
        self.assertEqual(receipt['repository'], 'acme/example')
        self.assertEqual(receipt['pullRequests'], [42])

    def test_cli_binds_policy_and_forwards_command_once(self):
        marker = '.git/ran'
        subprocess.run([
            sys.executable, str(helper), self.rev, self.base,
            'behaghel/nixos-config', 'master', os.uname().nodename.split('.')[0],
            sys.executable, '-c',
            "import sys; open(sys.argv[1], 'x').write(sys.argv[2])",
            marker, 'fixture@',
        ], check=True)
        self.assertEqual(Path(marker).read_text(), 'fixture@')
        self.assertTrue((self.directory / f'{self.rev}.json').is_file())

    def test_batch_and_repeat(self):
        self.merge(43)
        self.assertEqual(self.run_fake(), 0)
        path = self.directory / f'{self.rev}.json'
        receipt = json.loads(path.read_text())
        self.assertEqual(receipt['pullRequests'], [42, 43])
        self.assertEqual(receipt['repository'], 'behaghel/nixos-config')
        self.assertEqual(receipt['environment'], 'production')
        self.assertEqual(receipt['revision'], self.rev)
        self.assertEqual(path.stat().st_mode & 0o777, 0o600)
        before = path.stat().st_mtime_ns
        self.run_fake()
        self.assertEqual(path.stat().st_mtime_ns, before)
        self.merge(44)
        self.run_fake()
        latest = self.directory / f'{self.rev}.json'
        self.assertEqual(json.loads(latest.read_text())['pullRequests'], [44])

    def test_squash_and_non_pr_commits(self):
        git('commit', '-qm', 'Docs: refer to #701', '--allow-empty')
        git('commit', '-qm', 'Support another host (#43)', '--allow-empty')
        self.rev = git('rev-parse', 'HEAD')
        self.run_fake()
        receipt = self.directory / f'{self.rev}.json'
        self.assertEqual(json.loads(receipt.read_text())['pullRequests'],
                         [42, 43])

    def test_foreign_origin_and_missing_baseline(self):
        git('remote', 'set-url', 'origin', 'https://github.com/acme/other')
        self.assertEqual(self.run_fake(), 0)
        git('remote', 'set-url', 'origin', 'https://github.com/behaghel/nixos-config')
        self.base = git('rev-parse', 'HEAD^2')
        self.assertEqual(self.run_fake(), 0)
        self.assertFalse(self.directory.exists())

    def test_failure_and_checkout_changes(self):
        self.assertEqual(self.run_fake('raise SystemExit(7)'), 7)
        self.assertEqual(self.run_fake(host='another-mac'), 0)
        git('switch', '-qc', 'feature')
        self.assertEqual(self.run_fake(), 0)
        git('switch', '-q', 'master')
        Path('dirty').touch()
        self.run_fake("import os; os.unlink('dirty')")
        self.run_fake("open('dirty', 'w').close()")
        Path('dirty').unlink()
        self.run_fake("import subprocess; subprocess.check_call("
                      "['git', 'commit', '-qm', 'moved', '--allow-empty'])")
        self.run_fake()
        self.assertFalse(self.directory.exists())

    def test_receipt_io_failure_does_not_retry_or_fail_activation(self):
        Path('.git/deployment-events').touch()
        self.assertEqual(self.run_fake("open('.git/ran', 'x').close()"), 0)
        self.assertTrue(Path('.git/ran').exists())


if __name__ == '__main__':
    unittest.main()
