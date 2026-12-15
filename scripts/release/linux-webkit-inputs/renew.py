"""Reauthenticate the 2.54.4 handoff without executing a build, an installer or a VM."""
import argparse
from datetime import datetime, timezone
import hashlib
import importlib
import inspect
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(HERE.parent))
import compose
import private_webkit

# Only these reviewed Python sources (and no cached bytecode) may enter sys.path.
SCRIPTS = {
    "indices.py": "b2442ae10c4cbe825cd8d22c1206d7082919587dc0071189890d59b64aead375",
    "refresh.py": "c5cbf0e5e4e9b57917acdbe9e96367a3be789320e0e8096b81827ac4c6b66f4e",
    "sources.py": "8bc17d0c7a820082ca854147938a5151b2161cb7d06ebb5dea5660cfda37fb50",
    "materialize.py": "66eda6c50b027a2229a573bfdae3c05bfae33a12d34029ae257ab4c1fc7fb8b4",
    "candidate/run-verified.py": "ae28f233c36c1a217d5336b29cc7264ded2a0ef72090cc5419600c3c0d9d3f37",
}
KEYS = {
    "engine/ubuntu-archive.asc": "85309b698b7bdac6f21de64aa1eaa998470bbd9c8c853ea274d0c27a95013210",
    "debian/archive-key-12-security.asc": "74f81645b4e3156d1e9a88c8dd9259271b89c7099d64af89a2a6996b592faa1f",
    "debian/archive-key-13-security.asc": "844c07d242db37f283afab9d5531270a0550841e90f9f1a9c3bd599722b808b7",
}
SUPPORT = {
    "default": (189, "b37b6be94ec756650f8edf4265ed7132ad1ab23d7bccad079f28c6414e833859"),
    "noto-only": (1, "4426128a6ac877af7b6ac05f1c5a31e1a7410b6c0cbb15f3ce060d95675f9f34"),
}
PREVIOUS = "1580ae9a76def80c09a0d78761f99512176dcc88"
OLD_MANIFEST = "eb586d445d5be9219ec9ec8e66ea53ae8a6469f7dcecc44f83fdecd8fc303497"
SUITES = ("resolute", "resolute-updates", "resolute-security", "trixie-security")


def require(ok, message):
    if not ok:
        raise ValueError(message)


