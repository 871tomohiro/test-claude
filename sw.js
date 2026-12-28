// オフラインでも起動できるようにする。オンライン時は常に最新版を優先。
const CACHE = 'okure-mirror-v1';
const FILES = ['./', 'style.css', 'app.js', 'pipeline.js', 'recorder.js', 'serve.js', 'clip.js', 'store.js', 'pose.js', 'compare.js', 'manifest.webmanifest', 'icons/icon-192.png', 'icons/icon-512.png'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(FILES)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));
self.addEventListener('fetch', (e) => {
  if (e.request.method !== 'GET' || new URL(e.request.url).origin !== location.origin) return;
  e.respondWith((async () => {
    const cache = await caches.open(CACHE);
    if (e.request.url.includes('/vendor/')) {
      // 姿勢推定の部品は大きく、中身も変わらないので、一度読み込んだら使い回す
      const hit = await cache.match(e.request);
      if (hit) return hit;
    }
    try {
      const res = await fetch(e.request, { cache: 'no-cache' }); // 更新時に新旧のファイルが混ざらないようにする
      if (res.ok) e.waitUntil(cache.put(e.request, res.clone()));
      return res;
    } catch (err) {
      const hit = await cache.match(e.request, { ignoreSearch: true });
      if (hit) return hit;
      throw err;
    }
  })());
});
