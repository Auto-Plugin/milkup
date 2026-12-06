"""Stage signed guest and QEMU package closures from the same SDK admission."""
from collections import defaultdict
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path, PurePosixPath
from urllib.parse import quote, unquote, urlsplit
import json
import os
import re

GUEST_PLAN_SHA="337f4f5031eeb3468bc4ca7ecf9c678e9c8e9cf15ac30a433b8449980f616bb9"
QEMU_PLAN_SHA="e8a12cf9b3771fbf86ecb26bc939fe82a131bc4725411deb4b42cb76d5e6cd8e"


def archive_rows(data, *, guest):
    assert len(data)==(243 if guest else 113)
    by_key={}
    for r in data:
        tag=(r["package"],r["version"],r["architecture"])
        assert tag not in by_key and tag[2] in {"amd64","all"}
        if guest:
            u=urlsplit(r["url"])
            assert u.scheme=="https" and u.netloc in {"archive.ubuntu.com","security.ubuntu.com"}
            assert not u.query and not u.fragment and u.path.startswith("/ubuntu/pool/")
            rel=unquote(u.path[len("/ubuntu/"):])
        else:
            rel=r["relativePool"]
        pool=PurePosixPath(rel)
        assert not pool.is_absolute()
        assert ".." not in pool.parts and pool.as_posix()==rel and pool.parts[0]=="pool"
        assert re.fullmatch(r"[A-Za-z0-9+~._:-]+[.]deb",pool.name)
        if guest:
            assert pool.name==r["file"]
        assert isinstance(r["bytes"],int) and 0<r["bytes"]<=200*1024**2
        assert re.fullmatch("[a-f0-9]{64}",r["sha256"])
        by_key[tag]=(rel,r["bytes"],r["sha256"])
    assert len({PurePosixPath(v[0]).name for v in by_key.values()})==len(data)
    return by_key


def verified_aux_indexes(rebased,m,needed):
    matched=defaultdict(set)
    for suite,(_,release_sha) in rebased.RELEASES.items():
        release=m.WORK/(suite+".InRelease")
        assert release.is_file() and m.sha(release)==release_sha
        parsed=rebased.verified_inrelease(
            release,{m.D/"ubuntu-archive.asc":rebased.UBUNTU_KEY},"aux-"+suite)
        assert (parsed["Origin"],parsed["Suite"],parsed["Codename"])==("Ubuntu",suite,"resolute")
        m.dates(parsed,suite!="resolute")
        signed=m.table(parsed["SHA256"])
        for component in ("main","universe"):
            index=m.WORK/(suite+"-"+component+".xz")
            raw=f"{component}/binary-amd64/Packages"
            rowhash=signed[raw+".xz"]
            assert index.is_file() and index.stat().st_size==rowhash["bytes"] and m.sha(index)==rowhash["sha256"]
            for row in m.index_records(index,signed[raw]):
                tag=(row.get("Package"),row.get("Version"),row.get("Architecture"))
                if tag in needed:
                    actual=(row["Filename"],int(row["Size"]),row["SHA256"])
                    assert actual[1:]==needed[tag][1:],("Conflicting signed bytes for exact package version",suite,component,tag)
                    # An identical pool artifact can be promoted from universe
                    # to main. The chosen pool URL must still have an exact row.
                    if actual==needed[tag]:
                        matched[tag].add(suite+"/"+component)
    assert set(matched)==set(needed),"Incomplete guest/QEMU package signed membership"


def stage(rebased,m,guest_plan,qemu_plan):
    assert m.sha(guest_plan)==GUEST_PLAN_SHA and m.sha(qemu_plan)==QEMU_PLAN_SHA
    gd=json.loads(guest_plan.read_text());qd=json.loads(qemu_plan.read_text())
    assert gd["changedGuest"] is False and qd["installed"] is False
    guests=archive_rows(gd["packages"],guest=True)
    tools=archive_rows(qd["packages"],guest=False)
    assert sum(x[1] for x in guests.values())==193159894
    assert sum(x[1] for x in tools.values())==48014116
    assert all(guests[k]==tools[k] for k in guests.keys()&tools.keys())
    needed=guests|tools
    verified_aux_indexes(rebased,m,needed)
    packed=m.WORK/"aux-package-inputs"
    packed.mkdir(mode=0o700)
    destinations={name:packed/name for name in ("guest","qemu","pool")}
    for directory in destinations.values():
        directory.mkdir(mode=0o700)
    by_file={}
    for rel,n,h in needed.values():
        name=PurePosixPath(rel).name
        assert by_file.setdefault(name,(rel,n,h))==(rel,n,h)
    def found(item):
        name,(rel,n,h)=item
        base=m.WORK/"packages"/name
        out=destinations["pool"]/name
        if base.exists():
            assert base.is_file() and base.resolve()==base and base.stat().st_size==n and m.sha(base)==h
            os.link(base,out)
        else:
            rebased.get(rebased.SNAPSHOT+quote(rel,safe="/-._~"),str(out.relative_to(m.WORK)),n,h,n)
    with ThreadPoolExecutor(max_workers=5) as workers:
        list(workers.map(found,sorted(by_file.items())))
    for selected, output in ((guests,destinations["guest"]),(tools,destinations["qemu"])):
        for rel,n,h in selected.values():
            cache=destinations["pool"]/PurePosixPath(rel).name
            assert cache.is_file() and cache.stat().st_size==n and m.sha(cache)==h
            os.link(cache,output/cache.name)
    m.emit(status="same-run-guest-and-emulator-archives-signed",guestPackages=len(guests),
           emulatorPackages=len(tools),deduplicatedArchives=len(by_file),
           guestInstalled=False,emulatorHostInstalled=False)
    return destinations["guest"],destinations["qemu"]
