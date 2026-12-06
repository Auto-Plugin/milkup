"""Authenticated private link-graph admission only; never compiles or runs WebKit."""
from pathlib import Path
import json
import sys

from preflight_private_rpath_links import check_graph
from stage_runtime_contract import file_digest, require


def witness(m, namespace, build, source, certificate):
    cache=build/"CMakeCache.txt"
    flags=[line for line in cache.read_text().splitlines()
           if line.startswith("CMAKE_BUILD_WITH_INSTALL_RPATH:")]
    require(flags==["CMAKE_BUILD_WITH_INSTALL_RPATH:BOOL=ON"],
            "The canonical install RPATH mode was not active")
    require(certificate["configurationArtifactsVerified"] is True and
            file_digest(cache)==certificate["cmakeCacheSha256"] and
            file_digest(build/"build.ninja")==certificate["ninjaGraphSha256"],
            "Generated graph is no longer bound to the actual SDK configure")
    m.PHASE="amd64-authoritative-private-runtime-link-commands"
    proof=check_graph(namespace, build)
    for item in proof["runtimeTargets"].values():
        artifact=build/item["output"]
        require(not artifact.exists() and not artifact.is_symlink(),
                "A supposedly unbuilt runtime output already exists")
    require(file_digest(build/"build.ninja")==certificate["ninjaGraphSha256"],
            "Ninja graph changed while reading private commands")
    m.emit(status="private-runtime-final-links-preflight-only",
           privateLinkGraph=proof, fullEngine=False, installed=False,
           nativeAcceptance=False, releaseReady=False)


def main(work):
    import importlib
    rebased=importlib.import_module("run-rebased-sdk")
    rebased.run(work, after_resource=witness, private_runtime_rpath=True)


if __name__=="__main__":
    require(len(sys.argv)==2, "Expected runner-owned, nonexistent scratch")
    main(Path(sys.argv[1]))
