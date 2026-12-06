import json
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from host_link_inputs import TARGETS, graph_inputs, link_inputs, parse_cache, read_soname, shadow_files, SHADOW_MANIFEST, SHADOW_RULES, MARKS, attest_object_rsp

N=TARGETS[0]
RULE='CXX_SHARED_LIBRARY_LINKER__WebKit_Release'
LIB='/usr/lib/x86_64-linux-gnu/libexample.so'
SCRIPT='/source/Source/WebKit/exported.symbols'
QUERY=(f"{N}:\n  input: {RULE}\n    target.o\n    | {LIB}\n    | {SCRIPT}\n"
       "    || /tmp/build-control\n  outputs:\n    /usr/lib/notaninput.so\n")

def compdb(extra='',output=N,directory='/work/build',search='-lthreads',command_lib=LIB):
    command=(f': && /usr/bin/clang++-19 -shared -Wl,--version-script,{SCRIPT} '
             f'-o {N} target.o {command_lib} {search} {extra} && :')
    return json.dumps([dict(output=output,directory=directory,command=command,file='target.o')])

class Links(unittest.TestCase):
    def test_command_separates_graph_dep_kinds(self):
        rule,rows=graph_inputs(N,QUERY)
        self.assertEqual(rule,RULE)
        self.assertEqual(rows,{LIB:{'implicit'},SCRIPT:{'implicit'},'/tmp/build-control':{'order-only'},
                               'target.o':{'explicit'}})
        paths,observed=link_inputs(N,compdb(),rows)
        self.assertEqual(paths,{LIB})
        self.assertEqual(observed['unresolvedSearchFlags'],['-lthreads'])
        self.assertEqual(observed['graphOnlyAbsoluteSample'],
                         [{'path':SCRIPT,'kind':['implicit']},{'path':'/tmp/build-control','kind':['order-only']}])
    def test_command_only_and_exact_absolute(self):
        paths,observed=link_inputs(N,compdb(search='-l threads'),{})
        self.assertEqual(paths,{LIB})
        self.assertEqual(observed['commandOnly'],[LIB])
        self.assertEqual(observed['unresolvedSearchFlags'],['-lthreads'])
        for key in ('/usr/lib/x/../a.so','/tmp/untracked.so','/source/corrupt.so'):
            with self.subTest(key=key),self.assertRaisesRegex(ValueError,'Unsupported absolute linker operand'):
                link_inputs(N,compdb(command_lib=key),{})
    def test_database_requires_exact_output_and_expanded_response(self):
        for source in (compdb(extra='@file.rsp'),compdb(extra='-Wl,@file.rsp'),
                       compdb(output='phony'),compdb(directory='/tmp'),compdb(extra='; echo bad')):
            with self.subTest(source=source),self.assertRaises(ValueError):
                link_inputs(N,source,{})
    def test_failed_ninja_rsp_does_not_hide_verified_cmake_bindings(self):
        _,rows=graph_inputs(N,QUERY)
        marker=' '.join([MARKS[0],'-Wl,--as-needed',MARKS[1],'-L/usr/lib',MARKS[2],
                         LIB,'-lbound',MARKS[3],'CMakeFiles/WebKit.rsp',MARKS[4]])
        shadow=compdb().replace(json.dumps(json.loads(compdb())[0]['command']),json.dumps(marker))
        for response,wanted in [('@CMakeFiles/WebKit.rsp',[]),
                                ('-Wl,@CMakeFiles/foreign.rsp',
                                 [{'kind':'linker','pathOrHash':'CMakeFiles/foreign.rsp'}])]:
            paths,result=link_inputs(N,compdb(command_lib=response),rows,bindings=shadow,has_rsp=True)
            self.assertEqual(paths,{LIB})
            self.assertEqual(result['unmeasuredResponses'],wanted)
            self.assertEqual(result['unresolvedSearchFlags'],['-lbound','-lthreads'])
    def test_shadow_writes_only_new_graph_files_and_rejects_unknown_rsp_shape(self):
        with TemporaryDirectory() as d:
            root=Path(d); (root/'CMakeFiles').mkdir()
            manifest=root/'build.ninja'; rules=root/'CMakeFiles/rules.ninja'
            original='include CMakeFiles/rules.ninja\n'
            original_rule=(f'rule {RULE}\n  command = /usr/bin/clang++-19 -shared @$RSP_FILE\n'
                           '  rspfile = $RSP_FILE\n'
                           '  rspfile_content = $in_newline $LINK_PATH $LINK_LIBRARIES\n')
            manifest.write_text(original); rules.write_text(original_rule)
            self.assertTrue(shadow_files(root,RULE))
            self.assertEqual(manifest.read_text(),original)
            self.assertEqual(rules.read_text(),original_rule)
            self.assertIn(MARKS[2],(root/SHADOW_RULES).read_text())
            self.assertEqual((root/SHADOW_MANIFEST).read_text(),f'include {SHADOW_RULES}\n')
            with self.assertRaisesRegex(ValueError,'already exists'):
                shadow_files(root,RULE)
            rules.write_text(original_rule.replace('$in_newline','$unexpected'))
            with self.assertRaisesRegex(ValueError,'Unexpected CMake response'):
                shadow_files(root,RULE)
    def test_soname_and_amd64_host_cache(self):
        self.assertEqual(read_soname('00 (SONAME) Library soname: [libx.so.0]'),'libx.so.0')
        for raw in ('00 (SONAME) [bad/path.so.0]','no dynamic section'):
            with self.assertRaises(ValueError): read_soname(raw)
        cache=('libx.so.0 (libc6,x86-64) => /lib64/libx.so.0\n'
               'libx.so.0 (libc6) => /lib/i386-linux-gnu/libx.so.0\n'
               'libxxx.so (libc6,x86-64) => /usr/local/lib/libxxx.so\n'
               'libx.so.0 (libc6,x86-64) => /usr/local/lib/libx.so.0')
        self.assertEqual(parse_cache(cache,{'libx.so.0'}),
                         ({'libx.so.0':['/lib64/libx.so.0']},{'libx.so.0':['/usr/local/lib/libx.so.0']}))

    def test_only_known_graph_objects_are_removed_from_unmeasured_response(self):
        loc='/work/build/Source/WebKit/CMakeFiles/WebKitUIProcess.dir/'
        rsp=loc+'Release/objects.rsp'
        obj=loc+'control.cc.o'
        with TemporaryDirectory() as d:
            build=Path(d)
            f=build/rsp.removeprefix('/work/build/')
            f.parent.mkdir(parents=True)
            for contents,known in [(obj,True),(obj+'\n-L/usr/lib',False),('/usr/lib/x.o',False)]:
                f.write_text(contents)
                edge={'unmeasuredResponses':[{'kind':'driver','pathOrHash':rsp}]}
                attest_object_rsp(N,build,{rsp:{'implicit'},obj:{'implicit'}},edge)
                self.assertEqual(bool(edge['verifiedObjectOnlyResponses']),known)
                self.assertEqual(not edge['unmeasuredResponses'],known)

