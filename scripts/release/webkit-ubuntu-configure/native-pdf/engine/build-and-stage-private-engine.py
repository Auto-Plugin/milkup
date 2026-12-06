"""Draft: full target link callback for a previously qualified isolated runner.

Never run the installed engine on the host. Deploy stage and fixture only to
the same run's no-NIC disposable guest after this callback succeeds.
"""
from pathlib import Path
import json
import re
import shlex
import time

from preflight_private_rpath_links import INSTALL, NINJA, check_graph
from prepare_engine_headers import FIXTURE_SHA, compile_fixture
from stage_runtime_contract import (LIBRARIES, LIBDIR, PREFIX, TARGETS,
                                    file_digest, require, stage)

HERE=Path(__file__).resolve().parent


def check_configuration(build, certificate):
    cache=build/"CMakeCache.txt"
    marker=[ln for ln in cache.read_text().splitlines() if ln.startswith("CMAKE_BUILD_WITH_INSTALL_RPATH:")]
    require(marker==["CMAKE_BUILD_WITH_INSTALL_RPATH:BOOL=ON"], "Private install-mode RPATH required")
    for name, field in (("CMakeCache.txt", "cmakeCacheSha256"), ("build.ninja", "ninjaGraphSha256")):
        require(certificate.get("configurationArtifactsVerified") is True and
                file_digest(build/name)==certificate[field], "Authenticated CMake graph changed")


def link_print(ns, names):
    flags=shlex.split(ns.call(["/usr/bin/pkg-config","--libs","gtk+-3.0","libsoup-3.0"],
                              "native-print-gtk3-link-flags",25))
    require(flags and len(flags)<=100 and len(set(flags))==len(flags)
            and all(re.fullmatch(r"-l[A-Za-z0-9_.+-]+|-pthread", flag) for flag in flags),
            "GTK pkg-config emitted an unreviewed linker option")
    artifact=ns.execution/"print-probe"
    require(not artifact.exists() and not artifact.is_symlink(),"No prior test executable allowed")
    inputs=["/work/build/"+names[name] for name in LIBRARIES]
    ns.call(["/usr/bin/clang-19","--sysroot=/","--gcc-toolchain=/usr",
             f"-Wl,-rpath,{INSTALL}","-Wl,-rpath-link,/work/build/lib",
             "-Wl,-z,relro","-Wl,-z,now","/work/print-probe.o",
             "-Wl,--no-as-needed",*inputs,"-Wl,--as-needed",*flags,
             "-o","/work/print-probe"],"link-print-fixture-against-exact-private-engine",90)
    dynamic=ns.call(["/usr/bin/readelf","-d","/work/print-probe"],"private-probe-readelf",20)
    needed=re.findall(r"\(NEEDED\).*?\[(.*?)\]",dynamic)
    paths=re.findall(r"\((?:RUNPATH|RPATH)\).*?\[(.*?)\]",dynamic)
    require(paths==[f"{PREFIX}/{LIBDIR}"] and
            {name+".0" for name in LIBRARIES}<=set(needed),
            "Fixture link did not bind both exact private SONAMEs")
    require(artifact.is_file() and artifact.resolve()==artifact and artifact.stat().st_size<=5*1024**2,
            "Unexpected fixture file")
    return {"bytes":artifact.stat().st_size,"sha256":file_digest(artifact),"rpath":paths[0]}


def build_stage(m, ns, build, source, certificate, *, fixture=None):
    check_configuration(build, certificate)
    first=check_graph(ns,build)
    names={lib:item["output"] for lib,item in first["runtimeTargets"].items()}
    require(all(not (build/p).exists() and not (build/p).is_symlink() for p in names.values()),
            "Unexpected pre-existing engine artifact")
    fixture=fixture if fixture is not None else HERE/"print-probe.c"
    require(file_digest(fixture)==FIXTURE_SHA, "Wrong engine-test C source")
    compile_fixture(m,ns,build,source,fixture)
    check_configuration(build,certificate)
    m.PHASE="full-private-rpath-sdk-link"
    start=time.monotonic()
    ns.call([*NINJA,"-j2",*TARGETS],"actual-private-webkit-sdk-link",3*60*60)
    check_configuration(build,certificate)
    require(check_graph(ns,build)==first,"Private link graph changed during engine build")
    root=build.parent/"webkit-stage"
    def dynamic(p):
        rel=str(p.relative_to(build))
        return ns.call(["/usr/bin/readelf","-d","/work/build/"+rel],
                       "dynamic-metadata-"+p.name,30)
    doc=stage(build,root,names,dynamic)
    manifest=root.parent/"webkit-stage-manifest.json"
    with manifest.open("x") as out:
        out.write(json.dumps(doc,sort_keys=True,indent=2)+"\n")
    print_probe=link_print(ns,names)
    result={"privateStageSha256":file_digest(manifest),
            "sdkInventorySha256":file_digest(m.WORK/"sdk-file-inventory.json"),
            "printProbe":print_probe,"fullEngineBuilt":True,"wallSeconds":round(time.monotonic()-start,2),
            "nativePdfTested":False,"installedProduct":False,"releaseReady":False}
    m.emit(**result)
    return result
