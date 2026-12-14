"""Capture just the three native engine cases of an already prepared nine-case session.

Use a trusted clean checkout, an installed private candidate, a dedicated
ordinary-user graphical session with no network, and externally recorded pins.
This does not install software, prepare a session, or evaluate any output.
"""
import argparse
import importlib.util
import os
from pathlib import Path
import platform
import selectors
import subprocess
import sys
import time

ROOT = Path(__file__).resolve().parents[3]
PROC = Path("/proc")
MODES = ("engine-links", "engine-no-links", "engine-radical")


def local_module(name, relative):
    spec = importlib.util.spec_from_file_location(name, ROOT / relative)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


pkg = local_module("pkg", "scripts/release/private_webkit.py")
maps = local_module("maps", "tests/helpers/private_webkit_maps.py")
need = pkg.need


def snapshot(pid, birth, files, stamps):
    tree = maps.descendants(PROC, pid, birth)
    web = [key for key, row in tree.items() if Path(row[2]).name.startswith("WebKitWebProcess")]
    need(len(web) == 1, "expected one WebProcess in the probe's tree")
    uid = os.getuid()
    owner = maps.sample(PROC / str(pid), birth, "probe", files, stamps, uid)
    renderer = maps.sample(PROC / str(web[0]), tree[web[0]][1], "web", files, stamps, uid,
                           owner["mountNamespace"])
    for key, (path, _) in files.items():
        need(maps.stamp(Path(path).lstat()) == stamps[key], "changed executable or library")
    need(maps.descendants(PROC, pid, birth) == tree, "process tree changed during observation")
    return {"owner": owner, "renderer": renderer, "observedNs": time.time_ns(),
            "boot": (PROC / "sys/kernel/random/boot_id").read_text().strip()}


