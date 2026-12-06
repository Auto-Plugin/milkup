from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

from guest_engine_loader import attest, file_digest, map_paths


class Loader(unittest.TestCase):
    def test_bounded_dynamic_resolution_report(self):
        data = """  linux-vdso.so.1 (0x00007000)
        libz.so.1 => /usr/lib/libz.so.1 (0x00007001)
        /lib64/ld-linux-x86-64.so.2 (0x00007003)
"""
        self.assertEqual(map_paths(data), [Path("/usr/lib/libz.so.1"), Path("/lib64/ld-linux-x86-64.so.2")])
        for bad in (data.replace("/usr/lib", "/usr/lib/../else"), data.replace("/usr/lib/libz.so.1", "not found"), ""):
            with self.assertRaises(ValueError):
                map_paths(bad)

    def test_checks_real_files_aliases_and_alternate_engine_rejection(self):
        with TemporaryDirectory() as temp:
            root = Path(temp).resolve()
            engine = root / "engine"
            machine = root / "machine"
            engine.mkdir()
            machine.mkdir()
            library = machine / "libordinary.real"
            library.write_bytes(b"authentic simulated package content")
            symlink = machine / "libordinary.so"
            symlink.symlink_to(library.name)
            wk = engine / "libwebkit2gtk-4.1.so.0.24.6"
            wk.write_bytes(b"authentic simulated private engine content")
            foreign = machine / wk.name
            foreign.write_bytes(wk.read_bytes())
            sdk = {str(library).lstrip("/"): file_digest(library)}
            wk_map = {str(wk): file_digest(wk)}
            with patch("guest_engine_loader.ROOT", engine), patch("guest_engine_loader.MACHINE_ELF_DIRS", (machine,)):
                self.assertEqual(len(attest([symlink, wk], sdk, wk_map, [str(wk)])), 2)
                with self.assertRaisesRegex(ValueError, "not both resolved"):
                    attest([symlink], sdk, wk_map, [str(wk)])
                with self.assertRaisesRegex(ValueError, "System WebKit"):
                    attest([foreign, wk], sdk, wk_map, [str(wk)])
                library.write_bytes(b"wrong ABI")
                with self.assertRaisesRegex(ValueError, "not in signed input"):
                    attest([symlink, wk], sdk, wk_map, [str(wk)])
