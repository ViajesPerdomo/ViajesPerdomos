// ==========================================
// SERVICE WORKER — Viajes Perdomo
// Versión: v8 (Web Push + pushsubscriptionchange + click robusto)
// ==========================================
const CACHE_NAME = 'vp-cache-v8';
const SHELL = ['/', '/index.html', '/cliente.html', '/manifest.webmanifest'];

self.addEventListener('install', (e) => {
  self.skipWaiting();
  // 🩹 allSettled: si un recurso falla, no rompe todo el precache
  e.waitUntil(
    caches.open(CACHE_NAME).then(c =>
      Promise.allSettled(SHELL.map(url => c.add(url)))
    ).catch(() => {})
  );
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys().then(keys =>
      Promise.all(keys.filter(k => k !== CACHE_NAME).map(k => caches.delete(k)))
    )
  );
  self.clients.claim();
});

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET') return;

  // Estrategia Network-First para API y HTML (siempre datos frescos)
  if (url.pathname.startsWith('/api/') || url.pathname === '/' || url.pathname.endsWith('.html')) {
    e.respondWith(
      fetch(e.request)
        .then(res => {
          if (res.ok) {
            const clone = res.clone();
            caches.open(CACHE_NAME).then(c => c.put(e.request, clone)).catch(() => {});
          }
          return res;
        })
        .catch(() => caches.match(e.request).then(cached => cached || (e.request.mode === 'navigate' ? caches.match('/index.html') : Response.error())))
    );
    return;
  }

  // Estrategia Cache-First para estáticos (imágenes, css, js)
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

// ✅ RECIBIR NOTIFICACIÓN
self.addEventListener('push', (event) => {
  let data = {};
  if (event.data) {
    try {
      data = event.data.json();
    } catch (e) {
      data = { title: 'Viajes Perdomo', body: event.data.text() };
    }
  }

  const titulo = data.title || 'Viajes Perdomo';

  const opciones = {
    body: data.body || 'Tienes una nueva notificación.',
    icon: data.icon || '/icon-192.png',
    badge: data.badge || '/badge-72.png',
    // 🩹 Si el servidor envía tag, se respeta (permite agrupar); si no, único.
    tag: data.tag || ('vp-notif-' + Date.now()),
    renotify: true,
    data: {
      url: data.url || '/cliente.html',
      timestamp: Date.now()
    },
    vibrate: [200, 100, 200],
    requireInteraction: false,
    actions: data.actions || []
  };

  event.waitUntil(self.registration.showNotification(titulo, opciones));
});

// ✅ CLIC EN NOTIFICACIÓN (Redirección inteligente y robusta)
self.addEventListener('notificationclick', (event) => {
  event.notification.close();

  let urlDestino = event.notification.data && event.notification.data.url
    ? event.notification.data.url
    : '/cliente.html';

  event.waitUntil(
    clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clientList) => {
      // 1. Si ya hay una ventana de la PWA abierta, enfocarla y navegar
      for (const client of clientList) {
        if ('focus' in client) {
          client.focus();
          if ('navigate' in client) {
            // 🩹 catch por si navigate rechaza (cross-origin, standalone, etc.)
            return client.navigate(urlDestino).catch(() => clients.openWindow(urlDestino));
          }
          return clients.openWindow(urlDestino);
        }
      }
      // 2. Si no hay ventana abierta, abrir una nueva
      if (clients.openWindow) {
        return clients.openWindow(urlDestino);
      }
    })
  );
});

self.addEventListener('notificationclose', (event) => {
  // Opcional: Telemetría de notificaciones ignoradas
});

// 🩹 PATCH: re-suscripción automática cuando el navegador rota la suscripción.
// El SW no tiene acceso al token de sesión; lo intentamos recuperar de IndexedDB
// (si el frontend lo guarda ahí) o de una cookie. Si no hay token, enviamos la
// nueva suscripción como "huérfana" para que el servidor no la pierda.
self.addEventListener('pushsubscriptionchange', (event) => {
  event.waitUntil((async () => {
    try {
      const oldSub = event.oldSubscription;
      const opciones = (oldSub && oldSub.options) || { userVisibleOnly: true };

      const nuevaSub = await self.registration.pushManager.subscribe(opciones);

      // Intentamos recuperar token de IndexedDB (si el frontend lo guardó con clave 'vp_token')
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
      // Silencioso: si falla, el servidor limpiará el endpoint muerto en el próximo envío
      console.warn('[SW] pushsubscriptionchange falló:', err);
    }
  })());
});

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') self.skipWaiting();
});
