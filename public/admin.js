// ==========================================
// ESTADO GLOBAL
// ==========================================
let GUAGUAS = [];                 
let GUAGUAS_AGRUPADAS = [];       
let RESERVAS = [], CREDENCIALES = [], USUARIOS = [], VALORACIONES = [];
let ORIGENES = [], DESTINOS = [], CHOFERES = [], NOTIFICACIONES = [];
let CURRENT_USER = null, PWA_CONFIG = {}, html5QrCode = null, reservaEscaneadaActual = null;
let audioCtx, audioInterval = null, pollingInterval = null, notifPollingInterval = null;
let fotoGuaguaBase64 = null, fotoChoferBase64 = null;

const $ = (s) => document.querySelector(s);
const $$ = (s) => document.querySelectorAll(s);

// ==========================================
// NORMALIZACIÓN (igual que en server.js)
// ==========================================
const norm = (s) => String(s || '').trim().toLowerCase();

// ==========================================
// TOKEN / SESIÓN
// ==========================================
const TOKEN_KEY = 'vp_admin_token';
const USER_KEY  = 'vp_admin_user';

function getToken() { return sessionStorage.getItem(TOKEN_KEY); }

function setSesion(token, usuario) {
  // Limpiar antes de guardar para evitar sesiones mezcladas
  sessionStorage.removeItem(TOKEN_KEY);
  sessionStorage.removeItem(USER_KEY);
  sessionStorage.setItem(TOKEN_KEY, token);
  sessionStorage.setItem(USER_KEY, JSON.stringify(usuario));
  CURRENT_USER = usuario;
}

function limpiarSesion() {
  sessionStorage.removeItem(TOKEN_KEY);
  sessionStorage.removeItem(USER_KEY);
  sessionStorage.removeItem('reservaEscaneadaActual');
  CURRENT_USER = null;
  // Limpiar estado en memoria para no mostrar datos de la sesión anterior
  USUARIOS = []; RESERVAS = []; NOTIFICACIONES = [];
  CREDENCIALES = []; VALORACIONES = [];
  GUAGUAS = []; GUAGUAS_AGRUPADAS = [];
  CHOFERES = []; ORIGENES = []; DESTINOS = [];
  PWA_CONFIG = {};
  reservaEscaneadaActual = null;
}

/**
 * fetch autenticado. Añade Bearer token y Content-Type si hay body.
 * Si 401 → limpia sesión y vuelve al login.
 */
async function apiFetch(url, opts = {}) {
  const token = getToken();
  const headers = {
    ...(opts.body ? { 'Content-Type': 'application/json' } : {}),
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
    ...(opts.headers || {})
  };
  const res = await fetch(url, { ...opts, headers });
  if (res.status === 401) {
    limpiarSesion();
    mostrarLogin();
    throw new Error('Sesión expirada');
  }
  return res;
}

function mostrarLogin() {
  const app = $('#app');
  const login = $('#login-screen');
  if (app) app.classList.remove('visible');
  if (login) login.classList.remove('hidden');
}

function mostrarApp() {
  const app = $('#app');
  const login = $('#login-screen');
  if (app) app.classList.add('visible');
  if (login) login.classList.add('hidden');
}

