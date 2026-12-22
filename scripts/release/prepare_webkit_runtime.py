"""Produce a reviewable WebKitGTK runtime from a sealed offline Ubuntu worker.

The worker return is read-only. The original archive and installation record
remain the source for debugging. No application or PDF probe is built here.
"""
import argparse
import gzip
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import struct
import subprocess
import sys
import tarfile
import tempfile

sys.path.insert(0, str(Path(__file__).resolve().parent))
import private_webkit as pkg
from private_webkit import check, checked_json, digest, need, read, receipt_time, write


def worker(run, sdk, target, lock):
    media = checked_json(run / "media.json", lock["workerMediaSHA256"])
    boot = checked_json(run / "admission.json", lock["workerAdmissionSHA256"])
    end = checked_json(run / "shutdown.json", lock["workerShutdownSHA256"])
    receipt = checked_json(sdk / "receipt.json", lock["sdkReceiptSHA256"])
    manifest = checked_json(sdk / "candidate/input-manifest.json", receipt["candidate"]["manifest"])
    need(media["mode"] == boot["mode"] == end["mode"] == "joint"
         and boot["mediaSHA"] == end["mediaSHA"] == lock["workerMediaSHA256"]
         and boot["hostSHA"] == media["hostSHA"] and end["baseUnchanged"]
         and end["guestExit"] == end["qemuExit"] == 0 and not end.get("recoveryError"),
         "unverified worker")
    for sample in (boot["sample"], boot["final"]):
        need(sample["availablePhysicalBytes"] >= 15 * pkg.GIB
             and sample["availableWorkingDiskBytes"] >= 80 * pkg.GIB and not sample["otherQEMU"],
             "worker resource admission")
    need(boot["sample"]["whpx"] and not boot["sample"]["concurrentCompilers"]
         and boot["sample"]["dockerCPU"] < 40 and boot["window"]["maxBuildJobs"] <= 2
         and boot["window"] == end["window"] == media["identity"]["window"],
         "worker exclusivity")
    check(run / "host-resources.jsonl", end["hostResourcesSHA"])
    check(run / "payload.iso", media["payload"])
    check(run / "seed.iso", media["seed"])
    need(end["resultSHA"] == lock["workerResultSHA256"] and end["bytes"] == (run / "result.tar").stat().st_size,
         "wrong return")
    check(run / "result.tar", end["resultSHA"])
    check(run / "serial.log", end["serialSHA"])
    serial = (run / "serial.log").read_bytes()
    nonce = media["nonce"].encode()
    need(re.findall(rb"^MK_RETURN (\w+) (\d+) (\d+) (\w+)\s*$", serial, re.M)
         == [(nonce, b"0", str(end["bytes"]).encode(), end["resultSHA"].encode())]
         and re.findall(rb"^MK_PINS (\w+) (\w+)\s*$", serial, re.M)
         == [(nonce, lock["workerPinsSHA256"].encode())], "serial seals")
    names = {**{"joint-proof/" + n: n for n in ("progress.json", "artifacts.json",
             "compile-proof.zip", "joint-runtime.tar.gz")},
             "metadata/engine-pins.json": "worker-pins.json", "metadata/worker-window.json": "worker-window.json",
             "joint-work/evidence/build-resources.jsonl": "build-resources.jsonl",
             "joint-work/execution/build/install_manifest.txt": "install_manifest.txt"}
    with tarfile.open(run / "result.tar", "r|") as archive:
        seen = set()
        for item in archive:
            need(item.isfile() and not item.sparse and item.name not in seen, "unexpected worker member")
            seen.add(item.name)
            if item.name in names:
                need(0 < item.size <= pkg.GIB, "worker member size")
                with archive.extractfile(item) as source, (target / names[item.name]).open("xb") as output:
                    shutil.copyfileobj(source, output, 1024**2)
        need(names.keys() <= seen and len(seen) == end["files"], "incomplete worker return")
    pins = checked_json(target / "worker-pins.json", lock["workerPinsSHA256"])
    wall = read(target / "worker-window.json")
    check(target / "build-resources.jsonl", end["buildResourcesSHA"])
    need(wall["window"] == boot["window"] and wall["exitCode"] == wall["processExit"] == 0
         and receipt_time(boot["utc"]) <= receipt_time(wall["startUTC"]) < receipt_time(wall["endUTC"])
         < receipt_time(wall["window"]["stopBefore"]) <= receipt_time(receipt["validBefore"]),
         "invalid worker window")
    with (target / "build-resources.jsonl").open("rb") as events:
        active = {}
        peak = 0
        first = json.loads(next(events))
        need(first["event"] == "build-start" and first["source"] == pins["sourceSha"]
             and first["profile"] == pins["sdkProfile"] and first["deadline"] == receipt["validBefore"]
             and first["low"] == 4 * pkg.GIB and first["high"] == 6 * pkg.GIB, "unbound compiler log")
        done = False
        for line in events:
            row = json.loads(line)
            need(not done and row["event"] in ("start", "finish", "sample", "reduce", "restore", "build-end")
                 and row["diskBytes"] >= 12 * pkg.GIB, "invalid worker event")
            if row["event"] == "start":
                need(row["pid"] not in active and row["role"] in ("compile", "link")
                     and (not active or (row["role"] == "compile" and "link" not in active.values()
                          and row["limit"] == 2 and row["hostAllowsSecond"]
                          and row["availableBytes"] >= first["high"])),
                     "uncontrolled compiler start")
                active[row["pid"]] = row["role"]
                peak = max(peak, len(active))
            elif row["event"] == "finish":
                need(active.pop(row["pid"], None) == row["role"] and row["code"] == 0, "failed compiler task")
            elif row["event"] == "build-end":
                need(not active and row["code"] == 0 and row["peak"] == peak > 0, "failed worker")
                done = True
            need(len(active) == row["active"] <= 2, "worker job limit")
        need(done, "incomplete compile ledger")
    progress = checked_json(target / "progress.json", pins["progress.json"])
    identity = media["identity"]
    need(progress["targetApplication"] == pins["sourceSha"] == boot["source"]
         == manifest["targetApplication"] == identity["targetApplication"] == receipt["targetApplication"]
         and progress["joint"] == receipt["joint"] == manifest["joint"] == pkg.JOINT
         and progress["exitCode"] == 0 and progress["failure"] is None
         and progress["stages"]["install.json"]["sha256"] == pins["install.json"], "worker generation")
    need(identity["receiptSHA"] == lock["sdkReceiptSHA256"] and identity["candidate"] == receipt["candidate"]
         and manifest["profile"] == pins["sdkProfile"] == receipt["candidate"]["profile"]
         and manifest["source"] == receipt["upstream"]["sha256"] == pkg.UPSTREAM
         and receipt["upstream"]["signer"] == pkg.UPSTREAM_SIGNER
         and boot["window"]["signedBefore"] == manifest["deadline"] == receipt["validBefore"]
         and receipt_time(receipt["checked"]) <= receipt_time(boot["utc"]) < receipt_time(end["utc"])
         < receipt_time(receipt["validBefore"]), "worker SDK binding")
    check(sdk / "candidate/inputs/packet/profile.json", pins["sdkProfile"])
    check(sdk / "candidate/inputs/stock/pdf-build-2544-ubuntu/configure.sh", lock["configurationSHA256"])
    artifacts = checked_json(target / "artifacts.json", pins["artifacts.json"])
    runtime = artifacts["joint-runtime.tar.gz"]
    need(0 < (target / "joint-runtime.tar.gz").stat().st_size == runtime["bytes"] <= pkg.GIB, "archive size")
    check(target / "joint-runtime.tar.gz", runtime["sha256"])
    return pins


