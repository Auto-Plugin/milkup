"""Assemble a single private WebKitGTK deb and bind it to the original PDF gates.

Only the build subcommand invokes the desktop build. No command installs software.
The private contract intentionally differs from the system-WebKit schema 1 deb.
"""
import argparse
import ast
from datetime import datetime, timezone
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import platform
import re
import shlex
import shutil
import stat
import subprocess
import sys
import tarfile
import tempfile
import zipfile

ROOT = Path(__file__).resolve().parents[2]
PREFIX = "opt/milkup/runtime/webkitgtk-2.54.4"
LIB = PREFIX + "/lib/x86_64-linux-gnu"
APP = "usr/bin/milkup-desktop"
MARKER = "usr/share/milkup/private-webkit-install.sha256"
SONAMES = {"webkit": "libwebkit2gtk-4.1.so.0", "jsc": "libjavascriptcoregtk-4.1.so.0"}
# The sandbox helpers, GLES dispatcher and GStreamer elements are loaded at
# runtime. The ELF dependencies alone do not bring them into a clean desktop.
RUNTIME_DEPENDENCIES = (
    "bubblewrap", "xdg-dbus-proxy", "libgles2",
    "gstreamer1.0-plugins-base", "gstreamer1.0-plugins-good",
)
HELPERS = {"web": "WebKitWebProcess", "network": "WebKitNetworkProcess",
           "gpu": "WebKitGPUProcess", "bundle": "libwebkit2gtkinjectedbundle.so",
           "pc": "webkit2gtk-4.1.pc", "typelib": "WebKit2-4.1.typelib"}
UPSTREAM = "de57254e61b024d60f2a17455c7bcee50722a118f2b623afa0ad42ad1d2c0b6d"
UPSTREAM_SIGNER = "5AA3BC334FD7E3369E7C77B291C559DBE4C9123B"
JOINT = "71af304aca6f2097821190d865fc5ad09fe912f6d9579fc9c6a2bcbd3b6d3cb4"
ARCHIVE = "webkitgtk-2544-ime-pdf-private-install.zip"
RUNTIME_LOCK = ROOT / "release/webkitgtk-2.54.4.json"
PINS = {
    ARCHIVE: JOINT,
    "series/manifest.json": "c01bfd0921e1cfa0fd5e6cf3a61abb5e3b1cc9207b508576575ffa6219e2eb9c",
    "bind-nine.py": "8868cb9b1e9926a2e260c659cbd05b9179d068a151260b3401c24aacec180182",
    "joint.py": "292b7b8b27ccde243a5165788ca3b342481aaa26ad22f5fb18b96e647c0bd844",
    "nine-original/contract.json": "ddbc141de6af2a517c8979f4305fe02fe8cc91d3a921c188aec69fd27696e48d",
    "nine-original/admission.py": "8cc0c1ce02a9d8429c7480bc6d6dc48267015c5ac113bb4692e0894ebfc295fa",
    "nine-original/evaluate.py": "20f340e84b2f64ce27264327e98274ebe6ace7b4dc63a2657f9e73b408c14959",
}
PROOF = {"sdk-bootstrap.json", "compiler21-signed.json", "live-recheck.json",
         "target-inputs.json", "joint-source.json", "actual-cmake-stream-summary.json",
         "trace-receipt.json", "engine-build.log", "private-install.log", "install.json"}
GIB = 1024**3
# Canonical JSON of the two frozen tables in PINS["nine-original/contract.json"]
# and the ordered (name, SHA-256) pairs in JOINT's series/manifest.json. Verify
# this pin both against the original inputs and in the standalone deliverable.
GATES_SHA256 = "e006fa85ab01bfb2cd73af19e1093b9a08e21764692884984af8b2def3ec79f0"
# Output of admission_template(), before inserting a candidate-specific contract digest.
ADMISSION_SHA256 = "3029156cf43c7c5fab5efb332ea8e3a89d84bee76da225c547bb51710781eae8"


def need(value, message):
    if not value:
        raise ValueError(message)


def read(path):
    return json.loads(path.read_bytes())


def write(path, value):
    with path.open("xb") as stream:
        stream.write(canonical_json(value))


def canonical_json(value):
    return (json.dumps(value, sort_keys=True, indent=2) + "\n").encode()


def digest(path, algorithm="sha256"):
    need(not path.is_symlink() and path.is_file(), f"expected regular file {path.name}")
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, algorithm).hexdigest()


def check(path, expected):
    need(digest(path) == expected, f"wrong SHA-256 for {path.name}")


def safe(name):
    need(re.fullmatch(r"[A-Za-z0-9._+@/-]+", name)
         and all(x not in ("", ".", "..") for x in name.split("/")), "unsafe member")
    return name


def check_gates(contract):
    gates = {key: contract.get(key) for key in ("fixtureTemplates", "frozenChecks", "patches")}
    data = json.dumps(gates, sort_keys=True, separators=(",", ":")).encode()
    need(hashlib.sha256(data).hexdigest() == GATES_SHA256, "changed or missing frozen PDF gates")


def checked_bytes(path, expected):
    need(path.is_file() and not path.is_symlink(), f"expected regular file {path.name}")
    data = path.read_bytes()
    need(hashlib.sha256(data).hexdigest() == expected, f"wrong SHA-256 for {path.name}")
    return data


def checked_json(path, expected):
    # Parse exactly the bytes that were hashed, including the external manifest pin.
    return json.loads(checked_bytes(path, expected))


def check_admission(script, contract_sha):
    # Only the candidate contract digest varies in the binder's Linux output.
    # Preserve all other bytes, including the live and offline sandbox checks.
    token = contract_sha.encode("ascii")
    need(script.count(token) == 1, "missing or duplicate admission contract")
    original = PINS["nine-original/contract.json"].encode("ascii")
    normalized = script.replace(token, original, 1)
    need(hashlib.sha256(normalized).hexdigest() == ADMISSION_SHA256, "changed admission template")


def admission_template(engine):
    """Reproduce the pinned binder's normalized output without running its code."""
    binder = checked_bytes(engine / "bind-nine.py", PINS["bind-nine.py"])
    source = checked_bytes(engine / "nine-original/admission.py", PINS["nine-original/admission.py"]).decode()
    # Statement positions refer only to the byte-pinned bind-nine.py. Retain
    # the parent digest at line 92 and read the three edits as AST literals.
    values = {n.lineno: n.value for n in ast.walk(ast.parse(binder)) if isinstance(n, ast.Assign)}
    start = source.index("def build(path,expected):")
    end = source.index("def source(", start)
    source = source[:start] + values[94].left.right.value + source[end:]
    for line, prefix in ((104, values[106].args[1].left.value), (114, values[116].value + "\n")):
        marker = values[line].value
        need(source.count(marker) == 1, "ambiguous admission marker")
        source = source.replace(marker, prefix + marker, 1)
    data = source.encode()
    check_admission(data, PINS["nine-original/contract.json"])
    return data


