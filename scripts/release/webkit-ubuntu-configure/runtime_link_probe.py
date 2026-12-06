"""CI-only exact WebKitGTK link and loader witness; no install, GUI or PDF claim."""
from pathlib import Path
import json
import os
import platform
import re
import stat
import struct
import sys
import time

from isolated_configure import require, digest
from object_compile_probe import D, load_module, run_objects

GIB = 1024 ** 3
TARGETS = ('WebKit', 'WebKitWebProcess', 'WebKitNetworkProcess', 'WebKitGPUProcess', 'WebKitWebDriver')
LIBRARY = 'lib/libwebkit2gtk-4.1.so.0.24.6'
LOADER = '/lib64/ld-linux-x86-64.so.2'
GRAPH_FILES = {'compileDbSha256': 'compile_commands.json', 'ninjaGraphSha256': 'build.ninja',
               'generatedConfigSha256': 'cmakeconfig.h', 'cmakeCacheSha256': 'CMakeCache.txt'}

# Run with the isolated SDK's Python and its stock loader. Independently verify
# real loaded file paths; successful dlopen or version strings aren't enough.
ABI_PROBE = r'''
from pathlib import Path
import ctypes, json, os
build = Path('/work/build')
library = build / 'lib/libwebkit2gtk-4.1.so.0.24.6'
assert 'LD_LIBRARY_PATH' not in os.environ and 'LD_PRELOAD' not in os.environ
assert os.getuid() > 0
wk = ctypes.CDLL(library, mode=os.RTLD_NOW | os.RTLD_LOCAL)
version = tuple(getattr(wk, 'webkit_get_' + k + '_version')() for k in ('major','minor','micro'))
assert version == (2,54,3), version
required = ('webkit_web_context_new_ephemeral', 'webkit_web_context_get_sandbox_enabled',
            'webkit_print_operation_new', 'webkit_print_operation_print')
assert all(getattr(wk, s) for s in required)
paths = {q.split(maxsplit=5)[5] for q in Path('/proc/self/maps').read_text().splitlines()
         if len(q.split(maxsplit=5)) == 6 and q.split(maxsplit=5)[5].startswith('/')}
assert {p for p in paths if 'libwebkit2gtk-' in p} == {str(library)}
jsc = {p for p in paths if 'libjavascriptcoregtk-' in p}
assert len(jsc) == 1 and all(Path(p).is_relative_to(build / 'lib') for p in jsc), jsc
print(json.dumps({'version':version, 'mappedWebKit':str(library), 'mappedJSC':sorted(jsc),
                  'printSymbolsResolved':required, 'unprivilegedUid':os.getuid()}))
'''


def check_graph(build, certificate):
    require(all(digest(build / path) == certificate[key] for key, path in GRAPH_FILES.items()),
            'Certified build graph or inputs changed')


def progress_plan(output):
    lines = output.splitlines()
    require(lines and lines[0].startswith('ninja: Entering directory'), 'Ninja build directory missing')
    steps = lines[1:]
    require(1000 <= len(steps) <= 4500, 'Remaining runtime closure is outside the measured budget')
    links = []
    for i, line in enumerate(steps, 1):
        row = re.fullmatch(r'\[(\d+)/(\d+)\] (.+)', line)
        require(row and (int(row[1]), int(row[2])) == (i,len(steps)), 'Unrecognized Ninja progress')
        cmd = row[3]
        require(not re.search(r'(?i)re-running cmake|install(?:ing)? the project|cmake_install|verifyglobs',
                              cmd), 'Unexpected configure regeneration or installation')
        if cmd.startswith('Linking '):
            links.append(cmd.rsplit(' ',1)[-1])
    require(len(links) <= 24 and len(links) == len(set(links)) and LIBRARY in links,
            'Missing library link or unbounded/ambiguous link plan')
    aliases = {Path(x).name for x in links}
    require(set(TARGETS[1:]) <= aliases, 'Expected runtime executable links are absent')
    require(all(not Path(x).is_absolute() and '..' not in Path(x).parts for x in links),
            'Link output escapes the build directory')
    return {'edges':len(steps), 'linkOutputs':links}


def regular_elf(build, relative, executable=False):
    path = build / relative
    require(path.resolve().is_relative_to(build) and path.resolve() == path,
            'Output traverses a symlink or escapes build root')
    st = path.lstat()
    require(stat.S_ISREG(st.st_mode) and 4096 <= st.st_size <= 2 * GIB,
            'Unexpected runtime output type or size')
    with path.open('rb') as f:
        head = f.read(64)
    allowed = {(2,62),(3,62)} if executable else {(3,62)}
    require(len(head) == 64 and head[:6] == b'\x7fELF\x02\x01'
            and struct.unpack_from('<HH',head,16) in allowed
            and (not executable or st.st_mode & 0o111), 'Not an expected x86-64 ELF DSO or executable')
    return {'bytes':st.st_size, 'sha256':digest(path)}