def load_digest(path):
    """Hash the program headers and every byte mapped by the loader.

    GNU strip relocates the *section* table. Mask only e_shoff, e_shnum and
    e_shstrndx in the ELF64 header. The program header table is never masked.
    """
    result = hashlib.sha256()
    with path.open("rb") as stream:
        header = bytearray(stream.read(64))
        need(len(header) == 64 and header[:7] == b"\x7fELF\x02\x01\x01"
             and header[18:20] == b"\x3e\x00", "expected amd64 ELF")
        offset, = struct.unpack_from("<Q", header, 32)
        length, count = struct.unpack_from("<HH", header, 54)
        need(offset == 64 and length == 56 and 0 < count < 256, "invalid program table")
        table = stream.read(count * length)
        need(len(table) == count * length, "short program table")
        header[40:48] = bytes(8)
        header[60:64] = bytes(4)
        result.update(header)
        result.update(table)
        loaded = 0
        for kind, _, start, _, _, size, mem, _ in struct.iter_unpack("<IIQQQQQQ", table):
            if kind != 1:
                continue
            need(size <= mem and start + size <= path.stat().st_size, "invalid load segment")
            if loaded == 0:
                need(start == 0 and size >= offset + len(table), "unmapped program table")
                start = offset + len(table)
                size -= start
            else:
                need(start >= offset + len(table), "overlapping header")
            stream.seek(start)
            while size:
                block = stream.read(min(1024**2, size))
                need(block, "short load segment")
                result.update(block)
                size -= len(block)
            loaded += 1
        need(loaded, "missing load segments")
    return result.hexdigest()


