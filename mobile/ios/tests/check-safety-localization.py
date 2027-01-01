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
    ("Transfer/TransferView.swift", "升级后，旧版后台会话设置已停用", ("disabled", "fingerprint again", "Automatic backup settings are unchanged")),
    ("Transfer/TransferView.swift", "只将加密后的上传内容", ("Only encrypted uploads", "regular session", "older receiver")),
    ("Transfer/TransferView.swift", "请在 NAS 本机查询指纹", ("full SHA-256 fingerprint", "NAS itself", "administrator", "Cancel")),
    ("Transfer/TransferView.swift", "NAS 公钥已变化", ("public key has changed", "administrator", "new fingerprint")),
    ("Transfer/TransferView.swift", "接收端为 ", ("Automatic backup will stop", "all photos", "server")),
    ("Transfer/BackupControls.swift", "如有未完成的上传", ("originals", "current pairing", "cannot resume")),
    ("Transfer/ReceiverConnection.swift", "撤销后无法用原配对续传", ("revocation", "chunks", "Backed-up photos")),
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

receiver_identity = [
    ("TransferView", "Toggle", "我已核对完整指纹", ("full fingerprint", "matches")),
    ("TransferView", "Button", "保存公钥并开启后台会话", ("Save public key", "enable background transfers")),
    ("TransferView", "String", "未取得有效的后台上传公钥", ("Update the NAS receiver", "Automatic backup", "regular session")),
    ("LuminaTransfer", "String", "NAS 后台上传公钥已变化或不可用", ("has changed", "unavailable", "fingerprint", "Backup Settings")),
    ("UploadModel", "String", "无法保存 NAS 公钥", ("save", "Unlock")),
]
for filename, kind, marker, terms in receiver_identity:
    source = (root / "Transfer" / f"{filename}.swift").read_text()
    prefix = "String(localized: " if kind == "String" else f"{kind}("
    match = re.search(re.escape(prefix) + r'"([^"\n]*' + re.escape(marker) + r'[^"\n]*)"', source)
    if not match:
        raise SystemExit(f"Missing receiver identity message in {filename}: {marker}")
    translated = strings.get(match[1], {})
    if marker not in translated.get("zh-Hans", "") or any(term not in translated.get("en", "") for term in terms):
        raise SystemExit(f"Incomplete receiver identity message for {match[1]!r}")
print(f"Verified {len(receiver_identity)} receiver identity messages and controls")
