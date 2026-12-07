// ==========================================================
// admin.js — Panel Viajes Perdomo
// Versión: Con historial de viajes completados
// ==========================================================

// ---------- Estado global ----------
let GUAGUAS = [];
let GUAGUAS_AGRUPADAS = [];
let RESERVAS = [], CREDENCIALES = [], USUARIOS = [], VALORACIONES = [];
let ORIGENES = [], DESTINOS = [], CHOFERES = [], NOTIFICACIONES = [];
let CURRENT_USER = null, PWA_CONFIG = {}, html5QrCode = null, reservaEscaneadaActual = null;
let audioCtx, audioInterval = null, pollingInterval = null, notifPollingInterval = null;
let fotoGuaguaBase64 = null;

let NOTIFS_VISTAS = new Set();

const ULTIMO_BUENO = {
  guaguas: [], reservas: [], credenciales: [], usuarios: [], valoraciones: [],
  origenes: [], destinos: [], choferes: [], notificaciones: [], config: {}
};

const $ = (s) => document.querySelector(s);
const $$ = (s) => document.querySelectorAll(s);
const norm = (s) => String(s || '').trim().toLowerCase();

// ==========================================================
// TOKEN / SESIÓN
// ==========================================================
const TOKEN_KEY = 'vp_admin_token';
const USER_KEY  = 'vp_admin_user';

const IDB_NAME = 'vp-auth';
const IDB_STORE = 'kv';
const IDB_KEY = 'token';

function abrirIDB() {
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open(IDB_NAME, 1);
      req.onupgradeneeded = () => { try { req.result.createObjectStore(IDB_STORE); } catch {} };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch { resolve(null); }
  });
}

async function guardarTokenEnIDB(token) {
  const db = await abrirIDB();
  if (!db || !db.objectStoreNames.contains(IDB_STORE)) return;
  try {
    const tx = db.transaction(IDB_STORE, 'readwrite');
    tx.objectStore(IDB_STORE).put(token, IDB_KEY);
  } catch {}
}

async function borrarTokenDeIDB() {
  const db = await abrirIDB();
  if (!db || !db.objectStoreNames.contains(IDB_STORE)) return;
  try {
    const tx = db.transaction(IDB_STORE, 'readwrite');
    tx.objectStore(IDB_STORE).delete(IDB_KEY);
  } catch {}
}

function getToken() { return localStorage.getItem(TOKEN_KEY); }

function setSesion(token, usuario) {
  localStorage.setItem(TOKEN_KEY, token);
  localStorage.setItem(USER_KEY, JSON.stringify(usuario));
  CURRENT_USER = usuario;
  guardarTokenEnIDB(token);
}

function limpiarSesion() {
  localStorage.removeItem(TOKEN_KEY);
  localStorage.removeItem(USER_KEY);
  localStorage.removeItem('reservaEscaneadaActual');
  CURRENT_USER = null;
  USUARIOS = []; RESERVAS = []; NOTIFICACIONES = [];
  CREDENCIALES = []; VALORACIONES = [];
  GUAGUAS = []; GUAGUAS_AGRUPADAS = [];
  CHOFERES = []; ORIGENES = []; DESTINOS = [];
  PWA_CONFIG = {};
  reservaEscaneadaActual = null;
  NOTIFS_VISTAS = new Set();
  Object.keys(ULTIMO_BUENO).forEach(k => { ULTIMO_BUENO[k] = Array.isArray(ULTIMO_BUENO[k]) ? [] : {}; });
  borrarTokenDeIDB();
}

async function apiFetch(url, opts = {}) {
  const token = getToken();
  const headers = {
    ...(opts.body ? { 'Content-Type': 'application/json' } : {}),
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
    ...(opts.headers || {})
  };

  let res;
  try {
    res = await fetch(url, { ...opts, headers });
  } catch (e) {
    throw new Error('Error de red');
  }

  if (res.status === 401) {
    await new Promise(r => setTimeout(r, 1500));
    try {
      res = await fetch(url, { ...opts, headers });
    } catch (e) {
      throw new Error('Error de red');
    }
    if (res.status === 401) {
      limpiarSesion();
      mostrarLogin();
      throw new Error('Sesión expirada');
    }
  }

  return res;
}

function mostrarLogin() {
  $('#app')?.classList.remove('visible');
  $('#login-screen')?.classList.remove('hidden');
}
function mostrarApp() {
  $('#app')?.classList.add('visible');
  $('#login-screen')?.classList.add('hidden');
}

// ==========================================================
// TOAST
// ==========================================================
function toast(msg, tipo = 'success', duracion = 3500) {
  if (typeof window.mostrarToast === 'function') {
    window.mostrarToast(msg, tipo, duracion);
  } else {
    console.log(`[${tipo}] ${msg}`);
  }
}

