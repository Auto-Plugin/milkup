"""Admit at most two compiler tasks in the offline WebKit GTK build."""
import contextlib
import datetime as dt
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import re
import shutil
import subprocess
import sys
import time

GIB = 1 << 30
LOW = 4 * GIB
HIGH = 6 * GIB
LOG_LIMIT = 15 * 1024 * 1024
DIRECTORY = Path("/work")
BUILD = DIRECTORY / "build"
EVIDENCE = Path("/evidence")
STATE = DIRECTORY / ".build-resources"
LOG = EVIDENCE / "build-resources.jsonl"
LAUNCHER = PurePosixPath("/diag/pdf-build-2544-ubuntu/build_resources.py")
HOST = DIRECTORY / "host-capacity/parallel"
HEARTBEAT_NS = 15 * 1000**3


def require(ok, reason):
    if not ok:
        raise ValueError(reason)


def available():
    info = Path("/proc/meminfo").read_text()
    return int(re.search(r"^MemAvailable:\s+(\d+) kB$", info, re.M)[1]) * 1024


def utc():
    return dt.datetime.now(dt.timezone.utc)


def host_allows_second(path=HOST, now_ns=None):
    try:
        with path.open("rb") as stream:
            record = stream.read(65)
        heartbeat = re.fullmatch(rb"([0-9]{1,20}) ([01])\n", record)
        now_ns = time.monotonic_ns() if now_ns is None else now_ns
        return bool(heartbeat and heartbeat[2] == b"1" and
                    0 <= now_ns - int(heartbeat[1]) < HEARTBEAT_NS)
    except OSError:
        return False


def limits(state, memory, allow):
    state["hostAllowsSecond"] = allow
    if state["limit"] == 2 and (memory < LOW or not allow):
        state["limit"] = 1
        state["firstReduction"] = state["firstReduction"] or ("guest" if memory < LOW else "host")
        return "reduce"
    if state["limit"] == 1 and state["maxJobs"] == 2 and memory >= HIGH and allow:
        state["limit"] = 2
        return "restore"
    return None


def can_start(state, role, memory):
    active = state["active"]
    if state["waitingLinks"] and role != "link":
        return False
    if not active:
        return True
    # Never cancel a running translation unit. Under pressure the second slot
    # drains before another job can start. A linker gets both slots to itself.
    return (role == "compile" and "link" not in active.values() and
            len(active) < state["limit"] and memory >= HIGH)


def report(state, event, memory, **extra):
    row = dict(utc=utc().isoformat(), ms=(time.monotonic_ns() - state["startNs"]) // 1000000,
               event=event, availableBytes=memory, diskBytes=shutil.disk_usage(DIRECTORY).free,
               limit=state["limit"], active=len(state["active"]), hostAllowsSecond=state["hostAllowsSecond"], **extra)
    data = (json.dumps(row, separators=(",", ":")) + "\n").encode()
    with LOG.open("ab") as stream:
        require(stream.tell() + len(data) <= LOG_LIMIT, "resource log too large")
        stream.write(data)


@contextlib.contextmanager
def locked():
    import fcntl
    with STATE.open("r+") as stream:
        fcntl.flock(stream.fileno(), fcntl.LOCK_EX)
        state = json.load(stream)
        memory = available()
        require(utc() < dt.datetime.fromisoformat(state["deadline"]), "expired SDK")
        changed = limits(state, memory, host_allows_second())
        if changed:
            report(state, changed, memory, reason="guest" if state["hostAllowsSecond"] else "host")
        yield state, memory
        stream.seek(0)
        json.dump(state, stream, separators=(",", ":"))
        stream.truncate()
        stream.flush()


def command(role, argv):
    import fcntl
    if not STATE.exists():
        # CMake probes run before the build graph is sealed.
        require(not (EVIDENCE / "trace-receipt.json").exists(), "missing build controller")
        with (DIRECTORY / ".configure-compiler-lock").open("a") as stream:
            fcntl.flock(stream.fileno(), fcntl.LOCK_EX)
            return subprocess.run(argv).returncode
    key = str(os.getpid())
    while True:
        with locked() as (state, memory):
            require(not state["failed"], "another compiler failed")
            if role == "link" and key not in state["waitingLinks"]:
                state["waitingLinks"].append(key)
            if can_start(state, role, memory):
                require(key not in state["active"], "duplicate compiler owner")
                if role == "link":
                    state["waitingLinks"].remove(key)
                state["active"][key] = role
                state["peak"] = max(state["peak"], len(state["active"]))
                require(state["peak"] <= 2, "compile limit exceeded")
                report(state, "start", memory, pid=key, role=role)
                break
        time.sleep(0.2)
    code = 1
    try:
        code = subprocess.run(argv).returncode
        return code
    finally:
        with locked() as (state, memory):
            require(state["active"].pop(key) == role, "compiler owner changed")
            state["failed"] |= code != 0
            report(state, "finish", memory, pid=key, role=role, code=code)


