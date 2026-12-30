import { debuglog } from 'node:util';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { desktopExecEscape, sanitizeDesktopScalar, xmlEscape } from './autostart.mjs';
import { requireSupportedRuntime } from './check-runtime.mjs';
import {
  getMacosDevBundlePath,
  isMacosDevBundle,
  MACOS_APP_BUNDLE_NAME,
  MACOS_DEV_BUNDLE_IDENTIFIER,
  MACOS_RELEASE_APP_BUNDLE_NAME,
  MACOS_RELEASE_BUNDLE_IDENTIFIER,
} from './desktop-paths.mjs';

const debugFallback = debuglog('lumina');

export const APP_DISPLAY_NAME = '自己用的一个相册';
export { getMacosDevBundlePath, MACOS_APP_BUNDLE_NAME };
export const LINUX_DESKTOP_NAME = `${APP_DISPLAY_NAME}.desktop`;
export const BUNDLE_IDENTIFIER = MACOS_DEV_BUNDLE_IDENTIFIER;

const DEFAULT_PROJECT_DIR = path.resolve(
  fileURLToPath(new URL('../', import.meta.url)),
);

function loadSharp(projectDir) {
  const serverPkg = path.join(projectDir, 'server', 'package.json');
  const req = createRequire(serverPkg);
  const sharp = req('sharp');
  sharp.cache?.(false);
  return sharp;
}

function readPackageVersion(projectDir) {
  const { version } = JSON.parse(fs.readFileSync(path.join(projectDir, 'package.json'), 'utf8'));
  if (typeof version !== 'string' || !/^\d+\.\d+\.\d+$/.test(version)) {
    throw new Error('package.json 中的应用版本号无效。');
  }
  return version;
}

function resolveCommand(candidates) {
  for (const candidate of candidates) {
    if (candidate && fs.existsSync(candidate)) return candidate;
  }
  return null;
}

export function findExecutableInPath(cmd) {
  const dirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    const full = path.join(dir, cmd);
    try {
      if (!fs.statSync(full).isFile()) continue;
      if (process.platform !== 'win32') {
        fs.accessSync(full, fs.constants.X_OK);
      }
      return full;
    } catch {
      debugFallback('build-desktop.searchPath');
    }
  }
  return null;
}

export function findMacosSwiftc() {
  if (process.platform !== 'darwin' ||
      spawnSync('/usr/bin/xcode-select', ['-p'], { stdio: 'ignore' }).status !== 0) {
    return null;
  }
  return resolveCommand(['/usr/bin/swiftc']) ?? findExecutableInPath('swiftc');
}

function computeDesktopFingerprint(projectDir, platform) {
  const hash = createHash('sha256')
    .update(platform)
    .update('\0')
    .update(process.arch)
    .update('\0')
    .update(projectDir)
    .update('\0')
    .update(process.execPath)
    .update('\0');

  const inputs = [
    'package.json',
    'web/public/icon.svg',
    'desktop/assets/tray-icon.svg',
    'desktop/macos/LuminaTray.swift',
    'desktop/linux/lumina-tray.py',
    'scripts/build-desktop.mjs',
    'scripts/desktop-paths.mjs',
    'scripts/autostart.mjs',
    'server/src/services/allowedRoots.mjs',
    'server/src/services/listenerAddress.mjs',
  ];

  for (const rel of inputs) {
    const abs = path.join(projectDir, rel);
    if (fs.existsSync(abs)) {
      const buf = fs.readFileSync(abs);
      hash.update(rel + '\0' + buf.length + '\0').update(buf);
    }
  }
  return hash.digest('hex');
}

