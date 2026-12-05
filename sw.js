// StudyNotes service worker: menampilkan notifikasi chat walau aplikasi ditutup.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));

self.addEventListener('push', (event) => {
  let data = {};
  try { data = event.data ? event.data.json() : {}; } catch (e) { data = { body: event.data ? event.data.text() : '' }; }
  event.waitUntil((async () => {
    const list = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    // Aplikasi sedang terbuka dan aktif: pop-up + bunyi ditangani halaman sendiri
    const focused = list.some((c) => c.focused && c.visibilityState === 'visible');
    if (focused) return;
    await self.registration.showNotification(data.title || 'StudyNotes', {
      body: data.body || 'Ada pesan baru',
      tag: data.tag || 'studynotes',
      renotify: true,
      icon: '/icon-192.png',
      badge: '/icon-192.png',
      vibrate: [180, 80, 180],
      data: { url: data.url || '/', ctx: data.context || '' }
    });
  })());
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const d = event.notification.data || {};
  event.waitUntil((async () => {
    const list = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const c of list) {
      if (new URL(c.url).origin === self.location.origin) {
        await c.focus();
        if (d.ctx) c.postMessage({ type: 'sn-open', ctx: d.ctx });
        return;
      }
    }
    await self.clients.openWindow(d.url || '/');
  })());
});
