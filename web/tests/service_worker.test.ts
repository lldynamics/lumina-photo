import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

test('activation and reads only use Lumina shell caches, even if other apps share this origin', async () => {
  const worker = fs.readFileSync(new URL('../public/sw.js', import.meta.url), 'utf8');
  const origin = 'https://lumina.test';
  const shell = worker.match(/const CACHE_NAME = '([^']+)'/)![1];
  const listeners = new Map<string, (event: unknown) => void>();
  const removed: string[] = [];
  let claimed = false;
  let unavailable = false;
  runInNewContext(worker, {
    self: {
      location: { origin }, clients: { claim: async () => { claimed = true; } },
      addEventListener: (name: string, cb: (event: unknown) => void) => listeners.set(name, cb),
    },
    URL, Response,
    caches: {
      keys: async () => ['lumina-shell-v1', 'lumina-share-target-v1', 'other-app', 'lumina-shell-v1-extra', shell],
      delete: async (name: string) => { removed.push(name); },
      match: async (_request: Request | string, options?: CacheQueryOptions & { cacheName?: string }) => {
        if (unavailable) throw new Error('cache unavailable');
        return new Response(options?.cacheName === shell ? 'Lumina' : 'another app');
      },
      open: async () => ({ put: async () => {}, keys: async () => [] }),
    },
    fetch: async (request: Request) => {
      if (request.mode === 'navigate') throw new Error('offline');
      return new Response('network');
    },
  });
  const activation = Promise.withResolvers<void>();
  listeners.get('activate')!({ waitUntil: activation.resolve });
  await activation.promise;
  assert.equal(claimed, true);
  assert.deepEqual(removed, ['lumina-shell-v1']);
  const load = async (pathname: string, mode = 'cors') => {
    const response = Promise.withResolvers<Response>();
    listeners.get('fetch')!({ request: { url: origin + pathname, mode, method: 'GET' }, respondWith: response.resolve });
    return response.promise;
  };
  assert.equal(await (await load('/', 'navigate')).text(), 'Lumina');
  assert.equal(await (await load('/assets/current.js')).text(), 'Lumina');
  assert.equal(await (await load('/manifest.webmanifest')).text(), 'Lumina');
  unavailable = true;
  assert.equal(await (await load('/assets/current.js')).text(), 'network');
  assert.equal((await load('/', 'navigate')).status, 503);
});

test('a failed system share redirects to a clear retry state and removes only its own partial upload', async () => {
  const worker = fs.readFileSync(new URL('../public/sw.js', import.meta.url), 'utf8');
  const origin = 'https://lumina.test';
  const listeners = new Map<string, (event: unknown) => void>();
  const removed: string[] = [];
  const opened: string[] = [];
  const context = {
    self: { location: { origin }, addEventListener: (name: string, cb: (event: unknown) => void) => listeners.set(name, cb) },
    URL, Response, ReadableStream, crypto,
  };
  const share = async () => {
    const form = new FormData();
    form.append('media', new File(['still'], 'photo.jpg'));
    form.append('media', new File(['motion'], 'photo.mov'));
    const result = Promise.withResolvers<Response>();
    listeners.get('fetch')!({
      request: new Request(origin + '/?action=share-target', { method: 'POST', body: form }),
      respondWith: result.resolve,
    });
    const response = await result.promise;
    assert.equal(response.status, 303);
    assert.equal(new URL(response.headers.get('Location')!).searchParams.get('handoff'), 'failed');
  };
  runInNewContext(worker, {
    ...context,
    caches: {
      keys: async () => ['other-app', 'lumina-share-target-v1'],
      open: async (name: string) => {
        opened.push(name);
        return { put: async (key: string) => { if (key.endsWith('/1')) throw new Error('quota exceeded'); } };
      },
      delete: async (key: string) => { removed.push(key); },
    },
  });
  await share();
  assert.equal(opened.length, 1);
  assert.match(opened[0], /^lumina-share-target-v1-\d{13}-/);
  assert.deepEqual(removed, opened);
  runInNewContext(worker, context);
  await share();
});

test('the service worker recovers from HTML cached at a Vite script URL', async () => {
  const worker = fs.readFileSync(new URL('../public/sw.js', import.meta.url), 'utf8');
  const origin = 'https://lumina.test';
  const request = new Request(`${origin}/assets/index-current.js`);
  const assetHtml = () => new Response('<html>Previous index</html>', { headers: { 'Content-Type': 'text/html' } });
  const assetJs = () => new Response("console.log('current');", { headers: { 'Content-Type': 'text/javascript' } });
  const listeners = new Map<string, (event: unknown) => void>();
  let cached = assetHtml();
  let fetched = assetJs();
  let fetches = 0;
  let cachedWrites = 0;
  runInNewContext(worker, {
    self: { location: { origin }, addEventListener: (name: string, cb: (event: unknown) => void) => listeners.set(name, cb) },
    URL,
    caches: {
      match: async () => cached.clone(),
      open: async () => ({
        put: async (_request: Request, response: Response) => { cached = response; cachedWrites++; },
        keys: async () => [],
      }),
    },
    fetch: async () => { fetches++; return fetched.clone(); },
  });

  function requestAsset() {
    const result = Promise.withResolvers<Response>();
    listeners.get('fetch')!({ request, respondWith: result.resolve });
    return result.promise;
  }

  assert.equal(await (await requestAsset()).text(), "console.log('current');");
  assert.equal(cachedWrites, 1);
  assert.equal(await (await requestAsset()).text(), "console.log('current');");
  assert.equal(fetches, 1);

  cached = assetHtml();
  fetched = assetHtml();
  await requestAsset();
  assert.equal(cachedWrites, 1);
});

