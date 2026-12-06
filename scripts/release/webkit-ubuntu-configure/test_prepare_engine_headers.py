import unittest
from prepare_engine_headers import NEEDED, admit_header_dry, compiler_dependencies, header_targets

class Contracts(unittest.TestCase):
    def test_picked_exact_public_headers_not_compilers(self):
        rows=[f'{x}: CUSTOM_COMMAND' for x in NEEDED] + [
            f'WebKitGTK/DerivedSources/webkit/Fake{i}.h: CUSTOM_COMMAND' for i in range(30)]
        rows += ['WebKit-fake-api-headers: phony','JSC-fake-api-headers: phony','lib/libwebkit2gtk-4.1.so.0.24.6: CROSS_LINKER']
        self.assertEqual(len(header_targets('\n'.join(rows))),36)
        rows.append('WebKitGTK/DerivedSources/webkit/../bad.h: CUSTOM_COMMAND')
        with self.assertRaisesRegex(ValueError,'Noncanonical'):
            header_targets('\n'.join(rows))

    def test_ninja_dry_gate_will_not_start_heavy_build(self):
        prefix="ninja: Entering directory '/work/build'\n"
        self.assertEqual(admit_header_dry(prefix+'[1/1] Generating fixture.h'),1)
        for x in ('Building C object tmp.c.o','Linking libwebkit.so.0.1','Generating cmake_install.cmake'):
            with self.assertRaises(ValueError):
                admit_header_dry(prefix+'[1/1] '+x)

    def test_compiler_witness_detects_stock_webkit_fallback(self):
        deps=['/work/build/'+p for p in NEEDED]+['/usr/include/sys/test_'+str(i)+'.h' for i in range(50)]
        text='/work/print-probe.o: '+' '.join(deps)
        self.assertEqual(compiler_dependencies(text),set(deps))
        for bad in ('/usr/include/webkitgtk-4.1/webkit/WebKitWebView.h','/tmp/stray.h',
                    '/work/build/../stray.h'):
            with self.assertRaisesRegex(ValueError,'escaped'):
                compiler_dependencies(text+' '+bad)