def sha(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def checked(path, digest):
    require(path.resolve(strict=True) == path and sha(path) == digest, f"changed input {path.name}")
    return path


def copy(src, dest):
    dest.parent.mkdir(parents=True, exist_ok=True)
    with src.open("rb") as source, dest.open("xb") as target:
        shutil.copyfileobj(source, target, 1024**2)


def load_tools(sdk, out, replay):
    tools = out / "tools"
    tools.mkdir()
    for name, digest in SCRIPTS.items():
        p = tools / Path(name).name
        copy(sdk / name, p)
        checked(p, digest)
    sys.path.insert(0, str(tools))
    ix = importlib.import_module("indices")
    ix.W = out
    ix.OLD = sdk.parent / "linux-pdf-renew-a10fafe3-20261209"
    ix.P = ix.OLD / "packet"
    for name, digest in KEYS.items():
        checked(ix.P / name, digest)
    if os.name != "nt":
        ix.GPG = Path("/usr/bin/gpg")
    require(ix.GPG.is_file(), "GnuPG missing")
    ix.link = copy  # the review set must never share writable hardlinks
    fetch = ix.fetch

    def metadata_only(url, dest, bound, exact=None):
        require(0 < bound <= 24 * 1024**2, "unexpected metadata size")
        if exact:
            require(url.endswith("/by-hash/SHA256/" + exact[1]), "unbound metadata URL")
        else:
            require(url.endswith("/InRelease"), "only signed release metadata may be fetched")
        if replay:
            src = replay / dest.relative_to(out)
            require(src.is_file() and src.stat().st_size <= bound, "missing offline metadata")
            if exact:
                require((src.stat().st_size, sha(src)) == exact, "wrong offline metadata")
            copy(src, dest)
        else:
            fetch(url, dest, bound, exact)

    ix.fetch = metadata_only
    ref = importlib.import_module("refresh")
    ref.B = sdk.parent
    ref.STOCK = ref.B / "installed-output-trace-0ac185ab/stock-rebuild"
    ref.SRC = ref.STOCK / "pdf-build-2544-ubuntu"
    ref.HOST = ref.B / "hosted-joint-2544-1580ae9a-draft/candidate"
    return ix, ref, importlib.import_module("sources")


def envelopes(seeds, out):
    for suite in SUITES:
        dest = (out / "debian" if suite == "trixie-security" else out / "official/dists" / suite)
        src = seeds / (suite + ".InRelease")
        require(0 < src.stat().st_size <= 2 * 1024**2, "invalid InRelease size")
        copy(src, dest / "InRelease")


def authenticate(ix, ref, src, out):
    archive = out / "official"
    ix.metadata(archive, "official")
    src.source(archive)
    ref.closure(archive)
    return ix.read(out / "official-packages-receipt.json"), ix.read(out / "official-sources-receipt.json")


def package_spec(row):
    return tuple(row[k] for k in ("Package", "Version", "Architecture", "Filename", "Size", "SHA256"))


def support_selection(rows, origins):
    refreshed, missing = [], []
    for row in rows:
        known = origins.get(package_spec(row), [])
        if not known:
            missing.append(row)
            continue
        current = row["suite"], row["component"]
        suite, component = current if current in known else known[0]
        refreshed.append({**row, "suite": suite, "component": component})
    return refreshed, missing


def support(ix, ref, out):
    base = ref.B / "guest-seat-closure-2544-1580"
    locked = {}
    for name, (size, digest) in SUPPORT.items():
        path = checked(base / name / "packages.json", digest)
        rows = ix.read(path)
        require(len(rows) == size, f"invalid {name} count")
        for row in rows:
            body = checked(path.parent / "debs" / (row["SHA256"] + ".deb"), row["SHA256"])
            require(body.stat().st_size == row["Size"], f"invalid {name} payload length")
        locked[name] = rows

    names = {b"Package: " + row["Package"].encode() for rows in locked.values() for row in rows}
    origins = {}
    receipt = ix.read(out / "official/receipt.json")
    for index in receipt["indexes"]:
        suite, comp = index["suite"], index["component"]
        path = out / "official/dists" / suite / comp / "binary-amd64/Packages.xz"
        for record in ref.records(path, (index["size"], index["sha256"]), (index["bytes"], index["raw"])):
            if record.split(b"\n", 1)[0] in names:
                fields = ref.subset(record, {k.encode() for k in ref.KEYS})
                fields["Size"] = int(fields["Size"])
                origins.setdefault(package_spec(fields), []).append((suite, comp))

    summary = {}
    for name, rows in locked.items():
        selected, missing = support_selection(rows, origins)
        dest = out / (name + "-packages.json")
        ix.save(dest, selected)
        summary[name] = dict(checked=len(rows), exactSigned=len(selected), missing=missing,
                             priorSHA256=SUPPORT[name][1], sha256=sha(dest))
    ix.active(receipt)
    ix.save(out / "support.json", summary)
    return summary


def valid_until(packages, sources, seat, now):
    require(packages["freshSignedCount"] == packages["cacheCount"] == 909
            and packages["missingPriorIdentities"] == 0
            and packages["exactSignedPerRole"] == {"sdk": 839, "guest": 243, "qemu": 113, "compiler": 6},
            "incomplete build package coverage")
    require(sources["ubuntuStock"]["installedVersionSigned"] and sources["debianLegacy"]["oldTarSigned"],
            "missing signed source identities")
    for name, (size, _) in SUPPORT.items():
        require(seat[name]["checked"] == seat[name]["exactSigned"] == size and not seat[name]["missing"],
                f"incomplete {name} coverage")
    dates = [packages["deadline"], sources["ubuntuStock"]["deadline"], sources["debianLegacy"]["deadline"]]
    cutoff = min(datetime.fromisoformat(d) for d in dates)
    require(now < cutoff, "signed inputs expired")
    return cutoff.isoformat()


def substitute(data, old, new):
    require(data.count(old.encode()) == 1, "unexpected number of target bindings")
    return data.replace(old.encode(), new.encode())


def signed_releases(sdk, releases, debian):
    """Run inside recheck-inputs after entry.check() verifies the profile and every key digest."""
    anchors = {debian / name: fp for name, fp in sdk.SECURITY_KEYS.items()}
    if len(anchors) != 2 or len(set(anchors.values())) != 2:
        raise ValueError("two distinct Debian security archive keys required")
    security = sdk.verified_inrelease(debian / "trixie-security.InRelease", anchors, "debian-security")
    expected = ("Debian", "Debian-Security", "stable-security", "trixie-security")
    if tuple(security[k] for k in ("Origin", "Label", "Suite", "Codename")) != expected:
        raise ValueError("unexpected Debian security suite")
    sdk.m.dates(security)
    return {**releases, "trixie-security": security}


def recheck_source(data, cutoff):
    # Keep the original Ubuntu checks and deadline calculation. Include a freshly
    # verified Debian release in that calculation without changing the SDK's Ubuntu set.
    text = substitute(data, "profile=entry.check()", inspect.getsource(signed_releases) + "\nprofile=entry.check()")
    text = substitute(text, "for suite,release in releases.items():",
                      "for suite,release in signed_releases(sdk, releases, Path('/diag/profile/debian')).items():")
    marker = "    result=dict(utc=datetime.now(timezone.utc).isoformat(),profile=entry.PROFILE,"
    text = substitute(text, marker,
                      f"    if min(deadlines).isoformat() != {cutoff!r} or datetime.now(timezone.utc) >= min(deadlines):\n"
                      "        raise ValueError('joint release deadline changed or expired')\n" + marker)
    compile(text, "recheck-inputs.py", "exec")
    return text


def bind_worker(root, manifest, changes, commit, cutoff):
    def rewrite(name, transform):
        path = root / "inputs" / name
        row = manifest["files"][name]
        previous = row["sha256"]
        checked(path, previous)
        data = transform(path.read_bytes())
        compile(data, name, "exec")
        path.write_bytes(data)
        row.update(bytes=len(data), sha256=sha(path))
        return previous, row["sha256"]

    recheck = rewrite("stock/recheck-inputs.py", lambda b: recheck_source(b, cutoff))
    native = rewrite("stock/pdf-build-2544-ubuntu/native-full.py", lambda b: substitute(b, *recheck))
    require(native[0] == changes["native"], "different native worker")
    changes.update(recheck=recheck[1], native=native[1])
    # This only labels a future build target. It never relabels prior build results.
    rewrite("joint_worker.py", lambda b: substitute(substitute(b, *native),
                                                   "APP = '" + PREVIOUS + "'", "APP = '" + commit + "'"))
    manifest["targetApplication"] = commit


def bind_composition(root, manifest):
    inputs = root / "inputs"
    engine = inputs / compose.PREFIX
    require(manifest["joint"] == compose.BASE and manifest["source"] == compose.SOURCE,
            "unexpected engine input")
    additions = {name: compose.read_file(HERE / "patches" / name) for name in compose.LOCAL_PATCHES}
    archive = compose.compose(engine, additions)
    require(compose.sha(archive) == private_webkit.JOINT, "unreviewed joint series")
    updates = {
        compose.PREFIX + compose.ARCHIVE: archive,
        compose.PREFIX + "joint.py": compose.read_file(HERE / "joint.py"),
        "joint_worker.py": substitute(compose.read_file(inputs / "joint_worker.py"),
                                      compose.BASE, private_webkit.JOINT),
    }
    for name, data in updates.items():
        row = manifest["files"][name]
        path = checked(inputs / name, row["sha256"])
        if name.endswith(".py"):
            compile(data, name, "exec")
        path.write_bytes(data)
        row.update(bytes=len(data), sha256=sha(path))
    with tempfile.TemporaryDirectory() as tmp:
        order = private_webkit.independent_source(engine, Path(tmp))
    require(order[9:] == [[name, compose.sha(data)] for name, data in additions.items()],
            "incorrect local source binding")
    manifest["joint"] = private_webkit.JOINT
    return {"base": compose.BASE, "archive": manifest["joint"], "patches": order}


def resource_commands(data, commit, gate_sha, trace_sha):
    require(re.fullmatch("[0-9a-f]{40}", commit) and
            all(re.fullmatch("[0-9a-f]{64}", value) for value in (gate_sha, trace_sha)),
            "invalid native build binding")
    start = "    run(ns+['--',*py,loc+'trace.py'],out/'trace-driver.log',work,live=out)"
    prepare = f"""    check(sha(HERE/'build_resources.py')=='{gate_sha}', 'wrong resource controller')
    check(sha(HERE/'trace.py')=='{trace_sha}', 'wrong trace entry')
    capacity=Path('/run/milkup-capacity')
    if capacity.exists():
        check(capacity.is_dir() and capacity.resolve(strict=True)==capacity and
              capacity.stat().st_uid==0 and not capacity.stat().st_mode & 0o022, 'unsafe host monitor')
        (exe/'host-capacity').mkdir()
        ns+=['--ro-bind',str(capacity),'/work/host-capacity']
"""
    data = substitute(data, start, prepare + start)
    return substitute(data, "['--','/usr/bin/cmake','--build','/work/build','--parallel','1']",
                       f"['--',*py,loc+'build_resources.py','build','{commit}']")


def gir_launcher(build):
    # g-ir-scanner creates both preprocessor files and a linked helper in
    # getcwd(), even when TMPDIR is set. Keep the authenticated source read-only.
    scanner = build.parent / "milkup-g-ir-scanner"
    body = (b"#!/bin/sh\nset -eu\ncd /work/build\n"
            b"exec /usr/bin/python3 -I -B /diag/pdf-build-2544-ubuntu/build_resources.py "
            b'link /usr/bin/x86_64-linux-gnu-g-ir-scanner "$@"\n')
    with scanner.open("xb") as stream:
        stream.write(body)
    scanner.chmod(0o555)
    return scanner, body


def verify_gir_rules(build, scanner, body):
    if scanner.is_symlink() or scanner.read_bytes() != body:
        raise ValueError("changed GObject introspection launcher")
    expected = {"JavaScriptCore", "WebKit2", "WebKit2WebExtension"}
    with (build / "build.ninja").open(encoding="utf-8") as graph:
        for line in graph:
            if not line.startswith("  COMMAND = ") or " --namespace=" not in line:
                continue
            fields = line.split()
            namespaces = [arg.split("=", 1)[1] for arg in fields if arg.startswith("--namespace=")]
            if len(namespaces) != 1 or namespaces[0] not in expected:
                raise ValueError("unexpected GObject introspection target")
            name = namespaces[0]
            required = {str(scanner), "--warn-all", "--warn-error", "--sources-top-dirs=/source",
                        f"--library-path={build}/lib", f"--output={build}/{name}-4.1.gir"}
            if not required.issubset(fields):
                raise ValueError(f"unbound GObject introspection rule for {name}")
            expected.remove(name)
    if expected:
        raise ValueError("missing GObject introspection rules: " + ", ".join(sorted(expected)))


def resource_trace(data):
    # CMake records compiler and linker launchers in the existing traced graph.
    # The command arguments and the release flags of every target are unchanged.
    options = [f"-DCMAKE_{language}_{kind}_LAUNCHER:STRING=/usr/bin/python3;-I;-B;"
               f"/diag/pdf-build-2544-ubuntu/build_resources.py;{role}"
               for language in ("C", "CXX") for kind, role in (("COMPILER", "compile"), ("LINKER", "link"))]
    start = "summary=run_traced(args,"
    setup = (inspect.getsource(gir_launcher) + "\n" + inspect.getsource(verify_gir_rules) +
             "\nscanner, scanner_body = gir_launcher(build)\n"
             "args.append('-DGI_SCANNER_EXE:FILEPATH=' + str(scanner))\n"
             "args.extend(" + repr(options) + ")\n")
    data = substitute(data, start, setup + start)
    finish = "require_complete(summary)"
    return substitute(data, finish, finish + "\nverify_gir_rules(build, scanner, scanner_body)")


def bind_resources(root, manifest, changes, commit):
    files = manifest["files"]
    name = compose.PREFIX + "build_resources.py"
    require(name not in files and len(files) == 1249, "unexpected resource inputs")
    gate = root / "inputs" / name
    copy(HERE / "build_resources.py", gate)
    compile(gate.read_bytes(), name, "exec")
    gate_sha = sha(gate)
    files[name] = dict(bytes=gate.stat().st_size, sha256=gate_sha)

    def rewrite(name, transform):
        row = files[name]
        path = checked(root / "inputs" / name, row["sha256"])
        data = transform(path.read_bytes())
        compile(data, name, "exec")
        path.write_bytes(data)
        row.update(bytes=len(data), sha256=sha(path))
        return row["sha256"]

    trace = rewrite(compose.PREFIX + "trace.py", resource_trace)
    previous = changes["native"]
    require(previous == files[compose.PREFIX + "native-full.py"]["sha256"], "different native worker")
    native = rewrite(compose.PREFIX + "native-full.py",
                     lambda b: resource_commands(b, commit, gate_sha, trace))
    rewrite("joint_worker.py", lambda b: substitute(b, previous, native))
    changes["native"] = native
    return dict(controller=gate_sha, trace=trace, maxCompilerJobs=2)


def stage(ix, out, commit, cutoff):
    materialize = importlib.import_module("materialize")
    materialize.main()
    root = out / "candidate"
    manifest = root / "input-manifest.json"
    m = ix.read(manifest)
    changes = ix.read(root / "changes.json")
    require(m["targetApplication"] == PREVIOUS and m["deadline"] == cutoff
            and changes["manifest"] == sha(manifest), "unexpected predecessor or expiry")
    bind_worker(root, m, changes, commit, cutoff)
    changes["composition"] = bind_composition(root, m)
    changes["resources"] = bind_resources(root, m, changes, commit)
    ix.save(manifest, m)
    changes.update(manifest=sha(manifest), targetApplication=commit, previousTarget=PREVIOUS)
    ix.save(root / "changes.json", changes)
    launcher = root / "run-verified.py"
    template = checked(out / "tools/run-verified.py", SCRIPTS["candidate/run-verified.py"])
    script = substitute(template.read_bytes(), OLD_MANIFEST, sha(manifest))
    launcher.write_bytes(substitute(script, "complete 1580 joint", "complete joint"))
    run = subprocess.run([sys.executable, "-I", "-B", str(launcher), "--check-only"],
                         check=True, text=True, capture_output=True)
    check = json.loads(run.stdout)
    require(check["app"] == commit and check["manifest"] == sha(manifest) and check["deadline"] == cutoff
            and check["nativeBuild"] is False and check["files"] == 1250, "incorrect staged generation")
    ix.save(out / "candidate-check.json", check)
    return dict(launcher=sha(launcher), manifest=sha(manifest), profile=m["profile"], joint=m["joint"],
                files=check["files"], resources=changes["resources"], binder=changes["unchangedBinder"],
                originalInputLock=changes["unchanged29InputLock"],
                originChanges=len(changes["packageOriginChanges"]))


def finish(ix, ref, out, packages, sources, args):
    seat = support(ix, ref, out)
    now = lambda: datetime.now(timezone.utc)
    cutoff = valid_until(packages, sources, seat, now())
    require(sources["joint"] == compose.BASE, "signed source check used a different patch base")
    staged = stage(ix, out, args.commit, cutoff) if args.stage else None
    valid_until(packages, sources, seat, now())
    summary = dict(targetApplication=args.commit, checked=now().isoformat(), validBefore=cutoff,
                   upstream=sources["upstream"], baseSeries=sources["joint"],
                   joint=staged["joint"] if staged else None, cache=packages["cacheCount"],
                   support=seat, candidate=staged, method="offline" if args.replay else "official",
                   checks={name: sha(out / name) for name in (
                       "official/receipt.json", "official-packages-receipt.json",
                       "official-sources-receipt.json", "support.json")},
                   verifier=sha(Path(__file__)), linuxInputReplay=False, applicationPackageVerified=False,
                   engineBuilt=False, guestBooted=False, pdfAcceptance=False)
    ix.save(out / "receipt.json", summary)
    print(json.dumps(summary))


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--sdk", type=Path, required=True, help="retained sdk2544-refresh-20261211 directory")
    p.add_argument("--out", type=Path, required=True, help="new private directory")
    p.add_argument("--commit", required=True, help="full target application commit")
    p.add_argument("--stage", action="store_true", help="create a fresh candidate input tree from local bytes")
    inputs = p.add_mutually_exclusive_group()
    inputs.add_argument("--envelopes", type=Path, help="four SUITE.InRelease files, fetch indexes by hash")
    inputs.add_argument("--replay", type=Path, help="prior output, offline and subject to current expiry")
    args = p.parse_args()
    require(sys.flags.isolated and sys.dont_write_bytecode and __debug__, "use python -I -B")
    require(re.fullmatch("[0-9a-f]{40}", args.commit) and not args.commit.startswith("0ac185ab"),
            "expected a full application commit, not the frozen diagnostic build")
    sdk = args.sdk.resolve(strict=True)
    out = args.out.resolve()
    require(not out.is_relative_to(sdk.parent), "keep output separate from original handoff")
    out.mkdir()
    if args.envelopes:
        envelopes(args.envelopes, out)
    ix, ref, src = load_tools(sdk, out, args.replay)
    packages, sources = authenticate(ix, ref, src, out)
    finish(ix, ref, out, packages, sources, args)


if __name__ == "__main__":
    main()
