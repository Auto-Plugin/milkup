from pathlib import Path
import os, unittest
from tempfile import TemporaryDirectory
from deploy_ephemeral_native_stage import PREFIX, GROUPS, validate_stage, file_digest

class Stage(unittest.TestCase):
    def setup_fixture(self,d):
        root=Path(d).resolve()
        entries={}
        for rel in GROUPS['file']|GROUPS['versioned']:
            file=root/rel
            file.parent.mkdir(parents=True,exist_ok=True)
            file.write_bytes(b'z'*4096)
            entries[rel]={'bytes':4096,'sha256':file_digest(file)}
        for rel in GROUPS['alias']:
            file=root/rel
            actual=next(Path(name).name for name in GROUPS['versioned'] if name.startswith(rel+'.'))
            file.symlink_to(actual)
            entries[rel]={'symlink':actual}
        return root,{'mountPrefix':PREFIX,'entries':entries}

    def test_bounded_known_stage_tree(self):
        with TemporaryDirectory() as d:
            root,doc=self.setup_fixture(d)
            self.assertEqual(len(validate_stage(root,doc)),10)

    def test_link_retarget_or_extra_special_file_refused(self):
        with TemporaryDirectory() as d:
            root,doc=self.setup_fixture(d)
            os.mkfifo(root/'not-allowed')
            with self.assertRaisesRegex(ValueError,'Nonregular'):
                validate_stage(root,doc)
            (root/'not-allowed').unlink()
            alias=root/next(iter(GROUPS['alias']))
            alias.unlink()
            alias.symlink_to('/tmp/file')
            with self.assertRaisesRegex(ValueError,'points away'):
                validate_stage(root,doc)
