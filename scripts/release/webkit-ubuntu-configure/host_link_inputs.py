"""Collect explicit host-library parity from authentic SDK Ninja graph, no engine build."""
from pathlib import Path, PurePosixPath
import hashlib, json, re, shlex, subprocess, sys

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
    require(lines and lines[0]==node+':' and len(lines)>2,'Missing exact link edge')
    rule=re.fullmatch(r'  input: (CXX_SHARED_LIBRARY_LINKER[A-Za-z0-9_]+)',lines[1])
    require(rule is not None and lines.count('  outputs:')==1,'Expected generated shared-library edge')
    rows={}
    for row in lines[2:lines.index('  outputs:')]:
        m=re.fullmatch(r'    (?:(\|\||\|) )?(.+)',row)
        require(m is not None and not m[2].startswith('|'),'Malformed link dependency row')
        kind={None:'explicit','|':'implicit','||':'order-only'}[m[1]]
        rows.setdefault(m[2],set()).add(kind)
    return rule[1],rows

def safe_path(v):
    p=PurePosixPath(v)
    return '..' not in p.parts and p.as_posix()==v

def reported(v):
    if re.fullmatch(r'[A-Za-z0-9_./:+-]{1,240}',v) and safe_path(v):
        return v
    return 'sha256:'+hashlib.sha256(v.encode()).hexdigest()

def link_inputs(node,database,rows):
    require(len(database.encode())<=2*1024**2,'Link database too large')
    entries=json.loads(database)
    require(isinstance(entries,list) and 1<=len(entries)<=12,'Unexpected link rule edge count')
    matches=[e for e in entries if e.get('output')==node]
    require(len(matches)==1 and matches[0].get('directory')=='/work/build','Missing exact compdb link edge')
    command=matches[0]['command']
    require(isinstance(command,str) and '\n' not in command and '\r' not in command,'Malformed link command')
    lex=shlex.shlex(command,posix=True,punctuation_chars=';&|<>')
    lex.whitespace_split=True
    lex.commenters=''
    segments=[[]]
    for t in lex:
        if t in ('&&',';','||','|','&','<','>','>>'):
            require(t=='&&','Unsupported link shell operator')
            segments.append([])
        else:
            segments[-1].append(t)
    links=[tokens for tokens in segments if any(tokens[i:i+2]==['-o',node] for i in range(len(tokens)-1))]
    require(len(links)==1,'Missing exact output argument in link command')
    args=links[0]
    require(args[0]=='/usr/bin/clang++-19' and '-shared' in args
            and all(not any(c in a for c in ('`','$','\n','\r')) for a in args),
            'Expected plain single shared-library command')
    paths=set()
    unresolved=set()
    for i,t in enumerate(args):
        if t.startswith('@') or ',@' in t:
            raise ValueError('Link response input not expanded: '+reported(t))
        if t=='-l':
            require(i+1<len(args),'Missing separate -l value')
            unresolved.add('-l'+reported(args[i+1]))
        elif t.startswith('-l') and not t.startswith(('-ld-path=','-load')):
            unresolved.add(reported(t))
        if t in ('-pthread','-pthreads') or t.startswith(('-Wl,-l','-Wl,-B','-Xlinker')):
            unresolved.add(reported(t))
        if not t.startswith('/') or i==0:
            continue
        p=PurePosixPath(t)
        if t.startswith('/work/build/') and safe_path(t):
            continue
        if t.startswith(HOST_DIRS) and safe_path(t) and p.name.endswith(('.a','.o')):
            continue
        require(t.startswith(HOST_DIRS) and safe_path(t) and SONAME.fullmatch(p.name),
                'Unsupported absolute linker operand: '+reported(t))
        paths.add(t)
    require(1<=len(paths)<=160,'Unexpected absolute system DSO operand count')
    nonoperands=[{'path':reported(v),'kind':sorted(kind)} for v,kind in sorted(rows.items())
                 if v.startswith('/') and v not in paths and not v.startswith('/work/build/')]
    return paths,{'graphRows':len(rows),
                  'explicitSystemDsoOperands':len(paths),'unresolvedSearchFlags':sorted(unresolved),
                  'commandOnly':sorted(paths-rows.keys()),'graphOnlyAbsoluteSample':nonoperands[:12],
                  'graphOnlyAbsoluteCount':len(nonoperands),
                  'linkCommandSha256':hashlib.sha256(command.encode()).hexdigest()}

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
    edges={}
    for i,target in enumerate(TARGETS):
        query=ns.call(['/usr/bin/ninja','-C','/work/build','-t','query',target],
                       f'sdk-webkit-link-graph-{i}',35)
        rule,rows=graph_inputs(target,query)
        commands=ns.call(['/usr/bin/ninja','-C','/work/build','-t','compdb','-x',rule],
                         f'sdk-webkit-expanded-link-command-{i}',35)
        members,edges[target]=link_inputs(target,commands,rows)
        paths.update(members)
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
            'exactCount':sum(v['status']=='exact' for v in found.values()),'nativePdfTested':False,'linkEdges':edges,
            'notExact':{p:v for p,v in found.items() if v['status']!='exact'}}
    (ns.execution/'host-link-input-report.json').write_text(json.dumps({**report,'allLinkInputs':found},sort_keys=True)+'\n')
    m.emit(**report)

if __name__=='__main__':
    from object_compile_probe import load_module
    require(len(sys.argv)==2,'New isolated work directory required')
    app=load_module('milk_host_link_input_entry',Path(__file__).resolve().parent/'run-rebased-sdk.py')
    app.run(Path(sys.argv[1]),after_resource=collect)
