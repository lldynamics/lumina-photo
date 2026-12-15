const CACHE_NAME = 'lumina-shell-v6';
const SHARE_TARGET_CACHE = 'lumina-share-target-v1';
const MAX_ASSET_CACHE_ENTRIES = 80;

function isHtml(response) {
  return response.headers.get('content-type')?.toLowerCase().startsWith('text/html');
}

self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((k) => k !== CACHE_NAME && k !== SHARE_TARGET_CACHE)
            .map((k) => caches.delete(k)),
        ),
      )
      .then(() => self.clients.claim()),
  );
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
          try {
            const formData = await req.formData();
            const shared = formData
              .getAll('media')
              .filter((entry) => entry && typeof entry.arrayBuffer === 'function');
            const cache = await caches.open(SHARE_TARGET_CACHE);
            const existing = await cache.keys();
            await Promise.all(existing.map((k) => cache.delete(k)));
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
          } catch {
            // Fall through to open import modal even if cache handoff fails
          }
          return Response.redirect(`${self.location.origin}/?action=share-target`, 303);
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
    if (typeof event.waitUntil === 'function') {
      event.waitUntil(promise.catch(() => {}));
    }
  };

  // Network-first for HTML navigation; never cache private /s/<token> share URLs as cache keys
  if (req.mode === 'navigate') {
    const isPublicShareNav = url.pathname.startsWith('/s/');
    event.respondWith(
      fetch(req)
        .then((res) => {
          if (res.ok && res.status === 200 && isHtml(res) && !isPublicShareNav) {
            const clone = res.clone();
            keepAlive(caches.open(CACHE_NAME).then((c) => c.put('/', clone)));
          }
          return res;
        })
        .catch(async () => {
          const cached = isPublicShareNav ? null : await caches.match('/');
          if (cached) return cached;
          return new Response('当前处于离线状态，无法连接到「自己用的一个相册」服务端。', {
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
      caches.match(req).then(async (cached) => {
        // Previous builds could accidentally cache the app HTML for a missing script.
        if (cached && !isHtml(cached)) return cached;
        let res;
        try {
          res = await fetch(req);
        } catch {
          return new Response('', { status: 503 });
        }
        if (res.ok && !isHtml(res)) {
          const clone = res.clone();
          keepAlive(
            caches.open(CACHE_NAME).then(async (c) => {
              await c.put(req, clone);
              await pruneAssetCache(c);
            }),
          );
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
      caches.match(req).then((cached) => {
        const fetched = fetch(req)
          .then((res) => {
            if (res.ok && !isHtml(res)) {
              const clone = res.clone();
              keepAlive(caches.open(CACHE_NAME).then((c) => c.put(req, clone)));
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
