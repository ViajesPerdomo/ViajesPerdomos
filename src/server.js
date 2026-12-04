import express from 'express';
import cors from 'cors';
import path from 'path';
import fs from 'fs';
import crypto from 'crypto';
import * as webpush from 'web-push';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
app.use(cors());
app.use(express.json({ limit: '20mb' }));
app.use(express.static(path.join(__dirname, '../public')));

// ==========================================
// CONFIGURACIÓN DE GITHUB
// ==========================================
const GITHUB_TOKEN  = process.env.GITHUB_TOKEN;
const GITHUB_OWNER  = process.env.GITHUB_OWNER;
const GITHUB_REPO   = process.env.GITHUB_REPO;
const GITHUB_BRANCH = process.env.GITHUB_BRANCH || 'main';

// ==========================================
// CONFIGURACIÓN DE WEB-PUSH
// ==========================================
const VAPID_PUBLIC_KEY  = process.env.VAPID_PUBLIC_KEY;
const VAPID_PRIVATE_KEY = process.env.VAPID_PRIVATE_KEY;
const VAPID_SUBJECT     = process.env.VAPID_SUBJECT || 'mailto:admin@ejemplo.com';

if (VAPID_PUBLIC_KEY && VAPID_PRIVATE_KEY) {
  webpush.setVapidDetails(VAPID_SUBJECT, VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY);
  console.log('✅ Web-Push configurado correctamente.');
} else {
  console.warn('⚠️ Faltan VAPID_PUBLIC_KEY o VAPID_PRIVATE_KEY en las variables de entorno. Las notificaciones Push no funcionarán.');
}

const cache = {
  guaguas: null, reservas: null, usuarios: null, credenciales: null, config: null,
  valoraciones: null, origenes: null, destinos: null, choferes: null, notificaciones: null,
  suscripciones: null
};

// 🩹 PATCH: TTL de caché para evitar datos obsoletos perpetuos (p. ej. admins nuevos)
const CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutos
const cacheTimestamps = {};

// ==========================================
// UTILIDADES
// ==========================================
const norm = (s) => String(s || '').trim().toLowerCase();

const ROLES_VALIDOS = ['admin', 'gestor', 'auditor', 'chofer'];
const ROL_ALIAS = { 'administrador': 'admin', 'administrator': 'admin' };

function normalizarRol(rolRaw) {
  const r = norm(rolRaw);
  if (ROL_ALIAS[r]) return ROL_ALIAS[r];
  if (ROLES_VALIDOS.includes(r)) return r;
  return 'gestor';
}

// ==========================================
// SESIONES
// ==========================================
const SESIONES = new Map();
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;

function crearSesion(payload) {
  const token = crypto.randomUUID();
  SESIONES.set(token, { ...payload, exp: Date.now() + SESSION_TTL_MS });
  return token;
}
function obtenerSesion(token) {
  if (!token) return null;
  const s = SESIONES.get(token);
  if (!s) return null;
  if (s.exp < Date.now()) { SESIONES.delete(token); return null; }
  return s;
}
setInterval(() => {
  const ahora = Date.now();
  for (const [t, s] of SESIONES) if (s.exp < ahora) SESIONES.delete(t);
}, 10 * 60 * 1000);

// ==========================================
// PERMISOS
// ==========================================
const PERMISOS = {
  admin: ['*'],
  gestor: [
    'dashboard.ver', 'rutas.ver', 'rutas.crear', 'rutas.eliminar',
    'guaguas.ver', 'guaguas.crear', 'guaguas.editar', 'guaguas.eliminar',
    'choferes.ver', 'choferes.crear', 'choferes.editar', 'choferes.eliminar',
    'reservas.ver', 'reservas.gestionar', 'reservas.eliminar',
    'clientes.ver', 'clientes.crear', 'clientes.editar', 'clientes.eliminar',
    'notificaciones.ver', 'notificaciones.marcar', 'escaner.usar', 'credenciales.ver',
  ],
  auditor: [
    'dashboard.ver', 'rutas.ver', 'guaguas.ver', 'choferes.ver',
    'reservas.ver', 'clientes.ver', 'notificaciones.ver', 'credenciales.ver', 'auditoria.ver',
  ],
  chofer: ['dashboard.ver', 'reservas.ver', 'notificaciones.ver', 'escaner.usar'],
};

function puedeRol(rol, accion) {
  const set = PERMISOS[rol];
  if (!set) return false;
  return set.includes('*') || set.includes(accion);
}

// ==========================================
// MIDDLEWARES
// ==========================================
function requireAuth(req, res, next) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : null;
  const sesion = obtenerSesion(token);
  if (!sesion) return res.status(401).json({ error: 'No autenticado o sesión expirada' });
  req.sesion = sesion;
  next();
}

function requirePermiso(accion) {
  return (req, res, next) => {
    if (!req.sesion) return res.status(401).json({ error: 'No autenticado' });
    if (!puedeRol(req.sesion.rol, accion)) {
      return res.status(403).json({ error: `Sin permiso para ${accion}` });
    }
    next();
  };
}

const intentosAuth = new Map();
function rateLimitAuth(req, res, next) {
  const ip = req.ip || req.connection?.remoteAddress || 'unknown';
  const ahora = Date.now();
  let entry = intentosAuth.get(ip);
  if (!entry || entry.reset < ahora) {
    entry = { count: 0, reset: ahora + 60_000 };
    intentosAuth.set(ip, entry);
  }
  entry.count++;
  if (entry.count > 10) return res.status(429).json({ error: 'Demasiados intentos. Espera un minuto.' });
  next();
}

// ==========================================
// AISLAMIENTO POR gestorId
// ==========================================
function esGestor(sesion) {
  return !!(sesion && sesion.rol === 'gestor' && sesion.id);
}

function filtrarUsuarios(usuarios, sesion) {
  if (!esGestor(sesion)) return usuarios;
  return usuarios.filter(u => String(u.gestorId || '') === String(sesion.id));
}

function filtrarReservas(reservas, sesion) {
  if (!esGestor(sesion)) return reservas;
  return reservas.filter(r => String(r.gestorId || '') === String(sesion.id));
}

function filtrarNotificaciones(notifs, sesion) {
  if (!esGestor(sesion)) return notifs;
  return notifs.filter(n => String(n.gestorId || '') === String(sesion.id));
}

// ==========================================
// CLIENTE GITHUB
// ==========================================
const githubApi = async (endpoint, options = {}) => {
  const url = `https://api.github.com/repos/${GITHUB_OWNER}/${GITHUB_REPO}/contents/${endpoint}`;
  const res = await fetch(url, {
    ...options,
    headers: {
      'Authorization': `Bearer ${GITHUB_TOKEN}`,
      'Accept': 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      ...options.headers
    }
  });
  if (res.status === 401) throw new Error('401 - Token inválido');
  if (res.status === 404) return res;
  if (!res.ok) throw new Error(`GitHub API Error: ${res.status}`);
  return res;
};

// 🩹 PATCH: TTL de caché — si la entrada es vieja, se recarga aunque no se fuerce
async function leerJSON(nombreArchivo, forzarRecarga = false) {
  try {
    const entrada = cache[nombreArchivo];
    const ts = cacheTimestamps[nombreArchivo] || 0;
    const expirada = (Date.now() - ts) > CACHE_TTL_MS;

    if (entrada && !forzarRecarga && !expirada) return entrada;

    const res = await githubApi(`${nombreArchivo}.json?ref=${GITHUB_BRANCH}`);
    if (res.status === 404) return null;
    const data = await res.json();
    const contenido = Buffer.from(data.content, 'base64').toString('utf8');
    const resultado = { data: JSON.parse(contenido), sha: data.sha };
    cache[nombreArchivo] = resultado;
    cacheTimestamps[nombreArchivo] = Date.now();
    return resultado;
  } catch (error) {
    if (cache[nombreArchivo]) return cache[nombreArchivo];
    throw error;
  }
}

