const CACHE_NAME = 'lumina-shell-v6';
const SHARE_TARGET_CACHE = 'lumina-share-target-v1';
const MAX_SHARE_BYTES = 512 * 1024 ** 2;
const MAX_SHARE_FILES = 100;
// One bounded parser and at most three 512 MiB handoffs, including the active one.
let receivingShare = false;
const MAX_ASSET_CACHE_ENTRIES = 80;

function expiredShare(name) {
  if (!name.startsWith(SHARE_TARGET_CACHE + '-')) return false;
  const match = /^(\d{13})-[a-f0-9-]{36}$/.exec(name.slice(SHARE_TARGET_CACHE.length + 1));
  return match && Date.now() - Number(match[1]) > 3600_000;
}

function isHtml(response) {
  return response.headers.get('content-type')?.toLowerCase().startsWith('text/html');
}

async function readShell(request) {
  try {
    return await caches.match(request, { cacheName: CACHE_NAME });
  } catch {
    return undefined;
  }
}

async function writeShell(request, response, prune = false) {
  const clone = response.clone();
  const cache = await caches.open(CACHE_NAME);
  await cache.put(request, clone);
  if (prune) await pruneAssetCache(cache);
}

self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    try {
      // CacheStorage belongs to the entire origin, not just this worker.
      const keys = await caches.keys();
      await Promise.all(keys
        .filter((k) => (k !== CACHE_NAME && /^lumina-shell-v\d+$/.test(k)) || expiredShare(k))
        .map((k) => caches.delete(k)));
    } catch {
      // Cache maintenance must not prevent online use.
    }
    await self.clients.claim();
  })());
});