// ==========================================================
// UTILIDADES
// ==========================================================
function hoyISO() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`;
}

function formatFecha(str) {
  if (!str) return '?';
  const partes = String(str).split('-');
  if (partes.length !== 3) return String(str);
  const [y, m, d] = partes.map(Number);
  if (!y || !m || !d) return String(str);
  const dias = ['Dom','Lun','Mar','Mié','Jue','Vie','Sáb'];
  const fecha = new Date(y, m - 1, d);
  return `${dias[fecha.getDay()]} ${String(d).padStart(2,'0')}/${String(m).padStart(2,'0')}/${y}`;
}

function formatFechaHora(isoStr) {
  if (!isoStr) return '';
  try {
    const d = new Date(isoStr);
    if (isNaN(d.getTime())) return '';
    return d.toLocaleString('es-ES', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
  } catch { return ''; }
}

function escapeHtml(str) {
  if (str == null) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function escapeAttr(str) {
  return String(str == null ? '' : str)
    .replace(/\\/g, '\\\\')
    .replace(/'/g, "\\'")
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

// ==========================================================
// AISLAMIENTO POR GESTOR
// ==========================================================
function esGestor() {
  return !!(CURRENT_USER && CURRENT_USER.rol === 'gestor' && CURRENT_USER.id);
}

function esPropio(obj) {
  if (!esGestor()) return true;
  if (!obj) return false;
  const gid = obj.gestorId;
  if (!gid) return false;
  return String(gid) === String(CURRENT_USER.id);
}

function descartarAjenos() {
  if (!esGestor()) return;
  const miId = String(CURRENT_USER.id);

  const filtrar = (arr, etiqueta) => {
    const antes = arr.length;
    const out = arr.filter(o => !o.gestorId || String(o.gestorId) === miId);
    const descartados = antes - out.length;
    if (descartados > 0) {
      console.error(`🚨 BACKEND ENVIÓ ${etiqueta} AJENOS. Descartados: ${descartados}`);
    }
    return out;
  };

  USUARIOS       = filtrar(USUARIOS, 'usuarios');
  RESERVAS       = filtrar(RESERVAS, 'reservas');
  NOTIFICACIONES = filtrar(NOTIFICACIONES, 'notificaciones');
  VALORACIONES   = filtrar(VALORACIONES, 'valoraciones');
  CREDENCIALES   = CREDENCIALES.filter(c => !c.gestorId || String(c.gestorId) === miId);
}

// ==========================================================
// AGRUPACIÓN DE GUAGUAS
// ==========================================================
function agruparGuaguas() {
  if (!GUAGUAS || GUAGUAS.length === 0) { GUAGUAS_AGRUPADAS = []; return; }

  const todasConFechas = GUAGUAS.every(g => Array.isArray(g.fechas));
  if (todasConFechas) {
    GUAGUAS_AGRUPADAS = GUAGUAS.map(g => ({
      ...g,
      id: g.id || g.placa,
      placa: g.placa || g.id,
      fechas: [...g.fechas].sort((a, b) => a.fecha.localeCompare(b.fecha))
    }));
    return;
  }

  const mapa = new Map();
  for (const fila of GUAGUAS) {
    const placa = fila.placa || fila.id;
    if (!placa) continue;
    if (!mapa.has(placa)) {
      mapa.set(placa, {
        id: placa, placa,
        origen: fila.origen || '', destino: fila.destino || '',
        precio: fila.precio || 0, moneda: fila.moneda || 'CUP',
        salida: fila.salida || '', duracion: fila.duracion || 0,
        asientos: fila.asientos || 0,
        estado: fila.estado || 'funcionamiento',
        motivoTaller: fila.motivoTaller || '',
        imagen: fila.imagen || '',
        fechas: []
      });
    }
    const grupo = mapa.get(placa);
    if (fila.fecha) {
      grupo.fechas.push({
        fecha: fila.fecha,
        asientosDisp: fila.asientosDisp ?? fila.asientos ?? 0
      });
    }
  }
  for (const g of mapa.values()) g.fechas.sort((a, b) => a.fecha.localeCompare(b.fecha));
  GUAGUAS_AGRUPADAS = Array.from(mapa.values()).sort((a, b) => a.placa.localeCompare(b.placa));
}

// ==========================================================
// SONIDO Y NOTIFICACIONES
// ==========================================================
function iniciarAudio() {
  try {
    if (!audioCtx) audioCtx = new (window.AudioContext || window.webkitAudioContext)();
    if (audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});
  } catch { /* noop */ }
}

function reproducirSonido() {
  try {
    if (!audioCtx) iniciarAudio();
    if (!audioCtx || audioCtx.state !== 'running') return;
    const osc = audioCtx.createOscillator();
    const gain = audioCtx.createGain();
    osc.connect(gain); gain.connect(audioCtx.destination);
    osc.type = 'sine';
    osc.frequency.setValueAtTime(880, audioCtx.currentTime);
    gain.gain.setValueAtTime(0.1, audioCtx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, audioCtx.currentTime + 0.5);
    osc.start(); osc.stop(audioCtx.currentTime + 0.5);
  } catch { /* noop */ }
}

function chequearNotificaciones() {
  const noLeidas = NOTIFICACIONES.filter(n => !n.leida);
  const nuevas = noLeidas.filter(n => !NOTIFS_VISTAS.has(n.id));

  if (nuevas.length > 0) {
    reproducirSonido();
    nuevas.forEach(n => NOTIFS_VISTAS.add(n.id));
  }

  const badge = $('#notif-badge');
  if (badge) {
    if (noLeidas.length > 0) {
      badge.textContent = noLeidas.length;
      badge.style.display = 'inline-block';
    } else {
      badge.style.display = 'none';
    }
  }
}

// ==========================================================
// PUSH NOTIFICATIONS (ADMIN)
// ==========================================================
function urlBase64ToUint8Array(base64String) {
  const padding = '='.repeat((4 - base64String.length % 4) % 4);
  const base64 = (base64String + padding).replace(/\-/g, '+').replace(/_/g, '/');
  const rawData = window.atob(base64);
  const outputArray = new Uint8Array(rawData.length);
  for (let i = 0; i < rawData.length; ++i) outputArray[i] = rawData.charCodeAt(i);
  return outputArray;
}

async function inicializarPush(forzar = false) {
  if (!('serviceWorker' in navigator) || !('PushManager' in window)) {
    console.warn('Push no soportado');
    return;
  }
  try {
    const reg = await navigator.serviceWorker.ready;
    let subscription = await reg.pushManager.getSubscription();

    if (!subscription || forzar) {
      if (Notification.permission === 'denied') return;
      if (Notification.permission === 'default') {
        const permiso = await Notification.requestPermission();
        if (permiso !== 'granted') return;
      }

      const resKey = await fetch('/api/push/vapid-public-key');
      const { publicKey } = await resKey.json();
      if (!publicKey) return;

      subscription = await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(publicKey)
      });
    }

    await apiFetch('/api/push/subscribe', {
      method: 'POST',
      body: JSON.stringify({ subscription })
    });
    console.log('✅ Push asegurado en admin');
  } catch (err) {
    console.error('Error al suscribirse a Push (admin):', err);
  }
}
window.inicializarPush = inicializarPush;

// ==========================================================
// LOGIN / LOGOUT
// ==========================================================
$('#btn-login')?.addEventListener('click', async () => {
  const usuario = ($('#login-user').value || '').trim();
  const password = $('#login-pass').value || '';
  if (!usuario || !password) return toast('Completa usuario y contraseña', 'error');

  const btn = $('#btn-login');
  if (btn) btn.disabled = true;
  try {
    const res = await fetch('/api/auth/login-admin', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ usuario, password })
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) return toast(data.error || 'Credenciales incorrectas', 'error');

    setSesion(data.token, data.usuario);
    iniciarPanel();
  } catch {
    toast('Error de conexión', 'error');
  } finally {
    if (btn) btn.disabled = false;
  }
});

async function iniciarPanel() {
  iniciarAudio();
  mostrarApp();
  await cargarTodo();
  chequearNotificaciones();

  if (pollingInterval) clearInterval(pollingInterval);
  pollingInterval = setInterval(async () => {
    if (document.hidden) return;
    if (hayModalAbierto()) return;
    await cargarTodo();
  }, 30000);

  if (notifPollingInterval) clearInterval(notifPollingInterval);
  notifPollingInterval = setInterval(chequearNotificaciones, 15000);

  if (typeof aplicarPermisosUI === 'function') aplicarPermisosUI();

  if (typeof window.inicializarPush === 'function') {
    window.inicializarPush().catch(() => {});
  }
}

$('#btn-logout')?.addEventListener('click', async () => {
  try { await apiFetch('/api/auth/logout', { method: 'POST' }); } catch { /* ignorar */ }
  limpiarSesion();
  mostrarLogin();
  if (audioInterval) { clearInterval(audioInterval); audioInterval = null; }
  if (pollingInterval) { clearInterval(pollingInterval); pollingInterval = null; }
  if (notifPollingInterval) { clearInterval(notifPollingInterval); notifPollingInterval = null; }
  if (html5QrCode) {
    html5QrCode.stop().then(() => { html5QrCode.clear(); html5QrCode = null; }).catch(() => {});
  }
  const u = $('#login-user'); if (u) u.value = '';
  const p = $('#login-pass'); if (p) p.value = '';
});

window.addEventListener('DOMContentLoaded', () => {
  const token = getToken();
  const userRaw = localStorage.getItem(USER_KEY);
  if (token && userRaw) {
    try {
      CURRENT_USER = JSON.parse(userRaw);
      iniciarPanel();
    } catch { limpiarSesion(); mostrarLogin(); }
  } else {
    mostrarLogin();
  }
});

if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw-admin.js').catch(err => console.warn('SW no registrado:', err));
  });
  navigator.serviceWorker.addEventListener('message', (event) => {
    if (event.data && event.data.type === 'PUSH_RESUBSCRIBED_ORPHAN') {
      if (getToken()) inicializarPush(false);
    }
  });
}

// ==========================================================
// NAVEGACIÓN
// ==========================================================
$('#btn-menu')?.addEventListener('click', () => {
  $('#sidebar').classList.add('open');
  $('#sidebar-overlay').classList.add('open');
});
$('#btn-close-sidebar')?.addEventListener('click', cerrarSidebar);
$('#sidebar-overlay')?.addEventListener('click', cerrarSidebar);

function cerrarSidebar() {
  $('#sidebar')?.classList.remove('open');
  $('#sidebar-overlay')?.classList.remove('open');
}

$$('.nav-item').forEach(btn => {
  btn.addEventListener('click', () => {
    $$('.nav-item').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
    $$('.view').forEach(v => v.classList.remove('active'));
    $(`#view-${btn.dataset.view}`)?.classList.add('active');
    const title = $('#topbar-title'); if (title) title.textContent = btn.textContent.trim();

    if (btn.dataset.view !== 'escaner' && html5QrCode) {
      html5QrCode.stop().then(() => { html5QrCode.clear(); html5QrCode = null; }).catch(() => {});
    }
    if (btn.dataset.view === 'escaner') {
      setTimeout(() => {
        const r = $('#qr-resultado'); if (r) r.style.display = 'none';
        iniciarEscaner();
      }, 300);
    }
    if (window.innerWidth < 768) cerrarSidebar();
  });
});

document.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-close-modal]');
  if (btn) {
    document.getElementById(btn.dataset.closeModal)?.classList.remove('open');
  }
});

function hayModalAbierto() {
  return !!document.querySelector('.modal-overlay.open');
}

// ==========================================================
// CARGA DE DATOS
// ==========================================================
async function fetchSafe(url, clave, fallback) {
  try {
    const res = await apiFetch(url);
    if (!res.ok) {
      return ULTIMO_BUENO[clave] ?? fallback;
    }
    const data = await res.json();
    ULTIMO_BUENO[clave] = data;
    return data;
  } catch (e) {
    if (e.message === 'Sesión expirada') throw e;
    return ULTIMO_BUENO[clave] ?? fallback;
  }
}

async function cargarTodo() {
  try {
    GUAGUAS        = await fetchSafe('/api/guaguas', 'guaguas', []);
    RESERVAS       = await fetchSafe('/api/reservas', 'reservas', []);
    CREDENCIALES   = await fetchSafe('/api/credenciales', 'credenciales', []);
    USUARIOS       = await fetchSafe('/api/usuarios', 'usuarios', []);
    VALORACIONES   = await fetchSafe('/api/valoraciones', 'valoraciones', []);
    ORIGENES       = await fetchSafe('/api/origenes', 'origenes', []);
    DESTINOS       = await fetchSafe('/api/destinos', 'destinos', []);
    CHOFERES       = await fetchSafe('/api/choferes', 'choferes', []);
    NOTIFICACIONES = await fetchSafe('/api/notificaciones', 'notificaciones', []);
    PWA_CONFIG     = (await fetchSafe('/api/config', 'config', {})) || {};

    descartarAjenos();
    agruparGuaguas();
    renderDashboard(); 
    renderRutas(); 
    renderGuaguas(); 
    renderChoferes();
    renderReservas(); 
    renderCompletados(); // 🩹 NUEVA VISTA
    renderClientes(); 
    renderCredenciales(); 
    renderNotificaciones();
    cargarConfigPWA(); 
    chequearNotificaciones();
    
    if (typeof aplicarPermisosUI === 'function') aplicarPermisosUI();
  } catch (e) {
    if (e.message !== 'Sesión expirada') console.error('cargarTodo:', e);
  }
}

