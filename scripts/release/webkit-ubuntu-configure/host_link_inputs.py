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

def exact_command(node,database):
    require(len(database.encode())<=2*1024**2,'Link database too large')
    entries=json.loads(database)
    require(isinstance(entries,list) and 1<=len(entries)<=12,'Unexpected link rule edge count')
    matches=[e for e in entries if e.get('output')==node]
    require(len(matches)==1 and matches[0].get('directory')=='/work/build','Missing exact compdb link edge')
    command=matches[0]['command']
    require(isinstance(command,str) and '\n' not in command and '\r' not in command,'Malformed link command')
    return command

def tokens(command):
    lex=shlex.shlex(command,posix=True,punctuation_chars=';&|<>')
    lex.whitespace_split=True
    lex.commenters=''
    return list(lex)

def compiler_args(node,command):
    segments=[[]]
    for t in tokens(command):
        if t in ('&&',';','||','|','&','<','>','>>'):
            require(t=='&&','Unsupported link shell operator')
            segments.append([])
        else:
            segments[-1].append(t)
    links=[ts for ts in segments if any(ts[i:i+2]==['-o',node] for i in range(len(ts)-1))]
    require(len(links)==1,'Missing exact output argument in link command')
    args=links[0]
    require(args[0]=='/usr/bin/clang++-19' and '-shared' in args
            and all(not any(c in a for c in ('`','$','\n','\r')) for a in args),
            'Expected plain single shared-library command')
    return args[1:]

def response_token(t):
    return t.startswith('@') or ',@' in t

MARKS=('MILKUP_QA_LINK_FLAGS','MILKUP_QA_LINK_PATH','MILKUP_QA_LINK_LIBRARIES','MILKUP_QA_RSP','MILKUP_QA_END')
SHADOW_MANIFEST='milkqa-link-inspect.ninja'
SHADOW_RULES='CMakeFiles/milkqa-link-rules.ninja'

def shadow_files(build,rule):
    original=build/'build.ninja'; rules=build/'CMakeFiles/rules.ninja'
    for file in (original,rules):
        require(file.is_file() and not file.is_symlink() and file.stat().st_size<=64*1024**2,
                'Expected regular bounded CMake-generated Ninja manifest')
    manifest=original.read_text(); original_rules=rules.read_text()
    include='include CMakeFiles/rules.ninja'
    require(manifest.splitlines().count(include)==1,'Missing exact CMake rules include')
    rows=original_rules.splitlines(keepends=True)
    require(rows.count('rule '+rule+'\n')==1,'Missing exact CMake shared-library rule')
    start=rows.index('rule '+rule+'\n')+1
    end=next((j for j in range(start,len(rows)) if not rows[j].startswith('  ')),len(rows))
    command=[i for i in range(start,end) if rows[i].startswith('  command = ')]
    require(len(command)==1 and not rows[command[0]].endswith('$\n'),'Invalid CMake rule command')
    rsp=[rows[i].rstrip('\n') for i in range(start,end) if rows[i].startswith(('  rspfile = ','  rspfile_content = '))]
    if rsp:
        require(rsp[0]=='  rspfile = $RSP_FILE' and len(rsp)==2
                and re.fullmatch(r'  rspfile_content = \$in(?:_newline)?(?: \$LINK_PATH \$LINK_LIBRARIES)?',rsp[1]),
                'Unexpected CMake response-file binding')
    rows[command[0]]='  command = '+' '.join(
        f'{name} {value}' for name,value in zip(MARKS,('$LINK_FLAGS','$LINK_PATH','$LINK_LIBRARIES','$RSP_FILE',''))
    ).rstrip()+'\n'
    for path,data in ((build/SHADOW_MANIFEST,manifest.replace(include+'\n','include '+SHADOW_RULES+'\n')),
                      (build/SHADOW_RULES,''.join(rows))):
        require(not path.exists() and not path.is_symlink(),'Probe shadow already exists')
        with path.open('x') as f: f.write(data)
    return bool(rsp)

