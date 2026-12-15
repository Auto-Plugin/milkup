"""Validate the exact WebKit patch inputs for the compiler and PDF binder."""
import hashlib
import json
from pathlib import Path, PurePosixPath
import zipfile

HERE = Path(__file__).resolve().parent
PIN = "88e99eefc629fc7eacbeda9ced99d7095ff5c017e019e5532fd70f1fe1c3207f"
GTK = ["07-ime-caret.patch", "08-ime-sync-reset.patch", "09-ime-api-test.patch",
       "10-ime-composition-ownership.patch"]


def require(condition, message):
    if not condition:
        raise ValueError(message)


def admit(archive):
    with archive.open("rb") as stream:
        require(hashlib.file_digest(stream, "sha256").hexdigest() == PIN, "wrong coordinated archive")
        stream.seek(0)
        with zipfile.ZipFile(stream) as package:
            source = json.loads(package.read("series/manifest.json"))
            pdf = json.loads((HERE / "series/manifest.json").read_bytes())
            rows = source["stages"]
            require(source["archiveSHA256"] == pdf["archiveSHA256"] and rows[:6] == pdf["stages"]
                    and len(pdf["stages"]) == 6, "different PDF series")
            names = [row["name"] for row in rows]
            require(names == package.read("series/series").decode().splitlines()
                    and names[6:] == GTK, "different patch order")
            members = ["series/" + name for name in names]
            members.extend(["series/series", "series/manifest.json", "source-replay.json"])
            require(sorted(package.namelist()) == sorted(members), "unexpected archive members")
            final, protected = {}, set()
            for i, row in enumerate(rows):
                data = package.read("series/" + row["name"])
                require(hashlib.sha256(data).hexdigest() == row["sha256"], "patch digest")
                if i < 6:
                    require(data == (HERE / "series" / row["name"]).read_bytes(), "PDF patch bytes")
                    protected.update(row["files"])
                for name, (before, after) in row["files"].items():
                    path = PurePosixPath(name)
                    require(not path.is_absolute() and ".." not in path.parts and path.as_posix() == name
                            and "\\" not in name, "unsafe source path")
                    if i >= 6:
                        require(name not in protected and name.startswith(
                            ("Source/WebKit/", "Source/WebCore/", "Tools/TestWebKitAPI/")), "GTK patch scope")
                    require(name not in final or before == final[name], "discontinuous source history")
                    final[name] = after
            proof = json.loads(package.read("source-replay.json"))
            require(proof["tree"] == final and proof["archive"] == source["archiveSHA256"]
                    and proof["appliedPerOrder"] == proof["reversedPerOrder"] == len(rows)
                    and proof["orders"] == ["PDF then IME", "IME then PDF"], "different source replay")
            return rows, final
