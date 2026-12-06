import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

from deploy_guest_private_runtime import copy_exact, read_manifest
from deploy_ephemeral_native_stage import GROUPS, PREFIX, file_digest, validate_stage


def make_fixture(root):
    entries = {}
    for name in GROUPS["file"] | GROUPS["versioned"]:
        file = root / name
        file.parent.mkdir(parents=True, exist_ok=True)
        file.write_bytes(b"mock stage".ljust(4096, b"x"))
        entries[name] = {"bytes": 4096, "sha256": file_digest(file)}
    for name in GROUPS["alias"]:
        target = next(Path(v).name for v in GROUPS["versioned"] if v.startswith(name + "."))
        (root / name).symlink_to(target)
        entries[name] = {"symlink": target}
    return dict(mountPrefix=PREFIX, entries=entries, restrictedToFixtureRunner=True,
                installedProduct=False, nativePdfTested=False)


class PrivateStage(unittest.TestCase):
    def test_bound_manifest_read_and_unsafe_or_changed_rejected(self):
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            valid = make_fixture(root / "stage")
            path = root / "manifest.json"
            path.write_text(json.dumps(valid))
            expected = file_digest(path)
            self.assertEqual(read_manifest(path, expected), valid)
            path.write_text(path.read_text() + " ")
            with self.assertRaisesRegex(ValueError, "digest changed"):
                read_manifest(path, expected)
            pointer = root / "sym.json"
            pointer.symlink_to(path)
            with self.assertRaisesRegex(ValueError, "bounded regular"):
                read_manifest(pointer, file_digest(path))
            valid["installedProduct"] = True
            path.write_text(json.dumps(valid))
            with self.assertRaisesRegex(ValueError, "unexecuted"):
                read_manifest(path, file_digest(path))

    def test_bad_input_does_not_create_target(self):
        with TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            stage = root / "stage"
            expected = make_fixture(stage)
            out = root / "dest"
            one = next(iter(GROUPS["versioned"]))
            (stage / one).write_bytes(b"edited".ljust(4096, b"x"))
            with self.assertRaisesRegex(ValueError, "staged ELF"):
                copy_exact(stage, expected, out)
            self.assertFalse(out.exists())

    def test_existing_or_alias_destination_is_rejected(self):
        with TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            stage = root / "stage"
            expected = make_fixture(stage)
            self.assertEqual(len(validate_stage(stage, expected)), 10)
            out = root / "dest"
            out.symlink_to(root / "no-ordinary-directory")
            with self.assertRaisesRegex(ValueError, "Fresh private"):
                copy_exact(stage, expected, out)
            self.assertFalse(out.resolve().exists())

    def test_ordinary_host_refused_before_deploy(self):
        with patch("deploy_guest_private_runtime.os.getuid", return_value=1000):
            from deploy_guest_private_runtime import deploy
            with self.assertRaisesRegex(ValueError, "Only the disposable"):
                deploy("1" * 64)
