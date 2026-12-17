"""Exercise the handoff without contacting Chrome."""

import runpy
import unittest
from pathlib import Path

handoff = runpy.run_path(str(Path(__file__).parents[1] / 'scripts/show-control/meet-close.py'))['handoff']


class HandoffTest(unittest.TestCase):
    def simulate(self, *states):
        self.actions = []
        snapshots = iter(states)
        handoff(lambda: next(snapshots), self.actions.append, lambda _: None)

    def test_wait_for_camera(self):
        self.simulate((False, True), (False, True), (True, True), (True, False))
        self.assertEqual(self.actions, ['Turn on camera', 'Stop presenting'])

    def test_already_on(self):
        self.simulate((True, True), (True, False))
        self.assertEqual(self.actions, ['Stop presenting'])

    def test_camera_does_not_start(self):
        with self.assertRaises(RuntimeError):
            self.simulate(*[(False, True)] * 30)
        self.assertEqual(self.actions, ['Turn on camera'])

    def test_not_presenting(self):
        self.simulate((False, False))
        self.assertEqual(self.actions, [])


if __name__ == '__main__':
    unittest.main()
