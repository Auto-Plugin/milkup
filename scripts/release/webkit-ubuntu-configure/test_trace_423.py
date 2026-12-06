"""Focused trace protocol regressions; no historical workspace fixtures."""
import hashlib
import json
from pathlib import Path
import tempfile
import unittest

from stream_trace import Rejected, Trace, require_complete


class CMake423TraceContracts(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.source = self.root/'source'
        self.source.mkdir()
        self.file = self.source/'CMakeLists.txt'
        self.file.write_text('immutable\n')
        self.work = self.root/'work'
        self.generated_file = self.work/'build/CMakeFiles/4.2.3/CMakeCCompiler.cmake'
        self.generated_file.parent.mkdir(parents=True)
        self.generated_file.write_text('first\n')
        self.generated = '/work/'+str(self.generated_file.relative_to(self.work))
        self.trace = Trace({'items':[]},{'/source':self.source,'/work':self.work})
        self.trace.feed(b'{"version":{"major":1,"minor":2}}\n')

    def event(self, **overrides):
        event = {'file':'/source/CMakeLists.txt','cmd':'set','line':1,'args':['a','b'],**overrides}
        self.trace.feed(json.dumps(event).encode()+b'\n')

    def finish(self):
        return self.trace.finish(exit_code=0,eof=True,process_exited=True)

    def test_synthetic_project_and_deferred_event_are_counted(self):
        self.event(line=0,cmd='project',args=['Project'],line_end=0,frame=1,global_frame=1)
        self.event(defer='valid_fixture')
        result = self.finish()
        require_complete(result)
        self.assertEqual(result['events'],2)
        self.assertEqual(result['unmatchedEvents'],2)
        self.assertEqual(sum(g.get('deferredEvents',0) for g in result['commandGroups']),1)

    def test_zero_line_validator_accounted_but_cannot_be_a_source_obligation(self):
        self.event(cmd='local_validator',line=0,frame=1,global_frame=2)
        result = self.finish()
        require_complete(result)
        self.assertEqual(result['unmatchedEvents'],1)
        self.assertEqual(result['commandGroups'][0]['semanticStatus'],'engine-generated-site-accounted')
        with self.assertRaises(Rejected):
            Trace({'items':[{'file':'/source/CMakeLists.txt','line':0,'command':'local_validator'}]},
                  {'/source':self.source})

    def test_unexpected_synthetic_and_fields_are_rejected_without_arguments(self):
        with self.assertRaises(Rejected):
            self.event(line=0, args=['argument-not-printed'])
        result = self.finish()
        self.assertFalse(result['complete'])
        self.assertEqual(result['rejectedRecord']['line'],0)
        self.assertEqual(result['rejectedRecord']['argumentCount'],1)
        self.assertNotIn('argument-not-printed',json.dumps(result))

    def test_eval_source_links_to_immutable_observed_parent(self):
        self.event(cmd='cmake_language',line=8,args=['EVAL','CODE','set(a b)'])
        self.event(file='/source/CMakeLists.txt:8:EVAL')
        result=self.finish()
        require_complete(result)
        row=result['sourceFiles']['/source/CMakeLists.txt:8:EVAL']
        self.assertEqual(row['backingSource'],'/source/CMakeLists.txt')
        self.assertEqual(row['sha256'],result['sourceFiles']['/source/CMakeLists.txt']['sha256'])

    def test_eval_source_without_observed_invocation_fails(self):
        self.event(cmd='cmake_language',line=8,args=['CALL','message'])
        with self.assertRaises(Rejected):
            self.event(file='/source/CMakeLists.txt:8:EVAL')

    def test_pkg_config_site_retains_all_arguments_under_aggregate_budget(self):
        sdk = self.root/'usr'
        helper = sdk/'share/cmake-4.2/Modules/FindPkgConfig.cmake'
        helper.parent.mkdir(parents=True)
        helper.write_text('pinned fixture')
        self.trace = Trace({'items':[]},{'/usr':sdk,'/source':self.source})
        self.trace.feed(b'{"version":{"major":1,"minor":2}}\n')
        source='/usr/share/cmake-4.2/Modules/FindPkgConfig.cmake'
        for n in range(150):
            self.event(file=source,cmd='find_library',args=[str(n)])
        self.trace.MAX_EVIDENCE=self.trace.evidence
        with self.assertRaisesRegex(Rejected,'Dependency argument evidence bound'):
            self.event(file=source,cmd='find_library',args=['new'])
        self.assertEqual(len(self.finish()['commandGroups'][0]['argumentVariants']),150)

    def test_incorrect_defer_type_is_rejected(self):
        with self.assertRaises(Rejected):
            self.event(defer=True)
        self.assertFalse(self.finish()['complete'])

    def test_generated_revisions_and_final_digest_are_separate(self):
        first = hashlib.sha256(self.generated_file.read_bytes()).hexdigest()
        self.event(file=self.generated)
        self.generated_file.write_text('second\n')
        second = hashlib.sha256(self.generated_file.read_bytes()).hexdigest()
        self.event(file=self.generated)
        self.generated_file.write_text('final\n')
        final = hashlib.sha256(self.generated_file.read_bytes()).hexdigest()
        result = self.finish()
        require_complete(result)
        row = result['sourceFiles'][self.generated]
        self.assertEqual(row['generatedDigests'],{first:1,second:1})
        self.assertEqual(row['finalSha256'],final)

    def test_immutable_change_still_fails(self):
        self.event()
        self.file.write_text('changed\n')
        self.assertFalse(self.finish()['complete'])

    def test_unrecognized_work_path_still_immutable(self):
        target = self.generated_file.with_name('Unrelated.cmake')
        target.write_text('first\n')
        self.event(file='/work/'+str(target.relative_to(self.work)))
        target.write_text('changed\n')
        self.assertFalse(self.finish()['complete'])

    def test_ninja_dry_run_rejects_added_regeneration(self):
        from isolated_configure import verify_ninja_execution
        from toolgate import Rejected as ResourceRejected
        expected = ['one','two','three','four']
        prefix = "ninja: Entering directory `/work/build'\n"
        actual = prefix+'\n'.join(f'[{i}/4] {cmd}' for i,cmd in enumerate(expected,1))
        admitted = '\n'.join(expected)
        verify_ninja_execution(actual,admitted)
        with self.assertRaises(ResourceRejected):
            verify_ninja_execution(actual.replace(prefix,prefix+'[0/2] /usr/bin/cmake -P VerifyGlobs.cmake\n'),admitted)

    def test_generated_symlink_does_not_enter_accounting(self):
        self.generated_file.unlink()
        target = self.work/'arbitrary.cmake'
        target.write_text('immutable\n')
        self.generated_file.symlink_to(target)
        with self.assertRaises(Rejected):
            self.event(file=self.generated)

    def test_lost_generated_source_still_fails(self):
        self.event(file=self.generated)
        self.generated_file.unlink()
        self.assertFalse(self.finish()['complete'])