async function guardarJSON(nombreArchivo, contenidoJSON, shaExistente = null) {
  const construirBody = (sha) => {
    const body = {
      message: `Actualizar ${nombreArchivo}.json`,
      content: Buffer.from(JSON.stringify(contenidoJSON, null, 2)).toString('base64'),
      branch: GITHUB_BRANCH
    };
    if (sha) body.sha = sha;
    return JSON.stringify(body);
  };

  let res = await githubApi(`${nombreArchivo}.json`, { method: 'PUT', body: construirBody(shaExistente) });

  if (res.status === 409) {
    const fresco = await leerJSON(nombreArchivo, true);
    if (fresco?.sha) {
      res = await githubApi(`${nombreArchivo}.json`, { method: 'PUT', body: construirBody(fresco.sha) });
    }
  }

  if (!res.ok) throw new Error('Error guardando en GitHub');

  try {
    const data = await res.json();
    if (data?.content?.sha) {
      cache[nombreArchivo] = { data: contenidoJSON, sha: data.content.sha };
      cacheTimestamps[nombreArchivo] = Date.now();
      return true;
    }
  } catch { /* fallback */ }

  await leerJSON(nombreArchivo, true);
  return true;
}

// ==========================================
// LÓGICA DE ENVÍO DE NOTIFICACIONES PUSH
// ==========================================

const PUSH_MAX_REINTENTOS = 3;
const PUSH_BACKOFF_BASE_MS = 500;

function suscripcionValida(sub) {
  return !!(
    sub &&
    typeof sub.endpoint === 'string' &&
    sub.endpoint.startsWith('https://') &&
    sub.keys &&
    typeof sub.keys.p256dh === 'string' &&
    typeof sub.keys.auth === 'string'
  );
}

function logPush(evento, data) {
  try {
    console.log(JSON.stringify({ ts: new Date().toISOString(), canal: 'push', evento, ...data }));
  } catch { /* noop */ }
}

const dormir = (ms) => new Promise(r => setTimeout(r, ms));

// Elimina suscripciones muertas de forma idempotente POR ENDPOINT.
async function eliminarSuscripcionesPorEndpoint(endpointsMuertos) {
  if (!endpointsMuertos.size) return;
  for (let intento = 0; intento < 3; intento++) {
    try {
      const actual = await leerJSON('suscripciones', true);
      const lista = actual ? actual.data : [];
      const filtrada = lista.filter(s => !endpointsMuertos.has(s.subscription?.endpoint));
      if (filtrada.length === lista.length) return;
      await guardarJSON('suscripciones', filtrada, actual?.sha);
      logPush('suscripciones_limpiadas', { eliminadas: lista.length - filtrada.length });
      return;
    } catch (e) {
      logPush('error_limpieza_suscripciones', { intento, error: e.message });
      await dormir(PUSH_BACKOFF_BASE_MS * (intento + 1));
    }
  }
}

// 🩹 PATCH: helper que traduce emails ↔ ids de usuario para suscripciones.
// Acepta cualquier identificador y devuelve el conjunto de claves por las que
// puede estar guardada una suscripción (userId o email normalizado).
function clavesDeDestinatario(ident) {
  const s = String(ident || '').trim();
  if (!s) return [];
  const claves = new Set([s]);
  const n = norm(s);
  claves.add(n);
  // Si parece email, añadimos también la forma normalizada
  if (n.includes('@')) claves.add(n);
  return [...claves];
}

// 🩹 PATCH: normaliza destinatarios a un Set de claves (ids + emails)
function expandirDestinatarios(destinatarios) {
  const set = new Set();
  for (const d of destinatarios || []) {
    for (const k of clavesDeDestinatario(d)) set.add(k);
  }
  return set;
}

// 🩹 PATCH: default forzarRecarga = false (usar caché salvo que se pida)
// 🩹 PATCH: deduplicación global de endpoints
async function enviarPushAUsuarios(usuariosIds, titulo, cuerpo, url, opciones = {}) {
  if (!VAPID_PUBLIC_KEY || !VAPID_PRIVATE_KEY) {
    logPush('omitido_sin_vapid', { destinatarios: (usuariosIds || []).length });
    return { enviados: 0, fallidos: 0, eliminadas: 0 };
  }

  // Expandimos ids/emails a claves coincidentes
  const idsSet = expandirDestinatarios(usuariosIds);
  if (!idsSet.size) return { enviados: 0, fallidos: 0, eliminadas: 0 };

  let enviados = 0, fallidos = 0;
  const endpointsMuertos = new Set();
  const endpointsEnviados = new Set(); // 🩹 dedupe global

  try {
    // 🩹 default: NO forzar recarga (usar caché). Forzar solo si se indica.
    const forzar = opciones.forzarRecarga === true;
    const data = await leerJSON('suscripciones', forzar);
    const lista = data ? data.data : [];
    if (!lista.length) {
      logPush('sin_suscripciones', { destinatarios: idsSet.size });
      return { enviados: 0, fallidos: 0, eliminadas: 0 };
    }

    const payload = JSON.stringify({
      title: titulo,
      body: cuerpo,
      url: url || '/',
      icon: '/icon-192.png',
      badge: '/badge-72.png',
      // 🩹 permitir tag opcional desde el servidor
      ...(opciones.tag ? { tag: opciones.tag } : {})
    });

    // 🩹 Pre-indexamos suscripciones por clave para búsqueda O(1)
    const porClave = new Map();
    for (const s of lista) {
      const claves = new Set();
      if (s.userId) claves.add(String(s.userId));
      if (s.email) claves.add(norm(s.email));
      if (s.userId) claves.add(norm(s.userId));
      for (const k of claves) {
        if (!porClave.has(k)) porClave.set(k, []);
        porClave.get(k).push(s);
      }
    }

    // Recolectamos suscripciones destino (sin duplicar endpoints)
    const destinos = [];
    const endpointsVistos = new Set();
    for (const clave of idsSet) {
      const subs = porClave.get(clave) || [];
      for (const s of subs) {
        const ep = s.subscription?.endpoint;
        if (!ep) continue;
        if (endpointsVistos.has(ep)) continue;
        endpointsVistos.add(ep);
        destinos.push(s);
      }
    }

    for (const sub of destinos) {
      const ep = sub.subscription?.endpoint;
      if (endpointsEnviados.has(ep)) continue;

      if (!suscripcionValida(sub.subscription)) {
        if (ep) endpointsMuertos.add(ep);
        fallidos++;
        logPush('suscripcion_invalida', { userId: sub.userId });
        continue;
      }

      let enviado = false;
      for (let intento = 0; intento < PUSH_MAX_REINTENTOS; intento++) {
        try {
          await webpush.sendNotification(sub.subscription, payload);
          enviado = true;
          enviados++;
          endpointsEnviados.add(ep);
          logPush('enviado', { userId: sub.userId, intento });
          break;
        } catch (error) {
          const status = error?.statusCode;

          if (status === 404 || status === 410) {
            endpointsMuertos.add(ep);
            logPush('suscripcion_muerta', { userId: sub.userId, status });
            break;
          }

          if (status === 401 || status === 403) {
            logPush('error_vapid', { userId: sub.userId, status, mensaje: error.message });
            break;
          }

          if (status === 413) {
            logPush('payload_demasiado_grande', { userId: sub.userId });
            break;
          }

          const reintentable = status === 429 || !status || status >= 500;
          if (reintentable && intento < PUSH_MAX_REINTENTOS - 1) {
            // 🩹 respetar Retry-After si viene (en segundos)
            let espera = PUSH_BACKOFF_BASE_MS * Math.pow(2, intento);
            const retryAfter = error?.headers?.['retry-after'];
            if (retryAfter) {
              const seg = parseInt(retryAfter, 10);
              if (!Number.isNaN(seg) && seg > 0) espera = Math.min(seg * 1000, 30_000);
            }
            logPush('reintento', { userId: sub.userId, status, espera });
            await dormir(espera);
            continue;
          }

          logPush('fallo_definitivo', { userId: sub.userId, status, mensaje: error.message });
          break;
        }
      }

      if (!enviado) fallidos++;
    }
  } catch (e) {
    logPush('error_general', { error: e.message });
  }

  if (endpointsMuertos.size) {
    await eliminarSuscripcionesPorEndpoint(endpointsMuertos);
  }

  return { enviados, fallidos, eliminadas: endpointsMuertos.size };
}

