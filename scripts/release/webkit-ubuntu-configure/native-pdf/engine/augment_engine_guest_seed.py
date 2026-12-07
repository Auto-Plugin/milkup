"""Add only same-run engine and historical fixture bytes to an offline VM seed."""
import json
import os
from pathlib import Path
import re
import shlex
import shutil

from deploy_ephemeral_native_stage import validate_stage
from stage_runtime_contract import file_digest, require

HERE=Path(__file__).resolve().parent
GUEST="/opt/milkup-print-proof"
MEDIA="/mnt/milkqa-seed"
PDF_LINKS_SHA="fb427acc8aaf394ddc127cca994a93713c095a0c69f544cc73c0e9cb19ab756e"
SCRIPTS=("stage_runtime_contract.py","deploy_ephemeral_native_stage.py","deploy_guest_private_runtime.py",
         "guest_engine_loader.py","engine_pdf_witness.py","run_print_in_guest.py")


def bound(path,digest,upper):
    require(re.fullmatch("[a-f0-9]{64}",digest) and path.is_file() and path.resolve()==path
            and 0<path.stat().st_size<=upper and file_digest(path)==digest,
            "Unexpected bytes in same-run handoff: "+path.name)
    return path


def link(path,out):
    path,out=Path(path),Path(out)
    require(not out.exists() and not out.is_symlink(),"Unexpected existing guest-media member")
    os.link(path,out)


def shell_command(*argv):
    return shlex.join(argv)


def add_to_seed(work, build, sdk_inventory, build_receipt):
    stage=build.parent/"webkit-stage"
    manifest=bound(build.parent/"webkit-stage-manifest.json",build_receipt["privateStageSha256"],16384)
    probe=bound(build.parent/"print-probe",build_receipt["printProbe"]["sha256"],5*1024**2)
    inventory=bound(sdk_inventory,build_receipt["sdkInventorySha256"],24*1024**2)
    require(build_receipt["fullEngineBuilt"] is True and build_receipt["installedProduct"] is False,
            "Missing actual full same-run build")
    content=json.loads(manifest.read_text())
    validate_stage(stage,content)
    media=work/"payload"
    old=work/"seed"/"user-data"
    require(media.is_dir() and media.resolve()==media and old.is_file() and old.resolve()==old,
            "Expected the sealed offline package seed workspace")
    dst=media/"webkit-stage"
    link(manifest,media/"webkit-stage-manifest.json")
    link(probe,media/"print-probe")
    link(inventory,media/"sdk-file-inventory.json")
    shutil.copytree(stage,dst,symlinks=True,copy_function=link)
    validate_stage(dst,content)
    data=json.loads(old.read_text().split("\n",1)[1])
    runcmd=data["runcmd"]
    if not (len(runcmd)==5 and runcmd[2][:2]==["sh","-c"]
            and runcmd[3]==["umount",MEDIA] and runcmd[4]==["systemctl","poweroff","--no-block"]):
        raise ValueError("Unknown base guest cloud-init runcmd")
    tail=runcmd[2][2]
    begin, sep, end=tail.partition("; rc=$?")
    require(sep and "MILKUP_GUEST_APT_COMPLETED " in end,"Cannot bind combined guest scope")
    for name in (*SCRIPTS,"pdf_links.py"):
        path=(HERE/name) if name!="pdf_links.py" else bound(HERE/"hosted-same-run-draft"/name,PDF_LINKS_SHA,64*1024)
        raw=path.read_text()
        compile(raw,name,"exec")
        data["write_files"].append({"path":GUEST+"/"+name,"owner":"root:root",
                                    "permissions":"0444","content":raw})
    m=build_receipt["privateStageSha256"]; sdk=build_receipt["sdkInventorySha256"]
    fixture=build_receipt["printProbe"]["sha256"]
    python="/usr/bin/python3"
    ordinary=("runuser","-u","milkqa","--","/usr/bin/env","-i",
              "PATH=/usr/bin:/bin","HOME=/home/milkqa","LANG=C.UTF-8",python,"-B")
    steps=[
        shell_command(python,"-B",GUEST+"/deploy_guest_private_runtime.py",m),
        shell_command(*ordinary,GUEST+"/guest_engine_loader.py",
                      MEDIA+"/sdk-file-inventory.json",sdk,MEDIA+"/webkit-stage-manifest.json",m),
        shell_command(python,"-B",GUEST+"/run_print_in_guest.py","stage",fixture),
        shell_command(*ordinary,GUEST+"/run_print_in_guest.py","verify"),
    ]
    runcmd[2][2]=begin+" && "+" && ".join(step+" >> /dev/ttyS0 2>&1" for step in steps)+sep+end
    old.write_text("#cloud-config\n"+json.dumps(data,indent=2)+"\n")
    return {"scope":"same-run-engine-media-seed-only", "stageMembers":len(content["entries"]),
            "pathsWrittenToMedia":sorted(p.name for p in (dst,media/manifest.name,media/probe.name,media/inventory.name)),
            "nativePdfTested":False}
