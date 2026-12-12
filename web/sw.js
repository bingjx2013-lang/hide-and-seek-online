/* 躲猫猫 · Service Worker
 * 策略：页面和代码走「网络优先」，只有断网时才用缓存 —— 这样每次发版刷新一下就生效，
 * 不会出现「明明更新了却还是旧界面」。
 */
const CACHE = 'hide-seek-v9-world-eternal';
const ASSETS = [
  './',
  './index.html',
  './css/style.css',
  './js/app.js',
  './js/map.js',
  './js/net.js',
  './js/feedback.js',
  './js/voice.js',
  './vendor/leaflet.js',
  './vendor/leaflet.css',
  './manifest.webmanifest',
  './icons/icon-192.png',
  './icons/icon-512.png',
];

self.addEventListener('install', (e) => {
  e.waitUntil(
    caches.open(CACHE).then((c) => c.addAll(ASSETS).catch(() => {})).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('message', (e) => {
  if (e.data === 'SKIP_WAITING') self.skipWaiting();
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);

  // 联机接口、语音信令不缓存
  if (url.pathname.startsWith('/api/') || url.pathname === '/ws' || url.pathname.startsWith('/download/')) return;

  if (req.mode === 'navigate') {
    e.respondWith(
      fetch(req, { cache: 'no-store' })
        .then(async (res) => {
          try {
            const ct = res.headers.get('content-type') || '';
            if (!ct.includes('text/html')) return res;
            let text = await res.text();
            // 自动挂上更新补丁脚本（老页面不用改 index.html 也能拿到新按钮逻辑）
            if (!text.includes('update2.js')) {
              text = text.replace('</body>', '<script src="./js/update2.js"></script></body>');
            }
            if (!text.includes('world2.js')) {
              text = text.replace('</body>', '<script src="./js/world2.js"></script></body>');
            }
            return new Response(text, {
              status: res.status,
              headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' },
            });
          } catch (err) {
            return res;
          }
        })
        .catch(() => caches.match('./index.html').then((r) => r || Response.error()))
    );
    return;
  }

  // 静态资源：网络优先（拿最新），断网才用缓存
  e.respondWith(
    fetch(req, { cache: 'no-store' })
      .then((res) => {
        if (res && res.status === 200) {
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put(req, copy)).catch(() => {});
        }
        return res;
      })
      .catch(() => caches.match(req).then((r) => r || Response.error()))
  );
});