function renderDashboard() {
  const activas = GUAGUAS_AGRUPADAS.filter(g => g.estado === 'funcionamiento').length;
  const pendientes = RESERVAS.filter(r => r.estado === 'pendiente').length;
  const s1 = $('#stat-guaguas'); if (s1) s1.textContent = activas;
  const s2 = $('#stat-reservas'); if (s2) s2.textContent = pendientes;

  const aviso = $('#aviso-gestor');
  if (aviso) {
    if (esGestor()) {
      aviso.textContent = '👤 Modo gestor: solo ves tus clientes y sus reservas.';
      aviso.style.display = 'block';
    } else {
      aviso.style.display = 'none';
    }
  }
}

// ==========================================================
// RUTAS
// ==========================================================
function renderRutas() {
  const lo = $('#lista-origenes');
  if (lo) lo.innerHTML = ORIGENES.map(o => `
    <div style="display:flex; justify-content:space-between; padding:0.5rem; border-bottom:1px solid var(--border);">
      ${escapeHtml(o)}
      <button type="button" class="btn-danger" style="padding:0.2rem 0.5rem; font-size:0.7rem;"
              data-accion="eliminar-origen" data-valor="${escapeAttr(o)}">🗑️</button>
    </div>`).join('') || '<p style="color:var(--muted);font-size:0.9rem;">Sin orígenes.</p>';

  const ld = $('#lista-destinos');
  if (ld) ld.innerHTML = DESTINOS.map(d => `
    <div style="display:flex; justify-content:space-between; padding:0.5rem; border-bottom:1px solid var(--border);">
      ${escapeHtml(d)}
      <button type="button" class="btn-danger" style="padding:0.2rem 0.5rem; font-size:0.7rem;"
              data-accion="eliminar-destino" data-valor="${escapeAttr(d)}">🗑️</button>
    </div>`).join('') || '<p style="color:var(--muted);font-size:0.9rem;">Sin destinos.</p>';
}

window.agregarOrigen = async () => {
  if (typeof requirePermiso === 'function' && !requirePermiso('rutas.crear')) return;
  const el = $('#nuevo-origen-input');
  const val = (el?.value || '').trim();
  if (!val) return toast('Escribe un origen', 'error');
  try {
    const res = await apiFetch('/api/origenes', { method: 'POST', body: JSON.stringify({ nombre: val }) });
    if (!res.ok) { const e = await res.json().catch(() => ({})); return toast(e.error || 'Error al guardar', 'error'); }
    if (el) el.value = '';
    await cargarTodo();
    toast('Origen agregado');
  } catch (e) { if (e.message !== 'Sesión expirada') toast('Error de conexión', 'error'); }
};

window.agregarDestino = async () => {
  if (typeof requirePermiso === 'function' && !requirePermiso('rutas.crear')) return;
  const el = $('#nuevo-destino-input');
  const val = (el?.value || '').trim();
  if (!val) return toast('Escribe un destino', 'error');
  try {
    const res = await apiFetch('/api/destinos', { method: 'POST', body: JSON.stringify({ nombre: val }) });
    if (!res.ok) { const e = await res.json().catch(() => ({})); return toast(e.error || 'Error al guardar', 'error'); }
    if (el) el.value = '';
    await cargarTodo();
    toast('Destino agregado');
  } catch (e) { if (e.message !== 'Sesión expirada') toast('Error de conexión', 'error'); }
};

window.eliminarOrigen = async (nombre) => {
  if (typeof requirePermiso === 'function' && !requirePermiso('rutas.eliminar')) return;
  if (!confirm(`¿Eliminar el origen "${nombre}"?`)) return;
  try {
    const res = await apiFetch(`/api/origenes/${encodeURIComponent(nombre)}`, { method: 'DELETE' });
    if (!res.ok) return toast('No se pudo eliminar el origen', 'error');
    await cargarTodo();
    toast('Origen eliminado');
  } catch (e) { if (e.message !== 'Sesión expirada') toast('Error de conexión', 'error'); }
};

window.eliminarDestino = async (nombre) => {
  if (typeof requirePermiso === 'function' && !requirePermiso('rutas.eliminar')) return;
  if (!confirm(`¿Eliminar el destino "${nombre}"?`)) return;
  try {
    const res = await apiFetch(`/api/destinos/${encodeURIComponent(nombre)}`, { method: 'DELETE' });
    if (!res.ok) return toast('No se pudo eliminar el destino', 'error');
    await cargarTodo();
    toast('Destino eliminado');
  } catch (e) { if (e.message !== 'Sesión expirada') toast('Error de conexión', 'error'); }
};

document.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-accion]');
  if (!btn) return;
  const accion = btn.dataset.accion;
  const valor = btn.dataset.valor;
  if (accion === 'eliminar-origen') window.eliminarOrigen(valor);
  if (accion === 'eliminar-destino') window.eliminarDestino(valor);
});

// ==========================================================
// RESERVAS
// ==========================================================
function renderReservas() {
  const contenedor = $('#lista-reservas');
  if (!contenedor) return;
  const filtroFecha = $('#filtro-fecha-reserva')?.value;
  let lista = RESERVAS.filter(r => r.estado !== 'completada'); // Ocultar completadas aquí
  if (filtroFecha) lista = lista.filter(r => r.fechaViaje === filtroFecha);
  lista.sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0));

  const avisoGestor = esGestor()
    ? `<p style="background:#ecfeff;border:1px solid #a5f3fc;color:#155e75;padding:0.6rem;border-radius:8px;margin-bottom:1rem;font-size:0.85rem;grid-column:1/-1;">
         👤 Estás viendo solo las reservas de <strong>tus clientes invitados</strong>.
       </p>`
    : '';

  if (lista.length === 0) {
    contenedor.innerHTML = avisoGestor + '<p>No hay reservas registradas.</p>';
    return;
  }

  contenedor.innerHTML = avisoGestor + lista.map(r => {
    const g = GUAGUAS_AGRUPADAS.find(x => x.placa === r.guaguaId);

    let botonesAccion = '';
    if (r.estado === 'pendiente') {
      botonesAccion = `
        <button type="button" class="btn-primary" style="background:var(--success); flex:1;"
                data-accion="reserva-estado" data-id="${escapeAttr(r.id)}" data-estado="confirmada">✅ Aceptar</button>
        <button type="button" class="btn-danger" style="flex:1;"
                data-accion="reserva-motivo" data-id="${escapeAttr(r.id)}" data-estado="rechazada">❌ Rechazar</button>`;
    } else if (r.estado === 'confirmada') {
      botonesAccion = `
        <button type="button" class="btn-danger" style="flex:1;"
                data-accion="reserva-motivo" data-id="${escapeAttr(r.id)}" data-estado="cancelada_admin">🚫 Cancelar Reserva</button>`;
    }

    let motivoHtml = '';
    if (r.motivoCancelacion) {
      motivoHtml = `<p style="font-size:0.8rem; color:var(--danger); margin-top:0.5rem; background:#fef2f2; padding:0.4rem; border-radius:4px;">
        <strong>Motivo:</strong> ${escapeHtml(r.motivoCancelacion)}</p>`;
    }

    return `
    <div class="item-card" style="${r.estado === 'pendiente' ? 'border-left: 4px solid var(--accent);' : ''}">
      <div class="item-header">
        <div class="item-title">${escapeHtml(r.nombre)}</div>
        <span class="estado ${escapeHtml(r.estado)}">${escapeHtml(r.estado)}</span>
      </div>
      <div style="font-size:0.9rem;">
        <strong>Guagua:</strong> ${g ? escapeHtml(g.placa) : escapeHtml(r.guaguaId || '?')} |
        <strong>Ruta:</strong> ${g ? `${escapeHtml(g.origen)} → ${escapeHtml(g.destino)}` : '?'}<br>
        Código: ${escapeHtml(r.codigo)} | Fecha Viaje: ${formatFecha(r.fechaViaje)}<br>
        Pasajeros: ${escapeHtml(r.cantidad)} | Total: ${escapeHtml(r.total)} ${escapeHtml(r.moneda)}<br>
        Email: ${escapeHtml(r.email)} | Tel: ${escapeHtml(r.telefono || 'N/A')}
      </div>
      ${motivoHtml}
      <div class="item-actions">
        ${botonesAccion}
        <button type="button" class="btn-danger" style="flex:0.5;"
                data-accion="reserva-eliminar" data-id="${escapeAttr(r.id)}">🗑️</button>
      </div>
    </div>`;
  }).join('');
}

document.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-accion]');
  if (!btn) return;
  const accion = btn.dataset.accion;
  if (accion === 'reserva-estado') {
    window.cambiarEstadoReserva(btn.dataset.id, btn.dataset.estado);
  } else if (accion === 'reserva-motivo') {
    window.abrirMotivo(btn.dataset.id, btn.dataset.estado);
  } else if (accion === 'reserva-eliminar') {
    window.eliminarReserva(btn.dataset.id);
  }
});

