"""In-memory schema and procfs fixtures only. No live process, installation or PDF verdict."""
import hashlib
import io
import json
from pathlib import Path, PurePosixPath
import stat
import sys
from types import SimpleNamespace
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
import private_webkit_maps as maps


def digest(data):
    return hashlib.sha256(data).hexdigest()


class FixturePath(PurePosixPath):
    def read_bytes(self):
        return self.data[str(self)]

    def read_text(self, **kwargs):
        return self.read_bytes().decode()

    def stat(self):
        return self.metadata[str(self)]

    lstat = stat

    def is_file(self):
        return str(self) in self.data

    def is_symlink(self):
        return False

    def iterdir(self):
        return [FixturePath(name).parent for name in self.data if FixturePath(name).parent.parent == self]

    def open(self, mode):
        stream = io.BytesIO(self.read_bytes())
        stream.fileno = lambda: str(self)
        return stream


class SyntheticMaps(unittest.TestCase):
    source = "b" * 40
    proc = FixturePath("/proc")
    directory = FixturePath("/candidate")

    def setUp(self):
        self.data = FixturePath.data = {}
        self.metadata = FixturePath.metadata = {}
        self.links = {}
        self.paths = {"app": maps.APP, "web": maps.LIB + "/webkit2gtk-4.1/WebKitWebProcess",
                      **{key: maps.LIB + "/" + name + ".7.1" for key, name in maps.LIBRARIES.items()}}
        header = b"\x7fELF\x02\x01\x01" + bytes(9) + b"\x03\x00\x3e\x00"
        for inode, (role, path) in enumerate(self.paths.items(), 101):
            self.data[path] = header + role.encode()
            self.metadata[path] = SimpleNamespace(st_dev=10, st_ino=inode, st_mode=stat.S_IFREG | 0o755,
                                                   st_uid=0, st_size=len(self.data[path]),
                                                   st_ctime_ns=1234, st_mtime_ns=5678)
        self.roles = {role: {"sha256": digest(self.data[path]), "relative": path[len(maps.PREFIX) + 1:]}
                      for role, path in self.paths.items() if role != "app"}
        self.contract = {"appCommit": self.source, "variant": "joint", "appPackageSHA256": "c"*64,
                         "runtimePackageSHA256": "c"*64, "installSHA256": "d"*64,
                         **{key: digest(self.data[self.paths[role]]) for role, key in maps.FIELDS.items()}}
        payload = {path.lstrip("/"): {"sha256": digest(self.data[path])} for path in self.paths.values()}
        binding = {"contract.json": self.put("bound/contract.json", self.contract)}
        self.identity = {**self.contract, "contractSHA256": binding["contract.json"]}
        binding["identity.json"] = self.put("bound/identity.json", self.identity)
        self.manifest = dict(variant="linux-deb-private", architecture="x86_64", runtime=maps.PREFIX,
                             schema=3, sourceSha=self.source, installer={"sha256": "c"*64},
                             roles=self.roles, installSHA256="d"*64, binding=binding,
                             payloadSHA256=self.put("payload.json", payload))
        self.pin = self.put("manifest.json", self.manifest)
        self.data["/proc/sys/kernel/random/boot_id"] = b"synthetic-boot"
        self.process(2, 1, "app", [3])
        self.process(3, 2, "intermediate", [4, 5])
        self.process(4, 3, "web", [])
        self.process(5, 3, "web", [])
        for mock in (patch.object(maps, "Path", FixturePath),
                     patch.object(maps.os, "readlink", lambda p: self.links[str(p)]),
                     patch.object(maps.os, "fstat", lambda p: self.metadata[p]),
                     patch.object(maps.os, "major", lambda dev: 8, create=True),
                     patch.object(maps.os, "minor", lambda dev: dev, create=True)):
            mock.start()
            self.addCleanup(mock.stop)

    def put(self, name, value):
        data = json.dumps(value).encode()
        self.data[str(self.directory / name)] = data
        return digest(data)

    def process(self, pid, parent, role, children):
        p = f"/proc/{pid}"
        self.metadata[p] = SimpleNamespace(st_uid=1000)
        # The command includes an embedded ')' and children belong to a non-leader thread.
        self.data[p + "/stat"] = (f"{pid} (a ) name) S {parent} " + "0 " * 17 + str(100 + pid)).encode()
        self.data[p + f"/task/{pid+100}/children"] = " ".join(map(str, children)).encode()
        self.links[p + "/exe"] = self.paths.get(role, "/usr/bin/bwrap")
        if role == "intermediate":
            return
        self.links[p + "/ns/mnt"] = f"mnt:[{pid}]"
        self.metadata[p + "/exe"] = self.metadata[self.paths[role]]
        self.data[p + "/status"] = b"Uid:\t1000 1000 1000 1000\nSeccomp:\t2\nNoNewPrivs:\t1\n"
        self.data[p + "/environ"] = b"LANG=C\0DISPLAY=:55\0"
        self.data[p + "/maps"] = b""
        for key in (role, *maps.LIBRARIES):
            path = self.paths[key]
            meta = self.metadata[p + "/root" + path] = self.metadata[path]
            self.data[p + "/maps"] += f"0100-0200 r-xp 0000 08:0a {meta.st_ino} {path}\n".encode()

    def observe(self, start=102, uid=1000):
        files = maps.candidate(self.directory, self.pin, self.source)
        return maps.observe(self.proc, 2, start, files, uid)

    def test_all_descendants_and_receipt(self):
        report = self.observe()
        self.assertEqual((report["owner"]["pid"], report["owner"]["start"]), (2, 102))
        self.assertEqual([w["pid"] for w in report["webProcesses"]], [4, 5])
        for web in report["webProcesses"]:
            self.assertEqual((web["seccomp"], web["noNewPrivs"]), (2, 1))
            self.assertEqual(set(web["maps"]), {"webkit", "jsc"})
            self.assertEqual(web["maps"]["jsc"]["sha256"], self.roles["jsc"]["sha256"])
        self.assertIs(report["nativePdfTested"], False)

    def test_external_manifest_pin_and_source(self):
        with self.assertRaisesRegex(ValueError, "candidate"):
            maps.candidate(self.directory, self.pin, "a" * 40)
        self.data["/candidate/manifest.json"] += b" "
        with self.assertRaisesRegex(ValueError, "changed manifest"):
            self.observe()

    def test_reject_system_schema_or_foreign_architecture(self):
        for key, val in [("architecture", "aarch64"), ("schema", 1), ("variant", "linux-deb")]:
            self.pin = self.put("manifest.json", {**self.manifest, key: val})
            with self.assertRaisesRegex(ValueError, "candidate"):
                self.observe()

    def test_unbound_elf_even_with_consistent_sidecar_digest(self):
        self.identity["appELFSHA256"] = "e" * 64
        self.manifest["binding"]["identity.json"] = self.put("bound/identity.json", self.identity)
        self.pin = self.put("manifest.json", self.manifest)
        with self.assertRaisesRegex(ValueError, "unbound app"):
            self.observe()

    def test_web_role_outside_prefix(self):
        self.roles["web"]["relative"] = "../WebKitWebProcess"
        self.pin = self.put("manifest.json", self.manifest)
        with self.assertRaisesRegex(ValueError, "invalid web"):
            self.observe()

    def test_actual_elf_bytes(self):
        self.data[maps.APP] += b"changed"
        with self.assertRaisesRegex(ValueError, "ELF hash"):
            self.observe()

    def test_wrong_executable_path_on_second_renderer(self):
        self.links["/proc/5/exe"] = "/usr/lib/WebKitWebProcess"
        with self.assertRaisesRegex(ValueError, "executable path"):
            self.observe()

    def test_wrong_uid_start_or_parent(self):
        with self.assertRaisesRegex(ValueError, "ordinary user"):
            self.observe(uid=0)
        with self.assertRaisesRegex(ValueError, "lifetime"):
            self.observe(start=103)
        self.process(5, 99, "web", [])
        with self.assertRaisesRegex(ValueError, "parent"):
            self.observe()

    def test_namespace_file_identity(self):
        self.metadata["/proc/4/root" + self.paths["webkit"]] = self.metadata[self.paths["jsc"]]
        with self.assertRaisesRegex(ValueError, "namespace"):
            self.observe()

    def test_forbid_loader_paths_in_either_process(self):
        for pid, key in ((2, "LD_LIBRARY_PATH"), (4, "LD_PRELOAD"), (5, "WEBKIT_EXEC_PATH"),
                         (5, "WEBKIT_DISABLE_SANDBOX_THIS_IS_DANGEROUS")):
            env = f"/proc/{pid}/environ"
            self.data[env] = f"{key}=/other\0".encode()
            with self.assertRaisesRegex(ValueError, "override"):
                self.observe()
            self.data[env] = b""

    def test_no_web_or_changed_tree(self):
        first = maps.descendants(self.proc, 2, 102)
        self.data["/proc/3/task/103/children"] = b""
        with self.assertRaisesRegex(ValueError, "no WebKit"):
            self.observe()
        with patch.object(maps, "descendants", side_effect=[first, {2: first[2]}]):
            with self.assertRaisesRegex(ValueError, "tree changed"):
                self.observe()

    def test_mixed_libraries_non_executable_or_replaced_inode(self):
        key = "/proc/5/maps"
        original = self.data[key]
        for changed in (original + b"0100-0200 r--p 0000 08:0a 88 /usr/lib/libwebkit2gtk-4.1.so.0\n",
                        original.replace(b"08:0a", b"08:0b"), original.replace(b"104 ", b"504 "),
                        original.replace(b"r-xp", b"r--p"), original.replace(b"r-xp", b"rwxp")):
            self.data[key] = changed
            with self.assertRaisesRegex(ValueError, "library|executable"):
                self.observe()

    def test_sandbox_and_uid(self):
        key = "/proc/4/status"
        original = self.data[key]
        for before, after in [(b"1000", b"1001"), (b":\t2", b":\t0"), (b":\t1\n", b":\t0\n")]:
            self.data[key] = original.replace(before, after)
            with self.assertRaisesRegex(ValueError, "owner|sandbox"):
                self.observe()
        self.data[key] = original
        self.links["/proc/4/ns/mnt"] = self.links["/proc/2/ns/mnt"]
        with self.assertRaisesRegex(ValueError, "sandbox"):
            self.observe()


if __name__ == "__main__":
    unittest.main(verbosity=2)
