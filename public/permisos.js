// ==========================================
// permisos.js — Control de acceso por roles
// Roles canónicos: admin | gestor | auditor | chofer
// Alias aceptados: administrador → admin, administrator → admin
// ==========================================

/**
 * Matriz de permisos.
 * Cada rol tiene una lista de capacidades. El comodín '*' otorga todo.
 * Las capacidades siguen el patrón "<recurso>.<accion>".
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
    'auditoria.ver',
  ],

  chofer: [
    'dashboard.ver',
    'reservas.ver',
    'notificaciones.ver',
    'escaner.usar',
  ],
};

// ==========================================
// NORMALIZACIÓN DE ROLES
// ==========================================
const ROLES_VALIDOS = ['admin', 'gestor', 'auditor', 'chofer'];
const ROL_ALIAS = { 'administrador': 'admin', 'administrator': 'admin' };

function normalizarRol(rolRaw) {
  const r = String(rolRaw || '').trim().toLowerCase();
  if (ROL_ALIAS[r]) return ROL_ALIAS[r];
  if (ROLES_VALIDOS.includes(r)) return r;
  return 'gestor'; // fallback seguro
}

// ==========================================
// FUNCIONES DE PERMISOS
// ==========================================
/**
 * Devuelve true si el usuario actual puede ejecutar la acción.
 * @param {string} accion  Ej: 'guaguas.crear'
 * @param {object|null} usuario  Por defecto CURRENT_USER
 */
function puede(accion, usuario = null) {
  const u = usuario || (typeof CURRENT_USER !== 'undefined' ? CURRENT_USER : null);
  if (!u || !u.rol) return false;
  const rol = normalizarRol(u.rol);
  const set = PERMISOS[rol];
  if (!set) return false;
  return set.includes('*') || set.includes(accion);
}

/**
 * Lanza/avisa si no hay permiso. Úsalo al inicio de cada handler.
 * @returns {boolean} true si puede continuar
 */
function requirePermiso(accion) {
  if (puede(accion)) return true;
  const rol = CURRENT_USER?.rol ? normalizarRol(CURRENT_USER.rol) : '?';
  console.warn(`[permisos] Acción bloqueada: ${accion} (rol: ${rol})`);
  alert('⛔ No tienes permiso para realizar esta acción.');
  return false;
}

/**
 * Aplica visibilidad de UI según el rol del usuario actual.
 * - Oculta ítems del sidebar sin permiso de "ver".
 * - Oculta botones de acción sin permiso de "crear/editar".
 * - Añade un badge con el rol en el topbar.
 * - Redirige al dashboard si la vista activa deja de ser accesible.
 * Se debe llamar DESPUÉS de iniciarPanel() y tras cada cargarTodo().
 */
function aplicarPermisosUI() {
  const u = CURRENT_USER;
  if (!u) return;

  const rol = normalizarRol(u.rol);

  // --- 1. Sidebar: ocultar vistas sin permiso ---
  const mapaNav = {
    'nav-dashboard':       'dashboard.ver',
    'nav-rutas':           'rutas.ver',
    'nav-guaguas':         'guaguas.ver',
    'nav-choferes':        'choferes.ver',
    'nav-reservas':        'reservas.ver',
    'nav-clientes':        'clientes.ver',
    'nav-credenciales':    'credenciales.ver',
    'nav-notificaciones':  'notificaciones.ver',
    'nav-escaner':         'escaner.usar',
    'nav-personalizar':    'personalizar.editar', // solo admin
    'nav-diagnostico':     null,                  // visible para todos (depuración)
  };
  Object.entries(mapaNav).forEach(([id, accion]) => {
    const el = document.getElementById(id);
    if (!el) return;
    if (accion === null) { el.style.display = ''; return; }
    el.style.display = puede(accion) ? '' : 'none';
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

  // --- 3. Badge de rol en topbar ---
  let badge = document.getElementById('rol-badge');
  if (!badge) {
    badge = document.createElement('span');
    badge.id = 'rol-badge';
    badge.style.cssText =
      'padding:.25rem .6rem;border-radius:20px;' +
      'font-size:.75rem;font-weight:700;text-transform:uppercase;letter-spacing:.5px;color:white;';
    const topbar = document.querySelector('.topbar > div:last-child');
    if (topbar) topbar.prepend(badge);
  }
  const colores = {
    admin:   '#dc2626',
    gestor:  '#0f766e',
    auditor: '#7c3aed',
    chofer:  '#d97706',
  };
  badge.textContent = rol;
  badge.style.background = colores[rol] || 'rgba(255,255,255,.15)';

  // --- 4. Aviso de modo gestor en dashboard ---
  const aviso = document.getElementById('aviso-gestor');
  if (aviso) {
    if (rol === 'gestor') {
      aviso.textContent = `👤 Modo gestor: solo ves tus clientes y sus reservas.`;
      aviso.style.display = 'block';
    } else {
      aviso.style.display = 'none';
    }
  }

  // --- 5. Si la vista activa ya no es accesible, ir a dashboard ---
  const vistaActiva = document.querySelector('.view.active');
  if (vistaActiva) {
    const viewName = vistaActiva.id.replace('view-', '');
    const navBtn = document.querySelector(`.nav-item[data-view="${viewName}"]`);
    if (navBtn && navBtn.style.display === 'none') {
      document.querySelector('[data-view="dashboard"]')?.click();
    }
  }

  // --- 6. Ocultar botón de logout si no hay sesión (defensivo) ---
  const btnLogout = document.getElementById('btn-logout');
  if (btnLogout) btnLogout.style.display = '';
}

// Exponer al window para uso desde onclick y desde admin.js
window.puede = puede;
window.requirePermiso = requirePermiso;
window.aplicarPermisosUI = aplicarPermisosUI;
window.PERMISOS = PERMISOS;
window.normalizarRol = normalizarRol;