window.cambiarEstadoReserva = async (id, nuevoEstado) => {
  if (typeof requirePermiso === 'function' && !requirePermiso('reservas.gestionar')) return;
  const reserva = RESERVAS.find(r => r.id === id);
  if (!reserva) return toast('Reserva no encontrada', 'error');

  const permitidas = {
    pendiente: ['confirmada', 'rechazada'],
    confirmada: ['cancelada_admin', 'completada']
  };
  const estadosValidos = permitidas[reserva.estado] || [];
  if (!estadosValidos.includes(nuevoEstado)) {
    return toast(`Transición no permitida: ${reserva.estado} → ${nuevoEstado}`, 'error');
  }

  if (!confirm(`¿Cambiar el estado de la reserva ${reserva.codigo} a "${nuevoEstado}"?`)) return;

  try {
    const res = await apiFetch(`/api/reservas/${encodeURIComponent(id)}`, {
      method: 'PUT',
      body: JSON.stringify({ estado: nuevoEstado })
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      return toast(err.error || 'Error al actualizar reserva', 'error');
    }

    try {
      await apiFetch('/api/notificaciones', {
        method: 'POST',
        body: JSON.stringify({
          tipo: 'info',
          mensaje: `Reserva ${reserva.codigo} marcada como ${nuevoEstado}.`,
          cliente: reserva.nombre,
          codigoReserva: reserva.codigo
        })
      });
    } catch { /* no crítico */ }

    await cargarTodo();
    toast('Reserva actualizada');
  } catch (e) {
    if (e.message !== 'Sesión expirada') toast('Error de conexión', 'error');
  }
};

window.abrirMotivo = (id, accion) => {
  if (typeof requirePermiso === 'function' && !requirePermiso('reservas.gestionar')) return;

  const ACCIONES_VALIDAS = ['rechazada', 'cancelada_admin'];
  if (!ACCIONES_VALIDAS.includes(accion)) {
    return toast('Acción no válida', 'error');
  }

  const reserva = RESERVAS.find(r => r.id === id);
  if (!reserva) return toast('Reserva no encontrada', 'error');

  const transiciones = {
    pendiente: ['rechazada'],
    confirmada: ['cancelada_admin']
  };
  const permitidas = transiciones[reserva.estado] || [];
  if (!permitidas.includes(accion)) {
    return toast(`No puedes ${accion === 'rechazada' ? 'rechazar' : 'cancelar'} una reserva en estado "${reserva.estado}"`, 'error');
  }

  $('#motivo-reserva-id').value = id;
  $('#motivo-accion').value = accion;
  $('#modal-motivo-titulo').textContent = accion === 'rechazada' ? 'Rechazar Reserva' : 'Cancelar Reserva';
  $('#motivo-texto').value = '';
  $('#modal-motivo').classList.add('open');
  setTimeout(() => $('#motivo-texto')?.focus(), 50);
};

window.confirmarCambioEstadoConMotivo = async () => {
  if (typeof requirePermiso === 'function' && !requirePermiso('reservas.gestionar')) return;
  const id = $('#motivo-reserva-id').value;
  const accion = $('#motivo-accion').value;
  const motivo = ($('#motivo-texto').value || '').trim();

  if (!['rechazada', 'cancelada_admin'].includes(accion)) {
    return toast('Acción no válida', 'error');
  }
  if (!motivo) return toast('Debes escribir un motivo para continuar.', 'error');

  const reserva = RESERVAS.find(r => r.id === id);
  if (!reserva) return toast('Reserva no encontrada', 'error');

  try {
    const res = await apiFetch(`/api/reservas/${encodeURIComponent(id)}`, {
      method: 'PUT',
      body: JSON.stringify({ estado: accion, motivoCancelacion: motivo })
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      return toast(err.error || 'Error al procesar', 'error');
    }

    try {
      await apiFetch('/api/notificaciones', {
        method: 'POST',
        body: JSON.stringify({
          tipo: 'reserva_afectada',
          mensaje: `Reserva ${reserva.codigo} ${accion === 'rechazada' ? 'rechazada' : 'cancelada'} por el administrador. Motivo: ${motivo}`,
          cliente: reserva.nombre,
          codigoReserva: reserva.codigo
        })
      });
    } catch { /* no crítico */ }

    $('#modal-motivo').classList.remove('open');
    await cargarTodo();
    toast('Reserva actualizada');
  } catch (e) {
    if (e.message !== 'Sesión expirada') toast('Error de conexión', 'error');
  }
};

window.eliminarReserva = async (id) => {
  if (typeof requirePermiso === 'function' && !requirePermiso('reservas.eliminar')) return;
  if (!confirm('¿Eliminar esta reserva permanentemente?')) return;
  try {
    const res = await apiFetch(`/api/reservas/${encodeURIComponent(id)}`, { method: 'DELETE' });
    if (!res.ok) return toast('No se pudo eliminar la reserva', 'error');
    await cargarTodo();
    toast('Reserva eliminada');
  } catch (e) { if (e.message !== 'Sesión expirada') toast('Error de conexión', 'error'); }
};

$('#filtro-fecha-reserva')?.addEventListener('change', renderReservas);

// ==========================================================
// VIAJES COMPLETADOS (NUEVA VISTA)
// ==========================================================
function renderCompletados() {
  const cont = $('#lista-completados');
  if (!cont) return;

  // Filtramos las reservas que ya están completadas
  const completadas = RESERVAS.filter(r => r.estado === 'completada');
  
  // Agrupamos por Guagua y Fecha de Viaje
  const viajes = {};
  completadas.forEach(r => {
    const key = `${r.guaguaId}_${r.fechaViaje}`;
    if (!viajes[key]) {
      viajes[key] = {
        guaguaId: r.guaguaId,
        fechaViaje: r.fechaViaje,
        pasajeros: [],
        totalCUP: 0,
        totalMLC: 0,
        totalAsientos: 0
      };
    }
    viajes[key].pasajeros.push(r);
    if (r.moneda === 'MLC') viajes[key].totalMLC += Number(r.total || 0);
    else viajes[key].totalCUP += Number(r.total || 0);
    viajes[key].totalAsientos += Number(r.cantidad || 0);
  });

  // Convertimos a array y ordenamos por fecha (más recientes primero)
  const listaViajes = Object.values(viajes).sort((a, b) => b.fechaViaje.localeCompare(a.fechaViaje));

  if (listaViajes.length === 0) {
    cont.innerHTML = '<p style="color:var(--muted);">Aún no hay viajes completados en el historial.</p>';
    return;
  }

  cont.innerHTML = listaViajes.map(v => {
    const g = GUAGUAS_AGRUPADAS.find(x => x.placa === v.guaguaId);
    const ruta = g ? `${g.origen} → ${g.destino}` : 'Ruta desconocida';
    
    return `
      <div class="item-card" style="border-left: 4px solid var(--success);">
        <div class="item-header">
          <div class="item-title">🚌 ${escapeHtml(v.guaguaId)} — ${escapeHtml(ruta)}</div>
          <span class="estado" style="background:#dcfce7; color:#166534;">✅ Completado</span>
        </div>
        <div style="font-size:0.9rem; margin-bottom: 0.5rem;">
          <strong>Fecha:</strong> ${formatFecha(v.fechaViaje)} | 
          <strong>Salida:</strong> ${g ? escapeHtml(g.salida) : '?'} <br>
          <strong>Pasajeros:</strong> ${v.totalAsientos} asientos confirmados.
        </div>
        <div style="background:#f8fafc; padding:0.6rem; border-radius:6px; margin-bottom:0.8rem;">
          <strong>Recaudación:</strong> 
          ${v.totalCUP > 0 ? `<span style="color:var(--success); font-weight:bold; margin-right:10px;">${v.totalCUP} CUP</span>` : ''}
          ${v.totalMLC > 0 ? `<span style="color:var(--success); font-weight:bold;">${v.totalMLC} MLC</span>` : ''}
        </div>
        <button type="button" class="btn-secondary" 
                data-accion="ver-detalle-viaje" data-guagua="${escapeAttr(v.guaguaId)}" data-fecha="${escapeAttr(v.fechaViaje)}" style="width: 100%;">
          🔍 Ver Lista de Pasajeros
        </button>
      </div>
    `;
  }).join('');
}

document.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-accion="ver-detalle-viaje"]');
  if (btn) {
    abrirDetalleCompletado(btn.dataset.guagua, btn.dataset.fecha);
  }
});

