"""Static NEEDED closure planning only; not an actual runtime mapping."""
from pathlib import Path, PurePosixPath
import re
from sdk_dso_package_owners import disk_identity, require

DIRS=('/usr/lib/x86_64-linux-gnu','/lib/x86_64-linux-gnu','/usr/lib','/lib','/lib64','/usr/lib64')
SONAME=re.compile(r'[A-Za-z0-9+_.-]+[.]so(?:[.][A-Za-z0-9+_.-]+)?')
ANCHORS=('libc.so.6','libgcc_s.so.1','libstdc++.so.6','ld-linux-x86-64.so.2')

def dynamic_entries(text):
    require(len(text.encode())<=65536,'Oversized dynamic section metadata')
    deps=re.findall(r'\(NEEDED\)[^\r\n]*\[([^\]]+)\]',text)
    name=re.findall(r'\(SONAME\)[^\r\n]*\[([^\]]+)\]',text)
    rpath=re.findall(r'\((?:RUNPATH|RPATH)\)[^\r\n]*\[([^\]]+)\]',text)
    require(len(deps)<=90 and len(deps)==len(set(deps)) and len(name)<=1
            and all(SONAME.fullmatch(x) for x in [*deps,*name]),'Invalid dynamic name')
    return deps,name[0] if name else None,rpath

def admitted_file(sdk,path):
    p=PurePosixPath(path)
    require(p.is_absolute() and p.as_posix()==path and '..' not in p.parts and
            path.startswith(tuple(x+'/' for x in DIRS)),'Invalid logical library path')
    candidate=sdk/path[1:]
    try:
        real=candidate.resolve(strict=True)
    except FileNotFoundError:
        return None
    require(real.is_relative_to(sdk) and real.is_file(),'SDK library path escape')
    with real.open('rb') as f:
        require(f.read(6)==b'\x7fELF\x02\x01','Not an exact ELF dynamic-library input')
    return real

def closure(sdk,observed,readelf):
    sdk=Path(sdk).resolve(strict=True)
    pending=[]
    found={}
    missing={}
    ambiguous={}
    rpaths={}
    named={}
    for o in observed:
        path=o['path']
        q=admitted_file(sdk,path)
        require(q and disk_identity(q)==o['sha256'],'SDK seed differs from observed exact file')
        pending.append((q,path,o['soname']))
    names=set(ANCHORS)
    while pending or names:
        if pending:
            p,logical,expected=pending.pop()
            if p in found:
                require(not expected or found[p]['soname']==expected,'Seen library SONAME drift')
                found[p]['logicalPaths']=sorted({*found[p]['logicalPaths'],logical})
                continue
            require(len(found)<380,'Static SDK closure exceeds inspected scope')
            deps,soname,paths=dynamic_entries(readelf(p))
            require(soname==expected or (logical.endswith('/ld-linux-x86-64.so.2') and soname is None),
                    'Library ELF SONAME does not match expected name')
            if paths:
                rpaths[logical]=paths
            found[p]={'sdkRealPath':'/'+str(p.relative_to(sdk)),'logicalPaths':[logical],'soname':soname,
                      'sha256':disk_identity(p),'needed':deps}
            names.update(x for x in deps if x not in named and x not in missing and x not in ambiguous)
            continue
        name=names.pop()
        if name in named or name in missing or name in ambiguous:
            continue
        candidates=[(x+'/'+name,admitted_file(sdk,x+'/'+name)) for x in DIRS]
        present=[(logical,q) for logical,q in candidates if q]
        if not present:
            missing[name]={'reason':'not-found-in-static-system-paths'}
        elif len({p for _,p in present})>1:
            ambiguous[name]=[x for x,_ in present]
        else:
            named[name]=present[0][1]
            pending.extend((p,logical,name) for logical,p in present)
    return {'scope':'static-candidates-not-runtime-mapping','runtimeResolved':False,
            'files':sorted(found.values(),key=lambda x:x['sdkRealPath']),
            'missing':missing,'ambiguous':ambiguous,'embeddedRpathsUnresolved':rpaths}
