"""Collect explicit host-library parity from authentic SDK Ninja graph, no engine build."""
from pathlib import Path, PurePosixPath
import hashlib, json, re, subprocess, sys

TARGETS=('lib/libwebkit2gtk-4.1.so.0.24.6','lib/libjavascriptcoregtk-4.1.so.0.11.10')
HOST_DIRS=('/usr/lib/','/lib/','/usr/lib64/','/lib64/')
LOADER='/lib64/ld-linux-x86-64.so.2'
SONAME=re.compile(r'[A-Za-z0-9.+_-]+[.]so(?:[.][A-Za-z0-9.+_-]+)?')

def require(v,msg):
    if not v: raise ValueError(msg)

def sha(p):
    with p.open('rb') as f: return hashlib.file_digest(f,'sha256').hexdigest()

def graph_inputs(node,result):
    require(node in TARGETS and len(result.encode())<=2*1024**2,'Unexpected link query')
    lines=result.splitlines()
    require(lines and lines[0]==node+':' and len(lines)>2
            and lines[1].startswith('  input: CXX_SHARED_LIBRARY_LINKER'),'Expected generated shared-library edge')
    require(lines.count('  outputs:')==1,'Missing link edge boundary')
    paths=set()
    for row in lines[2:lines.index('  outputs:')]:
        require(row.startswith('    '),'Malformed link input row')
        v=row.strip().lstrip('|').strip()
        if v.startswith('/'):
            p=PurePosixPath(v)
            require('..' not in p.parts and p.as_posix()==v,'Link input escaped')
            if v.startswith('/work/build/') or (p.name.endswith('.a') and v.startswith(HOST_DIRS)):
                continue
            require(SONAME.fullmatch(p.name) and v.startswith(HOST_DIRS),'Unexpected absolute link input')
            paths.add(v)
    require(5<=len(paths)<=160,'Unexpected explicit system DSO count')
    return paths

def read_soname(text):
    rows=re.findall(r'\(SONAME\)[^\r\n]*\[([^\]]+)\]',text)
    require(len(rows)==1 and SONAME.fullmatch(rows[0]),'Missing or invalid SDK runtime SONAME')
    return rows[0]

def parse_cache(text):
    require(len(text.encode())<=2*1024**2,'Unexpected host loader-cache listing size')
    result={}
    for line in text.splitlines():
        m=re.fullmatch(r'\s*(\S+)\s+\(libc6,x86-64(?:,[^)]{1,64})?\)\s+=>\s+(/\S+)\s*',line)
        if m and SONAME.fullmatch(m[1]):
            require(m[2].startswith(HOST_DIRS) and '..' not in PurePosixPath(m[2]).parts,'Inadmissible host cache native DSO')
            result.setdefault(m[1],[]).append(m[2])
    require(bool(result),'Host amd64 public loader cache unavailable')
    return result

def collect(m,ns,build,source,certificate):
    m.PHASE='host-system-link-input-mapping-only'
    paths=set()
    for i,target in enumerate(TARGETS):
        query=ns.call(['/usr/bin/ninja','-C','/work/build','-t','query',target],
                       f'sdk-webkit-link-graph-{i}',35)
        paths.update(graph_inputs(target,query))
    cache=parse_cache(subprocess.check_output(['/usr/sbin/ldconfig','-p'],
                      env={'PATH':'/usr/bin:/bin','LANG':'C.UTF-8'},text=True,timeout=12))
    found={}
    for name in sorted(paths):
        f=(ns.sdk/name[1:]).resolve(strict=True)
        require(f.is_relative_to(ns.sdk) and f.is_file(),'SDK link input escaped')
        digest=sha(f)
        with f.open('rb') as raw: is_elf=raw.read(4)==b'\x7fELF'
        if not is_elf:
            found[name]={'sdkSha256':digest,'status':'not-an-elf-link-input'}
            continue
        soname=read_soname(ns.call(['/usr/bin/readelf','-d','/'+str(f.relative_to(ns.sdk))],
                                  'sdk-soname-'+digest[:16],20))
        candidates={}
        for logical in cache.get(soname,[]):
            try: real=Path(logical).resolve(strict=True)
            except FileNotFoundError: candidates[logical]='missing';continue
            require(str(real).startswith(HOST_DIRS) and real.is_file(),'Host DSO escaped system directories')
            candidates[logical]='exact' if sha(real)==digest else 'different'
        status='exact' if candidates and set(candidates.values())=={'exact'} else 'different-or-missing'
        found[name]={'soname':soname,'sdkSha256':digest,'candidates':candidates,'status':status}
    host=Path(LOADER).resolve(strict=True)
    sdk=(ns.sdk/LOADER[1:]).resolve(strict=True)
    require(sdk.is_relative_to(ns.sdk),'SDK loader escaped authenticated root')
    report={'status':'observed-direct-link-inputs-only','count':len(found),'loaderByteMatch':sha(host)==sha(sdk),
            'exactCount':sum(v['status']=='exact' for v in found.values()),'nativePdfTested':False,
            'notExact':{p:v for p,v in found.items() if v['status']!='exact'}}
    (ns.execution/'host-link-input-report.json').write_text(json.dumps({**report,'allLinkInputs':found},sort_keys=True)+'\n')
    m.emit(**report)

if __name__=='__main__':
    from object_compile_probe import load_module
    require(len(sys.argv)==2,'New isolated work directory required')
    app=load_module('milk_host_link_input_entry',Path(__file__).resolve().parent/'run-rebased-sdk.py')
    app.run(Path(sys.argv[1]),after_resource=collect)