window.abrirDetalleCompletado = (guaguaId, fecha) => {
  const g = GUAGUAS_AGRUPADAS.find(x => x.placa === guaguaId);
  const ruta = g ? `${g.origen} → ${g.destino}` : 'Ruta desconocida';
  
  // Filtrar las reservas completadas para este viaje específico
  const pasajeros = RESERVAS.filter(r => 
    r.estado === 'completada' && 
    String(r.guaguaId) === String(guaguaId) && 
    r.fechaViaje === fecha
  );

  let totalCUP = 0, totalMLC = 0;
  pasajeros.forEach(p => {
    if (p.moneda === 'MLC') totalMLC += Number(p.total || 0);
    else totalCUP += Number(p.total || 0);
  });

  // Rellenar el resumen
  $('#detalle-resumen').innerHTML = `
    <p><strong>Ruta:</strong> ${escapeHtml(ruta)}</p>
    <p><strong>Fecha de Viaje:</strong> ${formatFecha(fecha)}</p>
    <p><strong>Total Recaudado:</strong> 
      ${totalCUP > 0 ? `<span style="color:var(--success); font-weight:bold;">${totalCUP} CUP</span>` : ''}
      ${totalMLC > 0 ? `<span style="color:var(--success); font-weight:bold;">${totalMLC} MLC</span>` : ''}
    </p>
    <p><strong>Total Pasajeros:</strong> ${pasajeros.reduce((acc, p) => acc + Number(p.cantidad), 0)}</p>
  `;

  // Rellenar la tabla
  $('#tabla-pasajeros').innerHTML = pasajeros.map(p => `
    <tr>
      <td style="padding:0.5rem; border-bottom:1px solid var(--border);">${escapeHtml(p.nombre)}</td>
      <td style="padding:0.5rem; border-bottom:1px solid var(--border);">${escapeHtml(p.ci || '—')}</td>
      <td style="padding:0.5rem; border-bottom:1px solid var(--border);">${escapeHtml(p.telefono || '—')}</td>
      <td style="padding:0.5rem; border-bottom:1px solid var(--border);">${escapeHtml(p.codigo)}</td>
    </tr>
  `).join('') || '<tr><td colspan="4" style="padding:1rem; text-align:center;">No hay pasajeros registrados.</td></tr>';

  // Abrir el modal
  $('#modal-titulo-detalle').textContent = `Detalle: ${ruta} (${formatFecha(fecha)})`;
  $('#modal-detalle-completado').classList.add('open');
};

// ==========================================================
// NOTIFICACIONES
// ==========================================================
function renderNotificaciones() {
  const cont = $('#lista-notificaciones');
  if (!cont) return;
  if (NOTIFICACIONES.length === 0) { cont.innerHTML = '<p>No hay notificaciones.</p>'; return; }

  const listaOrdenada = [...NOTIFICACIONES].sort((a, b) => new Date(b.fecha || 0) - new Date(a.fecha || 0));

  cont.innerHTML = listaOrdenada.map(n => {
    const esCritica = n.tipo === 'alerta_critica';
    const esNuevaReserva = n.tipo === 'nueva_reserva';
    const esAfectada = n.tipo === 'reserva_afectada';
    const noLeida = !n.leida;

    let clientesHtml = '';
    if ((esAfectada || esNuevaReserva) && n.cliente) {
      clientesHtml = `
        <div class="cliente-afectado">
          <span>${escapeHtml(n.cliente)} ${n.email ? `(${escapeHtml(n.email)})` : ''} ${n.codigoReserva ? `- Código: ${escapeHtml(n.codigoReserva)}` : ''}</span>
          <button type="button" class="btn-secondary" style="padding:0.2rem 0.5rem; font-size:0.7rem;"
                  data-accion="notif-informado" data-id="${escapeAttr(n.id)}">
            ${n.informada ? '✅ Informado' : 'Marcar Informado'}
          </button>
        </div>`;
    }

    const fechaHtml = n.fecha
      ? `<div style="font-size:0.7rem; color:var(--muted); margin-top:0.25rem;">🕒 ${formatFechaHora(n.fecha)}</div>`
      : '';

    return `
    <div class="item-card notif-card ${noLeida ? 'no-leida' : ''} ${esCritica ? 'critica' : ''}">
      <div class="item-header">
        <div class="item-title">
          ${esCritica ? '🚨 Alerta Crítica'
            : esNuevaReserva ? '🎫 Nueva Reserva'
            : esAfectada ? '⚠️ Reserva Afectada'
            : '🔔 Notificación'}
        </div>
        <span class="estado ${noLeida ? 'pendiente' : 'confirmada'}">${noLeida ? 'No Leída' : 'Leída'}</span>
      </div>
      <p style="margin: 0.5rem 0; font-size: 0.9rem;">${escapeHtml(n.mensaje)}</p>
      ${fechaHtml}
      ${clientesHtml}
      <div class="notif-actions">
        ${esNuevaReserva ? `<button type="button" class="btn-primary" style="padding:0.3rem 0.8rem; font-size:0.8rem;"
             data-accion="notif-ir-reservas">Ir a Reservas</button>` : ''}
        ${noLeida ? `<button type="button" class="btn-secondary" data-accion="notif-leida" data-id="${escapeAttr(n.id)}">Marcar como leída</button>` : ''}
      </div>
    </div>`;
  }).join('');
}

document.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-accion]');
  if (!btn) return;
  const accion = btn.dataset.accion;
  if (accion === 'notif-leida') window.marcarLeida(btn.dataset.id);
  else if (accion === 'notif-informado') window.marcarInformado(btn.dataset.id);
  else if (accion === 'notif-ir-reservas') document.querySelector('[data-view="reservas"]')?.click();
});

window.marcarLeida = async (id) => {
  if (typeof requirePermiso === 'function' && !requirePermiso('notificaciones.marcar')) return;
  try {
    const res = await apiFetch(`/api/notificaciones/${encodeURIComponent(id)}`, {
      method: 'PUT', body: JSON.stringify({ leida: true })
    });
    if (!res.ok) return toast('No se pudo marcar como leída', 'error');
    await cargarTodo();
  } catch (e) { if (e.message !== 'Sesión expirada') toast('Error de conexión', 'error'); }
};

window.marcarInformado = async (id) => {
  if (typeof requirePermiso === 'function' && !requirePermiso('notificaciones.marcar')) return;
  try {
    const res = await apiFetch(`/api/notificaciones/${encodeURIComponent(id)}`, {
      method: 'PUT', body: JSON.stringify({ informada: true, leida: true })
    });
    if (!res.ok) return toast('No se pudo marcar como informada', 'error');
    await cargarTodo();
    toast('Cliente marcado como informado');
  } catch (e) { if (e.message !== 'Sesión expirada') toast('Error de conexión', 'error'); }
};

window.marcarTodasLeidas = async () => {
  if (typeof requirePermiso === 'function' && !requirePermiso('notificaciones.marcar')) return;
  const pendientes = NOTIFICACIONES.filter(x => !x.leida && x.tipo !== 'alerta_critica');
  if (pendientes.length === 0) return toast('No hay notificaciones pendientes', 'warning');
  let ok = 0;
  for (const n of pendientes) {
    try {
      const res = await apiFetch(`/api/notificaciones/${encodeURIComponent(n.id)}`, {
        method: 'PUT', body: JSON.stringify({ leida: true })
      });
      if (res.ok) ok++;
    } catch { /* seguir */ }
  }
  await cargarTodo();
  toast(`${ok} notificación(es) marcadas como leídas`);
};

// ==========================================================
// CLIENTES
// ==========================================================
function renderClientes() {
  const cont = $('#lista-clientes');
  if (!cont) return;

  let lista = USUARIOS.slice();
  const busqueda = ($('#busqueda-cliente')?.value || '').toLowerCase().trim();
  if (busqueda) {
    lista = lista.filter(u =>
      (u.nombre || '').toLowerCase().includes(busqueda) ||
      (u.email || '').toLowerCase().includes(busqueda)
    );
  }
  lista.sort((a, b) => (a.nombre || '').localeCompare(b.nombre || ''));

  const avisoGestor = esGestor()
    ? `<p style="background:#ecfeff;border:1px solid #a5f3fc;color:#155e75;padding:0.6rem;border-radius:8px;margin-bottom:1rem;font-size:0.85rem;grid-column:1/-1;">
         👤 Estás viendo solo <strong>tus clientes invitados</strong>.
       </p>`
    : '';

  if (lista.length === 0) {
    cont.innerHTML = avisoGestor + '<p>No hay clientes registrados' + (esGestor() ? ' por ti' : '') + '.</p>';
    return;
  }

  cont.innerHTML = avisoGestor + lista.map(u => {
    const reservasCliente = RESERVAS.filter(r => norm(r.email) === norm(u.email));
    const numReservas = reservasCliente.length;
    const totalGastado = reservasCliente
      .filter(r => r.estado !== 'cancelada' && r.estado !== 'cancelada_admin')
      .reduce((s, r) => s + Number(r.total || 0), 0);

    const puedeEditar = !(typeof puede === 'function') || puede('clientes.editar');
    const puedeEliminar = !(typeof puede === 'function') || puede('clientes.eliminar');

    return `
    <div class="item-card">
      <div class="item-header">
        <div class="item-title">👤 ${escapeHtml(u.nombre || 'Sin nombre')}</div>
        <span class="estado confirmada">Gestor ID: ${escapeHtml(u.gestorId || '—')}</span>
      </div>
      <div style="font-size:0.9rem; color:var(--muted);">
        Email: ${escapeHtml(u.email || '—')}<br>
        Reservas: ${numReservas} | Total gastado: ${totalGastado} CUP<br>
        Invitado por (ID): ${escapeHtml(u.gestorId || '—')}
      </div>
      <div class="item-actions">
        ${puedeEditar ? `<button type="button" class="btn-secondary"
            data-accion="editar-cliente" data-id="${escapeAttr(u.id)}">✏️ Editar</button>` : ''}
        ${puedeEliminar ? `<button type="button" class="btn-danger"
            data-accion="eliminar-cliente" data-id="${escapeAttr(u.id)}">🗑️</button>` : ''}
      </div>
    </div>`;
  }).join('');
}

