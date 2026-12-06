"""Admit only generated WebKit/JSC public headers and compile the QA helper early."""
from pathlib import Path, PurePosixPath
import hashlib
import json
import posixpath
import re
import shlex
import sys

def require(condition,message):
    if not condition:
        raise ValueError(message)

def file_digest(path):
    with path.open('rb') as stream:
        return hashlib.file_digest(stream,'sha256').hexdigest()


DIRECTORIES=('WebKitGTK/DerivedSources/webkit/','WebKitGTK/DerivedSources/webkit2/',
             'JavaScriptCoreGLib/DerivedSources/jsc/')
NEEDED=('WebKitGTK/DerivedSources/webkit2/webkit2.h',
        'WebKitGTK/DerivedSources/webkit/WebKitWebView.h',
        'WebKitGTK/DerivedSources/webkit/WebKitPrintOperation.h',
        'JavaScriptCoreGLib/DerivedSources/jsc/jsc.h')
# This is exactly JavaScriptCore_PUBLIC_FRAMEWORK_HEADERS from the
# authenticated 2.54.3 CMakeLists. Its copy target can have unrelated order
# dependencies, so reproduce only the eight reviewed copies, not its closure.
JSC_PUBLIC={
    'JSBase.h':'ba9466ac85ad50ea05cb43ae6ae93f42a6764980f93627b0e67330ef0c8ff8c4',
    'JSContextRef.h':'ae4b64ecfc14644a17a97d673fef0a93db413f51c4468ea25c6e3a72f1e0bbd2',
    'JSObjectRef.h':'28d3025f767d0208be0561c0c67602aae16185c5007ebf58923513956b187c6e',
    'JSStringRef.h':'20091cc5435fd835d3a0f4ec5a2be8a76503aee57d88ae71b8834350f02e1482',
    'JSTypedArray.h':'3f9b49cb1a573e643130bf267a924f04737317d8561a52615e0ff3ad8143952e',
    'JSValueRef.h':'6784d14dae868ace539270775f7ec9746666f1587a7ed212108f41532c9ca7cc',
    'JavaScript.h':'a6745932adc36ac24f8df05568dc3171401caa1d3a0d6e069dc77aa35715e1a4',
    'WebKitAvailability.h':'0e3657fe1f5538e50f02252a526c45c26f39478da82289fb1217a649fed71b89',
}
JSC_INCLUDE_ROOT='/work/print-jsc-headers'
JSC_INTERFACE=JSC_INCLUDE_ROOT+'/JavaScriptCore/'
CLANG_RESOURCE='/usr/lib/llvm-19/lib/clang/19'
CLANG_SYSTEM_HEADERS=(CLANG_RESOURCE+'/include','/usr/include/x86_64-linux-gnu','/usr/include')
CLANG_LIMITS_SHA='55620ec210ddaa6e6142b0e7df4e643a942bee4d35f7b0cac82f9268c605946f'
HEADER_OPTIONS=['-I/work/build/WebKitGTK/DerivedSources','-I/work/build/WebKitGTK/Headers',
                '-I/work/build/WebKitGTK/Headers/webkitgtk-web-process-extension',
                '-I/work/build/JavaScriptCoreGLib/DerivedSources',
                '-I/work/build/JavaScriptCoreGLib/Headers','-I'+JSC_INCLUDE_ROOT]
FORWARDING={
    'JavaScriptCoreGLib/Headers/jsc':'/source/Source/JavaScriptCore/API/glib',
    'WebKitGTK/Headers/webkit':'/source/Source/WebKit/UIProcess/API/gtk',
}
WORK_BUILD='/work/build/'
GENERATOR='/source/Source/WebKit/Scripts/glib/generate-api-header.py'
ENUM_OUTPUTS={'/work/build/WebKitGTK/DerivedSources/webkit/WebKitEnumTypes.h',
              '/work/build/WebKitGTK/DerivedSources/webkit/WebKitEnumTypes.cpp'}
