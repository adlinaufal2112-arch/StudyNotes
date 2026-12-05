// StudyNotes service worker: menampilkan notifikasi (chat, pesanan, pencairan, dll) walau aplikasi ditutup.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));

self.addEventListener('push', (event) => {
  let data = {};
  try { data = event.data ? event.data.json() : {}; } catch (e) { data = { body: event.data ? event.data.text() : '' }; }
  event.waitUntil((async () => {
    const list = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    // Aplikasi sedang terbuka dan aktif.
    const focused = list.filter((c) => c.focused && c.visibilityState === 'visible');
    if (focused.length) {
      // Chat: pop-up + bunyi sudah ditangani halaman sendiri. Kejadian lain (pesanan, pencairan, dll):
      // teruskan ke halaman supaya tampil sebagai pop-up di dalam aplikasi.
      if (data.kind === 'event') {
        focused.forEach((c) => c.postMessage({ type: 'sn-push', title: data.title || 'StudyNotes', body: data.body || '', ctx: data.context || '' }));
      }
      return;
    }
    await self.registration.showNotification(data.title || 'StudyNotes', {
      body: data.body || 'Ada pemberitahuan baru',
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
