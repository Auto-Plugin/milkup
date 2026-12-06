import unittest
import json
from hashlib import sha256
from pathlib import Path
from tempfile import TemporaryDirectory
from prepare_engine_headers import NEEDED, FORWARDING, COPY_PUBLIC, WORK_BUILD, direct_header_plan, compiler_dependencies, header_targets, stage_jsc_public_headers, JSC_INTERFACE, verify_resolved_dependencies, canonical_dependency, CLANG_RESOURCE

class Contracts(unittest.TestCase):
    def test_picked_exact_public_headers_not_compilers(self):
        rows=[f'{x}: CUSTOM_COMMAND' for x in NEEDED] + [
            f'WebKitGTK/DerivedSources/webkit/Fake{i}.h: CUSTOM_COMMAND' for i in range(30)]
        rows += [f'{p}: CUSTOM_COMMAND' for p in FORWARDING]+['WebKit-fake-api-headers: phony','lib/libwebkit2gtk-4.1.so.0.24.6: CROSS_LINKER']
        self.assertEqual(len(header_targets('\n'.join(rows))),36)
        rows.append('WebKitGTK/DerivedSources/webkit/../bad.h: CUSTOM_COMMAND')
        with self.assertRaisesRegex(ValueError,'Noncanonical'):
            header_targets('\n'.join(rows))

    def test_admits_direct_header_edges_only_and_orders_dependencies(self):
        cwd='cd /work/build/Source/WebKit && '
        src='/source/Source/WebKit/UIProcess/API/gtk/'
        ns='/work/build/WebKitGTK/DerivedSources/webkit/'
        link=WORK_BUILD+'WebKitGTK/Headers/webkit'
        copy=cwd+'/usr/bin/cmake -E copy '+' '.join(COPY_PUBLIC)
        template=(cwd+'/usr/bin/python3 /source/Source/WebKit/Scripts/glib/generate-api-header.py GTK '
                  +src+'webkit.h.in '+COPY_PUBLIC[0]+' /usr/bin/unifdef -DUSE_GTK4=0')
        enums=(cwd+'glib-mkenums --template '+src+'WebKitEnumTypesGtk3.h.in '+ns+'webkit.h '
               '| sed s/web_kit/webkit/ | sed s/WEBKIT_TYPE_KIT/WEBKIT_TYPE/ > '+ns+'WebKitEnumTypes.h'
               ' && glib-mkenums --template '+src+'WebKitEnumTypes.cpp.in '+ns+'webkit.h '
               '| sed s/web_kit/webkit/ > '+ns+'WebKitEnumTypes.cpp')
        forward=cwd+'ln -n -s -f /source/Source/WebKit/UIProcess/API/gtk '+link
        targets=[p.removeprefix(WORK_BUILD) for p in [*COPY_PUBLIC,ns+'WebKitEnumTypes.h',link]]
        commands=[copy,enums,template,forward]
        self.assertEqual(direct_header_plan('\n'.join(commands),targets),[forward,template,enums,copy])
        for raw in ('/usr/bin/clang -c foo.c',template+' ; /usr/bin/true',forward+' && :',
                    enums.replace('sed s/web_kit/webkit/','sed s/private/altered/')):
            with self.subTest(raw=raw),self.assertRaises(ValueError):
                direct_header_plan('\n'.join([*commands,raw]),targets)

    def test_compiler_witness_detects_stock_webkit_fallback(self):
        deps=['/work/build/'+p for p in NEEDED]+[JSC_INTERFACE+'JSBase.h',CLANG_RESOURCE+'/include/limits.h']+['/usr/include/sys/test_'+str(i)+'.h' for i in range(50)]
        text='/work/print-probe.o: '+' '.join(deps)
        self.assertEqual(compiler_dependencies(text),set(deps))
        for bad in ('/usr/include/webkitgtk-4.1/webkit/WebKitWebView.h','/tmp/stray.h',
                    '/work/build/../stray.h'):
            with self.assertRaisesRegex(ValueError,'escaped'):
                compiler_dependencies(text+' '+bad)


    def test_stage_public_headers_preserves_exact_source_and_rejects_drift(self):
        with TemporaryDirectory() as d:
            root=Path(d)
            source=root/'source'
            api=source/'Source/JavaScriptCore/API'
            api.mkdir(parents=True)
            header=api/'JSBase.h'
            raw=b'/* fixture */'*25
            header.write_bytes(raw)
            lock={'JSBase.h':sha256(raw).hexdigest()}
            stage_jsc_public_headers(source,root/'ok',lock)
            self.assertEqual((root/'ok/JavaScriptCore/JSBase.h').read_bytes(),raw)
            header.write_bytes(raw+b'x')
            with self.assertRaisesRegex(ValueError,'differs'):
                stage_jsc_public_headers(source,root/'bad',lock)
            self.assertFalse((root/'bad').exists())

    def test_normalization_and_physical_root_checks(self):
        dep='/usr/lib/gcc/x86_64-linux-gnu/12/include/test.h'
        self.assertEqual(canonical_dependency('//usr/lib/gcc/x86_64-linux-gnu/12/../12/include/test.h'),dep)
        with self.assertRaisesRegex(ValueError,'escaped'):
            canonical_dependency('/usr/../source/header.h')
        with self.assertRaisesRegex(ValueError,'escaped'):
            canonical_dependency('//usr/include/subdir/../webkitgtk-4.1/runtime/header.h')
        with self.assertRaisesRegex(ValueError,'escaped'):
            canonical_dependency('/include/limits.h')
        src='/source/Source/WebKit/UIProcess/API/gtk/SomePublicHeader.h'
        link='/work/build/WebKitGTK/Headers/webkit/SomePublicHeader.h'
        self.assertEqual(verify_resolved_dependencies({link},json.dumps({link:src})),{'authenticated-webkit-source':1})
        with self.assertRaisesRegex(ValueError,'crosses trusted origin'):
            verify_resolved_dependencies({dep},json.dumps({dep:src}))
