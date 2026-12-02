// ==========================================
// permisos.js — Control de acceso por roles
// Roles: admin | gestor | auditor | chofer
// ==========================================

/**
 * Matriz de permisos.
 * Cada rol tiene una lista de capacidades. El comodín '*' otorga todo.
 * Las capacidades siguen el patrón  "<recurso>.<accion>".
 */
const PERMISOS = {
  admin: ['*'],

  gestor: [
    // Operación diaria
    'dashboard.ver',
    'rutas.ver', 'rutas.crear', 'rutas.eliminar',
    'guaguas.ver', 'guaguas.crear', 'guaguas.editar', 'guaguas.eliminar',
    'choferes.ver', 'choferes.crear', 'choferes.editar', 'choferes.eliminar',
    'reservas.ver', 'reservas.gestionar', 'reservas.eliminar',
    'clientes.ver', 'clientes.crear', 'clientes.editar', 'clientes.eliminar',
    'notificaciones.ver', 'notificaciones.marcar',
    'escaner.usar',
    // Puede VER el listado de staff (para asignar gestores a clientes)
    // pero NO crear/editar/eliminar
    'credenciales.ver',
  ],

  auditor: [
    // Solo lectura de todo lo operativo
    'dashboard.ver',
    'rutas.ver',
    'guaguas.ver',
    'choferes.ver',
    'reservas.ver',
    'clientes.ver',
    'notificaciones.ver',
    'credenciales.ver',
    // Acceso a logs de auditoría (si existieran)
    'auditoria.ver',
  ],

  chofer: [
    // Mínimo: ver sus reservas y usar el escáner
    'dashboard.ver',
    'reservas.ver',
    'notificaciones.ver',
    'escaner.usar',
  ],
};

/**
 * Devuelve true si el usuario actual puede ejecutar la acción.
 * @param {string} accion  Ej: 'guaguas.crear'
 * @param {object|null} usuario  Por defecto CURRENT_USER
 */
function puede(accion, usuario = null) {
  const u = usuario || (typeof CURRENT_USER !== 'undefined' ? CURRENT_USER : null);
  if (!u || !u.rol) return false;
  const set = PERMISOS[u.rol];
  if (!set) return false;
  return set.includes('*') || set.includes(accion);
}

/**
 * Lanza/avisa si no hay permiso. Úsalo al inicio de cada handler.
 * @returns {boolean} true si puede continuar
 */
function requirePermiso(accion) {
  if (puede(accion)) return true;
  console.warn(`[permisos] Acción bloqueada: ${accion} (rol: ${CURRENT_USER?.rol})`);
  alert('⛔ No tienes permiso para realizar esta acción.');
  return false;
}

/**
 * Aplica visibilidad de UI según el rol del usuario actual.
 * - Oculta ítems del sidebar sin permiso de "ver".
 * - Oculta botones de acción sin permiso de "crear/editar".
 * - Añade un badge con el rol en el topbar.
 * Se debe llamar DESPUÉS de iniciarPanel() y tras cada cargarTodo().
 */
function aplicarPermisosUI() {
  const u = CURRENT_USER;
  if (!u) return;

  // --- 1. Sidebar: ocultar vistas sin permiso ---
  const mapaNav = {
    'nav-rutas':          'rutas.ver',
    'nav-guaguas':        'guaguas.ver',
    'nav-choferes':       'choferes.ver',
    'nav-reservas':       'reservas.ver',
    'nav-clientes':       'clientes.ver',
    'nav-credenciales':   'credenciales.ver',
    'nav-notificaciones': 'notificaciones.ver',
    'nav-personalizar':   'personalizar.editar', // solo admin (no está en gestor/auditor)
    'nav-escaner':        'escaner.usar',
  };
  Object.entries(mapaNav).forEach(([id, accion]) => {
    const el = document.getElementById(id);
    if (el) el.style.display = puede(accion) ? '' : 'none';
  });

  // --- 2. Botones de acción (crear/editar) ---
  const mapaBotones = {
    'btn-nueva-guagua':     'guaguas.crear',
    'btn-nuevo-chofer':     'choferes.crear',
    'btn-nuevo-cliente':    'clientes.crear',
    'btn-nueva-credencial': 'credenciales.crear',
    'btn-guardar-pwa':      'personalizar.editar',
  };
  Object.entries(mapaBotones).forEach(([id, accion]) => {
    const el = document.getElementById(id);
    if (el) el.style.display = puede(accion) ? '' : 'none';
  });

  // --- 3. Modo solo-lectura: deshabilitar inputs de formularios visibles ---
  // (el auditor puede abrir modales pero no guardar; ver guardas en handlers)

  // --- 4. Badge de rol en topbar ---
  let badge = document.getElementById('rol-badge');
  if (!badge) {
    badge = document.createElement('span');
    badge.id = 'rol-badge';
    badge.style.cssText =
      'background:rgba(255,255,255,.15);padding:.25rem .6rem;border-radius:20px;' +
      'font-size:.75rem;font-weight:700;text-transform:uppercase;letter-spacing:.5px;';
    const topbar = document.querySelector('.topbar > div:last-child');
    if (topbar) topbar.prepend(badge);
  }
  const colores = {
    admin:   '#dc2626',
    gestor:  '#0f766e',
    auditor: '#7c3aed',
    chofer:  '#d97706',
  };
  badge.textContent = u.rol;
  badge.style.background = colores[u.rol] || 'rgba(255,255,255,.15)';

  // --- 5. Si la vista activa ya no es accesible, ir a dashboard ---
  const vistaActiva = document.querySelector('.view.active');
  if (vistaActiva) {
    const navBtn = document.querySelector(`.nav-item[data-view="${vistaActiva.id.replace('view-','')}"]`);
    if (navBtn && navBtn.style.display === 'none') {
      document.querySelector('[data-view="dashboard"]')?.click();
    }
  }
}

// Exponer al window para uso desde onclick y desde admin.js
window.puede = puede;
window.requirePermiso = requirePermiso;
window.aplicarPermisosUI = aplicarPermisosUI;
window.PERMISOS = PERMISOS;
