"""Extract pinned Ubuntu tool archives, verify actual loader paths, never install."""
from pathlib import Path
import hashlib
import importlib.util
import json
import os
import re
import subprocess
import tarfile

HERE=Path(__file__).resolve().parent
LOCK="e8a12cf9b3771fbf86ecb26bc939fe82a131bc4725411deb4b42cb76d5e6cd8e"
REFERENCE = HERE.parent / "engine-stage/hosted-same-run-draft/authenticated_sdk_unpack_reference.py"
TOOLS = ("qemu-system-x86_64", "qemu-img", "xorriso")
MAP = re.compile(r"\s*(?:(\S+) => )?(/\S+)\s+\(0x[0-9a-f]+\)\s*")

def digest(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream,"sha256").hexdigest()


def external(argv, env, timeout=20):
    return subprocess.run(argv, env=env, text=True, stdout=subprocess.PIPE,
                          stderr=subprocess.PIPE, check=True, timeout=timeout).stdout


def safe_mapping(output, root):
    paths = {}
    for line in output.splitlines():
        if re.fullmatch(r"\s*linux-vdso\.so\.1\s+\(0x[0-9a-f]+\)\s*", line):
            continue
        m = MAP.fullmatch(line)
        assert m, f"Missing or unexpected mapped tool library: {line}"
        lexical = Path(m[2])
        physical = lexical.resolve(strict=True)
        assert lexical.is_absolute() and physical.is_relative_to(root) and physical.is_file(), line
        key = m[1] or lexical.name
        assert key not in paths or (paths[key] == str(physical.relative_to(root)))
        paths[key] = str(physical.relative_to(root))
    assert len(paths) >= 2
    return paths


def materialize(archive_root, plan, receipt, out, *, unpacker=None):
    assert os.geteuid() > 0
    assert digest(plan) == LOCK
    assert json.loads(receipt.read_text()) == {
        "scope": "verified-archives-only-no-host-tool-install", "packages": 113,
        "archiveBytes": 48014116, "lockSha256": LOCK,
    }
    assert out.resolve()==out and archive_root.resolve()==archive_root and archive_root.is_dir()
    out.mkdir(mode=0o700)
    root = out / "root"
    root.mkdir(mode=0o700)
    if unpacker is None:
        spec = importlib.util.spec_from_file_location("milk_authenticated_unpack", REFERENCE)
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        unpacker=module.unpack
    rows = json.loads(plan.read_text())["packages"]
    total = 0
    env = {"PATH": "/usr/bin:/bin", "LC_ALL": "C", "HOME": str(out)}
    for r in rows:
        path = archive_root / Path(r["relativePool"]).name
        assert path.is_file() and not path.is_symlink() and path.stat().st_size == r["bytes"]
        assert digest(path) == r["sha256"]
        package, version, arch = external(
            ["/usr/bin/dpkg-deb", "--show", "--showformat=${Package}\t${Version}\t${Architecture}", path], env
        ).split("\t")
        assert [package, version, arch] == [r[k] for k in ("package","version","architecture")]
        process = subprocess.Popen(["/usr/bin/dpkg-deb", "--fsys-tarfile", path],
                                   env=env, stdout=subprocess.PIPE)
        try:
            with tarfile.open(fileobj=process.stdout, mode="r|") as archive:
                n, _, _ = unpacker(archive, root, 512*1024**2 - total)
            assert process.wait(timeout=20) == 0
        finally:
            if process.poll() is None:
                process.kill()
                process.wait(timeout=5)
        total += n
    lib = root / "usr/lib/x86_64-linux-gnu"
    loader = lib / "ld-linux-x86-64.so.2"
    assert loader.is_file() and loader.resolve().is_relative_to(root)
    reports = {}
    for name in TOOLS:
        executable = root / "usr/bin" / name
        assert executable.is_file() and executable.resolve().is_relative_to(root)
        cli = [loader, "--inhibit-cache", "--library-path", lib]
        maps = safe_mapping(external([*cli, "--list", executable], env), root)
        version = external([*cli, executable, "--version"], env).splitlines()[0]
        assert 1 <= len(version) <= 170
        reports[name] = {"sha256": digest(executable), "mapCount": len(maps), "version": version}
    bios = root/"usr/share/seabios/bios-256k.bin"
    assert bios.is_file() and bios.stat().st_size == 262144 and bios.resolve().is_relative_to(root)
    result={"scope":"extracted-runner-tools-not-installed","lockSha256":LOCK,
            "tools":reports,"biosSha256":digest(bios),"extractedBytes":total}
    (out/"tool-loader-evidence.json").write_text(json.dumps(result,indent=2)+"\n")
    return root,result


def main():
    _, result=materialize(HERE/"ubuntu-qemu-verified-archives",HERE/"ubuntu-qemu-tool-signed-plan.json",
                          HERE/"ubuntu-qemu-verified-archives.json",HERE/"ubuntu-qemu-extracted")
    print(json.dumps(result),flush=True)


if __name__ == "__main__":
    main()
