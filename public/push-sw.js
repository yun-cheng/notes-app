// Due-date reminders and shared-vault chat notifications, pushed by the server (server/reminders.ts, server/chatNotify.ts)
// and shown even while the app is closed. Loaded into the service worker that vite-plugin-pwa builds (`workbox.importScripts`).

function safeUrl(raw) {
  try {
    const resolved = new URL(typeof raw === 'string' && raw ? raw : '/', self.location.origin);
    return resolved.origin === self.location.origin ? resolved : new URL('/', self.location.origin);
  } catch {
    return new URL('/', self.location.origin);
  }
}

self.addEventListener('push', (event) => {
  let data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch {
    data = { title: event.data ? event.data.text() : 'Notification' };
  }
  const wanted = safeUrl(data.url);
  const targetUrl = wanted.pathname + wanted.search + wanted.hash;
  const isChat = typeof data.tag === 'string' && data.tag.startsWith('chat:');
  event.waitUntil(
    (async () => {
      // No banner for a space already open and focused on screen. A push must still show a notification, or Chrome
      // shows its own "updated in the background" one instead: a silent one is shown and closed at once.
      if (isChat) {
        const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
        const focusedHere = windows.some((w) => {
          if (!w.focused) return false;
          const u = new URL(w.url);
          return u.origin === wanted.origin && u.pathname === wanted.pathname && u.searchParams.get('vault') === wanted.searchParams.get('vault');
        });
        if (focusedHere) {
          const quiet = `${data.tag}:seen`;
          await self.registration.showNotification(data.title || 'Notes', { body: data.body || '', tag: quiet, silent: true, data: { url: targetUrl } });
          for (const n of await self.registration.getNotifications({ tag: quiet })) n.close();
          return;
        }
      }
      await self.registration.showNotification(data.title || 'Notes', {
        body: data.body || '',
        tag: data.tag,
        renotify: !!data.tag,
        icon: '/pwa-192x192.png',
        badge: '/pwa-64x64.png',
        data: { url: targetUrl },
      });
    })(),
  );
});

// A press on a notification opens the entry or vault: in a window of the app that's already open, or a new one.
self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const url = safeUrl(event.notification.data?.url).href;
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((windows) => {
      const open = windows.find((w) => new URL(w.url).origin === self.location.origin);
      if (open) return open.focus().then((w) => w.navigate(url));
      return self.clients.openWindow(url);
    }),
  );
});