// Helper: IDs de admins
async function idsAdmins() {
  try {
    const data = await leerJSON('credenciales');
    return (data?.data || [])
      .filter(c => normalizarRol(c.rol) === 'admin')
      .map(c => String(c.id));
  } catch { return []; }
}

// Notifica a los clientes con reservas activas en una guagua concreta
async function notificarClientesDeGuagua(placa, titulo, cuerpo) {
  try {
    const reservasData = await leerJSON('reservas');
    const reservas = reservasData?.data || [];
    // 🩹 incluimos rechazada y cancelada_admin para coherencia de vocabulario
    const estadosActivos = ['pendiente', 'confirmada'];
    const emails = new Set(
      reservas
        .filter(r => String(r.guaguaId) === String(placa) && estadosActivos.includes(r.estado))
        .map(r => norm(r.email))
        .filter(Boolean)
    );
    if (emails.size) {
      await enviarPushAUsuarios([...emails], titulo, cuerpo, '/');
    }
  } catch (e) {
    logPush('error_notificar_clientes_guagua', { placa, error: e.message });
  }
}

// ==========================================
// INICIALIZACIÓN Y MIGRACIÓN
// ==========================================
function migrarGuaguasSiNecesario(lista) {
  if (!Array.isArray(lista) || lista.length === 0) return { lista, migrado: false };
  const todasNuevas = lista.every(f => Array.isArray(f.fechas));
  if (todasNuevas) return { lista, migrado: false };

  const mapa = new Map();
  for (const fila of lista) {
    const placa = fila.placa || fila.id;
    if (!mapa.has(placa)) {
      mapa.set(placa, {
        id: placa, placa, origen: fila.origen || '', destino: fila.destino || '',
        precio: fila.precio || 0, moneda: fila.moneda || 'CUP',
        salida: fila.salida || '', duracion: fila.duracion || 0,
        asientos: fila.asientos || 0, estado: fila.estado || 'funcionamiento',
        motivoTaller: fila.motivoTaller || '', imagen: fila.imagen || '', fechas: []
      });
    }
    const g = mapa.get(placa);
    if (Array.isArray(fila.fechas)) {
      for (const f of fila.fechas) if (!g.fechas.find(x => x.fecha === f.fecha)) g.fechas.push({ fecha: f.fecha, asientosDisp: f.asientosDisp ?? 0 });
    } else if (fila.fecha) {
      if (!g.fechas.find(x => x.fecha === fila.fecha)) g.fechas.push({ fecha: fila.fecha, asientosDisp: fila.asientosDisp ?? fila.asientos ?? 0 });
    }
  }
  const resultado = Array.from(mapa.values());
  resultado.forEach(g => g.fechas.sort((a, b) => a.fecha.localeCompare(b.fecha)));
  return { lista: resultado, migrado: true };
}

function resolverGestorId(gestorCodigo, credenciales) {
  if (!gestorCodigo) return null;
  const g = norm(gestorCodigo);
  const cred = credenciales.find(c => normalizarRol(c.rol) === 'gestor' && norm(c.usuario) === g);
  return cred ? String(cred.id) : null;
}

async function migrarAOwnerId() {
  try {
    const credData = await leerJSON('credenciales', true);
    const credenciales = credData ? credData.data : [];
    if (!credenciales.length) return;

    const usuariosData = await leerJSON('usuarios', true);
    if (usuariosData && Array.isArray(usuariosData.data)) {
      let cambios = 0;
      const usuarios = usuariosData.data.map(u => {
        if (u.gestorId) return u;
        const gid = resolverGestorId(u.gestorCodigo, credenciales);
        if (gid) { cambios++; return { ...u, gestorId: gid }; }
        return u;
      });
      if (cambios > 0) await guardarJSON('usuarios', usuarios, usuariosData.sha);
    }

    const reservasData = await leerJSON('reservas', true);
    if (reservasData && Array.isArray(reservasData.data)) {
      let cambios = 0;
      const reservas = reservasData.data.map(r => {
        if (r.gestorId) return r;
        const gid = resolverGestorId(r.gestorCodigo, credenciales);
        if (gid) { cambios++; return { ...r, gestorId: gid }; }
        return r;
      });
      if (cambios > 0) await guardarJSON('reservas', reservas, reservasData.sha);
    }
  } catch (e) { console.error('⚠️ Error en migración:', e.message); }
}

async function inicializarDatos() {
  try {
    console.log('🔄 Iniciando comprobación de datos...');
    if (!await leerJSON('guaguas'))          await guardarJSON('guaguas', []);
    if (!await leerJSON('reservas'))         await guardarJSON('reservas', []);
    if (!await leerJSON('usuarios'))         await guardarJSON('usuarios', []);
    if (!await leerJSON('credenciales'))     await guardarJSON('credenciales', []);
    if (!await leerJSON('valoraciones'))     await guardarJSON('valoraciones', []);
    if (!await leerJSON('origenes'))         await guardarJSON('origenes', ['La Habana', 'Santiago de Cuba', 'Varadero', 'Holguín', 'Trinidad']);
    if (!await leerJSON('destinos'))         await guardarJSON('destinos', ['La Habana', 'Santiago de Cuba', 'Varadero', 'Holguín', 'Trinidad']);
    if (!await leerJSON('choferes'))         await guardarJSON('choferes', []);
    if (!await leerJSON('notificaciones'))   await guardarJSON('notificaciones', []);
    if (!await leerJSON('suscripciones'))    await guardarJSON('suscripciones', []);

    let configData = await leerJSON('config');
    if (!configData) {
      await guardarJSON('config', {
        nombreApp: 'Viajes Perdomo', icono: '🚌', color: '#0f766e', imagenHero: '',
        heroTitulo: 'Viaja cómodo por Cuba', heroSubtitulo: 'Guaguas Yutong con A/C y WiFi.',
        faqs: [{ pregunta: '¿Cómo puedo pagar mi reserva?', respuesta: 'El pago se realiza directamente al abordar la guagua, en efectivo (CUP).' }]
      });
    }

    const guaguasActual = await leerJSON('guaguas', true);
    if (guaguasActual && Array.isArray(guaguasActual.data)) {
      const { lista, migrado } = migrarGuaguasSiNecesario(guaguasActual.data);
      if (migrado) await guardarJSON('guaguas', lista, guaguasActual.sha);
    }

    await migrarAOwnerId();
    console.log('🎉 Inicialización completada.');
  } catch (error) {
    console.error('⚠️ Error crítico inicializando datos:', error.message);
  }
}

// ==========================================
// ENDPOINTS: PUSH NOTIFICATIONS
// ==========================================
app.get('/api/push/vapid-public-key', (req, res) => {
  res.json({ publicKey: VAPID_PUBLIC_KEY || '' });
});

app.post('/api/push/subscribe', requireAuth, async (req, res) => {
  try {
    const { subscription } = req.body;
    if (!suscripcionValida(subscription)) {
      return res.status(400).json({ error: 'Suscripción inválida (endpoint o keys faltantes)' });
    }

    const actual = await leerJSON('suscripciones', true);
    const lista = actual ? actual.data : [];
    const sha = actual ? actual.sha : null;

    let userId = String(req.sesion.id);
    let email = null;
    if (req.sesion.rol === 'cliente') {
      userId = norm(req.sesion.email);
      email = norm(req.sesion.email);
    }

    // 🩹 guardamos userId Y email para que el matching sea robusto
    const filtrada = lista.filter(s => s.subscription?.endpoint !== subscription.endpoint);
    filtrada.push({
      userId,
      email,
      rol: req.sesion.rol,
      subscription,
      fecha: new Date().toISOString()
    });

    await guardarJSON('suscripciones', filtrada, sha);
    res.status(201).json({ ok: true });
  } catch (e) {
    logPush('error_subscribe', { error: e.message });
    res.status(500).json({ error: 'Error al guardar suscripción' });
  }
});

