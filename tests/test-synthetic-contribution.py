"""Exercise the fictional checkpoint boundary with real Git and SSH signing."""

import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

from synthetic_contribution import admit, verify


PATCH = b'''diff --git a/src/total.cjs b/src/total.cjs
--- a/src/total.cjs
+++ b/src/total.cjs
@@ -1,1 +1,1 @@
-module.exports = (price, refund) => price + refund;
+module.exports = (price, refund) => price - refund;
'''


class Admission(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        self.repo = self.root / 'demo'
        self.repo.mkdir()
        self.work = self.root / 'work'
        self.work.mkdir()
        self.git('init', '-q', '-b', 'master')
        (self.repo / 'src').mkdir()
        self.total = self.repo / 'src/total.cjs'
        self.total.write_bytes(PATCH.splitlines(keepends=True)[-2][1:])
        (self.repo / 'other').write_text('unchanged')
        self.git('add', '.')
        self.git('commit', '-qm', 'initial')
        self.base = self.git('rev-parse', 'HEAD')

    def git(self, *args, cwd=None):
        return subprocess.check_output([
            'git', '-c', 'user.name=Demo', '-c', 'user.email=test@example.invalid',
            *args], cwd=cwd or self.repo, env=dict(
                PATH=os.environ['PATH'], HOME=str(self.root),
                GIT_CONFIG_NOSYSTEM='1')).decode().strip()

    def attempt(self, decide, patch=PATCH):
        return admit(self.repo, self.base, patch, decide, self.work)

    def test_refusal_precedes_application_and_signing(self):
        self.assertIsNone(self.attempt(lambda _: 'yes'))
        self.assertEqual(list(self.work.iterdir()), [])
        self.assertEqual(self.git('rev-parse', 'HEAD'), self.base)
        self.assertEqual(self.git('status', '--porcelain'), '')

    def test_closed_pipe_or_non_boolean_decision_cancels(self):
        helper = Path(__file__).with_name('synthetic_contribution.py').resolve()
        for answer in ['', 'false\n', 'apply\n', '"true"\n']:
            data = json.dumps(PATCH.decode()) + '\n' + answer
            out = subprocess.check_output([sys.executable, '-I', helper, self.base],
                                          cwd=self.repo, text=True, input=data)
            review, result = map(json.loads, out.splitlines())
            self.assertIn(PATCH.decode(), review['review'])
            self.assertIsNone(result['commit'])

    def test_invalid_export_never_reaches_confirmation(self):
        for bad in [PATCH + PATCH, PATCH + b'true\n', PATCH.replace(b'src/', b'../'),
                    PATCH.replace(b'price +', b'price *'), PATCH + b'x' * 32768,
                    PATCH.replace(b'price -', b'\x1b[2J'), b'']:
            with self.assertRaises(ValueError):
                self.attempt(self.fail, bad)
        self.base = 'f' * 40
        with self.assertRaises(ValueError):
            self.attempt(self.fail)

    def test_recheck_after_confirmation(self):
        def move(_):
            self.git('commit', '--allow-empty', '-qm', 'moved')
            return True
        with self.assertRaises(ValueError):
            self.attempt(move)

    def test_candidate_code_is_data_not_a_host_check(self):
        patch = PATCH.replace(PATCH.splitlines()[-1],
                              b"+require('fs').writeFileSync('../executed', 'unsafe');")
        self.attempt(lambda _: True, patch)
        self.assertFalse((self.work / 'executed').exists())
        self.assertEqual(self.git('remote', cwd=self.work / 'review'), '')

    def test_complete_tree_parent_and_pinned_key(self):
        def approve(review):
            self.assertIn(self.base, review)
            self.assertIn(PATCH.decode(), review)
            return True
        commit = self.attempt(approve)
        clone = self.work / 'review'
        self.assertEqual(self.git('rev-parse', 'HEAD^', cwd=clone), self.base)
        self.assertEqual(self.git('status', '--porcelain', cwd=clone), '')
        self.assertIn('price - refund', (clone / 'src/total.cjs').read_text())
        self.assertEqual((clone / 'other').read_text(), 'unchanged')
        self.assertEqual(self.git('rev-parse', 'HEAD'), self.base)
        self.assertIn('price + refund', self.total.read_text())
        tree = self.git('rev-parse', 'HEAD^{tree}', cwd=clone)
        for parent, expected in [(commit, tree), (self.base, '0' * 40)]:
            with self.assertRaises(ValueError):
                verify(self.work, commit, parent, expected)
        (self.work / 'allowed').write_text('')
        with self.assertRaises(subprocess.CalledProcessError):
            verify(self.work, commit, self.base, tree)


if __name__ == '__main__':
    unittest.main()