COPY_PUBLIC=('/work/build/WebKitGTK/DerivedSources/webkit/webkit.h',
             '/work/build/WebKitGTK/DerivedSources/webkit2/webkit2.h')
FIXTURE_SHA='cdccb19d86a71290df04b4b62daa29f5003780bdee99b2fc1d6bd23d3e2edae0'


def header_targets(result):
    require(len(result.encode())<=8*1024**2,'Unexpectedly large Ninja graph metadata')
    generated=set()
    links=set()
    for line in result.splitlines():
        name,sep,kind=line.rpartition(': ')
        if not sep or kind!='CUSTOM_COMMAND':
            continue
        if name in FORWARDING:
            links.add(name)
        if ((name.startswith((DIRECTORIES[0],DIRECTORIES[2]))
                and re.fullmatch(r'[A-Za-z0-9_.+/\-]+[.]h',name)) or name==COPY_PUBLIC[1].removeprefix(WORK_BUILD)):
            p=PurePosixPath(name)
            require('..' not in p.parts and p.as_posix()==name,'Noncanonical header graph target')
            if 'WebKitWebProcessEnumTypes.h' not in name:
                generated.add(name)
    require(set(FORWARDING)==links and set(NEEDED)<=generated and 30<=len(generated)<=240,
            'Expected GTK3 public-header targets missing')
    return sorted(generated|links)

def path_from(v,roots,suffix):
    p=PurePosixPath(v)
    return v.startswith(roots) and v.endswith(suffix) and p.as_posix()==v and '..' not in p.parts

def direct_header_plan(text,targets):
    require(len(text.encode())<=3*1024**2,'Unexpected direct command listing size')
    passes=[[],[],[],[]]
    outputs=set()
    target_set={WORK_BUILD+p for p in targets}
    for raw in text.splitlines():
        def check(condition,why):
            tag=hashlib.sha256(raw.encode()).hexdigest()[:16]
            preview=re.sub(r'[^A-Za-z0-9_/ .:+\-=]', '?', raw[:176])
            require(condition,f'{why}; direct-line:{tag} prefix:{preview}')
        check(len(raw)<=180000 and not any(c in raw for c in ('`','$',';','\r','<','*','?')),
                'Unsupported header shell token')
        x=shlex.split(raw)
        check(len(x)>=5 and x[0]=='cd' and x[1] in ('/work/build/Source/WebKit','/work/build/Source/JavaScriptCore')
                and x[2]=='&&','Unexpected generated header working directory')
        a=x[3:]
        if a[0] in ('ln','/usr/bin/ln'):
            check(len(a)==6 and a[1:4]==['-n','-s','-f']
                    and a[5].startswith(WORK_BUILD) and FORWARDING.get(a[5][len(WORK_BUILD):])==a[4],
                    'Unexpected header forwarding link')
            out={a[5]}
            phase=0
        elif len(a)>=7 and a[1]==GENERATOR:
            check(a[0] in ('/usr/bin/python3','/usr/bin/python3.14') and a[2]=='GTK'
                    and path_from(a[3],('/source/Source/WebKit/','/source/Source/JavaScriptCore/API/glib/'),'.h.in')
                    and a[4] in target_set and PurePosixPath(a[3]).name==PurePosixPath(a[4]).name+'.in'
                    and a[5]=='/usr/bin/unifdef'
                    and all(re.fullmatch(r'-D[A-Z0-9_]+=[01]',t) for t in a[6:]),
                    'Unexpected public API header generator')
            out={a[4]}
            phase=1
        elif a[:3]==['/usr/bin/cmake','-E','copy']:
            check(tuple(a[3:])==COPY_PUBLIC,'Unexpected GTK3 compatibility header copy')
            out={a[4]}
            phase=3
        else:
            # The two enum file products use the exact upstream pipeline. Do
            # not admit other commands, executable files or a generic shell.
            parts=[]
            while a:
                cut=a.index('&&') if '&&' in a else len(a)
                parts.append(a[:cut])
                a=a[cut+1:]
            check(len(parts)==2,'Unsupported non-template header generator')
            out=set()
            for seg in parts:
                check(len(seg)>=9 and seg[0] in ('glib-mkenums','/usr/bin/glib-mkenums') and seg[1]=='--template',
                        'Unexpected enum tool')
                src=seg[2]
                check(src in {'/source/Source/WebKit/UIProcess/API/gtk/WebKitEnumTypesGtk3.h.in',
                                '/source/Source/WebKit/UIProcess/API/gtk/WebKitEnumTypes.cpp.in'},
                        'Unexpected enum template')
                stop=seg.index('|') if '|' in seg else -1
                input_paths=seg[3:stop]
                check(stop>3 and all(path_from(p,('/source/Source/WebKit/','/work/build/WebKitGTK/DerivedSources/webkit/'),'.h')
                                       for p in input_paths),'Invalid enum header inputs')
                want=['|','sed','s/web_kit/webkit/']
                if src.endswith('.h.in'):
                    want+=['|','sed','s/WEBKIT_TYPE_KIT/WEBKIT_TYPE/']
                check(seg[stop:-2]==want and seg[-2]=='>' and
                        seg[-1]==('/work/build/WebKitGTK/DerivedSources/webkit/WebKitEnumTypes.h'
                                  if src.endswith('.h.in') else '/work/build/WebKitGTK/DerivedSources/webkit/WebKitEnumTypes.cpp'),
                        'Unexpected enum transform or output')
                out.add(seg[-1])
            check(out==ENUM_OUTPUTS,'Both exact enum outputs required')
            phase=2
        check(not out & outputs and out<=target_set|ENUM_OUTPUTS,
                'Unexpected or duplicate generated header output')
        outputs.update(out)
        passes[phase].append(raw)
    require(target_set<=outputs and all(passes),'Direct header plan incomplete')
    return [cmd for group in passes for cmd in group]