async function pruneAssetCache(cache) {
  try {
    const keys = await cache.keys();
    const assetKeys = keys.filter((req) => new URL(req.url).pathname.startsWith('/assets/'));
    if (assetKeys.length <= MAX_ASSET_CACHE_ENTRIES) return;
    const toDelete = assetKeys.slice(0, assetKeys.length - MAX_ASSET_CACHE_ENTRIES);
    await Promise.all(toDelete.map((req) => cache.delete(req)));
  } catch {
    // ignore cache pruning errors
  }
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method === 'POST') {
    const postUrl = new URL(req.url);
    if (
      postUrl.origin === self.location.origin &&
      postUrl.pathname === '/' &&
      postUrl.searchParams.get('action') === 'share-target'
    ) {
      event.respondWith(
        (async () => {
          const launch = `${self.location.origin}/?action=share-target&handoff=`;
          if (receivingShare) return new Response(null, { status: 429 });
          receivingShare = true;
          let cacheName, tooLarge = false;
          try {
            const origin = req.headers?.get('origin');
            if (origin && origin !== self.location.origin) return new Response(null, { status: 403 });
            const limit = MAX_SHARE_BYTES + 1024 ** 2;
            if (Number(req.headers?.get('content-length')) > limit) return new Response(null, { status: 413 });
            // Bound parsing even when the sender did not supply Content-Length.
            if (!req.body) return new Response(null, { status: 400 });
            const expired = (await caches.keys()).filter(expiredShare);
            await Promise.allSettled(expired.map(name => caches.delete(name)));
            const waiting = (await caches.keys()).filter(name => name.startsWith(SHARE_TARGET_CACHE + '-'));
            if (waiting.length >= 3) return new Response(null, { status: 429 });
            let received = 0;
            const check = chunk => {
              received += chunk.byteLength;
              if (received > limit) { tooLarge = true; throw new Error('Share too large'); }
            };
            let body;
            if (typeof TransformStream !== 'undefined') {
              body = new Response(req.body.pipeThrough(new TransformStream({
                transform(chunk, controller) { check(chunk); controller.enqueue(chunk); },
              })), { headers: req.headers });
            } else {
              const reader = req.body.getReader();
              const parts = [];
              try {
                for (;;) {
                  const {done, value} = await reader.read();
                  if (done) break;
                  check(value);
                  parts.push(value);
                }
              } finally { if (tooLarge) await reader.cancel().catch(() => {}); }
              const bytes = new Uint8Array(received);
              let offset = 0;
              for (const part of parts) { bytes.set(part, offset); offset += part.byteLength; }
              body = new Response(bytes, {headers:req.headers});
            }
            const formData = await body.formData();
            const shared = formData
              .getAll('media')
              .filter((entry) => entry && typeof entry.arrayBuffer === 'function');
            if (shared.length > MAX_SHARE_FILES || shared.reduce((n, file) => n + file.size, 0) > MAX_SHARE_BYTES) {
              return new Response(null, { status: 413 });
            }
            if (!shared.length) return Response.redirect(launch + 'failed', 303);
            // The first window may still be loading (or waiting for login)
            // when another share arrives. Never replace another batch.
            const handoff = `${Date.now()}-${crypto.randomUUID()}`;
            cacheName = SHARE_TARGET_CACHE + '-' + handoff;
            const cache = await caches.open(cacheName);
            const manifest = [];
            for (let i = 0; i < shared.length; i++) {
              const file = shared[i];
              const key = `/__lumina_shared_file__/${i}`;
              const contentType = file.type || 'application/octet-stream';
              manifest.push({
                key,
                name: file.name || `shared_${i + 1}`,
                type: contentType,
                lastModified: typeof file.lastModified === 'number' ? file.lastModified : Date.now(),
              });
              await cache.put(key, new Response(file, { headers: { 'Content-Type': contentType } }));
            }
            await cache.put(
              '/__lumina_shared_manifest__',
              new Response(JSON.stringify(manifest), { headers: { 'Content-Type': 'application/json' } }),
            );
            return Response.redirect(launch + handoff, 303);
          } catch {
            // Storage can be unavailable altogether, including during cleanup.
            try { if (cacheName) await caches.delete(cacheName); } catch { /* best effort */ }
            if (tooLarge) return new Response(null, { status: 413 });
            return Response.redirect(launch + 'failed', 303);
          } finally { receivingShare = false; }
        })(),
      );
      return;
    }
    return;
  }
  if (req.method !== 'GET') return;

  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  const isPublicPwaIcon = url.pathname.startsWith('/api/system/pwa-icon/');
  if (url.pathname.startsWith('/api/') && !isPublicPwaIcon) return;

  const keepAlive = (promise) => {
    const settled = promise.catch(() => {});
    if (typeof event.waitUntil === 'function') {
      event.waitUntil(settled);
    }
  };

  // Network-first for HTML navigation; never cache private /s/<token> share URLs as cache keys
  if (req.mode === 'navigate') {
    const isPublicShareNav = url.pathname.startsWith('/s/');
    event.respondWith(
      fetch(req)
        .then((res) => {
          if (res.ok && res.status === 200 && isHtml(res) && !isPublicShareNav) {
            keepAlive(writeShell('/', res));
          }
          return res;
        })
        .catch(async () => {
          const cached = isPublicShareNav ? null : await readShell('/');
          if (cached) return cached;
          return new Response('当前处于离线状态，无法连接到「Lumina 相册」服务端。', {
            status: 503,
            headers: { 'Content-Type': 'text/plain; charset=utf-8' },
          });
        }),
    );
    return;
  }

  // Fingerprinted Vite build assets are immutable -> cache-first with bounded cache size
  if (url.pathname.startsWith('/assets/')) {
    event.respondWith(
      readShell(req).then(async (cached) => {
        // Previous builds could accidentally cache the app HTML for a missing script.
        if (cached && !isHtml(cached)) return cached;
        let res;
        try {
          res = await fetch(req);
        } catch {
          return new Response('', { status: 503 });
        }
        if (res.status === 200 && !isHtml(res)) {
          keepAlive(writeShell(req, res, true));
        }
        return res;
      }),
    );
    return;
  }

  if (
    url.pathname === '/icon.svg' ||
    url.pathname === '/manifest.webmanifest' ||
    isPublicPwaIcon
  ) {
    event.respondWith(
      readShell(req).then((cached) => {
        const fetched = fetch(req)
          .then((res) => {
            if (res.status === 200 && !isHtml(res)) {
              keepAlive(writeShell(req, res));
            }
            return res;
          })
          .catch(() => cached || new Response('', { status: 404 }));
        if (cached) {
          keepAlive(fetched);
          return cached;
        }
        return fetched;
      }),
    );
  }
});
