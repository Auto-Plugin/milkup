"""CMake 4.2.3 regression in the authenticated SDK, before WebKit configure."""
from pathlib import Path
import hashlib

from stream_trace import require_complete, run_traced

SOURCE = """cmake_minimum_required(VERSION 4.2)
try_compile(MILKUP_COMPILED SOURCE_FROM_CONTENT smoke.c "int main(void) { return 0; }")
if(NOT MILKUP_COMPILED)
    message(FATAL_ERROR "isolated try_compile failed")
endif()
cmake_language(DEFER ID milkup_fixture CALL message STATUS "deferred fixture")
find_package(Python3 REQUIRED COMPONENTS Interpreter)
function(milkup_validator result executable)
    if(NOT EXISTS "${executable}")
        set(${result} FALSE PARENT_SCOPE)
    endif()
endfunction()
find_program(MILKUP_PYTHON NAMES python3 VALIDATOR milkup_validator REQUIRED)
cmake_language(EVAL CODE "set(MILKUP_EVAL_OK TRUE)")
if(NOT MILKUP_EVAL_OK)
    message(FATAL_ERROR "CMake EVAL fixture did not execute")
endif()
"""


def exercise(src, work, argv, cwd, log, room, sdk_usr):
    from stream_trace import digest
    from subprocess import check_output

    version = check_output(argv(['/usr/bin/cmake', '--version']), cwd=cwd, timeout=10, text=True)
    if version.splitlines()[0] != 'cmake version 4.2.3':
        raise RuntimeError(f'Fixture requires exact CMake 4.2.3, got {version[:100]}')
    cmake_list = src/'CMakeLists.txt'
    cmake_list.write_text(SOURCE, encoding='utf-8')
    want = hashlib.sha256(SOURCE.encode()).hexdigest()
    flags = ['/usr/bin/cmake', '-S', '/source', '-B', '/work/trace-fixture-build', '-G', 'Ninja',
             '-DCMAKE_C_COMPILER=/usr/bin/clang-19', '-DCMAKE_CXX_COMPILER=/usr/bin/clang++-19',
             '-DCMAKE_MAKE_PROGRAM=/usr/bin/ninja', '--debug-trycompile', '--trace-expand',
             '--trace-format=json-v1', '--trace-redirect=/work/trace-fixture.fifo']
    result = run_traced(argv(flags), fifo=work/'trace-fixture.fifo', log=log, obligations={'items':[
        {'id':'fixture-try-compile','file':'/source/CMakeLists.txt','line':2,'command':'try_compile','sourceSha256':want}
    ]}, mounts={'/source':src,'/usr':sdk_usr,'/work':work},
        env={'PATH':'/usr/bin:/bin','LANG':'C.UTF-8'}, cwd=cwd, timeout=60, room=room)
    if not result['complete']:
        raise RuntimeError(str({k:result.get(k) for k in ('errors','rejectedRecord','diagnosticTail')})[:5600])
    require_complete(result)
    groups = result['commandGroups']
    generated = {k:v for k,v in result['sourceFiles'].items() if 'generatedDigests' in v}
    assertions = [
        any(g['file']=='/source/CMakeLists.txt' and g['command']=='project' and g['line']==0 for g in groups),
        any(g['file']=='/source/CMakeLists.txt' and g['command']=='message' and g.get('deferredEvents')==1 for g in groups),
        any(g['file'].endswith('/Modules/FindPython/Support.cmake') and g['line']==0
            and g['command']=='_python_validate_find_interpreter' for g in groups),
        any(g['file']=='/source/CMakeLists.txt' and g['line']==0 and g['command']=='milkup_validator' for g in groups),
        result['items'][0]['count']==1 and digest(cmake_list)==want,
        any('/CMakeScratch/TryCompile-' in name for name in generated),
        any(name.endswith('/CMakeCCompiler.cmake') for name in generated),
        all(v.get('finalSha256') and sum(v['generatedDigests'].values())==v['events'] for v in generated.values()),
        'deferred fixture' in log.read_text(),
        any(k.endswith(':EVAL') and v.get('backingSource')=='/source/CMakeLists.txt' and v['sha256']==want
            for k,v in result['sourceFiles'].items()),
    ]
    if not all(assertions):
        raise RuntimeError(f'Fixture assertions failed: {assertions}; generated: {list(generated)}')
    return {'cmakeVersion':'4.2.3','events':result['events'],'streamSha256':result['rawSha256'],
            'immutableFixtureSha256':want,'syntheticProjectAccounted':True,'deferredCallAccounted':True,
            'generatedFilesAccounted':len(generated),'builtInAndProjectValidatorsAccounted':True,'evalBackedByObservedInvocation':True,'webKitConfigure':False}
