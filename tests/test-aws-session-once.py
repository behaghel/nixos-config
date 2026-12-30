"""Exercise session sharing with a fake credential command."""

from datetime import datetime, timedelta, timezone
import json
import os
from pathlib import Path
import stat
import subprocess
import sys
import tempfile
import unittest

HELPER = Path(os.environ.get(
    "AWS_SESSION_ONCE_HELPER",
    Path(__file__).resolve().parents[1]
    / "modules/home/darwin/aws-session-once/aws-session-once.py",
))
# Records each prompt, waits like a person would, then answers.
FAKE = """
import pathlib, sys, time
root = pathlib.Path(sys.argv[1])
with open(root / "prompts", "a") as log:
    log.write("x")
time.sleep(0.5)
if (root / "refuse").exists():
    sys.exit("user cancel")
print((root / "session").read_text(), end="")
"""


class SessionOnceTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        (self.root / "fake.py").write_text(FAKE)
        self.env = dict(os.environ, AWS_SESSION_ONCE_DIR=str(self.root))
        self.answer(minutes=240)

    def answer(self, minutes, **changes):
        expiry = datetime.now(timezone.utc) + timedelta(minutes=minutes)
        session = {"Version": 1, "AccessKeyId": "ASIAFIXTURE",
                   "SecretAccessKey": "fixture", "SessionToken": "fixture",
                   "Expiration": expiry.strftime("%Y-%m-%dT%H:%M:%SZ")}
        session.update(changes)
        (self.root / "session").write_text(json.dumps(session))

    def start(self, *extra):
        return subprocess.Popen(
            [sys.executable, str(HELPER), sys.executable,
             str(self.root / "fake.py"), str(self.root), *extra],
            env=self.env, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            text=True)

    def ask(self, *extra):
        process = self.start(*extra)
        output, _ = process.communicate(timeout=20)
        return process.returncode, output

    def prompts(self):
        return len((self.root / "prompts").read_text())

    def test_programs_starting_together_share_one_prompt(self):
        running = [self.start() for _ in range(6)]
        outputs = {process.communicate(timeout=20)[0] for process in running}
        self.assertEqual(outputs, {(self.root / "session").read_text()})
        self.assertEqual(self.ask()[0], 0)
        self.assertEqual(self.prompts(), 1)

    def test_a_refusal_is_shared_but_a_later_request_asks_again(self):
        (self.root / "refuse").touch()
        running = [self.start() for _ in range(4)]
        for process in running:
            process.communicate(timeout=20)
        self.assertTrue(all(process.returncode for process in running))
        self.assertEqual(self.prompts(), 1)
        (self.root / "refuse").unlink()
        self.assertEqual(self.ask()[0], 0)
        self.assertEqual(self.prompts(), 2)

    def test_a_session_about_to_expire_is_renewed(self):
        self.answer(minutes=4)
        self.assertEqual(self.ask()[0], 0)
        self.answer(minutes=240)
        _, output = self.ask()
        self.assertEqual(output, (self.root / "session").read_text())
        self.assertEqual(self.prompts(), 2)

    def test_permanent_keys_are_never_kept(self):
        self.answer(minutes=240, SessionToken="")
        self.ask()
        self.ask()
        self.assertEqual(self.prompts(), 2)

    def test_another_command_never_receives_this_session(self):
        self.ask()
        self.ask("other-role")
        self.assertEqual(self.prompts(), 2)

    def test_the_session_is_private_and_can_be_forgotten(self):
        self.ask()
        cache = self.root / "aws-session-once"
        self.assertEqual(stat.S_IMODE(cache.stat().st_mode), 0o700)
        for path in cache.iterdir():
            if path.suffix == "":
                self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o600)
        subprocess.run([sys.executable, str(HELPER), "--forget"],
                       env=self.env, check=True)
        self.assertFalse(cache.exists())

    def test_a_cache_others_can_read_is_refused(self):
        self.ask()
        (self.root / "aws-session-once").chmod(0o755)
        self.assertNotEqual(self.ask()[0], 0)
        self.assertEqual(self.prompts(), 1)


if __name__ == "__main__":
    unittest.main()
