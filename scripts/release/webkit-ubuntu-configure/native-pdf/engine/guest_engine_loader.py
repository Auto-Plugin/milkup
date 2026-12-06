"""Prove guest loader resolves only exact SDK files and the same-run engine."""
from pathlib import Path
import json
import os
import re
import subprocess
import sys

from stage_runtime_contract import LIBEXEC, PREFIX, PROCESSES, file_digest, require
from deploy_guest_private_runtime import read_manifest, validate_stage

LOADER = Path("/lib64/ld-linux-x86-64.so.2")
ROOT = Path(PREFIX)
MACHINE_ELF_DIRS = (Path("/usr/lib"), Path("/usr/lib64"))
MAPPING = re.compile(r"\s*(?:(\S+) => )?(/[^\s]+)\s+\(0x[0-9a-f]+\)\s*")


def map_paths(out):
    require(len(out.encode()) <= 512*1024, "Loader output exceeded report bound")
    found = []
    for line in out.splitlines():
        if re.fullmatch(r"\s*linux-vdso\.so\.1\s+\(0x[0-9a-f]+\)\s*", line):
            continue
        p = MAPPING.fullmatch(line)
        require(p, "Missing or unexpected loader resolution: " + line[:200])
        target = Path(p[2])
        require(target.is_absolute() and ".." not in target.parts and str(target) == p[2],
                "Noncanonical loader path")
        found.append(target)
    require(bool(found), "Empty loader witness")
    return found


def attest(paths, sdk_hashes, engine_hashes, expected_engine):
    pairs = {}
    for lexical in paths:
        actual = lexical.resolve(strict=True)
        require(actual.is_file(), "Loader output was not a regular file")
        if actual.is_relative_to(ROOT):
            wanted = engine_hashes.get(str(actual))
        else:
            require(any(actual.is_relative_to(d) for d in MACHINE_ELF_DIRS),
                    "Loader escaped machine-library roots")
            if actual.name.startswith(("libwebkit2gtk-", "libjavascriptcoregtk-")):
                raise ValueError("System WebKit/JSC fallback observed")
            wanted = sdk_hashes.get(str(actual).lstrip("/"))
        require(isinstance(wanted, str) and re.fullmatch("[a-f0-9]{64}", wanted)
                and file_digest(actual) == wanted, "Mapped bytes not in signed input: " + str(actual))
        pairs[str(actual)] = wanted
    require(set(expected_engine) <= pairs.keys(), "Exact private WebKit and JSC were not both resolved")
    return pairs


def main(owned, sdk_expected, stage_doc, stage_expected):
    require(os.getuid()>0 and set(p.name for p in Path("/sys/class/net").iterdir())=={"lo"},
            "Only the normal user inside the disconnected guest may test the loader")
    require(not any(k in os.environ for k in ("LD_LIBRARY_PATH", "LD_PRELOAD", "LD_AUDIT")),
            "The normal loader policy cannot be overridden")
    require(re.fullmatch("[a-f0-9]{64}", sdk_expected) and owned.is_file()
            and not owned.is_symlink() and owned.stat().st_size<=24*1024**2
            and file_digest(owned)==sdk_expected, "Same-build SDK inventory is not bound")
    catalog=json.loads(owned.read_text())
    sdk={k:v["sha256"] for k,v in catalog.items() if k.startswith(("usr/lib/","usr/lib64/"))}
    members = read_manifest(stage_doc, stage_expected)
    validate_stage(ROOT, members)
    engine={str(ROOT/k):v["sha256"] for k,v in members["entries"].items() if "sha256" in v}
    expected=tuple(p for p in engine if Path(p).name.startswith(("libwebkit2gtk-", "libjavascriptcoregtk-")))
    require(len(expected)==2, "Private engine pair was not supplied")
    reports={}
    for name in PROCESSES:
        path = ROOT/LIBEXEC/name
        require(path.resolve()==path and file_digest(path)==engine.get(str(path)),
                "Engine helper bytes changed")
        output=subprocess.run([str(LOADER),"--list",str(path)],check=True,capture_output=True,
                              text=True,timeout=25,env={"PATH":"/usr/bin:/bin","LC_ALL":"C.UTF-8"})
        mapped=attest([LOADER,*map_paths(output.stdout)],sdk,engine,expected)
        reports[name]={"mappingCount":len(mapped),"mappedPrivateFiles":sum(p in engine for p in mapped)}
    print("MILKUP_GUEST_ENGINE_LOADER "+json.dumps({"scope":"three-exact-ELF-loader-controls-only",
                                                    "processes":reports,"nativePdfTested":False}),flush=True)


if __name__=="__main__":
    require(len(sys.argv)==5,"Expected SDK inventory and private stage manifest and their exact hashes")
    main(Path(sys.argv[1]), sys.argv[2], Path(sys.argv[3]), sys.argv[4])
