"""Independent bounded output-content audit; no product/private IPC calls."""
import hashlib
import io
import json
import pathlib
import sys
from html.parser import HTMLParser
from pypdf import PdfReader


class Text(HTMLParser):
    def __init__(self):
        super().__init__()
        self.parts = []

    def handle_data(self, value):
        self.parts.append(value)


def require(condition, message):
    # This release gate must also fail closed under python -O and PYTHONOPTIMIZE.
    if not condition:
        raise AssertionError(message)


def bounded_bytes(path, limit):
    require(path.is_file() and not path.is_symlink(), f"Expected a regular file: {path.name}")
    with path.open("rb") as stream:
        data = stream.read(limit + 1)
    require(len(data) <= limit, f"{path.name} exceeds the audit limit")
    return data


def read_json(root, name):
    return json.loads(bounded_bytes(root / name, 2 * 1024 * 1024).decode("utf-8-sig"))


def checked_bytes(path, proof, limit):
    data = bounded_bytes(path, limit)
    require(len(data) == proof["bytes"], f"Length mismatch for {path.name}")
    require(hashlib.sha256(data).hexdigest() == proof["sha256"], f"Hash mismatch for {path.name}")
    return data


def verify(root):
    r = read_json(root, "installed-document-health.json")
    installation = read_json(root, "installation.json")
    supervisor = read_json(root, "standard-repair-supervisor.json")
    require(installation["status"] == supervisor["status"] == "passed", "Installation or supervisor failed")
    require(supervisor["sourceSha"] == installation["sourceSha"], "Source commit mismatch")
    account = supervisor["supervisor"]
    require(account["accountKindVerified"] is True and account["expectedAccountKind"] == "pure-standard",
            "Expected a verified standard account")
    require(account["exitCode"] == 0 and installation["forcedCleanup"] is False, "Unclean installation exit")
    phases = {p["name"]: p["detail"] for p in installation["phases"]}
    require(phases["repair-normal-close"]["exitCode"] == 0, "Application did not exit normally")
    require(phases["document-health-await-normal-close"]["closeRequestedByRealUi"] is True, "Missing UI close")
    require(r["status"] == "passed-ui-await-native-exit-and-pdf-audit", "Document UI checks failed")
    close_keys = ("cancelPreservedDisk", "cancelPreservedBuffer", "saveRequested", "discardOnSwitchPreservedDisk")
    require(all(r["close"][key] is True for key in close_keys), "Missing close or discard evidence")
    require(len(r["nativeDialogs"]) == 6 and len(r["checkpoints"]) >= 10, "Incomplete UI evidence")
    for proof in r["nativeDialogs"]:
        entry = proof["input"]
        require(proof["status"] == "passed" and entry["accepted"] is True and entry["nativeSendInput"] is True,
                "Missing native input evidence")
        require(entry["filenameReadbackExact"] is True and entry["privateInvokeUsed"] is False,
                "Missing native filename readback")
    require(set(r["files"]) == {"unchanged-document.md", "identity-bravo.md"}, "Unexpected document inventory")
    documents = {}
    for name, proof in r["files"].items():
        raw = checked_bytes(root / name, proof, 1024 * 1024)
        documents[name] = raw.decode("utf-8-sig").replace("\r\n", "\n")
    require(documents["unchanged-document.md"].endswith("ALPHA-CLOSE-SAVED\n"), "Missing save on close")
    bravo = documents["identity-bravo.md"]
    require(bravo.endswith("BRAVO-EDIT-SAVED\n") and "BRAVO-DISCARD-ONLY" not in bravo, "Wrong saved Bravo text")
    expected = {"alpha.html", "alpha.pdf", "bravo.html", "bravo.pdf"}
    require(len(r["exports"]) == 4 and {e["file"] for e in r["exports"]} == expected, "Unexpected export inventory")
    results = []
    for e in r["exports"]:
        p = root / e["file"]
        raw = checked_bytes(p, e, 8 * 1024 * 1024)
        require(len(raw) > 100, "Truncated output")
        if p.suffix == ".pdf":
            pdf = PdfReader(io.BytesIO(raw), strict=True)
            require(not pdf.is_encrypted and 0 < len(pdf.pages) <= 20, "Unsupported PDF")
            text = "\n".join(page.extract_text() for page in pdf.pages)
        else:
            parser = Text()
            parser.feed(raw.decode("utf-8"))
            text = "\n".join(parser.parts)
        marker = "MILKUP_IDENTITY_ALPHA_7E36" if p.stem == "alpha" else "MILKUP_IDENTITY_BRAVO_9C42"
        other = "MILKUP_IDENTITY_BRAVO_9C42" if p.stem == "alpha" else "MILKUP_IDENTITY_ALPHA_7E36"
        source = "unchanged-document.md" if p.stem == "alpha" else "identity-bravo.md"
        require(e["source"] == source and e["format"] == p.suffix[1:], "Wrong export source or format")
        require(e["expectedMarker"] == marker and e["excludedMarker"] == other, "Unexpected markers")
        require(marker in text and other not in text, "Export selected the wrong document")
        results.append({"file": e["file"], "sha256": e["sha256"], "markerPresent": True, "otherDocumentAbsent": True})
    return {"status": "passed", "sourceSha": installation["sourceSha"], "harnessSha": supervisor["harnessSha"], "outputs": results, "boundary": "Installed current-document ASCII identity markers; not full PDF visual/Unicode fidelity"}


if __name__ == "__main__":
    root = pathlib.Path(sys.argv[1])
    result = {"status": "failed"}
    try:
        result = verify(root)
    except Exception as exc:
        result["error"] = repr(exc)
        raise
    finally:
        root.mkdir(parents=True, exist_ok=True)
        (root / "installed-document-content-audit.json").write_text(json.dumps(result, indent=2))
