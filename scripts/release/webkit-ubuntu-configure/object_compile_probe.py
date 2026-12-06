"""Compile the four real unified WebCore objects containing the reviewed print changes.

This is not a full WebKit link, install, PDF run, or release.
"""
from collections import Counter
from pathlib import Path
import hashlib
import importlib.util
import json
import os
import platform
import re
import shlex
import stat
import struct
import sys
import time

from isolated_configure import require, digest

UNITS = {
    'Source/WebCore/CMakeFiles/WebCoreStyle.dir/__/__/WebCore/DerivedSources/unified-sources/UnifiedSource-rendering-8.cpp.o':
        'rendering/RenderBlockFlow.cpp',
    'Source/WebCore/CMakeFiles/WebCoreStyle.dir/__/__/WebCore/DerivedSources/unified-sources/UnifiedSource-rendering-15.cpp.o':
        'rendering/RenderTable.cpp',
    'Source/WebCore/CMakeFiles/WebCore.dir/__/__/WebCore/DerivedSources/unified-sources/UnifiedSource-platform-67.cpp.o':
        'platform/graphics/skia/FontSkia.cpp',
    'Source/WebCore/CMakeFiles/WebCore.dir/__/__/WebCore/DerivedSources/unified-sources/UnifiedSource-platform-68.cpp.o':
        'platform/graphics/skia/GraphicsContextSkia.cpp',
}
BOOTSTRAP = {'bin/LLIntOffsetsExtractor', 'bin/LLIntSettingsExtractor'}
PCH = {f'Source/WebCore/CMakeFiles/{name}.dir/cmake_pch.hxx.pch' for name in ('WebCore','WebCoreStyle')}
COMPILERS = {'/usr/bin/clang-19', '/usr/bin/clang++-19'}
OBJECT_PREFIX = '/work/build/'
D = Path(__file__).resolve().parent


