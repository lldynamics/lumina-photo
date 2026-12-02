import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const MACOS_APP_BUNDLE_NAME = '自己用的一个相册（开发版）.app';
export const MACOS_DEV_BUNDLE_IDENTIFIER = 'com.lumina.photo.dev';
export const MACOS_RELEASE_APP_BUNDLE_NAME = '自己用的一个相册.app';
export const MACOS_RELEASE_BUNDLE_IDENTIFIER = 'com.lumina.photo';

export function getMacosDevBundlePath(projectDir) {
  return path.resolve(projectDir, 'dist', 'desktop-dev', MACOS_APP_BUNDLE_NAME);
}

export function isMacosDevBundle(bundlePath) {
  const contents = path.join(bundlePath, 'Contents');
  try {
    const executable = path.join(contents, 'MacOS', 'LuminaTray');
    if (!fs.statSync(executable).isFile()) return false;
    fs.accessSync(executable, fs.constants.X_OK);
    const plist = fs.readFileSync(path.join(contents, 'Info.plist'), 'utf8');
    const id = plist.match(/<key>CFBundleIdentifier<\/key>\s*<string>([^<]+)<\/string>/)?.[1];
    return id === MACOS_DEV_BUNDLE_IDENTIFIER;
  } catch {
    return false;
  }
}

export function resolveMacosTrayBundle({ projectDir, homeDir = os.homedir(), appBundlePath }) {
  if (appBundlePath === null) return null;
  if (appBundlePath) {
    const explicitBundle = path.resolve(appBundlePath);
    if (fs.existsSync(path.join(explicitBundle, 'Contents', 'MacOS', 'LuminaTray'))) return explicitBundle;
  }
  const candidates = [
    getMacosDevBundlePath(projectDir),
    path.join(homeDir, 'Applications', MACOS_APP_BUNDLE_NAME),
  ];

  return candidates.find(isMacosDevBundle) ?? null;
}
