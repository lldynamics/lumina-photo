"""Compare the Swift files on disk with Xcode's compile phases and the Swift package."""
from collections import Counter
import json
from pathlib import Path
import subprocess

root = Path(__file__).resolve().parents[2]


def output(*args):
    return json.loads(subprocess.check_output(args, cwd=root))


def compare(name, actual, expected):
    counts = Counter(actual)
    problems = {
        "missing": sorted(expected - counts.keys()),
        "unexpected": sorted(counts.keys() - expected),
        "duplicates": sorted(path for path, count in counts.items() if count > 1),
    }
    if any(problems.values()):
        raise SystemExit(f"{name} source mismatch: {problems}")
    print(f"{name} verified {len(counts)} Swift sources")


project = output("plutil", "-convert", "json", "-o", "-", "LuminaTransfer.xcodeproj/project.pbxproj")
objects = project["objects"]


def grouped_sources(ref, base=Path()):
    obj = objects[ref]
    path = base / obj.get("path", "")
    if obj["isa"] == "PBXGroup":
        for child in obj["children"]:
            yield from grouped_sources(child, path)
    elif path.suffix == ".swift":
        yield path.as_posix()


targets = {v["name"]: v for v in objects.values() if v["isa"] == "PBXNativeTarget"}
sources = {p.relative_to(root).as_posix() for p in (root / "ios").rglob("*.swift")
           if "tests" not in p.relative_to(root).parts}
compare("Xcode groups", grouped_sources(objects[project["rootObject"]]["mainGroup"]), sources)
shared = {"ios/Core/Transfer/TransferShared.swift"}
extensions = {"UploadWidgets": "ios/Widget/", "ShareUpload": "ios/Share/"}
expected = {name: {p for p in sources if p.startswith(folder)} | shared
            for name, folder in extensions.items()}
expected["LuminaTransfer"] = {p for p in sources if not p.startswith(tuple(extensions.values()))}
for name, paths in expected.items():
    refs = [objects[objects[build]["fileRef"]]
            for phase in targets[name]["buildPhases"] if objects[phase]["isa"] == "PBXSourcesBuildPhase"
            for build in objects[phase]["files"]]
    compare(name, [ref["path"] for ref in refs if ref["path"].endswith(".swift")], paths)

app = targets["LuminaTransfer"]
products = {targets[name]["productReference"] for name in extensions}
embedded = [objects[build]["fileRef"] for phase in app["buildPhases"]
            if objects[phase]["isa"] == "PBXCopyFilesBuildPhase"
            and str(objects[phase]["dstSubfolderSpec"]) == "13"
            for build in objects[phase]["files"]]
dependencies = Counter(objects[objects[dep]["target"]]["name"] for dep in app["dependencies"])
if Counter(embedded) != Counter(products) or any(dependencies[name] != 1 for name in extensions):
    raise SystemExit("The app must build and embed both extensions exactly once")
print("Verified Widget and Share extension dependencies and embedding")

package = output("swift", "package", "describe", "--type", "json")
core = next(t for t in package["targets"] if t["name"] == "LuminaCore")
compare("LuminaCore", [str(Path(core["path"]) / p) for p in core["sources"]],
        {p for p in sources if p.startswith("ios/Core/")})
