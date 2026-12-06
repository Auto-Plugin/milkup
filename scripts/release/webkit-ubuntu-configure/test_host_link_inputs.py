import json
import unittest
from host_link_inputs import TARGETS, graph_inputs, link_inputs, parse_cache, read_soname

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
    def test_soname_and_amd64_host_cache(self):
        self.assertEqual(read_soname('00 (SONAME) Library soname: [libx.so.0]'),'libx.so.0')
        for raw in ('00 (SONAME) [bad/path.so.0]','no dynamic section'):
            with self.assertRaises(ValueError): read_soname(raw)
        self.assertEqual(parse_cache('libx.so.0 (libc6,x86-64) => /lib64/libx.so.0\n'
                                    'libx.so.0 (libc6) => /lib/i386-linux-gnu/libx.so.0'),
                         {'libx.so.0':['/lib64/libx.so.0']})
