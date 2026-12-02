// ==========================================
// SERVICE WORKER — Viajes Perdomo
// Versión: v4 (con Web Push)
// ==========================================
const CACHE_NAME = 'vp-cache-v4';
const SHELL = ['/', '/index.html', '/cliente.html', '/manifest.webmanifest'];

// ==========================================
// INSTALL
// ==========================================
self.addEventListener('install', (e) => {
  self.skipWaiting(); // Toma el control de inmediato
  e.waitUntil(
    caches.open(CACHE_NAME)
      .then(c => c.addAll(SHELL))
      .catch(() => { /* si algún recurso del shell falla, no bloquear la instalación */ })
  );
});

// ==========================================
// ACTIVATE
// ==========================================
self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys().then(keys =>
      Promise.all(
        keys.filter(k => k !== CACHE_NAME).map(k => caches.delete(k))
      )
    )
  );
  self.clients.claim();
});

// ==========================================
// FETCH (igual que antes, con mejoras)
// ==========================================
self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);

  if (e.request.method !== 'GET') return;

  // Network First para APIs y HTML
  if (url.pathname.startsWith('/api/') || url.pathname === '/' || url.pathname.endsWith('.html')) {
    e.respondWith(
      fetch(e.request)
        .then(res => {
          // Solo cachear respuestas exitosas
          if (res.ok) {
            const clone = res.clone();
            caches.open(CACHE_NAME).then(c => c.put(e.request, clone)).catch(() => {});
          }
          return res;
        })
        .catch(() =>
          caches.match(e.request).then(cached => {
            if (cached) return cached;
            // Fallback: si es navegación, devolver index.html cacheado
            if (e.request.mode === 'navigate') {
              return caches.match('/index.html');
            }
            return Response.error();
          })
        )
    );
    return;
  }

  // Cache First para estáticos (imágenes, iconos, CSS, JS)
  e.respondWith(
    caches.match(e.request).then(cached => {
      if (cached) return cached;
      return fetch(e.request)
        .then(res => {
          if (res.ok && url.origin === location.origin) {
            const clone = res.clone();
            caches.open(CACHE_NAME).then(c => c.put(e.request, clone)).catch(() => {});
          }
          return res;
        })
        .catch(() => cached || Response.error());
    })
  );
});

// ==========================================
// ✅ WEB PUSH: RECIBIR NOTIFICACIÓN
// ==========================================
self.addEventListener('push', (event) => {
  let data = {};

  if (event.data) {
    try {
      data = event.data.json();
    } catch (e) {
      // Si no es JSON, usar el texto plano como cuerpo
      data = { title: 'Viajes Perdomo', body: event.data.text() };
    }
  }

  // Valores por defecto si el payload viene incompleto
  const titulo = data.title || 'Viajes Perdomo';
  const opciones = {
    body: data.body || 'Tienes una nueva notificación.',
    icon: data.icon || '/favicon.ico',
    badge: data.badge || '/favicon.ico',
    tag: data.tag || 'vp-notif',           // agrupa notificaciones del mismo tipo
    renotify: true,                         // vibra/suena aunque haya una del mismo tag
    data: {
      url: data.url || '/cliente.html',
      timestamp: Date.now()
    },
    vibrate: [200, 100, 200],               // patrón de vibración (Android)
    requireInteraction: false,              // no dejar la notificación fija
    actions: data.actions || []             // acciones opcionales (botones)
  };

  event.waitUntil(
    self.registration.showNotification(titulo, opciones)
  );
});

// ==========================================
// ✅ WEB PUSH: CLIC EN LA NOTIFICACIÓN
// ==========================================
self.addEventListener('notificationclick', (event) => {
  event.notification.close();

  const urlDestino = event.notification.data?.url || '/cliente.html';

  // Si el usuario pulsó una acción (botón) de la notificación
  if (event.action) {
    // Aquí puedes manejar acciones personalizadas en el futuro
    // Por ahora, solo abrimos la URL
  }

  event.waitUntil(
    clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clientList) => {
      // 1. Si ya hay una ventana de la PWA abierta, enfocarla
      for (const client of clientList) {
        if (client.url.includes('/cliente.html') && 'focus' in client) {
          return client.focus();
        }
      }
      // 2. Si hay cualquier ventana del mismo origen, enfocarla y navegar
      for (const client of clientList) {
        if ('focus' in client) {
          client.focus();
          if ('navigate' in client) {
            return client.navigate(urlDestino);
          }
          return;
        }
      }
      // 3. Si no hay ninguna ventana abierta, abrir una nueva
      if (clients.openWindow) {
        return clients.openWindow(urlDestino);
      }
    })
  );
});

// ==========================================
// ✅ WEB PUSH: NOTIFICACIÓN CERRADA (opcional)
// ==========================================
self.addEventListener('notificationclose', (event) => {
  // Útil si quieres tracking de cuántas notificaciones se descartan
  // Por ahora no hace nada, pero se deja el hook
  console.log('Notificación cerrada:', event.notification.tag);
});

// ==========================================
// ✅ MENSAJE DESDE EL CLIENTE (para forzar update)
// ==========================================
self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') {
    self.skipWaiting();
  }
});
