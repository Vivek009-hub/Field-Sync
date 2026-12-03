const CACHE_NAME = 'fieldsync-app-shell-v1';
const APP_SHELL_URLS = ['/', '/index.html', '/manifest.json', '/icon.svg'];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then(async (cache) => {
        await cache.addAll(APP_SHELL_URLS);
        try {
          const htmlRes = await fetch('/index.html', { cache: 'no-store' });
          if (htmlRes.ok) {
            const html = await htmlRes.text();
            await cache.put(
              '/index.html',
              new Response(html, {
                headers: { 'Content-Type': 'text/html; charset=utf-8' },
              })
            );
            const assetMatches = [
              ...html.matchAll(/(?:src|href)=["'](\/assets\/[^"']+)["']/g),
            ];
            const assetUrls = [...new Set(assetMatches.map((m) => m[1]))];
            if (assetUrls.length > 0) {
              await cache.addAll(assetUrls);
            }
          }
        } catch {
          // Best-effort precache of hashed Vite bundle assets
        }
      })
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(keys.filter((key) => key !== CACHE_NAME).map((key) => caches.delete(key)))
      )
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') {
    return;
  }

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) {
    return;
  }

  // SECURITY: Never cache authenticated API responses or health checks
  if (url.pathname.startsWith('/api/')) {
    return;
  }

  // Do not intercept Vite dev server module endpoints
  if (
    url.pathname.startsWith('/@') ||
    url.pathname.startsWith('/src/') ||
    url.pathname.startsWith('/node_modules/')
  ) {
    return;
  }

  // Navigation requests: network-first with cached app-shell fallback
  if (request.mode === 'navigate') {
    event.respondWith(
      fetch(request)
        .then((response) => {
          if (response.ok) {
            const copy = response.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put('/index.html', copy));
          }
          return response;
        })
        .catch(() =>
          caches
            .match('/index.html', { ignoreVary: true })
            .then((cached) => cached || caches.match('/', { ignoreVary: true }))
        )
    );
    return;
  }

  // Static app-shell assets (/assets/*, /manifest.json, /icon.svg): cache-first
  event.respondWith(
    caches.match(request, { ignoreVary: true }).then((cached) => {
      if (cached) {
        return cached;
      }
      return fetch(request).then((response) => {
        if (response.ok && (url.pathname.startsWith('/assets/') || APP_SHELL_URLS.includes(url.pathname))) {
          const copy = response.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(request, copy));
        }
        return response;
      });
    })
  );
});
