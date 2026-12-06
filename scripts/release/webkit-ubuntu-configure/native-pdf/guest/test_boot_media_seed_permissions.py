from pathlib import Path
import json
import stat
from tempfile import TemporaryDirectory
import unittest

from make_guest_boot_seed import make


class MediaAccess(unittest.TestCase):
    def test_synthetic_media_readable_by_different_guest_uid(self):
        with TemporaryDirectory() as d:
            root=Path(d)
            make(root,"00112233445566778899aabbccddeeff")
            self.assertEqual(stat.S_IMODE((root/"seed").stat().st_mode),0o700)
            self.assertEqual(stat.S_IMODE((root/"payload").stat().st_mode),0o755)
            sample=root/"payload"/"milkqa-control.txt"
            self.assertEqual(stat.S_IMODE(sample.stat().st_mode),0o444)
            data=json.loads((root/"seed"/"user-data").read_text().split("\n",1)[1])
            self.assertIn("ro,nodev,nosuid,noexec",data["runcmd"][1])
            self.assertIn("2>&1",data["runcmd"][2][-1])
            self.assertIn("'iso9660'",data["write_files"][0]["content"])