def binding_args(node,database):
    cmd=exact_command(node,database)
    ts=tokens(cmd)
    require(all(ts.count(mark)==1 for mark in MARKS),'Missing or duplicated CMake binding marker')
    ix=[ts.index(mark) for mark in MARKS]
    require(ix==sorted(ix) and ix[0]==0 and ix[-1]==len(ts)-1,'Reordered CMake binding markers')
    flags,search,libraries,rsp=[ts[a+1:b] for a,b in zip(ix,ix[1:])]
    require(not any(x in {'&&',';','||','|','&','<','>','>>'} for x in ts),'Unexpected CMake binding operator')
    require(len(rsp)<=1,'Unexpected CMake response-path grouping')
    return [*flags,*search,*libraries],rsp[0] if rsp else None

def link_inputs(node,database,rows,*,bindings=None,has_rsp=False):
    command=exact_command(node,database)
    args=compiler_args(node,command)
    responses=[t for t in args if response_token(t)]
    mode='expanded-link-command'
    unresolved_rsp=[]
    if responses and bindings is not None:
        bound,rsp=binding_args(node,bindings)
        if not (has_rsp and rsp and safe_path(rsp) and
                re.fullmatch(r'(?:/work/build/)?CMakeFiles/[A-Za-z0-9_.-]+[.]rsp',rsp)
                and responses in [['@'+rsp],['-Wl,@'+rsp]]
                and all(PurePosixPath(v).suffix in {'.o','.obj'}
                        for v,kinds in rows.items() if 'explicit' in kinds)):
            unresolved_rsp=[{'kind':'driver' if t.startswith('@') else 'linker',
                             'pathOrHash':reported(t.split('@',1)[1])} for t in responses]
        # Exact per-edge linker bindings are independent of Ninja response
        # expansion; record a coverage gap if the expanded command also
        # references a response whose contents may add more runtime operands.
        unresolved_rsp.extend({'kind':'link-binding','pathOrHash':reported(t.split('@',1)[1])}
                              for t in bound if response_token(t))
        args=[x for x in [*bound,*args] if not response_token(x)]
        mode='evaluated-cmake-link-bindings-plus-known-command-operands'
    paths=set()
    unresolved=set()
    for i,t in enumerate(args):
        if response_token(t):
            raise ValueError('Unmeasured response operand: '+reported(t.split('@',1)[1]))
        if t=='-l':
            require(i+1<len(args),'Missing separate -l value')
            unresolved.add('-l'+reported(args[i+1]))
        elif t.startswith('-l') and not t.startswith(('-ld-path=','-load')):
            unresolved.add(reported(t))
        if t in ('-pthread','-pthreads') or t.startswith(('-Wl,-l','-Wl,-B','-Xlinker')):
            unresolved.add(reported(t))
        if not t.startswith('/'):
            continue
        p=PurePosixPath(t)
        if t.startswith('/work/build/') and safe_path(t):
            continue
        if t.startswith(HOST_DIRS) and safe_path(t) and p.name.endswith(('.a','.o')):
            continue
        require(t.startswith(HOST_DIRS) and safe_path(t) and SONAME.fullmatch(p.name),
                'Unsupported absolute linker operand: '+reported(t))
        paths.add(t)
    require(len(paths)<=160,'Unexpected absolute system DSO operand count')
    nonoperands=[{'path':reported(v),'kind':sorted(kind)} for v,kind in sorted(rows.items())
                 if v.startswith('/') and v not in paths and not v.startswith('/work/build/')]
    return paths,{'graphRows':len(rows),
                  'explicitSystemDsoOperands':len(paths),'unresolvedSearchFlags':sorted(unresolved),
                  'commandOnly':sorted(paths-rows.keys()),'graphOnlyAbsoluteSample':nonoperands[:12],
                  'graphOnlyAbsoluteCount':len(nonoperands),
                  'linkCommandSha256':hashlib.sha256(command.encode()).hexdigest(),
                  'mappingMode':mode,'unmeasuredResponses':unresolved_rsp}

WEBKIT_OBJECT_RSP={
    TARGETS[0]:('WebKit',{'WebKitUIProcess','WebKitWebProcess','WebKitGPUProcess','WebKitNetworkProcess','WebKitShared'}),
    TARGETS[1]:('JavaScriptCore',{'JavaScriptCoreJIT'}),
}

