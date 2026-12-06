import ast, unittest
from pathlib import Path
from unittest.mock import patch
from tempfile import TemporaryDirectory
from nested_namespace_contract import PREFIX, SYS, NESTED, construct_mounts


class Check(unittest.TestCase):
    def setUp(self):
        box=TemporaryDirectory()
        self.addCleanup(box.cleanup)
        root=Path(box.name).resolve()
        self.work=root/'work'
        self.stage=self.work/'qa'
        self.sdk=root/'sdk'
        self.stage.mkdir(parents=True)
        self.sdk.mkdir()
        sys_check=patch('nested_namespace_contract.check_runner_sysfs')
        sys_check.start()
        self.addCleanup(sys_check.stop)
        self.base=['/usr/bin/bwrap','--unshare-user','--unshare-pid','--unshare-net','--clearenv',
                   '--ro-bind',str(self.sdk),'/','--','/usr/bin/true']

    def test_keeps_existing_sandbox_and_only_readonly_mounts(self):
        got=construct_mounts(self.base,self.sdk,self.stage,self.work)
        pivot=self.base.index('--')
        want=[part for path in SYS for part in ('--ro-bind',path,path)]+['--ro-bind',str(self.stage),PREFIX]
        self.assertEqual(got,self.base[:pivot]+want+self.base[pivot:])
        authored=ast.parse(NESTED)
        inner=[n.value for n in ast.walk(authored) if isinstance(n,ast.Constant) and isinstance(n.value,str) and n.value.startswith("\nfrom pathlib import Path")]
        self.assertEqual(len(inner),1)
        ast.parse(inner[0])

    def test_refuses_stage_outside_work_or_missing_network_namespace(self):
        with self.assertRaisesRegex(ValueError,'work subdirectory'):
            construct_mounts(self.base,self.sdk,self.sdk,self.work)
        with self.assertRaisesRegex(ValueError,'strict SDK namespace'):
            construct_mounts([x for x in self.base if x!='--unshare-net'],self.sdk,self.stage,self.work)

    def test_refuses_hidden_sdk_mount_data_or_symlink(self):
        mount=self.sdk/PREFIX[1:]
        mount.mkdir(parents=True)
        (mount/'stuff').write_text('must not be hidden')
        with self.assertRaisesRegex(ValueError,'not hide data'):
            construct_mounts(self.base,self.sdk,self.stage,self.work)
        wrong=self.sdk/'sys'/'block'
        wrong.rmdir()
        wrong.symlink_to(self.stage)
        with self.assertRaisesRegex(ValueError,'traverses symlink'):
            construct_mounts(self.base,self.sdk,self.stage,self.work)
