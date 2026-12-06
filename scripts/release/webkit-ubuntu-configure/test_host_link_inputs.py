import unittest
from host_link_inputs import TARGETS, graph_inputs, parse_cache, read_soname
class Links(unittest.TestCase):
    def test_admit_input_not_outputs(self):
        n=TARGETS[0]
        prefix=n+':\n  input: CXX_SHARED_LIBRARY_LINKER__WebKit_Release\n'
        p={f'/usr/lib/x86_64-linux-gnu/libx{i}.so' for i in range(8)}
        out=prefix+'\n'.join('    | '+q for q in sorted(p))+'\n  outputs:\n    /usr/lib/notaninput.so\n'
        self.assertEqual(graph_inputs(n,out),p)
        for q in ('/usr/lib/x/../a.so','/tmp/untracked.so'):
            with self.assertRaises(ValueError):
                graph_inputs(n,out.replace('  outputs:',f'    | {q}\n  outputs:'))
    def test_soname_and_amd64_host_cache(self):
        self.assertEqual(read_soname('00 (SONAME) Library soname: [libx.so.0]'),'libx.so.0')
        for raw in ('00 (SONAME) [bad/path.so.0]', 'no dynamic section'):
            with self.assertRaises(ValueError): read_soname(raw)
        self.assertEqual(parse_cache('libx.so.0 (libc6,x86-64) => /lib64/libx.so.0\n'
                                    'libx.so.0 (libc6) => /lib/i386-linux-gnu/libx.so.0'),
                         {'libx.so.0':['/lib64/libx.so.0']})
