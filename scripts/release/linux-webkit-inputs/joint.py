"""Validate the exact WebKit patch inputs for the compiler and PDF binder."""
import hashlib
import json
from pathlib import Path, PurePosixPath
import zipfile

HERE = Path(__file__).resolve().parent
PIN = "71af304aca6f2097821190d865fc5ad09fe912f6d9579fc9c6a2bcbd3b6d3cb4"
GTK = ["07-ime-caret.patch", "08-ime-sync-reset.patch", "09-ime-api-test.patch",
       "10-ime-composition-ownership.patch"]
PRINT_FIXES = {
    "11-print-underline-origin.patch": {"Source/WebCore/rendering/TextDecorationPainter.cpp"},
    "12-complete-harfbuzz-source.patch": {
        "Source/WebCore/platform/graphics/ComplexTextController.cpp",
        "Source/WebCore/platform/graphics/FontCascade.cpp",
    },
    "13-cff-pdf-word-spaces.patch": {"Source/ThirdParty/skia/src/pdf/SkPDFDevice.cpp"},
}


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
                    and names[6:] == [*GTK, *PRINT_FIXES], "different patch order")
            members = ["series/" + name for name in names]
            members.extend(["series/series", "series/manifest.json", "source-replay.json"])
            require(sorted(package.namelist()) == sorted(members), "unexpected archive members")
            final, protected, gtk_files = {}, set(), set()
            for i, row in enumerate(rows):
                data = package.read("series/" + row["name"])
                require(hashlib.sha256(data).hexdigest() == row["sha256"], "patch digest")
                if i < 6:
                    require(data == (HERE / "series" / row["name"]).read_bytes(), "PDF patch bytes")
                    protected.update(row["files"])
                elif row["name"] in PRINT_FIXES:
                    require(set(row["files"]) == PRINT_FIXES[row["name"]]
                            and gtk_files.isdisjoint(row["files"]), "print patch scope")
                else:
                    gtk_files.update(row["files"])
                for name, (before, after) in row["files"].items():
                    path = PurePosixPath(name)
                    require(not path.is_absolute() and ".." not in path.parts and path.as_posix() == name
                            and "\\" not in name, "unsafe source path")
                    if row["name"] in GTK:
                        require(name not in protected and name.startswith(
                            ("Source/WebKit/", "Source/WebCore/", "Tools/TestWebKitAPI/")), "GTK patch scope")
                    require(name not in final or before == final[name], "discontinuous source history")
                    final[name] = after
            proof = json.loads(package.read("source-replay.json"))
            require(proof["tree"] == final and proof["archive"] == source["archiveSHA256"]
                    and proof["appliedPerOrder"] == proof["reversedPerOrder"] == len(rows)
                    and proof["orders"] == ["PDF then IME", "IME then PDF", "installation"], "different source replay")
            return rows, final