// 🩹 PATCH: endpoint para re-suscripción desde el SW (pushsubscriptionchange)
// Acepta token por header Authorization (el SW lo recupera de IndexedDB/cookie)
// o por body. Si no hay token, acepta la nueva suscripción huérfana para no perderla.
app.post('/api/push/resubscribe', async (req, res) => {
  try {
    const { subscription, oldEndpoint, token: tokenBody } = req.body || {};
    if (!suscripcionValida(subscription)) {
      return res.status(400).json({ error: 'Suscripción inválida' });
    }

    const header = req.headers.authorization || '';
    const token = header.startsWith('Bearer ') ? header.slice(7) : (tokenBody || null);
    const sesion = obtenerSesion(token);

    const actual = await leerJSON('suscripciones', true);
    const lista = actual ? actual.data : [];
    const sha = actual ? actual.sha : null;

    // Eliminamos el endpoint viejo y cualquier duplicado del nuevo
    const filtrada = lista.filter(s =>
      s.subscription?.endpoint !== subscription.endpoint &&
      (!oldEndpoint || s.subscription?.endpoint !== oldEndpoint)
    );

    let userId, email, rol;
    if (sesion) {
      rol = sesion.rol;
      if (sesion.rol === 'cliente') {
        userId = norm(sesion.email);
        email = norm(sesion.email);
      } else {
        userId = String(sesion.id);
      }
    } else {
      // Sin sesión: guardamos huérfana para no perderla; se reasociará al próximo subscribe
      userId = null;
      rol = 'desconocido';
    }

    filtrada.push({
      userId,
      email,
      rol,
      subscription,
      fecha: new Date().toISOString(),
      resuscrita: true
    });

    await guardarJSON('suscripciones', filtrada, sha);
    res.status(201).json({ ok: true });
  } catch (e) {
    logPush('error_resubscribe', { error: e.message });
    res.status(500).json({ error: 'Error al re-suscribir' });
  }
});

app.post('/api/push/unsubscribe', requireAuth, async (req, res) => {
  try {
    const { endpoint } = req.body;
    if (!endpoint) return res.status(400).json({ error: 'Endpoint requerido' });

    const actual = await leerJSON('suscripciones', true);
    const lista = actual ? actual.data : [];
    const filtrada = lista.filter(s => s.subscription?.endpoint !== endpoint);

    await guardarJSON('suscripciones', filtrada, actual?.sha);
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: 'Error al eliminar suscripción' });
  }
});

// ==========================================
// AUTH
// ==========================================
app.post('/api/auth/login', rateLimitAuth, async (req, res) => {
  try {
    const { email, password } = req.body || {};
    const data = await leerJSON('usuarios');
    const usuarios = data ? data.data : [];
    const usuario = usuarios.find(u => norm(u.email) === norm(email) && u.password === password);
    if (!usuario) return res.status(401).json({ error: 'Credenciales incorrectas' });

    const token = crearSesion({ id: usuario.id, email: usuario.email, nombre: usuario.nombre, rol: 'cliente', gestorId: usuario.gestorId || null });
    res.json({ mensaje: 'Login exitoso', token, usuario: { id: usuario.id, nombre: usuario.nombre, email: usuario.email, gestorId: usuario.gestorId || null } });
  } catch { res.status(500).json({ error: 'Error al iniciar sesión' }); }
});

app.post('/api/auth/login-admin', rateLimitAuth, async (req, res) => {
  try {
    const { usuario, password } = req.body || {};
    const data = await leerJSON('credenciales', true);
    const lista = data ? data.data : [];
    const encontrado = lista.find(c => norm(c.usuario) === norm(usuario) && c.password === password);
    if (!encontrado) return res.status(401).json({ error: 'Credenciales incorrectas' });

    const rol = normalizarRol(encontrado.rol);
    const token = crearSesion({ id: String(encontrado.id), usuario: String(encontrado.usuario).trim(), nombre: encontrado.nombre || encontrado.usuario, rol });
    res.json({ mensaje: 'Login exitoso', token, usuario: { id: String(encontrado.id), usuario: String(encontrado.usuario).trim(), nombre: encontrado.nombre, rol } });
  } catch { res.status(500).json({ error: 'Error al iniciar sesión' }); }
});

app.post('/api/auth/register', rateLimitAuth, async (req, res) => {
  try {
    const { nombre, email, password, gestorId, gestorCodigo } = req.body || {};
    if (!nombre || !email || !password) return res.status(400).json({ error: 'Faltan datos' });

    const credData = await leerJSON('credenciales');
    const credenciales = credData ? credData.data : [];
    let gestorEncontrado = null;
    if (gestorId) {
      gestorEncontrado = credenciales.find(c => normalizarRol(c.rol) === 'gestor' && String(c.id) === String(gestorId));
    } else if (gestorCodigo) {
      gestorEncontrado = credenciales.find(c => normalizarRol(c.rol) === 'gestor' && norm(c.usuario) === norm(gestorCodigo));
    }
    if (!gestorEncontrado) return res.status(400).json({ error: 'Gestor no válido' });

    const data = await leerJSON('usuarios', true);
    const usuarios = data ? data.data : [];
    if (usuarios.find(u => norm(u.email) === norm(email))) return res.status(400).json({ error: 'Correo registrado' });

    const nuevoUsuario = { id: Date.now().toString(), nombre, email: norm(email), password, gestorId: String(gestorEncontrado.id), gestorCodigo: String(gestorEncontrado.usuario).trim() };
    usuarios.push(nuevoUsuario);
    await guardarJSON('usuarios', usuarios, data?.sha);

    const token = crearSesion({ id: nuevoUsuario.id, email: nuevoUsuario.email, nombre: nuevoUsuario.nombre, rol: 'cliente', gestorId: nuevoUsuario.gestorId });
    res.status(201).json({ mensaje: 'Usuario creado', token, usuario: { id: nuevoUsuario.id, nombre: nuevoUsuario.nombre, email: nuevoUsuario.email, gestorId: nuevoUsuario.gestorId } });
  } catch { res.status(500).json({ error: 'Error al registrar' }); }
});

app.post('/api/auth/logout', requireAuth, (req, res) => {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : null;
  if (token) SESIONES.delete(token);
  res.json({ ok: true });
});

// ==========================================
// GESTORES
// ==========================================
app.get('/api/gestores', async (req, res) => {
  try {
    const data = await leerJSON('credenciales');
    const credenciales = data ? data.data : [];
    const gestores = credenciales.filter(c => normalizarRol(c.rol) === 'gestor').map(c => ({ id: String(c.id), usuario: String(c.usuario || '').trim(), nombre: c.nombre || c.usuario }));
    res.json(gestores);
  } catch { res.status(500).json({ error: 'Error al leer gestores' }); }
});

// ==========================================
// USUARIOS (CLIENTES)
// ==========================================
app.get('/api/usuarios', requireAuth, requirePermiso('clientes.ver'), async (req, res) => {
  try {
    const data = await leerJSON('usuarios');
    let lista = data ? data.data : [];
    lista = filtrarUsuarios(lista, req.sesion);
    lista = lista.map(({ password, ...rest }) => rest);
    res.json(lista);
  } catch { res.status(500).json({ error: 'Error al leer usuarios' }); }
});

app.post('/api/usuarios', requireAuth, requirePermiso('clientes.crear'), async (req, res) => {
  try {
    const actual = await leerJSON('usuarios', true);
    const lista = actual ? actual.data : [];
    if (lista.find(u => norm(u.email) === norm(req.body.email))) return res.status(400).json({ error: 'Correo ya registrado' });

    let gestorId = req.body.gestorId || null;
    let gestorCodigo = req.body.gestorCodigo || null;
    if (req.sesion.rol === 'gestor') {
      gestorId = String(req.sesion.id);
      gestorCodigo = req.sesion.usuario;
    } else if (gestorId && !gestorCodigo) {
      const credData = await leerJSON('credenciales');
      const cred = (credData?.data || []).find(c => String(c.id) === String(gestorId));
      if (cred) gestorCodigo = cred.usuario;
    }

    const nuevo = { ...req.body, id: Date.now().toString(), email: norm(req.body.email), gestorId, gestorCodigo };
    lista.push(nuevo);
    await guardarJSON('usuarios', lista, actual?.sha);
    const { password, ...safe } = nuevo;
    res.status(201).json(safe);
  } catch { res.status(500).json({ error: 'Error al crear usuario' }); }
});

