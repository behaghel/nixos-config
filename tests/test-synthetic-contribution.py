"""Exercise the fictional checkpoint boundary with real Git and SSH signing."""

import os
from pathlib import Path
import subprocess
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
        self.git('init', '-q', '-b', 'master')
        (self.repo / 'src').mkdir()
        self.total = self.repo / 'src/total.cjs'
        self.total.write_bytes(PATCH.splitlines(keepends=True)[-2][1:])
        (self.repo / 'other').write_text('unchanged')
        self.git('add', '.')
        self.git('commit', '-qm', 'initial')
        self.base = self.git('rev-parse', 'HEAD')
        export = tempfile.TemporaryDirectory(prefix='pi-candidate-', dir='/tmp')
        self.addCleanup(export.cleanup)
        self.patch = Path(export.name) / (self.base + '.patch')
        self.patch.write_bytes(PATCH)
        self.patch.chmod(0o600)

    def git(self, *args, cwd=None):
        return subprocess.check_output([
            'git', '-c', 'user.name=Demo', '-c', 'user.email=test@example.invalid',
            *args], cwd=cwd or self.repo, env=dict(
                PATH=os.environ['PATH'], HOME=str(self.root),
                GIT_CONFIG_NOSYSTEM='1')).decode().strip()

    def attempt(self, decide):
        with tempfile.TemporaryDirectory() as work:
            return admit(self.repo, self.base, str(self.patch), decide, Path(work))

    def test_refusal_precedes_application_and_signing(self):
        with tempfile.TemporaryDirectory() as work:
            target = Path(work)
            result = admit(self.repo, self.base, str(self.patch),
                           lambda _: 'yes', target)
            self.assertIsNone(result)
            self.assertEqual(list(target.iterdir()), [])
        self.assertEqual(list(self.root.iterdir()), [self.repo])
        self.assertEqual(self.git('rev-parse', 'HEAD'), self.base)
        self.assertEqual(self.git('status', '--porcelain'), '')

    def test_invalid_export_never_reaches_confirmation(self):
        for bad in [PATCH + PATCH, PATCH + b'\n', PATCH.replace(b'src/', b'../'),
                    PATCH.replace(b'price +', b'price *'), PATCH + b'x' * 32768,
                    PATCH.replace(b'price -', b'\x1b[2J'), b'']:
            self.patch.write_bytes(bad)
            with self.assertRaises(ValueError):
                self.attempt(self.fail)
        self.patch.write_bytes(PATCH)
        self.patch.chmod(0o644)
        with self.assertRaises(ValueError):
            self.attempt(self.fail)
        self.patch.unlink()
        self.patch.symlink_to(self.total)
        with self.assertRaises((ValueError, OSError)):
            self.attempt(self.fail)
        self.patch.unlink()
        self.patch.write_bytes(PATCH)
        self.patch.chmod(0o600)
        self.base = 'f' * 40
        with self.assertRaises(ValueError):
            self.attempt(self.fail)

    def test_recheck_after_confirmation(self):
        def replace(_):
            self.patch.write_bytes(PATCH.replace(b'price -', b'price *'))
            return 'apply'
        with self.assertRaises(ValueError):
            self.attempt(replace)
        self.patch.write_bytes(PATCH)

        def move(_):
            self.git('commit', '--allow-empty', '-qm', 'moved')
            return 'apply'
        with self.assertRaises(ValueError):
            self.attempt(move)

    def test_candidate_code_is_data_not_a_host_check(self):
        self.patch.write_bytes(PATCH.replace(
            PATCH.splitlines()[-1],
            b"+require('fs').writeFileSync('../executed', 'unsafe');"))
        with tempfile.TemporaryDirectory() as work:
            target = Path(work)
            admit(self.repo, self.base, str(self.patch), lambda _: 'apply', target)
            self.assertFalse((target / 'executed').exists())
            self.assertEqual(self.git('remote', cwd=target / 'review'), '')

    def test_complete_tree_parent_and_pinned_key(self):
        def approve(review):
            self.assertIn(self.base, review)
            self.assertIn(PATCH.decode(), review)
            return 'apply'
        with tempfile.TemporaryDirectory() as work:
            target = Path(work)
            commit = admit(self.repo, self.base, str(self.patch), approve, target)
            clone = target / 'review'
            self.assertEqual(self.git('rev-parse', 'HEAD^', cwd=clone), self.base)
            self.assertEqual(self.git('status', '--porcelain', cwd=clone), '')
            self.assertIn('price - refund', (clone / 'src/total.cjs').read_text())
            self.assertEqual((clone / 'other').read_text(), 'unchanged')
            self.assertEqual(self.git('rev-parse', 'HEAD'), self.base)
            self.assertIn('price + refund', self.total.read_text())
            tree = self.git('rev-parse', 'HEAD^{tree}', cwd=clone)
            for parent, expected in [(commit, tree), (self.base, '0' * 40)]:
                with self.assertRaises(ValueError):
                    verify(target, commit, parent, expected)
            (target / 'allowed').write_text('')
            with self.assertRaises(subprocess.CalledProcessError):
                verify(target, commit, self.base, tree)


if __name__ == '__main__':
    unittest.main()