def independent_source(engine, dest):
    # Never import arbitrary Python or bytecode from a supplied build tree.
    def copy(name, expected):
        file = dest / safe(name)
        file.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(engine / name, file)
        check(file, expected)

    for name, pin in PINS.items():
        copy(name, pin)
    admission_template(dest)
    contract = read(dest / "nine-original/contract.json")
    for name, pin in contract["fixtureTemplates"].items():
        copy("nine-original/fixtures/" + safe(name), pin)
    with zipfile.ZipFile(dest / ARCHIVE) as archive:
        joint = json.loads(archive.read("series/manifest.json"))
        rows = joint["stages"]
        need(joint["archiveSHA256"] == UPSTREAM and len(rows) == 13
             and rows[:6] == read(dest / "series/manifest.json")["stages"], "joint source")
        for i, row in enumerate(rows):
            name = "series/" + safe(row["name"])
            need(hashlib.sha256(archive.read(name)).hexdigest() == row["sha256"], "patch bytes")
            if i < 6:
                copy(name, row["sha256"])
    order = [[row["name"], row["sha256"]] for row in rows]
    check_gates({**contract, "patches": order})
    return order


def commit(value):
    need(re.fullmatch("[a-f0-9]{40}", value) and not value.startswith("0ac185ab"),
         "final application commit required")
    return value


def receipt_time(value):
    need(isinstance(value, str), "missing engine timestamp")
    stamp = datetime.fromisoformat(value)
    need(stamp.utcoffset() is not None, "engine timestamp lacks a timezone")
    return stamp


def verify_upstream(engine):
    base = engine / "upstream"
    archive = base / "webkitgtk-2.54.4.tar.xz"
    signature = base / (archive.name + ".asc")
    key = base / "aperez-ubuntu.asc"
    check(archive, UPSTREAM)
    check(signature, "908f8d515852d58572d61508a4fdaaef0e8653d84204dfa2cf574a6174f61c15")
    check(key, "2d7efd335c9d7abf4a5c698d9b06619bab9976812660664f8bc449f70ce823c6")
    with tempfile.TemporaryDirectory() as home:
        ring = Path(home) / "upstream.gpg"
        gpg = ["gpg", "--batch", "--no-options", "--homedir", home, "--no-auto-key-retrieve",
               "--no-autostart", "--no-default-keyring"]
        subprocess.run([*gpg, "--dearmor", "--output", ring, key], check=True, env=tools_env())
        raw = subprocess.check_output([*gpg, "--keyring", ring, "--status-fd", "1", "--verify",
                                       signature, archive], text=True, env=tools_env())
    events = [line.split()[1:] for line in raw.splitlines() if line.startswith("[GNUPG:] ")]
    need([e[-1] for e in events if e[0] == "VALIDSIG"] == [UPSTREAM_SIGNER]
         and not {e[0] for e in events} & {"BADSIG", "ERRSIG", "EXPKEYSIG", "EXPSIG", "REVKEYSIG",
                                           "SIGEXPIRED", "KEYEXPIRED", "FAILURE", "NO_PUBKEY"},
         "unverified WebKit source")


def tree_digest(rows):
    return hashlib.sha256(json.dumps(rows, sort_keys=True, separators=(",", ":")).encode()).hexdigest()


def deployment(compiled, parent, rows, lock):
    """Describe the installable copy while preserving the original compile record and times."""
    files = {}
    for key, role in compiled["files"].items():
        name = PREFIX + "/" + safe(role["relative"])
        files[key] = {**role, "sha256": rows[name]["sha256"]}
    return {**compiled, "files": files,
            "deployment": {"compiledInstallSHA256": parent, "stripSHA256": lock["stripSHA256"],
                           "workerPinsSHA256": lock["workerPinsSHA256"], "runtimeTreeSHA256": tree_digest(rows)}}


def compiled_install(proof, pins):
    """Check the original worker timeline against its own signed metadata."""
    install = checked_json(proof / "install.json", pins["install.json"])
    live = checked_json(proof / "live-recheck.json", install["sdk"])
    target = checked_json(proof / "target-inputs.json", install["target"])
    need(live["profile"] == pins["sdkProfile"] and target["sdkRecheck"] == install["sdk"]
         and target["source"] == install["source"] == UPSTREAM and target["signedBy"] == UPSTREAM_SIGNER
         and target["deadline"] == live["earliestDeadline"], "mismatched engine receipts")
    completed = receipt_time(install.get("completedUtc"))
    need(receipt_time(live.get("utc")) <= receipt_time(target.get("utc"))
         <= completed <= datetime.now(timezone.utc) and completed < receipt_time(live.get("earliestDeadline")),
         "stale or out-of-order engine receipts")
    return install


def read_compile_proof(inputs, proof, pins, order):
    check(inputs / "install_manifest.txt", pins["install_manifest.txt"])
    artifacts = checked_json(inputs / "artifacts.json", pins["artifacts.json"])
    need(set(artifacts) == {"joint-runtime.tar.gz", "compile-proof.zip"}, "incomplete artifacts")
    record = artifacts["compile-proof.zip"]
    need(0 < (inputs / "compile-proof.zip").stat().st_size == record["bytes"] <= GIB, "artifact size")
    check(inputs / "compile-proof.zip", record["sha256"])
    proof.mkdir()
    with zipfile.ZipFile(inputs / "compile-proof.zip") as archive:
        need(set(archive.namelist()) == PROOF and len(archive.infolist()) == len(PROOF)
             and sum(i.file_size for i in archive.infolist()) <= 64 * 1024**2, "compile proof")
        for item in archive.infolist():
            need(0 < item.file_size <= 32 * 1024**2, "invalid proof member")
            (proof / item.filename).write_bytes(archive.read(item))
    install = compiled_install(proof, pins)
    joint = read(proof / "joint-source.json")
    need(install["variant"] == "joint" and install["prefix"] == "/" + PREFIX
         and install["source"] == UPSTREAM and joint["zip"] == JOINT and joint["order"] == order
         and install["patches"] == [h for _, h in order], "wrong joint engine")
    for field, name in (("trace", "trace-receipt.json"), ("log", "engine-build.log"),
                        ("install", "private-install.log")):
        check(proof / name, install[field])
    trace = read(proof / "trace-receipt.json")
    need(trace["complete"] is True and trace["eof"] and trace["events"] > 0
         and trace["unknownEventsDiscarded"] == trace["exitCode"] == 0
         and trace["sst"] == install["target"] and trace["generated"]["CMakeCache.txt"] == install["cache"],
         "incomplete CMake trace")
    check(proof / "actual-cmake-stream-summary.json", trace["sha256"])
    return install


def runtime_release(inputs):
    """Only a reviewed engine release may outlive its original build window."""
    lock = read(RUNTIME_LOCK)
    need(lock["format"] == "milkup-webkitgtk-release-v1"
         and re.fullmatch("[0-9a-f]{64}", lock["runtimeSHA256"] or ""), "unreviewed runtime")
    release = checked_json(inputs / "runtime.json", lock["runtimeSHA256"])
    files = release["files"]
    need(release["format"] == lock["format"] and release["workerPinsSHA256"] == lock["workerPinsSHA256"]
         and release["stripSHA256"] == lock["stripSHA256"] and release["source"] == UPSTREAM
         and release["joint"] == JOINT and len(release["elf"]) == 9 and set(files) == {
             "worker-pins.json", "progress.json", "install_manifest.txt", "artifacts.json",
             "compile-proof.zip", "runtime-files.json", "install.json", "release-runtime.tar.gz"},
         "unexpected runtime generation")
    for name, sha in files.items():
        check(inputs / name, sha)
    worker = checked_json(inputs / "worker-pins.json", lock["workerPinsSHA256"])
    progress = checked_json(inputs / "progress.json", worker["progress.json"])
    need(progress["targetApplication"] == commit(worker["sourceSha"]) and progress["joint"] == JOINT
         and progress["exitCode"] == 0 and progress["failure"] is None
         and progress["stages"]["install.json"]["sha256"] == worker["install.json"],
         "unbound engine build")
    return lock, release, worker