$('#busqueda-cliente')?.addEventListener('input', renderClientes);

document.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-accion]');
  if (!btn) return;
  const accion = btn.dataset.accion;
  if (accion === 'editar-cliente') window.editarCliente(btn.dataset.id);
  else if (accion === 'eliminar-cliente') window.eliminarCliente(btn.dataset.id);
});

window.eliminarCliente = async (id) => {
  if (typeof requirePermiso === 'function' && !requirePermiso('clientes.eliminar')) return;
  if (!confirm('¿Eliminar este cliente permanentemente?')) return;
  try {
    const res = await apiFetch(`/api/usuarios/${encodeURIComponent(id)}`, { method: 'DELETE' });
    if (!res.ok) return toast('No se pudo eliminar el cliente', 'error');
    await cargarTodo();
    toast('Cliente eliminado');
  } catch (e) { if (e.message !== 'Sesión expirada') toast('Error de conexión', 'error'); }
};

window.editarCliente = (id) => {
  if (typeof requirePermiso === 'function' && !requirePermiso('clientes.editar')) return;
  const modal = document.getElementById('modal-cliente');
  if (!modal) return toast('Edición de cliente no disponible', 'error');

  const cliente = USUARIOS.find(u => u.id === id);
  if (!cliente) return toast('Cliente no encontrado', 'error');

  const setVal = (sel, val) => { const el = $(sel); if (el) el.value = val ?? ''; };
  setVal('#cliente-id', cliente.id);
  setVal('#cliente-nombre', cliente.nombre);
  setVal('#cliente-email', cliente.email);
  setVal('#cliente-telefono', cliente.telefono);

  const group = $('#cliente-gestor-group');
  const sel = $('#cliente-gestor');
  if (group && sel) {
    if (typeof esGestor === 'function' && esGestor()) {
      group.style.display = 'none';
      sel.innerHTML = '';
    } else {
      group.style.display = 'block';
      const gestores = (CREDENCIALES || []).filter(c => (c.rol || '').toLowerCase() === 'gestor');
      sel.innerHTML = '<option value="">-- Sin asignar --</option>' +
        gestores.map(c => `<option value="${c.id}" ${String(c.id) === String(cliente.gestorId) ? 'selected' : ''}>${escapeHtml(c.nombre || c.usuario)} (ID: ${c.id})</option>`).join('');
    }
  }

  $('#modal-titulo-cliente').textContent = 'Editar Cliente';
  modal.classList.add('open');
};

// ==========================================================
// GUAGUAS
// ==========================================================
function renderGuaguas() {
  const cont = $('#lista-guaguas');
  if (!cont) return;
  const fEstado = $('#filtro-estado-guagua')?.value || '';
  const fChofer = $('#filtro-chofer-guagua')?.value || '';
  const fRuta = $('#filtro-ruta-guagua')?.value || '';
  const fDesde = $('#filtro-fecha-desde-guagua')?.value || '';
  const fHasta = $('#filtro-fecha-hasta-guagua')?.value || '';
  const hayRango = !!(fDesde || fHasta);

  let lista = GUAGUAS_AGRUPADAS.map(g => ({ ...g }));
  if (fEstado) lista = lista.filter(g => g.estado === fEstado);
  if (fChofer === 'sin_chofer') lista = lista.filter(g => !CHOFERES.some(c => c.guaguaId === g.placa));
  else if (fChofer) lista = lista.filter(g => CHOFERES.some(c => c.guaguaId === g.placa && c.id === fChofer));
  if (fRuta === 'sin_origen') lista = lista.filter(g => !g.origen);
  if (fRuta === 'sin_destino') lista = lista.filter(g => !g.destino);
  if (fRuta === 'sin_ambos') lista = lista.filter(g => !g.origen && !g.destino);
  if (fRuta === 'completa') lista = lista.filter(g => g.origen && g.destino);

  if (hayRango) {
    lista = lista.map(g => ({
      ...g,
      fechasFiltradas: g.fechas.filter(f => {
        if (fDesde && f.fecha < fDesde) return false;
        if (fHasta && f.fecha > fHasta) return false;
        return true;
      })
    })).filter(g => g.fechasFiltradas.length > 0);
  }

  if (lista.length === 0) {
    cont.innerHTML = '<p>No hay guaguas que coincidan con los filtros.</p>';
    return;
  }
  cont.innerHTML = lista.map(g => renderTarjetaGuagua(g, hayRango)).join('');
}

function renderTarjetaGuagua(g, hayRango) {
  const hoyStr = hoyISO();
  const fechasAMostrar = hayRango ? g.fechasFiltradas : g.fechas;

  let claseColor = 'card-guagua-naranja';
  if (g.origen && g.destino) {
    const tieneChofer = CHOFERES.some(c => c.guaguaId === g.placa);
    claseColor = tieneChofer ? 'card-guagua-verde' : 'card-guagua-amarilla';
  }
  if (!g.origen || !g.destino) claseColor = 'card-guagua-roja';

  const choferAsignado = CHOFERES.find(c => c.guaguaId === g.placa);
  const imagen = g.imagen
    ? `<img src="${escapeHtml(g.imagen)}" alt="Guagua ${escapeHtml(g.placa)}"
            style="width:100%; height:100px; object-fit:cover; border-radius:8px; margin-bottom:0.5rem;" />`
    : '';

  let fechaDestacada = null;
  if (hayRango) {
    fechaDestacada = fechasAMostrar[0];
  } else {
    const futuras = fechasAMostrar.filter(f => f.fecha >= hoyStr).sort((a, b) => a.fecha.localeCompare(b.fecha));
    fechaDestacada = futuras[0] || [...fechasAMostrar].sort((a, b) => b.fecha.localeCompare(a.fecha))[0] || null;
  }

  let fechasHTML = '';
  if (hayRango) {
    fechasHTML = `
      <div class="fecha-actual">📅 ${fechasAMostrar.length} fecha(s) en el rango seleccionado</div>
      <details>
        <summary>Ver fechas del rango (${fechasAMostrar.length})</summary>
        <ul class="lista-fechas">
          ${fechasAMostrar.map(f => `<li>${formatFecha(f.fecha)} — ${f.asientosDisp}/${g.asientos} asientos</li>`).join('')}
        </ul>
      </details>`;
  } else {
    const total = fechasAMostrar.length;
    const ordenadas = [...fechasAMostrar].sort((a, b) => a.fecha.localeCompare(b.fecha));
    fechasHTML = `
      <div class="fecha-actual">
        📅 Próxima salida: <strong>${fechaDestacada ? formatFecha(fechaDestacada.fecha) : 'Sin programación'}</strong>
        ${fechaDestacada ? `— ${fechaDestacada.asientosDisp}/${g.asientos} asientos` : ''}
      </div>
      ${total > 1 ? `
        <details>
          <summary>Ver todas las fechas (${total})</summary>
          <ul class="lista-fechas">
            ${ordenadas.map(f => `<li>${formatFecha(f.fecha)} — ${f.asientosDisp}/${g.asientos} asientos</li>`).join('')}
          </ul>
        </details>` : ''}`;
  }

  return `
    <div class="item-card ${claseColor}">
      ${imagen}
      <div class="item-header">
        <div class="item-title">🚌 ${escapeHtml(g.placa)} (${escapeHtml(g.estado)})</div>
        <div class="item-price">${escapeHtml(g.precio)} ${escapeHtml(g.moneda)}</div>
      </div>
      <div style="font-size:0.9rem; color:var(--muted);">
        Ruta: ${escapeHtml(g.origen || '?')} → ${escapeHtml(g.destino || '?')}<br>
        Salida: ${escapeHtml(g.salida || '—')} | Dur: ${escapeHtml(g.duracion)}h | Asientos: ${escapeHtml(g.asientos)}<br>
        Chofer: ${choferAsignado ? escapeHtml(choferAsignado.nombre) : 'Sin asignar'}
        ${g.motivoTaller ? `<br>Motivo Taller: ${escapeHtml(g.motivoTaller)}` : ''}
      </div>
      ${fechasHTML}
      <div class="item-actions">
        <button type="button" class="btn-secondary" data-accion="editar-guagua" data-placa="${escapeAttr(g.placa)}">✏️ Editar</button>
        <button type="button" class="btn-danger" data-accion="eliminar-guagua" data-placa="${escapeAttr(g.placa)}">🗑️</button>
      </div>
    </div>`;
}

document.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-accion]');
  if (!btn) return;
  const accion = btn.dataset.accion;
  if (accion === 'editar-guagua') window.editarGuagua(btn.dataset.placa);
  else if (accion === 'eliminar-guagua') window.eliminarGuagua(btn.dataset.placa);
});