function expectedOutputsExist(projectDir, platform, hasSwiftc) {
  const assetsOk =
    fs.existsSync(path.join(projectDir, 'desktop', 'assets', 'tray-icon.png')) &&
    fs.existsSync(path.join(projectDir, 'desktop', 'assets', 'app-icon.png'));
  if (!assetsOk) return false;

  if (platform === 'darwin' && hasSwiftc) {
    const bundleDir = getMacosDevBundlePath(projectDir);
    return (
      isMacosDevBundle(bundleDir) &&
      fs.existsSync(
        path.join(bundleDir, 'Contents', 'Resources', 'AppIcon.icns'),
      ) &&
      fs.existsSync(path.join(bundleDir, 'Contents', 'Resources', 'config.json'))
    );
  }

  if (platform === 'linux') {
    return fs.existsSync(path.join(projectDir, LINUX_DESKTOP_NAME));
  }

  return true;
}

export function buildInfoPlist(version, minimumMacOS = '12.0', macosRelease = false) {
  const displayName = path.basename(macosRelease ? MACOS_RELEASE_APP_BUNDLE_NAME : MACOS_APP_BUNDLE_NAME, '.app');
  const bundleIdentifier = macosRelease ? MACOS_RELEASE_BUNDLE_IDENTIFIER : BUNDLE_IDENTIFIER;
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    '  <key>CFBundleDevelopmentRegion</key>',
    '  <string>zh_CN</string>',
    '  <key>CFBundleDisplayName</key>',
    `  <string>${xmlEscape(displayName)}</string>`,
    '  <key>CFBundleExecutable</key>',
    '  <string>LuminaTray</string>',
    '  <key>CFBundleIconFile</key>',
    '  <string>AppIcon</string>',
    '  <key>CFBundleIdentifier</key>',
    `  <string>${xmlEscape(bundleIdentifier)}</string>`,
    '  <key>CFBundleInfoDictionaryVersion</key>',
    '  <string>6.0</string>',
    '  <key>CFBundleName</key>',
    `  <string>${xmlEscape(displayName)}</string>`,
    '  <key>CFBundlePackageType</key>',
    '  <string>APPL</string>',
    '  <key>CFBundleShortVersionString</key>',
    `  <string>${xmlEscape(version)}</string>`,
    '  <key>CFBundleVersion</key>',
    `  <string>${xmlEscape(version)}</string>`,
    '  <key>LSMinimumSystemVersion</key>',
    `  <string>${xmlEscape(minimumMacOS)}</string>`,
    '  <key>LSUIElement</key>',
    '  <true/>',
    '  <key>NSHighResolutionCapable</key>',
    '  <true/>',
    '</dict>',
    '</plist>',
    '',
  ].join('\n');
}

export function buildLinuxLauncherDesktop({
  projectDir = DEFAULT_PROJECT_DIR,
  nodePath = process.execPath,
  iconPath,
  autoOpen = true,
  daemonLog = true,
} = {}) {
  const resolvedProjectDir = path.resolve(projectDir || DEFAULT_PROJECT_DIR);
  const resolvedNodePath = nodePath || process.execPath;
  const resolvedIconPath =
    iconPath ??
    path.join(resolvedProjectDir, 'desktop', 'assets', 'app-icon.png');
  const startScript = path.join(resolvedProjectDir, 'scripts', 'start.mjs');

  const execArgs = [
    desktopExecEscape(resolvedNodePath),
    desktopExecEscape(startScript),
    autoOpen ? '--open-on-ready' : '--no-open',
  ];
  if (daemonLog) execArgs.push('--daemon-log');

  return [
    '[Desktop Entry]',
    'Type=Application',
    'Version=1.0',
    `Name=${APP_DISPLAY_NAME}`,
    'GenericName=本地隐私相册',
    'Comment=双击启动本地隐私相册并在系统托盘显示运行状态',
    `Exec=${execArgs.join(' ')}`,
    `Path=${sanitizeDesktopScalar(resolvedProjectDir)}`,
    `Icon=${sanitizeDesktopScalar(resolvedIconPath)}`,
    'Terminal=false',
    'Categories=Graphics;Photography;',
    'StartupNotify=false',
    '',
  ].join('\n');
}

