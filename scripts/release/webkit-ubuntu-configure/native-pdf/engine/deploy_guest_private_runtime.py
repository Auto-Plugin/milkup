"""Admit a same-run WebKit stage in a disposable, disconnected Ubuntu guest.

The input must be on the guest's dedicated read-only ISO. Product files, host
settings, stock library locations and global loader configuration are untouched.
"""
from pathlib import Path
import json
import os
import re
import shutil
import stat
import sys

from deploy_ephemeral_native_stage import GROUPS, root_dir, validate_stage
from stage_runtime_contract import PREFIX, PROCESSES, file_digest, require

MEDIA = Path("/mnt/milkqa-seed")
DEST = Path(PREFIX)
STAGE_NAME = "webkit-stage"
MANIFEST_NAME = "webkit-stage-manifest.json"


def read_manifest(path, expected):
    require(re.fullmatch(r"[a-f0-9]{64}", expected), "Signed job receipt SHA required")
    st = path.lstat()
    require(stat.S_ISREG(st.st_mode) and 1 <= st.st_size <= 16384,
            "Stage manifest is not a bounded regular file")
    require(file_digest(path) == expected, "Same-run stage manifest digest changed")
    manifest = json.loads(path.read_text())
    require(set(manifest) == {"mountPrefix", "entries", "restrictedToFixtureRunner",
                              "installedProduct", "nativePdfTested"} and
            manifest["restrictedToFixtureRunner"] is True and
            manifest["installedProduct"] is False and manifest["nativePdfTested"] is False,
            "Expected an unexecuted diagnostic stage")
    return manifest


def guest_guard():
    require(os.getuid() == 0 and os.geteuid() == 0 and os.uname().machine == "x86_64",
            "Only the disposable amd64 guest seeding step may stage the engine")
    require(Path("/sys/class/dmi/id/sys_vendor").read_text().strip() == "QEMU" and
            "Q35" in Path("/sys/class/dmi/id/product_name").read_text() and
            set(p.name for p in Path("/sys/class/net").iterdir()) == {"lo"},
            "Wrong virtual platform or a non-loopback network interface exists")
    release = dict(row.split("=", 1) for row in Path("/etc/os-release").read_text().splitlines()
                   if "=" in row)
    require(release.get("ID", "").strip('"') == "ubuntu" and
            release.get("VERSION_ID", "").strip('"') == "26.04",
            "Wrong disposable guest distribution")
    mounts = [line.split() for line in Path("/proc/mounts").read_text().splitlines()]
    iso = [row for row in mounts if row[1] == str(MEDIA)]
    require(len(iso) == 1 and iso[0][2] == "iso9660" and
            {"ro", "nodev", "nosuid", "noexec"} <= set(iso[0][3].split(",")),
            "Dedicated ISO9660 read-only input with nodev,nosuid,noexec is required")
    require(MEDIA.is_dir() and MEDIA.resolve() == MEDIA, "Invalid private ISO path")
    require(not any(k in os.environ for k in ("LD_PRELOAD", "LD_LIBRARY_PATH")),
            "Loader overrides are forbidden")


def copy_exact(stage, manifest, dest):
    files = validate_stage(stage, manifest)
    require(dest.is_absolute() and dest.resolve() == dest and not dest.exists(),
            "Fresh private runtime directory required")
    root_dir(dest.parent)
    dest.mkdir(mode=0o755)
    root_dir(dest)
    for rel in sorted(files):
        target = dest / rel
        parents = [p for p in target.parents if p != dest and p.is_relative_to(dest)]
        for parent in reversed(parents):
            parent.mkdir(mode=0o755, exist_ok=True)
            root_dir(parent)
        require(not target.exists() and not target.is_symlink(), "Unexpected prior runtime file")
        if rel in GROUPS["alias"]:
            target.symlink_to(files[rel]["symlink"])
            continue
        with (stage / rel).open("rb") as incoming, target.open("xb") as outgoing:
            shutil.copyfileobj(incoming, outgoing, 1024**2)
        target.chmod(0o555 if target.name in PROCESSES else 0o444)
    validate_stage(dest, manifest)
    for rel in files:
        obj = dest / rel
        st = obj.lstat()
        require(st.st_uid == 0 and (obj.is_symlink() or not st.st_mode & 0o222),
                "Copied runtime cannot be writable or assigned to the app account")
    return len(files)


def deploy(expected):
    guest_guard()
    manifest = read_manifest(MEDIA / MANIFEST_NAME, expected)
    stage = MEDIA / STAGE_NAME
    validate_stage(stage, manifest)
    root_dir(Path("/"))
    root_dir(Path("/opt"))
    for p in (Path("/opt/milkup"), Path("/opt/milkup/runtime-qa")):
        p.mkdir(mode=0o755, exist_ok=True)
        root_dir(p)
    members = copy_exact(stage, manifest, DEST)
    print("MILKUP_GUEST_PRIVATE_WEBKIT " + json.dumps({
        "scope": "same-run-private-engine-stage-only", "members": members,
        "manifestSha256": expected, "guestHasNic": False, "installedProduct": False,
        "nativePdfTested": False,
    }), flush=True)


if __name__ == "__main__":
    require(len(sys.argv) == 2, "Expected only the same-run manifest SHA")
    deploy(sys.argv[1])
