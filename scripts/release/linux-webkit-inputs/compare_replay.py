"""Compare a retained preparation receipt with the independent Linux replay."""
import argparse
from datetime import datetime, timezone
import hashlib
import json
from pathlib import Path


def need(ok, why):
    if not ok:
        raise ValueError(why)


def read(path):
    return json.loads(path.read_bytes())


def sha(path):
    with path.open("rb") as src:
        return hashlib.file_digest(src, "sha256").hexdigest()


def compare(stage, receipt_sha, target):
    receipt = stage / "receipt.json"
    need(sha(receipt) == receipt_sha, "unexpected preparation receipt")
    prep = read(receipt)
    candidate = stage / "candidate"
    replay = stage / "linux-replay"
    log = replay / "actual-auth.log"
    events = [json.loads(line) for line in log.read_text(encoding="utf-8").splitlines()
              if line.startswith("{")]
    summary, = [row for row in events if row.get("scope") == "inputs" and "nativeBuild" in row]
    live = read(replay / "live-recheck.json")
    checked = read(stage / "candidate-check.json")
    need(prep["targetApplication"] == checked["app"] == target
         and checked["files"] == 1250 and checked["nativeBuild"] is False
         and checked["manifest"] == sha(candidate / "input-manifest.json") == prep["candidate"]["manifest"]
         and sha(candidate / "run-verified.py") == prep["candidate"]["launcher"], "different candidate")
    for name, pin in prep["checks"].items():
        need(sha(stage / name) == pin, "preparation receipt changed")
    need(live == events[-1] and live["profile"] == prep["candidate"]["profile"]
         and set(live["liveInRelease"]) == {"resolute", "resolute-updates", "resolute-security", "trixie-security"}
         and live["earliestDeadline"] == prep["validBefore"] == checked["deadline"], "different signed window")
    cutoff = datetime.fromisoformat(live["earliestDeadline"])
    need(datetime.fromisoformat(summary["utc"]) <= datetime.fromisoformat(live["utc"]) < cutoff,
         "verification outside signed window")
    need(any(r.get("profile") == live["profile"] and r.get("effectiveInputs") == 29 for r in events)
         and summary["sdk"] == live["signedSDKIdentities"] == 839
         and summary["guest"] == 243 and summary["qemu"] == 113 and summary["nativeBuild"] is False,
         "missing verified inputs")
    signed = replay / "actual/signed-payload-rows.json"
    sdk = read(signed)
    raw = stage / "official-package-cache.json"
    need(sha(raw) == read(stage / "official-packages-receipt.json")["packageCacheSHA"],
         "independent body catalog changed")
    bodies = read(raw)
    compiler = {v["SHA256"] for v in read(candidate / "inputs/stock/compiler-inputs/rows.json").values()}
    need(len(bodies) == prep["cache"] == 909 and len(sdk) == 903 and set(sdk) == set(bodies) - compiler
         and len(compiler) == live["supplementalCompilerPayloads"] == 6, "different package closure")
    for digest, row in sdk.items():
        actual = bodies[digest]
        need(row["spec"] + [digest] == actual["spec"] and row["origins"]
             and set(row["origins"]) <= {"/".join(origin) for origin in actual["origins"]},
             "different package metadata " + digest)
    for name, size in (("default", 189), ("noto-only", 1)):
        role = prep["support"][name]
        need(role["checked"] == role["exactSigned"] == size and not role["missing"]
             and sha(stage / (name + "-packages.json")) == role["sha256"], "missing seat dependency")
    return {"scope": "signed inputs only", "target": target, "signedRowsCompared": len(sdk),
            "compiler": len(compiler), "defaultSeat": 189, "separateNoto": 1,
            "linuxCatalog": sha(signed), "independentCatalog": sha(raw), "linuxLog": sha(log),
            "preparationReceipt": receipt_sha, "inputManifest": checked["manifest"],
            "validBefore": cutoff.isoformat(), "currentlyFresh": datetime.now(timezone.utc) < cutoff,
            "engineBuilt": False, "packageVerified": False, "nativePdf": None}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("stage", type=Path)
    parser.add_argument("--receipt-sha", required=True)
    parser.add_argument("--commit", required=True)
    args = parser.parse_args()
    print(json.dumps(compare(args.stage, args.receipt_sha, args.commit), indent=2))
