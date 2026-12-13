/* HIROtalk Service Worker - Background Push & App Badge */
self.addEventListener('install', (event) => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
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
