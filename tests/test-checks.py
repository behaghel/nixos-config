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
