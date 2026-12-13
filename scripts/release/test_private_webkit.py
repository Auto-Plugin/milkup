"""Small synthetic ELF/deb tests. No engine build, package installation or PDF verdict."""
import io
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tarfile
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parent))
import private_webkit as pkg


class ContractTest(unittest.TestCase):
    def test_reject_historical_target(self):
        for invalid in ("0ac185ab" + "a"*32, "b5a94548", "g"*40):
            with self.assertRaises(ValueError):
                pkg.commit(invalid)
        self.assertEqual(pkg.commit("b"*40), "b"*40)

    def test_stale_inputs(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            pkg.write(root / "live-recheck.json", {"profile": "p", "utc": "2000-01-01T00:00:00+00:00",
                                                   "earliestDeadline": "2000-01-02T00:00:00+00:00"})
            with self.assertRaisesRegex(ValueError, "stale"):
                pkg.fresh(root, "p")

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
        self.assertIn("bubblewrap", deps)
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
