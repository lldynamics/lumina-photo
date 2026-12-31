"""Check bilingual catalog integrity and deletion warnings without an iOS runtime."""
import json
from pathlib import Path
import plistlib
import re

root = Path(__file__).resolve().parents[1]


def arguments(value):
    matches = re.findall(r"%(?:(\d+)\$)?(lld|@)", value)
    return sorted((int(position or i), kind) for i, (position, kind) in enumerate(matches, 1))


def check_catalog(name):
    entries = json.loads((root / f"{name}.xcstrings").read_text())["strings"]
    result = {}
    for key, entry in entries.items():
        result[key] = {}
        for language in ("en", "zh-Hans"):
            unit = entry["localizations"][language]["stringUnit"]
            value = unit["value"]
            if unit["state"] != "translated" or not value.strip():
                raise SystemExit(f"Missing {language} translation for {key!r}")
            if arguments(value) != arguments(key):
                raise SystemExit(f"Format argument mismatch in {language} for {key!r}")
            result[key][language] = value
    print(f"{name} verified {len(result)} bilingual entries")
    return result


strings = check_catalog("Localizable")
info = check_catalog("InfoPlist")
permissions = plistlib.loads((root / "Info.plist").read_bytes())
add = "NSPhotoLibraryAddUsageDescription"
if permissions[add] != info[add]["zh-Hans"]:
    raise SystemExit("Photo library add permission fallback differs from the Chinese description")
for term in ("NAS", "imported", "edited", "memory"):
    if term not in info[add]["en"]:
        raise SystemExit(f"Photo library add permission omits {term!r}")

# Check the actual Swift literals so obsolete catalog entries cannot mask a changed warning.
warnings = [
    ("Core/Storage/PhotoRemoval.swift", "没有可确认的独立备份", ("only copies",)),
    ("Core/Storage/PhotoRemoval.swift", "若已启用 iCloud", ("iCloud Photos", "other devices")),
    ("Core/Storage/PhotoRemoval.swift", "NAS 项目仍在回收站", ("NAS", "Trash", "restore")),
    ("Storage/DeletionSheet.swift", "可能是唯一副本", ("only copies",)),
    ("Storage/TrashView.swift", "无法在相册内撤销", ("NAS", "undo")),
    ("Backup/SpaceReleaseViews.swift", "移除前将再次确认", ("Recently Deleted", "iCloud Photos")),
]
for path, marker, terms in warnings:
    source = (root / path).read_text()
    pattern = r'(?:String\(localized: |Text\()"([^"\n]*' + re.escape(marker) + r'[^"\n]*)"'
    match = re.search(pattern, source)
    if not match:
        raise SystemExit(f"Missing localized warning in {path}: {marker}")
    key = match[1].replace(r"\(destination)", "%@").replace(r"\(formatByteSize(plan.bytes))", "%@")
    key = re.sub(r"\\\([\w.]+\)", "%lld", key)
    if any(term not in strings[key]["en"] for term in terms):
        raise SystemExit(f"Incomplete English warning for {key!r}")
print(f"Verified {len(warnings)} deletion warnings and Photos add permission")

privacy = [
    ("Transfer/TransferView.swift", "后台传输前会核对接收端", ("iOS", "redirects", "reverse proxy")),
    ("Transfer/TransferView.swift", "接收端为 ", ("Automatic backup will stop", "all photos", "server")),
    ("Storage/TrashView.swift", "作为安全留底保留在磁盘上", ("recovery", "not been freed")),
    ("Family/FamilyProject.swift", "原作品含不可用的项目", ("rebuild", "replace the original layout")),
    ("Organization/PhotoTriage.swift", "隐私文件夹解锁期间不保存", ("saved", "synced")),
]
for path, marker, terms in privacy:
    source = (root / path).read_text()
    match = re.search(r'Text\("([^"\n]*' + re.escape(marker) + r'[^"\n]*)"', source)
    if not match:
        raise SystemExit(f"Missing localized warning in {path}: {marker}")
    key = match[1].replace(r"\(endpoint)", "%@").replace(r"\(formatByteSize(retained))", "%@")
    if any(term not in strings.get(key, {}).get("en", "") for term in terms):
        raise SystemExit(f"Incomplete English warning for {key!r}")
print(f"Verified {len(privacy)} privacy, transfer and replacement warnings")
