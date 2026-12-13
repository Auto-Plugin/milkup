"""Read-only Linux process evidence for a verified, installed schema 3 P7 candidate.

Run after private_webkit.py verify --installed. Read only hash-bound JSON from
the deliverable. Never import or execute its scripts, or signal a process.
"""
import argparse
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import re
import stat
import sys
import time


PREFIX = "/opt/milkup/runtime/webkitgtk-2.54.4"
LIB = PREFIX + "/lib/x86_64-linux-gnu"
APP = "/usr/bin/milkup-desktop"
LIBRARIES = {"webkit": "libwebkit2gtk-4.1.so.0", "jsc": "libjavascriptcoregtk-4.1.so.0"}
FIELDS = {"app": "appELFSHA256", "web": "webProcessELF", "webkit": "webKitDSO", "jsc": "javaScriptCoreDSO"}
OVERRIDES = {
    b"WEBKIT_EXEC_PATH", b"WEBKIT_INJECTED_BUNDLE_PATH", b"WEBKIT_EXTENSION_PATH",
    b"WEBKIT_DISABLE_SANDBOX_THIS_IS_DANGEROUS", b"WEBKIT_FORCE_SANDBOX", b"GCONV_PATH", b"GTK_PATH",
}


def require(condition, message):
    if not condition:
        raise ValueError(message)


def bound_json(path, digest):
    require(re.fullmatch("[0-9a-f]{64}", digest) and path.is_file() and not path.is_symlink(),
            "missing or invalid evidence file")
    data = path.read_bytes()
    require(hashlib.sha256(data).hexdigest() == digest, f"changed {path.name}")
    return json.loads(data)


def candidate(directory, manifest_sha, source):
    receipt = bound_json(directory / "manifest.json", manifest_sha)
    require(re.fullmatch("[0-9a-f]{40}", source) and not source.startswith("0ac185ab")
            and receipt["sourceSha"] == source and receipt["schema"] == 3
            and receipt["variant"] == "linux-deb-private" and receipt["architecture"] == "x86_64"
            and receipt["runtime"] == PREFIX, "wrong private candidate")
    payload = bound_json(directory / "payload.json", receipt["payloadSHA256"])
    pins = receipt["binding"]
    contract = bound_json(directory / "bound/contract.json", pins["contract.json"])
    identity = bound_json(directory / "bound/identity.json", pins["identity.json"])
    require(identity["contractSHA256"] == pins["contract.json"] and contract["appCommit"] == source
            and contract["variant"] == "joint" and contract["appPackageSHA256"] ==
            contract["runtimePackageSHA256"] == receipt["installer"]["sha256"]
            and contract["installSHA256"] == identity["installSHA256"] == receipt["installSHA256"],
            "wrong installation binding")
    expected = {}
    for role, field in FIELDS.items():
        path = APP
        if role != "app":
            member = receipt["roles"][role]
            relative = member["relative"]
            require(re.fullmatch("[A-Za-z0-9._+@/-]+", relative)
                    and all(part not in ("", ".", "..") for part in relative.split("/"))
                    and member["sha256"] == contract[field], f"invalid {role} role")
            path = PREFIX + "/" + relative
            if role == "web":
                require(PurePosixPath(path).name == "WebKitWebProcess", "unexpected WebProcess path")
            else:
                require(re.fullmatch(re.escape(LIB + "/" + LIBRARIES[role]) + r"(?:\.\d+)*", path),
                        f"unexpected {role} path")
        digest = payload[path.lstrip("/")]["sha256"]
        require(re.fullmatch("[0-9a-f]{64}", digest) and digest == contract[field] == identity[field],
                f"unbound {role} ELF")
        expected[role] = (path, digest)
    return expected


def stamp(st):
    return (os.major(st.st_dev), os.minor(st.st_dev), st.st_ino,
            st.st_size, st.st_mtime_ns, st.st_ctime_ns, st.st_mode, st.st_uid)


def installed(path, expected):
    """Hash each installed file once. Recheck its open-file identity across the read."""
    with Path(path).open("rb") as file:
        before = os.fstat(file.fileno())
        require(stat.S_ISREG(before.st_mode) and before.st_uid == 0 and not before.st_mode & 0o6022,
                "unprotected installed ELF")
        header = file.read(20)
        require(header[:7] == b"\x7fELF\x02\x01\x01" and header[16:18] in (b"\x02\x00", b"\x03\x00")
                and header[18:20] == b"\x3e\x00", "wrong ELF architecture")
        file.seek(0)
        require(hashlib.file_digest(file, "sha256").hexdigest() == expected, "installed ELF hash mismatch")
        require(stamp(os.fstat(file.fileno())) == stamp(before), "ELF changed during read")
    return stamp(before)


def file_record(path, digest, identity):
    major, minor, inode = identity[:3]
    return dict(path=path, sha256=digest, device=f"{major:x}:{minor:x}", inode=str(inode))


def process_stat(proc):
    # comm can contain both spaces and parentheses. Fields after it begin at state (3).
    data = (proc / "stat").read_bytes()
    fields = data.rsplit(b")", 1)[1].split()
    require(int(data.split(b" ", 1)[0]) == int(proc.name) and fields[0] not in (b"Z", b"X", b"x"),
            "process no longer live")
    return int(fields[1]), int(fields[19])