def package_admission(sdk, receipt_sha, replay_sha):
    """Verify the independent, current package SDK. Never replace the engine's build SDK."""
    receipt = checked_json(sdk / "receipt.json", receipt_sha)
    manifest = checked_json(sdk / "candidate/input-manifest.json", receipt["candidate"]["manifest"])
    live = checked_json(sdk / "linux-replay/live-recheck.json", replay_sha)
    need(receipt["targetApplication"] == manifest["targetApplication"]
         and receipt["upstream"]["sha256"] == manifest["source"] == UPSTREAM
         and receipt["upstream"]["signer"] == UPSTREAM_SIGNER and receipt["upstream"]["version"] == "2.54.4"
         and manifest["joint"] == receipt["joint"] == JOINT
         and manifest["profile"] == live["profile"] == receipt["candidate"]["profile"]
         and receipt["validBefore"] == live["earliestDeadline"] == manifest["deadline"]
         and live["signedSDKIdentities"] == 839 and live["supplementalCompilerPayloads"] == 6
         and receipt_time(receipt["checked"]) <= receipt_time(live["utc"])
         <= datetime.now(timezone.utc) < receipt_time(receipt["validBefore"]), "stale or inconsistent packaging SDK")
    check(sdk / "candidate/inputs/packet/profile.json", manifest["profile"])
    for name, sha in receipt["checks"].items():
        check(sdk / safe(name), sha)
    sys.path.insert(0, str(ROOT / "scripts/release/linux-webkit-inputs"))
    try:
        from compare_replay import compare
        need(compare(sdk, receipt_sha, manifest["targetApplication"])["currentlyFresh"], "expired Linux replay")
    finally:
        sys.path.pop(0)
    return {"receipt": receipt_sha, "recheck": replay_sha, "profile": live["profile"],
            "verified": live["utc"], "validBefore": live["earliestDeadline"]}


def application_pins(inputs, sha, packaging):
    lock, release, worker = runtime_release(inputs)
    return release_pins(sha, lock["runtimeSHA256"], release, worker, packaging)


def release_pins(sha, runtime_sha, release, worker, packaging):
    names = ("install.json", "install_manifest.txt", "progress.json", "artifacts.json")
    need(all(re.fullmatch("[a-f0-9]{64}", release["files"].get(n, "")) for n in names),
         "missing or invalid runtime file pins")
    return {"sourceSha": commit(sha), "sdkProfile": worker["sdkProfile"],
            "runtimeSHA256": runtime_sha, "packaging": packaging,
            **{name: release["files"][name] for name in names}}


def fresh(proof, pins):
    install = compiled_install(proof, pins)
    admission = pins["packaging"]
    need(receipt_time(admission["verified"]) <= datetime.now(timezone.utc) < receipt_time(admission["validBefore"]),
         "stale packaging receipt")
    return install


def verify_engine_identity(receipt, rows):
    """Check an installed package without needing the build cache or a live network."""
    deployment_info = receipt["deployment"]
    worker = receipt["engineBuild"]
    commit(worker["sourceSha"])
    need(set(worker) == {"sourceSha", "sdkProfile", "install.json", "install_manifest.txt",
                         "artifacts.json", "progress.json"} and all(
             re.fullmatch("[a-f0-9]{64}", value) for key, value in worker.items() if key != "sourceSha"),
         "invalid build pins")
    # Worker exports canonical JSON with no trailing newline.
    encoded = json.dumps(worker, indent=2, sort_keys=True).encode("ascii")
    need(hashlib.sha256(encoded).hexdigest() == deployment_info["workerPinsSHA256"]
         and worker["install.json"] == deployment_info["compiledInstallSHA256"]
         and re.fullmatch("[a-f0-9]{64}", receipt["runtimeSHA256"])
         and re.fullmatch("[a-f0-9]{64}", deployment_info["stripSHA256"]),
         "wrong engine provenance")
    runtime = {k: v for k, v in rows.items() if k.startswith(PREFIX + "/")}
    need(tree_digest(runtime) == deployment_info["runtimeTreeSHA256"], "unexpected runtime tree")
    release = receipt["runtimeRelease"]
    need(hashlib.sha256(canonical_json(release)).hexdigest() == receipt["runtimeSHA256"]
         and release["files"]["install.json"] == receipt["installSHA256"]
         and release["files"]["runtime-files.json"] == hashlib.sha256(canonical_json(runtime)).hexdigest()
         and release["workerPinsSHA256"] == deployment_info["workerPinsSHA256"]
         and release["stripSHA256"] == deployment_info["stripSHA256"]
         and release["source"] == UPSTREAM and release["joint"] == JOINT, "wrong runtime release")
    packaging = receipt["packaging"]
    need(all(re.fullmatch("[a-f0-9]{64}", packaging[k]) for k in ("receipt", "recheck", "profile"))
         and receipt_time(packaging["verified"]) < receipt_time(packaging["validBefore"]),
         "invalid package admission")


def unpack_engine(inputs, proof, pins, order):
    lock, release, worker = runtime_release(inputs)
    compiled = read_compile_proof(inputs, proof, worker, order)
    rows = checked_json(inputs / "runtime-files.json", release["files"]["runtime-files.json"])
    install = checked_json(inputs / "install.json", pins["install.json"])
    for name, item in release["elf"].items():
        need(rows[name]["sha256"] == item["release"] and rows[name]["bytes"] == item["after"]
             and item["after"] <= item["before"] and re.fullmatch("[a-f0-9]{64}", item["loadSHA256"]),
             "unbound stripped ELF")
    for role in compiled["files"].values():
        name = PREFIX + "/" + safe(role["relative"])
        original = release["elf"][name]["original"] if name in release["elf"] else rows[name]["sha256"]
        need(role["sha256"] == original, "different compiled role")
    need(install == deployment(compiled, worker["install.json"], rows, lock)
         and release["engineBuildDeadline"] == read(proof / "live-recheck.json")["earliestDeadline"],
         "deployment differs from compiled engine")
    # Keep both records. The unmodified PDF binder consumes the installation
    # record for exactly the bytes which will be linked, probed and packaged.
    (proof / "install.json").rename(proof / "compiled-install.json")
    write(proof / "install.json", install)
    return fresh(proof, pins)


def stage_release(inputs, root, install):
    extract_runtime(inputs / "release-runtime.tar.gz", inputs / "install_manifest.txt", root)
    need(tree_digest(inventory(root)) == install["deployment"]["runtimeTreeSHA256"],
         "runtime files differ from approved deployment")
    return roles(root, install)


