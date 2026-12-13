"""Assemble a single private WebKitGTK deb and bind it to the original PDF gates.

Only the build subcommand invokes the desktop build. No command installs software.
The private contract intentionally differs from the system-WebKit schema 1 deb.
"""
import argparse
from datetime import datetime, timezone
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import platform
import re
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
HELPERS = {"web": "WebKitWebProcess", "network": "WebKitNetworkProcess",
           "gpu": "WebKitGPUProcess", "bundle": "libwebkit2gtkinjectedbundle.so",
           "pc": "webkit2gtk-4.1.pc", "typelib": "WebKit2-4.1.typelib"}
UPSTREAM = "de57254e61b024d60f2a17455c7bcee50722a118f2b623afa0ad42ad1d2c0b6d"
JOINT = "891f28ada6f13fa37d9f165e7a0b2c6bb5d40dcb563a55b9cdf417c3f382c403"
ARCHIVE = "webkitgtk-2544-ime-pdf-private-install.zip"
PINS = {
    ARCHIVE: JOINT,
    "series/manifest.json": "c01bfd0921e1cfa0fd5e6cf3a61abb5e3b1cc9207b508576575ffa6219e2eb9c",
    "bind-nine.py": "8868cb9b1e9926a2e260c659cbd05b9179d068a151260b3401c24aacec180182",
    "joint.py": "a503ea141964aa4aacf3dd410a5abbb1a244ae5ef0ee00f8ca495cc1e15a84a5",
    "nine-original/contract.json": "ddbc141de6af2a517c8979f4305fe02fe8cc91d3a921c188aec69fd27696e48d",
    "nine-original/admission.py": "8cc0c1ce02a9d8429c7480bc6d6dc48267015c5ac113bb4692e0894ebfc295fa",
    "nine-original/evaluate.py": "20f340e84b2f64ce27264327e98274ebe6ace7b4dc63a2657f9e73b408c14959",
}
PROOF = {"sdk-bootstrap.json", "compiler21-signed.json", "live-recheck.json",
         "target-inputs.json", "joint-source.json", "actual-cmake-stream-summary.json",
         "trace-receipt.json", "engine-build.log", "private-install.log", "install.json"}
GIB = 1024**3


def need(value, message):
    if not value:
        raise ValueError(message)


def read(path):
    return json.loads(path.read_bytes())


def write(path, value):
    with path.open("xb") as stream:
        stream.write((json.dumps(value, sort_keys=True, indent=2) + "\n").encode())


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


def independent_source(engine, dest):
    # Never import arbitrary Python or bytecode from a supplied build tree.
    def copy(name, expected):
        file = dest / safe(name)
        file.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(engine / name, file)
        check(file, expected)

    for name, pin in PINS.items():
        copy(name, pin)
    contract = read(dest / "nine-original/contract.json")
    for name, pin in contract["fixtureTemplates"].items():
        copy("nine-original/fixtures/" + safe(name), pin)
    with zipfile.ZipFile(dest / ARCHIVE) as archive:
        joint = json.loads(archive.read("series/manifest.json"))
        rows = joint["stages"]
        need(joint["archiveSHA256"] == UPSTREAM and len(rows) == 9
             and rows[:6] == read(dest / "series/manifest.json")["stages"], "joint source")
        for i, row in enumerate(rows):
            name = "series/" + safe(row["name"])
            need(hashlib.sha256(archive.read(name)).hexdigest() == row["sha256"], "patch bytes")
            if i < 6:
                copy(name, row["sha256"])
    return [[row["name"], row["sha256"]] for row in rows]


def commit(value):
    need(re.fullmatch("[a-f0-9]{40}", value) and not value.startswith("0ac185ab"),
         "final application commit required")
    return value


def fresh(proof, profile):
    live = read(proof / "live-recheck.json")
    now = datetime.now(timezone.utc)
    need(live["profile"] == profile and datetime.fromisoformat(live["utc"]) <= now
         < datetime.fromisoformat(live["earliestDeadline"]), "stale or mismatched signed SDK")


