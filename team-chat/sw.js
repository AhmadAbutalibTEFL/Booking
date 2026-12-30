/* Team Room service worker.
   Caches only the app shell so the room opens fast and shows a clear offline notice.
   Chat data is never cached: every /api/team-chat request goes straight to the network. */
const VERSION = 'team-room-v2';
const SHELL = ['/team-chat/', '/team-chat/chat.js', '/team-chat/chat.css', '/team-chat/qr.js',
  '/team-chat/manifest.webmanifest', '/icons/icon-192.png', '/icons/icon-512.png'];

self.addEventListener('install', event => {
  event.waitUntil(caches.open(VERSION).then(cache => cache.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    for (const key of await caches.keys()) if (key.startsWith('team-room-') && key !== VERSION) await caches.delete(key);
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', event => {
  const request = event.request;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith('/api/')) return;
  if (request.mode === 'navigate') {
    event.respondWith(fetch(request).catch(() => caches.match('/team-chat/')));
    return;
  }
  if (url.pathname.startsWith('/team-chat/') || url.pathname.startsWith('/icons/')) {
    // Network first: a cached page shell must never outlive the build it belongs to.
    event.respondWith(fetch(request).then(response => {
      if (response.ok) caches.open(VERSION).then(cache => cache.put(request, response.clone()));
      return response;
    }).catch(() => caches.match(request)));
  }
});

self.addEventListener('push', event => {
  let data = {};
  try { data = event.data ? event.data.json() : {}; } catch {}
  event.waitUntil(self.registration.showNotification(data.title || 'Team Room', {
    body: data.body || 'New message',
    icon: '/icons/icon-192.png',
    badge: '/icons/icon-192.png',
    tag: `team-room-${data.group || 0}`,
    data: { url: data.url || '/team-chat/' }
  }));
});

self.addEventListener('notificationclick', event => {
  event.notification.close();
  const url = event.notification.data?.url || '/team-chat/';
  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const client of windows) { if (client.url.includes('/team-chat')) { await client.focus(); return; } }
    await self.clients.openWindow(url);
  })());
});