def attest_object_rsp(node,build,rows,edge):
    family,names=WEBKIT_OBJECT_RSP[node]
    allowed={f'/work/build/Source/{family}/CMakeFiles/{n}.dir/Release/objects.rsp':n for n in names}
    verified={}
    for row in edge['unmeasuredResponses']:
        v=row['pathOrHash']
        if v in verified:
            continue
        if v not in allowed or row['kind'] not in {'driver','link-binding'}:
            continue
        rel=v.removeprefix('/work/build/')
        if not rows.get(v,rows.get(rel,set())) & {'implicit','explicit'}:
            continue
        path=build/rel
        if not (path.is_file() and not path.is_symlink() and path.resolve().is_relative_to(build)
                and 0<path.stat().st_size<=1*1024**2):
            continue
        object_root=f'/work/build/Source/{family}/CMakeFiles/{allowed[v]}.dir/'
        values=path.read_text().splitlines()
        if not (1<=len(values)<=10000 and len(values)==len(set(values))
                and all(safe_path(x) and x.startswith(object_root) and x.endswith('.o')
                        and rows.get(x,rows.get(x.removeprefix('/work/build/'),set())) & {'implicit','explicit'}
                        for x in values)):
            continue
        verified[v]={'objectCount':len(values),'sha256':sha(path)}
    edge['unmeasuredResponses']=[r for r in edge['unmeasuredResponses'] if r['pathOrHash'] not in verified]
    edge['verifiedObjectOnlyResponses']=verified


def read_soname(text):
    rows=re.findall(r'\(SONAME\)[^\r\n]*\[([^\]]+)\]',text)
    require(len(rows)==1 and SONAME.fullmatch(rows[0]),'Missing or invalid SDK runtime SONAME')
    return rows[0]

def parse_cache(text,sonames):
    require(len(text.encode())<=2*1024**2,'Unexpected host loader-cache listing size')
    result={}
    outside={}
    observed=0
    for line in text.splitlines():
        m=re.fullmatch(r'\s*(\S+)\s+\(libc6,x86-64(?:,[^)]{1,64})?\)\s+=>\s+(/\S+)\s*',line)
        if m and SONAME.fullmatch(m[1]):
            observed+=1
            if m[1] not in sonames:
                continue
            path=m[2]
            if path.startswith(HOST_DIRS) and safe_path(path):
                result.setdefault(m[1],[]).append(path)
            else:
                outside.setdefault(m[1],[]).append(reported(path))
    require(observed>0,'Host amd64 loader cache unavailable')
    return result,outside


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
        response=any(response_token(t) for t in compiler_args(target,exact_command(target,commands)))
        bindings=None
        has_rsp=False
        if response:
            for name in (SHADOW_MANIFEST,SHADOW_RULES):
                require(not (build/name).exists() and not (build/name).is_symlink(),'Shadow already exists')
            try:
                has_rsp=shadow_files(build,rule)
                bindings=ns.call(['/usr/bin/ninja','-C','/work/build','-f',SHADOW_MANIFEST,'-t','compdb',rule],
                                 f'sdk-webkit-link-bindings-{i}',35)
            finally:
                for name in (SHADOW_MANIFEST,SHADOW_RULES):
                    (build/name).unlink(missing_ok=True)
        members,edges[target]=link_inputs(target,commands,rows,bindings=bindings,has_rsp=has_rsp)
        attest_object_rsp(target,build,rows,edges[target])
        m.emit(stage=f'sdk-exact-link-operands-{i}',target=target,**edges[target])
        paths.update(members)
    require(bool(paths),'No explicit system DSO operands across the two link edges')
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
        found[name]={'soname':soname,'sdkSha256':digest}
    cache,outside=parse_cache(subprocess.check_output(['/usr/sbin/ldconfig','-p'],
                      env={'PATH':'/usr/bin:/bin','LANG':'C.UTF-8'},text=True,timeout=12),
                      {row['soname'] for row in found.values() if 'soname' in row})
    for row in found.values():
        soname=row.get('soname')
        if soname is None:
            continue
        candidates={}
        for logical in cache.get(soname,[]):
            try: real=Path(logical).resolve(strict=True)
            except FileNotFoundError: candidates[logical]='missing';continue
            if not str(real).startswith(HOST_DIRS) or not real.is_file():
                candidates[logical]='resolved-outside-trusted-system-paths'
                continue
            candidates[logical]='exact' if sha(real)==row['sdkSha256'] else 'different'
        outside_paths=sorted(set(outside.get(soname,[])))
        status='exact' if candidates and set(candidates.values())=={'exact'} and not outside_paths else 'different-missing-or-untrusted'
        row.update(candidates=candidates,excludedNonSystemCandidates=outside_paths,status=status)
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