def unpack(inputs, proof, pins, order):
    for key in ("artifacts.json", "install_manifest.txt", "probe"):
        check(inputs / key, pins[key])
    artifacts = read(inputs / "artifacts.json")
    need(set(artifacts) == {"joint-runtime.tar.gz", "compile-proof.zip"}, "incomplete artifacts")
    for name, record in artifacts.items():
        path = inputs / name
        need(0 < path.stat().st_size == record["bytes"] <= GIB, "artifact size")
        check(path, record["sha256"])
    proof.mkdir()
    with zipfile.ZipFile(inputs / "compile-proof.zip") as archive:
        need(set(archive.namelist()) == PROOF and len(archive.infolist()) == len(PROOF)
             and sum(i.file_size for i in archive.infolist()) <= 64 * 1024**2, "compile proof")
        for item in archive.infolist():
            need(0 < item.file_size <= 32 * 1024**2, "invalid proof member")
            (proof / item.filename).write_bytes(archive.read(item))
    check(proof / "install.json", pins["install.json"])
    fresh(proof, pins["sdkProfile"])
    install = read(proof / "install.json")
    joint = read(proof / "joint-source.json")
    need(install["variant"] == "joint" and install["prefix"] == "/" + PREFIX
         and install["source"] == UPSTREAM and joint["zip"] == JOINT and joint["order"] == order
         and install["patches"] == [h for _, h in order], "wrong joint engine")
    for field, name in (("target", "target-inputs.json"), ("sdk", "live-recheck.json"),
                        ("trace", "trace-receipt.json"), ("log", "engine-build.log"),
                        ("install", "private-install.log")):
        check(proof / name, install[field])
    trace = read(proof / "trace-receipt.json")
    need(trace["complete"] is True and trace["eof"] and trace["events"] > 0
         and trace["unknownEventsDiscarded"] == trace["exitCode"] == 0
         and trace["sst"] == install["target"] and trace["generated"]["CMakeCache.txt"] == install["cache"],
         "incomplete CMake trace")
    check(proof / "actual-cmake-stream-summary.json", trace["sha256"])
    return install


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
    # Loaded by WebKit at runtime, independently of DT_NEEDED.
    return matched[1] + ", bubblewrap, xdg-dbus-proxy"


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
    subprocess.run(["dpkg-deb", "--root-owner-group", "-Zgzip", "-z6", "--build", root, out],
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


def verify(directory, sha, manifest_sha, installed=False):
    check(directory / "manifest.json", manifest_sha)
    receipt = read(directory / "manifest.json")
    need(receipt["sourceSha"] == commit(sha) and receipt["schema"] == 3
         and receipt["variant"] == "linux-deb-private" and receipt["runtime"] == "/" + PREFIX
         and receipt["status"] == "built-not-installed"
         and receipt["installedAcceptance"] == receipt["rollbackAcceptance"] == "not-run"
         and receipt["signed"] is False and receipt["releasePublished"] is False, "invalid receipt")
    version = receipt["version"]
    need(re.fullmatch(r"[0-9A-Za-z.+-]+", version), "invalid version")
    package = receipt["installer"]
    name = f"milkup-{version}-linux-deb-private-{sha[:12]}.deb"
    need(package["name"] == name, "invalid deb name")
    deb = directory / name
    check(deb, package["sha256"])
    need(deb.stat().st_size == package["bytes"], "installer size")
    check(directory / "payload.json", receipt["payloadSHA256"])
    rows = read(directory / "payload.json")
    verify_payload(deb, rows, version, receipt["depends"])
    required = {"identity.json", "contract.json", "admission.py", "evaluate.py"}
    need(required <= set(receipt["binding"]), "missing nine-case binding")
    need(receipt["nativePdfAcceptance"] == "not-run" and receipt["sourceArchive"] == UPSTREAM
         and receipt["joint"] == JOINT and receipt["architecture"] == "x86_64", "generation mismatch")
    for path, value in receipt["binding"].items():
        check(directory / "bound" / safe(path), value)
    contract = read(directory / "bound/contract.json")
    need(contract["appCommit"] == sha and contract["appPackageSHA256"] == package["sha256"]
         == contract["runtimePackageSHA256"] and contract["appELFSHA256"] == rows[APP]["sha256"]
         and contract["installSHA256"] == receipt["installSHA256"] and contract["variant"] == "joint"
         and rows[MARKER]["sha256"] == hashlib.sha256((receipt["installSHA256"] + "\n").encode()).hexdigest(),
         "unbound package")
    identity = read(directory / "bound/identity.json")
    need(identity["contractSHA256"] == receipt["binding"]["contract.json"], "identity digest mismatch")
    for path, value in contract["frozenChecks"].items():
        check(directory / "original-pdf-checks" / safe(path), value)
    for role, field in (("webkit", "webKitDSO"), ("jsc", "javaScriptCoreDSO"), ("web", "webProcessELF")):
        need(receipt["roles"][role]["sha256"] == contract[field] == identity[field], "different bound ELF")
    need(set(receipt["roles"]) == set(HELPERS) | set(SONAMES), "missing runtime roles")
    for role in receipt["roles"].values():
        need(rows[PREFIX + "/" + safe(role["relative"])]["sha256"] == role["sha256"], "role digest")
    if installed:
        check_installation(rows, version)
    return {"sourceSha": sha, "deb": package["sha256"], "members": len(rows),
            "installedBytesChecked": installed, "nativePdfTested": False}


def check_installation(rows, version):
    status = subprocess.check_output(["dpkg-query", "-W", "-f", "\u0024{db:Status-Status} \u0024{Version}",
                                      "milkup"], text=True, env=tools_env())
    need(status == "installed " + version, "wrong installed package")
    root = Path("/")
    runtime = root / PREFIX
    actual = {p.relative_to(root).as_posix() for p in runtime.rglob("*") if p.is_symlink() or not p.is_dir()}
    need(actual == {n for n in rows if n.startswith(PREFIX + "/")}, "installed runtime inventory mismatch")
    seen = set()
    for name, row in rows.items():
        node = root / safe(name)
        for parent in node.parents:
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
            need(stat.S_IMODE(info.st_mode) == row["mode"], "installed mode")
            check(node, row["sha256"])


def build(args):
    need(sys.platform == "linux" and platform.machine() == "x86_64" and os.getuid() != 0,
         "ordinary Linux amd64 account required")
    release = platform.freedesktop_os_release()
    need(release["ID"] == "ubuntu" and release["VERSION_ID"] == "26.04", "Ubuntu 26.04 required")
    need(not any(k.startswith("LD_") and v for k, v in os.environ.items()), "loader override")
    commit(args.sha)
    check(args.pins, args.pins_sha)
    pins = read(args.pins)
    need(set(pins) == {"sourceSha", "sdkProfile", "install.json", "probe", "install_manifest.txt",
                       "artifacts.json", "progress.json"} and pins["sourceSha"] == args.sha
         and all(re.fullmatch("[0-9a-f]{64}", v) for k, v in pins.items() if k != "sourceSha"), "pins")
    check(args.inputs / "progress.json", pins["progress.json"])
    progress = read(args.inputs / "progress.json")
    need(progress["targetApplication"] == args.sha and progress["joint"] == JOINT
         and progress["exitCode"] == 0 and progress["failure"] is None
         and progress["stages"]["install.json"]["sha256"] == pins["install.json"],
         "engine worker target mismatch")
    need(ROOT not in args.out.resolve().parents, "output must be outside checkout")
    os.umask(0o022)
    args.out.mkdir(mode=0o700)
    pending = args.out / "pending"
    pending.mkdir()
    proof = args.out / "proof"
    binder = args.out / "binder"
    order = independent_source(args.engine, binder)
    frozen_checks(binder, args.original_checks, pending / "original-pdf-checks")
    install = unpack(args.inputs, proof, pins, order)
    need(SONAMES["webkit"] in dynamic(args.inputs / "probe"), "probe linkage")
    version = read(ROOT / "package.json")["version"]
    shell = args.out / "shell"
    deb = pending / f"milkup-{version}-linux-deb-private-{args.sha[:12]}.deb"
    with tempfile.TemporaryDirectory(dir=args.out) as tmp:
        base = Path(tmp)
        sdk = base / "sdk"
        extract_runtime(args.inputs / "joint-runtime.tar.gz", args.inputs / "install_manifest.txt", sdk)
        roles(sdk, install)
        env = private_build_env(sdk, base / "pkgconfig", pins["install.json"])
        subprocess.run(["node", "scripts/release/build-candidate.mjs", "linux-private-shell", shell, args.sha],
                       check=True, cwd=ROOT, env=env)
        fresh(proof, pins["sdkProfile"])
        rows, files, deps = assemble(shell / "unassembled.deb", sdk, install, pins["install.json"],
                                     version, base, deb)
    package_sha = digest(deb)
    # The unchanged binder validates the full build and both halves of the
    # same deb. A separate QA runtime or the historical 0ac package cannot pass.
    subprocess.run([sys.executable, "-I", "-B", binder / "bind-nine.py", "--commit", args.sha,
                    "--build", proof, "--install-sha", pins["install.json"], "--package", deb,
                    "--package-sha", package_sha, "--app-elf-sha", rows[APP]["sha256"],
                    "--probe", args.inputs / "probe", "--probe-sha", pins["probe"],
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
               "sourceArchive": UPSTREAM, "joint": JOINT, "pinsSHA256": args.pins_sha}
    write(pending / "manifest.json", receipt)
    manifest = digest(pending / "manifest.json")
    verify(pending, args.sha, manifest)
    check(args.inputs / "joint-runtime.tar.gz", read(args.inputs / "artifacts.json")["joint-runtime.tar.gz"]["sha256"])
    for name in ("artifacts.json", "progress.json", "install_manifest.txt", "probe"):
        check(args.inputs / name, pins[name])
    fresh(proof, pins["sdkProfile"])
    pending.rename(args.out / "deliverable")
    return {"manifestSHA256": manifest, "installer": package_sha, "nativePdfTested": False}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    source = commands.add_parser("check-source")
    source.add_argument("--engine", type=Path, required=True)
    source.add_argument("--original-checks", type=Path, required=True)
    package = commands.add_parser("build")
    for key in ("inputs", "engine", "out", "pins", "original-checks"):
        package.add_argument("--" + key, type=lambda p: Path(p).absolute(), required=True)
    package.add_argument("--pins-sha", required=True)
    package.add_argument("--sha", required=True)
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
                  "checks": checks, "scope": "source identities only", "nativePdfTested": False}
    elif args.command == "build":
        result = build(args)
    else:
        result = verify(args.directory, args.sha, args.manifest_sha, args.installed)
    print(json.dumps(result, indent=2))


if __name__ == "__main__":
    main()
