"""Admit only generated WebKit/JSC public headers and compile the QA helper early."""
from pathlib import Path, PurePosixPath
import hashlib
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
HEADER_OPTIONS=['-I/work/build/WebKitGTK/DerivedSources','-I/work/build/WebKitGTK/Headers',
                '-I/work/build/WebKitGTK/Headers/webkitgtk-web-process-extension',
                '-I/work/build/JavaScriptCoreGLib/DerivedSources',
                '-I/work/build/JavaScriptCoreGLib/Headers']
ALLOWED_AUX=('WebKit-fake-api-headers','JSC-fake-api-headers')
FIXTURE_SHA='cdccb19d86a71290df04b4b62daa29f5003780bdee99b2fc1d6bd23d3e2edae0'


def header_targets(result):
    require(len(result.encode())<=16*1024**2,'Unexpectedly large Ninja graph metadata')
    generated=set()
    aux=set()
    for line in result.splitlines():
        name,sep,kind=line.rpartition(': ')
        if not sep: continue
        if kind=='phony' and name in ALLOWED_AUX:
            aux.add(name)
        if name.startswith(DIRECTORIES) and re.fullmatch(r'[A-Za-z0-9_.+/\-]+[.]h',name):
            if kind=='CUSTOM_COMMAND':
                p=PurePosixPath(name)
                require('..' not in p.parts and p.as_posix()==name,'Noncanonical header graph target')
                generated.add(name)
    require(set(ALLOWED_AUX)==aux and set(NEEDED)<=generated and 30<=len(generated)<=240,
            'Expected GTK3 public-header targets missing')
    return [*sorted(generated),*ALLOWED_AUX]


def admit_header_dry(raw):
    lines=raw.splitlines()
    require(lines and lines[0].startswith("ninja: Entering directory"),'Unexpected target build root')
    total=len(lines)-1
    require(1<=total<=340,'Header-only phase has unexpected command count')
    for i,line in enumerate(lines[1:],1):
        row=re.fullmatch(r'\[(\d+)/(\d+)\] (.+)',line)
        require(row and (int(row[1]),int(row[2]))==(i,total),'Malformed Ninja dry report')
        cmd=row[3]
        require(cmd.startswith('Generating ') and not re.search(
            r'cmake_install|cmake --regenerate|\.cpp\.o\b|\.c\.o\b|\.so\.[0-9]',cmd),
            'Non-header build command detected before full runtime admission')
    return total


def compiler_dependencies(text):
    require(len(text.encode())<=2*1024**2,'Unexpected size of fixture dependency witness')
    row=text.replace('\\\n',' ').split()
    require(row and row[0]=='/work/print-probe.o:','Unexpected dependency witness output')
    paths=set(row[1:])
    require(50<=len(paths)<=2400,'Unexpected dependency witness count')
    for raw in paths:
        p=PurePosixPath(raw)
        require(p.is_absolute() and p.as_posix()==raw and '..' not in p.parts
                and (raw=='/work/print-probe.c' or raw.startswith(('/work/build/','/source/','/usr/')))
                and not re.search(r'^/usr/include/(?:webkit|javascriptcore|jsc)',raw,re.I),
                'Compiler dependency escaped signed or generated headers')
    require(set('/work/build/'+p for p in NEEDED)<=paths,'Native print probe did not include pinned headers')
    return paths


def compile_fixture(m,ns,build,fixture):
    m.PHASE='isolated-early-webkit-gtk-print-headers'
    dest=ns.execution/'print-probe.c'
    require(not dest.exists() and not dest.is_symlink() and file_digest(fixture)==FIXTURE_SHA,
            'Unexpected existing or changed fixture')
    ninja=['/usr/bin/ninja','-C','/work/build']
    targets=header_targets(ns.call([*ninja,'-t','targets','all'],'print-headers-target-map',40))
    dry=ns.call([*ninja,'-n',*targets],'print-headers-dry',40)
    n=admit_header_dry(dry)
    ns.call([*ninja,'-j2',*targets],'print-headers-generate',120)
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
            'Unexpected host compiler flag syntax')
    ns.call(['/usr/bin/clang-19','--sysroot=/','--gcc-toolchain=/usr','-Wall','-Wextra','-Werror',
            '-Wno-deprecated-declarations',*HEADER_OPTIONS,*flags,
            '-include','/work/build/JavaScriptCoreGLib/DerivedSources/jsc/jsc.h',
            '-MD','-MF','/work/print-probe.d','-c','/work/print-probe.c',
            '-o','/work/print-probe.o'],'print-native-probe-object',65)
    dep=ns.execution/'print-probe.d'
    headers=compiler_dependencies(dep.read_text())
    m.emit(status='passed-native-print-probe-public-header-compile-only',
           reviewedHeaders={p:file_digest(build/p) for p in NEEDED},headerPlanEdges=n,
           fixtureSha256=file_digest(dest),dependencyCount=len(headers),dependencyWitnessSha256=file_digest(dep),
           objectSha256=file_digest(ns.execution/'print-probe.o'),
           fullEngine=False,nativePdfTested=False)

if __name__=='__main__':
    from object_compile_probe import load_module
    require(len(sys.argv)==2,'New isolated work directory required')
    here=Path(__file__).resolve().parent
    app=load_module('milk_native_header_preflight',here/'run-rebased-sdk.py')

    def after(m,ns,build,source,certificate):
        compile_fixture(m,ns,build,here/'print-probe.c')

    app.run(Path(sys.argv[1]),after_resource=after)