app.put('/api/usuarios/:id', requireAuth, requirePermiso('clientes.editar'), async (req, res) => {
  try {
    const actual = await leerJSON('usuarios', true);
    const lista = actual ? actual.data : [];
    const index = lista.findIndex(u => u.id === req.params.id);
    if (index === -1) return res.status(404).json({ error: 'Usuario no encontrado' });
    if (req.sesion.rol === 'gestor' && String(lista[index].gestorId) !== String(req.sesion.id)) return res.status(403).json({ error: 'Este cliente no fue invitado por ti' });

    const body = { ...req.body };
    if (req.sesion.rol === 'gestor') { delete body.gestorId; delete body.gestorCodigo; }

    lista[index] = { ...lista[index], ...body };
    await guardarJSON('usuarios', lista, actual?.sha);
    const { password, ...safe } = lista[index];
    res.json(safe);
  } catch { res.status(500).json({ error: 'Error al actualizar usuario' }); }
});

app.delete('/api/usuarios/:id', requireAuth, requirePermiso('clientes.eliminar'), async (req, res) => {
  try {
    const actual = await leerJSON('usuarios', true);
    const lista = actual ? actual.data : [];
    const usuario = lista.find(u => u.id === req.params.id);
    if (!usuario) return res.status(404).json({ error: 'Usuario no encontrado' });
    if (req.sesion.rol === 'gestor' && String(usuario.gestorId) !== String(req.sesion.id)) return res.status(403).json({ error: 'Este cliente no fue invitado por ti' });

    await guardarJSON('usuarios', lista.filter(u => u.id !== req.params.id), actual?.sha);
    try {
      const emailLower = norm(usuario.email);
      const resData = await leerJSON('reservas', true);
      if (resData) await guardarJSON('reservas', (resData.data || []).filter(r => norm(r.email) !== emailLower), resData.sha);
      const notData = await leerJSON('notificaciones', true);
      if (notData) await guardarJSON('notificaciones', (notData.data || []).filter(n => norm(n.email) !== emailLower), notData.sha);
    } catch (e) { }

    res.json({ ok: true });
  } catch { res.status(500).json({ error: 'Error al eliminar usuario' }); }
});

// ==========================================
// MIS RESERVAS (CLIENTE)
// ==========================================
app.get('/api/mis-reservas', requireAuth, async (req, res) => {
  try {
    if (req.sesion.rol !== 'cliente') return res.status(403).json({ error: 'Solo para clientes' });
    const data = await leerJSON('reservas');
    const email = norm(req.sesion.email);
    res.json((data ? data.data : []).filter(r => norm(r.email) === email));
  } catch { res.status(500).json({ error: 'Error cargando reservas' }); }
});

// ==========================================
// RUTAS, CHOFERES Y GUAGUAS
// ==========================================
app.get('/api/origenes', async (req, res) => { const data = await leerJSON('origenes'); res.json(data ? data.data : []); });
app.post('/api/origenes', requireAuth, requirePermiso('rutas.crear'), async (req, res) => {
  const actual = await leerJSON('origenes', true); const lista = actual ? actual.data : [];
  const nombre = String(req.body.nombre || '').trim();
  if (!nombre) return res.status(400).json({ error: 'Nombre vacío' });
  if (lista.includes(nombre)) return res.status(400).json({ error: 'Ya existe' });
  lista.push(nombre); await guardarJSON('origenes', lista, actual?.sha); res.status(201).json(lista);
});
app.delete('/api/origenes/:nombre', requireAuth, requirePermiso('rutas.eliminar'), async (req, res) => {
  const actual = await leerJSON('origenes', true); const lista = actual ? actual.data.filter(o => o !== req.params.nombre) : [];
  await guardarJSON('origenes', lista, actual?.sha); res.json({ ok: true });
});

app.get('/api/destinos', async (req, res) => { const data = await leerJSON('destinos'); res.json(data ? data.data : []); });
app.post('/api/destinos', requireAuth, requirePermiso('rutas.crear'), async (req, res) => {
  const actual = await leerJSON('destinos', true); const lista = actual ? actual.data : [];
  const nombre = String(req.body.nombre || '').trim();
  if (!nombre) return res.status(400).json({ error: 'Nombre vacío' });
  if (lista.includes(nombre)) return res.status(400).json({ error: 'Ya existe' });
  lista.push(nombre); await guardarJSON('destinos', lista, actual?.sha); res.status(201).json(lista);
});
app.delete('/api/destinos/:nombre', requireAuth, requirePermiso('rutas.eliminar'), async (req, res) => {
  const actual = await leerJSON('destinos', true); const lista = actual ? actual.data.filter(d => d !== req.params.nombre) : [];
  await guardarJSON('destinos', lista, actual?.sha); res.json({ ok: true });
});

app.get('/api/choferes', requireAuth, requirePermiso('choferes.ver'), async (req, res) => { const data = await leerJSON('choferes'); res.json(data ? data.data : []); });
app.post('/api/choferes', requireAuth, requirePermiso('choferes.crear'), async (req, res) => {
  const actual = await leerJSON('choferes', true); const lista = actual ? actual.data : [];
  const nuevo = { ...req.body, id: Date.now().toString() };
  lista.push(nuevo); await guardarJSON('choferes', lista, actual?.sha); res.status(201).json(nuevo);
});
app.put('/api/choferes/:id', requireAuth, requirePermiso('choferes.editar'), async (req, res) => {
  const actual = await leerJSON('choferes', true); const lista = actual ? actual.data : [];
  const index = lista.findIndex(c => c.id === req.params.id);
  if (index === -1) return res.status(404).json({ error: 'No encontrado' });
  lista[index] = { ...lista[index], ...req.body }; await guardarJSON('choferes', lista, actual?.sha); res.json(lista[index]);
});
app.delete('/api/choferes/:id', requireAuth, requirePermiso('choferes.eliminar'), async (req, res) => {
  const actual = await leerJSON('choferes', true); const lista = actual ? actual.data.filter(c => c.id !== req.params.id) : [];
  await guardarJSON('choferes', lista, actual?.sha); res.json({ ok: true });
});

app.get('/api/guaguas', async (req, res) => {
  try {
    const data = await leerJSON('guaguas');
    const { lista: migrada, migrado } = migrarGuaguasSiNecesario(data ? data.data : []);
    if (migrado && data?.sha) try { await guardarJSON('guaguas', migrada, data.sha); } catch (e) { }
    res.json(migrada);
  } catch (error) { res.status(500).json({ error: 'Error cargando guaguas' }); }
});

