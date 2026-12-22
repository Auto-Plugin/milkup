"""Small synthetic ELF/deb tests. No engine build, package installation or PDF verdict."""
from datetime import datetime, timezone
import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path
import shutil
import subprocess
import struct
import sys
import tarfile
import tempfile
from types import SimpleNamespace
import unittest
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent))
import private_webkit as pkg
import prepare_webkit_runtime as runtime


class ContractTest(unittest.TestCase):
    def test_reject_historical_target(self):
        for invalid in ("0ac185ab" + "a"*32, "b5a94548", "g"*40):
            with self.assertRaises(ValueError):
                pkg.commit(invalid)
        self.assertEqual(pkg.commit("b"*40), "b"*40)

    def engine_receipts(self, root, *, sdk=None, target=None, install=None):
        live = {"profile": "a"*64, "utc": "2030-01-01T00:00:00+00:00",
                "earliestDeadline": "2030-01-02T00:00:00+00:00", **(sdk or {})}
        pkg.write(root / "live-recheck.json", live)
        digest = pkg.digest(root / "live-recheck.json")
        source = {"source": pkg.UPSTREAM, "signedBy": pkg.UPSTREAM_SIGNER, "sdkRecheck": digest,
                  "utc": "2030-01-01T00:01:00+00:00", "deadline": live["earliestDeadline"], **(target or {})}
        pkg.write(root / "target-inputs.json", source)
        pkg.write(root / "install.json", {"source": pkg.UPSTREAM, "sdk": digest,
                  "target": pkg.digest(root / "target-inputs.json"),
                  "completedUtc": "2030-01-01T00:02:00+00:00", **(install or {})})
        return {"sdkProfile": "a"*64, "install.json": pkg.digest(root / "install.json"),
                "runtimeSHA256": "6"*64,
                "packaging": {"verified": "2030-01-01T00:00:00+00:00",
                              "validBefore": "2030-01-02T00:00:00+00:00"}}

    def test_stale_inputs(self):
        with tempfile.TemporaryDirectory() as tmp, mock.patch.object(pkg, "datetime", wraps=datetime) as clock:
            root = Path(tmp)
            pins = self.engine_receipts(root)
            clock.now.return_value = datetime(2030, 1, 1, 0, 2, tzinfo=timezone.utc)
            self.assertEqual(pkg.fresh(root, pins)["source"], pkg.UPSTREAM)
            for day in (2, 3):
                clock.now.return_value = datetime(2030, 1, day, tzinfo=timezone.utc)
                with self.assertRaisesRegex(ValueError, "stale"):
                    pkg.fresh(root, pins)

    def test_build_and_packaging_have_independent_signed_windows(self):
        with tempfile.TemporaryDirectory() as tmp, mock.patch.object(pkg, "datetime", wraps=datetime) as clock:
            root = Path(tmp)
            pins = self.engine_receipts(root)
            pins["packaging"] = {"verified": "2030-01-04T00:00:00+00:00",
                                 "validBefore": "2030-01-05T00:00:00+00:00"}
            clock.now.return_value = datetime(2030, 1, 4, 12, tzinfo=timezone.utc)
            self.assertEqual(pkg.fresh(root, pins)["source"], pkg.UPSTREAM)
            for day in (3, 5):
                clock.now.return_value = datetime(2030, 1, day, tzinfo=timezone.utc)
                with self.assertRaisesRegex(ValueError, "stale packaging"):
                    pkg.fresh(root, pins)
            clock.now.return_value = datetime(2030, 1, 4, 12, tzinfo=timezone.utc)
            for day in (2, 3):
                case = root / str(day)
                case.mkdir()
                altered = self.engine_receipts(case, install={"completedUtc": f"2030-01-0{day}T00:00:00+00:00"})
                altered["packaging"] = pins["packaging"]
                with self.assertRaisesRegex(ValueError, "stale or out-of-order engine"):
                    pkg.fresh(case, altered)

    def test_app_pins_bind_new_source_without_relabelling_the_engine(self):
        worker = {"sourceSha": "1"*40, "sdkProfile": "a"*64}
        files = {k: "c"*64 for k in ("install.json", "install_manifest.txt", "progress.json", "artifacts.json")}
        with mock.patch.object(pkg, "runtime_release", return_value=(
                {"runtimeSHA256": "d"*64}, {"files": files}, worker)):
            a = pkg.application_pins(None, "2"*40, {"receipt": "e"*64})
            b = pkg.application_pins(None, "3"*40, {"receipt": "e"*64})
        self.assertEqual(worker["sourceSha"], "1"*40)
        self.assertEqual(a["sourceSha"], "2"*40)
        self.assertEqual(b, {**a, "sourceSha": "3"*40})
        self.assertNotEqual(pkg.probe_identity(a["sourceSha"], a["install.json"], "f"*64),
                            pkg.probe_identity(b["sourceSha"], b["install.json"], "f"*64))

    def test_strip_cannot_change_loaded_bytes_or_segment_permissions(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "library"
            data = bytearray(512)
            data[:7] = b"\x7fELF\x02\x01\x01"
            struct.pack_into("<H", data, 18, 62)
            struct.pack_into("<Q", data, 32, 64)
            struct.pack_into("<HH", data, 54, 56, 1)
            struct.pack_into("<IIQQQQQQ", data, 64, 1, 5, 0, 0, 0, 256, 256, 4096)
            path.write_bytes(data)
            original = runtime.load_digest(path)
            for i in (40, 60, 62, 356):
                data[i] ^= 1
            path.write_bytes(data)
            self.assertEqual(runtime.load_digest(path), original)
            for i in (24, 68, 120, 255):
                changed = bytearray(data)
                changed[i] ^= 1
                path.write_bytes(changed)
                self.assertNotEqual(runtime.load_digest(path), original)
            path.write_bytes(data[:200])
            with self.assertRaisesRegex(ValueError, "invalid load"):
                runtime.load_digest(path)

    def test_mismatched_worker_receipts_with_consistent_hashes(self):
        cases = [
            ("sdk", "profile", "b"*64),
            ("target", "source", "c"*64),
            ("target", "signedBy", "A"*40),
            ("target", "sdkRecheck", "d"*64),
            ("target", "deadline", "2030-01-03T00:00:00+00:00"),
            ("target", "utc", "2029-12-31T23:59:59+00:00"),
            ("install", "completedUtc", "2030-01-01T00:00:01+00:00"),
            ("install", "completedUtc", "2030-01-01T12:00:01+00:00"),
            ("install", "completedUtc", "2030-01-01T00:02:00"),
            ("install", "completedUtc", None),
        ]
        with mock.patch.object(pkg, "datetime", wraps=datetime) as clock:
            clock.now.return_value = datetime(2030, 1, 1, 12, tzinfo=timezone.utc)
            for part, key, value in cases:
                with self.subTest(part=part, key=key, value=value), tempfile.TemporaryDirectory() as tmp:
                    root = Path(tmp)
                    pins = self.engine_receipts(root, **{part: {key: value}})
                    with self.assertRaises(ValueError):
                        pkg.fresh(root, pins)

    def test_recheck_cannot_refresh_a_pinned_install(self):
        with tempfile.TemporaryDirectory() as tmp, mock.patch.object(pkg, "datetime", wraps=datetime) as clock:
            root = Path(tmp)
            pins = self.engine_receipts(root)
            clock.now.return_value = datetime(2030, 1, 1, 12, tzinfo=timezone.utc)
            pkg.fresh(root, pins)
            path = root / "live-recheck.json"
            live = pkg.read(path)
            live["earliestDeadline"] = "2031-01-01T00:00:00+00:00"
            path.write_text(json.dumps(live), encoding="utf-8")
            with self.assertRaisesRegex(ValueError, "wrong SHA-256 for live-recheck"):
                pkg.fresh(root, pins)

    def test_shell_resume_requires_exact_external_record_and_original_deadline(self):
        with tempfile.TemporaryDirectory() as tmp, mock.patch.object(pkg, "datetime", wraps=datetime) as clock:
            root = Path(tmp).resolve()
            clock.now.return_value = datetime(2030, 1, 1, 0, 3, tzinfo=timezone.utc)
            pins = {**self.engine_receipts(root), "probe": "d"*64}
            args = SimpleNamespace(sha="b"*40, pins_sha="c"*64)
            shell = root / "checkpoint"
            shell.mkdir()
            stage = shell / "unassembled.deb"
            stage.write_bytes(b"shell-bytes-only")
            row = {"bytes": stage.stat().st_size, "sha256": pkg.digest(stage)}
            path = shell / "checkpoint.json"
            pkg.write(path, {"binding": pkg.shell_binding(args, pins, root), "shell": row})
            expected = pkg.digest(path)

            def restore(folder, pin=expected):
                out = root / folder
                out.mkdir()
                return pkg.restore_shell(args, pins, root, shell, pin, out)

            self.assertEqual(restore("original").read_bytes(), stage.read_bytes())
            with self.assertRaises(ValueError):
                restore("unpinned", "0"*64)
            for field, value in (("sha", "a"*40), ("pins_sha", "e"*64)):
                with mock.patch.object(args, field, value), self.assertRaises(ValueError):
                    restore(field)
            with mock.patch.dict(pins, probe="f"*64), self.assertRaises(ValueError):
                restore("other-probe")
            clock.now.return_value = datetime(2030, 1, 2, tzinfo=timezone.utc)
            with self.assertRaisesRegex(ValueError, "stale"):
                restore("expired")
            clock.now.return_value = datetime(2030, 1, 1, 0, 4, tzinfo=timezone.utc)
            stage.write_bytes(b"shell-bytes-else")
            with self.assertRaisesRegex(ValueError, "wrong SHA-256"):
                restore("edited")
            (shell / "leftover.sig").touch()
            with self.assertRaisesRegex(ValueError, "only the two"):
                restore("extra")

    @unittest.skipUnless(sys.platform == "linux", "the capture driver uses Linux file locks")
    def test_resume_prefix_rejects_another_boot_and_dirty_or_rewritten_history(self):
        spec = importlib.util.spec_from_file_location(
            "engine_driver", Path(pkg.__file__).parent / "private-webkit-probe/capture.py")
        driver = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(driver)
        # Exercise only the prefix state machine. No PDFs or native receipts.
        with tempfile.TemporaryDirectory() as tmp, mock.patch.object(
                driver, "completed_case", side_effect=lambda args, mode: {"name": mode}):
            root = Path(tmp)
            (root / "installed-before.json").touch()
            ctx = {"boot": "one"}
            tip = None
            for index, mode in enumerate(driver.MODES[:2], 1):
                (root / mode).mkdir()
                path = root / driver.checkpoint_name(index)
                pkg.write(path, {"context": ctx, "previousSHA256": tip, "mode": mode,
                                 "sealed": {"name": mode}})
                tip = pkg.digest(path)
            args = SimpleNamespace(out=root, resume_sha=tip)
            self.assertEqual(list(driver.resume_prefix(args, ctx)[0]), list(driver.MODES[:2]))
            with self.assertRaises(ValueError):
                driver.resume_prefix(args, {"boot": "two"})
            with mock.patch.object(args, "resume_sha", "0"*64), self.assertRaises(ValueError):
                driver.resume_prefix(args, ctx)
            with (root / driver.checkpoint_name(1)).open("ab") as stream:
                stream.write(b" ")
            with self.assertRaises(ValueError):
                driver.resume_prefix(args, ctx)
            (root / driver.MODES[2]).mkdir()
            with self.assertRaisesRegex(ValueError, "dirty"):
                driver.resume_prefix(args, ctx)

    def test_reject_wrong_or_indirect_members(self):
        good = pkg.PREFIX + "/lib/a"
        for name, link, owner, mode, copies in [
                ("usr/bin/other", "", 0, 0o644, 1),
                (pkg.PREFIX + "/../escape", "", 0, 0o644, 1),
                (good, "/usr/lib/libwebkit2gtk-4.1.so.0", 0, 0o777, 1),
                (good, "../../../other", 0, 0o777, 1),
                (good, "", 0, 0o644, 2), (good, "", 0, 0o644, 0),
                (good, "", 1000, 0o644, 1), (good, "", 0, 0o666, 1)]:
            with self.subTest(member=name, link=link, owner=owner, mode=mode, copies=copies):
                with tempfile.TemporaryDirectory() as tmp:
                    root = Path(tmp)
                    archive, listing = root / "runtime.gz", root / "manifest"
                    listing.write_text("/" + good + "\n")
                    with tarfile.open(archive, "w:gz") as tar:
                        for _ in range(copies):
                            item = tarfile.TarInfo(name)
                            item.uid, item.mode = owner, mode
                            if link:
                                item.type, item.linkname = tarfile.SYMTYPE, link
                            tar.addfile(item, io.BytesIO())
                    with self.assertRaises(ValueError):
                        pkg.extract_runtime(archive, listing, root)


class InstallationTest(unittest.TestCase):
    def test_package_database_requires_exact_status_architecture_inventory_and_owner(self):
        rows = {pkg.APP: {}, pkg.MARKER: {}, **{pkg.LIB + "/" + str(i): {} for i in range(130)}}
        paths = ["/" + name for name in rows]
        status = "install ok installed 0.1 amd64"
        listing = ["/.", "/usr", "/usr/bin", *paths]

        def check(state=status, listed=listing, owner="milkup"):
            def query(args, *, text, env):
                self.assertEqual(args[0], "dpkg-query")
                if args[1] == "-W":
                    self.assertEqual(args[2:], ["-f", "${Status} ${Version} ${Architecture}", "milkup"])
                    return state
                if args[1] == "-L":
                    self.assertEqual(args[2:], ["milkup"])
                    return "\n".join(listed)
                self.assertEqual(args[1], "-S")
                self.assertLessEqual(len(args[2:]), 128)
                return "".join(f"{owner}: {path}\n" for path in args[2:])

            with mock.patch.object(pkg.subprocess, "check_output", side_effect=query) as call:
                pkg.check_package_database(rows, "0.1")
                self.assertEqual(call.call_count, 4)

        check()
        for bad in ("install ok unpacked 0.1 amd64", "install ok installed 0.1 arm64",
                    "install ok installed 0.2 amd64"):
            with self.assertRaisesRegex(ValueError, "wrong installed package"):
                check(state=bad)
        for bad in (listing[:-1], listing + ["/usr/bin/unknown"], listing + [paths[0]]):
            with self.assertRaisesRegex(ValueError, "file list"):
                check(listed=bad)
        for bad in ("another", "milkup, another"):
            with self.assertRaisesRegex(ValueError, "wrong installed owner"):
                check(owner=bad)

    def test_runtime_inventory_rejects_unowned_entries_and_unreadable_directories(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            name = pkg.LIB + "/member"
            node = root / name
            node.parent.mkdir(parents=True)
            node.write_bytes(b"member")
            pkg.check_runtime_inventory(root, {name: {}})
            with mock.patch.object(Path, "iterdir", side_effect=PermissionError):
                with self.assertRaises(PermissionError):
                    pkg.check_runtime_inventory(root, {name: {}})
            (node.parent / "extra").mkdir()
            with self.assertRaisesRegex(ValueError, "inventory mismatch"):
                pkg.check_runtime_inventory(root, {name: {}})

    def test_empty_frozen_tables_cannot_be_witnesses(self):
        with self.assertRaisesRegex(ValueError, "frozen PDF"):
            pkg.check_gates({"fixtureTemplates": {}, "frozenChecks": {}, "patches": []})


class BindingTest(unittest.TestCase):
    """Synthetic bytes and pins exercise receipt joins independently of Linux tooling."""

    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.bound = self.root / "bound"
        self.bound.mkdir()
        (self.bound / "fixtures").mkdir()
        original = self.root / "original-pdf-checks"
        original.mkdir()

        def sha(data):
            return hashlib.sha256(data.encode()).hexdigest()

        self.template = "CONTRACT='" + pkg.PINS["nine-original/contract.json"] + "'\ncheck_sandbox()\n"
        self.enterContext(mock.patch.object(pkg, "ADMISSION_SHA256", sha(self.template)))
        for name in ("evaluate.py", "fixtures/file.md"):
            (self.bound / name).write_text(name, encoding="utf-8")
        (original / "check.py").write_bytes(b"check")
        fixture = "fixtures/file.md"
        gates = {"fixtureTemplates": {"file.md": sha(fixture)}, "frozenChecks": {"check.py": sha("check")},
                 "patches": [["test.patch", sha("test")]]}
        pin = sha(json.dumps(gates, sort_keys=True, separators=(",", ":")))
        self.enterContext(mock.patch.object(pkg, "GATES_SHA256", pin))
        self.enterContext(mock.patch.dict(pkg.PINS, {"nine-original/evaluate.py": sha("evaluate.py")}))
        self.roles, self.rows = {}, {}
        for key, leaf in {**pkg.SONAMES, **pkg.HELPERS}.items():
            file = pkg.LIB + "/" + leaf
            self.roles[key] = {"relative": file[len(pkg.PREFIX) + 1:], "sha256": sha(key)}
            self.rows[file] = {"sha256": sha(key), "bytes": 1, "mode": 0o755}
        self.rows[pkg.APP] = {"sha256": sha("app"), "bytes": 3, "mode": 0o755}
        self.rows[pkg.MARKER] = {"sha256": sha(sha("install") + "\n"), "bytes": 65, "mode": 0o644}
        self.identity = {"appELFSHA256": sha("app"), "installSHA256": sha("install"),
                         "engineProbeELF": sha("probe"), "webKitDSO": sha("webkit"),
                         "javaScriptCoreDSO": sha("jsc"), "webProcessELF": sha("web")}
        self.commit = "b" * 40
        deb = f"milkup-0.1-linux-deb-private-{self.commit[:12]}.deb"
        (self.root / deb).write_bytes(b"deb")
        self.contract = {**self.identity, **gates, "parentContract": pkg.PINS["nine-original/contract.json"],
                         "variant": "joint", "appCommit": self.commit,
                         "appPackageSHA256": sha("deb"), "runtimePackageSHA256": sha("deb")}
        self.receipt = {"schema": 3, "sourceSha": self.commit, "variant": "linux-deb-private",
                        "version": "0.1", "runtime": "/" + pkg.PREFIX, "architecture": "x86_64",
                        "signed": False, "releasePublished": False, "status": "built-not-installed",
                        "installedAcceptance": "not-run", "rollbackAcceptance": "not-run",
                        "nativePdfAcceptance": "not-run", "sourceArchive": pkg.UPSTREAM, "joint": pkg.JOINT,
                        "installer": {"name": deb, "bytes": 3, "sha256": sha("deb")},
                        "installSHA256": sha("install"), "roles": self.roles,
                        "depends": ("fixture, bubblewrap, xdg-dbus-proxy, libgles2, "
                                    "gstreamer1.0-plugins-base, gstreamer1.0-plugins-good")}
        worker = {"sourceSha": "c"*40, "sdkProfile": sha("sdk"), "install.json": sha("compiled"),
                  "progress.json": sha("progress"), "install_manifest.txt": sha("list"),
                  "artifacts.json": sha("artifacts")}
        runtime_rows = {k: v for k, v in self.rows.items() if k.startswith(pkg.PREFIX + "/")}
        self.receipt.update(engineBuild=worker,
                            packaging=dict(receipt=sha("sdk"), recheck=sha("live"), profile=sha("profile"),
                                           verified="2026-01-01T00:00:00Z", validBefore="2026-01-02T00:00:00Z"),
                            deployment=dict(workerPinsSHA256=sha(json.dumps(worker, indent=2, sort_keys=True)),
                                            stripSHA256=sha("strip"), compiledInstallSHA256=sha("compiled"),
                                            runtimeTreeSHA256=pkg.tree_digest(runtime_rows)))
        self.receipt["runtimeRelease"] = {
            "files": {"install.json": self.receipt["installSHA256"],
                      "install_manifest.txt": sha("list"), "progress.json": sha("progress"),
                      "artifacts.json": sha("artifacts"),
                      "runtime-files.json": hashlib.sha256(pkg.canonical_json(runtime_rows)).hexdigest()},
            "workerPinsSHA256": self.receipt["deployment"]["workerPinsSHA256"],
            "stripSHA256": sha("strip"), "source": pkg.UPSTREAM, "joint": pkg.JOINT}
        self.receipt["runtimeSHA256"] = hashlib.sha256(pkg.canonical_json(self.receipt["runtimeRelease"])).hexdigest()
        pins = {"sourceSha": self.commit, "sdkProfile": sha("sdk"), "probe": sha("probe"),
                "runtimeSHA256": self.receipt["runtimeSHA256"], "packaging": self.receipt["packaging"],
                "install.json": sha("install"), "install_manifest.txt": sha("list"),
                "progress.json": sha("progress"), "artifacts.json": sha("artifacts")}
        self.receipt["pinsSHA256"] = hashlib.sha256(pkg.canonical_json(pins)).hexdigest()

    def seal(self):
        def save(path, obj):
            path.write_text(json.dumps(obj), encoding="utf-8")
            return pkg.digest(path)

        self.identity["contractSHA256"] = save(self.bound / "contract.json", self.contract)
        save(self.bound / "identity.json", self.identity)
        code = self.template.replace(pkg.PINS["nine-original/contract.json"], self.identity["contractSHA256"])
        (self.bound / "admission.py").write_bytes(code.encode())
        self.receipt["binding"] = {p.relative_to(self.bound).as_posix(): pkg.digest(p)
                                   for p in self.bound.rglob("*") if p.is_file()}
        self.receipt["payloadSHA256"] = save(self.root / "payload.json", self.rows)
        return save(self.root / "manifest.json", self.receipt)

    def test_runtime_dependencies_are_mandatory_even_with_a_fresh_manifest(self):
        for missing in ("bubblewrap", "xdg-dbus-proxy", "libgles2",
                        "gstreamer1.0-plugins-base", "gstreamer1.0-plugins-good"):
            with self.subTest(missing=missing):
                original = self.receipt["depends"]
                self.receipt["depends"] = original.replace(", " + missing, "")
                pin = self.seal()
                with self.assertRaisesRegex(ValueError, "missing WebKit runtime dependency"):
                    pkg.verify(self.root, self.commit, pin)
                self.receipt["depends"] = original

    def test_verified_output_is_bound_and_does_not_grant_pdf_acceptance(self):
        pin = self.seal()
        with mock.patch.object(pkg, "verify_payload") as packed, \
                mock.patch.object(pkg, "check_installation") as installed:
            result = pkg.verify(self.root, self.commit, pin, installed=True)
            packed.assert_called_once()
            installed.assert_called_once_with(self.rows, "0.1")
            self.assertEqual(result, {"sourceSha": self.commit, "deb": self.receipt["installer"]["sha256"],
                                     "members": len(self.rows), "manifestSHA256": pin,
                                     "appELFSHA256": self.identity["appELFSHA256"],
                                     "installSHA256": self.identity["installSHA256"],
                                     "identitySHA256": self.receipt["binding"]["identity.json"],
                                     "variant": "linux-deb-private", "version": "0.1",
                                     "installedBytesChecked": True, "nativePdfTested": False})
            with self.assertRaisesRegex(ValueError, "manifest.json"):
                pkg.verify(self.root, self.commit, "0" * 64)

    def test_application_pins_bind_packaging_and_probe_even_when_manifest_is_resealed(self):
        for field in ("receipt", "recheck", "profile"):
            with self.subTest(field=field), mock.patch.dict(self.receipt["packaging"], {field: "7"*64}):
                with self.assertRaisesRegex(ValueError, "application pins"):
                    pkg.verify(self.root, self.commit, self.seal())
        with mock.patch.dict(self.receipt, pinsSHA256="9"*64):
            with self.assertRaisesRegex(ValueError, "application pins"):
                pkg.verify(self.root, self.commit, self.seal())
        replacement = hashlib.sha256(b"other probe").hexdigest()
        with mock.patch.dict(self.identity, engineProbeELF=replacement), \
                mock.patch.dict(self.contract, engineProbeELF=replacement):
            with self.assertRaisesRegex(ValueError, "application pins"):
                pkg.verify(self.root, self.commit, self.seal())

    def test_resealed_mismatches_are_rejected_before_package_inspection(self):
        with mock.patch.dict(self.receipt["runtimeRelease"]["files"], {"install.json": "8"*64}):
            with self.assertRaisesRegex(ValueError, "wrong runtime release"):
                pkg.verify(self.root, self.commit, self.seal())
        with mock.patch.dict(self.receipt["engineBuild"], sourceSha=self.commit):
            with self.assertRaisesRegex(ValueError, "wrong engine provenance"):
                pkg.verify(self.root, self.commit, self.seal())
        with mock.patch.dict(self.rows, {pkg.PREFIX + "/unrelated": {"sha256": "f"*64}}):
            with self.assertRaisesRegex(ValueError, "unexpected runtime tree"):
                pkg.verify(self.root, self.commit, self.seal())
        for key in ("appELFSHA256", "installSHA256", "engineProbeELF", "webProcessELF"):
            with self.subTest(key=key), mock.patch.dict(self.identity, {key: self.identity["webKitDSO"]}):
                with self.assertRaisesRegex(ValueError, "unbound identity"):
                    pkg.verify(self.root, self.commit, self.seal())
        with mock.patch.dict(self.identity, engineProbeELF="0" * 64), \
                mock.patch.dict(self.contract, engineProbeELF="0" * 64):
            with self.assertRaisesRegex(ValueError, "unbound identity"):
                pkg.verify(self.root, self.commit, self.seal())
        for key, value in (("frozenChecks", {}), ("fixtureTemplates", {}), ("patches", [])):
            with self.subTest(key=key), mock.patch.dict(self.contract, {key: value}):
                with self.assertRaisesRegex(ValueError, "frozen PDF"):
                    pkg.verify(self.root, self.commit, self.seal())
        (self.bound / "fixtures/file.md").write_bytes(b"other")
        with self.assertRaisesRegex(ValueError, "wrong PDF binding"):
            pkg.verify(self.root, self.commit, self.seal())

    def test_resealed_admission_requires_exact_template_with_one_bound_contract(self):
        self.seal()
        script = self.bound / "admission.py"
        valid = script.read_bytes()
        contract = self.identity["contractSHA256"].encode()
        for bad in (b"", b"pass\n", contract, valid + contract, valid + b"\n",
                    valid.replace(contract, b"a" * 64), valid.replace(b"check_sandbox()", b"pass")):
            with self.subTest(bad=bad):
                script.write_bytes(bad)
                self.receipt["binding"]["admission.py"] = pkg.digest(script)
                manifest = self.root / "manifest.json"
                manifest.write_bytes(json.dumps(self.receipt).encode())
                with self.assertRaisesRegex(ValueError, "admission"):
                    pkg.verify(self.root, self.commit, pkg.digest(manifest))

    def test_role_aliases_names_and_sha_must_match(self):
        pkg.check_roles(self.rows, self.roles)
        for key, bad in (("network", self.roles["web"]), ("webkit", self.roles["jsc"]),
                         ("gpu", {**self.roles["gpu"], "sha256": self.roles["network"]["sha256"]})):
            with self.subTest(key=key), mock.patch.dict(self.roles, {key: bad}):
                with self.assertRaises(ValueError):
                    pkg.check_roles(self.rows, self.roles)
        so = pkg.SONAMES["webkit"]
        path = pkg.LIB + "/" + so
        self.roles["webkit"]["relative"] += ".1"
        self.rows[path + ".1"] = self.rows[path]
        self.rows[path] = {"link": so + ".1"}
        pkg.check_roles(self.rows, self.roles)
        self.rows[path] = {"link": "other"}
        with self.assertRaisesRegex(ValueError, "wrong private SONAME"):
            pkg.check_roles(self.rows, self.roles)


@unittest.skipUnless(sys.platform == "linux", "requires native Linux ELF and Debian tools")
class PackageTest(unittest.TestCase):
    def test_private_deb_and_loader(self):
        with tempfile.TemporaryDirectory() as tmp:
            self.package(Path(tmp))

    def package(self, work):
        shell, stage, base = work / "shell", work / "stage", work / "package"
        base.mkdir()
        control = shell / "DEBIAN"
        control.mkdir(parents=True)
        (control / "control").write_text(
            "Package: milkup\nVersion: 0.1\nArchitecture: amd64\nInstalled-Size: 1\n"
            "Maintainer: milkup\nDescription: test\nDepends: libwebkit2gtk-4.1-0, libgtk-3-0\n")
        (control / "md5sums").touch()
        for name in ("usr/share/applications/milkup.desktop", "usr/lib/milkup/file.ico",
                     "usr/share/icons/hicolor/256x256/apps/milkup-desktop.png"):
            p = shell / name
            p.parent.mkdir(parents=True, exist_ok=True)
            p.write_bytes(b"test")
        source = work / "test.c"
        lib = stage / pkg.LIB
        lib.mkdir(parents=True)
        roles = {}
        rpath = "-Wl,--disable-new-dtags,-rpath,/" + pkg.LIB
        for role, soname in pkg.SONAMES.items():
            source.write_text(f"int mock_{role}(void) {{return 42;}}\n")
            file = lib / (soname + ".9.1")
            subprocess.run(["gcc", "-shared", "-fPIC", rpath, "-Wl,-soname," + soname,
                            source, "-o", file], check=True)
            (lib / soname).symlink_to(file.name)
            (lib / soname.removesuffix(".0")).symlink_to(soname)
            roles[role] = file
        for role, name in pkg.HELPERS.items():
            file = lib / name
            if role in ("typelib", "pc"):
                file.write_text("test")
            else:
                source.write_text("int main(void){return 0;}\n")
                subprocess.run(["gcc", rpath, source, "-o", file], check=True)
            roles[role] = file
        pc = lib / "pkgconfig"
        pc.mkdir()
        for name in ("javascriptcoregtk-4.1", "webkit2gtk-4.1", "webkit2gtk-web-extension-4.1"):
            p = pc / (name + ".pc")
            p.write_text(f"prefix=/{pkg.PREFIX}\nlibdir=/{pkg.LIB}\nincludedir=\u0024{{prefix}}/include\n"
                         f"Name: {name}\nDescription: fixture\nVersion: 2.54.4\n")
        roles["pc"].unlink()
        roles["pc"] = pc / "webkit2gtk-4.1.pc"
        inc = stage / pkg.PREFIX / "include/webkitgtk-4.1"
        inc.mkdir(parents=True)
        (inc / "test.h").write_text("/* test */")
        install = {"files": {k: {"relative": p.relative_to(stage / pkg.PREFIX).as_posix(),
                                 "sha256": pkg.digest(p)} for k, p in roles.items() if k not in ("gpu", "bundle")}}
        pkg.write(work / "install.json", install)
        pin = pkg.digest(work / "install.json")
        rust = pkg.ROOT / "apps/desktop/src-tauri/src/private_webkit.rs"
        launcher = work / "launcher.rs"
        launcher.write_text(f'#[path="{rust}"] mod private_webkit;\n'
                            'extern "C" { fn mock_jsc() -> i32; fn mock_webkit() -> i32; }\n'
                            'fn main() { unsafe {assert_eq!(mock_jsc() + mock_webkit(),84);} '
                            f'private_webkit::verify("{pin}").unwrap(); }}')
        binary = shell / pkg.APP
        binary.parent.mkdir(parents=True)
        subprocess.run(["rustc", "--edition=2021", launcher, "-C", "link-arg=" + rpath, "-C",
                        "link-arg=" + str(roles["jsc"]), "-C", "link-arg=" + str(roles["webkit"]),
                        "-o", binary], check=True)
        with self.assertRaisesRegex(ValueError, "unbound private|wrong app linkage"):
            pkg.dynamic(Path("/usr/bin/true"), app=True)
        with tarfile.open(work / "joint-runtime.tar.gz", "w:gz") as tar, \
                (work / "install_manifest.txt").open("w") as manifest:
            for path in sorted(p for p in stage.rglob("*") if not p.is_dir()):
                name = path.relative_to(stage).as_posix()
                info = tar.gettarinfo(str(path), name)
                info.uid = info.gid = 0
                manifest.write("/" + name + "\n")
                if info.isfile():
                    with path.open("rb") as f:
                        tar.addfile(info, f)
                else:
                    tar.addfile(info)
        deb = work / "synthetic.deb"
        subprocess.run(["dpkg-deb", "--root-owner-group", "--build", shell, work / "shell.deb"], check=True)
        sdk = work / "sdk"
        pkg.extract_runtime(work / "joint-runtime.tar.gz", work / "install_manifest.txt", sdk)
        pkg.roles(sdk, install)
        env = pkg.private_build_env(sdk, work / "pcfiles", pin)
        self.assertEqual(env["MILKUP_WEBKIT_INSTALL_SHA256"], pin)
        rows, files, deps = pkg.assemble(work / "shell.deb", sdk, install, pin, "0.1", base, deb)
        self.assertEqual(set(files), set(roles))
        self.assertIn("libc6", deps)
        for package in ("bubblewrap", "xdg-dbus-proxy", "libgles2",
                        "gstreamer1.0-plugins-base", "gstreamer1.0-plugins-good"):
            self.assertIn(package, deps.split(", "))
        self.assertNotIn("libwebkit", deps)
        self.assertNotIn("libjavascriptcore", deps)
        bad = {**rows, pkg.APP: {**rows[pkg.APP], "sha256": "0"*64}}
        with self.assertRaisesRegex(ValueError, "payload differs"):
            pkg.verify_payload(deb, bad, "0.1", deps)
        extracted = work / "extracted"
        subprocess.run(["dpkg-deb", "-x", deb, extracted], check=True)
        self.assertEqual(pkg.inventory(extracted), rows)
        print(f"Synthetic package verified: {len(rows)} members, {len(files)} engine roles, {deps}", flush=True)
        if os.getenv("MILKUP_TEST_PRIVATE_TMPFS") == "1":
            self.check_private_mounts(extracted, pin)

    def check_private_mounts(self, extracted, pin):
        # Only use empty, dedicated tmpfs mounts in an ephemeral test container.
        for mount in (Path("/opt/milkup"), Path("/usr/share/milkup")):
            self.assertTrue(mount.is_mount() and not list(mount.iterdir()))
            self.assertIn(f" {mount} tmpfs ", Path("/proc/mounts").read_text())
        self.assertEqual(os.getuid(), 0)
        shutil.copytree(extracted / pkg.PREFIX, Path("/") / pkg.PREFIX, symlinks=True)
        marker = Path("/") / pkg.MARKER
        shutil.copyfile(extracted / pkg.MARKER, marker)
        app = extracted / pkg.APP
        subprocess.run([app], check=True, env=pkg.tools_env())
        for key in ("LD_LIBRARY_PATH", "WEBKIT_EXEC_PATH", "WEBKIT_DISABLE_SANDBOX_THIS_IS_DANGEROUS"):
            rejected = subprocess.run([app], env={**pkg.tools_env(), key: "/tmp"}, capture_output=True)
            self.assertNotEqual(rejected.returncode, 0)
            self.assertIn(b"Unsupported private runtime override", rejected.stderr)
        marker.write_text("0"*64 + "\n")
        self.assertIn(b"do not match", subprocess.run([app], capture_output=True).stderr)
        marker.write_text(pin + "\n")
        marker.chmod(0o666)
        self.assertIn(b"Insecure", subprocess.run([app], capture_output=True).stderr)
        print("Real procfs mappings of fixture ELFs verified; three overrides, wrong generation and writable marker refused.")


if __name__ == "__main__":
    unittest.main(verbosity=2)
