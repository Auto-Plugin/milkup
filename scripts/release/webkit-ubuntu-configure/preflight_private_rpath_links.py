"""Verify only the six exact dynamic link commands before an expensive build."""
from pathlib import Path, PurePosixPath
import hashlib
import re

from host_link_inputs import (WEBKIT_OBJECT_RSP, SHADOW_MANIFEST, SHADOW_RULES, TARGETS as SHARED_TARGETS,
                              binding_args, exact_command, graph_inputs, shadow_files, tokens)
from stage_runtime_contract import LIBDIR, PREFIX, parse_targets, require

NINJA = ("/usr/bin/ninja", "-C", "/work/build")
INSTALL = f"{PREFIX}/{LIBDIR}"
COMPILERS = {"/usr/bin/clang-19", "/usr/bin/clang++-19"}
BUILD="/work/build/"

def canonical_build_file(raw):
    # CMake/Ninja may spell one generated member relative to the build or
    # retain a literal "./" in a TARGET_OBJECTS path. Never resolve "..".
    if not re.fullmatch(r"[A-Za-z0-9_./+@=-]{1,1024}",raw) or "//" in raw:
        return None
    if ".." in raw.split("/"):
        return None
    path=PurePosixPath(raw)
    if path.is_absolute():
        if not path.is_relative_to(PurePosixPath(BUILD)):
            return None
        return str(path.relative_to(PurePosixPath(BUILD)))
    return str(path)

def bounded_response_label(raw, family):
    if raw.startswith((BUILD+"Source/"+family+"/", "Source/"+family+"/", "./Source/"+family+"/")) and re.fullmatch(r"[A-Za-z0-9_./+@=-]{1,250}",raw):
        return raw
    return "sha256:"+hashlib.sha256(raw.encode("ascii")).hexdigest()


def object_responses(rel, args, build, graph):
    if rel not in WEBKIT_OBJECT_RSP:
        require(not args, f"{rel}: response on non-allowlisted target")
        return {}
    family, groups=WEBKIT_OBJECT_RSP[rel]
    allowed={f"{BUILD}Source/{family}/CMakeFiles/{group}.dir/Release/objects.rsp": group
             for group in groups}
    require(args and len(args)==len(set(args)), f"{rel}: missing or repeated object response")
    require(all(arg.startswith("@") and arg[1:] in allowed for arg in args),
            f"{rel}: unexpected response operand category or path")
    require(isinstance(build, Path) and build.resolve()==build and graph is not None,
            f"{rel}: generated build root and dependency report required")
    rows={}
    for raw,kinds in graph().items():
        key=canonical_build_file(raw)
        if key:
            rows.setdefault(key,set()).update(kinds)
    def in_edge(name):
        return bool(rows.get(canonical_build_file(name),set()) & {"implicit","explicit"})
    reports={}
    for arg in args:
        name=arg[1:]
        group=allowed[name]
        path=build/name.removeprefix(BUILD)
        require(in_edge(name), f"{rel}/{group}: response not declared on link edge")
        require(path.is_file() and not path.is_symlink() and path.resolve()==path
                and 0<path.stat().st_size<=1024**2,
                f"{rel}/{group}: missing, noncanonical or oversized generated response")
        raw=path.read_bytes()
        require(b"\r" not in raw and b"\x00" not in raw,
                f"{rel}/{group}: invalid response encoding")
        objects=raw.decode("ascii").splitlines()
        root=f"Source/{family}/CMakeFiles/{group}.dir/"
        require(1<=len(objects)<=10000, f"{rel}/{group}: invalid response object count")
        admitted=set()
        shapes={"absolute":0,"relative":0,"dotSegment":0}
        for obj in objects:
            canonical=canonical_build_file(obj)
            label=lambda: bounded_response_label(obj,family)
            if canonical is None:
                raise ValueError(f"{rel}/{group}: invalid generated path {label()}")
            if not canonical.startswith(root) or not canonical.endswith(".o"):
                raise ValueError(f"{rel}/{group}: non-object or wrong-family generated path {label()}")
            require(canonical not in admitted, f"{rel}/{group}: duplicated physical object path")
            if not in_edge(obj):
                raise ValueError(f"{rel}/{group}: object not declared on link edge {label()}")
            shapes["absolute" if obj.startswith("/") else "relative"]+=1
            shapes["dotSegment"]+=int("." in obj.split("/"))
            admitted.add(canonical)
        reports[group]={"objectCount":len(admitted),"pathShapes":shapes,
                        "sha256":hashlib.sha256(raw).hexdigest()}
    return reports


