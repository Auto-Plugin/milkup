import io,tarfile,unittest
from sdk_dso_package_owners import logical_path,catalog_members

class Ownership(unittest.TestCase):
    def test_usrmerge_and_regular_vs_alias(self):
        b=io.BytesIO()
        with tarfile.open(fileobj=b,mode='w') as tar:
            leaf=tarfile.TarInfo('./lib/x86_64-linux-gnu/libunit.so.1.2')
            leaf.size=3
            tar.addfile(leaf,io.BytesIO(b'ELF'))
            alias=tarfile.TarInfo('./usr/lib/x86_64-linux-gnu/libunit.so.1')
            alias.type=tarfile.SYMTYPE
            alias.linkname='libunit.so.1.2'
            tar.addfile(alias)
        wanted={logical_path('/usr/lib/x86_64-linux-gnu/libunit.so.1.2')}
        aliases={logical_path('/lib/x86_64-linux-gnu/libunit.so.1')}
        b.seek(0)
        out=dict(catalog_members(b,wanted,aliases,{'name':'fixture'}))
        self.assertEqual(out[next(iter(wanted))]['kind'],'regular')
        self.assertEqual(out[next(iter(aliases))]['linkTarget'],'libunit.so.1.2')
        with self.assertRaises(ValueError):
            logical_path('./lib/../outside.so')


    def test_nonfile_and_hardlink_rows(self):
        b=io.BytesIO()
        p='/usr/lib/x86_64-linux-gnu/libstandin.so'
        with tarfile.open(fileobj=b,mode='w') as tar:
            # Same requested leaf on a directory enters the type check.
            d=tarfile.TarInfo('./other/libstandin.so')
            d.type=tarfile.DIRTYPE
            tar.addfile(d)
            h=tarfile.TarInfo('.'+p)
            h.type=tarfile.LNKTYPE
            h.linkname='./usr/lib/x86_64-linux-gnu/libstandin.so.1'
            tar.addfile(h)
            # Unrelated deep file need not enter the library path gate.
            e=tarfile.TarInfo('./unrelated/'+('x'*400))
            tar.addfile(e)
        b.seek(0)
        out=dict(catalog_members(b,{p},set(),{'name':'fixture'}))
        self.assertEqual(out[p]['kind'],'hardlink')
        self.assertEqual(out[p]['linkTarget'],h.linkname)