// ==========================================
// UTILIDADES
// ==========================================
function hoyISO() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`;
}

function formatFecha(str) {
  if (!str) return '?';
  const partes = String(str).split('-');
  if (partes.length !== 3) return str;
  const [y, m, d] = partes.map(Number);
  const dias = ['Dom','Lun','Mar','Mié','Jue','Vie','Sáb'];
  const fecha = new Date(y, m - 1, d);
  return `${dias[fecha.getDay()]} ${String(d).padStart(2,'0')}/${String(m).padStart(2,'0')}/${y}`;
}

function escapeHtml(str) {
  if (str == null) return '';
  return String(str).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

// ==========================================
// FILTRO POR GESTOR (defensa en profundidad)
// El backend ya filtra, pero esto protege ante
// respuestas inesperadas o versiones viejas.
// ==========================================
function esGestorRestringido() {
  return !!(CURRENT_USER && CURRENT_USER.rol === 'gestor' && CURRENT_USER.usuario);
}

function clientesVisibles() {
  if (!esGestorRestringido()) return USUARIOS;
  const g = norm(CURRENT_USER.usuario);
  return USUARIOS.filter(u => norm(u.gestorCodigo) === g);
}

function reservasVisibles() {
  if (!esGestorRestringido()) return RESERVAS;
  const g = norm(CURRENT_USER.usuario);
  const emailsVisibles = new Set(clientesVisibles().map(u => norm(u.email)));
  return RESERVAS.filter(r => {
    if (r.gestorCodigo) return norm(r.gestorCodigo) === g;
    return emailsVisibles.has(norm(r.email));
  });
}

function puedeGestionarReserva(reserva) {
  if (!CURRENT_USER) return false;
  if (CURRENT_USER.rol === 'admin') return true;
  if (CURRENT_USER.rol === 'gestor') {
    const g = norm(CURRENT_USER.usuario);
    if (reserva.gestorCodigo) return norm(reserva.gestorCodigo) === g;
    const emailsVisibles = new Set(clientesVisibles().map(u => norm(u.email)));
    return emailsVisibles.has(norm(reserva.email));
  }
  return false;
}

function notificacionesVisibles() {
  if (!esGestorRestringido()) return NOTIFICACIONES;
  const misReservas = reservasVisibles();
  const emails = new Set(misReservas.map(r => norm(r.email)));
  const codigos = new Set(misReservas.map(r => r.codigo).filter(Boolean));
  return NOTIFICACIONES.filter(n => {
    if (n.tipo === 'alerta_critica') return false;
    if (n.email && emails.has(norm(n.email))) return true;
    if (n.codigoReserva && codigos.has(n.codigoReserva)) return true;
    return false;
  });
}

// ==========================================
// AGRUPACIÓN DE GUAGUAS
// ==========================================
function agruparGuaguas() {
  if (!GUAGUAS || GUAGUAS.length === 0) { GUAGUAS_AGRUPADAS = []; return; }
  if (Array.isArray(GUAGUAS[0].fechas)) {
    GUAGUAS_AGRUPADAS = GUAGUAS.map(g => ({
      ...g,
      placa: g.placa || g.id,
      fechas: [...g.fechas].sort((a,b) => a.fecha.localeCompare(b.fecha))
    }));
    return;
  }
  const mapa = new Map();
  for (const fila of GUAGUAS) {
    const placa = fila.placa || fila.id;
    if (!mapa.has(placa)) {
      mapa.set(placa, {
        id: placa, placa: placa, origen: fila.origen || '', destino: fila.destino || '',
        precio: fila.precio || 0, moneda: fila.moneda || 'CUP', salida: fila.salida || '',
        duracion: fila.duracion || 0, asientos: fila.asientos || 0,
        estado: fila.estado || 'funcionamiento', motivoTaller: fila.motivoTaller || '',
        imagen: fila.imagen || '', fechas: []
      });
    }
    const grupo = mapa.get(placa);
    if (fila.fecha) {
      grupo.fechas.push({ fecha: fila.fecha, asientosDisp: fila.asientosDisp ?? fila.asientos ?? 0, idFilaOriginal: fila.id });
    }
  }
  for (const g of mapa.values()) g.fechas.sort((a,b) => a.fecha.localeCompare(b.fecha));
  GUAGUAS_AGRUPADAS = Array.from(mapa.values()).sort((a,b) => a.placa.localeCompare(b.placa));
}

// ==========================================
// SONIDO Y NOTIFICACIONES
// ==========================================
function iniciarAudio() { if (!audioCtx) audioCtx = new (window.AudioContext || window.webkitAudioContext)(); }
function reproducirSonido() {
  if (!audioCtx) iniciarAudio();
  const osc = audioCtx.createOscillator();
  const gain = audioCtx.createGain();
  osc.connect(gain); gain.connect(audioCtx.destination);
  osc.type = 'sine'; osc.frequency.setValueAtTime(880, audioCtx.currentTime);
  gain.gain.setValueAtTime(0.1, audioCtx.currentTime);
  gain.gain.exponentialRampToValueAtTime(0.001, audioCtx.currentTime + 0.5);
  osc.start(); osc.stop(audioCtx.currentTime + 0.5);
}

function chequearNotificaciones() {
  const visibles = notificacionesVisibles();
  const noLeidas = visibles.filter(n => !n.leida);
  const badge = $('#notif-badge');
  if (!badge) return;
  if (noLeidas.length > 0) {
    badge.textContent = noLeidas.length;
    badge.style.display = 'inline-block';
    const cnt = $('#toast-count'); if (cnt) cnt.textContent = noLeidas.length;
    const banner = $('#toast-banner'); if (banner) banner.style.display = 'block';
    if (!audioInterval) { reproducirSonido(); audioInterval = setInterval(reproducirSonido, 300000); }
  } else {
    badge.style.display = 'none';
    const banner = $('#toast-banner'); if (banner) banner.style.display = 'none';
    if (audioInterval) { clearInterval(audioInterval); audioInterval = null; }
  }
}

// ==========================================
// LOGIN / LOGOUT
// ==========================================
const btnLogin = $('#btn-login');
if (btnLogin) {
  btnLogin.addEventListener('click', async () => {
    const usuario = ($('#login-user').value || '').trim();
    const password = $('#login-pass').value || '';
    if (!usuario || !password) return alert('Completa usuario y contraseña');

    try {
      const res = await fetch('/api/auth/login-admin', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ usuario, password })
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) return alert(data.error || 'Credenciales incorrectas');

      setSesion(data.token, data.usuario);
      iniciarPanel();
    } catch {
      alert('Error de conexión');
    }
  });
}

async function iniciarPanel() {
  iniciarAudio();
  mostrarApp();
  await cargarTodo();
  chequearNotificaciones();
  if (pollingInterval) clearInterval(pollingInterval);
  pollingInterval = setInterval(async () => { if (!document.hidden) await cargarTodo(); }, 30000);
  if (notifPollingInterval) clearInterval(notifPollingInterval);
  notifPollingInterval = setInterval(chequearNotificaciones, 15000);
  if (typeof aplicarPermisosUI === 'function') aplicarPermisosUI();
}

$('#btn-logout').addEventListener('click', async () => {
  try { await apiFetch('/api/auth/logout', { method: 'POST' }); } catch { /* ignorar */ }
  limpiarSesion();
  mostrarLogin();
  if (audioInterval) { clearInterval(audioInterval); audioInterval = null; }
  if (pollingInterval) { clearInterval(pollingInterval); pollingInterval = null; }
  if (notifPollingInterval) { clearInterval(notifPollingInterval); notifPollingInterval = null; }
  if (html5QrCode) { html5QrCode.stop().then(() => { html5QrCode.clear(); html5QrCode = null; }).catch(()=>{}); }
  const u = $('#login-user'); if (u) u.value = '';
  const p = $('#login-pass'); if (p) p.value = '';
});

// Restaurar sesión al cargar
window.addEventListener('DOMContentLoaded', () => {
  const token = getToken();
  const userRaw = sessionStorage.getItem(USER_KEY);
  if (token && userRaw) {
    try {
      CURRENT_USER = JSON.parse(userRaw);
      iniciarPanel();
    } catch { limpiarSesion(); mostrarLogin(); }
  } else {
    mostrarLogin();
  }
});

// ==========================================
// NAVEGACIÓN UI
// ==========================================
$('#btn-menu').addEventListener('click', () => { $('#sidebar').classList.add('open'); $('#sidebar-overlay').classList.add('open'); });
$('#btn-close-sidebar').addEventListener('click', () => { $('#sidebar').classList.remove('open'); $('#sidebar-overlay').classList.remove('open'); });
$('#sidebar-overlay').addEventListener('click', () => { $('#sidebar').classList.remove('open'); $('#sidebar-overlay').classList.remove('open'); });

$$('.nav-item').forEach(btn => {
  btn.addEventListener('click', () => {
    $$('.nav-item').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
    $$('.view').forEach(v => v.classList.remove('active'));
    const vista = $(`#view-${btn.dataset.view}`);
    if (vista) vista.classList.add('active');
    const title = $('#topbar-title'); if (title) title.textContent = btn.textContent.trim();
    if (btn.dataset.view !== 'escaner' && html5QrCode) {
      html5QrCode.stop().then(() => { html5QrCode.clear(); html5QrCode = null; }).catch(()=>{});
    }
    if (btn.dataset.view === 'escaner') {
      setTimeout(() => { const r = $('#qr-resultado'); if (r) r.style.display = 'none'; iniciarEscaner(); }, 300);
    }
    if (window.innerWidth < 768) { $('#sidebar').classList.remove('open'); $('#sidebar-overlay').classList.remove('open'); }
  });
});