def private_paths(args):
    paths=[]
    for i, flag in enumerate(args):
        match=re.fullmatch(r"-Wl,(?:-rpath|--rpath)[=,]([^,]+)",flag)
        if match:
            paths.append(match[1])
        elif flag in {"-rpath","--rpath"}:
            require(args[i-1:i]==["-Xlinker"] and args[i+1:i+2]==["-Xlinker"]
                    and len(args)>i+2, "Unadmitted multi-argument RPATH")
            paths.append(args[i+2])
        elif re.match(r"-Wl,(?:-rpath|--rpath)(?:[=,]|$)",flag) or flag.startswith(("-Xlinker=-rpath=", "-Xlinker=--rpath=")):
            raise ValueError("Unadmitted linker RPATH spelling")
    return paths


def exact_large_link(ns,build,rel,command,i):
    graph=ns.call([*NINJA,"-t","query",rel],f"private-large-link-dependency-{i}",40)
    rule,rows=graph_inputs(rel,graph)
    db=ns.call([*NINJA,"-t","compdb","-x",rule],f"private-large-link-expanded-{i}",40)
    expanded=exact_command(rel,db)
    binding=None
    has_rsp=False
    for name in (SHADOW_MANIFEST,SHADOW_RULES):
        require(not (build/name).exists() and not (build/name).is_symlink(),"Link shadow already exists")
    try:
        has_rsp=shadow_files(build,rule)
        shadow=ns.call([*NINJA,"-f",SHADOW_MANIFEST,"-t","compdb",rule],
                       f"private-large-link-bindings-{i}",40)
        binding,rsp=binding_args(rel,shadow)
    finally:
        for name in (SHADOW_MANIFEST,SHADOW_RULES):
            (build/name).unlink(missing_ok=True)
    raw_rsp={t for t in tokens(command) if t.startswith("@") or ",@" in t}
    exp_rsp={t for t in tokens(expanded) if t.startswith("@") or ",@" in t}
    envelope=raw_rsp-exp_rsp
    if envelope:
        require(has_rsp and rsp and re.fullmatch(r"(?:/work/build/)?CMakeFiles/[A-Za-z0-9_.-]+[.]rsp",rsp)
                and envelope in ({"@"+rsp},{"-Wl,@"+rsp}),"Unattested outer Ninja response binding")
    require(private_paths(binding)==[INSTALL],f"{rel}: generated CMake edge does not bind the canonical private RPATH")
    require({t for t in binding if t.startswith("@") or ",@" in t}<=exp_rsp,
            f"{rel}: expanded command misses a generated CMake response argument")
    return expanded,rows,{"mode":"exact-compdb-expansion-and-cmake-edge-bindings",
                         "outerResponseSpelling":bool(envelope),
                         "rawNinjaCommandSha256":hashlib.sha256(command.encode()).hexdigest()}


def one_link(output, rel, *, build=None, graph=None):
    # Large objects can make a valid command very long, but six per-file checks
    # must not accept the recursive Ninja command graph.
    require(len(output.encode()) < 2 * 1024**2 and len(output.splitlines()) == 1,
            "Expected one bounded final Ninja link command")
    line = output.strip()
    words = tokens(line)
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
    flags=private_paths(tail)
    require(flags==[INSTALL],
            f"{rel}: expected canonical private SDK RPATH (recognized={len(flags)})")
    require(not any(re.fullmatch(r"[;&|<>]+", x) or
                    any(c in x for c in ("\n", "\r", "`", "$"))
                    for x in tail), f"{rel}: unreviewed shell expansion")
    responses=[x for x in tail if x.startswith("@") or ",@" in x]
    return {"output": rel, "compiler": words[i], "canonicalRpath": INSTALL,
            "verifiedObjectResponses":object_responses(rel,responses,build,graph),
            "ninjaCommandSha256": hashlib.sha256(output.encode()).hexdigest()}


def check_graph(ns, build=None):
    listing = ns.call([*NINJA, "-t", "targets", "all"], "private-runtime-all-targets", 30)
    selected = parse_targets(listing)
    out = {}
    for i, (name, path) in enumerate(sorted(selected.items())):
        command = ns.call([*NINJA, "-t", "commands", "-s", path],
                          f"private-runtime-link-command-{i}", 35)
        if path==SHARED_TARGETS[0]:
            require(isinstance(build,Path),"Large WebKit graph requires its actual configured build root")
            expanded,rows,envelope=exact_large_link(ns,build,path,command,i)
            out[name]=one_link(expanded,path,build=build,graph=lambda:rows)|envelope
            continue
        def same_edge():
            report=ns.call([*NINJA,"-t","query",path], f"private-runtime-object-edge-{i}",35)
            return graph_inputs(path,report)[1]
        out[name] = one_link(command, path, build=build, graph=same_edge)
    return {"scope": "six-final-command-plans-not-executed", "runtimeTargets": out,
            "ninjaTargetsSha256": hashlib.sha256(listing.encode()).hexdigest(),
            "nativePdfTested": False}