def stage_jsc_public_headers(source,dest,expected=JSC_PUBLIC):
    source=source.resolve(strict=True)
    api=source/'Source/JavaScriptCore/API'
    require(api.is_dir() and api.resolve(strict=True)==api,'Unexpected JSC public source path')
    sources={}
    for name,digest in expected.items():
        path=api/name
        require(re.fullmatch(r'[A-Za-z]+[.]h',name) and path.is_file()
                and path.resolve(strict=True)==path and 100<=path.stat().st_size<=1024*1024
                and file_digest(path)==digest,'JSC public header differs from authenticated source')
        sources[name]=path.read_bytes()
    dest.mkdir(mode=0o700)
    interface=dest/'JavaScriptCore'
    interface.mkdir(mode=0o700)
    for name,content in sources.items():
        d=interface/name
        with d.open('xb') as out:
            out.write(content)
        require(file_digest(d)==expected[name],'Staged JSC header changed')

def dependency_class(path):
    if path=='/work/print-probe.c':
        return 'historical-fixture'
    if path in {JSC_INTERFACE+name for name in JSC_PUBLIC}:
        return 'matched-c-public-header'
    if path.startswith('/work/build/'):
        return 'generated-tree'
    if path.startswith('/source/'):
        return 'authenticated-webkit-source'
    if path.startswith(('/usr/','/lib/','/lib64/')) and not re.search(
            r'^/usr/(?:local/)?include/(?:webkit|javascriptcore|jsc)',path,re.I):
        return 'authenticated-sdk'
    return None

def canonical_dependency(raw):
    require(raw.startswith('/') and re.fullmatch(r'/[A-Za-z0-9_.+/\-]+',raw) and 2<=len(raw)<=500,
            'Malformed compiler dependency path')
    # Clang prefixes sysroot "/" to absolute search paths. Some routes emit
    # redundant "/" and parents belonging to the same SDK/working mount.
    canonical=posixpath.normpath('/'+raw.lstrip('/'))
    first=raw.lstrip('/').split('/')[0]
    require(first==canonical.split('/')[1] and dependency_class(canonical),
            'Compiler dependency escaped signed or generated headers: '+raw[:160])
    return canonical