test('system shares reject foreign origins and oversized bodies before staging', async () => {
  const worker = fs.readFileSync(new URL('../public/sw.js', import.meta.url), 'utf8');
  const origin = 'https://lumina.test';
  const listeners = new Map<string, (event: unknown) => void>();
  runInNewContext(worker, {
    self: { location: {origin}, addEventListener: (name: string, cb: (event: unknown) => void) => listeners.set(name, cb) },
    URL, Response, ReadableStream, TransformStream, crypto,
    caches: { keys:async () => [],open:async () => ({put:async () => {}}) },
  });
  async function share(from: string | null, count: number, size?: number) {
    const form = new FormData();
    for (let i=0;i<count;i++) form.append('media',new File(['x'],'x.jpg'));
    const headers = new Headers();
    if (from) headers.set('origin',from);
    if (size) headers.set('content-length',String(size));
    const result = Promise.withResolvers<Response>();
    listeners.get('fetch')!({request:new Request(origin+'/?action=share-target',{method:'POST',body:form,headers}),respondWith:result.resolve});
    return result.promise;
  }
  assert.equal((await share('https://other.test',1)).status,403);
  const oversized = await share(origin,101);
  assert.equal(oversized.status,413);
  assert.match(oversized.headers.get('content-type')!, /text\/html; charset=utf-8/);
  assert.equal(oversized.headers.get('cache-control'), 'no-store');
  const page = await oversized.text();
  assert.match(page, /100 个文件.*64 MiB.*分批/);
  assert.ok(page.includes('href="/?action=import"'));
  assert.ok(!page.includes('x.jpg'));
  assert.equal((await share(origin,1,1024**3)).status,413);
  assert.equal((await share(origin,1,66 * 1024**2)).status,413);
  assert.equal((await share('null',1)).status,403);
  for (const from of [null,origin]) {
    const res = await share(from,1);
    assert.equal(res.status,303);
    assert.match(res.headers.get('location')!,/handoff=\d{13}-/);
  }
});

test('share target cancels an oversized stream without Content-Length or TransformStream', async t => {
  const worker = fs.readFileSync(new URL('../public/sw.js', import.meta.url), 'utf8');
  const origin = 'https://lumina.test';
  const listeners = new Map<string, (event: unknown) => void>();
  const open = t.mock.fn();
  runInNewContext(worker, {
    self: { location: { origin }, addEventListener: (name: string, cb: (event: unknown) => void) => listeners.set(name, cb) },
    URL, Response, ReadableStream, crypto,
    caches: { keys: async () => [], open },
  });
  const cancel = t.mock.fn();
  const request = {
    method: 'POST', url: origin + '/?action=share-target',
    headers: new Headers({ 'content-type': 'multipart/form-data; boundary=example' }),
    body: new ReadableStream({ start(controller) { controller.enqueue(new Uint8Array(66 * 1024 ** 2)); }, cancel }),
  };
  const result = Promise.withResolvers<Response>();
  listeners.get('fetch')!({ request, respondWith: result.resolve });
  assert.equal((await result.promise).status, 413);
  assert.equal(cancel.mock.callCount(), 1);
  assert.equal(open.mock.callCount(), 0);
});

test('system share handoffs serialize staging, expire old batches and stop after three active batches', async () => {
  const worker = fs.readFileSync(new URL('../public/sw.js', import.meta.url), 'utf8');
  const origin = 'https://lumina.test';
  const listeners = new Map<string, (event: unknown) => void>();
  const prefix = 'lumina-share-target-v1-';
  const expired = prefix + (Date.now() - 3700_000) + '-' + crypto.randomUUID();
  const keys = new Set([expired, 'another-cache']);
  runInNewContext(worker, {
    self: { location: { origin }, addEventListener: (name: string, cb: (event: unknown) => void) => listeners.set(name, cb) },
    URL, Response, ReadableStream, crypto,
    caches: {
      keys: async () => Array.from(keys),
      delete: async (name: string) => keys.delete(name),
      open: async (name: string) => { keys.add(name); return {put:async () => {}}; },
    },
  });
  const share = () => {
    const form = new FormData();
    form.append('media',new File(['x'],'x.jpg'));
    const result = Promise.withResolvers<Response>();
    const request = new Request(origin+'/?action=share-target',{method:'POST',body:form});
    listeners.get('fetch')!({request,respondWith:result.resolve});
    return result.promise;
  };
  const first = share();
  const busy = await share();
  assert.equal(busy.status,429);
  assert.match(await busy.text(), /前一批分享.*重新分享这一批/);
  assert.equal((await first).status,303);
  assert.ok(!keys.has(expired) && keys.has('another-cache'));
  for (let i=0; i<2; i++) assert.equal((await share()).status,303);
  assert.equal((await share()).status,429);
  assert.equal(Array.from(keys).filter(key => key.startsWith(prefix)).length,3);
});
