/* HIROtalk Service Worker v2.1.0 - Cache Management, Background Push & App Badge */
const CACHE_NAME = 'hirotalk-cache-v2.1.0';
const STATIC_ASSETS = [
  './',
  './index.html',
  './manifest.json',
  './icon.png'
];

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    try {
      const cache = await caches.open(CACHE_NAME);
      await cache.addAll(STATIC_ASSETS);
    } catch (e) {}
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    try {
      const keys = await caches.keys();
      await Promise.all(
        keys.filter(k => k !== CACHE_NAME).map(k => caches.delete(k))
      );
    } catch (e) {}
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  event.respondWith((async () => {
    try {
      const netRes = await fetch(req);
      if (netRes && netRes.ok) {
        const cache = await caches.open(CACHE_NAME);
        cache.put(req, netRes.clone()).catch(() => {});
      }
      return netRes;
    } catch (e) {
      const cached = await caches.match(req);
      if (cached) return cached;
      if (req.mode === 'navigate') {
        const fallback = await caches.match('./index.html');
        if (fallback) return fallback;
      }
      throw e;
    }
  })());
});

self.addEventListener('push', (event) => {
  let data = {
    title: 'HIROtalk',
    body: '新しいメッセージが届きました',
    roomId: '',
    tag: 'hirotalk-msg',
    urgent: false,
    badge: 1
  };
  try {
    if (event.data) {
      const parsed = event.data.json();
      data = { ...data, ...parsed };
    }
  } catch (e) {
    try {
      if (event.data) data.body = event.data.text();
    } catch (_) {}
  }

  const options = {
    body: data.body || '新着通知があります',
    icon: './icon.png',
    badge: './icon.png',
    tag: data.tag || ('hirotalk-' + (data.roomId || 'general')),
    renotify: true,
    requireInteraction: Boolean(data.urgent),
    vibrate: data.urgent ? [300, 120, 300, 120, 400] : [180, 80, 180],
    data: {
      roomId: data.roomId || '',
      url: data.roomId ? ('./?room=' + encodeURIComponent(data.roomId)) : './'
    }
  };

  event.waitUntil((async () => {
    await self.registration.showNotification(data.title || 'HIROtalk', options);
    try {
      if (self.navigator && typeof self.navigator.setAppBadge === 'function') {
        await self.navigator.setAppBadge(Math.max(1, Number(data.badge || 1)));
      }
    } catch (e) {}
  })());
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const roomId = event.notification.data?.roomId || '';
  const targetUrl = new URL(
    roomId ? ('./?room=' + encodeURIComponent(roomId)) : './',
    self.location.origin + self.location.pathname.replace(/[^/]*$/, '')
  ).href;

  event.waitUntil((async () => {
    const allClients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const client of allClients) {
      if (client.url.startsWith(self.location.origin)) {
        try {
          await client.focus();
          if (roomId) client.postMessage({ type: 'OPEN_ROOM', roomId });
          return;
        } catch (e) {}
      }
    }
    if (self.clients.openWindow) {
      return self.clients.openWindow(targetUrl);
    }
  })());
});