def compiler_dependencies(text):
    require(len(text.encode())<=2*1024**2,'Unexpected size of fixture dependency witness')
    row=text.replace(chr(92)+chr(10),' ').split()
    require(row and row[0]=='/work/print-probe.o:','Unexpected dependency witness output')
    require(50<=len(row[1:])<=2400,'Unexpected dependency witness count')
    paths={canonical_dependency(raw) for raw in row[1:]}
    require({*('/work/build/'+p for p in NEEDED),JSC_INTERFACE+'JSBase.h',CLANG_RESOURCE+'/include/limits.h'}<=paths,
            'Native print probe did not include pinned headers')
    return paths

def verify_resolved_dependencies(paths,text):
    require(len(text.encode())<=2*1024**2,'Unexpected physical dependency report size')
    report=json.loads(text)
    require(type(report) is dict and set(report)==paths,'Physical compiler dependency report incomplete')
    classes={}
    for original,physical in report.items():
        require(canonical_dependency(physical)==physical,'Noncanonical resolved dependency')
        left,right=dependency_class(original),dependency_class(physical)
        require(left==right or (left=='generated-tree' and right=='authenticated-webkit-source'),
                'Dependency symbolic link crosses trusted origin: '+original[:160])
        classes[right]=classes.get(right,0)+1
    return classes


