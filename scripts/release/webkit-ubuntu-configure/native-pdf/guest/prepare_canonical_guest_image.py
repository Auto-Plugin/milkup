"""Verify the exact Canonical-signed QEMU guest input, never boot or modify it."""
from pathlib import Path
from urllib.request import HTTPRedirectHandler, build_opener
import hashlib
import os
import re
import subprocess
import sys
import tempfile

from guest_boot_contract import BASE_NAME, BASE_SHA, sha

URL="https://cloud-images.ubuntu.com/releases/resolute/release-20261129/"
SIZE=845607424
FPR="D2EB44626FDDC30B513D5BB71A5D6C4C7DB87C81"
KEY_SHA="927138de292fac4d861105a052cf56e9c5921987da385c844d88f34d19b39ab0"
SUMS_SHA="4b2fb8a9ac804792168be01f1aa3768cd33d6b68520d3e52afdf7078b9cbb003"
SIG_SHA="2891a34534ec8d0397c6bf0aa8f0942513d30ff361bfb5556f3f0cfd94be9b0c"
DENIED={"BADSIG","ERRSIG","EXPSIG","EXPKEYSIG","REVKEYSIG","KEYEXPIRED","SIGEXPIRED","FAILURE","NO_PUBKEY"}


class SameEndpoint(HTTPRedirectHandler):
    def redirect_request(self,*args):
        raise RuntimeError("Pinned Canonical image redirect rejected")


def auth_metadata(key,sums,sig):
    for path,h,n in ((key,KEY_SHA,16384),(sums,SUMS_SHA,65536),(sig,SIG_SHA,8192)):
        assert path.is_file() and path.resolve()==path and 0<path.stat().st_size<=n and sha(path)==h
    with tempfile.TemporaryDirectory(prefix="milk-canonical-signature.") as raw:
        temp=Path(raw)
        env={"PATH":"/usr/bin:/bin","LC_ALL":"C","HOME":str(temp)}
        gpg=["/usr/bin/gpg","--batch","--no-options","--homedir",str(temp),
             "--no-default-keyring","--no-auto-key-retrieve"]
        def run(cmd):
            return subprocess.run([*gpg,*map(str,cmd)],env=env,timeout=25,check=True,
                                  text=True,capture_output=True).stdout
        keys=run(["--show-keys","--with-colons",key]).splitlines()
        ids=[line.split(":")[9] for line in keys if line.startswith("fpr:")]
        assert ids and ids[0]==FPR and sum(s.startswith("pub:") for s in keys)==1
        ring=temp/"image-keyring.gpg"
        run(["--output",ring,"--dearmor",key])
        sigs=run(["--keyring",ring,"--status-fd","1","--verify",sig,sums])
        rows=[s.split()[1:] for s in sigs.splitlines() if s.startswith("[GNUPG:] ")]
        assert all(s[0] not in DENIED for s in rows if s)
        assert [(s[1],s[-1]) for s in rows if s[:1]==["VALIDSIG"]]==[(FPR,FPR)]
    target=[line for line in sums.read_text().splitlines() if line.endswith(" *"+BASE_NAME)]
    assert target==[BASE_SHA+" *"+BASE_NAME],"Missing exact signed Canonical base"


def prepare(key,sums,sig,directory,*,allow_download):
    assert os.geteuid()>0 and directory.is_dir() and directory.resolve()==directory
    auth_metadata(key,sums,sig)
    base=directory/BASE_NAME
    if base.exists():
        assert base.is_file() and base.resolve()==base and base.stat().st_size==SIZE and sha(base)==BASE_SHA
    else:
        assert allow_download and not base.is_symlink()
        part=base.with_suffix(".part")
        assert not part.exists() and not part.is_symlink()
        url=URL+BASE_NAME
        count=0
        digest=hashlib.sha256()
        try:
            with build_opener(SameEndpoint).open(url,timeout=35) as response, part.open("xb") as out:
                assert response.url==url
                while chunk:=response.read(1024**2):
                    count+=len(chunk)
                    assert count<=SIZE
                    digest.update(chunk)
                    out.write(chunk)
            assert count==SIZE and digest.hexdigest()==BASE_SHA
            part.chmod(0o444)
            part.rename(base)
        finally:
            part.unlink(missing_ok=True)
    assert re.fullmatch("[a-f0-9]{64}",BASE_SHA) and not base.stat().st_mode&0o222
    return base


def prepare_from_endpoint(key,directory):
    assert os.geteuid()>0 and directory.is_dir() and directory.resolve()==directory
    results=[]
    for name,digest,cap in (("SHA256SUMS",SUMS_SHA,65536),("SHA256SUMS.gpg",SIG_SHA,8192)):
        out=directory/name
        assert not out.exists() and not out.is_symlink()
        url=URL+name
        with build_opener(SameEndpoint).open(url,timeout=25) as response:
            assert response.url==url
            payload=response.read(cap+1)
        assert 0<len(payload)<=cap and hashlib.sha256(payload).hexdigest()==digest
        with out.open("xb") as stream:
            stream.write(payload)
        out.chmod(0o444)
        results.append(out)
    return prepare(key,*results,directory,allow_download=True)


if __name__=="__main__":
    assert len(sys.argv)==5,"Expected fixed prepared metadata and owned target directory"
    selected=prepare(*map(Path,sys.argv[1:]),allow_download=False)
    print(f"Verified Canonical guest {selected.name} {BASE_SHA} (not booted)")
