const CACHE_NAME = 'mansour-pos-v12';
const APP_SHELL = ['./', './index.html', './sync.js', './manifest.webmanifest', './icon-192.png', './icon-512.png',
  // خط الواجهة: بيتحفظ مع التطبيق عشان يفضل شكله ثابت من غير إنترنت
  './cairo-arabic.woff2', './cairo-latin.woff2'];
// مكتبة المزامنة بتتحفظ بعد أول فتح عشان البرنامج يفضل شغال من غير إنترنت
const SDK_CACHE = 'mansour-sdk-v1';
const SDK_PREFIX = 'https://www.gstatic.com/firebasejs/';

self.addEventListener('install', event => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE_NAME);
    // Cache each file on its own: one missing file must not break offline mode for the whole app.
    await Promise.all(APP_SHELL.map(url => cache.add(url).catch(() => {})));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter(key => key !== CACHE_NAME && key !== SDK_CACHE).map(key => caches.delete(key)));
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', event => {
  const request = event.request;
  if (request.method !== 'GET') return;
  if (new URL(request.url).origin !== self.location.origin) return;

  // The app page: network first so a new version is picked up, cache as the offline fallback.
  if (request.mode === 'navigate') {
    event.respondWith((async () => {
      try {
        const response = await fetch(request);
        if (response && response.ok) {
          const copy = response.clone();
          caches.open(CACHE_NAME).then(cache => cache.put('./index.html', copy)).catch(() => {});
        }
        return response;
      } catch (err) {
        return (await caches.match('./index.html')) || (await caches.match('./')) || Response.error();
      }
    })());
    return;
  }

  // مكتبة فايربيز: من الكاش الأول، وبعد كده من الشبكة
  if (request.url.indexOf(SDK_PREFIX) === 0) {
    event.respondWith((async () => {
      const sdkCache = await caches.open(SDK_CACHE);
      const cached = await sdkCache.match(request);
      if (cached) return cached;
      try {
        const response = await fetch(request);
        if (response && (response.ok || response.type === 'opaque')) {
          sdkCache.put(request, response.clone()).catch(() => {});
        }
        return response;
      } catch (err) {
        return Response.error();
      }
    })());
    return;
  }

  // Everything else: cache first, then network.
  event.respondWith((async () => {
    const cached = await caches.match(request);
    if (cached) return cached;
    try {
      const response = await fetch(request);
      if (response && response.ok) {
        const copy = response.clone();
        caches.open(CACHE_NAME).then(cache => cache.put(request, copy)).catch(() => {});
      }
      return response;
    } catch (err) {
      return Response.error();
    }
  })());
});