function packPngBuffersToIco(entries) {
  // Standard ICO header (6 bytes) + 16-byte directory entry per image + raw PNG payloads.
  const count = entries.length;
  const headerSize = 6 + count * 16;
  let offset = headerSize;
  const dir = Buffer.alloc(headerSize);
  dir.writeUInt16LE(0, 0); // reserved
  dir.writeUInt16LE(1, 2); // type = 1 (ICO)
  dir.writeUInt16LE(count, 4);

  entries.forEach(({ size, buffer }, idx) => {
    const pos = 6 + idx * 16;
    dir.writeUInt8(size >= 256 ? 0 : size, pos); // 0 encodes 256px
    dir.writeUInt8(size >= 256 ? 0 : size, pos + 1);
    dir.writeUInt8(0, pos + 2); // palette colors
    dir.writeUInt8(0, pos + 3); // reserved
    dir.writeUInt16LE(1, pos + 4); // color planes
    dir.writeUInt16LE(32, pos + 6); // bits per pixel
    dir.writeUInt32LE(buffer.length, pos + 8);
    dir.writeUInt32LE(offset, pos + 12);
    offset += buffer.length;
  });

  return Buffer.concat([dir, ...entries.map((e) => e.buffer)]);
}

async function generatePngAssets(projectDir) {
  const sharp = loadSharp(projectDir);
  const svgPath = path.join(projectDir, 'web', 'public', 'icon.svg');
  const svgBuffer = fs.readFileSync(svgPath);
  const assetsDir = path.join(projectDir, 'desktop', 'assets');
  fs.mkdirSync(assetsDir, { recursive: true });

  await sharp(svgBuffer, { density: 288 })
    .resize(512, 512)
    .png()
    .toFile(path.join(assetsDir, 'app-icon.png'));

  const traySvgPath = path.join(assetsDir, 'tray-icon.svg');
  const traySource = fs.existsSync(traySvgPath) ? fs.readFileSync(traySvgPath) : svgBuffer;
  await sharp(traySource, { density: 288 })
    .resize(64, 64)
    .png()
    .toFile(path.join(assetsDir, 'tray-icon.png'));

  // Multi-resolution Windows ICO (16..256px); use crisp tray artwork at small sizes (<=32px).
  const icoSizes = [16, 24, 32, 48, 64, 256];
  const icoEntries = [];
  for (const size of icoSizes) {
    const src = size <= 32 ? traySource : svgBuffer;
    const buffer = await sharp(src, { density: Math.max(144, Math.round((size / 64) * 144)) })
      .resize(size, size)
      .png()
      .toBuffer();
    icoEntries.push({ size, buffer });
  }
  fs.writeFileSync(path.join(assetsDir, 'app-icon.ico'), packPngBuffersToIco(icoEntries));

  return { sharp, svgBuffer };
}

