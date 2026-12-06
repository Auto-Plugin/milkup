from pathlib import Path
from tempfile import TemporaryDirectory
import json
import unittest

from preflight_private_rpath_links import INSTALL, check_graph, exact_large_link, one_link
from host_link_inputs import TARGETS
from stage_runtime_contract import INJECTED, LIBRARIES, PROCESSES


def link(rel):
    return f": && /usr/bin/clang++-19 -O2 fixture.o -Wl,-rpath,{INSTALL} -o {rel} && :\n"


class Graph(unittest.TestCase):
    def test_large_final_link_is_bound_to_exact_generated_response_rule(self):
        target=TARGETS[0]
        rule="CXX_SHARED_LIBRARY_LINKER__WebKit_Release"
        rsp="CMakeFiles/WebKit.rsp"
        cmd=link(target).replace("fixture.o","@"+rsp).replace(f" -Wl,-rpath,{INSTALL}","")
        expanded=link(target).strip()
        flags=f"-Wl,-rpath,{INSTALL}"
        with TemporaryDirectory() as d:
            build=Path(d).resolve()
            (build/"CMakeFiles").mkdir()
            (build/"build.ninja").write_text("include CMakeFiles/rules.ninja\n")
            (build/"CMakeFiles/rules.ninja").write_text(
                f"rule {rule}\n  command = link\n  rspfile = $RSP_FILE\n  rspfile_content = $in $LINK_PATH $LINK_LIBRARIES\n")
            class Namespace:
                def call(self,argv,_label,_limit):
                    if "query" in argv:
                        return f"{target}:\n  input: {rule}\n    obj.o\n  outputs:\n"
                    if "-x" in argv:
                        data=expanded
                    else:
                        self_shadow=(build/"milkqa-link-inspect.ninja").read_text()
                        assert "include CMakeFiles/milkqa-link-rules.ninja" in self_shadow
                        data=f"MILKUP_QA_LINK_FLAGS {flags} MILKUP_QA_LINK_PATH MILKUP_QA_LINK_LIBRARIES MILKUP_QA_RSP {rsp} MILKUP_QA_END"
                    return json.dumps([dict(output=target,directory="/work/build",command=data)])
            result,inputs,witness=exact_large_link(Namespace(),build,target,cmd,4)
            self.assertEqual(result,expanded)
            self.assertTrue(witness["outerResponseSpelling"])
            self.assertEqual(inputs["obj.o"],{"explicit"})
            self.assertFalse((build/"milkqa-link-inspect.ninja").exists())
            with self.assertRaisesRegex(ValueError,"Unattested outer"):
                exact_large_link(Namespace(),build,target,cmd.replace(rsp,"CMakeFiles/other.rsp"),4)
            with self.assertRaisesRegex(ValueError,"does not bind"):
                flags="-Wl,-rpath,/wrong"
                exact_large_link(Namespace(),build,target,cmd,4)

    def test_jsc_response_is_pinned_to_exact_generated_objects_and_final_edge(self):
        target=TARGETS[1]
        base="Source/JavaScriptCore/CMakeFiles/JavaScriptCoreJIT.dir/"
        response=base+"Release/objects.rsp"
        outer="/work/build/"
        arg="@"+outer+response
        obj=outer+base+"jit/Foo.cpp.o"
        cmd=link(target).replace("fixture.o",arg)
        with TemporaryDirectory() as d:
            build=Path(d).resolve()
            rsp=build/response
            rsp.parent.mkdir(parents=True)
            rsp.write_text(obj+"\n")
            graph={response:{"implicit"}, obj.removeprefix(outer):{"explicit"}}
            actual=one_link(cmd,target,build=build,graph=lambda:graph)
            self.assertEqual(actual["verifiedObjectResponses"]["JavaScriptCoreJIT"]["objectCount"],1)
            dotted=obj.replace("/jit/","/./jit/").removeprefix(outer)
            rsp.write_text(dotted+"\n")
            actual=one_link(cmd,target,build=build,graph=lambda:graph)
            self.assertEqual(actual["verifiedObjectResponses"]["JavaScriptCoreJIT"]["pathShapes"],
                             dict(absolute=0,relative=1,dotSegment=1))
            for bad in (obj+"\n"+dotted+"\n", "@nested.rsp\n", obj.replace("Foo.cpp.o","foo.a"), obj.replace("jit/Foo","jit/../Foo")):
                rsp.write_text(bad)
                with self.assertRaises(ValueError):
                    one_link(cmd,target,build=build,graph=lambda:graph)
            rsp.write_text(obj+"\n")
            for bad_graph in ({response:{"order-only"},obj:{"explicit"}}, {response:{"implicit"}}):
                with self.assertRaises(ValueError):
                    one_link(cmd,target,build=build,graph=lambda:bad_graph)
            for bad_cmd in (cmd.replace(arg,"-Wl,"+arg), cmd.replace(arg,arg+" "+arg)):
                with self.assertRaises(ValueError):
                    one_link(bad_cmd,target,build=build,graph=lambda:graph)
            rsp.unlink()
            with self.assertRaisesRegex(ValueError,"missing"):
                one_link(cmd,target,build=build,graph=lambda:graph)

    def test_pure_six_command_routing(self):
        paths = [f"bin/{x}" for x in PROCESSES] + [f"lib/{x}.0.2.3" for x in LIBRARIES] + [f"lib/{INJECTED}"]

        class Namespace:
            def call(self, command, _label, _deadline):
                if command[-2:] == ["targets", "all"]:
                    return "\n".join(f"{p}: CXX_EXECUTABLE_LINKER" for p in paths)
                self_command = command[-4:]
                assert self_command[:3] == ["-t", "commands", "-s"]
                assert self_command[3] in paths
                return link(self_command[3])

        proof = check_graph(Namespace())
        self.assertEqual(len(proof["runtimeTargets"]), 6)
        self.assertFalse(proof["nativePdfTested"])

    def test_link_controls_reject_changed_output_path_and_root(self):
        target = "bin/WebKitWebProcess"
        cmd = link(target)
        self.assertEqual(one_link(cmd, target)["canonicalRpath"], INSTALL)
        for bad in (
            cmd.replace(target, "other"),
            cmd.replace(INSTALL, "/usr/local/lib"),
            cmd.replace(INSTALL, INSTALL + ":/usr/lib"),
            cmd.replace("fixture.o", "@unchecked.rsp"),
            cmd.replace("/usr/bin/", "/usr/local/bin/"),
            cmd + "unexpected follow-up\n",
            cmd.replace("&& :", "&& echo no"),
            "  ",
        ):
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                one_link(bad, target)
