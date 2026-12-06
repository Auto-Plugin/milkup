"""Check the 57 previously measured SDK target DSOs in an ordinary offline guest."""
from pathlib import Path, PurePosixPath
import hashlib,json,os,re,subprocess,sys

SEED_SHA='7fd2096073c19ae30dce2ea1fbd54218bec1efcab72b5453f86e9fbadeffe77e'
PREFIXES=('/usr/lib/','/usr/lib64/','/lib/','/lib64/')

def digest(p):
    with p.open('rb') as f:
        return hashlib.file_digest(f,'sha256').hexdigest()

def verify(witness):
    assert os.getuid()!=0 and sorted(p.name for p in Path('/sys/class/net').iterdir())==['lo']
    assert digest(witness)==SEED_SHA
    r=json.loads(witness.read_text())
    roots=r['rows']
    assert r['runId']==47637274452 and len(roots)==57
    cache=subprocess.check_output(['/usr/sbin/ldconfig','-p'],text=True,timeout=15,
                                  env={'PATH':'/usr/bin:/bin','LC_ALL':'C'})
    assert len(cache.encode())<2*1024**2
    by_name={}
    for line in cache.splitlines():
        m=re.fullmatch(r'\s*(\S+)\s+\(libc6,x86-64(?:,[^)]{1,64})?\)\s+=>\s+(/\S+)\s*',line)
        if m: by_name.setdefault(m[1],[]).append(m[2])
    out=[]
    for row in roots:
        name=row['soname']; expect=row['sha256']; choices={}
        assert re.fullmatch(r'[0-9a-f]{64}',expect)
        for raw in by_name.get(name,[]):
            assert raw.startswith(PREFIXES) and str(PurePosixPath(raw))==raw and '..' not in PurePosixPath(raw).parts
            actual=Path(raw).resolve(strict=True)
            assert str(actual).startswith(PREFIXES) and actual.is_file()
            choices[str(actual)]='exact' if digest(actual)==expect else 'different'
        out.append({'soname':name,'choices':choices,'exact':bool(choices) and set(choices.values())=={'exact'}})
    return {'scope':'ordinary-no-NIC-guest-direct-library-hashes-only','exact':sum(x['exact'] for x in out),
            'count':len(out),'notExact':[x for x in out if not x['exact']],
            'actualWebKitTested':False,'nativePdfTested':False}

if __name__=='__main__':
    r=verify(Path(sys.argv[1]))
    print('MILKUP_GUEST_DIRECT_LIBRARIES '+json.dumps(r,separators=(',',':')),flush=True)
    raise SystemExit(0 if r['exact']==r['count'] else 5)
