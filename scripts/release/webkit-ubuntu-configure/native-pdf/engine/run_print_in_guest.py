"""Drive the exact same-run native print fixture inside the no-NIC guest."""
import base64
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import stat
import subprocess
import sys
import tempfile

from deploy_guest_private_runtime import MEDIA, guest_guard
from stage_runtime_contract import file_digest, require

WORK=Path("/work")
FOLDER=Path("/opt/milkup-print-proof")
UID=1000
GID=1000

phase="entry"

def mark(value):
    global phase
    phase=value


def run(argv, *, env=None, limit=120, capture=True):
    return subprocess.run(argv, env=env, timeout=limit, check=True, text=True,
                          capture_output=capture).stdout


def seed_fixture(hash_expected):
    mark("admit-print-executable")
    guest_guard()
    source=MEDIA/"print-probe"
    require(re.fullmatch("[a-f0-9]{64}",hash_expected) and source.resolve()==source and
            stat.S_ISREG(source.lstat().st_mode) and 4096<=source.stat().st_size<=5*1024**2
            and file_digest(source)==hash_expected,"Invalid same-build print executable")
    with source.open("rb") as f:
        require(f.read(6)==b"\x7fELF\x02\x01","Expected native Linux print fixture")
    require(not WORK.exists() and not WORK.is_symlink(),"Duplicate or pre-existing guest workspace")
    mark("stage-print-executable")
    WORK.mkdir(mode=0o755)
    dest=WORK/"print-probe"
    with source.open("rb") as src, dest.open("xb") as dst:
        shutil.copyfileobj(src,dst,1024**2)
    dest.chmod(0o555)
    require(dest.resolve()==dest and file_digest(dest)==hash_expected,"Guest copy digest differs")
    ordinary=WORK/"fixtures"
    ordinary.mkdir(mode=0o700)
    os.chown(ordinary,UID,GID)


def report_geometry(raw, evidence):
    require(isinstance(raw,str) and 0<len(raw)<=7601 and len(raw.splitlines())==1,
            "Missing or unbounded geometry receipt")
    report=json.loads(raw)
    files=report.get("files",{})
    require(report.get("scope")=="native-synthetic-pair-measurements-not-acceptance"
            and set(files)==set(evidence)
            and all(files[k].get("sha256")==evidence[k]["outputSha256"] for k in evidence),
            "Geometry receipt must bind both real observed PDF hashes")
    print("MILKUP_GUEST_PDF_GEOMETRY "+raw.strip(),flush=True)


def emit_owned_pdf_pair(folder, evidence):
    """Bounded evidence for two known synthetic files; no arbitrary guest data."""
    pair={}
    for name in ("links","no-links"):
        file=folder/(name+".pdf")
        with os.fdopen(
            os.open(file,os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK|os.O_CLOEXEC),"rb"
        ) as stream:
            info=os.fstat(stream.fileno())
            require(stat.S_ISREG(info.st_mode) and info.st_uid==UID
                    and 1024<=info.st_size<=96*1024 and info.st_nlink==1,
                    "Synthetic PDF is outside evidence envelope")
            data=stream.read(96*1024+1)
            require(len(data)==info.st_size and data.startswith(b"%PDF-")
                    and hashlib.sha256(data).hexdigest()==evidence[name]["outputSha256"],
                    "Synthetic PDF changed since the same-run process witness")
            pair[name]=data
    for name,data in pair.items():
        for index, offset in enumerate(range(0,len(data),1536)):
            part=base64.b64encode(data[offset:offset+1536]).decode("ascii")
            print(f"MILKUP_GUEST_PDF_BYTES {name} {index:02d} {part}",flush=True)


