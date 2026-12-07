// ==========================================
// SERVICE WORKER — Viajes Perdomo ADMIN
// Versión: v3
// Alineado con admin.html servido en /admin.html
// ==========================================
const CACHE_NAME = 'vp-admin-cache-v3';
const SHELL = ['/admin.html', '/manifest-admin.webmanifest'];

self.addEventListener('install', (e) => {
  self.skipWaiting();
  e.waitUntil(
    caches.open(CACHE_NAME).then(c =>
      Promise.allSettled(SHELL.map(url => c.add(url)))
    ).catch(() => {})
  );
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys().then(keys =>
      Promise.all(
        keys
          .filter(k => k.startsWith('vp-admin-cache-') && k !== CACHE_NAME)
          .map(k => caches.delete(k))
      )
    )
  );
  self.clients.claim();
});

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET') return;

  // API y HTML: Network-First (datos frescos)
  if (
    url.pathname.startsWith('/api/') ||
    url.pathname.endsWith('.html') ||
    url.pathname === '/' ||
    url.pathname === '/admin'
  ) {
    e.respondWith(
      fetch(e.request)
        .then(res => {
          if (res.ok) {
            const clone = res.clone();
            caches.open(CACHE_NAME).then(c => c.put(e.request, clone)).catch(() => {});
          }
          return res;
        })
        .catch(() =>
          caches.match(e.request).then(cached =>
            cached || (e.request.mode === 'navigate' ? caches.match('/admin.html') : Response.error())
          )
        )
    );
    return;
  }

  // Estáticos: Cache-First
  e.respondWith(
    caches.match(e.request).then(cached => {
      if (cached) return cached;
      return fetch(e.request).then(res => {
        if (res.ok && url.origin === location.origin) {
          const clone = res.clone();
          caches.open(CACHE_NAME).then(c => c.put(e.request, clone)).catch(() => {});
        }
        return res;
      }).catch(() => cached || Response.error());
    })
  );
});

// ==========================================
// PUSH
// ==========================================
self.addEventListener('push', (event) => {
  let data = {};
  if (event.data) {
    try {
      data = event.data.json();
    } catch (e) {
      data = { title: 'Viajes Perdomo Admin', body: event.data.text() };
    }
  }

  const titulo = data.title || 'Viajes Perdomo Admin';

  const opciones = {
    body: data.body || 'Tienes una nueva notificación.',
    icon: data.icon || '/icon-admin-192.png',
    badge: data.badge || '/badge-72.png',
    tag: data.tag || ('vp-admin-notif-' + Date.now()),
    renotify: true,
    data: {
      url: data.url || '/admin.html',
      timestamp: Date.now()
    },
    vibrate: [200, 100, 200],
    requireInteraction: false,
    actions: data.actions || []
  };

  event.waitUntil(self.registration.showNotification(titulo, opciones));
});

// ==========================================
// CLICK EN NOTIFICACIÓN
// ==========================================
self.addEventListener('notificationclick', (event) => {
  event.notification.close();

  let urlDestino = event.notification.data && event.notification.data.url
    ? event.notification.data.url
    : '/admin.html';

  event.waitUntil(
    clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clientList) => {
      for (const client of clientList) {
        if ('focus' in client) {
          client.focus();
          if ('navigate' in client) {
            return client.navigate(urlDestino).catch(() => clients.openWindow(urlDestino));
          }
          return clients.openWindow(urlDestino);
        }
      }
      if (clients.openWindow) {
        return clients.openWindow(urlDestino);
      }
    })
  );
});

// ==========================================
// RE-SUSCRIPCIÓN AUTOMÁTICA
// ==========================================
self.addEventListener('pushsubscriptionchange', (event) => {
  event.waitUntil((async () => {
    try {
      const oldSub = event.oldSubscription;
      const opciones = (oldSub && oldSub.options) || { userVisibleOnly: true };

      const nuevaSub = await self.registration.pushManager.subscribe(opciones);

      // Token desde IndexedDB (lo guarda admin.js con clave 'token' en 'vp-auth')
      let token = null;
      try {
        token = await new Promise((resolve) => {
          const req = indexedDB.open('vp-auth', 1);
          req.onupgradeneeded = () => { try { req.result.createObjectStore('kv'); } catch {} };
          req.onsuccess = () => {
            try {
              const db = req.result;
              if (!db.objectStoreNames.contains('kv')) return resolve(null);
              const tx = db.transaction('kv', 'readonly');
              const get = tx.objectStore('kv').get('token');
              get.onsuccess = () => resolve(get.result || null);
              get.onerror = () => resolve(null);
            } catch { resolve(null); }
          };
          req.onerror = () => resolve(null);
        });
      } catch { token = null; }

      const headers = { 'Content-Type': 'application/json' };
      if (token) headers['Authorization'] = `Bearer ${token}`;

      await fetch('/api/push/resubscribe', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          subscription: nuevaSub.toJSON(),
          oldEndpoint: oldSub ? oldSub.endpoint : null,
          token: token || undefined
        })
      });
    } catch (err) {
      console.warn('[SW-ADMIN] pushsubscriptionchange falló:', err);
    }
  })());
});

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') self.skipWaiting();
});
