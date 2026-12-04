// ==========================================
// SERVICE WORKER — Viajes Perdomo
// Versión: v6 (Web Push con iconos y redirección mejorada)
// ==========================================
const CACHE_NAME = 'vp-cache-v6';
const SHELL = ['/', '/index.html', '/cliente.html', '/manifest.webmanifest'];

self.addEventListener('install', (e) => {
  self.skipWaiting();
  e.waitUntil(
    caches.open(CACHE_NAME)
      .then(c => c.addAll(SHELL))
      .catch(() => {})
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
      // Fallback si el push es texto plano
      data = { title: 'Viajes Perdomo', body: event.data.text() }; 
    }
  }

  const titulo = data.title || 'Viajes Perdomo';
  
  const opciones = {
    body: data.body || 'Tienes una nueva notificación.',
    // Si el backend no manda icono, usamos el logo de Viajes Perdomo
    icon: data.icon || '/icon-192.png', 
    badge: data.badge || '/badge-72.png',
    tag: data.tag || 'vp-notif', // Agrupa notificaciones para no llenar la pantalla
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

// ✅ CLIC EN NOTIFICACIÓN (Redirección inteligente mejorada)
self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  
  // Aseguramos que siempre haya una URL válida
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
            return client.navigate(urlDestino);
          }
          // Si el cliente no soporta navigate, abrimos ventana nueva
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
  // Opcional: Aquí podrías enviar telemetría de cuántas notificaciones se ignoran
});

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') self.skipWaiting();
});