def ordinary_work():
    mark("admit-ordinary-print-process")
    require(os.getuid()==UID and os.getgid()==GID and os.geteuid()==UID,
            "Native print must run as the fresh ordinary test account")
    require(set(p.name for p in Path("/sys/class/net").iterdir())=={"lo"},
            "Expected a guest with no NIC")
    require(not any(k in os.environ for k in ("LD_LIBRARY_PATH","LD_PRELOAD","LD_AUDIT",
                                              "WEBKIT_DISABLE_SANDBOX_THIS_IS_DANGEROUS")),
            "No loader or sandbox overrides may enter this guest test")
    test=WORK/"fixtures"
    require(test.resolve()==test and test.is_dir() and test.stat().st_uid==UID
            and next(test.iterdir(),None) is None, "An owned empty fixture workspace is required")
    env={"PATH":"/usr/bin:/bin","LANG":"C.UTF-8","LC_ALL":"C.UTF-8","HOME":"/home/milkqa"}
    pdf_probe=FOLDER/"pdf_links.py"
    mark("generate-fixture-pair")
    run(["/usr/bin/python3","-I",str(pdf_probe),"fixtures",str(test)],env=env)
    mark("run-native-print-and-observe-mappings")
    with tempfile.TemporaryDirectory(prefix="milk-webkit-xdg.",dir="/tmp") as directory:
        env["XDG_RUNTIME_DIR"]=directory
        raw=run(["/usr/bin/dbus-run-session","--","/usr/bin/xvfb-run","-n","93",
                 "--server-args=-screen 0 1280x900x24 -nolisten tcp",
                 "/usr/bin/python3","-B",str(FOLDER/"engine_pdf_witness.py"),
                 str(MEDIA/"webkit-stage-manifest.json"),str(test)],env=env,limit=160)
    mark("verify-mappings-and-sandbox")
    evidence=json.loads(raw)
    require(set(evidence)=={"links","no-links"} and all(
        r["webProcessInOwnPidAndNetwork"] is True and r["matchedMappedLibraries"] is True
        and r["exactMainProcessLibraries"] is True for r in evidence.values()),
        "No native exact-process witness for both test cases")
    # Do not perturb the existing verifier if a sample is outside the export budget.
    try:
        emit_owned_pdf_pair(test,evidence)
    except (OSError, ValueError):
        print("MILKUP_GUEST_PDF_BYTES_UNAVAILABLE",flush=True)
    mark("verify-pdf-unicode-links-and-pages")
    try:
        measurements=run(["/usr/bin/python3","-I",str(pdf_probe),"verify",str(test)],env=env,limit=45)
    except subprocess.CalledProcessError as error:
        if error.stdout:
            report_geometry(error.stdout,evidence)
        raise
    report_geometry(measurements,evidence)
    mark("bind-independently-verified-pdf-hashes")
    result=json.loads((test/"result.json").read_text())
    require(result=={"status":"passed","scope":"verify",
                     "pdfSha256":{k:r["outputSha256"] for k,r in evidence.items()}},
            "Independent printable Chinese/links proof does not match actual outputs")
    print("MILKUP_GUEST_NATIVE_WEBKIT_PDF "+json.dumps({
        "nativeEngineFixtureOnly":True,"sameRunWebProcess":evidence,
        "threePagesOriginalUnicodeAndUriRectangleControl":True,
        "installedProduct":False,"tablePaginationCalibrated":False,
    }),flush=True)


def failure_evidence(error, step):
    # Bounded, owned synthetic fixture diagnostics only; never arbitrary
    # guest console output. Failure still exits nonzero.
    evidence={"phase":step,"errorType":type(error).__name__,
              "message":str(error)[:380]}
    if isinstance(error,(subprocess.CalledProcessError,subprocess.TimeoutExpired)):
        evidence["returnCode"]=getattr(error,"returncode",None)
        stderr=error.stderr or b""
        if isinstance(stderr,bytes): stderr=stderr.decode(errors="replace")
        evidence["stderrTail"]=stderr[-870:]
    return evidence


if __name__=="__main__":
    try:
        if len(sys.argv)==3 and sys.argv[1]=="stage":
            seed_fixture(sys.argv[2])
        elif sys.argv[1:]==["verify"]:
            ordinary_work()
        else:
            raise SystemExit("Expected stage SHA or verify")
    except Exception as error:
        print("MILKUP_GUEST_NATIVE_PRINT_FAILURE "+json.dumps(failure_evidence(error,phase)),flush=True)
        raise
