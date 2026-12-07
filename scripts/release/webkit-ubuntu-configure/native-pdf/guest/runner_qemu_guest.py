"""Boot only the fixed disposable no-NIC Canonical QA guest, never a host test."""
from pathlib import Path
import base64
import hashlib
import json
import re
import os
import secrets
import subprocess

from guest_boot_contract import BASE_NAME, BASE_SHA, WORK_SUBDIR, boot_options, parse_control_line, sha
from make_guest_boot_seed import make as make_boot_seed

TOOL_HASHES={
    "usr/bin/qemu-system-x86_64":"0d87c85c1048193d224f8ae51b108fda7451ee7d702f3167e421eb357d8061ed",
    "usr/bin/qemu-img":"e6fab8ee7ea9d6850e7164a8fb2bf88d62ba83081513d83046991a2e6b2b3d54",
    "usr/bin/xorriso":"48ef9572c33328fdce1ca9380dc52798d5e16456c2145dc46858ab7cfcdadd8b",
    "usr/share/seabios/bios-256k.bin":"e26615f9ad430328f49ca105e570b2dc4490a08a34ea73d27cae8b809a30ee06",
}
LIB="usr/lib/x86_64-linux-gnu"


def stage_input(work,base,*,seal=None):
    assert work.name==WORK_SUBDIR and work.resolve()==work and not work.exists()
    assert base.name==BASE_NAME and base.resolve()==base and base.is_file() and sha(base)==BASE_SHA
    assert not base.stat().st_mode&0o222
    work.mkdir(mode=0o700)
    images=work/"images"
    images.mkdir(mode=0o700)
    os.link(base,images/BASE_NAME)
    nonce=secrets.token_hex(16)
    (seal or make_boot_seed)(work,nonce)
    assert all((work/leaf).is_dir() and (work/leaf).resolve()==work/leaf for leaf in ("seed","payload"))
    return nonce


def boot(root,work,*,seconds):
    assert work.name==WORK_SUBDIR and work.resolve()==work and root.is_dir() and root.resolve()==root
    assert seconds in {400,1060}
    for suffix,h in TOOL_HASHES.items():
        p=root/suffix
        assert p.is_file() and p.resolve().is_relative_to(root) and sha(p)==h
    lib=root/LIB
    loader=lib/"ld-linux-x86-64.so.2"
    assert loader.is_file() and loader.resolve().is_relative_to(root)
    env={"PATH":"/usr/bin:/bin","LANG":"C.UTF-8","HOME":str(work),"QEMU_MODULE_DIR":str(lib/"qemu")}
    def run(executable,*args,timeout=60):
        check=subprocess.run([loader,"--inhibit-cache","--library-path",lib,root/"usr/bin"/executable,*args],
                             env=env,capture_output=True,text=True,timeout=timeout,cwd=work)
        if check.returncode:
            raise RuntimeError(f"{executable} failed: "+check.stderr[-2400:])
        return check.stdout
    images=work/"images"
    for label,filename,folder in (("CIDATA","seed.iso","seed"),("MILKQA","payload.iso","payload")):
        target=images/filename
        assert not target.exists() and not target.is_symlink()
        run("xorriso","-as","mkisofs","-quiet","-V",label,"-R","-J",
            "-uid","0","-gid","0","-o",target,work/folder,timeout=180)
        target.chmod(0o444)
    overlay=images/"boot-overlay.qcow2"
    base=images/BASE_NAME
    run("qemu-img","create","-F","qcow2","-b",base,"-f","qcow2",overlay,"8G")
    info=run("qemu-img","info","--output=json","--backing-chain",overlay)
    seed=images/"seed.iso"; payload=images/"payload.iso"
    args=boot_options(work,BASE_SHA,sha(seed),sha(payload),info)
    console=work/"serial.log"
    try:
        run("qemu-system-x86_64","-L",root/"usr/share/qemu","-bios",root/"usr/share/seabios/bios-256k.bin",
            *args,timeout=seconds)
    except Exception:
        if console.is_file():
            with console.open("rb") as stream:
                stream.seek(max(0,console.stat().st_size-3800))
                print(stream.read(3800).decode(errors="replace"),flush=True)
        raise
    assert console.is_file() and 0<console.stat().st_size<=2*1024**2 and sha(base)==BASE_SHA
    text=console.read_text(errors="replace")
    assert "reboot: Power down" in text, "No clean guest power-off observed"
    return text,sha(console)


def run_no_engine(root,work,base):
    nonce=stage_input(work,base)
    text,digest=boot(root,work,seconds=400)
    try:
        result=parse_control_line(text,nonce)
    except ValueError:
        hints=[]
        for ln in text.splitlines():
            if any(x in ln for x in ("MILKUP_GUEST_BOOT_CONTROL", "milkqa_boot_control.py",
                                     "milkqa-control.txt","PermissionError","NoCloud",
                                     "mount: /mnt/milkqa-seed")):
                hints.append(ln[:420])
        print(json.dumps({"scope":"baseline-guest-control-not-admitted",
                          "expectedNonceMarkerOccurrences":text.count(nonce),
                          "cleanPowerOff":True,"serialSha256":digest,"hints":hints[-12:]}),flush=True)
        raise
    result.pop("nonce")
    result.update(serialSha256=digest,baselinePoweredOff=True)
    return result