app.post('/api/guaguas', requireAuth, requirePermiso('guaguas.crear'), async (req, res) => {
  try {
    const actual = await leerJSON('guaguas', true);
    let lista = actual ? actual.data : [];
    lista = migrarGuaguasSiNecesario(lista).lista;

    const body = req.body || {};
    const placa = (body.placa || body.id || '').toString().trim();
    if (!placa) return res.status(400).json({ error: 'Falta la placa' });
    const fecha = body.fecha;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(fecha)) return res.status(400).json({ error: 'Fecha inválida' });

    let guagua = lista.find(g => g.placa === placa || g.id === placa);
    const asientosTotales = body.asientos != null ? Number(body.asientos) : null;
    const asientosDispBody = body.asientosDisp != null ? Number(body.asientosDisp) : null;
    const asientosDispFinal = asientosDispBody != null ? asientosDispBody : (asientosTotales ?? 0);

    if (!guagua) {
      guagua = { id: placa, placa, origen: body.origen || '', destino: body.destino || '', precio: Number(body.precio) || 0, moneda: body.moneda || 'CUP', salida: body.salida || '', duracion: Number(body.duracion) || 0, asientos: Number(body.asientos) || 0, estado: body.estado || 'funcionamiento', motivoTaller: body.motivoTaller || '', imagen: body.imagen || '', fechas: [{ fecha, asientosDisp: asientosDispFinal }] };
      lista.push(guagua);
    } else {
      ['origen', 'destino', 'moneda', 'salida', 'estado', 'motivoTaller', 'imagen'].forEach(c => { if (body[c] != null) guagua[c] = body[c]; });
      ['precio', 'duracion', 'asientos'].forEach(c => { if (body[c] != null) guagua[c] = Number(body[c]); });
      const idx = guagua.fechas.findIndex(f => f.fecha === fecha);
      if (idx === -1) guagua.fechas.push({ fecha, asientosDisp: asientosDispFinal });
      else if (asientosDispBody != null) guagua.fechas[idx].asientosDisp = asientosDispBody;
      guagua.fechas.sort((a, b) => a.fecha.localeCompare(b.fecha));
    }

    await guardarJSON('guaguas', lista, actual?.sha);
    res.status(201).json(guagua);
  } catch (error) { res.status(500).json({ error: 'Error al guardar guagua' }); }
});

app.put('/api/guaguas/:placa', requireAuth, requirePermiso('guaguas.editar'), async (req, res) => {
  try {
    const actual = await leerJSON('guaguas', true);
    let lista = migrarGuaguasSiNecesario(actual ? actual.data : []).lista;
    const idx = lista.findIndex(g => g.placa === req.params.placa || g.id === req.params.placa);
    if (idx === -1) return res.status(404).json({ error: 'No encontrada' });

    const estadoAnterior = lista[idx].estado;

    ['origen', 'destino', 'precio', 'moneda', 'salida', 'duracion', 'asientos', 'estado', 'motivoTaller', 'imagen'].forEach(c => {
      if (req.body[c] != null) lista[idx][c] = req.body[c];
    });
    await guardarJSON('guaguas', lista, actual?.sha);

    // --- AVISAR A CLIENTES CON RESERVAS ACTIVAS SI ENTRA A TALLER ---
    const estadoNuevo = lista[idx].estado;
    if (estadoNuevo === 'taller' && estadoAnterior !== 'taller') {
      await notificarClientesDeGuagua(
        lista[idx].placa,
        'Viajes Perdomo',
        `La guagua de tu ruta ${lista[idx].origen} → ${lista[idx].destino} entró en taller. Te contactaremos para reprogramar.`
      );
    }

    res.json(lista[idx]);
  } catch (error) { res.status(500).json({ error: 'Error al actualizar' }); }
});

app.put('/api/guaguas/:placa/cambiar-placa', requireAuth, requirePermiso('guaguas.editar'), async (req, res) => {
  try {
    const { nuevaPlaca } = req.body || {};
    if (!nuevaPlaca) return res.status(400).json({ error: 'Falta la nueva placa' });
    const actual = await leerJSON('guaguas', true);
    let lista = migrarGuaguasSiNecesario(actual ? actual.data : []).lista;
    const idx = lista.findIndex(g => g.placa === req.params.placa || g.id === req.params.placa);
    if (idx === -1) return res.status(404).json({ error: 'Guagua no encontrada' });
    if (lista.some((g, i) => i !== idx && (g.placa === nuevaPlaca || g.id === nuevaPlaca))) return res.status(400).json({ error: 'Ya existe' });

    const placaVieja = lista[idx].placa;
    lista[idx].id = nuevaPlaca; lista[idx].placa = nuevaPlaca;
    await guardarJSON('guaguas', lista, actual?.sha);

    try {
      const resData = await leerJSON('reservas', true);
      if (resData) {
        let camb = 0;
        const reservas = (resData.data || []).map(r => { if (r.guaguaId === placaVieja) { camb++; return { ...r, guaguaId: nuevaPlaca }; } return r; });
        if (camb > 0) await guardarJSON('reservas', reservas, resData.sha);
      }
    } catch (e) { }

    // --- AVISAR A CLIENTES CON RESERVAS AFECTADAS ---
    await notificarClientesDeGuagua(
      nuevaPlaca,
      'Viajes Perdomo',
      `La guagua de tu reserva cambió de placa a ${nuevaPlaca}. Tu reserva sigue vigente.`
    );

    res.json(lista[idx]);
  } catch (error) { res.status(500).json({ error: 'Error al cambiar placa' }); }
});

app.delete('/api/guaguas/:placa', requireAuth, requirePermiso('guaguas.eliminar'), async (req, res) => {
  try {
    const actual = await leerJSON('guaguas', true);
    const filtrada = migrarGuaguasSiNecesario(actual ? actual.data : []).lista.filter(g => g.placa !== req.params.placa && g.id !== req.params.placa);
    await guardarJSON('guaguas', filtrada, actual?.sha);
    res.json({ ok: true });
  } catch (error) { res.status(500).json({ error: 'Error al eliminar' }); }
});

app.delete('/api/guaguas/:placa/:fecha', requireAuth, requirePermiso('guaguas.editar'), async (req, res) => {
  try {
    const actual = await leerJSON('guaguas', true);
    let lista = migrarGuaguasSiNecesario(actual ? actual.data : []).lista;
    const idx = lista.findIndex(g => g.placa === req.params.placa || g.id === req.params.placa);
    if (idx !== -1) { lista[idx].fechas = lista[idx].fechas.filter(f => f.fecha !== req.params.fecha); await guardarJSON('guaguas', lista, actual?.sha); }
    res.json({ ok: true });
  } catch (error) { res.status(500).json({ error: 'Error' }); }
});

// ==========================================
// RESERVAS (CON NOTIFICACIONES PUSH Y CANCELACIÓN CLIENTE)
// ==========================================
app.get('/api/reservas', requireAuth, requirePermiso('reservas.ver'), async (req, res) => {
  try {
    const data = await leerJSON('reservas');
    res.json(filtrarReservas(data ? data.data : [], req.sesion));
  } catch { res.status(500).json({ error: 'Error cargando reservas' }); }
});

