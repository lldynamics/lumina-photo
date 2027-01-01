"""Package the compiled web and server trees for a matching Linux runtime image."""
from hashlib import sha256
from pathlib import Path
from tempfile import NamedTemporaryFile
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo


def main():
    root = Path(__file__).resolve().parents[1]
    files = {}
    for project, entry in (("server", "index.js"), ("web", "index.html")):
        dist = root / project / "dist"
        if not (dist / entry).is_file():
            raise SystemExit(f"缺少构建入口 {dist / entry}")
        for file in sorted(dist.rglob("*")):
            name = file.relative_to(dist)
            if file.is_symlink():
                raise SystemExit(f"构建目录包含符号链接 {file}")
            if file.is_file() and file.suffix != ".map" and not any(p.startswith(".") for p in name.parts):
                files[file.relative_to(root).as_posix()] = file.read_bytes()

    command = Path("scripts/database-snapshot.mjs")
    if (root / command).is_symlink() or not (root / command).is_file():
        raise SystemExit("缺少可独立运行的数据库恢复工具")
    if "server/dist/server/src/db/snapshotFormat.mjs" not in files:
        raise SystemExit("缺少配套数据库快照格式模块，请重新构建服务端")
    files[command.as_posix()] = (root / command).read_bytes()

    # Include only the native runtime and offline tools. A local receiver
    # directory may also contain credentials, fixtures or private logs.
    for module in ("server", "devices", "receipts", "transferSigning", "sealedUploads",
                   "httpsServer", "recoverChunks", "deferredUploads", "legacyReceiptAudit"):
        rel = Path("mobile/nas") / (module + ".mjs")
        source = root / rel
        if source.resolve() != root / rel or not source.is_file():
            raise SystemExit(f"缺少独立接收器模块或路径不安全 {rel}")
        files[rel.as_posix()] = source.read_bytes()

    manifest = "".join(f"{sha256(data).hexdigest()}  {name}\n" for name, data in files.items())
    release = "Lumina-Release-" + sha256(manifest.encode()).hexdigest()[:16]
    output = root / "dist" / "nas"
    output.mkdir(parents=True, exist_ok=True)
    archive = output / f"{release}.zip"
    with NamedTemporaryFile(dir=output, suffix=".zip", delete=False) as temp:
        staged = Path(temp.name)
    try:
        with ZipFile(staged, "w", ZIP_DEFLATED) as bundle:
            files["SHA256SUMS.txt"] = manifest.encode()
            for name, data in files.items():
                entry = ZipInfo(f"{release}/{name}")
                entry.create_system = 3
                entry.external_attr = 0o100644 << 16
                bundle.writestr(entry, data, compress_type=ZIP_DEFLATED)
        staged.chmod(0o644)
        staged.replace(archive)
    finally:
        staged.unlink(missing_ok=True)
    print(archive)


if __name__ == "__main__":
    main()
