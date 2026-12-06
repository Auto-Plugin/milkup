import json
from pathlib import Path
import subprocess
from tempfile import TemporaryDirectory
import unittest

from augment_engine_guest_seed import MEDIA, add_to_seed
from stage_runtime_contract import file_digest
from test_deploy_guest_private_runtime import make_fixture


class Handoff(unittest.TestCase):
    def setup_handoff(self, root):
        build=root/"execution"/"build"
        build.mkdir(parents=True)
        manifest=build.parent/"webkit-stage-manifest.json"
        manifest.write_text(json.dumps(make_fixture(build.parent/"webkit-stage")))
        probe=build.parent/"print-probe"
        probe.write_bytes(b"test fixtures only")
        inventory=root/"sdk-file-inventory.json"
        inventory.write_text("{}")
        work=root/"guest"
        (work/"payload").mkdir(parents=True)
        (work/"seed").mkdir()
        data={"write_files":[],"runcmd":[["mkdir",MEDIA],["mount","-o","ro",MEDIA],
             ["sh","-c","apply && verify; rc=$?; echo MILKUP_GUEST_APT_COMPLETED nonce \"$rc\"; exit \"$rc\""],
             ["umount",MEDIA],["systemctl","poweroff","--no-block"]]}
        old=work/"seed"/"user-data"
        old.write_text("#cloud-config\n"+json.dumps(data))
        receipt={"fullEngineBuilt":True,"installedProduct":False,
                 "privateStageSha256":file_digest(manifest),"sdkInventorySha256":file_digest(inventory),
                 "printProbe":{"sha256":file_digest(probe)}}
        return work,build,inventory,receipt

    def test_handoff_keeps_powerdown_and_parses_combined_shell(self):
        with TemporaryDirectory() as d:
            work,build,inventory,receipt=self.setup_handoff(Path(d).resolve())
            proof=add_to_seed(work,build,inventory,receipt)
            self.assertEqual(proof["stageMembers"],10)
            self.assertFalse(proof["nativePdfTested"])
            source=(work/"seed"/"user-data").read_text()
            runcmd=json.loads(source.split("\n",1)[1])["runcmd"]
            self.assertEqual(subprocess.run(["/bin/sh","-n","-c",runcmd[2][2]]).returncode,0)
            self.assertEqual(runcmd[-1],["systemctl","poweroff","--no-block"])
            self.assertIn("MILKUP_GUEST_APT_COMPLETED nonce",runcmd[2][2])
            self.assertIn("guest_engine_loader.py",runcmd[2][2])
            self.assertTrue((work/"payload"/"print-probe").samefile(build.parent/"print-probe"))

    def test_wrong_runtime_bytes_do_not_admit(self):
        with TemporaryDirectory() as d:
            work,build,inventory,receipt=self.setup_handoff(Path(d).resolve())
            receipt["printProbe"]["sha256"]="0"*64
            with self.assertRaisesRegex(ValueError,"same-run handoff"):
                add_to_seed(work,build,inventory,receipt)
            self.assertEqual(list((work/"payload").iterdir()),[])