app.post('/api/reservas', requireAuth, async (req, res) => {
  try {
    if (req.sesion.rol !== 'cliente') return res.status(403).json({ error: 'Solo clientes pueden reservar' });
    const { guaguaId, cantidad, fechaViaje } = req.body || {};
    const cantidadNum = Number(cantidad);
    if (!guaguaId || !/^\d{4}-\d{2}-\d{2}$/.test(fechaViaje) || !Number.isInteger(cantidadNum) || cantidadNum <= 0) return res.status(400).json({ error: 'Faltan datos válidos' });

    const guaguasData = await leerJSON('guaguas', true);
    const guaguas = migrarGuaguasSiNecesario(guaguasData.data).lista;
    const gIndex = guaguas.findIndex(g => g.placa === guaguaId || g.id === guaguaId);
    if (gIndex === -1) return res.status(404).json({ error: 'Guagua no encontrada' });

    const guagua = guaguas[gIndex];
    const fechaObj = guagua.fechas.find(f => f.fecha === fechaViaje);
    if (!fechaObj) return res.status(400).json({ error: 'Fecha no disponible' });

    const dispActual = fechaObj.asientosDisp ?? guagua.asientos ?? 0;
    if (dispActual < cantidadNum) return res.status(400).json({ error: 'Sin asientos suficientes' });

    const reservasData = await leerJSON('reservas', true);
    const reservas = reservasData ? reservasData.data : [];

    const nuevaReserva = {
      nombre: req.sesion.nombre, email: norm(req.sesion.email), gestorId: req.sesion.gestorId || null,
      ci: req.body.ci || '', telefono: req.body.telefono || '', guaguaId, fechaViaje, cantidad: cantidadNum,
      id: Date.now().toString(), codigo: 'VP-' + Math.random().toString(36).substring(2, 8).toUpperCase(),
      total: (guagua.precio || 0) * cantidadNum, moneda: guagua.moneda || 'CUP', estado: 'pendiente', createdAt: new Date().toISOString()
    };
    reservas.push(nuevaReserva);
    fechaObj.asientosDisp = dispActual - cantidadNum;

    await guardarJSON('reservas', reservas, reservasData?.sha);
    await guardarJSON('guaguas', guaguas, guaguasData.sha);

    const notifsData = await leerJSON('notificaciones', true);
    const notifs = notifsData ? notifsData.data : [];
    notifs.push({
      id: Date.now().toString() + '_notif', tipo: 'nueva_reserva',
      mensaje: `🚌 Nueva reserva: ${nuevaReserva.nombre} reservó ${cantidadNum} asiento(s) para ${guagua.origen} → ${guagua.destino} (${fechaViaje}).`,
      cliente: nuevaReserva.nombre, email: nuevaReserva.email, gestorId: nuevaReserva.gestorId, codigoReserva: nuevaReserva.codigo,
      fecha: new Date().toISOString(), leida: false, informada: false
    });
    await guardarJSON('notificaciones', notifs, notifsData?.sha);

    // --- ENVIAR PUSH A ADMIN Y AL GESTOR ---
    const destinatarios = [...(await idsAdmins())];
    if (nuevaReserva.gestorId) destinatarios.push(String(nuevaReserva.gestorId));

    if (destinatarios.length > 0) {
      await enviarPushAUsuarios(
        destinatarios,
        'Nueva Reserva 🚌',
        `${nuevaReserva.nombre} reservó ${cantidadNum} asiento(s) para el ${fechaViaje}.`,
        '/'
      );
    }

    res.status(201).json(nuevaReserva);
  } catch (error) { res.status(500).json({ error: 'Error al procesar reserva' }); }
});

app.put('/api/reservas/:id', requireAuth, async (req, res) => {
  try {
    const reservasData = await leerJSON('reservas', true);
    const reservas = reservasData.data;
    const index = reservas.findIndex(r => r.id === req.params.id);
    if (index === -1) return res.status(404).json({ error: 'No encontrada' });

    // --- VALIDACIÓN DE PERMISOS ---
    if (req.sesion.rol === 'cliente') {
      if (norm(reservas[index].email) !== norm(req.sesion.email)) {
        return res.status(403).json({ error: 'Esta reserva no te pertenece' });
      }
      if (req.body.estado !== 'cancelada') {
        return res.status(403).json({ error: 'Los clientes solo pueden cancelar sus reservas' });
      }
    } else {
      if (!puedeRol(req.sesion.rol, 'reservas.gestionar')) {
        return res.status(403).json({ error: 'Sin permiso para gestionar reservas' });
      }
      if (req.sesion.rol === 'gestor' && String(reservas[index].gestorId) !== String(req.sesion.id)) {
        return res.status(403).json({ error: 'Esta reserva no pertenece a tus clientes' });
      }
    }

    const estadoAnterior = reservas[index].estado;
    const estadoNuevo = req.body.estado;

    // Liberar asientos si se cancela o rechaza
    const estadosQueLiberan = ['cancelada', 'cancelada_admin', 'rechazada'];
    if (estadosQueLiberan.includes(estadoNuevo) && !estadosQueLiberan.includes(estadoAnterior)) {
      const guaguasData = await leerJSON('guaguas', true);
      if (guaguasData) {
        const guaguas = migrarGuaguasSiNecesario(guaguasData.data).lista;
        const gIndex = guaguas.findIndex(g => g.placa === reservas[index].guaguaId || g.id === reservas[index].guaguaId);
        if (gIndex !== -1) {
          const fechaObj = guaguas[gIndex].fechas.find(f => f.fecha === reservas[index].fechaViaje);
          if (fechaObj) {
            fechaObj.asientosDisp = (fechaObj.asientosDisp ?? 0) + Number(reservas[index].cantidad || 0);
            await guardarJSON('guaguas', guaguas, guaguasData.sha);
          }
        }
      }
    }

    reservas[index] = { ...reservas[index], ...req.body };
    await guardarJSON('reservas', reservas, reservasData.sha);

    // --- PUSH SEGÚN QUIÉN HIZO EL CAMBIO ---
    if (estadoAnterior !== estadoNuevo) {
      const mensajes = {
        confirmada: 'CONFIRMADA ✅',
        cancelada: 'CANCELADA ❌',
        cancelada_admin: 'CANCELADA por administración ❌',
        rechazada: 'RECHAZADA ⚠️',
        completada: 'COMPLETADA ✔️'
      };
      const accion = mensajes[estadoNuevo] || `CAMBIADA A ${estadoNuevo.toUpperCase()}`;
      const reserva = reservas[index];

      // Formatear fecha: de YYYY-MM-DD a DD/MM/YYYY
      let fechaFormateada = reserva.fechaViaje;
      if (reserva.fechaViaje) {
        const [year, month, day] = reserva.fechaViaje.split('-');
        fechaFormateada = `${day}/${month}/${year}`;
      }

      if (req.sesion.rol === 'cliente') {
        // El cliente canceló: avisar a admins + gestor de la reserva
        const destinatarios = [...(await idsAdmins())];
        if (reserva.gestorId) destinatarios.push(String(reserva.gestorId));
        if (destinatarios.length) {
          await enviarPushAUsuarios(
            destinatarios,
            'Reserva cancelada por el cliente',
            `${reserva.nombre} canceló su reserva para el ${fechaFormateada}.`,
            '/'
          );
        }
      } else {
        // Admin/gestor cambió el estado: avisar al cliente
        // 🩹 tag por reserva para que actualizaciones del mismo estado se agrupen
        await enviarPushAUsuarios(
          [norm(reserva.email)],
          'Viajes Perdomo',
          `${reserva.nombre}, tu reserva para el ${fechaFormateada} ha sido ${accion}.`,
          '/',
          { tag: `reserva-${reserva.id}-${estadoNuevo}` }
        );
      }
    }

    res.json(reservas[index]);
  } catch (error) { res.status(500).json({ error: 'Error al actualizar reserva' }); }
});

app.delete('/api/reservas/:id', requireAuth, requirePermiso('reservas.eliminar'), async (req, res) => {
  try {
    const reservasData = await leerJSON('reservas', true);
    const reservas = reservasData.data;
    const reserva = reservas.find(r => r.id === req.params.id);
    if (!reserva) return res.status(404).json({ error: 'No encontrada' });
    if (req.sesion.rol === 'gestor' && String(reserva.gestorId) !== String(req.sesion.id)) return res.status(403).json({ error: 'Esta reserva no pertenece a tus clientes' });

    if (['pendiente', 'confirmada'].includes(reserva.estado)) {
      const guaguasData = await leerJSON('guaguas', true);
      if (guaguasData) {
        const guaguas = migrarGuaguasSiNecesario(guaguasData.data).lista;
        const gIndex = guaguas.findIndex(g => g.placa === reserva.guaguaId || g.id === reserva.guaguaId);
        if (gIndex !== -1) {
          const fechaObj = guaguas[gIndex].fechas.find(f => f.fecha === reserva.fechaViaje);
          if (fechaObj) { fechaObj.asientosDisp = (fechaObj.asientosDisp ?? 0) + Number(reserva.cantidad || 0); await guardarJSON('guaguas', guaguas, guaguasData.sha); }
        }
      }
    }

    await guardarJSON('reservas', reservas.filter(r => r.id !== req.params.id), reservasData.sha);

    // --- AVISAR AL CLIENTE DE LA ELIMINACIÓN ---
    if (reserva.email) {
      await enviarPushAUsuarios(
        [norm(reserva.email)],
        'Viajes Perdomo',
        `${reserva.nombre}, tu reserva para el ${reserva.fechaViaje} fue eliminada por administración.`,
        '/'
      );
    }

    res.json({ ok: true });
  } catch (error) { res.status(500).json({ error: 'Error al eliminar' }); }
});