def record_pdf_pair(chunks, geometry, *, unavailable=False):
    """Bind bounded serial chunks to the same-run measured PDF digests."""
    if unavailable and not chunks:
        return None
    if not chunks:
        return None
    if unavailable:
        raise ValueError("Conflicting PDF transport evidence")
    files=geometry.get("files",{})
    if set(files)!={"links","no-links"} or set(chunks)!={"links","no-links"}:
        raise ValueError("Missing PDF pair or digest witness")
    ready={}
    for name in ("links","no-links"):
        rows=chunks[name]
        if not (1<=len(rows)<=64) or list(rows)!=list(range(len(rows))):
            raise ValueError("PDF chunks out of bounds or out of order")
        data=[]
        for i,value in rows.items():
            part=base64.b64decode(value,validate=True)
            if not (0<len(part)<=1536) or (i<len(rows)-1 and len(part)!=1536) or base64.b64encode(part).decode("ascii")!=value:
                raise ValueError("Noncanonical synthetic PDF chunk")
            data.append(part)
        pdf=b"".join(data)
        digest=hashlib.sha256(pdf).hexdigest()
        if not pdf.startswith(b"%PDF-") or not (1024<=len(pdf)<=96*1024) or digest!=files[name].get("sha256"):
            raise ValueError("PDF transport differs from same-run measurement")
        ready[name]={"sha256":digest,"bytes":len(pdf),"chunks":len(rows)}
    # Do not emit any chunk unless the entire bounded pair was validated.
    print("MILKUP_HOST_PDF_PAIR "+json.dumps(ready,separators=(",",":")),flush=True)
    for name in ready:
        for i,value in chunks[name].items():
            print(f"MILKUP_HOST_PDF_BYTES {name} {i:02d} {value}",flush=True)
    return ready


def run_engine(root,work,base,seal):
    nonce=stage_input(work,base,seal=seal)
    text,digest=boot(root,work,seconds=1060)
    markers={}
    completion=[]
    pdf_chunks={}
    pdf_unavailable=False
    for line in text.splitlines():
        line=line.strip().removeprefix("milkqa login: ")
        label, _, rest=line.partition(" ")
        if label in {"MILKUP_GUEST_PACKAGE_INSTALL","MILKUP_GUEST_DIRECT_LIBRARIES","MILKUP_GUEST_PRIVATE_WEBKIT",
                     "MILKUP_GUEST_ENGINE_LOADER","MILKUP_GUEST_NATIVE_WEBKIT_PDF","MILKUP_GUEST_APT_FAILURE",
                     "MILKUP_GUEST_NATIVE_PRINT_FAILURE","MILKUP_GUEST_PDF_GEOMETRY"}:
            assert label not in markers
            assert len(rest)<=8192, "Guest typed marker exceeded log budget"
            markers[label]=json.loads(rest)
        if label=="MILKUP_GUEST_PDF_BYTES_UNAVAILABLE":
            if rest or pdf_unavailable:
                raise ValueError("Unexpected unavailability marker")
            pdf_unavailable=True
        if label=="MILKUP_GUEST_PDF_BYTES":
            match=re.fullmatch(r"(links|no-links) ([0-5][0-9]|6[0-3]) ([A-Za-z0-9+/=]{4,2048})",rest)
            if not match:
                raise ValueError("Invalid PDF chunk header")
            name, idx, value=match.groups()
            rows=pdf_chunks.setdefault(name,{})
            if int(idx)!=len(rows):
                raise ValueError("Duplicate or out-of-order PDF chunk")
            rows[int(idx)]=value
        if label=="MILKUP_GUEST_APT_COMPLETED":
            completion.append(rest)
    completion_codes=[part.split(" ",1)[1] for part in completion if part.startswith(nonce+" ")]
    proof={"guestExitCodes":completion_codes,"actualGuestPoweredOff":True,"serialSha256":digest,"markers":markers,"productInstalled":False}
    (work/"engine-guest-evidence.json").write_text(json.dumps(proof,indent=2)+"\n")
    print(json.dumps(proof),flush=True)
    if pdf_chunks and "MILKUP_GUEST_PDF_GEOMETRY" in markers:
        if len(completion)!=1 or completion_codes not in (["0"],["1"]):
            raise ValueError("PDF evidence is not tied to the owned guest completion")
        expected={
            "MILKUP_GUEST_PACKAGE_INSTALL", "MILKUP_GUEST_DIRECT_LIBRARIES",
            "MILKUP_GUEST_PRIVATE_WEBKIT", "MILKUP_GUEST_ENGINE_LOADER",
        }
        if not expected.issubset(markers) or markers["MILKUP_GUEST_DIRECT_LIBRARIES"]["exact"]!=57:
            raise ValueError("PDF evidence lacks same-run isolation and loader witnesses")
        record_pdf_pair(pdf_chunks,markers["MILKUP_GUEST_PDF_GEOMETRY"],unavailable=pdf_unavailable)
    assert completion==[nonce+" 0"],"Native engine fixture guest did not complete: see typed markers"
    assert markers["MILKUP_GUEST_DIRECT_LIBRARIES"]["exact"]==57
    assert set(markers["MILKUP_GUEST_ENGINE_LOADER"]["processes"])=={
        "WebKitWebProcess","WebKitNetworkProcess","WebKitGPUProcess"}
    assert markers["MILKUP_GUEST_NATIVE_WEBKIT_PDF"]["nativeEngineFixtureOnly"] is True
    return proof