def compact(root, strip):
    entries = {}
    for name, row in pkg.inventory(root).items():
        if "link" in row:
            continue
        path = root / name
        with path.open("rb") as f:
            if f.read(4) != b"\x7fELF":
                continue
        pkg.dynamic(path)
        before = load_digest(path)
        result = path.with_name(path.name + ".stripped")
        need(not result.exists(), "strip output exists")
        subprocess.run([strip, "--strip-unneeded", "-o", result, path], check=True, env=pkg.tools_env())
        need(load_digest(result) == before, "stripped load image differs: " + name)
        pkg.dynamic(result)
        result.chmod(row["mode"])
        result.replace(path)
        entries[name] = {"original": row["sha256"], "release": digest(path), "loadSHA256": before,
                         "before": row["bytes"], "after": path.stat().st_size}
    need(len(entries) == 9, "expected nine engine ELFs")
    return entries


def archive(root, out, rows):
    with out.open("xb") as file, gzip.GzipFile(filename="", mode="wb", fileobj=file, mtime=0,
                                               compresslevel=1) as compressed, \
            tarfile.open(fileobj=compressed, mode="w|") as tar:
        for name, row in sorted(rows.items()):
            entry = tarfile.TarInfo(name)
            if "link" in row:
                entry.type = tarfile.SYMTYPE
                entry.mode = 0o777
                entry.linkname = row["link"]
                tar.addfile(entry)
            else:
                entry.mode, entry.size = row["mode"], row["bytes"]
                with (root / name).open("rb") as src:
                    tar.addfile(entry, src)


def prepare(run, sdk, dest):
    need(sys.platform == "linux" and os.getuid() != 0 and sys.flags.isolated and sys.dont_write_bytecode
         and __debug__ and os.listdir("/sys/class/net") == ["lo"], "offline ordinary account required")
    lock = read(pkg.RUNTIME_LOCK)
    strip = Path("/usr/bin/x86_64-linux-gnu-strip")
    check(strip, lock["stripSHA256"])
    engine = sdk / "candidate/inputs/stock/pdf-build-2544-ubuntu"
    dest.mkdir()
    with tempfile.TemporaryDirectory(dir=dest.parent) as tmp:
        work = Path(tmp)
        pins = worker(run, sdk, work, lock)
        binder = work / "binder"
        order = pkg.independent_source(engine, binder)
        install = pkg.read_compile_proof(work, work / "proof", pins, order)
        live = read(work / "proof/live-recheck.json")
        need(live["earliestDeadline"] == read(sdk / "receipt.json")["validBefore"]
             and live["signedSDKIdentities"] == 839 and live["supplementalCompilerPayloads"] == 6,
             "incomplete build SDK")
        pkg.verify_upstream(engine)
        root = work / "root"
        pkg.extract_runtime(work / "joint-runtime.tar.gz", work / "install_manifest.txt", root)
        pkg.roles(root, install)
        before = pkg.inventory(root)
        entries = compact(root, strip)
        rows = pkg.inventory(root)
        need(len(rows) == 295 and rows.keys() == before.keys()
             and all(v == before[k] for k, v in rows.items() if k not in entries), "runtime inventory")
        for name in ("worker-pins.json", "progress.json", "install_manifest.txt", "artifacts.json", "compile-proof.zip"):
            shutil.copyfile(work / name, dest / name)
        write(dest / "runtime-files.json", rows)
        archive(root, dest / "release-runtime.tar.gz", rows)
        package = pkg.deployment(install, pins["install.json"], rows, lock)
        pkg.roles(root, package)
        write(dest / "install.json", package)
        record = {"format": lock["format"], "source": pkg.UPSTREAM, "joint": pkg.JOINT,
                  "workerPinsSHA256": lock["workerPinsSHA256"], "stripSHA256": lock["stripSHA256"],
                  "engineBuildDeadline": live["earliestDeadline"], "elf": entries,
                  "files": {p.name: digest(p) for p in sorted(dest.iterdir())}}
        write(dest / "runtime.json", record)
        result = {"runtimeSHA256": digest(dest / "runtime.json"), "members": len(rows), "elf": len(entries),
                  "compiledInstall": pins["install.json"], "releaseInstall": digest(dest / "install.json"),
                  "compiledBytes": sum(v.get("bytes", 0) for v in before.values()),
                  "releaseBytes": sum(v.get("bytes", 0) for v in rows.values()),
                  "appBuilt": False, "nativeTestsRun": False}
        print(json.dumps(result, indent=2))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    for key in ("run", "sdk", "out"):
        parser.add_argument("--" + key, required=True, type=Path)
    args = parser.parse_args()
    prepare(args.run.resolve(strict=True), args.sdk.resolve(strict=True), args.out.absolute())
