// Приложение открывается без интернета; новая версия подгружается в фоне и
// начинает работать со следующего запуска.
const CACHE = 'sklad-app-v2';
const FILES = ['./', 'style.css', 'app.js', 'core.js', 'models.js', 'github.js', 'scanner.js', 'manifest.webmanifest',
  'icons.js', 'icon-sm-192.png', 'icon-sm-512.png',
  'fonts/onest-latin.woff2', 'fonts/onest-cyrillic.woff2', 'fonts/onest-cyrillic-ext.woff2', 'fonts/mono-latin.woff2', 'vendor/zxing-reader.js', 'vendor/zxing_reader.wasm'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(FILES.map((f) => new Request(f, { cache: 'reload' })))).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil((async () => {
    for (const k of await caches.keys()) if (k.startsWith('sklad-app-') && k !== CACHE) await caches.delete(k);
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', (e) => {
  if (e.request.method !== 'GET' || new URL(e.request.url).origin !== location.origin) return;
  e.respondWith((async () => {
    const cache = await caches.open(CACHE);
    const hit = await cache.match(e.request, { ignoreSearch: true });
    const fresh = fetch(e.request, { cache: 'no-cache' }).then(async (r) => {
      if (r.ok) await cache.put(e.request, r.clone());
      return r;
    });
    if (!hit) return fresh;
    e.waitUntil(fresh.catch(() => {}));
    return hit;
  })());
});
