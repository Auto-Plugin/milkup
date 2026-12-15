"""Exercise manifest generation without an engine build or signature refresh."""
import io
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch
import zipfile

sys.path.insert(0, str(Path(__file__).resolve().parent))
import compose
import joint
import renew


class Series(unittest.TestCase):
    target = "Source/WebKit/Shared/Example.cpp"

    def edit(self, name):
        return f"--- a/{name}\n+++ b/{name}\n@@ -1 +1 @@\n-before\n+after\n".encode()

    def test_target_scope(self):
        data = self.edit(self.target)
        self.assertEqual(compose.targets(data), [self.target])
        for bad in [data + data, data.replace(b"+++ b/", b"+++ b/renamed/"),
                    self.edit("Source/WebKit/../../outside"), self.edit("Tools/Scripts/runner"),
                    self.edit("Source/ThirdParty/skia/src/pdf/file.cpp"), b""]:
            with self.subTest(patch=bad), self.assertRaises(ValueError):
                compose.targets(bad)

    def test_preimage_and_reverse(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            source = root / self.target
            source.parent.mkdir(parents=True)
            source.write_bytes(b"before\n")
            rows = [dict(name=compose.LOCAL_PATCHES[0], files={self.target: None})]
            diffs = {compose.LOCAL_PATCHES[0]: self.edit(self.target)}
            after = compose.replay(root, rows, diffs, [0])
            self.assertEqual(after[self.target], compose.sha(b"after\n"))
            self.assertEqual(source.read_bytes(), b"before\n")
            rows[0]["files"][self.target][0] = "0" * 64
            with self.assertRaisesRegex(ValueError, "source mismatch"):
                compose.replay(root, rows, diffs, [0])

    def test_reproducible_and_no_extra_members(self):
        items = {"z": b"last", "a": b"first"}
        blob = compose.pack(items)
        self.assertEqual(blob, compose.pack(dict(reversed(items.items()))))
        with zipfile.ZipFile(io.BytesIO(blob)) as archive:
            self.assertEqual(archive.namelist(), ["a", "z"])
            self.assertEqual(archive.read("a"), b"first")

    def test_exact_pin_on_both_sides(self):
        self.assertEqual(joint.PIN, renew.private_webkit.JOINT)
        self.assertEqual(renew.sha(Path(joint.__file__)), renew.private_webkit.PINS["joint.py"])
        self.assertEqual(compose.SOURCE, renew.private_webkit.UPSTREAM)
        self.assertEqual(compose.LOCAL_PATCHES, (joint.GTK[-1], *joint.PRINT_FIXES))
        self.assertEqual({p.name for p in (compose.HERE / "patches").glob("*.patch")},
                         set(compose.LOCAL_PATCHES))
        for name, paths in joint.PRINT_FIXES.items():
            patch_data = (compose.HERE / "patches" / name).read_bytes()
            self.assertEqual(set(compose.targets(patch_data, stage=name)), paths)
            with self.assertRaises(ValueError):
                compose.targets(self.edit(self.target), stage=name)
        skia = "Source/ThirdParty/skia/src/pdf/SkPDFDevice.cpp"
        with self.assertRaises(ValueError):
            compose.targets(self.edit(skia), stage=joint.GTK[-1])
        with self.assertRaises(ValueError):
            compose.targets(self.edit(skia + ".extra"), stage=compose.LOCAL_PATCHES[-1])
        self.assertEqual(compose.ARCHIVE, renew.private_webkit.ARCHIVE)
        self.assertNotEqual(joint.PIN, compose.BASE)

    def test_modified_archive_and_false_proof(self):
        with tempfile.TemporaryDirectory() as tmp:
            directory = Path(tmp)
            path = directory / compose.ARCHIVE
            path.write_bytes(b"invalid")
            with self.assertRaisesRegex(ValueError, "archive"):
                joint.admit(path)
            rows = []
            entries = {}
            (directory / "series").mkdir()
            for i, name in enumerate([f"{i}.patch" for i in range(6)] + joint.GTK + list(joint.PRINT_FIXES)):
                data = name.encode()
                paths = joint.PRINT_FIXES.get(name, {f"Source/WebKit/{i}.cpp"})
                rows.append(dict(name=name, sha256=compose.sha(data),
                                 files={p: [compose.sha(b"old"), compose.sha(data)] for p in paths}))
                entries["series/" + name] = data
                if i < 6:
                    (directory / "series" / name).write_bytes(data)
            (directory / "series/manifest.json").write_bytes(compose.encode(
                dict(archiveSHA256=compose.SOURCE, stages=rows[:6])))
            entries["series/manifest.json"] = compose.encode(dict(archiveSHA256=compose.SOURCE, stages=rows))
            entries["series/series"] = "\n".join(r["name"] for r in rows).encode()
            entries["source-replay.json"] = compose.encode(dict(tree={}))
            path.write_bytes(compose.pack(entries))
            with patch.object(joint, "HERE", directory), patch.object(joint, "PIN", renew.sha(path)):
                with self.assertRaisesRegex(ValueError, "source replay"):
                    joint.admit(path)

            tree = {name: pair[1] for row in rows for name, pair in row["files"].items()}
            entries["source-replay.json"] = compose.encode(
                dict(archive=compose.SOURCE, base=compose.BASE, tree=tree, paths=len(tree),
                     orders=["PDF then IME", "IME then PDF", "installation"],
                     appliedPerOrder=len(rows), reversedPerOrder=len(rows)))
            path.write_bytes(compose.pack(entries))
            with patch.object(joint, "HERE", directory), patch.object(joint, "PIN", renew.sha(path)):
                self.assertEqual(joint.admit(path), (rows, tree))

            def reject(stage, replacement, error):
                changed = rows.copy()
                changed[stage] = {**rows[stage], "files": replacement}
                entries["series/manifest.json"] = compose.encode(dict(archiveSHA256=compose.SOURCE, stages=changed))
                path.write_bytes(compose.pack(entries))
                with patch.object(joint, "HERE", directory), patch.object(joint, "PIN", renew.sha(path)):
                    with self.assertRaisesRegex(ValueError, error):
                        joint.admit(path)

            reject(-1, rows[6]["files"], "print patch scope")
            reject(6, rows[0]["files"], "GTK patch scope")
            reject(6, rows[6 + len(joint.GTK)]["files"], "print patch scope")
            reject(6, rows[-1]["files"], "GTK patch scope")


if __name__ == "__main__":
    unittest.main()
