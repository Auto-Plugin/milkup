"""Capture just the three native engine cases of an already prepared nine-case session.

Use a trusted clean checkout, an installed private candidate, a dedicated
ordinary-user graphical session with no network, and externally recorded pins.
This does not install software, prepare a session, or evaluate any output.
"""
import argparse
import fcntl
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


SESSION_FILES = {"case.json", "input.html", "begin.json", "mapped.json",
                 "result.pdf", "ui-proof", "result.json"}
OBSERVATIONS = {"before.json", "after.json", "control.log", "stderr.log"}


def content(directory, names):
    need(directory.resolve(strict=True) == directory and
         {p.name for p in directory.iterdir()} == names, "unexpected case contents")
    return {name: pkg.digest(directory / name) for name in sorted(names)}


def completed_case(args, mode):
    case, out = args.session / mode, args.out / mode
    session_files = content(case, SESSION_FILES)
    observations = content(out, OBSERVATIONS)
    mapped = pkg.checked_json(case / "mapped.json", session_files["mapped.json"])
    end = pkg.checked_json(case / "result.json", session_files["result.json"])
    need(end["mode"] == mode and end["buildSHA256"] == args.identity_sha
         and end["pdfSHA256"] == session_files["result.pdf"]
         and end["uiProofSHA256"] == session_files["ui-proof"]
         and end["fixtureSHA256"] == session_files["input.html"], "inconsistent sealed output")
    capture = {"pid": mapped["owner"]["pid"], "web": mapped["renderer"]["pid"],
               "beforeSHA256": observations["before.json"], "afterSHA256": observations["after.json"],
               "resultSHA256": session_files["result.json"]}
    return {"capture": capture, "sessionFiles": session_files, "observations": observations}


def session_binding(args, first, stamps):
    def location(path):
        info = path.stat()
        return [str(path), info.st_dev, info.st_ino]

    return {"format": "milkup-engine-session-v1", "installation": first,
            "boot": (PROC / "sys/kernel/random/boot_id").read_text().strip(),
            "uid": os.getuid(), "session": location(args.session), "observations": location(args.out),
            "sessionSHA256": pkg.digest(args.session / "session.json"),
            "initialSHA256": pkg.digest(args.out / "installed-before.json"),
            "probe": str(args.probe), "executableStamps": {k: list(v) for k, v in stamps.items()}}


def checkpoint_name(index):
    return f"checkpoint-{index:02d}.json"


def resume_prefix(args, context):
    # Each link binds the previous receipt's exact bytes. The caller supplies
    # the head digest from the original capture log, never from this directory.
    if args.resume_sha is None:
        return {}, None
    entries = {p.name for p in args.out.iterdir()}
    count = sum(checkpoint_name(i) in entries for i in range(1, len(MODES) + 1))
    need(count > 0 and entries == {"installed-before.json", *MODES[:count],
                                   *(checkpoint_name(i) for i in range(1, count + 1))},
         "incomplete, dirty or already finalized capture directory")
    records = {}
    previous = None
    for i, mode in enumerate(MODES[:count], 1):
        path = args.out / checkpoint_name(i)
        current = args.resume_sha if i == count else pkg.digest(path)
        record = pkg.checked_json(path, current)
        item = completed_case(args, mode)
        need(record == {"context": context, "previousSHA256": previous, "mode": mode,
                        "sealed": item}, "foreign session, changed evidence or broken prefix")
        records[mode] = item
        previous = current
    return records, previous


def capture_cases(args, first, session, files, stamps, package, binding):
    context = session_binding(args, first, stamps)
    records, previous = resume_prefix(args, context)
    if args.stop_after:
        need(MODES.index(args.stop_after) >= len(records), "requested case already sealed")
    remaining = MODES[len(records):]
    for mode in remaining:
        content(args.session / mode, {"case.json", "input.html"})

    for mode in remaining:
        result = drive(args, mode, files, stamps, package, binding)
        # drive returns only after the original seal, successful process exit
        # and closed observation logs. Never reopen a completed case for writing.
        item = completed_case(args, mode)
        need(result == item["capture"] and session_binding(args, first, stamps) == context,
             "session changed during capture")
        record = {"context": context, "previousSHA256": previous, "mode": mode, "sealed": item}
        target = args.out / checkpoint_name(len(records) + 1)
        temporary = args.out / ".pending-checkpoint"
        pkg.write(temporary, record)
        os.link(temporary, target)
        temporary.unlink()
        previous = pkg.digest(target)
        records[mode] = item
        print(f"engine-checkpoint {mode} {previous}", flush=True)
        if args.stop_after == mode:
            return

    last = pkg.verify(args.directory, args.sha, args.manifest_sha, installed=True)
    need(last == first and pkg.read(args.session / "session.json") == session
         and session_binding(args, first, stamps) == context, "session changed")
    for mode in MODES:
        need(completed_case(args, mode) == records[mode], "changed sealed evidence")
    pkg.write(args.out / "installed-after.json", last)
    pkg.write(args.out / "engine-captures.json", {
        "scope": "three engine captures only", "session": session, "sourceSha": args.sha,
        "manifestSHA256": args.manifest_sha, "packageSHA256": first["deb"],
        "captures": {mode: item["capture"] for mode, item in records.items()},
        "checkpointSHA256": previous, "nineCasesEvaluated": False, "applicationCasesRunByThisTool": False})


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for key in ("session", "directory", "out", "probe"):
        parser.add_argument("--" + key, type=lambda s: Path(s).absolute(), required=True)
    for key in ("sha", "manifest-sha", "identity-sha"):
        parser.add_argument("--" + key, required=True)
    parser.add_argument("--resume-sha", help="independently recorded SHA-256 of the last complete case")
    parser.add_argument("--stop-after", choices=MODES[:-1], help="pause after a complete sealed case")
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
    fd = os.open(args.session, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        capture_session(args)
    finally:
        os.close(fd)


def capture_session(args):
    need(args.out.resolve() == args.out, "real observation path required")
    first = pkg.verify(args.directory, args.sha, args.manifest_sha, installed=True)
    if args.resume_sha is None:
        args.out.mkdir()
        pkg.write(args.out / "installed-before.json", first)
    else:
        need(args.out.is_dir() and args.out.stat().st_uid == os.getuid() and
             pkg.read(args.out / "installed-before.json") == first, "different initial installation")
    manifest = pkg.checked_json(args.directory / "manifest.json", args.manifest_sha)
    identity = pkg.checked_json(args.directory / "bound/identity.json", args.identity_sha)
    session = pkg.read(args.session / "session.json")
    need(first["identitySHA256"] == args.identity_sha == session["buildSHA256"]
         and identity["contractSHA256"] == session["contractSHA256"], "mixed package or session")
    for mode in MODES:
        case = args.session / mode
        need(case.resolve(strict=True) == case, "invalid engine case path")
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
    capture_cases(args, first, session, files, stamps, package, manifest["binding"])


if __name__ == "__main__":
    main()