window.limpiarFiltrosGuaguas = () => {
  ['#filtro-estado-guagua','#filtro-chofer-guagua','#filtro-ruta-guagua',
   '#filtro-fecha-desde-guagua','#filtro-fecha-hasta-guagua'].forEach(sel => {
    const el = $(sel); if (el) el.value = '';
  });
  renderGuaguas();
};

['#filtro-estado-guagua','#filtro-chofer-guagua','#filtro-ruta-guagua',
 '#filtro-fecha-desde-guagua','#filtro-fecha-hasta-guagua'].forEach(sel => {
  const el = $(sel); if (el) el.addEventListener('change', renderGuaguas);
});

function poblarFiltroChoferes() {
  const sel = $('#filtro-chofer-guagua');
  if (!sel) return;
  const actual = sel.value;
  sel.innerHTML = '<option value="">Todos</option><option value="sin_chofer">Sin chofer asignado</option>' +
    CHOFERES.map(c => `<option value="${escapeHtml(c.id)}">${escapeHtml(c.nombre || 'Chofer')}</option>`).join('');
  if (actual && [...sel.options].some(o => o.value === actual)) sel.value = actual;
}

$('#btn-nueva-guagua')?.addEventListener('click', () => {
  if (typeof requirePermiso === 'function' && !requirePermiso('guaguas.crear')) return;
  $('#modal-titulo-guagua').textContent = 'Nueva Guagua';
  $('#g-aviso-edicion').style.display = 'none';
  $('#g-id').value = '';
  $('#g-placa').value = '';
  $('#g-placa').disabled = false;
  $('#g-origen').innerHTML = '<option value="">-- Sin Origen --</option>' +
    ORIGENES.map(o => `<option>${escapeHtml(o)}</option>`).join('');
  $('#g-destino').innerHTML = '<option value="">-- Sin Destino --</option>' +
    DESTINOS.map(d => `<option>${escapeHtml(d)}</option>`).join('');
  $('#g-precio').value = 1000; $('#g-moneda').value = 'CUP';
  $('#g-salida').value = '08:00'; $('#g-duracion').value = 2; $('#g-asientos').value = 40;
  $('#g-estado').value = 'funcionamiento'; $('#g-motivo-taller').value = '';
  $('#g-motivo-taller-div').style.display = 'none';
  $('#g-tipo-programacion').value = 'unico';
  $('#g-fechas-unicas').value = '';
  $$('.dia-rec').forEach(c => c.checked = false);
  $('#g-imagen').value = '';
  $('#g-foto-preview').style.display = 'none';
  fotoGuaguaBase64 = null;
  toggleTipoProgramacion();
  $('#modal-guagua').classList.add('open');
});

window.editarGuagua = (placa) => {
  if (typeof requirePermiso === 'function' && !requirePermiso('guaguas.editar')) return;
  const g = GUAGUAS_AGRUPADAS.find(x => x.placa === placa);
  if (!g) return toast('Guagua no encontrada', 'error');

  $('#modal-titulo-guagua').textContent = 'Editar Guagua';
  $('#g-aviso-edicion').style.display = 'block';
  $('#g-id').value = g.placa;
  $('#g-placa').value = g.placa;
  $('#g-placa').disabled = false;

  $('#g-origen').innerHTML = '<option value="">-- Sin Origen --</option>' +
    ORIGENES.map(o => `<option ${g.origen === o ? 'selected' : ''}>${escapeHtml(o)}</option>`).join('');
  $('#g-destino').innerHTML = '<option value="">-- Sin Destino --</option>' +
    DESTINOS.map(d => `<option ${g.destino === d ? 'selected' : ''}>${escapeHtml(d)}</option>`).join('');

  $('#g-precio').value = g.precio;
  $('#g-moneda').value = g.moneda;
  $('#g-salida').value = g.salida;
  $('#g-duracion').value = g.duracion;
  $('#g-asientos').value = g.asientos;
  $('#g-estado').value = g.estado;
  $('#g-motivo-taller').value = g.motivoTaller || '';
  toggleMotivoTaller();

  const fechasOrdenadas = g.fechas.map(f => f.fecha).sort();
  $('#g-fechas-unicas').value = fechasOrdenadas.join(', ');
  $('#g-tipo-programacion').value = 'unico';
  toggleTipoProgramacion();

  const imgInput = $('#g-imagen');
  if (imgInput) imgInput.value = g.imagen || '';
  if (g.imagen) {
    $('#g-foto-preview').src = g.imagen;
    $('#g-foto-preview').style.display = 'block';
    fotoGuaguaBase64 = g.imagen;
  } else {
    $('#g-foto-preview').style.display = 'none';
    fotoGuaguaBase64 = null;
  }
  $('#modal-guagua').classList.add('open');
};

function toggleMotivoTaller() {
  const div = $('#g-motivo-taller-div');
  if (div) div.style.display = $('#g-estado').value === 'taller' ? 'block' : 'none';
}
function toggleTipoProgramacion() {
  const tipo = $('#g-tipo-programacion').value;
  const u = $('#programacion-unica');
  const r = $('#programacion-recurrente');
  if (u) u.style.display = tipo === 'unico' ? 'block' : 'none';
  if (r) r.style.display = tipo === 'recurrente' ? 'block' : 'none';
}

$('#g-estado')?.addEventListener('change', toggleMotivoTaller);
$('#g-tipo-programacion')?.addEventListener('change', toggleTipoProgramacion);

$('#g-imagen')?.addEventListener('input', (e) => {
  const val = (e.target.value || '').trim();
  const preview = $('#g-foto-preview');
  if (!val) {
    fotoGuaguaBase64 = null;
    if (preview) { preview.src = ''; preview.style.display = 'none'; }
    return;
  }
  fotoGuaguaBase64 = val;
  if (preview) {
    preview.src = val;
    preview.style.display = 'block';
    preview.onerror = () => { preview.style.display = 'none'; };
    preview.onload = () => { preview.style.display = 'block'; };
  }
});

