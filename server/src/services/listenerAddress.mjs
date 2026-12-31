import os from 'node:os';
import { isIP } from 'node:net';

export function browserAddressForListener(address) {
  if (address === '0.0.0.0') return '127.0.0.1';
  if (address === '::') return '::1';
  return isIP(address) && !address.includes('%') ? address : null;
}

export function galleryOrigin(raw, variable) {
  // An alias can receive live credentials. Never infer it from CORS or request headers.
  const parsed = URL.parse(raw);
  if (!parsed || !/^https:\/\/[^\s@/?#\\]+\/?$/i.test(raw) || parsed.protocol !== 'https:' ||
      parsed.username || parsed.password || parsed.pathname !== '/' || parsed.search || parsed.hash ||
      parsed.hostname.includes('*') || parsed.port === '0') {
    throw new Error(`${variable} 必须是仅包含主机和端口的 HTTPS 地址`);
  }
  return parsed.origin;
}

function parseOrigin(value) {
  if (typeof value !== 'string') return null;
  try {
    const url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password ||
        url.pathname !== '/' || url.search || url.hash) return null;
    return url;
  } catch { return null; }
}

export function reusableRuntimeUrl(info, publicOrigin) {
  const normalizedHost = String(info.host ?? '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  const boundAddress = browserAddressForListener(normalizedHost);
  const publicUrl = parseOrigin(publicOrigin);
  let legacyLocalUrl = null;
  for (const value of [info.openUrl, info.publicUrl, info.localUrl]) {
    const url = parseOrigin(value);
    if (!url) continue;
    if (url.protocol === 'https:' && url.origin === publicUrl?.origin) return url.href;
    const hostBare = url.hostname.replace(/^\[|\]$/g, '');
    if (Number(url.port || (url.protocol === 'https:' ? 443 : 80)) !== info.port) continue;
    if (hostBare === boundAddress) return url.href;
    if (url.protocol === 'https:' && normalizedHost === '0.0.0.0' && value === info.mdnsUrl &&
        hostBare === os.hostname().replace(/\.local$/i, '').toLowerCase() + '.local') return url.href;
    const family = isIP(hostBare);
    const wildcard = (family === 4 && normalizedHost === '0.0.0.0') || (family === 6 && normalizedHost === '::');
    if (wildcard && Object.values(os.networkInterfaces()).some(addresses =>
      addresses?.some(addr => addr.address === hostBare && !addr.scopeid))) return url.href;
    if (boundAddress && hostBare === 'localhost' && url.protocol === 'http:') {
      url.hostname = isIP(boundAddress) === 6 ? `[${boundAddress}]` : boundAddress;
      legacyLocalUrl = url.href;
    }
  }
  return legacyLocalUrl;
}

/** @param {unknown} raw */
export function validateTransferEndpoint(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 512 || /[\x00-\x1f\x7f\\?#]/.test(raw) || !/^https:\/\//i.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (
      parsed.protocol !== 'https:' ||
      !parsed.hostname ||
      parsed.username ||
      parsed.password ||
      parsed.search ||
      parsed.hash
    ) {
      return null;
    }
    return trimmed.replace(/\/+$/, '');
  } catch {
    return null;
  }
}