// ==========================================
// ESTADÍSTICAS Y NOTIFICACIONES EN APP
// ==========================================
app.get('/api/estadisticas', requireAuth, requirePermiso('dashboard.ver'), async (req, res) => {
  try {
    const reservas = filtrarReservas((await leerJSON('reservas'))?.data || [], req.sesion);
    let totalVendidos = reservas.length, cancelados = 0, completados = 0, pendientes = 0, canceladosAdmin = 0, dineroCUP = 0, dineroMLC = 0;
    reservas.forEach(r => {
      if (r.estado === 'cancelada') cancelados++;
      else if (r.estado === 'cancelada_admin') canceladosAdmin++;
      else if (r.estado === 'completada') completados++;
      else if (r.estado === 'pendiente' || r.estado === 'confirmada') pendientes++;
      if (r.estado !== 'cancelada' && r.estado !== 'cancelada_admin') {
        if (r.moneda === 'CUP') dineroCUP += r.total || 0;
        if (r.moneda === 'MLC') dineroMLC += r.total || 0;
      }
    });
    res.json({ totalVendidos, cancelados, canceladosAdmin, completados, pendientes, dineroCUP, dineroMLC });
  } catch (error) { res.status(500).json({ error: 'Error al calcular estadísticas' }); }
});

app.get('/api/notificaciones', requireAuth, requirePermiso('notificaciones.ver'), async (req, res) => {
  try { res.json(filtrarNotificaciones((await leerJSON('notificaciones'))?.data || [], req.sesion)); } catch { res.status(500).json({ error: 'Error' }); }
});

app.post('/api/notificaciones', requireAuth, requirePermiso('notificaciones.marcar'), async (req, res) => {
  try {
    const actual = await leerJSON('notificaciones', true);
    const lista = actual ? actual.data : [];

    const gestorId = req.sesion.rol === 'gestor'
      ? String(req.sesion.id)
      : (req.body.gestorId || null);

    const nueva = {
      ...req.body,
      id: Date.now().toString(),
      fecha: new Date().toISOString(),
      leida: false,
      informada: false,
      gestorId
    };
    lista.push(nueva);
    await guardarJSON('notificaciones', lista, actual?.sha);

    // --- PUSH AL DESTINATARIO LÓGICO ---
    const destinatarios = new Set();

    if (req.body.email) destinatarios.add(norm(req.body.email));
    if (gestorId) destinatarios.add(String(gestorId));
    if (req.body.paraAdmins) {
      for (const id of await idsAdmins()) destinatarios.add(id);
    }

    if (destinatarios.size) {
      await enviarPushAUsuarios(
        [...destinatarios],
        'Viajes Perdomo',
        req.body.mensaje || 'Tienes una nueva notificación.',
        req.body.url || '/'
      );
    }

    res.status(201).json(nueva);
  } catch (e) {
    res.status(500).json({ error: 'Error al crear notificación' });
  }
});

app.put('/api/notificaciones/:id', requireAuth, requirePermiso('notificaciones.marcar'), async (req, res) => {
  const actual = await leerJSON('notificaciones', true);
  const lista = actual ? actual.data : [];
  const index = lista.findIndex(n => n.id === req.params.id);
  if (index === -1) return res.status(404).json({ error: 'No encontrada' });
  if (req.sesion.rol === 'gestor' && String(lista[index].gestorId) !== String(req.sesion.id)) return res.status(403).json({ error: 'Notificación ajena' });
  lista[index] = { ...lista[index], ...req.body }; await guardarJSON('notificaciones', lista, actual?.sha); res.json(lista[index]);
});

app.delete('/api/notificaciones/:id', requireAuth, requirePermiso('notificaciones.marcar'), async (req, res) => {
  const actual = await leerJSON('notificaciones', true);
  const lista = actual ? actual.data : [];
  const index = lista.findIndex(n => n.id === req.params.id);
  if (index === -1) return res.status(404).json({ error: 'No encontrada' });
  if (req.sesion.rol === 'gestor' && String(lista[index].gestorId) !== String(req.sesion.id)) return res.status(403).json({ error: 'Notificación ajena' });
  await guardarJSON('notificaciones', lista.filter(n => n.id !== req.params.id), actual?.sha);
  res.json({ ok: true });
});

// ==========================================
// VALORACIONES, CREDENCIALES Y CONFIG
// ==========================================
app.get('/api/valoraciones', requireAuth, requirePermiso('clientes.ver'), async (req, res) => { const data = await leerJSON('valoraciones'); res.json(data ? data.data : []); });
app.post('/api/valoraciones', requireAuth, async (req, res) => {
  const actual = await leerJSON('valoraciones', true); const lista = actual ? actual.data : [];
  const nueva = { ...req.body, id: Date.now().toString(), fecha: new Date().toISOString(), email: req.sesion.email || req.body.email, nombreCliente: req.sesion.nombre || req.body.nombreCliente };
  lista.push(nueva); await guardarJSON('valoraciones', lista, actual?.sha); res.status(201).json(nueva);
});

app.get('/api/credenciales', requireAuth, requirePermiso('credenciales.ver'), async (req, res) => {
  const data = await leerJSON('credenciales'); const lista = data ? data.data : [];
  res.json(lista.map(({ password, ...rest }) => rest));
});
app.post('/api/credenciales', requireAuth, requirePermiso('*'), async (req, res) => {
  const actual = await leerJSON('credenciales', true); const lista = actual ? actual.data : [];
  const nueva = { ...req.body, id: Date.now().toString(), rol: normalizarRol(req.body.rol) };
  lista.push(nueva); await guardarJSON('credenciales', lista, actual?.sha);
  const { password, ...safe } = nueva; res.status(201).json(safe);
});
app.put('/api/credenciales/:id', requireAuth, requirePermiso('*'), async (req, res) => {
  const actual = await leerJSON('credenciales', true); const lista = actual ? actual.data : [];
  const index = lista.findIndex(c => String(c.id) === String(req.params.id));
  if (index === -1) return res.status(404).json({ error: 'No encontrada' });
  const body = { ...req.body }; if (body.rol != null) body.rol = normalizarRol(body.rol);
  lista[index] = { ...lista[index], ...body }; await guardarJSON('credenciales', lista, actual?.sha);
  const { password, ...safe } = lista[index]; res.json(safe);
});
app.delete('/api/credenciales/:id', requireAuth, requirePermiso('*'), async (req, res) => {
  const actual = await leerJSON('credenciales', true);
  await guardarJSON('credenciales', (actual ? actual.data.filter(c => String(c.id) !== String(req.params.id)) : []), actual?.sha); res.json({ ok: true });
});

app.get('/api/config', async (req, res) => { const data = await leerJSON('config'); res.json(data ? data.data : {}); });
app.put('/api/config', requireAuth, requirePermiso('*'), async (req, res) => {
  const actual = await leerJSON('config', true); await guardarJSON('config', req.body, actual?.sha);
  res.json({ mensaje: 'Config actualizada', config: req.body });
});

// ==========================================
// DIAGNÓSTICO
// ==========================================
app.get('/api/diagnostico/sesion', requireAuth, async (req, res) => {
  try {
    const usuarios = (await leerJSON('usuarios'))?.data || [];
    const reservas = (await leerJSON('reservas'))?.data || [];
    const miId = String(req.sesion.id);
    const misUsuarios = usuarios.filter(u => String(u.gestorId || '') === miId);
    const ajenos = usuarios.filter(u => u.gestorId && String(u.gestorId) !== miId);
    res.json({ sesion: { id: req.sesion.id, usuario: req.sesion.usuario, nombre: req.sesion.nombre, rol: req.sesion.rol }, mios: { usuarios: misUsuarios }, ajenos: { usuarios: ajenos } });
  } catch (e) { res.status(500).json({ error: 'Error en diagnóstico', detalle: e.message }); }
});

// ==========================================
// ARRANQUE
// ==========================================
const PORT = process.env.PORT || 3000;
inicializarDatos().then(() => {
  app.listen(PORT, () => console.log(`🚀 Servidor en puerto ${PORT}`));
});