async function guardarGuagua() {
  if (typeof requirePermiso === 'function' && !requirePermiso($('#g-id').value ? 'guaguas.editar' : 'guaguas.crear')) return;

  const btnGuardar = document.querySelector('#modal-guagua .modal-footer .btn-primary');
  if (btnGuardar && btnGuardar.disabled) return;

  const idOriginal = $('#g-id').value.trim();
  const placa = $('#g-placa').value.trim();
  if (!placa) return toast('La placa es obligatoria', 'error');

  const salida = $('#g-salida').value;
  const duracion = Number($('#g-duracion').value);
  const asientosNuevos = Number($('#g-asientos').value);
  const origen = $('#g-origen').value;
  const destino = $('#g-destino').value;
  const precio = Number($('#g-precio').value);
  const moneda = $('#g-moneda').value;
  const estado = $('#g-estado').value;
  const motivoTaller = $('#g-motivo-taller').value;

  if (!salida) return toast('La hora de salida es obligatoria', 'error');
  if (!Number.isFinite(duracion) || duracion <= 0) return toast('Duración inválida', 'error');
  if (!Number.isFinite(asientosNuevos) || asientosNuevos <= 0) return toast('Asientos inválidos', 'error');
  if (!Number.isFinite(precio) || precio < 0) return toast('Precio inválido', 'error');

  let fechasAProgramar = [];
  if ($('#g-tipo-programacion').value === 'unico') {
    const texto = $('#g-fechas-unicas').value.trim();
    if (texto) fechasAProgramar = texto.split(',').map(f => f.trim()).filter(Boolean);
  } else {
    const diasSel = Array.from($$('.dia-rec:checked')).map(c => Number(c.value));
    if (diasSel.length === 0) return toast('Selecciona al menos un día de la semana', 'error');
    const hoy = new Date();
    const fin = new Date(); fin.setMonth(fin.getMonth() + 3);
    const cursor = new Date(hoy);
    while (cursor <= fin) {
      if (diasSel.includes(cursor.getDay())) {
        const yyyy = cursor.getFullYear();
        const mm = String(cursor.getMonth() + 1).padStart(2, '0');
        const dd = String(cursor.getDate()).padStart(2, '0');
        fechasAProgramar.push(`${yyyy}-${mm}-${dd}`);
      }
      cursor.setDate(cursor.getDate() + 1);
    }
  }

  fechasAProgramar = [...new Set(fechasAProgramar)].filter(f => /^\d{4}-\d{2}-\d{2}$/.test(f)).sort();
  if (fechasAProgramar.length === 0) return toast('Debes especificar al menos una fecha válida (YYYY-MM-DD)', 'error');

  try {
    if (btnGuardar) btnGuardar.disabled = true;

    if (idOriginal && idOriginal !== placa) {
      const res = await apiFetch(`/api/guaguas/${encodeURIComponent(idOriginal)}/cambiar-placa`, {
        method: 'PUT',
        body: JSON.stringify({ nuevaPlaca: placa })
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        toast('Error al cambiar la placa: ' + (err.error || res.status), 'error');
        return;
      }
    }

    if (idOriginal) {
      const res = await apiFetch(`/api/guaguas/${encodeURIComponent(placa)}`, {
        method: 'PUT',
        body: JSON.stringify({
          origen, destino, precio, moneda, salida, duracion,
          asientos: asientosNuevos, estado, motivoTaller,
          imagen: fotoGuaguaBase64 || ''
        })
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        toast(err.error || 'Error al actualizar la guagua', 'error');
        return;
      }
    }

    let fechasExistentes = new Set();
    if (idOriginal) {
      const g = GUAGUAS_AGRUPADAS.find(x => x.placa === placa);
      if (g) fechasExistentes = new Set(g.fechas.map(f => f.fecha));
    }

    let creadas = 0, errores = 0;
    for (const fecha of fechasAProgramar) {
      if (fechasExistentes.has(fecha)) continue;
      const body = {
        placa, fecha, origen, destino, precio, moneda, salida, duracion,
        asientos: asientosNuevos, estado, motivoTaller,
        imagen: fotoGuaguaBase64 || '',
        asientosDisp: asientosNuevos
      };
      try {
        const res = await apiFetch('/api/guaguas', { method: 'POST', body: JSON.stringify(body) });
        if (res.ok) creadas++;
        else errores++;
      } catch { errores++; }
    }

    $('#modal-guagua').classList.remove('open');
    await cargarTodo();
    if (errores > 0) {
      toast(`Guagua guardada. ${creadas} fecha(s) creadas, ${errores} con error.`, 'warning');
    } else {
      toast(idOriginal ? 'Guagua actualizada' : 'Guagua creada');
    }
  } catch (e) {
    if (e.message !== 'Sesión expirada') toast('Error de conexión', 'error');
  } finally {
    if (btnGuardar) btnGuardar.disabled = false;
  }
}

window.guardarGuagua = guardarGuagua;

window.eliminarGuagua = async (placa) => {
  if (typeof requirePermiso === 'function' && !requirePermiso('guaguas.eliminar')) return;
  if (!confirm(`¿Eliminar la guagua ${placa} y todas sus fechas?`)) return;
  try {
    const res = await apiFetch(`/api/guaguas/${encodeURIComponent(placa)}`, { method: 'DELETE' });
    if (!res.ok) return toast('No se pudo eliminar la guagua', 'error');
    await cargarTodo();
    toast('Guagua eliminada');
  } catch (e) { if (e.message !== 'Sesión expirada') toast('Error de conexión', 'error'); }
};

// ==========================================================
// CHOFERES
// ==========================================================
function renderChoferes() {
  const cont = $('#lista-choferes');
  if (!cont) return;
  if (CHOFERES.length === 0) { cont.innerHTML = '<p>No hay choferes registrados.</p>'; return; }
  cont.innerHTML = CHOFERES.map(c => `
    <div class="item-card">
      <div class="item-header">
        <div class="item-title">🧑‍✈️ ${escapeHtml(c.nombre || 'Sin nombre')}</div>
        <span class="estado confirmada">${escapeHtml(c.guaguaId || 'Sin guagua')}</span>
      </div>
      <div style="font-size:0.9rem; color:var(--muted);">
        Tel: ${escapeHtml(c.telefono || '—')} | CI: ${escapeHtml(c.ci || '—')}<br>
        Licencia: ${escapeHtml(c.licencia || '—')}
      </div>
      <div class="item-actions">
        <button type="button" class="btn-secondary" data-accion="editar-chofer" data-id="${escapeAttr(c.id)}">✏️ Editar</button>
        <button type="button" class="btn-danger" data-accion="eliminar-chofer" data-id="${escapeAttr(c.id)}">🗑️</button>
      </div>
    </div>`).join('');
}

document.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-accion]');
  if (!btn) return;
  const accion = btn.dataset.accion;
  if (accion === 'editar-chofer') window.editarChofer(btn.dataset.id);
  else if (accion === 'eliminar-chofer') window.eliminarChofer(btn.dataset.id);
});

window.eliminarChofer = async (id) => {
  if (typeof requirePermiso === 'function' && !requirePermiso('choferes.eliminar')) return;
  if (!confirm('¿Eliminar este chofer?')) return;
  try {
    const res = await apiFetch(`/api/choferes/${encodeURIComponent(id)}`, { method: 'DELETE' });
    if (!res.ok) return toast('No se pudo eliminar el chofer', 'error');
    await cargarTodo();
    toast('Chofer eliminado');
  } catch (e) { if (e.message !== 'Sesión expirada') toast('Error de conexión', 'error'); }
};

window.editarChofer = (id) => {
  if (typeof requirePermiso === 'function' && !requirePermiso('choferes.editar')) return;
  const modal = document.getElementById('modal-chofer');
  const c = CHOFERES.find(x => x.id === id);
  if (!modal || !c) return toast('Chofer no encontrado', 'error');

  const setVal = (sel, val) => { const el = $(sel); if (el) el.value = val ?? ''; };
  setVal('#chofer-id', c.id);
  setVal('#chofer-nombre', c.nombre);
  setVal('#chofer-telefono', c.telefono);
  setVal('#chofer-ci', c.ci);
  setVal('#chofer-licencia', c.licencia);
  setVal('#chofer-guagua', c.guaguaId);
  $('#modal-titulo-chofer').textContent = 'Editar Chofer';
  modal.classList.add('open');
};

// ==========================================================
// CREDENCIALES
// ==========================================================
function renderCredenciales() {
  const cont = $('#lista-credenciales');
  if (!cont) return;
  if (CREDENCIALES.length === 0) { cont.innerHTML = '<p>No hay credenciales.</p>'; return; }

  const esAdmin = CURRENT_USER && CURRENT_USER.rol === 'admin';
  const puedeEditar = esAdmin && (!(typeof puede === 'function') || puede('credenciales.editar'));
  const puedeEliminar = esAdmin && (!(typeof puede === 'function') || puede('credenciales.eliminar'));

  cont.innerHTML = CREDENCIALES.map(c => `
    <div class="item-card">
      <div class="item-header">
        <div class="item-title">🔑 ${escapeHtml(c.nombre || c.usuario)}</div>
        <span class="estado confirmada">${escapeHtml(c.rol || '—')}</span>
      </div>
      <div style="font-size:0.9rem; color:var(--muted);">
        Usuario: ${escapeHtml(c.usuario || '—')} | ID: ${escapeHtml(c.id || '—')}
      </div>
      ${(puedeEditar || puedeEliminar) ? `
      <div class="item-actions">
        ${puedeEditar ? `<button type="button" class="btn-secondary" data-accion="editar-credencial" data-id="${escapeAttr(c.id)}">✏️ Editar</button>` : ''}
        ${puedeEliminar ? `<button type="button" class="btn-danger" data-accion="eliminar-credencial" data-id="${escapeAttr(c.id)}">🗑️</button>` : ''}
      </div>` : ''}
    </div>`).join('');
}

document.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-accion]');
  if (!btn) return;
  const accion = btn.dataset.accion;
  if (accion === 'editar-credencial') window.editarCredencial(btn.dataset.id);
  else if (accion === 'eliminar-credencial') window.eliminarCredencial(btn.dataset.id);
});

window.editarCredencial = (id) => {
  if (typeof requirePermiso === 'function' && !requirePermiso('credenciales.editar')) return;
  const modal = document.getElementById('modal-credencial');
  const c = CREDENCIALES.find(x => x.id === id);
  if (!modal || !c) return toast('Credencial no encontrada', 'error');

  $('#cred-id').value = c.id;
  $('#cred-nombre').value = c.nombre || '';
  $('#cred-usuario').value = c.usuario || '';
  $('#cred-password').value = '';
  $('#cred-rol').value = c.rol || 'gestor';
  $('#modal-titulo-credencial').textContent = 'Editar Credencial';
  $('#cred-pass-hint').textContent = '(dejar vacío para mantener)';
  modal.classList.add('open');
};

window.eliminarCredencial = async (id) => {
  if (typeof requirePermiso === 'function' && !requirePermiso('credenciales.eliminar')) return;
  if (!confirm('¿Eliminar esta credencial permanentemente?')) return;
  try {
    const res = await apiFetch(`/api/credenciales/${encodeURIComponent(id)}`, { method: 'DELETE' });
    if (!res.ok) return toast('No se pudo eliminar la credencial', 'error');
    await cargarTodo();
    toast('Credencial eliminada');
  } catch (e) { if (e.message !== 'Sesión expirada') toast('Error de conexión', 'error'); }
};

// ==========================================================
// PERSONALIZAR PWA
// ==========================================================
function cargarConfigPWA() {
  if (!PWA_CONFIG) return;
  const setVal = (sel, val) => { const el = $(sel); if (el) el.value = val ?? ''; };
  setVal('#pwa-nombre', PWA_CONFIG.nombreApp);
  setVal('#pwa-icono', PWA_CONFIG.icono);
  setVal('#pwa-color', PWA_CONFIG.color);
  setVal('#pwa-imagen', PWA_CONFIG.imagenHero);
  setVal('#pwa-hero-titulo', PWA_CONFIG.heroTitulo);
  setVal('#pwa-hero-subtitulo', PWA_CONFIG.heroSubtitulo);
}
