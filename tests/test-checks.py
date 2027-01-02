"""Exercise the check CLI without evaluating or building a flake."""

import sys
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'scripts'))
import check


class CheckTests(unittest.TestCase):
    @patch('builtins.print')
    @patch('subprocess.check_output', side_effect=['x86_64-linux', '["pi-module"]'])
    def test_list_uses_live_names_without_building(self, output, show):
        check.main(['list'])
        self.assertIn('.#checks.x86_64-linux', output.call_args.args[0])
        self.assertIn('pi-module', show.call_args.args[0])
        self.assertIn('launcher', show.call_args.args[0])

    @patch('subprocess.check_output', return_value='aarch64-darwin')
    @patch('subprocess.call', return_value=7)
    def test_one_build_preserves_failure(self, run, output):
        self.assertEqual(check.main(['pi-module', 'marketplace']), 7)
        run.assert_called_once_with([
            'nix', 'build', '--no-link', '-L', '.#checks.aarch64-darwin.pi-module',
            '.#checks.aarch64-darwin.marketplace',
        ])

    @patch('subprocess.check_output', side_effect=[
        b'', b'modules/home/pi/relative-paths/test.ts\0tests/pi-module.nix\0',
        'x86_64-linux',
    ])
    @patch('subprocess.call', return_value=0)
    def test_changed_combines_overlapping_checks(self, run, output):
        self.assertEqual(check.main(['changed']), 0)
        self.assertEqual(run.call_args.args[0][4:], [
            '.#checks.x86_64-linux.pi-module',
            '.#checks.x86_64-linux.pi-relative-paths',
        ])

    @patch('subprocess.call', return_value=0)
    def test_changed_includes_capabilities_and_shared_fixture(self, run):
        for path in (b'tests/agent-session-arguments.test.ts',
                     b'tests/agent-session-batch-receipt.test.ts',
                     b'tests/agent-session-eligibility.test.ts',
                     b'tests/agent-session-git.test.ts',
                     b'tests/agent-session-inactivity.test.ts',
                     b'tests/agent-session-ownership.test.ts',
                     b'tests/agent-session-presentation.test.ts',
                     b'tests/agent-session-retirement-journal.test.ts',
                     b'tests/agent-session-repository.ts'):
            with patch('subprocess.check_output', side_effect=[
                b'', path + b'\0', 'aarch64-darwin',
            ]):
                self.assertEqual(check.main(['changed']), 0)
                self.assertEqual(run.call_args.args[0][4:], [
                    '.#checks.aarch64-darwin.agent-session',
                ])

    @patch('subprocess.call')
    def test_changed_does_not_claim_missing_coverage(self, run):
        for responses in ([b'new file\0'], [b'', b'flake.lock\0tests/pi-module.nix\0']):
            with patch('subprocess.check_output', side_effect=responses):
                with self.assertRaises(SystemExit):
                    check.main(['changed'])
        run.assert_not_called()

    @patch('subprocess.check_output', side_effect=[b'', b''])
    @patch('subprocess.call')
    def test_clean_tree_needs_no_build(self, run, output):
        self.assertEqual(check.main(['changed']), 0)
        run.assert_not_called()

    @patch('subprocess.call', return_value=0)
    def test_full_check(self, run):
        self.assertEqual(check.main(['all']), 0)
        run.assert_called_once_with(['nix', 'flake', 'check'])

    @patch('subprocess.check_output')
    def test_invalid_input_never_builds(self, output):
        for args in ([], ['all', 'pi-module'], ['--help-me'], ['../foo']):
            with self.subTest(args=args), self.assertRaises(SystemExit):
                check.main(args)
        output.assert_not_called()


if __name__ == '__main__':
    unittest.main()
