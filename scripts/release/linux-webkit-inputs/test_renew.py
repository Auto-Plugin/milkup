"""Offline boundary tests. No publisher, VM, Linux runtime or SDK cache is needed."""
from datetime import datetime, timedelta, timezone
from pathlib import Path
from email.utils import parsedate_to_datetime
from unittest.mock import Mock
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parent))
import renew


class Coverage(unittest.TestCase):
    def setUp(self):
        self.early = datetime(2026, 1, 1, tzinfo=timezone.utc)
        self.later = self.early + timedelta(hours=2)
        self.pkg = dict(freshSignedCount=909, cacheCount=909, missingPriorIdentities=0,
                        exactSignedPerRole=dict(sdk=839, guest=243, qemu=113, compiler=6),
                        deadline=self.later.isoformat())
        self.sources = {
            "ubuntuStock": dict(installedVersionSigned=True, deadline=self.later.isoformat()),
            "debianLegacy": dict(oldTarSigned=True, deadline=self.early.isoformat()),
        }
        self.seat = {key: dict(checked=n, exactSigned=n, missing=[])
                     for key, (n, _) in renew.SUPPORT.items()}

    def valid(self, when=None):
        return renew.valid_until(self.pkg, self.sources, self.seat,
                                 when or self.early - timedelta(microseconds=1))

    def test_shortest_window_and_exclusive_expiry(self):
        self.assertEqual(self.valid(), self.early.isoformat())
        for when in (self.early, self.later):
            with self.assertRaisesRegex(ValueError, "expired"):
                self.valid(when)

    def test_ubuntu_can_expire_first(self):
        self.sources["debianLegacy"]["deadline"] = self.later.isoformat()
        self.pkg["deadline"] = self.early.isoformat()
        self.assertEqual(self.valid(), self.early.isoformat())

    def test_each_role_is_required_even_with_full_total(self):
        roles = self.pkg["exactSignedPerRole"]
        for name in roles:
            with self.subTest(role=name):
                roles[name] -= 1
                with self.assertRaisesRegex(ValueError, "build package coverage"):
                    self.valid()
                roles[name] += 1

    def test_stock_and_debian_provenance_both_required(self):
        for source, key in (("ubuntuStock", "installedVersionSigned"), ("debianLegacy", "oldTarSigned")):
            self.sources[source][key] = False
            with self.assertRaisesRegex(ValueError, "source identities"):
                self.valid()
            self.sources[source][key] = True

    def test_support_and_optional_font_are_separate(self):
        for rows in self.seat.values():
            rows["exactSigned"] -= 1
            with self.assertRaisesRegex(ValueError, "coverage"):
                self.valid()
            rows["exactSigned"] += 1
            rows["missing"].append("font")
            with self.assertRaisesRegex(ValueError, "coverage"):
                self.valid()
            rows["missing"].clear()


