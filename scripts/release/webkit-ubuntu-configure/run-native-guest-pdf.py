"""Draft held-runner pipeline: authenticated build, disposable guest, native PDF."""
from pathlib import Path
import importlib
import json
import os
import sys

HERE=Path(__file__).resolve().parent
PACKET=HERE/"native-pdf"
for path in (PACKET,PACKET/"guest",PACKET/"engine"):
    assert path.is_dir() and path.resolve()==path
    sys.path.insert(0,str(path))

from augment_engine_guest_seed import add_to_seed
from make_guest_package_install_seed import make as make_package_seed
from materialize_ubuntu_qemu_tools import materialize
from prepare_canonical_guest_image import prepare_from_endpoint
from preflight_private_rpath_links import check_graph
from runner_qemu_guest import run_engine, run_no_engine
from same_run_aux_archives import GUEST_PLAN_SHA, QEMU_PLAN_SHA, stage

INPUTS=PACKET/"inputs"


def write_new(p, data):
    with p.open("x") as out:
        out.write(json.dumps(data,indent=2)+"\n")


def same_run(rebased, m, ns, build, source, certificate):
    linker=importlib.import_module("build-and-stage-private-engine")
    m.PHASE="exact-private-link-edge-admission-before-any-emulator-or-compile"
    linker.check_configuration(build,certificate)
    precheck=check_graph(ns,build)
    write_new(m.WORK/"same-run-private-link-graph.json",precheck)
    m.emit(status="same-run-private-link-graph-admitted",proof=precheck,
           fullEngine=False,nativePdfTested=False)
    m.PHASE="signed-auxiliary-guest-inputs-in-same-run"
    guest_plan=INPUTS/"approved-apt-resolved.json"
    qemu_plan=INPUTS/"ubuntu-qemu-tool-signed-plan.json"
    archives, emu=stage(rebased,m,guest_plan,qemu_plan)
    receipt=m.WORK/"qemu-extract-input.json"
    write_new(receipt,{"scope":"verified-archives-only-no-host-tool-install",
                       "packages":113,"archiveBytes":48014116,"lockSha256":QEMU_PLAN_SHA})
    tool_root,tool_receipt=materialize(emu,qemu_plan,receipt,m.WORK/"qemu-tools",unpacker=m.unpack)
    m.emit(**tool_receipt)
    images=m.WORK/"canon-image"
    images.mkdir(mode=0o700)
    image=prepare_from_endpoint(INPUTS/"cloud-canonical-key.asc",images)
    m.PHASE="same-hosted-runner-canonical-no-nic-pre-engine-gate"
    baseline=m.WORK/"baseline"
    baseline.mkdir(mode=0o700)
    guard=run_no_engine(tool_root,baseline/"milk-guest-qa",image)
    write_new(baseline/"engine-admission.json",guard)
    m.emit(**guard)
    m.room()
    # Baseline has no useful private output other than the compact receipt.
    # A fresh image overlay is allocated for the actual engine fixture.
    proof=linker.build_stage(m,ns,build,source,certificate,fixture=HERE/"print-probe.c")
    write_new(m.WORK/"same-run-engine-bundle.json",proof)
    m.room()
    bonded=m.WORK/"signed-guest-archive-input"
    bonded.mkdir(mode=0o700)
    os.link(guest_plan,bonded/"approved-apt-resolved.json")
    archives.rename(bonded/"verified-archives")
    write_new(bonded/"verified-archives-summary.json",{
        "status":"read-only-guest-archives-verified","count":242,
        "archiveBytes":193142436,"inputPlanSha256":GUEST_PLAN_SHA,"installed":False,
    })
    def seal(work, nonce):
        make_package_seed(work,nonce,archive_input=bonded)
        add_to_seed(work,build,m.WORK/"sdk-file-inventory.json",proof)
    m.PHASE="same-run-actual-offline-webkit-guest-pdf"
    final=m.WORK/"engine-native"
    final.mkdir(mode=0o700)
    result=run_engine(tool_root,final/"milk-guest-qa",image,seal)
    write_new(m.WORK/"native-pdf-engine-proof.json",result)
    m.emit(status="native-engine-fixture-pass-not-product",sameRunGuestProof=True,
           installedProduct=False,releaseReady=False)


if __name__=="__main__":
    assert len(sys.argv)==2,"Fresh owned private runner path required"
    app=importlib.import_module("run-rebased-sdk")
    app.m.DEADLINE=app.m.START+13500
    app.run(Path(sys.argv[1]),after_resource=lambda *a: same_run(app,*a),private_runtime_rpath=True)
