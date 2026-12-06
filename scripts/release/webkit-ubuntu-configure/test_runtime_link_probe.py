from pathlib import Path
from tempfile import TemporaryDirectory
import struct
import unittest
from runtime_link_probe import LIBRARY, TARGETS, loader_witness, progress_plan, regular_elf


def trace(commands):
    return "ninja: Entering directory '/work/build'\n" + '\n'.join(
        f'[{i}/{len(commands)}] {cmd}' for i,cmd in enumerate(commands,1)
    )


def commands():
    return [f'Building CXX object Source/WebCore/item{i}.o' for i in range(1000)] + [
        f'Linking CXX shared library {LIBRARY}',
        *(f'Linking CXX executable bin/{x}' for x in TARGETS[1:]),
    ]


class RuntimeClosure(unittest.TestCase):
    def test_bounded_complete_plan(self):
        result = progress_plan(trace(commands()))
        self.assertEqual(result['edges'],1005)
        self.assertEqual(len(result['linkOutputs']),5)

    def test_invalid_link_closures(self):
        original = commands()
        for substitute in ['Re-running CMake...', 'Installing the project...', original[-2],
                           'Linking CXX executable bin/../WebKitWebDriver',
                           'Linking CXX executable /bin/WebKitWebDriver',
                           'Linking CXX executable bin/other']:
            with self.subTest(substitute=substitute), self.assertRaises(Exception):
                progress_plan(trace(original[:-1]+[substitute]))

    def test_reject_unbounded_or_invalid_progress(self):
        data = commands()
        for out in [trace(data[-5:]), trace(data * 5), trace(data).replace('[2/1005]','[3/1005]')]:
            with self.subTest(size=len(out)), self.assertRaises(Exception):
                progress_plan(out)

    def test_elf_identity(self):
        with TemporaryDirectory() as d:
            root = Path(d)
            elf = root/'artifact'
            h = bytearray(4096)
            h[:6] = b'\x7fELF\x02\x01'
            struct.pack_into('<HH',h,16,3,62)
            elf.write_bytes(h)
            self.assertEqual(regular_elf(root,'artifact')['bytes'],4096)
            with self.assertRaises(Exception):
                regular_elf(root,'artifact',True)
            elf.chmod(0o755)
            self.assertEqual(regular_elf(root,'artifact',True)['bytes'],4096)
            (root/'alias').symlink_to(elf)
            with self.assertRaises(Exception):
                regular_elf(root,'alias')
            struct.pack_into('<HH',h,16,3,183)
            elf.write_bytes(h)
            with self.assertRaises(Exception):
                regular_elf(root,'artifact')

    def test_loader_checks_built_libraries(self):
        runtime = """ linux-vdso.so.1 (0xabc)
 libwebkit2gtk-4.1.so.0 => /work/build/lib/libwebkit2gtk-4.1.so.0 (0xabc)
 libjavascriptcoregtk-4.1.so.0 => /work/build/lib/libjavascriptcoregtk-4.1.so.0 (0xabc)
 libc.so.6 => /lib/x86_64-linux-gnu/libc.so.6 (0xabc)
 /lib64/ld-linux-x86-64.so.2 (0xabc)
"""
        self.assertEqual(len(loader_witness(runtime,True)),2)
        for out in [runtime.replace('/work/build/lib/','/usr/lib/'),
                    runtime.replace('/lib/x86_64-linux-gnu/','/tmp/'),
                    runtime.replace('/lib/x86_64-linux-gnu/libc.so.6 (0xabc)','not found'),
                    '\n'.join(l for l in runtime.splitlines() if 'libwebkit2gtk-' not in l)]:
            with self.subTest(output=out), self.assertRaises(Exception):
                loader_witness(out,True)

if __name__ == '__main__':
    unittest.main()
