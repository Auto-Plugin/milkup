import unittest

from preflight_private_rpath_links import INSTALL, check_graph, one_link
from stage_runtime_contract import INJECTED, LIBRARIES, PROCESSES


def link(rel):
    return f": && /usr/bin/clang++-19 -O2 fixture.o -Wl,-rpath,{INSTALL} -o {rel} && :\n"


class Graph(unittest.TestCase):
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
