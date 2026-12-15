"""Compose the GTK input fixes with the pinned PDF patch series on upstream WebKit."""
import hashlib
import io
import json
from pathlib import Path
import re
import subprocess
import tarfile
import tempfile
import zipfile
from joint import GTK, PRINT_FIXES

HERE = Path(__file__).resolve().parent
SOURCE = "de57254e61b024d60f2a17455c7bcee50722a118f2b623afa0ad42ad1d2c0b6d"
BASE = "891f28ada6f13fa37d9f165e7a0b2c6bb5d40dcb563a55b9cdf417c3f382c403"
ARCHIVE = "webkitgtk-2544-ime-pdf-private-install.zip"
LOCAL_PATCHES = (GTK[-1], *PRINT_FIXES)
PREFIX = "stock/pdf-build-2544-ubuntu/"


def require(condition, message):
    if not condition:
        raise ValueError(message)


def sha(data):
    return hashlib.sha256(data).hexdigest()


def read_file(path):
    require(path.is_file() and path.resolve(strict=True) == path, f"indirect input: {path}")
    return path.read_bytes()


def targets(patch, *, stage=None):
    # An edit must be a unified diff of an existing regular source file.
    pairs = re.findall(rb"^--- a/([^\r\n]+)\n\+\+\+ b/([^\r\n]+)\n", patch, re.M)
    require(pairs and len(pairs) == len(re.findall(rb"^--- ", patch, re.M)), "invalid patch header")
    names = []
    for old, new in pairs:
        name = new.decode("ascii")
        allowed = name in PRINT_FIXES[stage] if stage in PRINT_FIXES else re.fullmatch(
            r"(?:Source/(?:WebCore|WebKit)/|Tools/TestWebKitAPI/)[a-zA-Z0-9_./-]+", name)
        require(old == new and allowed
            and all(x not in ("", ".", "..") for x in name.split("/"))
            and name not in names, "invalid patch target")
        names.append(name)
    return names


def extract(upstream, names, root):
    require(sha(upstream) == SOURCE, "wrong WebKit source")
    with tarfile.open(fileobj=io.BytesIO(upstream), mode="r|xz") as tar:
        for member in tar:
            parent, _, name = member.name.partition("/")
            if name not in names:
                continue
            require(parent == "webkitgtk-2.54.4" and member.isfile(), "invalid WebKit source member")
            dest = root / name
            dest.parent.mkdir(exist_ok=True, parents=True)
            with dest.open("xb") as output:
                output.write(tar.extractfile(member).read())


def images(root, names):
    return {n: sha(read_file(root / n)) if (root / n).exists() else None for n in names}


def apply(root, patch, reverse=False):
    args = ["git", "-c", "core.autocrlf=false", "apply", "--whitespace=nowarn", "-p1"]
    if reverse:
        args.append("--reverse")
    subprocess.run(args, cwd=root, input=patch, check=True)


def replay(root, rows, patches, order):
    for index in order:
        row = rows[index]
        before = images(root, row["files"])
        apply(root, patches[row["name"]])
        after = images(root, row["files"])
        actual = {n: [before[n], after[n]] for n in before}
        require(all(a != b for a, b in actual.values()), "patch did not change a named file")
        if row["name"] in LOCAL_PATCHES and not any(row["files"].values()):
            require(all(before.values()) and all(after.values()), "missing patch target")
            row["files"] = actual
        require(actual == row["files"], f"source mismatch in {row['name']}")
    final = images(root, sorted({n for row in rows for n in row["files"]}))
    for index in reversed(order):
        apply(root, patches[rows[index]["name"]], reverse=True)
    return final


def encode(value):
    return (json.dumps(value, sort_keys=True, separators=(",", ":")) + "\n").encode()


def pack(files):
    stream = io.BytesIO()
    with zipfile.ZipFile(stream, "w") as archive:
        for name, data in sorted(files.items()):
            info = zipfile.ZipInfo(name)
            info.create_system = 3
            info.external_attr = 0o100644 << 16
            archive.writestr(info, data)
    return stream.getvalue()


def compose(engine, additions):
    base = read_file(engine / ARCHIVE)
    require(sha(base) == BASE, "different base series")
    with zipfile.ZipFile(io.BytesIO(base)) as archive:
        manifest = json.loads(archive.read("series/manifest.json"))
        rows = manifest["stages"]
        patches = {row["name"]: archive.read("series/" + row["name"]) for row in rows}
    require(manifest["archiveSHA256"] == SOURCE and len(patches) == len(rows) == 9
            and all(sha(patches[r["name"]]) == r["sha256"] for r in rows), "unrecognized base patches")
    require([r["name"] for r in rows[6:]] == GTK[:-1] and tuple(additions) == LOCAL_PATCHES,
            "different coordinated patches")
    for name, patch in additions.items():
        names = targets(patch, stage=name)
        if name in PRINT_FIXES:
            require(set(names) == PRINT_FIXES[name], "unexpected print targets")
        patches[name] = patch
        rows.append(dict(name=name, sha256=sha(patch), files=dict.fromkeys(names)))
    gtk = [i for i, row in enumerate(rows) if row["name"] in GTK]
    pdf = [i for i in range(len(rows)) if i not in gtk]
    require({n for i in gtk for n in rows[i]["files"]}.isdisjoint(
            n for i in pdf for n in rows[i]["files"]), "GTK patch overlaps PDF source")
    files = sorted({n for row in rows for n in row["files"]})
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp).resolve()
        extract(read_file(engine / "upstream/webkitgtk-2.54.4.tar.xz"), files, root)
        original = images(root, files)
        first = replay(root, rows, patches, pdf + gtk)
        require(images(root, files) == original, "first reverse application did not restore upstream")
        second = replay(root, rows, patches, gtk + pdf)
        require(images(root, files) == original and second == first, "noncommuting PDF and GTK changes")
        installed = replay(root, rows, patches, range(len(rows)))
        require(images(root, files) == original and installed == first, "different installation order")
    proof = dict(archive=SOURCE, base=BASE, paths=len(files), tree=first, appliedPerOrder=len(rows),
                 reversedPerOrder=len(rows), orders=["PDF then IME", "IME then PDF", "installation"])
    entries = {"series/" + name: data for name, data in patches.items()}
    entries["series/manifest.json"] = encode(manifest)
    entries["series/series"] = ("\n".join(patches) + "\n").encode()
    entries["source-replay.json"] = encode(proof)
    return pack(entries)