def loader_witness(output, needs_webkit):
    paths = {}
    for line in output.splitlines():
        require('not found' not in line, 'A required library is unresolved')
        hit = re.match(r'\s*(\S+)\s*=>\s*(/\S+)\s+\(0x[0-9a-f]+\)\s*$', line)
        if not hit:
            require(re.match(r'\s*(?:linux-vdso\.so\.1|/lib64/ld-linux-x86-64\.so\.2)\s+\(0x[0-9a-f]+\)\s*$',line),
                    'Unrecognized loader result')
            continue
        name, path = hit.groups()
        require(name not in paths and Path(path).is_absolute() and '..' not in Path(path).parts,
                'Duplicate or noncanonical loader path')
        require(path.startswith(('/work/build/lib/', '/usr/lib/', '/lib/', '/lib64/')),
                'Loader dependency escaped the isolated SDK/build')
        if name.startswith(('libwebkit2gtk-', 'libjavascriptcoregtk-')):
            require(path.startswith('/work/build/lib/'), 'System WebKit/JSC fallback detected')
        paths[name] = path
    require(bool(paths), 'Loader listed no dependencies')
    if needs_webkit:
        require('libwebkit2gtk-4.1.so.0' in paths and 'libjavascriptcoregtk-4.1.so.0' in paths,
                'Runtime process loading did not resolve built WebKit and JSC')
    return {k:v for k,v in paths.items() if k.startswith(('libwebkit2gtk-', 'libjavascriptcoregtk-'))}


def run(m, ns, build, source, certificate):
    # Same-run checkpoints verify four patched objects against their exact inputs.
    run_objects(m, ns, build, source, certificate)
    m.PHASE = 'isolated-full-webkit-runtime-link'
    check_graph(build,certificate)
    ninja = ['/usr/bin/ninja','-C','/work/build','-j2']
    dry = ns.call([*ninja,'-n',*TARGETS], 'webkit-runtime-link-dry', 120)
    plan = progress_plan(dry)
    m.emit(plan=plan, fullEngine=False, nativeAcceptance=False)
    require(all(not (build/p).exists() for p in plan['linkOutputs'] if Path(p).name in TARGETS[1:]
                or p == LIBRARY), 'Link output was already present before this execution')
    start = time.monotonic()
    ns.call([*ninja,*TARGETS], 'webkit-runtime-link-actual', 3 * 60 * 60)
    m.room()
    check_graph(build,certificate)
    artifacts = {LIBRARY:regular_elf(build,LIBRARY)}
    for target in TARGETS[1:]:
        path, = [p for p in plan['linkOutputs'] if Path(p).name == target]
        artifacts[path] = regular_elf(build,path,True)
    m.emit(status='passed-full-selected-runtime-link', artifacts=artifacts,
           wallSeconds=round(time.monotonic()-start,2), fullEngine=True, installed=False,
           nativeAcceptance=False, releaseReady=False)
    m.PHASE = 'isolated-full-webkit-elf-loader'
    witness = {}
    for name in artifacts:
        if name == LIBRARY:
            continue
        out = ns.call([LOADER,'--list',f'/work/build/{name}'],
                      f'loader-{Path(name).name}',40)
        # The WebDriver target does not necessarily link directly against WebKit.
        witness[name] = loader_witness(out, Path(name).name != 'WebKitWebDriver')
    probe = ns.execution / 'full-runtime-abi-probe.py'
    probe.write_text(ABI_PROBE)
    abi = json.loads(ns.call(['/usr/bin/python3','/work/'+probe.name],
                             'full-runtime-abi-probe',80))
    m.emit(status='passed-built-runtime-resolution-and-api-load', processes=witness, actualAbi=abi,
           binariesUploaded=False, installed=False, nativeAcceptance=False, releaseReady=False)


def main(work):
    capacity = load_module('milk_runtime_capacity',D.parent/'webkit-build-admission.py')
    measured = capacity.resources(work.parent)
    blocking = capacity.evaluate_capacity(capacity.read_os_release(),platform.machine(),os.getuid(),measured)
    print(json.dumps({'phase':'capacity-before-full-runtime','resources':measured,
                      'blockingReasons':blocking}),flush=True)
    require(not blocking,'Existing capacity policy did not admit this link')
    plan = load_module('milk_runtime_rebased',D/'run-rebased-sdk.py')
    plan.m.DEADLINE = plan.m.START + 13500
    plan.run(work, after_resource=run)


if __name__ == '__main__':
    require(len(sys.argv) == 2,'Expected new isolated working directory')
    main(Path(sys.argv[1]))