class NativeWindow(unittest.TestCase):
    def setUp(self):
        self.ubuntu = {"resolute-updates": {"Date": "Sun, 13 Dec 2026 02:11:22 UTC"}}
        self.debian = dict(Origin="Debian", Label="Debian-Security", Suite="stable-security",
                           Codename="trixie-security", Date="Sat, 12 Dec 2026 15:52:40 UTC")
        self.sdk = Mock(SECURITY_KEYS={"12.asc": "a", "13.asc": "b"})
        self.sdk.verified_inrelease.return_value = self.debian

    def check(self):
        return renew.signed_releases(self.sdk, self.ubuntu, Path("debian"))

    def test_original_signature_and_freshness_checks_precede_joint_window(self):
        releases = self.check()
        self.sdk.verified_inrelease.assert_called_once_with(
            Path("debian/trixie-security.InRelease"),
            {Path("debian/12.asc"): "a", Path("debian/13.asc"): "b"}, "debian-security")
        self.sdk.m.dates.assert_called_once_with(self.debian)
        self.assertEqual(set(self.ubuntu), {"resolute-updates"})
        deadlines = {k: parsedate_to_datetime(r["Date"]) + timedelta(days=2) for k, r in releases.items()}
        self.assertEqual(min(deadlines.values()).isoformat(), "2026-12-14T15:52:40+00:00")
        self.assertLess(deadlines["trixie-security"], deadlines["resolute-updates"])

    def test_no_ubuntu_only_fallback_on_invalid_debian(self):
        self.sdk.verified_inrelease.side_effect = ValueError("bad signature")
        with self.assertRaisesRegex(ValueError, "bad signature"):
            self.check()
        self.sdk.verified_inrelease.side_effect = None
        self.sdk.m.dates.side_effect = ValueError("stale")
        with self.assertRaisesRegex(ValueError, "stale"):
            self.check()

    def test_reject_single_key_and_wrong_suite(self):
        self.debian["Suite"] = "testing-security"
        with self.assertRaisesRegex(ValueError, "suite"):
            self.check()
        self.sdk.SECURITY_KEYS["13.asc"] = "a"
        with self.assertRaisesRegex(ValueError, "two distinct"):
            self.check()

    def test_recheck_digest_propagates_through_native_worker(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            manifest = {"files": {}}

            def fixture(name, code):
                path = root / "inputs" / name
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_bytes(code.encode())
                manifest["files"][name] = dict(bytes=path.stat().st_size, sha256=renew.sha(path))
                return path

            check = fixture("stock/recheck-inputs.py", """profile=entry.check()
if True:
    for suite,release in releases.items():
        pass
    result=dict(utc=datetime.now(timezone.utc).isoformat(),profile=entry.PROFILE,
                earliestDeadline=min(deadlines).isoformat())
""")
            native = fixture("stock/pdf-build-2544-ubuntu/native-full.py", f"PIN = '{renew.sha(check)}'")
            worker = fixture("joint_worker.py", f"APP = '{renew.PREVIOUS}'\nNATIVE = '{renew.sha(native)}'")
            changes = {"native": renew.sha(native)}
            cutoff = "2026-12-14T15:52:40+00:00"
            renew.bind_worker(root, manifest, changes, "a" * 40, cutoff)
            self.assertIn("in signed_releases(sdk, releases", check.read_text())
            self.assertIn(f"min(deadlines).isoformat() != '{cutoff}'", check.read_text())
            self.assertIn(renew.sha(check), native.read_text())
            self.assertIn(renew.sha(native), worker.read_text())
            self.assertIn("a" * 40, worker.read_text())
            for name, record in manifest["files"].items():
                path = root / "inputs" / name
                self.assertEqual(record, dict(bytes=path.stat().st_size, sha256=renew.sha(path)))


class PackageIdentity(unittest.TestCase):
    def setUp(self):
        self.row = dict(Package="a", Version="1:0", Architecture="all", Filename="pool/a.deb",
                        Size=1, SHA256="a" * 64, suite="resolute-security", component="main")
        self.origins = {renew.package_spec(self.row): [("resolute-updates", "main")]}

    def test_allow_exact_bytes_in_new_signed_index(self):
        rows, missing = renew.support_selection([self.row], self.origins)
        self.assertEqual(missing, [])
        self.assertEqual(rows, [{**self.row, "suite": "resolute-updates"}])

    def test_prefer_original_if_still_signed(self):
        self.origins[renew.package_spec(self.row)].append(("resolute-security", "main"))
        self.assertEqual(renew.support_selection([self.row], self.origins), ([self.row], []))

    def test_same_name_is_insufficient(self):
        for key in ("Package", "Version", "Architecture", "Filename", "Size", "SHA256"):
            with self.subTest(field=key):
                bad = {**self.row, key: 2 if key == "Size" else "x"}
                self.assertEqual(renew.support_selection([bad], self.origins), ([], [bad]))

    def test_distinct_copy_and_content_pin(self):
        with tempfile.TemporaryDirectory() as td:
            src, dst = Path(td) / "input", Path(td) / "new/copy"
            src.write_bytes(b"reviewed")
            renew.copy(src, dst)
            renew.checked(dst, renew.sha(src))
            with self.assertRaises(FileExistsError):
                renew.copy(src, dst)
            dst.write_bytes(b"modified")
            self.assertEqual(src.read_bytes(), b"reviewed")
            with self.assertRaisesRegex(ValueError, "changed input"):
                renew.checked(dst, renew.sha(src))

    def test_unique_target_binding(self):
        self.assertEqual(renew.substitute(b"APP = 'abc'", "abc", "def"), b"APP = 'def'")
        for data in (b"abc abc", b"absent"):
            with self.assertRaisesRegex(ValueError, "bindings"):
                renew.substitute(data, "abc", "def")


if __name__ == "__main__":
    unittest.main()
