"""Metadata-only candidate snapshot admission. Never downloads payload archives."""
from datetime import datetime, timedelta, timezone
from email.utils import parsedate_to_datetime
import importlib
import json
import os
from pathlib import Path
import sys
from urllib.parse import unquote, urlparse

ROOT=Path(__file__).resolve().parent
PACK=ROOT/"native-pdf"
sys.path.insert(0,str(PACK))
from same_run_aux_archives import GUEST_PLAN_SHA, QEMU_PLAN_SHA, archive_rows, verified_aux_indexes

SNAPSHOTS=("20261207T040000Z","20261206T230000Z","20261206T050000Z")

def audit_rows(sdk, needed, indexes):
    sdk_missing={q["package"]:q["version"] for q in sdk}
    aux_missing=set(needed)
    assigned={(q["index"],q["package"],q["version"]):q for q in sdk}
    for label, rows in indexes:
        for row in rows:
            pkg=row.get("Package");ver=row.get("Version");arch=row.get("Architecture")
            q=assigned.get((label,pkg,ver));tag=(pkg,ver,arch)
            if q or tag in needed:
                actual=(row["Filename"],int(row["Size"]),row["SHA256"])
            if q:
                expected=(unquote(urlparse(q["url"]).path)[8:],q["bytes"],q["sha256"])
                if actual!=expected or arch!=q["architecture"] or pkg not in sdk_missing:
                    raise ValueError("Unexpected signed SDK row for "+pkg)
                del sdk_missing[pkg]
            if tag in needed:
                if actual[1:]!=needed[tag][1:]:
                    raise ValueError("Conflicting signed auxiliary version for "+repr(tag))
                if actual==needed[tag]:
                    aux_missing.discard(tag)
    return {"missingSdk":sorted(sdk_missing.items()),"missingGuestOrQemu":sorted(aux_missing)}

def dates_info(m, suite, release, path):
    m.dates(release,suite!="resolute")
    dt=parsedate_to_datetime(release["Date"])
    remaining=[]
    if suite!="resolute":remaining.append(dt+timedelta(days=2))
    if "Valid-Until" in release:remaining.append(parsedate_to_datetime(release["Valid-Until"]))
    return {"suite":suite,"sha256":m.sha(path),"signedDate":dt.isoformat(),
            "validUntil":release.get("Valid-Until"),
            "freshnessDeadline":min(remaining).isoformat() if remaining else None}

def setup(m, root):
    assert root.is_absolute() and not root.exists() and root.parent.resolve()==root.parent
    root.mkdir(mode=0o700)
    for sub in ("home","tmp","gnupg"):(root/sub).mkdir(mode=0o700)
    m.WORK=root
    m.ENV={"PATH":"/usr/local/bin:/usr/bin:/bin","LANG":"C.UTF-8",
           "HOME":str(root/"home"),"TMPDIR":str(root/"tmp")}
    m.PHASE="metadata-only-fresh-snapshot"

def observe(app, m, stamp, suites, work, sdk, needed):
    setup(m,work)
    app.SNAPSHOT="https://snapshot.ubuntu.com/ubuntu/"+stamp+"/"
    observed=[];references=[];pins={}
    for suite, host in suites.items():
        base=app.SNAPSHOT+"dists/"+suite+"/"
        meta=app.get(base+"InRelease",suite+".InRelease",256*1024)
        signed=app.verified_inrelease(meta,{ROOT/"ubuntu-archive.asc":app.UBUNTU_KEY},"discovery-"+suite)
        assert (signed["Origin"],signed["Suite"],signed["Codename"])==("Ubuntu",suite,"resolute")
        info=dates_info(m,suite,signed,meta)
        observed.append(info)
        pins[suite]=(host,info["sha256"])
        table=m.table(signed["SHA256"])
        for component in ("main","universe"):
            raw=component+"/binary-amd64/Packages"
            ref=table[raw+".xz"]
            p=app.indexed(base+raw.rsplit("/",1)[0]+"/by-hash/SHA256/"+ref["sha256"],
                          suite+"-"+component+".xz",ref)
            label=f"{host}_ubuntu_dists_{suite}_{component}_binary-amd64_Packages"
            references.append((label,p,table[raw]))
    m.emit(snapshot=stamp,releases=observed)
    check=audit_rows(sdk,needed,((l,m.index_records(p,h)) for l,p,h in references))
    m.emit(snapshot=stamp,expectedSdk=len(sdk),expectedUnion=len(needed),
        missingSdkCount=len(check["missingSdk"]),missingAuxCount=len(check["missingGuestOrQemu"]),
        missingSdk=check["missingSdk"][:40],missingGuestOrQemu=check["missingGuestOrQemu"][:40])
    if any(check.values()):return None
    # Revalidate using the unchanged actual SDK routine and compiled-in lock.
    # A separate clean work directory makes the hash check independent of
    # discovery and has no package download/compile or inherited package cache.
    setup(m,work.with_name(work.name+"-strict"))
    app.RELEASES=pins
    app.sdk_inputs(sdk)
    verified_aux_indexes(app,m,needed)
    _,orig=app.webkit_input()
    deadlines=[datetime.fromisoformat(v["freshnessDeadline"]) for v in observed if v["freshnessDeadline"]]
    m.emit(snapshot=stamp,result="metadata-only-lock-compatible",releases=observed,
           remainingRollingSeconds=int((min(deadlines)-datetime.now(timezone.utc)).total_seconds()),
           authenticatedSdk=len(sdk),authenticatedGuest=243,authenticatedQemu=113,
           webkitSource=orig,noPackageArchives=True,noEngineBuild=True)
    return pins

def main(parent):
    assert os.geteuid()!=0 and os.uname().machine=="x86_64"
    osr=dict(l.split("=",1) for l in Path("/etc/os-release").read_text().splitlines() if "=" in l)
    assert osr["ID"].strip('"')=="ubuntu" and osr["VERSION_ID"].strip('"')=="26.04"
    assert parent.is_absolute() and parent.parent.resolve()==parent.parent and not parent.exists()
    parent.mkdir(mode=0o700)
    app=importlib.import_module("run-rebased-sdk")
    m=app.m
    suites={k:v[0] for k,v in app.RELEASES.items()}
    sdk=app.lock()
    assert m.sha(ROOT/"normal-path-2.54.3.patch")==m.PATCH
    gp=PACK/"inputs"/"approved-apt-resolved.json"
    qp=PACK/"inputs"/"ubuntu-qemu-tool-signed-plan.json"
    assert m.sha(gp)==GUEST_PLAN_SHA and m.sha(qp)==QEMU_PLAN_SHA
    gd,qd=json.loads(gp.read_text()),json.loads(qp.read_text())
    assert gd["changedGuest"] is False and qd["installed"] is False
    guests=archive_rows(gd["packages"],guest=True); qemu=archive_rows(qd["packages"],guest=False)
    assert sum(x[1] for x in guests.values())==193159894
    assert sum(x[1] for x in qemu.values())==48014116
    assert all(guests[k]==qemu[k] for k in guests.keys()&qemu.keys())
    for stamp in SNAPSHOTS:
        try:
            if observe(app,m,stamp,suites,parent/stamp,sdk,guests|qemu):
                return
        except (AssertionError,ValueError,OSError,RuntimeError) as exc:
            m.emit(snapshot=stamp,result="metadata-only-rejected",errorType=type(exc).__name__,
                   detail=str(exc)[:330],noEngineBuild=True)
    raise SystemExit("No candidate snapshot authenticated the unchanged package locks")
if __name__=="__main__":
    assert len(sys.argv)==2
    main(Path(sys.argv[1]))