def drive(args, mode, files, stamps, package, binding):
    case = args.session / mode
    out = args.out / mode
    out.mkdir()
    bound = args.directory / "bound"
    with (out / "control.log").open("xb") as transcript, (out / "stderr.log").open("xb") as errors:
        def log(message):
            transcript.write(str(time.time_ns()).encode() + b" " + message + b"\n")
            transcript.flush()

        pkg.check(args.probe, files["probe"][1])
        proc = subprocess.Popen([args.probe, case], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                stderr=errors, bufsize=0)
        try:
            def admit(action, *extra):
                # The frozen admission script remains the only writer of the
                # original begin/mapped/result records. Never synthesize them.
                script = bound / "admission.py"
                pkg.check(script, binding["admission.py"])
                log(b"admission " + action.encode())
                subprocess.run([sys.executable, "-I", "-B", script, action, args.session,
                                "--build", bound / "identity.json", "--build-sha", args.identity_sha,
                                "--package", package, "--mode", mode, "--owner", str(proc.pid), *extra],
                               stdin=subprocess.DEVNULL, stdout=transcript, stderr=errors,
                               timeout=90, check=True)

            pending = bytearray()
            with selectors.DefaultSelector() as events:
                events.register(proc.stdout, selectors.EVENT_READ)

                def expect(event):
                    deadline = time.monotonic() + 60
                    while b"\n" not in pending:
                        need(events.select(max(0, deadline - time.monotonic())), "missing probe event")
                        part = os.read(proc.stdout.fileno(), 1024)
                        need(part and len(pending) + len(part) <= 4096, "truncated or oversized event")
                        pending.extend(part)
                    end = pending.index(b"\n")
                    line = bytes(pending[:end])
                    del pending[:end + 1]
                    log(line)
                    need(line == f"{event} pid={proc.pid} mode={mode}".encode(), "wrong probe event")

                def send(command):
                    log(b"> " + command)
                    need(proc.stdin.write(command + b"\n") == len(command) + 1, "short control write")

                expect("READY")
                birth = maps.process_stat(PROC / str(proc.pid))[1]
                admit("begin")
                send(b"LOAD")
                expect("LOADING")
                expect("LOADED")
                before = snapshot(proc.pid, birth, files, stamps)
                pkg.write(out / "before.json", before)
                web = before["renderer"]
                admit("observe", "--web", str(web["pid"]))
                mapped = pkg.read(case / "mapped.json")
                need(mapped["owner"]["start"] == birth and mapped["renderer"]["start"] == web["start"]
                     and mapped["renderer"]["pid"] == web["pid"], "observation belongs to another process")
                send(b"PRINT")
                expect("PRINTING")
                expect("PRINTED")
                after = snapshot(proc.pid, birth, files, stamps)
                pkg.write(out / "after.json", after)
                need(all(before[key] == after[key] for key in ("owner", "renderer", "boot")),
                     "different owner or renderer after printing")
                admit("seal")
                send(b"QUIT")
                need(proc.wait(timeout=15) == 0, "probe failed to exit cleanly")
                log(b"probe exited 0")
            return {"pid": proc.pid, "web": web["pid"], "resultSHA256": pkg.digest(case / "result.json"),
                    "beforeSHA256": pkg.digest(out / "before.json"),
                    "afterSHA256": pkg.digest(out / "after.json")}
        finally:
            proc.stdin.close()
            proc.stdout.close()
            if proc.poll() is None:
                try:
                    proc.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    proc.kill()
                    proc.wait()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for key in ("session", "directory", "out", "probe"):
        parser.add_argument("--" + key, type=lambda s: Path(s).absolute(), required=True)
    for key in ("sha", "manifest-sha", "identity-sha"):
        parser.add_argument("--" + key, required=True)
    args = parser.parse_args()
    need(sys.flags.isolated and sys.dont_write_bytecode, "run python3 -I -B")
    need(sys.platform == "linux" and os.getuid() == os.geteuid() != 0 and platform.machine() == "x86_64",
         "ordinary Linux amd64 account required")
    release = platform.freedesktop_os_release()
    need(release["ID"] == "ubuntu" and release["VERSION_ID"] == "26.04", "Ubuntu 26.04 required")
    need({p.name for p in Path("/sys/class/net").iterdir()} == {"lo"}, "offline guest required")
    need(not any(name.startswith((b"LD_", b"DYLD_", b"FONTCONFIG_")) or name in maps.OVERRIDES
                 for name in os.environb), "loader, font or sandbox override")
    need(subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=ROOT,
                                 text=True, env=pkg.tools_env()).strip() == pkg.commit(args.sha) and
         not subprocess.check_output(["git", "status", "--porcelain"], cwd=ROOT, env=pkg.tools_env()),
         "clean checkout of the packaged commit required")
    need(args.session.resolve(strict=True) == args.session and args.probe.resolve(strict=True) == args.probe,
         "use real absolute session and probe paths")
    need(not any(args.out.resolve().is_relative_to(p.resolve()) for p in (args.session, args.directory, ROOT)),
         "store observations outside the session, package and checkout")
    os.umask(0o077)
    args.out.mkdir()
    first = pkg.verify(args.directory, args.sha, args.manifest_sha, installed=True)
    pkg.write(args.out / "installed-before.json", first)
    manifest = pkg.checked_json(args.directory / "manifest.json", args.manifest_sha)
    identity = pkg.checked_json(args.directory / "bound/identity.json", args.identity_sha)
    session = pkg.read(args.session / "session.json")
    need(first["identitySHA256"] == args.identity_sha == session["buildSHA256"]
         and identity["contractSHA256"] == session["contractSHA256"], "mixed package or session")
    for mode in MODES:
        case = args.session / mode
        need(case.resolve(strict=True) == case and {p.name for p in case.iterdir()} ==
             {"input.html", "case.json"}, "engine case already started or not prepared")
        cfg = pkg.read(case / "case.json")
        need(cfg["mode"] == mode and cfg["session"] == session["id"] and cfg["input"] == "input.html"
             and cfg["buildSHA256"] == args.identity_sha, "wrong case")
    pkg.check(args.probe, identity["engineProbeELF"])
    pkg.probe_linkage(args.probe, pkg.probe_identity(args.sha, first["installSHA256"],
                                                   pkg.digest(ROOT / pkg.PROBE_SOURCE)))
    files = maps.candidate(args.directory, args.manifest_sha, args.sha)
    stamps = {key: maps.installed(*value) for key, value in files.items()}
    files["probe"] = (str(args.probe), identity["engineProbeELF"])
    info = args.probe.stat()
    need(info.st_uid in (0, os.getuid()) and not info.st_mode & 0o6022, "unprotected probe")
    stamps["probe"] = maps.stamp(info)
    package = args.directory / manifest["installer"]["name"]
    records = {mode: drive(args, mode, files, stamps, package, manifest["binding"]) for mode in MODES}
    last = pkg.verify(args.directory, args.sha, args.manifest_sha, installed=True)
    pkg.write(args.out / "installed-after.json", last)
    need(last == first and pkg.read(args.session / "session.json") == session, "session changed")
    pkg.write(args.out / "engine-captures.json", {
        "scope": "three engine captures only", "session": session, "sourceSha": args.sha,
        "manifestSHA256": args.manifest_sha, "packageSHA256": first["deb"], "captures": records,
        "nineCasesEvaluated": False, "applicationCasesRunByThisTool": False})


if __name__ == "__main__":
    main()