def load_module(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def option_value(args, flag):
    positions = [i for i, x in enumerate(args) if x == flag]
    require(len(positions) == 1 and positions[0]+1 < len(args), f'Expected one {flag}')
    return args[positions[0]+1]


def relative_output(value):
    relative = value.removeprefix(OBJECT_PREFIX)
    path = Path(relative)
    require(not path.is_absolute() and '..' not in path.parts and relative == path.as_posix(),
            'Output is not within the canonical build directory')
    return relative


def verify_sources(build, source, db, patched):
    require(isinstance(db, list) and 2000 <= len(db) <= 6000, 'Unexpected compile database size')
    expected = {}
    for row in db:
        compile_path = row.get('file', '')
        if not compile_path.startswith(OBJECT_PREFIX) or not Path(compile_path).name.startswith('UnifiedSource'):
            continue
        out_name = Path(compile_path).name+'.o'
        if out_name not in {Path(x).name for x in UNITS}:
            continue
        if not compile_path.startswith(OBJECT_PREFIX+'WebCore/DerivedSources/unified-sources/'):
            continue
        args = shlex.split(row['command'])
        target = relative_output(row.get('output') or option_value(args, '-o'))
        require(target in UNITS and target not in expected, 'Unexpected or ambiguous WebCore target')
        require(row['directory'] == '/work/build' and args[0] == '/usr/bin/clang++-19'
                and option_value(args, '-c') == compile_path, 'Compile entry mismatch')
        unified = build/relative_output(compile_path)
        require(not unified.is_symlink() and unified.is_file() and unified.stat().st_size <= 65536,
                'Missing or unbounded unified C++ input')
        includes = re.findall(r'^#include\s+"([^"]+)"', unified.read_text(), re.M)
        selected = UNITS[target]
        require(includes.count(selected) == 1, 'Patched source is not in the expected unified file')
        relative_source = 'Source/WebCore/'+selected
        require(digest(source/relative_source) == patched[relative_source], 'Patched C++ input digest changed')
        expected[target] = {'patchedSource':relative_source,'patchedSha256':patched[relative_source],
                            'unifiedSha256':digest(unified)}
    require(set(expected) == set(UNITS), 'Missing one or more patched WebCore object targets')
    return expected


def plan_ninja(output):
    # Dry and real output are not byte-comparable at -j2. Require the same
    # progress/verb budget and compare the observed output ELF hashes separately.
    lines = output.splitlines()
    require(lines and lines[0].startswith('ninja: Entering directory'), 'Ninja build root not witnessed')
    steps = lines[1:]
    require(1 <= len(steps) <= 6800, 'Closure budget exceeded')
    compiled, boot = set(), Counter()
    for n, line in enumerate(steps, 1):
        match = re.fullmatch(r'\[([0-9]+)/([0-9]+)\] (.+)', line)
        require(match and tuple(map(int, match.groups()[:2])) == (n,len(steps)), 'Unexpected Ninja dry-run output')
        command = match[3]
        require(not re.search(r'(?:\bcmake_install\.cmake\b|\bVerifyGlobs\.cmake\b| -shared(?: |$)|(?:^|\s)/(?:usr/)?bin/(?:[\w-]*ar|[\w-]*lld|ld)(?: |$))',command),
                'Unexpected regeneration, install, archive or shared-library link in object scope')
        if not any(c+' ' in command for c in COMPILERS):
            continue
        args = shlex.split(command)
        output = relative_output(option_value(args,'-o'))
        if '-c' in args:
            if output.endswith('.pch'):
                require(output in PCH and option_value(args,'-x')=='c++-header','Unexpected PCH output')
            else:
                require(output.endswith('.o'), 'Unexpected compiled output suffix')
            require(output not in compiled, 'Duplicate compile output')
            compiled.add(output)
        else:
            require(output in BOOTSTRAP, 'Unexpected link closure target')
            boot[output] += 1
    require(set(UNITS) <= compiled and 1 <= len(compiled) <= 400
            and boot == Counter({k:1 for k in BOOTSTRAP}), 'Object or generator closure mismatch')
    return {'edges':len(steps),'objectEdges':len(compiled-PCH),'pchEdges':len(compiled & PCH),'bootstrapLinks':dict(sorted(boot.items())),
            'dryRunSha256':hashlib.sha256(output_text(steps)).hexdigest()}


def output_text(lines):
    return ('\n'.join(lines)+'\n').encode()


def verify_object(path):
    s=path.lstat()
    require(stat.S_ISREG(s.st_mode) and 1024 <= s.st_size <= 128*1024**2,
            'Missing or unexpected object file size/type')
    with path.open('rb') as f:
        raw=f.read(64)
    require(len(raw)==64 and raw[:6]==b'\x7fELF\x02\x01'
            and struct.unpack_from('<HH',raw,16)==(1,62), 'Output is not an amd64 ELF relocatable object')
    return {'bytes':s.st_size,'sha256':digest(path)}


def run_objects(m, ns, build, source, certificate):
    m.PHASE='bounded-patched-webcore-object-compile'
    baseline = {key:build/name for key,name in [('compileDbSha256','compile_commands.json'),
                                                ('ninjaGraphSha256','build.ninja'),
                                                ('generatedConfigSha256','cmakeconfig.h')]}
    require(all(digest(p)==certificate[k] for k,p in baseline.items()), 'Configured build evidence changed')
    db=baseline['compileDbSha256']
    require(db.stat().st_size <= 64*1024**2, 'Unbounded CMake compile database')
    selected=verify_sources(build,source,json.loads(db.read_text()),json.loads((D/'patched-files.json').read_text()))
    require(all(not (build/x).exists() for x in selected),'Object output unexpectedly present before compile')
    ninja=['/usr/bin/ninja','-C','/work/build','-j2','-v']
    dry=ns.call([*ninja,'-n',*selected],'webcore-print-objects-dry',120)
    plan=plan_ninja(dry)
    m.emit(selectedSources=selected,plan=plan, fullEngine=False)
    start=time.monotonic()
    ns.call([*ninja,*selected],'webcore-print-objects-actual',4200)
    require(all(digest(p)==certificate[k] for k,p in baseline.items()), 'Generated build inputs changed during compile')
    verified={p:{**verify_object(build/p),**metadata} for p,metadata in selected.items()}
    m.emit(status='passed-patched-webcore-object-compile-only',objects=verified,wallSeconds=round(time.monotonic()-start,2),
           fullEngine=False,installed=False,nativeAcceptance=False,releaseReady=False)


def main(work):
    capacity = load_module('milk_capacity',D.parent/'webkit-build-admission.py')
    measured = capacity.resources(work.parent)
    reasons = capacity.evaluate_capacity(capacity.read_os_release(),platform.machine(),os.getuid(),measured)
    print(json.dumps({'phase':'capacity-before-any-inputs','resources':measured,'blockingReasons':reasons}),flush=True)
    require(not reasons,'Existing measured capacity policy did not admit this compile')
    plan = load_module('milk_rebased_entry',D/'run-rebased-sdk.py')
    plan.m.DEADLINE=plan.m.START+6600
    plan.run(work, after_resource=run_objects)


if __name__ == '__main__':
    require(len(sys.argv)==2, 'Expected new isolated working directory')
    main(Path(sys.argv[1]))