def extract_runtime(archive, manifest, root):
    # The original worker emits only CMake-installed files and links. Defer
    # links until all bytes are written. No tar path can follow a link.
    expected = set()
    for line in manifest.read_text(encoding="utf-8").splitlines():
        need(line.startswith("/" + PREFIX + "/") and line[1:] not in expected, "CMake install path")
        expected.add(safe(line[1:]))
    need(0 < len(expected) <= 24000 and not (root / PREFIX).exists(), "runtime scope")
    links = {}
    total = 0
    with tarfile.open(archive, "r|gz") as tar:
        for item in tar:
            name = safe(item.name)
            need(name in expected and item.uid == item.gid == 0, "unknown or duplicate member")
            expected.remove(name)
            target = root / name
            target.parent.mkdir(parents=True, exist_ok=True)
            if item.issym() or item.islnk():
                other = safe(item.linkname)
                if item.issym():
                    other = str(PurePosixPath(name).parent / other)
                need(other.startswith(PREFIX + "/") and item.size == 0, "external link")
                links[name] = (other, item.linkname if item.issym() else None)
            else:
                total += item.size
                need(item.isfile() and not item.sparse and item.mode in (0o644, 0o755)
                     and 0 <= item.size and total <= GIB, "invalid runtime member")
                with tar.extractfile(item) as src, target.open("xb") as dst:
                    shutil.copyfileobj(src, dst, 1024**2)
                target.chmod(item.mode)
    need(not expected, "missing CMake members")
    for name, (other, link) in links.items():
        target = root / name
        if link is None:
            need(other not in links and (root / other).is_file(), "invalid hard link")
            target.hardlink_to(root / other)
        else:
            target.symlink_to(link)
    for name in links:
        target = (root / name).resolve(strict=True)
        need(target.is_file() and target.is_relative_to(root / PREFIX), "invalid link target")


def dynamic(path, *, app=False):
    with path.open("rb") as f:
        header = f.read(64)
    need(len(header) == 64 and header[:7] == b"\x7fELF\x02\x01\x01"
         and int.from_bytes(header[16:18], "little") in (2, 3)
         and header[18:20] == b"\x3e\x00", "not amd64 ELF")
    output = subprocess.check_output(["readelf", "-dW", path], text=True, env=tools_env())
    paths = re.findall(r"\((RPATH|RUNPATH)\).*?\[([^\]]*)\]", output)
    libs = re.findall(r"\(NEEDED\).*?\[([^\]]+)\]", output)
    need(all("/" not in lib for lib in libs), "external library path")
    need(len(paths) == 1 and paths[0][1] == "/" + LIB, "unbound private library directory")
    if app:
        need(paths[0][0] == "RPATH" and set(SONAMES.values()) <= set(libs), "wrong app linkage")
    return libs


def tools_env():
    return {"PATH": "/usr/bin:/bin", "LC_ALL": "C"}


def roles(root, install):
    base = root / PREFIX
    result = {}
    for key, soname in SONAMES.items():
        path = (root / LIB / soname).resolve(strict=True)
        need(path.parent == root / LIB and re.fullmatch(re.escape(soname) + r"(?:\.\d+)*", path.name),
             "unexpected SONAME target")
        result[key] = path
    for key, name in HELPERS.items():
        found = [p for p in base.rglob(name) if p.is_file() and not p.is_symlink()]
        need(len(found) == 1, f"missing or duplicate {key}")
        result[key] = found[0]
    files = {k: {"relative": p.relative_to(base).as_posix(), "sha256": digest(p)}
             for k, p in result.items()}
    need({k: v for k, v in files.items() if k not in ("gpu", "bundle")} == install["files"],
         "installed engine differs from receipt")
    for role in ("web", "gpu", "network"):
        need(result[role].stat().st_mode & 0o111 == 0o111, "non-executable helper")
    return files

def inventory(root):
    rows = {}
    for path in sorted(root.rglob("*")):
        name = safe(path.relative_to(root).as_posix())
        if name.split("/")[0] == "DEBIAN":
            continue
        if path.is_symlink():
            rows[name] = {"link": os.readlink(path)}
        elif path.is_file():
            mode = stat.S_IMODE(path.stat().st_mode)
            need(mode in (0o644, 0o755), "mutable package file")
            rows[name] = {"sha256": digest(path), "mode": mode, "bytes": path.stat().st_size}
        else:
            need(path.is_dir() and not path.stat().st_mode & 0o022, "invalid package directory")
    return rows


def dependencies(base, root, rows):
    # Resolve every ELF with the target distro's shlibs/symbols database. Only
    # the two exact private SONAMEs are package-local. Missing dependencies fail.
    executables = []
    for name, row in rows.items():
        if "link" in row:
            continue
        file = root / name
        with file.open("rb") as stream:
            elf = stream.read(4) == b"\x7fELF"
        if elf:
            dynamic(file, app=name == APP)
            executables.append(file)
    debian = base / "debian"
    (debian / "control").write_text(
        "Source: milkup\nSection: editors\nPriority: optional\nMaintainer: milkup\n\n"
        "Package: milkup\nArchitecture: amd64\nDescription: Markdown editor\n")
    (debian / "shlibs.local").write_text(
        "".join(f"{so.split('.so.')[0]} 0 milkup\n" for so in SONAMES.values()))
    result = subprocess.check_output(
        ["dpkg-shlibdeps", "-O", "-xmilkup", "-l" + str(root / LIB),
         *["-e" + str(p) for p in executables]], text=True, cwd=base, env=tools_env())
    matched = re.fullmatch(r"shlibs:Depends=([^\n]+)\n?", result)
    need(matched and not re.search(r"lib(?:webkit2|javascriptcore)gtk-", result), "system WebKit dependency")
    return ", ".join((matched[1], *RUNTIME_DEPENDENCIES))


def private_build_env(stage, pc_dir, pin):
    # Use the same headers and link inputs for the UI, output guard and DOM
    # guard. Rebase only build-time .pc copies, never the installed resources.
    need(not any(k.startswith(("PKG_CONFIG", "TARGET_PKG_CONFIG")) and k != "PKG_CONFIG_PATH"
                 for k in os.environ), "unexpected pkg-config override")
    lib = stage / LIB
    inc = stage / PREFIX / "include/webkitgtk-4.1"
    need(inc.is_dir() and not re.search(r"[\s:]", str(stage)), "unusable private SDK path")
    for soname in SONAMES.values():
        alias = lib / soname.removesuffix(".0")
        need(alias.resolve(strict=True) == (lib / soname).resolve(strict=True), "unbound SDK linker alias")
    pc_dir.mkdir()
    env = {**os.environ, "PKG_CONFIG_PATH": str(pc_dir), "MILKUP_WEBKIT_INSTALL_SHA256": pin}
    modules = ("javascriptcoregtk-4.1", "webkit2gtk-4.1", "webkit2gtk-web-extension-4.1")
    for module in modules:
        filename = module + ".pc"
        data = (lib / "pkgconfig" / filename).read_text()
        need("prefix=/" + PREFIX + "\n" in data, "wrong SDK prefix")
        (pc_dir / filename).write_text(data.replace("/" + PREFIX, str(stage / PREFIX)))
    for module in modules:
        for opt, value in (("--modversion", "2.54.4"), ("--variable=libdir", str(lib)),
                           ("--variable=includedir", str(inc.parent)), ("--variable=pcfiledir", str(pc_dir))):
            got = subprocess.check_output(["pkg-config", opt, module], env=env, text=True).strip()
            need(got == value, f"wrong SDK {module} {opt}")
    return env


def frozen_checks(binder, original, destination):
    files = read(binder / "nine-original/contract.json")["frozenChecks"]
    for name, pin in files.items():
        path = destination / safe(name)
        path.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(original / name, path)
        check(path, pin)
    return files