def descendants(procfs, owner, start):
    """Only traverse the requested owner's per-thread child lists."""
    queue = [(owner, None, start)]
    tree = {}
    while queue:
        pid, parent, oldest = queue.pop()
        require(pid > 0 and pid not in tree, "ambiguous process tree")
        proc = procfs / str(pid)
        ppid, birth = process_stat(proc)
        require((birth == start if parent is None else ppid == parent and birth >= oldest),
                "wrong process lifetime or parent")
        tree[pid] = (ppid, birth, os.readlink(proc / "exe"))
        for thread in (proc / "task").iterdir():
            for child in (thread / "children").read_bytes().split():
                queue.append((int(child), pid, birth))
    return tree


def mappings(lines, files, stamps):
    executable = set()
    for line in lines:
        fields = line.split(maxsplit=5)
        if len(fields) != 6:
            continue
        _, perms, _, device, inode, path = fields
        leaf = path.rsplit("/", 1)[-1]
        if leaf.startswith(("libwebkit2gtk-", "libwebkitgtk-")):
            role = "webkit"
        elif leaf.startswith("libjavascriptcoregtk-"):
            role = "jsc"
        else:
            continue
        found = (*[int(s, 16) for s in device.split(":")], int(inode))
        require(path == files[role][0] and found == stamps[role][:3], "mixed or replaced library")
        if "x" in perms:
            require(perms == "r-xp", "unexpected executable permissions")
            executable.add(role)
    require(executable == set(LIBRARIES), "missing executable library mappings")
    return {role: file_record(*files[role], stamps[role]) for role in LIBRARIES}


def sample(proc, birth, role, files, stamps, uid, ui_namespace=None):
    status = dict(row.split(":", 1) for row in (proc / "status").read_text().splitlines() if ":" in row)
    require(proc.stat().st_uid == uid and list(map(int, status["Uid"].split())) == [uid] * 4,
            "different process owner")
    for setting in (proc / "environ").read_bytes().split(b"\0"):
        name = setting.partition(b"=")[0]
        require(not name.startswith((b"LD_", b"DYLD_")) and name not in OVERRIDES,
                "loader or sandbox override")
    namespace = os.readlink(proc / "ns/mnt")
    require(re.fullmatch(r"mnt:\[\d+\]", namespace), "invalid mount namespace")
    expected = files[role][0]
    require(os.readlink(proc / "exe") == expected and stamp((proc / "exe").stat()) == stamps[role],
            "wrong executable path or inode")
    for key in (role, *LIBRARIES):
        inside = proc / "root" / files[key][0].lstrip("/")
        require(stamp(inside.stat()) == stamps[key], "different file in process namespace")
    maps = mappings((proc / "maps").read_text(errors="surrogateescape").splitlines(), files, stamps)
    result = dict(pid=int(proc.name), start=birth, exe=expected, mountNamespace=namespace, maps=maps,
                  **file_record(*files[role], stamps[role]))
    if role == "web":
        require(namespace != ui_namespace and status["Seccomp"].strip() == "2"
                and status["NoNewPrivs"].strip() == "1", "missing WebProcess sandbox")
        result.update(seccomp=2, noNewPrivs=1)
    return result


def observe(procfs, owner, start, files, uid):
    require(uid != 0 and owner > 0 and start > 0, "ordinary user and live UI identity required")
    tree = descendants(procfs, owner, start)
    require(tree[owner][2] == APP, "wrong UI path")
    web = sorted(pid for pid, (_, _, exe) in tree.items()
                 if PurePosixPath(exe).name.startswith("WebKitWebProcess"))
    require(web, "no WebKitWebProcess descendant")
    stamps = {key: installed(*data) for key, data in files.items()}
    ui = sample(procfs / str(owner), start, "app", files, stamps, uid)
    renderers = [sample(procfs / str(pid), tree[pid][1], "web", files, stamps, uid,
                        ui["mountNamespace"]) for pid in web]
    for key, (path, _) in files.items():
        require(stamp(Path(path).lstat()) == stamps[key], "installed ELF replaced")
    require(descendants(procfs, owner, start) == tree, "process tree changed while sampling")
    return dict(owner=ui, webProcesses=renderers, observedNs=str(time.time_ns()),
                bootId=(procfs / "sys/kernel/random/boot_id").read_text().strip(), nativePdfTested=False)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--directory", type=Path, required=True)
    parser.add_argument("--manifest-sha", required=True)
    parser.add_argument("--sha", required=True)
    parser.add_argument("--owner", type=int, required=True)
    parser.add_argument("--start", type=int, required=True)
    args = parser.parse_args()
    require(sys.platform == "linux" and os.getuid() == os.geteuid() != 0, "ordinary Linux user required")
    files = candidate(args.directory, args.manifest_sha, args.sha)
    result = observe(Path("/proc"), args.owner, args.start, files, os.getuid())
    result.update(manifestSHA256=args.manifest_sha, sourceSha=args.sha)
    print(json.dumps(result, sort_keys=True))


if __name__ == "__main__":
    main()