def compile_fixture(m,ns,build,source,fixture):
    m.PHASE='isolated-early-webkit-gtk-print-headers'
    dest=ns.execution/'print-probe.c'
    require(not dest.exists() and not dest.is_symlink() and file_digest(fixture)==FIXTURE_SHA,
            'Unexpected existing or changed fixture')
    ninja=['/usr/bin/ninja','-C','/work/build']
    targets=header_targets(ns.call([*ninja,'-t','targets','all'],'print-headers-target-map',40))
    direct=ns.call([*ninja,'-t','commands','-s',*targets],'print-headers-direct-generated-commands',40)
    plan=direct_header_plan(direct,targets)
    n=len(plan)
    receipt=hashlib.sha256(('\n'.join(plan)+'\n').encode()).hexdigest()
    m.emit(stage='admitted-exact-generated-header-only-plan',targetCount=len(targets),
           commandCount=n,commandSha256=receipt,fullEngine=False)
    script=ns.execution/'print-headers-only.sh'
    with script.open('x') as stream:
        stream.write('set -eu\n'+'\n'.join(plan)+'\n')
    ns.call(['/bin/sh','/work/print-headers-only.sh'],'print-headers-generate',120)
    for rel in NEEDED:
        path=build/rel
        require(path.is_file() and path.resolve().is_relative_to(build)
                and 100<=path.stat().st_size<=1024*1024,'Generated reviewed public header is missing')
    # The probe is exact historical C, with no system WebKit pkg-config fallback.
    with dest.open('xb') as out:
        out.write(fixture.read_bytes())
    flags=shlex.split(ns.call(['/usr/bin/pkg-config','--cflags','gtk+-3.0','libsoup-3.0'],
                              'exact-sdk-gtk3-soup-flags',25))
    require(flags and all(re.fullmatch(r'[-A-Za-z0-9_+=./,]+',f) for f in flags),
            'Unexpected compiler flag syntax')
    include_roots=[f[2:] for f in flags if f.startswith('-I')]
    m.emit(stage='authenticated-gtk-cflags-and-explicit-system-headers',pkgIncludeRoots=include_roots,
           explicitSystemHeaders=CLANG_SYSTEM_HEADERS)
    require(all(x.startswith('/usr/') and PurePosixPath(x).as_posix()==x and '..' not in PurePosixPath(x).parts
                for x in include_roots),'SDK pkg-config emitted an unreviewed include root')
    # The signed C compiler resource directory and architecture-pinned glibc
    # roots are already present and independently provenance-checked. Disable
    # inferred system header roots for this fixture only.
    system_flags=[v for path in CLANG_SYSTEM_HEADERS for v in ('-isystem',path)]
    stage_jsc_public_headers(source,ns.execution/'print-jsc-headers')
    limits=ns.sdk/(CLANG_RESOURCE.lstrip('/')+'/include/limits.h')
    require(limits.is_file() and limits.resolve(strict=True)==limits
            and file_digest(limits)==CLANG_LIMITS_SHA,'Clang built-in header differs from authenticated Ubuntu package')
    default=ns.call(['/usr/bin/clang-19','--sysroot=/','-print-resource-dir'],'print-default-clang-resource',20).strip()
    chosen=ns.call(['/usr/bin/clang-19','--sysroot=/','-resource-dir='+CLANG_RESOURCE,'-print-resource-dir'],
                   'print-pinned-clang-resource',20).strip()
    require(chosen==CLANG_RESOURCE,'Clang did not select the signed SDK resource directory')
    m.emit(stage='verified-clang-builtins-from-signed-sdk',
           launcherDefault=default if re.fullmatch(r'/[A-Za-z0-9_.+/\-]*',default) else 'unreported',
           selected=chosen,builtinLimitsSha256=CLANG_LIMITS_SHA)
    ns.call(['/usr/bin/clang-19','--sysroot=/','-resource-dir='+CLANG_RESOURCE,'--gcc-toolchain=/usr','-Wall','-Wextra','-Werror',
            '-Wno-deprecated-declarations','-nostdinc',*HEADER_OPTIONS,*flags,*system_flags,
            '-include','/work/build/JavaScriptCoreGLib/DerivedSources/jsc/jsc.h',
            '-MD','-MF','/work/print-probe.d','-c','/work/print-probe.c',
            '-o','/work/print-probe.o'],'print-native-probe-object',65)
    dep=ns.execution/'print-probe.d'
    try:
        headers=compiler_dependencies(dep.read_text())
    except ValueError:
        probe=("import pathlib,hashlib,json; p=pathlib.Path('/include/limits.h'); "
               "print(json.dumps({'exists':p.is_file(),'resolved':str(p.resolve()),"
               "'sha256':hashlib.sha256(p.read_bytes()).hexdigest() if p.is_file() else None}))")
        suspicious=ns.call(['/usr/bin/python3','-I','-B','-c',probe],
                           'probe-unexpected-include-in-sdk-root',20)
        m.emit(stage='unadmitted-default-include-path-only',witness=json.loads(suspicious))
        raise
    resolver=('import json, pathlib, sys; '
              'p=[pathlib.Path(x) for x in sys.argv[1:]]; '
              'assert all(x.is_file() for x in p); '
              'print(json.dumps({str(x):str(x.resolve(strict=True)) for x in p}, sort_keys=True))')
    resolved=ns.call(['/usr/bin/python3','-I','-B','-c',resolver,*sorted(headers)],
                     'print-native-probe-physical-dependencies',35)
    classes=verify_resolved_dependencies(headers,resolved)
    m.emit(status='passed-native-print-probe-public-header-compile-only',
           reviewedHeaders={p:file_digest(build/p) for p in NEEDED},headerPlanEdges=n,headerPlanSha256=receipt,
           fixtureSha256=file_digest(dest),staticJscPublicHeaders=JSC_PUBLIC,dependencyCount=len(headers),dependencyWitnessSha256=file_digest(dep),
           verifiedDependencyClasses=classes,resolvedDependenciesSha256=hashlib.sha256(resolved.encode()).hexdigest(),
           objectSha256=file_digest(ns.execution/'print-probe.o'),
           fullEngine=False,nativePdfTested=False)

if __name__=='__main__':
    from object_compile_probe import load_module
    require(len(sys.argv)==2,'New isolated work directory required')
    here=Path(__file__).resolve().parent
    app=load_module('milk_native_header_preflight',here/'run-rebased-sdk.py')

    def after(m,ns,build,source,certificate):
        compile_fixture(m,ns,build,source,here/'print-probe.c')

    app.run(Path(sys.argv[1]),after_resource=after)
