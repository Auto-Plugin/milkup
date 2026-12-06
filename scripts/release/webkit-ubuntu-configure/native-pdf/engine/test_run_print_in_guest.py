import json
import subprocess
import unittest

from run_print_in_guest import failure_evidence


class TypedGuestPrintFailure(unittest.TestCase):
    def test_preserves_actual_failure_without_growing_a_job_log(self):
        error = subprocess.CalledProcessError(7, ["fixture"], stderr=b"large" * 1000 + b"native print detail")
        record = failure_evidence(error, "run-native-print-and-observe-mappings")
        self.assertEqual(record["phase"], "run-native-print-and-observe-mappings")
        self.assertEqual(record["returnCode"], 7)
        self.assertTrue(record["stderrTail"].endswith("native print detail"))
        self.assertEqual(len(record["stderrTail"]), 870)
        self.assertLess(len(json.dumps(record)), 8192)
        self.assertEqual(failure_evidence(ValueError("missing input"), "stage-print-executable"), {
            "phase": "stage-print-executable", "errorType": "ValueError", "message": "missing input",
        })
