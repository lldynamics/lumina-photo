import { hmac } from '@noble/hashes/hmac.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';

const storageKey = 'lumina.session-proof.v1';
const proofUpdated = 'lumina:proof-updated';
const proofHeader = 'x-lumina-session-proof';
const encode = new TextEncoder();
let transient: string | null = null;
let storageUnavailable = false;
let cachedProofStorage: Storage | null = null;
let cachedProofInitialized = false;
let cachedProofValue: string | null = null;
let proofVersion = 0;
const proofListeners = new Set<() => void>();
let storageListenerBound = false;

function invalidateProofCache(): void {
  cachedProofInitialized = false;
  cachedProofStorage = null;
  cachedProofValue = null;
}

function bindStorageListener(): void {
  if (!storageListenerBound && typeof window !== 'undefined') {
    storageListenerBound = true;
    window.addEventListener('storage', (event: StorageEvent) => {
      if (event.key === storageKey || event.key === null) {
        invalidateProofCache();
        bumpProofVersion();
      }
    });
  }
}

function bumpProofVersion(): void {
  proofVersion += 1;
  for (const listener of proofListeners) listener();
}

export function getSessionProofVersion(): number {
  return proofVersion;
}

export function subscribeSessionProofVersion(listener: () => void): () => void {
  bindStorageListener();
  proofListeners.add(listener);
  return () => {
    proofListeners.delete(listener);
  };
}

function privateApi(path: string): boolean {
  return path.startsWith('/api/') && !path.includes('\\') && !path.startsWith('/api/public/');
}

export function sessionProof(): string | null {
  if (storageUnavailable) return transient;
  bindStorageListener();
  try {
    const store = localStorage;
    if (cachedProofInitialized && cachedProofStorage === store) return cachedProofValue;
    const value = store.getItem(storageKey);
    cachedProofStorage = store;
    cachedProofInitialized = true;
    cachedProofValue = value;
    return value;
  } catch {
    return transient;
  }
}

function saveProof(value: string | null): void {
  const previous = sessionProof();
  transient = value;
  try {
    const store = localStorage;
    if (value) store.setItem(storageKey, value);
    else store.removeItem(storageKey);
    storageUnavailable = false;
    cachedProofStorage = store;
    cachedProofInitialized = true;
    cachedProofValue = value;
  } catch {
    storageUnavailable = true;
    invalidateProofCache();
  }
  if (previous !== value) bumpProofVersion();
  if (value && typeof window !== 'undefined') window.dispatchEvent(new Event(proofUpdated));
}

export function clearSessionProof(): void {
  saveProof(null);
}

export function watchSessionProof(onIssued: () => void, onOtherTab: () => void): () => void {
  const onStorage = (event: StorageEvent) => {
    if (event.key === storageKey || event.key === null) {
      invalidateProofCache();
      onOtherTab();
    }
  };
  window.addEventListener(proofUpdated, onIssued);
  window.addEventListener('storage', onStorage);
  return () => {
    window.removeEventListener(proofUpdated, onIssued);
    window.removeEventListener('storage', onStorage);
  };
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
  if (res.ok && (path === '/api/auth/login' || path === '/api/auth/passcode' || path === '/api/auth/setup')) {
    const issued = res.headers.get(proofHeader);
    if (issued && /^[a-f0-9]{64}$/.test(issued)) saveProof(issued);
    else if (path === '/api/auth/passcode' && typeof options.body === 'string' && proof === sessionProof()) {
      const { newPasscode } = JSON.parse(options.body);
      if (newPasscode === null || (typeof newPasscode === 'string' && !newPasscode.trim())) {
        const body = (await res.clone().json().catch(() => null)) as {
          status?: { authenticated?: boolean; currentUser?: { id?: number | null } | null };
        } | null;
        const uid = body?.status?.currentUser?.id;
        // Family admins (uid > 0) keep their active user session cookie when clearing the legacy admin passcode.
        if (!body?.status?.authenticated || uid === null || uid === undefined || uid === 0) {
          clearSessionProof();
        }
      }
    }
  }
  if (res.ok && path === '/api/auth/logout' && proof === sessionProof()) clearSessionProof();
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
