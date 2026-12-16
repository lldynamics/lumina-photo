import { hmac } from '@noble/hashes/hmac.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';

const storageKey = 'lumina.session-proof.v1';
const proofHeader = 'x-lumina-session-proof';
const encode = new TextEncoder();
let transient: string | null = null;
let storageUnavailable = false;

function privateApi(path: string): boolean {
  return path.startsWith('/api/') && !path.includes('\\') && !path.startsWith('/api/public/');
}

export function sessionProof(): string | null {
  if (storageUnavailable) return transient;
  try { return localStorage.getItem(storageKey); } catch { return transient; }
}

function saveProof(value: string | null): void {
  transient = value;
  try {
    if (value) localStorage.setItem(storageKey, value);
    else localStorage.removeItem(storageKey);
    storageUnavailable = false;
  } catch { storageUnavailable = true; }
}

export function transferDevice(): string {
  try {
    const key = 'lumina.transferDevice.v1';
    const existing = localStorage.getItem(key);
    if (existing && /^[0-9a-f-]{36}$/i.test(existing)) return existing;
    const id = crypto.randomUUID();
    localStorage.setItem(key, id);
    return id;
  } catch { return 'browser'; }
}

export async function galleryFetch(path: string, options: RequestInit): Promise<Response> {
  if (!privateApi(path)) return fetch(path, options);
  const headers = new Headers(options.headers);
  if (path.startsWith('/api/import/') && options.method === 'POST') {
    headers.set('X-Lumina-Device', transferDevice());
  }
  const proof = sessionProof();
  if (proof) headers.set(proofHeader, proof);
  const res = await fetch(path, { ...options, headers, redirect: 'error' });
  if (res.ok && (path === '/api/auth/login' || path === '/api/auth/passcode')) {
    const issued = res.headers.get(proofHeader);
    if (issued && /^[a-f0-9]{64}$/.test(issued)) saveProof(issued);
  }
  if (res.ok && path === '/api/auth/logout') saveProof(null);
  return res;
}

// Native media, download links and EventSource cannot attach custom headers.
// A signature authorizes one read URL without disclosing the origin's proof key.
export function galleryReadUrl(path: string): string {
  const key = sessionProof();
  if (!key || !privateApi(path)) return path;
  const url = new URL(path, 'http://localhost');
  const target = url.pathname + '?' + url.searchParams.toString();
  const signature = bytesToHex(hmac(sha256, encode.encode(key), encode.encode('GET ' + target)));
  url.searchParams.set('lumina_sig', signature);
  return url.pathname + url.search;
}