def assemble(shell, sdk, install, install_sha, version, base, out):
    # Only raw-extract the local Tauri output, never an arbitrary incoming deb.
    root = base / "debian/milkup"
    root.parent.mkdir()
    subprocess.run(["dpkg-deb", "--raw-extract", shell, root], env=tools_env(), check=True)
    control = root / "DEBIAN/control"
    need({p.name for p in control.parent.iterdir()} == {"control", "md5sums"}, "unexpected maintainer files")
    original = control.read_text()
    for field, value in (("Package", "milkup"), ("Version", version), ("Architecture", "amd64")):
        need(re.findall("^" + field + r": (.*)$", original, re.M) == [value], "wrong " + field)
    need(set(inventory(root)) == {APP, "usr/lib/milkup/file.ico",
         "usr/share/applications/milkup.desktop",
         "usr/share/icons/hicolor/256x256/apps/milkup-desktop.png"}, "unexpected Tauri payload")
    need(install_sha.encode() in (root / APP).read_bytes(), "missing compiled install identity")
    (sdk / "opt").rename(root / "opt")
    files = roles(root, install)
    for key, role in files.items():
        if key not in ("pc", "typelib"):
            dynamic(root / PREFIX / role["relative"])
    marker = root / MARKER
    marker.parent.mkdir(parents=True, exist_ok=True)
    marker.write_bytes((install_sha + "\n").encode())
    rows = inventory(root)
    deps = dependencies(base, root, rows)
    size = sum((r["bytes"] + 1023) // 1024 if "bytes" in r else 1 for r in rows.values())
    for key, value in (("Depends", deps), ("Installed-Size", str(size))):
        original, count = re.subn("^" + key + ": .*$", key + ": " + value, original, flags=re.M)
        need(count == 1, "missing or duplicate control field")
    control.write_text(original)
    (root / "DEBIAN/md5sums").write_text("".join(
        f"{digest(root / name, 'md5')}  {name}\n" for name, r in rows.items() if "sha256" in r))
    subprocess.run(["dpkg-deb", "--root-owner-group", "--threads-max=1", "-Zxz", "-z6", "--build", root, out],
                   env={**tools_env(), "SOURCE_DATE_EPOCH": "0"}, check=True)
    need(0 < out.stat().st_size <= 512 * 1024**2, "candidate size")
    verify_payload(out, rows, version, deps)
    return rows, files, deps


def verify_payload(deb, expected, version, deps):
    for field, value in (("Package", "milkup"), ("Version", version), ("Architecture", "amd64"),
                         ("Depends", deps)):
        actual = subprocess.check_output(["dpkg-deb", "-f", deb, field], text=True, env=tools_env()).strip()
        need(actual == value, "wrong deb " + field)
    observed = {}
    directories = set()
    with subprocess.Popen(["dpkg-deb", "--fsys-tarfile", deb], stdout=subprocess.PIPE, env=tools_env()) as proc:
        try:
            with tarfile.open(fileobj=proc.stdout, mode="r|") as tar:
                for item in tar:
                    name = item.name.removeprefix("./")
                    need(item.uid == item.gid == 0, "non-root archive owner")
                    if item.isdir():
                        need((name in ("", ".") or safe(name)) and item.mode == 0o755
                             and name not in directories and name not in observed, "unsafe directory")
                        directories.add(name)
                        continue
                    need(name in expected and name not in observed and name not in directories, "extra deb entry")
                    if item.issym():
                        observed[name] = {"link": item.linkname}
                    elif item.islnk():
                        target = item.linkname.removeprefix("./")
                        need(target.startswith(PREFIX + "/") and name.startswith(PREFIX + "/")
                             and target in observed and "sha256" in observed[target], "invalid deb hardlink")
                        observed[name] = observed[target]
                    else:
                        need(item.isfile() and not item.sparse, "invalid file")
                        with tar.extractfile(item) as stream:
                            observed[name] = {"sha256": hashlib.file_digest(stream, "sha256").hexdigest(),
                                              "bytes": item.size, "mode": item.mode}
            proc.stdout.read()
        finally:
            proc.stdout.close()
    need(proc.returncode == 0 and observed == expected, "packed payload differs")


def check_roles(rows, files):
    need(set(files) == set(HELPERS) | set(SONAMES), "missing runtime roles")
    for key, role in files.items():
        name = PREFIX + "/" + safe(role["relative"])
        row = rows.get(name, {})
        need(row.get("sha256") == role["sha256"] and re.fullmatch("[0-9a-f]{64}", role["sha256"])
             and row["bytes"] > 0, "role digest")
        leaf = PurePosixPath(name).name
        if key in SONAMES:
            soname = SONAMES[key]
            alias = LIB + "/" + soname
            need(name == LIB + "/" + leaf and re.fullmatch(re.escape(soname) + r"(?:\.\d+)*", leaf)
                 and (alias == name or rows.get(alias) == {"link": leaf}), "wrong private SONAME")
        else:
            suffix = "/" + HELPERS[key]
            found = [n for n in rows if n.startswith(PREFIX + "/") and n.endswith(suffix)]
            need(found == [name], "missing, duplicate or mislabeled helper")
            if key in ("web", "network", "gpu"):
                need(row["mode"] == 0o755, "non-executable helper")


def check_binding(directory, receipt, rows):
    binding = receipt["binding"]
    required = {"identity.json", "contract.json", "admission.py", "evaluate.py"}
    need(required <= set(binding), "missing nine-case binding")
    bound = directory / "bound"
    contract = checked_json(bound / "contract.json", binding["contract.json"])
    identity = checked_json(bound / "identity.json", binding["identity.json"])
    check_gates(contract)
    fixtures = {"fixtures/" + safe(n): pin for n, pin in contract["fixtureTemplates"].items()}
    need(contract["parentContract"] == PINS["nine-original/contract.json"]
         and set(binding) == required | set(fixtures)
         and binding["evaluate.py"] == PINS["nine-original/evaluate.py"]
         and all(binding[n] == pin for n, pin in fixtures.items()), "wrong PDF binding")
    script = checked_bytes(bound / "admission.py", binding["admission.py"])
    check_admission(script, binding["contract.json"])
    for name in {"evaluate.py"} | set(fixtures):
        check(bound / name, binding[name])
    for name, pin in contract["frozenChecks"].items():
        check(directory / "original-pdf-checks" / safe(name), pin)
    marker_sha = hashlib.sha256((receipt["installSHA256"] + "\n").encode()).hexdigest()
    need(contract["appCommit"] == receipt["sourceSha"] and contract["variant"] == "joint"
         and contract["appPackageSHA256"] == receipt["installer"]["sha256"] == contract["runtimePackageSHA256"]
         and contract["appELFSHA256"] == rows[APP]["sha256"] and rows[APP]["mode"] == 0o755
         and contract["installSHA256"] == receipt["installSHA256"]
         and rows[MARKER]["sha256"] == marker_sha and rows[MARKER]["bytes"] == 65, "unbound package")
    need(identity["contractSHA256"] == binding["contract.json"], "identity digest mismatch")
    for key in ("appELFSHA256", "installSHA256", "engineProbeELF", "webKitDSO", "javaScriptCoreDSO", "webProcessELF"):
        # Mirror admission.py's positive_hash rule. A placeholder cannot stand
        # in for a measured probe or for any of the installed binaries.
        value = identity.get(key)
        need(isinstance(value, str) and re.fullmatch("[0-9a-f]{64}", value)
             and len(set(value)) > 1 and value == contract.get(key), f"unbound identity {key}")
    for role, field in (("webkit", "webKitDSO"), ("jsc", "javaScriptCoreDSO"), ("web", "webProcessELF")):
        need(receipt["roles"][role]["sha256"] == identity[field], "different bound ELF")
    expected_pins = release_pins(receipt["sourceSha"], receipt["runtimeSHA256"], receipt["runtimeRelease"],
                                 receipt["engineBuild"], receipt["packaging"])
    expected_pins["probe"] = identity["engineProbeELF"]
    need(hashlib.sha256(canonical_json(expected_pins)).hexdigest() == receipt["pinsSHA256"],
         "application pins do not match receipt")


def verify(directory, sha, manifest_sha, installed=False):
    receipt = checked_json(directory / "manifest.json", manifest_sha)
    need(receipt["sourceSha"] == commit(sha) and receipt["schema"] == 3
         and receipt["variant"] == "linux-deb-private" and receipt["runtime"] == "/" + PREFIX
         and receipt["status"] == "built-not-installed"
         and receipt["installedAcceptance"] == receipt["rollbackAcceptance"] == "not-run"
         and receipt["signed"] is False and receipt["releasePublished"] is False, "invalid receipt")
    need(receipt["nativePdfAcceptance"] == "not-run" and receipt["sourceArchive"] == UPSTREAM
         and receipt["joint"] == JOINT and receipt["architecture"] == "x86_64", "generation mismatch")
    version = receipt["version"]
    need(re.fullmatch(r"[0-9A-Za-z.+-]+", version), "invalid version")
    package = receipt["installer"]
    name = f"milkup-{version}-linux-deb-private-{sha[:12]}.deb"
    need(package["name"] == name, "invalid deb name")
    deb = directory / name
    need(0 < deb.stat().st_size == package["bytes"] <= 512 * 1024**2, "installer size")
    check(deb, package["sha256"])
    rows = checked_json(directory / "payload.json", receipt["payloadSHA256"])
    check_roles(rows, receipt["roles"])
    verify_engine_identity(receipt, rows)
    check_binding(directory, receipt, rows)
    need(set(RUNTIME_DEPENDENCIES).issubset(dep.strip() for dep in receipt["depends"].split(",")),
         "missing WebKit runtime dependency")
    verify_payload(deb, rows, version, receipt["depends"])
    if installed:
        check_installation(rows, version)
    return {"sourceSha": sha, "deb": package["sha256"], "members": len(rows),
            "manifestSHA256": manifest_sha, "appELFSHA256": rows[APP]["sha256"],
            "installSHA256": receipt["installSHA256"], "identitySHA256": receipt["binding"]["identity.json"],
            "variant": receipt["variant"], "version": version,
            "installedBytesChecked": installed, "nativePdfTested": False}


def check_package_database(rows, version):
    def query(*args):
        return subprocess.check_output(["dpkg-query", *args], text=True, env=tools_env())

    status = query("-W", "-f", "${Status} ${Version} ${Architecture}", "milkup")
    need(status == f"install ok installed {version} amd64", "wrong installed package")
    files = ["/" + safe(name) for name in rows]
    parents = {str(parent) for name in files for parent in PurePosixPath(name).parents}
    listed = query("-L", "milkup").splitlines()
    need(len(listed) == len(set(listed)) and set(listed) - parents - {"/."} == set(files),
         "installed dpkg file list mismatch")
    # -L records a package's paths. Check exclusive ownership as well, without
    # building an unbounded command line for the complete CMake installation.
    for start in range(0, len(files), 128):
        batch = files[start:start + 128]
        owners = query("-S", *batch).splitlines()
        need(sorted(owners) == sorted("milkup: " + name for name in batch), "wrong installed owner")


def check_installation(rows, version):
    check_package_database(rows, version)
    root = Path("/")
    seen = set()
    for name, row in rows.items():
        node = root / safe(name)
        for parent in reversed(node.parents):
            if parent not in seen:
                info = parent.lstat()
                need(info.st_uid == 0 and stat.S_ISDIR(info.st_mode) and not info.st_mode & 0o022,
                     "insecure installation directory")
                seen.add(parent)
        info = node.lstat()
        need(info.st_uid == 0, "installed owner")
        if "link" in row:
            need(node.is_symlink() and os.readlink(node) == row["link"], "installed link")
        else:
            need(stat.S_ISREG(info.st_mode) and stat.S_IMODE(info.st_mode) == row["mode"]
                 and row["mode"] in (0o644, 0o755) and info.st_size == row["bytes"], "installed mode, type or size")
            check(node, row["sha256"])
    check_runtime_inventory(root, rows)


def check_runtime_inventory(root, rows):
    # Enumerate each checked directory directly. A recursive glob can silently
    # skip unreadable subtrees, and empty unowned directories also count.
    runtime = root / PREFIX
    files = {root / name for name in rows if name.startswith(PREFIX + "/")}
    directories = {p for node in files for p in node.parents if p.is_relative_to(runtime)}
    actual = {child for folder in directories for child in folder.iterdir()}
    need(actual == files | (directories - {runtime}), "installed runtime inventory mismatch")


PROBE_SOURCE = "scripts/release/private-webkit-probe/probe.c"


def probe_identity(source_sha, install_sha, c_sha):
    return f"milkup-gtk-print-v1:{source_sha}:{install_sha}:{c_sha}"


def probe_linkage(path, identity):
    # The identity is a mix-up guard, not a signature. build still requires
    # the independently pinned digest of the entire ELF.
    need(path.stat().st_size <= 4 * 1024**2 and os.access(path, os.X_OK), "invalid probe executable")
    dynamic(path, app=True)
    need(identity.encode("ascii") in path.read_bytes(), "foreign engine probe")


def git(*parts):
    return subprocess.check_output(["git", *parts], cwd=ROOT, env=tools_env())


def clean_checkout(sha):
    need(git("rev-parse", "HEAD").decode().strip() == sha and not git("status", "--porcelain"),
         "clean checkout of the target application required")


def compile_probe(args, sdk, base, files, pins, fixtures):
    clean_checkout(args.sha)
    source = git("show", args.sha + ":" + PROBE_SOURCE)
    c_sha = hashlib.sha256(source).hexdigest()
    check(ROOT / PROBE_SOURCE, c_sha)
    identity = probe_identity(args.sha, pins["install.json"], c_sha)
    (base / "probe.c").write_bytes(source)
    defines = {"INSTALL_SHA": pins["install.json"], "PROBE_ID": identity,
               "LINKS_SHA": fixtures["links.html"], "NO_LINKS_SHA": fixtures["no-links.html"],
               "RADICAL_SHA": fixtures["radical.html"]}
    header = "".join(f"#define {key} {json.dumps(value)}\n" for key, value in defines.items())
    (base / "probe-identity.h").write_text(header, encoding="ascii")
    pc = base / "pkgconfig"
    private_build_env(sdk, pc, pins["install.json"])
    env = {**tools_env(), "PKG_CONFIG_PATH": str(pc)}

    def pkg(*opts):
        return shlex.split(subprocess.check_output(["pkg-config", *opts], env=env, text=True))

    # Pass both resolved DSOs explicitly; never let a system -lwebkit* satisfy
    # the link. Only GTK and its normal platform dependencies use -l flags.
    libraries = [sdk / PREFIX / files[key]["relative"] for key in SONAMES]
    inc = sdk / PREFIX / "include/webkitgtk-4.1"
    compiler = Path("/usr/bin/cc").resolve(strict=True)
    command = [str(compiler), "-std=gnu11", "-O2", "-Wall", "-Wextra", "-fPIE", "-pie",
               "-MD", "-MF", "probe.d", "-I" + str(inc),
               *pkg("--cflags", "webkit2gtk-4.1", "javascriptcoregtk-4.1", "gtk+-3.0"),
               "probe.c", "-Wl,--disable-new-dtags", "-Wl,-rpath,/" + LIB,
               "-Wl,-rpath-link," + str(sdk / LIB), "-Wl,--no-as-needed", *map(str, libraries),
               "-Wl,--as-needed", *pkg("--libs", "gtk+-3.0"), "-o", "probe"]
    with (args.out / "probe-compile.log").open("xb") as log:
        subprocess.run(command, cwd=base, env=env, stdout=log, stderr=subprocess.STDOUT, check=True)
    headers = (base / "probe.d").read_text().replace("\\\n", " ").split()
    webkit_headers = {Path(h).resolve(strict=True) for h in headers if re.search(r"/webkitgtk-\d+\.\d+/", h)}
    need((inc / "webkit2/webkit2.h").resolve(strict=True) in webkit_headers
         and all(p.is_relative_to(inc) for p in webkit_headers), "non-private WebKit headers")
    for key, library in zip(SONAMES, libraries, strict=True):
        check(library, files[key]["sha256"])
    binary = base / "probe"
    probe_linkage(binary, identity)
    binary.chmod(0o555)
    return {"schema": 1, "sourceSha": args.sha, "sourceFile": PROBE_SOURCE, "sourceSHA256": c_sha,
            "identity": identity, "enginePinsSHA256": args.pins_sha, "installSHA256": pins["install.json"],
            "sdkProfile": pins["sdkProfile"], "joint": JOINT, "upstream": UPSTREAM,
            "engineFiles": files, "probeSHA256": digest(binary), "compilerSHA256": digest(compiler),
            "command": [arg.replace(str(base), "<scratch>") for arg in command],
            "headerSHA256": digest(base / "probe-identity.h"),
            "privateHeaders": {p.relative_to(inc).as_posix(): digest(p) for p in sorted(webkit_headers)},
            "compileLogSHA256": digest(args.out / "probe-compile.log"),
            "probeExecuted": False, "nativePdfTested": False, "signed": False}


def build_probe(args):
    # The engine is reusable, the probe embeds this application's commit.
    pins, binder, proof, install = joint_inputs(args, with_probe=False)
    fixtures = read(binder / "nine-original/contract.json")["fixtureTemplates"]
    need(re.fullmatch(r"/[A-Za-z0-9_/+.\-]+", str(args.out)), "simple probe scratch path required")
    with tempfile.TemporaryDirectory(dir=args.out) as tmp:
        base = Path(tmp)
        sdk = base / "sdk"
        files = stage_release(args.inputs, sdk, install)
        record = compile_probe(args, sdk, base, files, pins, fixtures)
        recheck_build_inputs(args, proof, pins)
        pending = args.out / "pending"
        (base / "probe").rename(pending / "probe")
        write(pending / "probe-build.json", record)
    pending.rename(args.out / "probe-output")
    package_pins = args.out / "package-pins.json"
    write(package_pins, {**pins, "probe": record["probeSHA256"]})
    return {"probeSHA256": record["probeSHA256"], "nativePdfTested": False,
            "packagePinsSHA256": digest(package_pins),
            "probeBuildSHA256": digest(args.out / "probe-output/probe-build.json")}


def joint_inputs(args, *, with_probe):
    need(sys.platform == "linux" and platform.machine() == "x86_64" and os.getuid() != 0,
         "ordinary Linux amd64 account required")
    release = platform.freedesktop_os_release()
    need(release["ID"] == "ubuntu" and release["VERSION_ID"] == "26.04", "Ubuntu 26.04 required")
    need(not any(k.startswith("LD_") and v for k, v in os.environ.items()), "loader override")
    clean_checkout(commit(args.sha))
    pins = checked_json(args.pins, args.pins_sha)
    expected = pinned_generation(args, pins)
    if with_probe:
        expected["probe"] = digest(args.probe_file)
    need(expected == pins, "different application, runtime, probe or package SDK")
    need(ROOT not in args.out.resolve().parents, "output must be outside checkout")
    os.umask(0o022)
    args.out.mkdir(mode=0o700)
    pending = args.out / "pending"
    pending.mkdir()
    proof = args.out / "proof"
    binder = args.out / "binder"
    order = independent_source(args.engine, binder)
    verify_upstream(args.engine)
    check(args.engine / "configure.sh", read(RUNTIME_LOCK)["configurationSHA256"])
    for name, sha in order[9:]:
        check(ROOT / "scripts/release/linux-webkit-inputs/patches" / name, sha)
    frozen_checks(binder, args.original_checks, pending / "original-pdf-checks")
    install = unpack_engine(args.inputs, proof, pins, order)
    return pins, binder, proof, install


def pinned_generation(args, pins):
    packaging = pins["packaging"]
    admission = package_admission(args.packaging_sdk, packaging["receipt"], packaging["recheck"])
    return application_pins(args.inputs, args.sha, admission)


def recheck_build_inputs(args, proof, pins):
    # A checkpoint may skip only the Tauri invocation. Check both independent
    # chains again, including the exact packaging window used by the probe.
    check(args.pins, args.pins_sha)
    expected = pinned_generation(args, pins)
    if "probe" in pins:
        expected["probe"] = digest(args.probe_file)
    need(pins == expected, "changed package inputs")
    fresh(proof, pins)


def shell_binding(args, pins, proof):
    install = fresh(proof, pins)
    target = checked_json(proof / "target-inputs.json", install["target"])
    return {"format": "milkup-linux-private-shell-v2", "sourceSha": args.sha,
            "pinsSHA256": args.pins_sha, "installSHA256": pins["install.json"],
            "probeSHA256": pins["probe"], "sdkProfile": pins["sdkProfile"],
            "joint": JOINT, "sourceArchive": UPSTREAM, "sdkReceipt": install["sdk"],
            "targetReceipt": install["target"], "engineBuildDeadline": target["deadline"],
            "packaging": pins["packaging"], "runtimeSHA256": pins["runtimeSHA256"],
            "architecture": "x86_64", "signed": False, "installable": False}


def save_shell(args, pins, proof, shell):
    # cargo-target and the overlay stay on the build machine. Emit a separate
    # record only after the private shell command has returned successfully.
    recheck_build_inputs(args, proof, pins)
    path = shell / "unassembled.deb"
    size = path.stat().st_size
    need(0 < size <= 512 * 1024**2, "invalid private shell size")
    entry = {"bytes": size, "sha256": digest(path)}
    record = {"binding": shell_binding(args, pins, proof), "shell": entry}
    pending = args.out / "pending-shell-checkpoint"
    pending.mkdir()
    os.link(path, pending / "unassembled.deb", follow_symlinks=False)
    write(pending / "checkpoint.json", record)
    checkpoint = args.out / "shell-checkpoint"
    pin = digest(pending / "checkpoint.json")
    fresh(proof, pins)
    pending.rename(checkpoint)
    print("private-shell-checkpoint-sha256=" + pin, file=sys.stderr, flush=True)
    return checkpoint, pin


def restore_shell(args, pins, proof, shell, expected, base):
    need(shell.resolve(strict=True) == shell and
         {p.name for p in shell.iterdir()} == {"checkpoint.json", "unassembled.deb"},
         "expected only the two private shell checkpoint files")
    record = checked_json(shell / "checkpoint.json", expected)
    need(set(record) == {"binding", "shell"} and record["binding"] == shell_binding(args, pins, proof)
         and record["binding"]["signed"] is False and record["binding"]["installable"] is False,
         "foreign or expired private shell checkpoint")
    row = record["shell"]
    need(set(row) == {"bytes", "sha256"} and type(row["bytes"]) is int
         and 0 < row["bytes"] <= 512 * 1024**2, "invalid shell checkpoint size")
    # Copy only the pinned bytes to a private scratch file. Never raw-extract
    # a caller-supplied path, or reuse any old manifests, signatures or bindings.
    src = shell / "unassembled.deb"
    need(src.is_file() and not src.is_symlink(), "expected regular shell")
    copy = base / "verified-shell.deb"
    with src.open("rb") as reader, copy.open("xb") as writer:
        need(os.fstat(reader.fileno()).st_size == row["bytes"], "wrong shell size")
        remaining = row["bytes"]
        while remaining:
            block = reader.read(min(remaining, 1024**2))
            need(block, "short shell")
            remaining -= len(block)
            writer.write(block)
        need(not reader.read(1), "extra shell data")
    check(copy, row["sha256"])
    fresh(proof, pins)
    return copy


def build(args):
    need((args.resume_shell is None) == (args.checkpoint_sha is None),
         "--resume-shell and --checkpoint-sha must be supplied together")
    args.probe_file = args.probe_file or args.inputs / "probe"
    pins, binder, proof, install = joint_inputs(args, with_probe=True)
    clean_checkout(args.sha)
    pending = args.out / "pending"
    identity = probe_identity(args.sha, pins["install.json"], digest(ROOT / PROBE_SOURCE))
    probe_linkage(args.probe_file, identity)
    version = read(ROOT / "package.json")["version"]
    shell = args.resume_shell or args.out / "shell"
    deb = pending / f"milkup-{version}-linux-deb-private-{args.sha[:12]}.deb"
    with tempfile.TemporaryDirectory(dir=args.out) as tmp:
        base = Path(tmp)
        sdk = base / "sdk"
        stage_release(args.inputs, sdk, install)
        if args.resume_shell is None:
            env = private_build_env(sdk, base / "pkgconfig", pins["install.json"])
            subprocess.run(["node", "scripts/release/build-candidate.mjs", "linux-private-shell", shell,
                            args.sha], check=True, cwd=ROOT, env=env)
            shell, checkpoint_sha = save_shell(args, pins, proof, shell)
            if args.stop_after_shell:
                return {"shellCheckpointSHA256": checkpoint_sha, "signed": False,
                        "installerCreated": False, "nativePdfTested": False}
        else:
            checkpoint_sha = args.checkpoint_sha
        verified = restore_shell(args, pins, proof, shell, checkpoint_sha, base)
        rows, files, deps = assemble(verified, sdk, install, pins["install.json"], version, base, deb)
    package_sha = digest(deb)
    # The unchanged binder validates the full build and both halves of the
    # same deb. A separate QA runtime or the historical 0ac package cannot pass.
    subprocess.run([sys.executable, "-I", "-B", binder / "bind-nine.py", "--commit", args.sha,
                    "--build", proof, "--install-sha", pins["install.json"], "--package", deb,
                    "--package-sha", package_sha, "--app-elf-sha", rows[APP]["sha256"],
                    "--probe", args.probe_file, "--probe-sha", pins["probe"],
                    "--out", pending / "bound"], check=True, env=tools_env())
    write(pending / "payload.json", rows)
    binding = {p.relative_to(pending / "bound").as_posix(): digest(p)
               for p in (pending / "bound").rglob("*") if p.is_file()}
    receipt = {"schema": 3, "variant": "linux-deb-private", "version": version, "architecture": "x86_64",
               "sourceSha": args.sha, "runtime": "/" + PREFIX, "status": "built-not-installed",
               "signed": False, "releasePublished": False, "installedAcceptance": "not-run",
               "rollbackAcceptance": "not-run", "nativePdfAcceptance": "not-run",
               "installer": {"name": deb.name, "bytes": deb.stat().st_size, "sha256": package_sha},
               "roles": files, "depends": deps, "installSHA256": pins["install.json"],
               "payloadSHA256": digest(pending / "payload.json"), "binding": binding,
               "sourceArchive": UPSTREAM, "joint": JOINT, "pinsSHA256": args.pins_sha,
               "runtimeSHA256": pins["runtimeSHA256"], "engineBuild": read(args.inputs / "worker-pins.json"),
               "runtimeRelease": checked_json(args.inputs / "runtime.json", pins["runtimeSHA256"]),
               "packaging": pins["packaging"], "deployment": install["deployment"]}
    write(pending / "manifest.json", receipt)
    manifest = digest(pending / "manifest.json")
    verify(pending, args.sha, manifest)
    clean_checkout(args.sha)
    recheck_build_inputs(args, proof, pins)
    pending.rename(args.out / "deliverable")
    return {"manifestSHA256": manifest, "installer": package_sha, "nativePdfTested": False,
            "shellCheckpointSHA256": checkpoint_sha, "resumedShell": args.resume_shell is not None}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    source = commands.add_parser("check-source")
    source.add_argument("--engine", type=Path, required=True)
    source.add_argument("--original-checks", type=Path, required=True)
    pin = commands.add_parser("bind-runtime", help="Bind a reviewed runtime to a new application checkout")
    for key in ("inputs", "packaging-sdk", "out"):
        pin.add_argument("--" + key, type=Path, required=True)
    for key in ("sha", "sdk-sha", "recheck-sha"):
        pin.add_argument("--" + key, required=True)
    def absolute_path(value):
        return Path(value).absolute()

    for command in ("build-probe", "build"):
        package = commands.add_parser(command)
        for key in ("inputs", "engine", "out", "pins", "original-checks", "packaging-sdk"):
            package.add_argument("--" + key, type=absolute_path, required=True)
        package.add_argument("--pins-sha", required=True)
        package.add_argument("--sha", required=True)
        if command == "build":
            package.add_argument("--probe-file", type=absolute_path)
            stage = package.add_mutually_exclusive_group()
            stage.add_argument("--stop-after-shell", action="store_true")
            stage.add_argument("--resume-shell", type=absolute_path)
            package.add_argument("--checkpoint-sha")
    check_deb = commands.add_parser("verify")
    check_deb.add_argument("--directory", type=Path, required=True)
    check_deb.add_argument("--sha", required=True)
    check_deb.add_argument("--manifest-sha", required=True)
    check_deb.add_argument("--installed", action="store_true")
    args = parser.parse_args()
    if args.command == "check-source":
        with tempfile.TemporaryDirectory() as tmp:
            order = independent_source(args.engine, Path(tmp))
            checks = frozen_checks(Path(tmp), args.original_checks, Path(tmp) / "original-pdf-checks")
        result = {"upstream": UPSTREAM, "joint": JOINT, "stages": order, "binder": PINS["bind-nine.py"],
                  "normalizedAdmissionSHA256": ADMISSION_SHA256,
                  "checks": checks, "scope": "source identities only", "nativePdfTested": False}
    elif args.command == "bind-runtime":
        clean_checkout(commit(args.sha))
        packaging = package_admission(args.packaging_sdk, args.sdk_sha, args.recheck_sha)
        pins = application_pins(args.inputs, args.sha, packaging)
        write(args.out, pins)
        result = {"sourceSha": args.sha, "pinsSHA256": digest(args.out),
                  "runtimeSHA256": pins["runtimeSHA256"], "packaging": packaging}
    elif args.command == "build-probe":
        result = build_probe(args)
    elif args.command == "build":
        result = build(args)
    else:
        result = verify(args.directory, args.sha, args.manifest_sha, args.installed)
    print(json.dumps(result, indent=2))


if __name__ == "__main__":
    main()
