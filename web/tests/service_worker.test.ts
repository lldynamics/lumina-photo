import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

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
