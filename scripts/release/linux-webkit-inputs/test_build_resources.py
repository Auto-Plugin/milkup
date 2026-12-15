"""Offline scheduling tests. No compiler, keyboard, package install or VM is required."""
from pathlib import Path
import datetime as dt
import io
import json
import sys
import tempfile
import time
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
import build_resources as resource
import renew


def state():
    return dict(startNs=time.monotonic_ns(), maxJobs=2, limit=2, active={}, waitingLinks=[],
                failed=False, peak=0, firstReduction=None, hostAllowsSecond=True,
                deadline=(resource.utc() + dt.timedelta(minutes=5)).isoformat())


class Scheduling(unittest.TestCase):
    def test_pressure_drains_to_one_and_recovers_only_with_two_signals(self):
        s = state()
        s["active"] = {"a": "compile"}
        self.assertTrue(resource.can_start(s, "compile", resource.HIGH))
        s["active"]["b"] = "compile"
        self.assertFalse(resource.can_start(s, "compile", 9 * resource.GIB))
        self.assertEqual(resource.limits(s, resource.LOW - 1, True), "reduce")
        del s["active"]["b"]
        self.assertFalse(resource.can_start(s, "compile", resource.HIGH - 1))
        self.assertIsNone(resource.limits(s, resource.HIGH, False))
        self.assertFalse(resource.can_start(s, "compile", resource.HIGH))
        self.assertEqual(resource.limits(s, resource.HIGH, True), "restore")
        self.assertEqual(resource.limits(s, 9 * resource.GIB, False), "reduce")
        self.assertFalse(resource.can_start(s, "compile", 9 * resource.GIB))
        s["active"].clear()
        self.assertTrue(resource.can_start(s, "compile", resource.LOW - 1))
        self.assertEqual(s["firstReduction"], "guest")

    def test_link_owns_both_slots(self):
        s = state()
        s["active"]["a"] = "compile"
        self.assertFalse(resource.can_start(s, "link", resource.HIGH))
        s["waitingLinks"] = ["b"]
        self.assertFalse(resource.can_start(s, "compile", resource.HIGH))
        s["active"].clear()
        self.assertTrue(resource.can_start(s, "link", resource.HIGH))
        s["waitingLinks"].clear()
        s["active"]["b"] = "link"
        self.assertFalse(resource.can_start(s, "compile", resource.HIGH))
        self.assertFalse(resource.can_start(s, "link", resource.HIGH))

    def test_host_signal_fails_closed(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "parallel"
            now = 2 * resource.HEARTBEAT_NS
            self.assertFalse(resource.host_allows_second(path, now))
            for age, value, expected in [(0, 1, True), (0, 0, False), (-1, 1, False),
                                         (resource.HEARTBEAT_NS - 1, 1, True),
                                         (resource.HEARTBEAT_NS, 1, False)]:
                path.write_bytes(f"{now-age} {value}\n".encode())
                self.assertEqual(resource.host_allows_second(path, now), expected)
            for record in (b"", b"1 1\n2 1\n", b"9 yes\n", b"\x00"*60):
                path.write_bytes(record)
                self.assertFalse(resource.host_allows_second(path, now))

    def test_graph_checks_expanded_and_edge_bound_launchers(self):
        launch = str(resource.LAUNCHER)
        cache = "".join(f"CMAKE_{lang}_{kind}_LAUNCHER:STRING=/usr/bin/python3;-I;-B;{launch};{mode}\n"
                        for lang in ("C", "CXX") for kind, mode in (("COMPILER","compile"),("LINKER","link")))
        rules = ("rule CXX_COMPILER__unity\n  command = ${LAUNCHER}${CODE_CHECK}clang++ $in -o $out\n"
                 f"rule CXX_EXECUTABLE_LINKER__app\n  command = /usr/bin/python3 -I -B {launch} link clang++ $in\n")
        edges = (f"build a.o: CXX_COMPILER__unity a.cpp\n  LAUNCHER = /usr/bin/python3 -I -B {launch} compile \n"
                 "build binary: CXX_EXECUTABLE_LINKER__app a.o\n")
        self.assertEqual(resource.jobs(rules, cache, io.StringIO(edges)), (2, None))
        for bad in [(rules, "", edges), (rules, cache, edges.replace("compile ", "wrong ")),
                    (rules, cache, edges + "build other.o: CXX_COMPILER__unity b.cpp\n"),
                    (rules.replace(launch,""), cache, edges), (rules, cache, "")]:
            self.assertEqual(resource.jobs(bad[0], bad[1], io.StringIO(bad[2]))[0], 1)

    def test_gate_identity_reaches_native_command(self):
        source = ("    run(ns+['--',*py,loc+'trace.py'],out/'trace-driver.log',work,live=out)\n"
                  "    run(ns+['--','/usr/bin/cmake','--build','/work/build','--parallel','1'],out/'engine-build.log',work,live=out)\n")
        data = renew.resource_commands(source.encode(), "b"*40, "a"*64, "d"*64).decode()
        self.assertIn("'--ro-bind',str(capacity),'/work/host-capacity'", data)
        self.assertIn("a"*64, data)
        self.assertIn("d"*64, data)
        self.assertIn("b"*40, data)
        self.assertEqual(data.count("out/'engine-build.log',work,live=out"), 1)
        with self.assertRaises(ValueError):
            renew.resource_commands((source+source).encode(), "b"*40, "a"*64, "d"*64)
        trace = renew.resource_trace(b"args=[]\nsummary=run_traced(args, live=True)\nrequire_complete(summary)\n")
        self.assertEqual(trace.count(b"build_resources.py;"),4)
        self.assertIn(b"-DGI_SCANNER_EXE:FILEPATH=", trace)
        self.assertLess(trace.index(b"gir_launcher(build)"), trace.index(b"summary=run_traced"))
        self.assertIn(b"require_complete(summary)\nverify_gir_rules(build, scanner, scanner_body)", trace)
        compile(trace, "trace.py", "exec")

    def test_gir_uses_a_fresh_launcher_and_the_link_slot(self):
        with tempfile.TemporaryDirectory() as tmp:
            build = Path(tmp) / "build"
            build.mkdir()
            scanner, body = renew.gir_launcher(build)
            self.assertEqual(scanner.read_bytes(), body)
            self.assertEqual(scanner.parent, build.parent)
            self.assertIn(b'cd /work/build\nexec /usr/bin/python3 -I -B ', body)
            self.assertIn(b'build_resources.py link /usr/bin/x86_64-linux-gnu-g-ir-scanner "$@"', body)
            self.assertEqual(list(build.iterdir()), [])
            with self.assertRaises(FileExistsError):
                renew.gir_launcher(build)
            scanner.chmod(0o700)
            scanner.write_bytes(body + b"\n")
            with self.assertRaisesRegex(ValueError, "changed GObject"):
                renew.verify_gir_rules(build, scanner, body)

    def test_gir_rejects_partial_or_redirected_scans(self):
        with tempfile.TemporaryDirectory() as tmp:
            build = Path(tmp) / "build"
            build.mkdir()
            scanner, body = renew.gir_launcher(build)
            scanner.chmod(0o700)
            graph = build / "build.ninja"
            commands = [
                f"  COMMAND = cd /source && /usr/bin/cmake -E env GI_SCANNER_DISABLE_CACHE=1 "
                f"{scanner} --warn-all --warn-error --namespace={name} --library-path={build}/lib "
                f"--sources-top-dirs=/source --output={build}/{name}-4.1.gir\n"
                for name in ("JavaScriptCore", "WebKit2", "WebKit2WebExtension")
            ]
            data = "".join(commands)
            graph.write_text(data, encoding="utf-8")
            renew.verify_gir_rules(build, scanner, body)
            for bad in (data + commands[0], "".join(commands[:2]),
                        data.replace(str(scanner), "/usr/bin/g-ir-scanner", 1),
                        data.replace("--warn-error", "", 1), data.replace("=/source", "=/work", 1)):
                graph.write_text(bad, encoding="utf-8")
                with self.assertRaises(ValueError):
                    renew.verify_gir_rules(build, scanner, body)

    @unittest.skipUnless(sys.platform == "linux", "POSIX file locks")
    def test_actual_launch_return_and_failure_receipts(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            control = root / "controller"
            control.write_text(json.dumps(state()))
            with patch.object(resource, "STATE", control), patch.object(resource, "LOG", root / "log"), \
                 patch.object(resource, "DIRECTORY", root), patch.object(resource, "host_allows_second", return_value=True):
                self.assertEqual(resource.command("compile", ["/usr/bin/true"]), 0)
                self.assertEqual(resource.command("link", ["/usr/bin/false"]), 1)
                status = json.loads(control.read_bytes())
                self.assertFalse(status["active"])
                self.assertFalse(status["waitingLinks"])
                self.assertTrue(status["failed"])
                with self.assertRaises(ValueError):
                    resource.command("compile", ["/usr/bin/true"])
                events = [json.loads(line) for line in (root / "log").read_text().splitlines()]
                self.assertEqual([e["code"] for e in events if e["event"] == "finish"], [0,1])


if __name__ == "__main__":
    unittest.main()