async function generateMacosIcns(sharp, svgBuffer, destIcnsPath) {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lumina-icns-'));
  const iconsetDir = path.join(tempRoot, 'AppIcon.iconset');
  fs.mkdirSync(iconsetDir, { recursive: true });

  // macOS HIG squircle occupies ~82.4% (844/1024) of canvas so Dock icons match native apps.
  const macCanvasSize = 1024;
  const macInnerSize = 844;
  const macOffset = Math.round((macCanvasSize - macInnerSize) / 2);
  const innerPng = await sharp(svgBuffer, { density: 300 })
    .resize(macInnerSize, macInnerSize)
    .png()
    .toBuffer();
  const dropShadowSvg = Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 1024 1024">
      <defs>
        <filter id="s" x="-15%" y="-15%" width="130%" height="135%">
          <feGaussianBlur stdDeviation="20" />
        </filter>
      </defs>
      <rect x="${macOffset}" y="${macOffset + 14}" width="${macInnerSize}" height="${macInnerSize}" rx="191" fill="#000000" fill-opacity="0.32" filter="url(#s)" />
    </svg>`,
  );
  const macMasterPng = await sharp(dropShadowSvg)
    .composite([{ input: innerPng, left: macOffset, top: macOffset }])
    .png()
    .toBuffer();

  const specs = [
    ['icon_16x16.png', 16],
    ['icon_16x16@2x.png', 32],
    ['icon_32x32.png', 32],
    ['icon_32x32@2x.png', 64],
    ['icon_128x128.png', 128],
    ['icon_128x128@2x.png', 256],
    ['icon_256x256.png', 256],
    ['icon_256x256@2x.png', 512],
    ['icon_512x512.png', 512],
    ['icon_512x512@2x.png', 1024],
  ];

  try {
    for (const [filename, size] of specs) {
      await sharp(macMasterPng)
        .resize(size, size)
        .png()
        .toFile(path.join(iconsetDir, filename));
    }

    const iconutilBin =
      resolveCommand(['/usr/bin/iconutil']) ??
      findExecutableInPath('iconutil') ??
      'iconutil';
    execFileSync(iconutilBin, ['-c', 'icns', iconsetDir, '-o', destIcnsPath], {
      stdio: 'pipe',
    });
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
}

export async function buildDesktop({
  projectDir = DEFAULT_PROJECT_DIR,
  ifNeeded = false,
  force = false,
  macosDeploymentTarget = '12.0',
  macosRelease = false,
} = {}) {
  const DatabaseSync = await requireSupportedRuntime();
  const resolvedProjectDir = path.resolve(projectDir);
  const platform = process.platform;
  const swiftcBin = findMacosSwiftc();

  const stampDir = path.join(resolvedProjectDir, '.lumina-build');
  const stampPath = path.join(stampDir, 'desktop-stamp.json');
  const fingerprint = computeDesktopFingerprint(resolvedProjectDir, platform);

  if (!macosRelease && ifNeeded && !force && expectedOutputsExist(resolvedProjectDir, platform, Boolean(swiftcBin))) {
    try {
      const prev = JSON.parse(fs.readFileSync(stampPath, 'utf8'));
      if (prev.fingerprint === fingerprint) {
        return { skipped: true, built: false };
      }
    } catch {
      // Rebuild on missing or unreadable stamp
      debugFallback('build-desktop.readStamp');
    }
  }

  const { sharp, svgBuffer } = await generatePngAssets(resolvedProjectDir);

  if (platform === 'darwin') {
    if (!swiftcBin) {
      console.warn(
        '[desktop] 未检测到 swiftc，已生成桌面图标资源，跳过 .app 菜单栏应用编译。',
      );
    } else {
      const swiftSrc = path.join(
        resolvedProjectDir,
        'desktop',
        'macos',
        'LuminaTray.swift',
      );
      const version = readPackageVersion(resolvedProjectDir);
      const finalBundle = macosRelease
        ? path.join(resolvedProjectDir, MACOS_RELEASE_APP_BUNDLE_NAME)
        : getMacosDevBundlePath(resolvedProjectDir);
      const outputDir = path.dirname(finalBundle);
      fs.mkdirSync(outputDir, { recursive: true });
      const stageRoot = fs.mkdtempSync(
        path.join(outputDir, '.lumina-build-app-'),
      );
      const stageBundle = path.join(stageRoot, path.basename(finalBundle));
      const macosDir = path.join(stageBundle, 'Contents', 'MacOS');
      const resDir = path.join(stageBundle, 'Contents', 'Resources');
      const backupBundle = `${finalBundle}.previous`;

      try {
        fs.mkdirSync(macosDir, { recursive: true });
        fs.mkdirSync(resDir, { recursive: true });

        const trayBin = path.join(macosDir, 'LuminaTray');
        const swiftArgs = ['-O', '-framework', 'AppKit', '-file-prefix-map', `${resolvedProjectDir}=.`];
        const swiftArch = process.arch === 'x64' ? 'x86_64' : process.arch;
        if (macosDeploymentTarget) swiftArgs.push('-target', `${swiftArch}-apple-macosx${macosDeploymentTarget}`);
        swiftArgs.push(path.relative(resolvedProjectDir, swiftSrc), '-o', trayBin);
        execFileSync(swiftcBin, swiftArgs, { cwd: resolvedProjectDir, stdio: 'inherit' });
        fs.chmodSync(trayBin, 0o755);

        fs.writeFileSync(
          path.join(stageBundle, 'Contents', 'Info.plist'),
          buildInfoPlist(version, macosDeploymentTarget, macosRelease),
          'utf8',
        );

        await generateMacosIcns(
          sharp,
          svgBuffer,
          path.join(resDir, 'AppIcon.icns'),
        );

        fs.writeFileSync(
          path.join(resDir, 'config.json'),
          JSON.stringify(
            {
              projectDir: resolvedProjectDir,
              nodePath: process.execPath,
              builtAt: new Date().toISOString(),
            },
            null,
            2,
          ) + '\n',
          'utf8',
        );

        const codesignBin =
          resolveCommand(['/usr/bin/codesign']) ??
          findExecutableInPath('codesign');
        if (codesignBin) {
          try {
            execFileSync(
              codesignBin,
              ['--force', '--deep', '--sign', '-', stageBundle],
              { stdio: 'pipe' },
            );
          } catch (err) {
            console.warn(
              `[desktop] ad-hoc codesign skipped: ${err instanceof Error ? err.message : String(err)}`,
            );
          }
        }

        // Manual builds and source launchers can publish to the same development directory.
        const publishLock = new DatabaseSync(path.join(outputDir, '.publish.sqlite'));
        try {
          publishLock.exec('PRAGMA busy_timeout=30000; BEGIN IMMEDIATE');
          if (fs.existsSync(backupBundle) && !fs.existsSync(finalBundle)) {
            fs.renameSync(backupBundle, finalBundle);
          }
          fs.rmSync(backupBundle, { recursive: true, force: true });
          if (fs.existsSync(finalBundle)) fs.renameSync(finalBundle, backupBundle);
          try {
            fs.renameSync(stageBundle, finalBundle);
          } catch (swapErr) {
            if (fs.existsSync(backupBundle)) fs.renameSync(backupBundle, finalBundle);
            throw swapErr;
          }
          fs.rmSync(backupBundle, { recursive: true, force: true });
        } finally {
          publishLock.close();
        }
      } finally {
        fs.rmSync(stageRoot, { recursive: true, force: true });
      }
    }
  } else if (platform === 'linux') {
    const pyTray = path.join(
      resolvedProjectDir,
      'desktop',
      'linux',
      'lumina-tray.py',
    );
    if (fs.existsSync(pyTray)) {
      fs.chmodSync(pyTray, 0o755);
    }
    const desktopFile = path.join(resolvedProjectDir, LINUX_DESKTOP_NAME);
    fs.writeFileSync(
      desktopFile,
      buildLinuxLauncherDesktop({ projectDir: resolvedProjectDir }),
      { encoding: 'utf8', mode: 0o755 },
    );
    fs.chmodSync(desktopFile, 0o755);
  }

  fs.mkdirSync(stampDir, { recursive: true });
  fs.writeFileSync(
    stampPath,
    JSON.stringify({ fingerprint, builtAt: new Date().toISOString() }) + '\n',
    'utf8',
  );

  return { skipped: false, built: true };
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) ===
    path.resolve(fileURLToPath(import.meta.url))
) {
  const ifNeeded = process.argv.includes('--if-needed');
  const force = process.argv.includes('--force');
  const res = await buildDesktop({ ifNeeded, force });
  if (!res.skipped) {
    console.log(`[desktop] 桌面启动器与图标资源已构建完成 (${process.platform})。`);
  }
  if (process.platform === 'darwin' && fs.existsSync(getMacosDevBundlePath(DEFAULT_PROJECT_DIR))) {
    console.log(`[desktop] 开发版应用：${getMacosDevBundlePath(DEFAULT_PROJECT_DIR)}`);
  }
}
