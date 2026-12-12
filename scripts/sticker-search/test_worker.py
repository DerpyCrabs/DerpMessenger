from types import SimpleNamespace
import unittest

from worker import GIB, pressure


class PressureTest(unittest.TestCase):
    def test_projected_headroom(self):
        for cold in (True, False):
            with self.subTest(cold=cold):
                ram = SimpleNamespace(available=(16 if cold else 7)*GIB, total=60*GIB)
                vram = SimpleNamespace(free=(11 if cold else 4)*GIB, total=20*GIB)
                self.assertIsNone(pressure(80, 20, 65, ram, vram, cold))
                self.assertEqual(pressure(81, 20, 65, ram, vram, cold), "CPU")
                self.assertEqual(pressure(80, 20, 66, ram, vram, cold), "GPU")
                ram.available -= 1
                self.assertEqual(pressure(80, 20, 65, ram, vram, cold), "RAM")
                ram.available += 1
                vram.free -= 1
                self.assertEqual(pressure(80, 20, 65, ram, vram, cold), "VRAM")