const toastBanner = $('#toast-banner');
if (toastBanner) toastBanner.addEventListener('click', () => document.querySelector('[data-view="notificaciones"]')?.click());

document.querySelectorAll('[data-close-modal]').forEach(btn => {
  btn.addEventListener('click', () => {
    const m = document.getElementById(btn.dataset.closeModal);
    if (m) m.classList.remove('open');
  });
});

// ==========================================
// CARGA DE DATOS
// ==========================================
async function fetchSafe(url, fallback) {
  try {
    const res = await apiFetch(url);
    if (!res.ok) throw new Error(url);
    return await res.json();
  } catch (e) {
    if (e.message === 'Sesión expirada') throw e;
    return fallback;
  }
}

async function cargarTodo() {
  try {
    GUAGUAS        = await fetchSafe('/api/guaguas', []);
    RESERVAS       = await fetchSafe('/api/reservas', []);
    CREDENCIALES   = await fetchSafe('/api/credenciales', []);
    USUARIOS       = await fetchSafe('/api/usuarios', []);
    VALORACIONES   = await fetchSafe('/api/valoraciones', []);
    ORIGENES       = await fetchSafe('/api/origenes', []);
    DESTINOS       = await fetchSafe('/api/destinos', []);
    CHOFERES       = await fetchSafe('/api/choferes', []);
    NOTIFICACIONES = await fetchSafe('/api/notificaciones', []);
    PWA_CONFIG     = (await fetchSafe('/api/config', {})) || {};

    // 🚨 Detección de fuga: si soy gestor y el backend me devolvió clientes ajenos,
    // filtramos de emergencia y avisamos en consola.
    if (esGestorRestringido()) {
      const g = norm(CURRENT_USER.usuario);
      const ajenos = USUARIOS.filter(u => norm(u.gestorCodigo) && norm(u.gestorCodigo) !== g);
      if (ajenos.length > 0) {
        console.error('🚨 BACKEND NO FILTRÓ. Clientes ajenos recibidos:', ajenos);
        USUARIOS = USUARIOS.filter(u => !norm(u.gestorCodigo) || norm(u.gestorCodigo) === g);
      }
    }

    agruparGuaguas();
    renderDashboard(); renderRutas(); renderGuaguas(); renderChoferes();
    renderReservas(); renderClientes(); renderCredenciales(); renderNotificaciones();
    cargarConfigPWA(); chequearNotificaciones();
    if (typeof aplicarPermisosUI === 'function') aplicarPermisosUI();
  } catch (e) {
    if (e.message !== 'Sesión expirada') console.error('cargarTodo:', e);
  }
}

function renderDashboard() {
  const activas = GUAGUAS_AGRUPADAS.filter(g => g.estado === 'funcionamiento').length;
  const pendientes = reservasVisibles().filter(r => r.estado === 'pendiente').length;
  const s1 = $('#stat-guaguas'); if (s1) s1.textContent = activas;
  const s2 = $('#stat-reservas'); if (s2) s2.textContent = pendientes;

  const aviso = $('#aviso-gestor');
  if (aviso) {
    if (esGestorRestringido()) {
      aviso.textContent = `👤 Modo gestor: solo ves tus clientes y sus reservas.`;
      aviso.style.display = 'block';
    } else {
      aviso.style.display = 'none';
    }
  }
}

// ==========================================
// RUTAS (ORÍGENES Y DESTINOS)
// ==========================================
function renderRutas() {
  const lo = $('#lista-origenes');
  if (lo) lo.innerHTML = ORIGENES.map(o => `
    <div style="display:flex; justify-content:space-between; padding:0.5rem; border-bottom:1px solid var(--border);">
      ${escapeHtml(o)} <button class="btn-danger" style="padding:0.2rem 0.5rem; font-size:0.7rem;" onclick="eliminarOrigen('${escapeHtml(o)}')">🗑️</button>
    </div>`).join('');
  const ld = $('#lista-destinos');
  if (ld) ld.innerHTML = DESTINOS.map(d => `
    <div style="display:flex; justify-content:space-between; padding:0.5rem; border-bottom:1px solid var(--border);">
      ${escapeHtml(d)} <button class="btn-danger" style="padding:0.2rem 0.5rem; font-size:0.7rem;" onclick="eliminarDestino('${escapeHtml(d)}')">🗑️</button>
    </div>`).join('');
}

window.agregarOrigen = async () => {
  if (typeof requirePermiso === 'function' && !requirePermiso('rutas.crear')) return;
  const el = $('#nuevo-origen-input');
  const val = (el?.value || '').trim();
  if (!val) return;
  await apiFetch('/api/origenes', { method: 'POST', body: JSON.stringify({ nombre: val }) });
  if (el) el.value = '';
  cargarTodo();
};

window.agregarDestino = async () => {
  if (typeof requirePermiso === 'function' && !requirePermiso('rutas.crear')) return;
  const el = $('#nuevo-destino-input');
  const val = (el?.value || '').trim();
  if (!val) return;
  await apiFetch('/api/destinos', { method: 'POST', body: JSON.stringify({ nombre: val }) });
  if (el) el.value = '';
  cargarTodo();
};

window.eliminarOrigen = async (nombre) => {
  if (typeof requirePermiso === 'function' && !requirePermiso('rutas.eliminar')) return;
  if (confirm(`¿Eliminar el origen "${nombre}"?`)) {
    await apiFetch(`/api/origenes/${encodeURIComponent(nombre)}`, { method: 'DELETE' });
    cargarTodo();
  }
};

window.eliminarDestino = async (nombre) => {
  if (typeof requirePermiso === 'function' && !requirePermiso('rutas.eliminar')) return;
  if (confirm(`¿Eliminar el destino "${nombre}"?`)) {
    await apiFetch(`/api/destinos/${encodeURIComponent(nombre)}`, { method: 'DELETE' });
    cargarTodo();
  }
};