def jobs(rules, cache, edges):
    # Ninja can expand the compiler prefix at each edge instead of in the rule.
    # Verify both representations against the actual signed build graph.
    for language in ("C", "CXX"):
        for kind, role in (("COMPILER", "compile"), ("LINKER", "link")):
            key = f"CMAKE_{language}_{kind}_LAUNCHER"
            if not re.search(rf"^{key}:[^=]+=.*{re.escape(str(LAUNCHER))};{role}$", cache, re.M):
                return 1, "unbound-" + key
    required = {}
    for rule in re.split(r"^rule ", rules, flags=re.M)[1:]:
        name = rule.partition("\n")[0].strip()
        if "_COMPILER__" in name:
            role = "compile"
        elif re.match(r"^(C|CXX)_(?:EXECUTABLE|SHARED_LIBRARY|MODULE_LIBRARY)_LINKER__", name):
            role = "link"
        else:
            continue
        marker = str(LAUNCHER) + " " + role
        command_line = next((line for line in rule.splitlines() if line.startswith("  command = ")), "")
        if marker in command_line:
            required[name] = (role, None)
        elif "${LAUNCHER}" in command_line:
            required[name] = (role, marker)
        else:
            return 1, "unbound-" + role + "-rule"
    seen = set()
    pending = None
    for line in edges:
        if line.startswith("build "):
            if pending:
                return 1, "missing-edge-launcher"
            name = line.partition(": ")[2].partition(" ")[0].strip()
            if name in required:
                role, pending = required[name]
                seen.add(role)
        elif pending and line.startswith("  LAUNCHER = "):
            if pending not in line:
                return 1, "unbound-edge-launcher"
            pending = None
    if pending or seen != {"compile", "link"}:
        return 1, "missing-launchers"
    return 2, None


def build(app):
    require(re.fullmatch(r"[0-9a-f]{40}", app), "application SHA")
    live = json.loads((EVIDENCE / "live-recheck.json").read_bytes())
    trace = json.loads((EVIDENCE / "trace-receipt.json").read_bytes())
    require(trace["complete"] and trace["exitCode"] == 0, "CMake trace incomplete")
    cache = (BUILD / "CMakeCache.txt").read_bytes()
    require(hashlib.sha256(cache).hexdigest() == trace["generated"]["CMakeCache.txt"], "changed cache")
    rules = (BUILD / "CMakeFiles/rules.ninja").read_bytes()
    with (BUILD / "build.ninja").open("rb") as stream:
        require(hashlib.file_digest(stream, "sha256").hexdigest() == trace["generated"]["build.ninja"],
                "changed build graph")
    memory = available()
    with (BUILD / "build.ninja").open(encoding="utf-8") as graph:
        count, reason = jobs(rules.decode(), cache.decode(), graph)
    require(utc() < dt.datetime.fromisoformat(live["earliestDeadline"]), "expired SDK")
    state = dict(startNs=time.monotonic_ns(), limit=count, maxJobs=count, active={}, waitingLinks=[],
                 deadline=live["earliestDeadline"], firstReduction=reason, failed=False, peak=0)
    limits(state, memory, host_allows_second())
    with STATE.open("x") as stream:
        json.dump(state, stream)
    with LOG.open("xb"):
        pass
    report(state, "build-start", memory, low=LOW, high=HIGH, source=app, profile=live["profile"],
           deadline=state["deadline"], reason=state["firstReduction"], rulesSHA=hashlib.sha256(rules).hexdigest(),
           taskId=str(state["startNs"]))
    cmd = ["/usr/bin/cmake", "--build", str(BUILD), "--parallel", str(count)]
    with subprocess.Popen(cmd) as proc:
        sample = 0
        try:
            while proc.poll() is None:
                with locked() as (current, memory):
                    for pid in [*current["active"], *current["waitingLinks"]]:
                        require((Path("/proc") / pid).is_dir(), "compiler launcher terminated")
                    if time.monotonic() >= sample:
                        report(current, "sample", memory, peak=current["peak"])
                        sample = time.monotonic() + 30
                time.sleep(0.5)
        except BaseException:
            proc.terminate()
            raise
    with locked() as (current, memory):
        report(current, "build-end", memory, code=proc.returncode, peak=current["peak"],
               firstReduction=current["firstReduction"])
        require(proc.returncode == 0 and not current["failed"] and not current["active"]
                and not current["waitingLinks"], "build failed")
        require(count == 1 or current["peak"] in (1, 2), "no controlled compiler observed")
    return 0


def main():
    require(sys.flags.isolated and sys.dont_write_bytecode and __debug__ and os.getuid() == 1000,
            "use python3 -I -B as the builder")
    require(Path(__file__).resolve() == LAUNCHER, "unbound launcher path")
    role, *argv = sys.argv[1:]
    if role == "build":
        require(len(argv) == 1, "build identity required")
        return build(argv[0])
    require(role in ("compile", "link") and argv, "compiler or linker command required")
    return command(role, argv)


if __name__ == "__main__":
    raise SystemExit(main())
