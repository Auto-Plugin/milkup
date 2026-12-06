"""Verify only the six exact dynamic link commands before an expensive build."""
from pathlib import PurePosixPath
import hashlib
import re
import shlex

from stage_runtime_contract import LIBDIR, PREFIX, parse_targets, require

NINJA = ("/usr/bin/ninja", "-C", "/work/build")
INSTALL = f"{PREFIX}/{LIBDIR}"
COMPILERS = {"/usr/bin/clang-19", "/usr/bin/clang++-19"}


def one_link(output, rel):
    # Large objects can make a valid command very long, but six per-file checks
    # must not accept the recursive Ninja command graph.
    require(len(output.encode()) < 2 * 1024**2 and len(output.splitlines()) == 1,
            "Expected one bounded final Ninja link command")
    line = output.strip()
    words = shlex.split(line)
    require(bool(words), "Missing final link command")
    compiler = [i for i, x in enumerate(words) if x in COMPILERS]
    require(len(compiler) == 1, "Expected exactly one signed SDK compiler")
    i = compiler[0]
    require(words[:i] in ([], [":", "&&"], ["cd", "/work/build", "&&"]),
            "Unexpected shell prologue")
    tail = words[i + 1:]
    if "&&" in tail:
        at = tail.index("&&")
        require(tail[at + 1:] in ([":"],), "Unexpected command after the final link")
        tail = tail[:at]
    require(tail.count("-o") == 1, "Missing or duplicate declared output")
    pos = tail.index("-o")
    require(pos + 1 < len(tail), "Output argument missing")
    dst = tail[pos + 1]
    require(dst in (rel, "/work/build/" + rel), "Final command outputs the wrong target")
    require(PurePosixPath(dst).as_posix() == dst and ".." not in PurePosixPath(dst).parts,
            "Unsafe output path")
    flags = [x for x in tail if re.match(r"-Wl,(?:-rpath|--rpath)(?:[=,]|$)", x)]
    require(flags in ([f"-Wl,-rpath,{INSTALL}"], [f"-Wl,-rpath={INSTALL}"]),
            "Only the canonical private SDK rpath is admitted")
    require(not any(x.startswith("@") or x in ("||", ";", "|", ">", "<") or
                    "\n" in x or "\r" in x or "`" in x or "$(" in x
                    for x in tail), "Unreviewed linker response or shell expansion")
    return {"output": rel, "compiler": words[i], "canonicalRpath": INSTALL,
            "ninjaCommandSha256": hashlib.sha256(output.encode()).hexdigest()}


def check_graph(ns):
    listing = ns.call([*NINJA, "-t", "targets", "all"], "private-runtime-all-targets", 30)
    selected = parse_targets(listing)
    out = {}
    for i, (name, path) in enumerate(sorted(selected.items())):
        command = ns.call([*NINJA, "-t", "commands", "-s", path],
                          f"private-runtime-link-command-{i}", 35)
        out[name] = one_link(command, path)
    return {"scope": "six-final-command-plans-not-executed", "runtimeTargets": out,
            "ninjaTargetsSha256": hashlib.sha256(listing.encode()).hexdigest(),
            "nativePdfTested": False}