// ==========================================
// RESERVAS
// ==========================================
function renderReservas() {
  const contenedor = $('#lista-reservas');
  if (!contenedor) return;
  const filtroFecha = $('#filtro-fecha-reserva')?.value;
  let lista = reservasVisibles();
  if (filtroFecha) lista = lista.filter(r => r.fechaViaje === filtroFecha);

  lista.sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0));

  const avisoGestor = esGestorRestringido()
    ? `<p style="background:#ecfeff;border:1px solid #a5f3fc;color:#155e75;padding:0.6rem;border-radius:8px;margin-bottom:1rem;font-size:0.85rem;">
         👤 Estás viendo solo las reservas de <strong>tus clientes invitados</strong>.
       </p>`
    : '';

  contenedor.innerHTML = avisoGestor + (lista.map(r => {
    const g = GUAGUAS_AGRUPADAS.find(x => x.placa === r.guaguaId);
    const gestionable = puedeGestionarReserva(r);

    let botonesAccion = '';
    if (gestionable) {
      if (r.estado === 'pendiente') {
        botonesAccion = `
          <button class="btn-primary" style="background:var(--success); flex:1;" onclick="cambiarEstadoReserva('${r.id}', 'confirmada')">✅ Aceptar</button>
          <button class="btn-danger" style="flex:1;" onclick="abrirMotivo('${r.id}', 'rechazada')">❌ Rechazar</button>
        `;
      } else if (r.estado === 'confirmada') {
        botonesAccion = `
          <button class="btn-danger" style="flex:1;" onclick="abrirMotivo('${r.id}', 'cancelada_admin')">🚫 Cancelar Reserva</button>
        `;
      }
    }

    let motivoHtml = '';
    if (r.motivoCancelacion) {
      motivoHtml = `<p style="font-size:0.8rem; color:var(--danger); margin-top:0.5rem; background:#fef2f2; padding:0.4rem; border-radius:4px;"><strong>Motivo:</strong> ${escapeHtml(r.motivoCancelacion)}</p>`;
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
        Pasajeros: ${r.cantidad} | Total: ${r.total} ${escapeHtml(r.moneda)}<br>
        Email: ${escapeHtml(r.email)} | Tel: ${escapeHtml(r.telefono || 'N/A')}
      </div>
      ${motivoHtml}
      <div class="item-actions">
        ${botonesAccion}
        ${gestionable ? `<button class="btn-secondary" style="flex:0.5;" onclick="eliminarReserva('${r.id}')">🗑️</button>` : ''}
      </div>
    </div>`;
  }).join('') || '<p>No hay reservas registradas.</p>');
}

window.cambiarEstadoReserva = async (id, nuevoEstado) => {
  if (typeof requirePermiso === 'function' && !requirePermiso('reservas.gestionar')) return;
  const reserva = RESERVAS.find(r => r.id === id);
  if (!reserva) return;
  if (!puedeGestionarReserva(reserva)) { alert('⛔ Esta reserva no pertenece a tus clientes.'); return; }
  if (!confirm(`¿Estás seguro de cambiar el estado a "${nuevoEstado}"?`)) return;

  try {
    await apiFetch(`/api/reservas/${id}`, {
      method: 'PUT',
      body: JSON.stringify({ estado: nuevoEstado })
    });
    await apiFetch('/api/notificaciones', {
      method: 'POST',
      body: JSON.stringify({
        tipo: 'info',
        mensaje: `Reserva ${reserva.codigo} marcada como ${nuevoEstado}.`,
        cliente: reserva.nombre,
        email: reserva.email,
        codigoReserva: reserva.codigo,
        gestorCodigo: reserva.gestorCodigo || null
      })
    });
    cargarTodo();
  } catch (e) {
    if (e.message !== 'Sesión expirada') alert('Error al actualizar reserva');
  }
};

window.abrirMotivo = (id, accion) => {
  if (typeof requirePermiso === 'function' && !requirePermiso('reservas.gestionar')) return;
  const reserva = RESERVAS.find(r => r.id === id);
  if (!reserva) return;
  if (!puedeGestionarReserva(reserva)) { alert('⛔ Esta reserva no pertenece a tus clientes.'); return; }
  $('#motivo-reserva-id').value = id;
  $('#motivo-accion').value = accion;
  $('#modal-motivo-titulo').textContent = accion === 'rechazada' ? 'Rechazar Reserva' : 'Cancelar Reserva';
  $('#motivo-texto').value = '';
  $('#modal-motivo').classList.add('open');
};

window.confirmarCambioEstadoConMotivo = async () => {
  if (typeof requirePermiso === 'function' && !requirePermiso('reservas.gestionar')) return;
  const id = $('#motivo-reserva-id').value;
  const accion = $('#motivo-accion').value;
  const motivo = ($('#motivo-texto').value || '').trim();
  if (!motivo) return alert('Debes escribir un motivo para continuar.');

  const reserva = RESERVAS.find(r => r.id === id);
  if (!reserva) return;
  if (!puedeGestionarReserva(reserva)) { alert('⛔ Esta reserva no pertenece a tus clientes.'); return; }

  try {
    await apiFetch(`/api/reservas/${id}`, {
      method: 'PUT',
      body: JSON.stringify({ estado: accion, motivoCancelacion: motivo })
    });

    await apiFetch('/api/notificaciones', {
      method: 'POST',
      body: JSON.stringify({
        tipo: 'reserva_afectada',
        mensaje: `Reserva ${reserva.codigo} ${accion === 'rechazada' ? 'rechazada' : 'cancelada'} por el administrador. Motivo: ${motivo}`,
        cliente: reserva.nombre,
        email: reserva.email,
        codigoReserva: reserva.codigo,
        gestorCodigo: reserva.gestorCodigo || null
      })
    });

    $('#modal-motivo').classList.remove('open');
    cargarTodo();
  } catch (e) {
    if (e.message !== 'Sesión expirada') alert('Error al procesar');
  }
};

window.eliminarReserva = async (id) => {
  if (typeof requirePermiso === 'function' && !requirePermiso('reservas.eliminar')) return;
  const reserva = RESERVAS.find(r => r.id === id);
  if (!reserva) return;
  if (!puedeGestionarReserva(reserva)) { alert('⛔ Esta reserva no pertenece a tus clientes.'); return; }
  if (confirm('¿Eliminar esta reserva permanentemente?')) {
    await apiFetch(`/api/reservas/${id}`, { method: 'DELETE' });
    cargarTodo();
  }
};

// ==========================================
// NOTIFICACIONES
// ==========================================
function renderNotificaciones() {
  const cont = $('#lista-notificaciones');
  if (!cont) return;
  const visibles = notificacionesVisibles();
  if (visibles.length === 0) { cont.innerHTML = '<p>No hay notificaciones.</p>'; return; }

  const listaOrdenada = [...visibles].sort((a, b) => new Date(b.fecha || 0) - new Date(a.fecha || 0));

  cont.innerHTML = listaOrdenada.map(n => {
    const esCritica = n.tipo === 'alerta_critica';
    const esNuevaReserva = n.tipo === 'nueva_reserva';
    const noLeida = !n.leida;

    let clientesHtml = '';
    if ((n.tipo === 'reserva_afectada' || esNuevaReserva) && n.cliente) {
      clientesHtml = `
        <div class="cliente-afectado">
          <span>${escapeHtml(n.cliente)} ${n.email ? `(${escapeHtml(n.email)})` : ''} ${n.codigoReserva ? `- Código: ${escapeHtml(n.codigoReserva)}` : ''}</span>
          <button class="btn-secondary" style="padding: 0.2rem 0.5rem; font-size: 0.7rem;" onclick="marcarInformado('${n.id}')">${n.informada ? '✅ Informado' : 'Marcar Informado'}</button>
        </div>`;
    }

    return `
    <div class="item-card notif-card ${noLeida ? 'no-leida' : ''} ${esCritica ? 'critica' : ''}">
      <div class="item-header">
        <div class="item-title">${esCritica ? '🚨 Alerta Crítica' : esNuevaReserva ? '🎫 Nueva Reserva' : '🔔 Notificación'}</div>
        <span class="estado ${noLeida ? 'pendiente' : 'confirmada'}">${noLeida ? 'No Leída' : 'Leída'}</span>
      </div>
      <p style="margin: 0.5rem 0; font-size: 0.9rem;">${escapeHtml(n.mensaje)}</p>
      ${clientesHtml}
      <div class="notif-actions">
        ${esNuevaReserva ? `<button class="btn-primary" style="padding: 0.3rem 0.8rem; font-size: 0.8rem;" onclick="document.querySelector('[data-view=\\'reservas\\']').click()">Ir a Reservas</button>` : ''}
        ${noLeida ? `<button class="btn-secondary" onclick="marcarLeida('${n.id}')">Marcar como leída</button>` : ''}
      </div>
    </div>`;
  }).join('');
}

window.marcarLeida = async (id) => {
  if (typeof requirePermiso === 'function' && !requirePermiso('notificaciones.marcar')) return;
  await apiFetch(`/api/notificaciones/${id}`, { method: 'PUT', body: JSON.stringify({ leida: true }) });
  cargarTodo();
};

window.marcarInformado = async (id) => {
  if (typeof requirePermiso === 'function' && !requirePermiso('notificaciones.marcar')) return;
  await apiFetch(`/api/notificaciones/${id}`, { method: 'PUT', body: JSON.stringify({ informada: true, leida: true }) });
  cargarTodo();
};

window.marcarTodasLeidas = async () => {
  if (typeof requirePermiso === 'function' && !requirePermiso('notificaciones.marcar')) return;
  const pendientes = notificacionesVisibles().filter(x => !x.leida && x.tipo !== 'alerta_critica');
  for (const n of pendientes) {
    await apiFetch(`/api/notificaciones/${n.id}`, { method: 'PUT', body: JSON.stringify({ leida: true }) });
  }
  cargarTodo();
};

// ==========================================
// CLIENTES
// ==========================================
function renderClientes() {
  const cont = $('#lista-clientes');
  if (!cont) return;

  let lista = clientesVisibles().slice();
  const busqueda = ($('#busqueda-cliente')?.value || '').toLowerCase().trim();
  if (busqueda) {
    lista = lista.filter(u =>
      (u.nombre || '').toLowerCase().includes(busqueda) ||
      (u.email || '').toLowerCase().includes(busqueda)
    );
  }
  lista.sort((a, b) => (a.nombre || '').localeCompare(b.nombre || ''));

  const avisoGestor = esGestorRestringido()
    ? `<p style="background:#ecfeff;border:1px solid #a5f3fc;color:#155e75;padding:0.6rem;border-radius:8px;margin-bottom:1rem;font-size:0.85rem;">
         👤 Estás viendo solo <strong>tus clientes invitados</strong>.
       </p>`
    : '';

  if (lista.length === 0) {
    cont.innerHTML = avisoGestor + '<p>No hay clientes registrados' + (esGestorRestringido() ? ' por ti' : '') + '.</p>';
    return;
  }

  cont.innerHTML = avisoGestor + lista.map(u => {
    const reservasCliente = reservasVisibles().filter(r => norm(r.email) === norm(u.email));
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
        <span class="estado confirmada">${escapeHtml(u.gestorCodigo || '—')}</span>
      </div>
      <div style="font-size:0.9rem; color:var(--muted);">
        Email: ${escapeHtml(u.email || '—')}<br>
        Reservas: ${numReservas} | Total gastado: ${totalGastado} CUP<br>
        Invitado por: ${escapeHtml(u.gestorCodigo || '—')}
      </div>
      <div class="item-actions">
        ${puedeEditar ? `<button class="btn-secondary" onclick="editarCliente('${escapeHtml(u.id)}')">✏️ Editar</button>` : ''}
        ${puedeEliminar ? `<button class="btn-danger" onclick="eliminarCliente('${escapeHtml(u.id)}')">🗑️</button>` : ''}
      </div>
    </div>`;
  }).join('');
}

const inputBusquedaCliente = $('#busqueda-cliente');
if (inputBusquedaCliente) inputBusquedaCliente.addEventListener('input', renderClientes);

window.eliminarCliente = async (id) => {
  if (typeof requirePermiso === 'function' && !requirePermiso('clientes.eliminar')) return;
  if (esGestorRestringido()) {
    const cliente = USUARIOS.find(u => u.id === id);
    if (!cliente || norm(cliente.gestorCodigo) !== norm(CURRENT_USER.usuario)) {
      alert('⛔ Este cliente no fue invitado por ti.');
      return;
    }
  }
  if (confirm('¿Eliminar este cliente permanentemente?')) {
    await apiFetch(`/api/usuarios/${id}`, { method: 'DELETE' });
    cargarTodo();
  }
};

window.editarCliente = (id) => {
  if (typeof requirePermiso === 'function' && !requirePermiso('clientes.editar')) return;
  if (esGestorRestringido()) {
    const cliente = USUARIOS.find(u => u.id === id);
    if (!cliente || norm(cliente.gestorCodigo) !== norm(CURRENT_USER.usuario)) {
      alert('⛔ Este cliente no fue invitado por ti.');
      return;
    }
  }
  const modal = document.getElementById('modal-cliente');
  if (modal) {
    const cliente = USUARIOS.find(u => u.id === id);
    if (cliente) {
      const setVal = (sel, val) => { const el = $(sel); if (el) el.value = val ?? ''; };
      setVal('#cliente-id', cliente.id);
      setVal('#cliente-nombre', cliente.nombre);
      setVal('#cliente-email', cliente.email);
      setVal('#cliente-telefono', cliente.telefono);
      modal.classList.add('open');
    }
  } else {
    alert('Edición de cliente no disponible en esta vista.');
  }
};

// ==========================================
// GUAGUAS
// ==========================================
function renderGuaguas() {
  const cont = $('#lista-guaguas');
  if (!cont) return;
  const fEstado = $('#filtro-estado-guagua').value;
  const fChofer = $('#filtro-chofer-guagua').value;
  const fRuta = $('#filtro-ruta-guagua').value;
  const fDesde = $('#filtro-fecha-desde-guagua').value;
  const fHasta = $('#filtro-fecha-hasta-guagua').value;
  const hayRango = !!(fDesde || fHasta);

  let lista = GUAGUAS_AGRUPADAS.map(g => ({ ...g }));
  if (fEstado) lista = lista.filter(g => g.estado === fEstado);
  if (fChofer === 'sin_chofer') lista = lista.filter(g => !CHOFERES.some(c => c.guaguaId === g.placa));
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
    ? `<img src="${g.imagen}" style="width:100%; height:100px; object-fit:cover; border-radius:8px; margin-bottom:0.5rem;" />`
    : '';

  let fechaDestacada = null;
  if (hayRango) {
    fechaDestacada = fechasAMostrar[0];
  } else {
    const futuras = fechasAMostrar
      .filter(f => f.fecha >= hoyStr)
      .sort((a,b) => a.fecha.localeCompare(b.fecha));
    fechaDestacada = futuras[0] || [...fechasAMostrar].sort((a,b) => b.fecha.localeCompare(a.fecha))[0] || null;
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
    const ordenadas = [...fechasAMostrar].sort((a,b) => a.fecha.localeCompare(b.fecha));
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
        <div class="item-price">${g.precio} ${escapeHtml(g.moneda)}</div>
      </div>
      <div style="font-size:0.9rem; color:var(--muted);">
        Ruta: ${escapeHtml(g.origen || '?')} → ${escapeHtml(g.destino || '?')}<br>
        Salida: ${escapeHtml(g.salida || '—')} | Dur: ${g.duracion}h | Asientos: ${g.asientos}<br>
        Chofer: ${choferAsignado ? escapeHtml(choferAsignado.nombre) : 'Sin asignar'}
        ${g.motivoTaller ? `<br>Motivo Taller: ${escapeHtml(g.motivoTaller)}` : ''}
      </div>
      ${fechasHTML}
      <div class="item-actions">
        <button class="btn-secondary" onclick="editarGuagua('${escapeHtml(g.placa)}')">✏️ Editar</button>
        <button class="btn-danger" onclick="eliminarGuagua('${escapeHtml(g.placa)}')">🗑️</button>
      </div>
    </div>`;
}

window.limpiarFiltrosGuaguas = () => {
  $('#filtro-estado-guagua').value = '';
  $('#filtro-chofer-guagua').value = '';
  $('#filtro-ruta-guagua').value = '';
  $('#filtro-fecha-desde-guagua').value = '';
  $('#filtro-fecha-hasta-guagua').value = '';
  renderGuaguas();
};

['#filtro-estado-guagua','#filtro-chofer-guagua','#filtro-ruta-guagua','#filtro-fecha-desde-guagua','#filtro-fecha-hasta-guagua']
  .forEach(sel => { const el = $(sel); if (el) el.addEventListener('change', renderGuaguas); });

// MODAL GUAGUA
const btnNuevaGuagua = $('#btn-nueva-guagua');
if (btnNuevaGuagua) {
  btnNuevaGuagua.addEventListener('click', () => {
    if (typeof requirePermiso === 'function' && !requirePermiso('guaguas.crear')) return;
    $('#modal-titulo-guagua').textContent = 'Nueva Guagua';
    $('#g-aviso-edicion').style.display = 'none';
    $('#g-id').value = '';
    $('#g-placa').value = '';
    $('#g-placa').disabled = false;
    $('#g-origen').innerHTML = '<option value="">-- Sin Origen --</option>' + ORIGENES.map(o => `<option>${escapeHtml(o)}</option>`).join('');
    $('#g-destino').innerHTML = '<option value="">-- Sin Destino --</option>' + DESTINOS.map(d => `<option>${escapeHtml(d)}</option>`).join('');
    $('#g-precio').value = 1000; $('#g-moneda').value = 'CUP';
    $('#g-salida').value = '08:00'; $('#g-duracion').value = 2; $('#g-asientos').value = 40;
    $('#g-estado').value = 'funcionamiento'; $('#g-motivo-taller').value = '';
    $('#g-motivo-taller-div').style.display = 'none';
    $('#g-tipo-programacion').value = 'unico';
    $('#g-fechas-unicas').value = '';
    $$('.dia-rec').forEach(c => c.checked = false);
    $('#g-foto-preview').style.display = 'none';
    fotoGuaguaBase64 = null;
    toggleTipoProgramacion();
    $('#modal-guagua').classList.add('open');
  });
}

window.editarGuagua = (placa) => {
  if (typeof requirePermiso === 'function' && !requirePermiso('guaguas.editar')) return;
  const g = GUAGUAS_AGRUPADAS.find(x => x.placa === placa);
  if (!g) return;

  $('#modal-titulo-guagua').textContent = 'Editar Guagua';
  $('#g-aviso-edicion').style.display = 'block';
  $('#g-id').value = g.placa;
  $('#g-placa').value = g.placa;
  $('#g-placa').disabled = false;

  $('#g-origen').innerHTML = '<option value="">-- Sin Origen --</option>' + ORIGENES.map(o => `<option ${g.origen === o ? 'selected' : ''}>${escapeHtml(o)}</option>`).join('');
  $('#g-destino').innerHTML = '<option value="">-- Sin Destino --</option>' + DESTINOS.map(d => `<option ${g.destino === d ? 'selected' : ''}>${escapeHtml(d)}</option>`).join('');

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

const selEstado = $('#g-estado');
if (selEstado) selEstado.addEventListener('change', toggleMotivoTaller);
const selTipoProg = $('#g-tipo-programacion');
if (selTipoProg) selTipoProg.addEventListener('change', toggleTipoProgramacion);

async function guardarGuagua() {
  if (typeof requirePermiso === 'function' && !requirePermiso($('#g-id').value ? 'guaguas.editar' : 'guaguas.crear')) return;

  const btnGuardar = document.querySelector('#modal-guagua .modal-footer .btn-primary');
  if (btnGuardar && btnGuardar.disabled) return;

  const idOriginal = $('#g-id').value.trim();
  const placa = $('#g-placa').value.trim();
  if (!placa) return alert('La placa es obligatoria');

  const salida = $('#g-salida').value;
  const duracion = Number($('#g-duracion').value);
  const asientosNuevos = Number($('#g-asientos').value);
  const origen = $('#g-origen').value;
  const destino = $('#g-destino').value;
  const precio = Number($('#g-precio').value);
  const moneda = $('#g-moneda').value;
  const estado = $('#g-estado').value;
  const motivoTaller = $('#g-motivo-taller').value;

  let fechasAProgramar = [];
  if ($('#g-tipo-programacion').value === 'unico') {
    const texto = $('#g-fechas-unicas').value.trim();
    if (texto) fechasAProgramar = texto.split(',').map(f => f.trim()).filter(Boolean);
  } else {
    const diasSel = Array.from($$('.dia-rec:checked')).map(c => Number(c.value));
    if (diasSel.length === 0) return alert('Selecciona al menos un día de la semana');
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
  if (fechasAProgramar.length === 0) return alert('Debes especificar al menos una fecha válida (YYYY-MM-DD)');

  if (salida && duracion > 0) {
    const [h, m] = salida.split(':').map(Number);
    const inicio = h * 60 + m;
    const finMin = inicio + (duracion * 60);

    const conflictos = [];
    for (const fecha of fechasAProgramar) {
      const filasEseDia = GUAGUAS.filter(f =>
        (f.placa || f.id) !== placa &&
        f.fecha === fecha && f.salida && f.duracion
      );
      for (const otra of filasEseDia) {
        const [oh, om] = otra.salida.split(':').map(Number);
        const oInicio = oh * 60 + om;
        const oFin = oInicio + (otra.duracion * 60);
        const solapan = (inicio < oFin && finMin > oInicio) || (finMin > 1440 && (inicio - 1440) < oFin);
        if (solapan) conflictos.push({ fecha, otra: otra.placa || otra.id, otraSalida: otra.salida });
      }
    }
    if (conflictos.length > 0) {
      const detalle = conflictos.slice(0, 3).map(c => `• ${formatFecha(c.fecha)} — ${c.otra} (sale ${c.otraSalida})`).join('\n');
      const msg = `⚠️ Conflictos de horario detectados:\n\n${detalle}${conflictos.length > 3 ? `\n... y ${conflictos.length - 3} más` : ''}\n\n¿Deseas continuar de todos modos?`;
      if (!confirm(msg)) return;
    }
  }

  if (idOriginal && idOriginal !== placa) {
    try {
      const res = await apiFetch(`/api/guaguas/${encodeURIComponent(idOriginal)}/cambiar-placa`, {
        method: 'PUT',
        body: JSON.stringify({ nuevaPlaca: placa })
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        return alert('Error al cambiar la placa: ' + (err.error || res.status));
      }
    } catch (e) {
      if (e.message !== 'Sesión expirada') alert('Error de conexión al cambiar la placa');
      return;
    }
  }

  try {
    if (btnGuardar) btnGuardar.disabled = true;

    if (idOriginal) {
      await apiFetch(`/api/guaguas/${encodeURIComponent(placa)}`, {
        method: 'PUT',
        body: JSON.stringify({ origen, destino, precio, moneda, salida, duracion, asientos: asientosNuevos, estado, motivoTaller, imagen: fotoGuaguaBase64 || '' })
      });
    }

    for (const fecha of fechasAProgramar) {
      const body = {
        placa, fecha, origen, destino, precio, moneda, salida, duracion,
        asientos: asientosNuevos, estado, motivoTaller,
        imagen: fotoGuaguaBase64 || '',
        asientosDisp: asientosNuevos
      };
      await apiFetch('/api/guaguas', {
        method: 'POST',
        body: JSON.stringify(body)
      });
    }

    $('#modal-guagua').classList.remove('open');
    await cargarTodo();
  } catch (e) {
    if (e.message !== 'Sesión expirada') alert('Error al guardar la guagua');
  } finally {
    if (btnGuardar) btnGuardar.disabled = false;
  }
}

window.guardarGuagua = guardarGuagua;

window.eliminarGuagua = async (placa) => {
  if (typeof requirePermiso === 'function' && !requirePermiso('guaguas.eliminar')) return;
  if (!confirm(`¿Eliminar la guagua ${placa} y todas sus fechas?`)) return;
  try {
    await apiFetch(`/api/guaguas/${encodeURIComponent(placa)}`, { method: 'DELETE' });
    cargarTodo();
  } catch (e) {
    if (e.message !== 'Sesión expirada') alert('Error al eliminar');
  }
};

// ==========================================
// CHOFERES
// ==========================================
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
        <button class="btn-secondary" onclick="editarChofer('${escapeHtml(c.id)}')">✏️ Editar</button>
        <button class="btn-danger" onclick="eliminarChofer('${escapeHtml(c.id)}')">🗑️</button>
      </div>
    </div>`).join('');
}

window.eliminarChofer = async (id) => {
  if (typeof requirePermiso === 'function' && !requirePermiso('choferes.eliminar')) return;
  if (confirm('¿Eliminar este chofer?')) {
    await apiFetch(`/api/choferes/${id}`, { method: 'DELETE' });
    cargarTodo();
  }
};

window.editarChofer = (id) => {
  if (typeof requirePermiso === 'function' && !requirePermiso('choferes.editar')) return;
  const modal = document.getElementById('modal-chofer');
  const c = CHOFERES.find(x => x.id === id);
  if (modal && c) {
    const setVal = (sel, val) => { const el = $(sel); if (el) el.value = val ?? ''; };
    setVal('#chofer-id', c.id);
    setVal('#chofer-nombre', c.nombre);
    setVal('#chofer-telefono', c.telefono);
    setVal('#chofer-ci', c.ci);
    setVal('#chofer-licencia', c.licencia);
    setVal('#chofer-guagua', c.guaguaId);
    modal.classList.add('open');
  }
};

// ==========================================
// CREDENCIALES (solo lectura para gestor)
// ==========================================
function renderCredenciales() {
  const cont = $('#lista-credenciales');
  if (!cont) return;
  if (CREDENCIALES.length === 0) { cont.innerHTML = '<p>No hay credenciales.</p>'; return; }
  cont.innerHTML = CREDENCIALES.map(c => `
    <div class="item-card">
      <div class="item-header">
        <div class="item-title">🔑 ${escapeHtml(c.nombre || c.usuario)}</div>
        <span class="estado confirmada">${escapeHtml(c.rol || '—')}</span>
      </div>
      <div style="font-size:0.9rem; color:var(--muted);">
        Usuario: ${escapeHtml(c.usuario || '—')}
      </div>
    </div>`).join('');
}

// ==========================================
// PERSONALIZAR PWA
// ==========================================
function cargarConfigPWA() {
  if (!PWA_CONFIG) return;
  const setVal = (sel, val) => { const el = $(sel); if (el) el.value = val ?? ''; };
  setVal('#pwa-nombre', PWA_CONFIG.nombreApp);
  setVal('#pwa-icono', PWA_CONFIG.icono);
  setVal('#pwa-color', PWA_CONFIG.color);
  setVal('#pwa-hero-titulo', PWA_CONFIG.heroTitulo);
  setVal('#pwa-hero-subtitulo', PWA_CONFIG.heroSubtitulo);
}

const btnGuardarPwa = $('#btn-guardar-pwa');
if (btnGuardarPwa) {
  btnGuardarPwa.addEventListener('click', async () => {
    if (typeof requirePermiso === 'function' && !requirePermiso('personalizar.editar')) return;
    const body = {
      ...PWA_CONFIG,
      nombreApp: $('#pwa-nombre')?.value || '',
      icono: $('#pwa-icono')?.value || '',
      color: $('#pwa-color')?.value || '',
      heroTitulo: $('#pwa-hero-titulo')?.value || '',
      heroSubtitulo: $('#pwa-hero-subtitulo')?.value || ''
    };
    try {
      await apiFetch('/api/config', { method: 'PUT', body: JSON.stringify(body) });
      PWA_CONFIG = body;
      alert('Configuración guardada');
    } catch (e) {
      if (e.message !== 'Sesión expirada') alert('Error al guardar configuración');
    }
  });
}

// ==========================================
// ESCÁNER QR
// ==========================================
function iniciarEscaner() {
  if (typeof requirePermiso === 'function' && !requirePermiso('escaner.usar')) return;
  const cont = document.getElementById('qr-reader');
  if (!cont) return;
  if (!html5QrCode) {
    html5QrCode = new Html5Qrcode('qr-reader');
  }
  html5QrCode.start(
    { facingMode: 'environment' },
    { fps: 10, qrbox: 250 },
    (decodedText) => { onQrEscaneado(decodedText); },
    () => {}
  ).catch(err => console.warn('Error cámara:', err));
}

async function onQrEscaneado(codigo) {
  if (html5QrCode) {
    try { await html5QrCode.stop(); await html5QrCode.clear(); } catch {}
    html5QrCode = null;
  }
  // Buscar en las reservas visibles (ya filtradas por backend y cliente)
  const reserva = reservasVisibles().find(r => r.codigo === codigo);
  const cont = document.getElementById('qr-resultado');
  if (!cont) return;
  cont.style.display = 'block';
  if (!reserva) {
    cont.innerHTML = `<p style="color:var(--danger);">❌ Reserva no encontrada o fuera de tu alcance: ${escapeHtml(codigo)}</p>`;
    return;
  }
  if (!puedeGestionarReserva(reserva)) {
    cont.innerHTML = `<p style="color:var(--danger);">⛔ Esta reserva no pertenece a tus clientes.</p>`;
    return;
  }
  cont.innerHTML = `
    <div class="item-card">
      <div class="item-header">
        <div class="item-title">${escapeHtml(reserva.nombre)}</div>
        <span class="estado ${escapeHtml(reserva.estado)}">${escapeHtml(reserva.estado)}</span>
      </div>
      <p>Código: ${escapeHtml(reserva.codigo)}</p>
      <p>Fecha viaje: ${formatFecha(reserva.fechaViaje)} | Pasajeros: ${reserva.cantidad}</p>
      <p>Email: ${escapeHtml(reserva.email)}</p>
    </div>`;
  reservaEscaneadaActual = reserva;
  sessionStorage.setItem('reservaEscaneadaActual', JSON.stringify(reserva));
}

window.iniciarEscaner = iniciarEscaner;
window.guardarGuagua = guardarGuagua;

// ==========================================
// DIAGNÓSTICO (opcional, útil para depurar)
// ==========================================
window.diagnosticoSesion = async () => {
  try {
    const res = await apiFetch('/api/diagnostico/sesion');
    const data = await res.json();
    console.log('🩺 Diagnóstico de sesión:', data);
    console.table(data.mios.map(u => ({ tipo: 'MÍO', nombre: u.nombre, gestorCodigo: u.gestorCodigo })));
    console.table(data.ajenos.map(u => ({ tipo: 'AJENO', nombre: u.nombre, gestorCodigo: u.gestorCodigo })));
    return data;
  } catch (e) {
    console.error('Error en diagnóstico:', e);
  }
};
