import express from 'express';
import cors from 'cors';
import path from 'path';
import fs from 'fs';
import crypto from 'crypto';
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

const cache = {
  guaguas: null, reservas: null, usuarios: null, credenciales: null, config: null,
  valoraciones: null, origenes: null, destinos: null, choferes: null, notificaciones: null
};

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
// SESIONES EN MEMORIA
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
    'dashboard.ver',
    'rutas.ver', 'rutas.crear', 'rutas.eliminar',
    'guaguas.ver', 'guaguas.crear', 'guaguas.editar', 'guaguas.eliminar',
    'choferes.ver', 'choferes.crear', 'choferes.editar', 'choferes.eliminar',
    'reservas.ver', 'reservas.gestionar', 'reservas.eliminar',
    'clientes.ver', 'clientes.crear', 'clientes.editar', 'clientes.eliminar',
    'notificaciones.ver', 'notificaciones.marcar',
    'escaner.usar',
    'credenciales.ver',
  ],
  auditor: [
    'dashboard.ver', 'rutas.ver', 'guaguas.ver', 'choferes.ver',
    'reservas.ver', 'clientes.ver', 'notificaciones.ver',
    'credenciales.ver', 'auditoria.ver',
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
// AISLAMIENTO POR ownerId (nuevo método)
// ==========================================
// Un gestor tiene un `id` (de credenciales). Cada cliente, reserva y
// notificación guarda `gestorId` = id del gestor que lo creó/invitó.
// El filtro compara SIEMPRE por `id`, nunca por `usuario`.

function esGestor(sesion) {
  return !!(sesion && sesion.rol === 'gestor' && sesion.id);
}

/**
 * Devuelve true si la sesión puede ver el objeto con gestorId dado.
 * - admin/auditor: siempre
 * - gestor: solo si gestorId === sesion.id
 * - chofer: no aplica (no ve clientes/reservas ajenas)
 */
function puedeVer(sesion, gestorId) {
  if (!sesion) return false;
  if (sesion.rol === 'admin' || sesion.rol === 'auditor') return true;
  if (sesion.rol === 'gestor') return String(gestorId || '') === String(sesion.id);
  return false;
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

async function leerJSON(nombreArchivo, forzarRecarga = false) {
  try {
    if (cache[nombreArchivo] && !forzarRecarga) return cache[nombreArchivo];
    const res = await githubApi(`${nombreArchivo}.json?ref=${GITHUB_BRANCH}`);
    if (res.status === 404) return null;
    const data = await res.json();
    const contenido = Buffer.from(data.content, 'base64').toString('utf8');
    const resultado = { data: JSON.parse(contenido), sha: data.sha };
    cache[nombreArchivo] = resultado;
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
      return true;
    }
  } catch { /* fallback */ }

  await leerJSON(nombreArchivo, true);
  return true;
}

// ==========================================
// DESCARGA DE APK
// ==========================================
const APK_PATH = path.join(__dirname, '..', 'app.apk');

app.get('/descargar-apk', (req, res) => {
  if (!fs.existsSync(APK_PATH)) {
    return res.status(404).json({ error: 'APK no disponible. Contacta al administrador.' });
  }
  res.download(APK_PATH, 'Perdomos.apk', (err) => {
    if (err && !res.headersSent) res.status(500).json({ error: 'Error al descargar el APK.' });
  });
});

// ==========================================
// MIGRACIÓN DEL MODELO DE GUAGUAS
// ==========================================
function migrarGuaguasSiNecesario(lista) {
  if (!Array.isArray(lista) || lista.length === 0) return { lista, migrado: false };
  const todasNuevas = lista.every(f => Array.isArray(f.fechas));
  if (todasNuevas) return { lista, migrado: false };

  const mapa = new Map();
  for (const fila of lista) {
    const placa = fila.placa || fila.id;
    if (!placa) continue;

    if (!mapa.has(placa)) {
      mapa.set(placa, {
        id: placa, placa,
        origen: fila.origen || '', destino: fila.destino || '',
        precio: fila.precio || 0, moneda: fila.moneda || 'CUP',
        salida: fila.salida || '', duracion: fila.duracion || 0,
        asientos: fila.asientos || 0, estado: fila.estado || 'funcionamiento',
        motivoTaller: fila.motivoTaller || '', imagen: fila.imagen || '',
        fechas: []
      });
    }

    const g = mapa.get(placa);
    if (Array.isArray(fila.fechas)) {
      for (const f of fila.fechas) {
        if (!g.fechas.find(x => x.fecha === f.fecha)) {
          g.fechas.push({ fecha: f.fecha, asientosDisp: f.asientosDisp ?? 0 });
        }
      }
    } else if (fila.fecha) {
      if (!g.fechas.find(x => x.fecha === fila.fecha)) {
        g.fechas.push({ fecha: fila.fecha, asientosDisp: fila.asientosDisp ?? fila.asientos ?? 0 });
      }
    }
  }

  const resultado = Array.from(mapa.values());
  resultado.forEach(g => g.fechas.sort((a, b) => a.fecha.localeCompare(b.fecha)));
  return { lista: resultado, migrado: true };
}

// ==========================================
// MIGRACIÓN A ownerId (gestorId)
// ==========================================
/**
 * Resuelve el gestorId de un usuario antiguo a partir de su gestorCodigo
 * (string con el `usuario` del gestor). Busca en credenciales por usuario.
 */
function resolverGestorId(gestorCodigo, credenciales) {
  if (!gestorCodigo) return null;
  const g = norm(gestorCodigo);
  const cred = credenciales.find(c =>
    normalizarRol(c.rol) === 'gestor' && norm(c.usuario) === g
  );
  return cred ? String(cred.id) : null;
}

async function migrarAOwnerId() {
  try {
    const credData = await leerJSON('credenciales', true);
    const credenciales = credData ? credData.data : [];
    if (!credenciales.length) return;

    // ---- USUARIOS ----
    const usuariosData = await leerJSON('usuarios', true);
    if (usuariosData && Array.isArray(usuariosData.data)) {
      let cambios = 0;
      const usuarios = usuariosData.data.map(u => {
        if (u.gestorId) return u; // ya migrado
        const gid = resolverGestorId(u.gestorCodigo, credenciales);
        if (gid) { cambios++; return { ...u, gestorId: gid }; }
        return u;
      });
      if (cambios > 0) {
        console.log(`🔧 Migrando ${cambios} usuario(s) a gestorId...`);
        await guardarJSON('usuarios', usuarios, usuariosData.sha);
      }
    }

    // ---- RESERVAS ----
    const reservasData = await leerJSON('reservas', true);
    if (reservasData && Array.isArray(reservasData.data)) {
      let cambios = 0;
      const reservas = reservasData.data.map(r => {
        if (r.gestorId) return r;
        const gid = resolverGestorId(r.gestorCodigo, credenciales);
        if (gid) { cambios++; return { ...r, gestorId: gid }; }
        return r;
      });
      if (cambios > 0) {
        console.log(`🔧 Migrando ${cambios} reserva(s) a gestorId...`);
        await guardarJSON('reservas', reservas, reservasData.sha);
      }
    }

    // ---- NOTIFICACIONES ----
    const notifsData = await leerJSON('notificaciones', true);
    if (notifsData && Array.isArray(notifsData.data)) {
      let cambios = 0;
      const notifs = notifsData.data.map(n => {
        if (n.gestorId) return n;
        const gid = resolverGestorId(n.gestorCodigo, credenciales);
        if (gid) { cambios++; return { ...n, gestorId: gid }; }
        return n;
      });
      if (cambios > 0) {
        console.log(`🔧 Migrando ${cambios} notificación(es) a gestorId...`);
        await guardarJSON('notificaciones', notifs, notifsData.sha);
      }
    }
  } catch (e) {
    console.error('⚠️ Error en migración a gestorId:', e.message);
  }
}

// ==========================================
// VALIDACIONES
// ==========================================
const esFechaISO = (s) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s);
const esEnteroPositivo = (n) => Number.isInteger(n) && n > 0;

// ==========================================
// INICIALIZACIÓN
// ==========================================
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
      if (migrado) {
        await guardarJSON('guaguas', lista, guaguasActual.sha);
        console.log('✅ Migración de guaguas completada.');
      }
    }

    // Migración a gestorId (nuevo método)
    await migrarAOwnerId();

    console.log('🎉 Inicialización completada.');
  } catch (error) {
    console.error('⚠️ Error crítico inicializando datos:', error.message);
  }
}

// ==========================================
// AUTH: LOGIN CLIENTE
// ==========================================
app.post('/api/auth/login', rateLimitAuth, async (req, res) => {
  try {
    const { email, password } = req.body || {};
    if (!email || !password) return res.status(400).json({ error: 'Faltan credenciales' });

    const data = await leerJSON('usuarios');
    const usuarios = data ? data.data : [];
    const usuario = usuarios.find(u => norm(u.email) === norm(email) && u.password === password);
    if (!usuario) return res.status(401).json({ error: 'Credenciales incorrectas' });

    const token = crearSesion({
      id: usuario.id,
      email: usuario.email,
      nombre: usuario.nombre,
      rol: 'cliente',
      gestorId: usuario.gestorId || null
    });

    res.json({
      mensaje: 'Login exitoso',
      token,
      usuario: {
        id: usuario.id,
        nombre: usuario.nombre,
        email: usuario.email,
        gestorId: usuario.gestorId || null
      }
    });
  } catch { res.status(500).json({ error: 'Error al iniciar sesión' }); }
});

// ==========================================
// AUTH: LOGIN STAFF
// ==========================================
app.post('/api/auth/login-admin', rateLimitAuth, async (req, res) => {
  try {
    const { usuario, password } = req.body || {};
    if (!usuario || !password) return res.status(400).json({ error: 'Faltan credenciales' });

    const data = await leerJSON('credenciales', true);
    const lista = data ? data.data : [];
    const encontrado = lista.find(c => norm(c.usuario) === norm(usuario) && c.password === password);
    if (!encontrado) return res.status(401).json({ error: 'Credenciales incorrectas' });

    const rol = normalizarRol(encontrado.rol);

    const token = crearSesion({
      id: String(encontrado.id),
      usuario: String(encontrado.usuario || '').trim(),
      nombre: encontrado.nombre || encontrado.usuario,
      rol
    });

    res.json({
      mensaje: 'Login exitoso',
      token,
      usuario: {
        id: String(encontrado.id),
        usuario: String(encontrado.usuario || '').trim(),
        nombre: encontrado.nombre,
        rol
      }
    });
  } catch { res.status(500).json({ error: 'Error al iniciar sesión' }); }
});

// ==========================================
// AUTH: REGISTRO CLIENTE
// ==========================================
app.post('/api/auth/register', rateLimitAuth, async (req, res) => {
  try {
    const { nombre, email, password, gestorId, gestorCodigo } = req.body || {};
    if (!nombre || !email || !password) return res.status(400).json({ error: 'Faltan datos' });

    const credData = await leerJSON('credenciales');
    const credenciales = credData ? credData.data : [];

    // Resolver gestor: por id (nuevo) o por usuario (compatibilidad)
    let gestorEncontrado = null;
    if (gestorId) {
      gestorEncontrado = credenciales.find(c =>
        normalizarRol(c.rol) === 'gestor' && String(c.id) === String(gestorId)
      );
    } else if (gestorCodigo) {
      gestorEncontrado = credenciales.find(c =>
        normalizarRol(c.rol) === 'gestor' && norm(c.usuario) === norm(gestorCodigo)
      );
    }
    if (!gestorEncontrado) return res.status(400).json({ error: 'Gestor no válido' });

    const data = await leerJSON('usuarios', true);
    const usuarios = data ? data.data : [];
    const sha = data ? data.sha : null;
    if (usuarios.find(u => norm(u.email) === norm(email))) {
      return res.status(400).json({ error: 'Correo registrado' });
    }

    const nuevoUsuario = {
      id: Date.now().toString(),
      nombre,
      email: norm(email),
      password,
      gestorId: String(gestorEncontrado.id),
      gestorCodigo: String(gestorEncontrado.usuario).trim() // legado, por compatibilidad
    };
    usuarios.push(nuevoUsuario);
    await guardarJSON('usuarios', usuarios, sha);

    const token = crearSesion({
      id: nuevoUsuario.id,
      email: nuevoUsuario.email,
      nombre: nuevoUsuario.nombre,
      rol: 'cliente',
      gestorId: nuevoUsuario.gestorId
    });

    res.status(201).json({
      mensaje: 'Usuario creado',
      token,
      usuario: {
        id: nuevoUsuario.id,
        nombre: nuevoUsuario.nombre,
        email: nuevoUsuario.email,
        gestorId: nuevoUsuario.gestorId
      }
    });
  } catch { res.status(500).json({ error: 'Error al registrar' }); }
});

// ==========================================
// AUTH: LOGOUT
// ==========================================
app.post('/api/auth/logout', requireAuth, (req, res) => {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : null;
  if (token) SESIONES.delete(token);
  res.json({ ok: true });
});

// ==========================================
// GESTORES (público, para el <select> de registro)
// ==========================================
app.get('/api/gestores', async (req, res) => {
  try {
    const data = await leerJSON('credenciales');
    const credenciales = data ? data.data : [];
    const gestores = credenciales
      .filter(c => normalizarRol(c.rol) === 'gestor')
      .map(c => ({
        id: String(c.id),
        usuario: String(c.usuario || '').trim(),
        nombre: c.nombre || c.usuario
      }));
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
    const sha = actual ? actual.sha : null;
    if (lista.find(u => norm(u.email) === norm(req.body.email))) {
      return res.status(400).json({ error: 'Correo ya registrado' });
    }

    // gestorId: si es gestor, se asigna a sí mismo. Si es admin, usa el enviado.
    let gestorId = req.body.gestorId || null;
    let gestorCodigo = req.body.gestorCodigo || null;
    if (req.sesion.rol === 'gestor') {
      gestorId = String(req.sesion.id);
      gestorCodigo = req.sesion.usuario;
    } else if (gestorId && !gestorCodigo) {
      // Resolver gestorCodigo desde credenciales
      const credData = await leerJSON('credenciales');
      const cred = (credData?.data || []).find(c => String(c.id) === String(gestorId));
      if (cred) gestorCodigo = cred.usuario;
    }

    const nuevo = {
      ...req.body,
      id: Date.now().toString(),
      email: norm(req.body.email),
      gestorId,
      gestorCodigo
    };
    lista.push(nuevo);
    await guardarJSON('usuarios', lista, sha);
    const { password, ...safe } = nuevo;
    res.status(201).json(safe);
  } catch { res.status(500).json({ error: 'Error al crear usuario' }); }
});

app.put('/api/usuarios/:id', requireAuth, requirePermiso('clientes.editar'), async (req, res) => {
  try {
    const actual = await leerJSON('usuarios', true);
    const lista = actual ? actual.data : [];
    const sha = actual ? actual.sha : null;
    const index = lista.findIndex(u => u.id === req.params.id);
    if (index === -1) return res.status(404).json({ error: 'Usuario no encontrado' });

    // Un gestor solo puede editar sus clientes
    if (req.sesion.rol === 'gestor' && String(lista[index].gestorId) !== String(req.sesion.id)) {
      return res.status(403).json({ error: 'Este cliente no fue invitado por ti' });
    }

    const body = { ...req.body };
    if (req.sesion.rol === 'gestor') {
      delete body.gestorId;
      delete body.gestorCodigo;
    }

    lista[index] = { ...lista[index], ...body };
    await guardarJSON('usuarios', lista, sha);
    const { password, ...safe } = lista[index];
    res.json(safe);
  } catch { res.status(500).json({ error: 'Error al actualizar usuario' }); }
});

app.delete('/api/usuarios/:id', requireAuth, requirePermiso('clientes.eliminar'), async (req, res) => {
  try {
    const actual = await leerJSON('usuarios', true);
    const lista = actual ? actual.data : [];
    const sha = actual ? actual.sha : null;

    const usuario = lista.find(u => u.id === req.params.id);
    if (!usuario) return res.status(404).json({ error: 'Usuario no encontrado' });

    if (req.sesion.rol === 'gestor' && String(usuario.gestorId) !== String(req.sesion.id)) {
      return res.status(403).json({ error: 'Este cliente no fue invitado por ti' });
    }

    const filtrada = lista.filter(u => u.id !== req.params.id);
    await guardarJSON('usuarios', filtrada, sha);

    // Limpiar reservas y notificaciones del cliente
    try {
      const emailLower = norm(usuario.email);
      const reservasData = await leerJSON('reservas', true);
      if (reservasData) {
        const reservasFiltradas = (reservasData.data || []).filter(r => norm(r.email) !== emailLower);
        await guardarJSON('reservas', reservasFiltradas, reservasData.sha);
      }
      const notifsData = await leerJSON('notificaciones', true);
      if (notifsData) {
        const notifsFiltradas = (notifsData.data || []).filter(n => norm(n.email) !== emailLower);
        await guardarJSON('notificaciones', notifsFiltradas, notifsData.sha);
      }
    } catch (e) {
      console.warn('No se pudieron limpiar reservas/notifs:', e.message);
    }

    res.json({ ok: true });
  } catch { res.status(500).json({ error: 'Error al eliminar usuario' }); }
});

// ==========================================
// MIS RESERVAS (CLIENTE)
// ==========================================
app.get('/api/mis-reservas', requireAuth, async (req, res) => {
  try {
    if (req.sesion.rol !== 'cliente') {
      return res.status(403).json({ error: 'Solo para clientes' });
    }
    const data = await leerJSON('reservas');
    const todas = data ? data.data : [];
    const email = norm(req.sesion.email);
    res.json(todas.filter(r => norm(r.email) === email));
  } catch { res.status(500).json({ error: 'Error cargando reservas' }); }
});

// ==========================================
// ORÍGENES Y DESTINOS
// ==========================================
app.get('/api/origenes', async (req, res) => {
  const data = await leerJSON('origenes');
  res.json(data ? data.data : []);
});
app.post('/api/origenes', requireAuth, requirePermiso('rutas.crear'), async (req, res) => {
  const actual = await leerJSON('origenes', true);
  const lista = actual ? actual.data : [];
  const nombre = String(req.body.nombre || '').trim();
  if (!nombre) return res.status(400).json({ error: 'Nombre vacío' });
  if (lista.includes(nombre)) return res.status(400).json({ error: 'Ya existe' });
  lista.push(nombre);
  await guardarJSON('origenes', lista, actual?.sha);
  res.status(201).json(lista);
});
app.delete('/api/origenes/:nombre', requireAuth, requirePermiso('rutas.eliminar'), async (req, res) => {
  const actual = await leerJSON('origenes', true);
  const lista = actual ? actual.data.filter(o => o !== req.params.nombre) : [];
  await guardarJSON('origenes', lista, actual?.sha);
  res.json({ ok: true });
});

app.get('/api/destinos', async (req, res) => {
  const data = await leerJSON('destinos');
  res.json(data ? data.data : []);
});
app.post('/api/destinos', requireAuth, requirePermiso('rutas.crear'), async (req, res) => {
  const actual = await leerJSON('destinos', true);
  const lista = actual ? actual.data : [];
  const nombre = String(req.body.nombre || '').trim();
  if (!nombre) return res.status(400).json({ error: 'Nombre vacío' });
  if (lista.includes(nombre)) return res.status(400).json({ error: 'Ya existe' });
  lista.push(nombre);
  await guardarJSON('destinos', lista, actual?.sha);
  res.status(201).json(lista);
});
app.delete('/api/destinos/:nombre', requireAuth, requirePermiso('rutas.eliminar'), async (req, res) => {
  const actual = await leerJSON('destinos', true);
  const lista = actual ? actual.data.filter(d => d !== req.params.nombre) : [];
  await guardarJSON('destinos', lista, actual?.sha);
  res.json({ ok: true });
});

// ==========================================
// CHOFERES
// ==========================================
app.get('/api/choferes', requireAuth, requirePermiso('choferes.ver'), async (req, res) => {
  const data = await leerJSON('choferes');
  res.json(data ? data.data : []);
});

app.post('/api/choferes', requireAuth, requirePermiso('choferes.crear'), async (req, res) => {
  const actual = await leerJSON('choferes', true);
  const lista = actual ? actual.data : [];
  const nuevo = { ...req.body, id: Date.now().toString() };
  lista.push(nuevo);
  await guardarJSON('choferes', lista, actual?.sha);
  res.status(201).json(nuevo);
});

app.put('/api/choferes/:id', requireAuth, requirePermiso('choferes.editar'), async (req, res) => {
  const actual = await leerJSON('choferes', true);
  const lista = actual ? actual.data : [];
  const index = lista.findIndex(c => c.id === req.params.id);
  if (index === -1) return res.status(404).json({ error: 'No encontrado' });
  lista[index] = { ...lista[index], ...req.body };
  await guardarJSON('choferes', lista, actual?.sha);
  res.json(lista[index]);
});

app.delete('/api/choferes/:id', requireAuth, requirePermiso('choferes.eliminar'), async (req, res) => {
  const actual = await leerJSON('choferes', true);
  const lista = actual ? actual.data.filter(c => c.id !== req.params.id) : [];
  await guardarJSON('choferes', lista, actual?.sha);
  res.json({ ok: true });
});

// ==========================================
// GUAGUAS
// ==========================================
app.get('/api/guaguas', async (req, res) => {
  try {
    const data = await leerJSON('guaguas');
    const lista = data ? data.data : [];
    const { lista: migrada, migrado } = migrarGuaguasSiNecesario(lista);
    if (migrado && data?.sha) {
      try { await guardarJSON('guaguas', migrada, data.sha); } catch (e) { console.warn(e.message); }
    }
    res.json(migrada);
  } catch (error) {
    res.status(500).json({ error: 'Error cargando guaguas' });
  }
});

app.post('/api/guaguas', requireAuth, requirePermiso('guaguas.crear'), async (req, res) => {
  try {
    const actual = await leerJSON('guaguas', true);
    const sha = actual ? actual.sha : null;
    let lista = actual ? actual.data : [];
    const { lista: migrada } = migrarGuaguasSiNecesario(lista);
    lista = migrada;

    const body = req.body || {};
    const placa = (body.placa || body.id || '').toString().trim();
    if (!placa) return res.status(400).json({ error: 'Falta la placa' });
    const fecha = body.fecha;
    if (!esFechaISO(fecha)) return res.status(400).json({ error: 'Fecha inválida (YYYY-MM-DD)' });

    let guagua = lista.find(g => g.placa === placa || g.id === placa);
    const asientosTotales = body.asientos != null ? Number(body.asientos) : null;
    const asientosDispBody = body.asientosDisp != null ? Number(body.asientosDisp) : null;
    const asientosDispFinal = asientosDispBody != null ? asientosDispBody : (asientosTotales ?? 0);

    if (!guagua) {
      guagua = {
        id: placa, placa, origen: body.origen || '', destino: body.destino || '',
        precio: Number(body.precio) || 0, moneda: body.moneda || 'CUP',
        salida: body.salida || '', duracion: Number(body.duracion) || 0,
        asientos: Number(body.asientos) || 0, estado: body.estado || 'funcionamiento',
        motivoTaller: body.motivoTaller || '', imagen: body.imagen || '',
        fechas: [{ fecha, asientosDisp: asientosDispFinal }]
      };
      lista.push(guagua);
    } else {
      if (body.origen != null)       guagua.origen = body.origen;
      if (body.destino != null)      guagua.destino = body.destino;
      if (body.precio != null)       guagua.precio = Number(body.precio);
      if (body.moneda != null)       guagua.moneda = body.moneda;
      if (body.salida != null)       guagua.salida = body.salida;
      if (body.duracion != null)     guagua.duracion = Number(body.duracion);
      if (body.asientos != null)     guagua.asientos = Number(body.asientos);
      if (body.estado != null)       guagua.estado = body.estado;
      if (body.motivoTaller != null) guagua.motivoTaller = body.motivoTaller;
      if (body.imagen != null)       guagua.imagen = body.imagen;

      const idx = guagua.fechas.findIndex(f => f.fecha === fecha);
      if (idx === -1) {
        guagua.fechas.push({ fecha, asientosDisp: asientosDispFinal });
      } else if (asientosDispBody != null) {
        guagua.fechas[idx].asientosDisp = asientosDispBody;
      }
      guagua.fechas.sort((a, b) => a.fecha.localeCompare(b.fecha));
    }

    await guardarJSON('guaguas', lista, sha);
    res.status(201).json(guagua);
  } catch (error) {
    res.status(500).json({ error: 'Error al guardar guagua' });
  }
});

app.put('/api/guaguas/:placa', requireAuth, requirePermiso('guaguas.editar'), async (req, res) => {
  try {
    const actual = await leerJSON('guaguas', true);
    const sha = actual ? actual.sha : null;
    let lista = actual ? actual.data : [];
    const { lista: migrada } = migrarGuaguasSiNecesario(lista);
    lista = migrada;

    const idx = lista.findIndex(g => g.placa === req.params.placa || g.id === req.params.placa);
    if (idx === -1) return res.status(404).json({ error: 'No encontrada' });

    const campos = ['origen', 'destino', 'precio', 'moneda', 'salida', 'duracion', 'asientos', 'estado', 'motivoTaller', 'imagen'];
    for (const c of campos) {
      if (req.body[c] != null) lista[idx][c] = req.body[c];
    }

    await guardarJSON('guaguas', lista, sha);
    res.json(lista[idx]);
  } catch (error) {
    res.status(500).json({ error: 'Error al actualizar' });
  }
});

app.put('/api/guaguas/:placa/cambiar-placa', requireAuth, requirePermiso('guaguas.editar'), async (req, res) => {
  try {
    const { nuevaPlaca } = req.body || {};
    if (!nuevaPlaca) return res.status(400).json({ error: 'Falta la nueva placa' });
    const actual = await leerJSON('guaguas', true);
    const sha = actual ? actual.sha : null;
    let lista = actual ? actual.data : [];
    const { lista: migrada } = migrarGuaguasSiNecesario(lista);
    lista = migrada;

    const idx = lista.findIndex(g => g.placa === req.params.placa || g.id === req.params.placa);
    if (idx === -1) return res.status(404).json({ error: 'Guagua no encontrada' });
    if (lista.some((g, i) => i !== idx && (g.placa === nuevaPlaca || g.id === nuevaPlaca))) {
      return res.status(400).json({ error: 'Ya existe una guagua con esa placa' });
    }

    const placaVieja = lista[idx].placa;
    lista[idx].id = nuevaPlaca;
    lista[idx].placa = nuevaPlaca;

    await guardarJSON('guaguas', lista, sha);

    try {
      const reservasData = await leerJSON('reservas', true);
      if (reservasData) {
        let cambiadas = 0;
        const reservas = (reservasData.data || []).map(r => {
          if (r.guaguaId === placaVieja) { cambiadas++; return { ...r, guaguaId: nuevaPlaca }; }
          return r;
        });
        if (cambiadas > 0) await guardarJSON('reservas', reservas, reservasData.sha);
      }
    } catch (e) { console.warn(e.message); }

    res.json(lista[idx]);
  } catch (error) {
    res.status(500).json({ error: 'Error al cambiar la placa' });
  }
});

app.delete('/api/guaguas/:placa', requireAuth, requirePermiso('guaguas.eliminar'), async (req, res) => {
  try {
    const actual = await leerJSON('guaguas', true);
    const sha = actual ? actual.sha : null;
    let lista = actual ? actual.data : [];
    const { lista: migrada } = migrarGuaguasSiNecesario(lista);
    lista = migrada;

    const filtrada = lista.filter(g => g.placa !== req.params.placa && g.id !== req.params.placa);
    await guardarJSON('guaguas', filtrada, sha);
    res.json({ ok: true, eliminadas: lista.length - filtrada.length });
  } catch (error) {
    res.status(500).json({ error: 'Error al eliminar' });
  }
});

app.delete('/api/guaguas/:placa/:fecha', requireAuth, requirePermiso('guaguas.editar'), async (req, res) => {
  try {
    const actual = await leerJSON('guaguas', true);
    const sha = actual ? actual.sha : null;
    let lista = actual ? actual.data : [];
    const { lista: migrada } = migrarGuaguasSiNecesario(lista);
    lista = migrada;

    const idx = lista.findIndex(g => g.placa === req.params.placa || g.id === req.params.placa);
    if (idx === -1) return res.status(404).json({ error: 'Guagua no encontrada' });

    lista[idx].fechas = lista[idx].fechas.filter(f => f.fecha !== req.params.fecha);
    await guardarJSON('guaguas', lista, sha);
    res.json({ ok: true });
  } catch (error) {
    res.status(500).json({ error: 'Error al eliminar fecha' });
  }
});

// ==========================================
// RESERVAS
// ==========================================
app.get('/api/reservas', requireAuth, requirePermiso('reservas.ver'), async (req, res) => {
  try {
    const reservasData = await leerJSON('reservas');
    const reservas = reservasData ? reservasData.data : [];
    res.json(filtrarReservas(reservas, req.sesion));
  } catch { res.status(500).json({ error: 'Error cargando reservas' }); }
});

app.post('/api/reservas', requireAuth, async (req, res) => {
  try {
    if (req.sesion.rol !== 'cliente') {
      return res.status(403).json({ error: 'Solo clientes pueden reservar' });
    }

    const { guaguaId, cantidad, fechaViaje } = req.body || {};
    const cantidadNum = Number(cantidad);
    if (!guaguaId || !esFechaISO(fechaViaje) || !esEnteroPositivo(cantidadNum)) {
      return res.status(400).json({ error: 'Faltan datos válidos' });
    }

    const guaguasData = await leerJSON('guaguas', true);
    if (!guaguasData) return res.status(500).json({ error: 'Error leyendo guaguas' });

    const guaguas = migrarGuaguasSiNecesario(guaguasData.data).lista;
    const gIndex = guaguas.findIndex(g => g.placa === guaguaId || g.id === guaguaId);
    if (gIndex === -1) return res.status(404).json({ error: 'Guagua no encontrada' });

    const guagua = guaguas[gIndex];
    const fechaObj = guagua.fechas.find(f => f.fecha === fechaViaje);
    if (!fechaObj) return res.status(400).json({ error: 'Fecha no disponible' });

    const dispActual = fechaObj.asientosDisp ?? guagua.asientos ?? 0;
    if (dispActual < cantidadNum) {
      return res.status(400).json({ error: 'Sin asientos suficientes' });
    }

    const reservasData = await leerJSON('reservas', true);
    const reservas = reservasData ? reservasData.data : [];

    const nuevaReserva = {
      nombre: req.sesion.nombre,
      email: norm(req.sesion.email),
      gestorId: req.sesion.gestorId || null,   // ← del cliente, no del gestor que la gestiona
      ci: req.body.ci || '',
      telefono: req.body.telefono || '',
      guaguaId,
      fechaViaje,
      cantidad: cantidadNum,
      id: Date.now().toString(),
      codigo: 'VP-' + Math.random().toString(36).substring(2, 8).toUpperCase(),
      total: (guagua.precio || 0) * cantidadNum,
      moneda: guagua.moneda || 'CUP',
      estado: 'pendiente',
      createdAt: new Date().toISOString()
    };
    reservas.push(nuevaReserva);
    fechaObj.asientosDisp = dispActual - cantidadNum;

    await guardarJSON('reservas', reservas, reservasData?.sha);
    await guardarJSON('guaguas', guaguas, guaguasData.sha);

    // Notificación al gestor del cliente
    const notifsData = await leerJSON('notificaciones', true);
    const notifs = notifsData ? notifsData.data : [];
    notifs.push({
      id: Date.now().toString() + '_notif',
      tipo: 'nueva_reserva',
      mensaje: `🚌 Nueva reserva: ${nuevaReserva.nombre} reservó ${cantidadNum} asiento(s) para ${guagua.origen} → ${guagua.destino} (${fechaViaje}).`,
      cliente: nuevaReserva.nombre,
      email: nuevaReserva.email,
      gestorId: nuevaReserva.gestorId,
      codigoReserva: nuevaReserva.codigo,
      fecha: new Date().toISOString(),
      leida: false,
      informada: false
    });
    await guardarJSON('notificaciones', notifs, notifsData?.sha);

    res.status(201).json(nuevaReserva);
  } catch (error) {
    res.status(500).json({ error: 'Error al procesar reserva' });
  }
});

app.put('/api/reservas/:id', requireAuth, requirePermiso('reservas.gestionar'), async (req, res) => {
  try {
    const reservasData = await leerJSON('reservas', true);
    if (!reservasData) return res.status(500).json({ error: 'Error leyendo reservas' });
    const reservas = reservasData.data;
    const index = reservas.findIndex(r => r.id === req.params.id);
    if (index === -1) return res.status(404).json({ error: 'No encontrada' });

    // Un gestor solo gestiona reservas de sus clientes
    if (req.sesion.rol === 'gestor' && String(reservas[index].gestorId) !== String(req.sesion.id)) {
      return res.status(403).json({ error: 'Esta reserva no pertenece a tus clientes' });
    }

    const estadoAnterior = reservas[index].estado;
    const estadoNuevo = req.body.estado;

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
    res.json(reservas[index]);
  } catch (error) {
    res.status(500).json({ error: 'Error al actualizar reserva' });
  }
});

app.delete('/api/reservas/:id', requireAuth, requirePermiso('reservas.eliminar'), async (req, res) => {
  try {
    const reservasData = await leerJSON('reservas', true);
    if (!reservasData) return res.status(500).json({ error: 'Error leyendo reservas' });
    const reservas = reservasData.data;
    const reserva = reservas.find(r => r.id === req.params.id);
    if (!reserva) return res.status(404).json({ error: 'No encontrada' });

    if (req.sesion.rol === 'gestor' && String(reserva.gestorId) !== String(req.sesion.id)) {
      return res.status(403).json({ error: 'Esta reserva no pertenece a tus clientes' });
    }

    if (['pendiente', 'confirmada'].includes(reserva.estado)) {
      const guaguasData = await leerJSON('guaguas', true);
      if (guaguasData) {
        const guaguas = migrarGuaguasSiNecesario(guaguasData.data).lista;
        const gIndex = guaguas.findIndex(g => g.placa === reserva.guaguaId || g.id === reserva.guaguaId);
        if (gIndex !== -1) {
          const fechaObj = guaguas[gIndex].fechas.find(f => f.fecha === reserva.fechaViaje);
          if (fechaObj) {
            fechaObj.asientosDisp = (fechaObj.asientosDisp ?? 0) + Number(reserva.cantidad || 0);
            await guardarJSON('guaguas', guaguas, guaguasData.sha);
          }
        }
      }
    }

    const filtradas = reservas.filter(r => r.id !== req.params.id);
    await guardarJSON('reservas', filtradas, reservasData.sha);
    res.json({ ok: true });
  } catch (error) {
    res.status(500).json({ error: 'Error al eliminar' });
  }
});

// ==========================================
// ESTADÍSTICAS
// ==========================================
app.get('/api/estadisticas', requireAuth, requirePermiso('dashboard.ver'), async (req, res) => {
  try {
    const reservasData = await leerJSON('reservas');
    const todas = reservasData ? reservasData.data : [];
    const reservas = filtrarReservas(todas, req.sesion);

    let totalVendidos = reservas.length;
    let cancelados = 0, completados = 0, pendientes = 0, canceladosAdmin = 0;
    let dineroCUP = 0, dineroMLC = 0;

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
  } catch (error) {
    res.status(500).json({ error: 'Error al calcular estadísticas' });
  }
});

// ==========================================
// NOTIFICACIONES
// ==========================================
app.get('/api/notificaciones', requireAuth, requirePermiso('notificaciones.ver'), async (req, res) => {
  try {
    const notifsData = await leerJSON('notificaciones');
    const notifs = notifsData ? notifsData.data : [];
    res.json(filtrarNotificaciones(notifs, req.sesion));
  } catch { res.status(500).json({ error: 'Error cargando notificaciones' }); }
});

app.post('/api/notificaciones', requireAuth, requirePermiso('notificaciones.marcar'), async (req, res) => {
  const actual = await leerJSON('notificaciones', true);
  const lista = actual ? actual.data : [];
  const nueva = {
    ...req.body,
    id: Date.now().toString(),
    fecha: new Date().toISOString(),
    leida: false,
    informada: false,
    gestorId: req.sesion.rol === 'gestor' ? String(req.sesion.id) : (req.body.gestorId || null)
  };
  lista.push(nueva);
  await guardarJSON('notificaciones', lista, actual?.sha);
  res.status(201).json(nueva);
});

app.put('/api/notificaciones/:id', requireAuth, requirePermiso('notificaciones.marcar'), async (req, res) => {
  const actual = await leerJSON('notificaciones', true);
  const lista = actual ? actual.data : [];
  const index = lista.findIndex(n => n.id === req.params.id);
  if (index === -1) return res.status(404).json({ error: 'No encontrada' });

  if (req.sesion.rol === 'gestor' && String(lista[index].gestorId) !== String(req.sesion.id)) {
    return res.status(403).json({ error: 'Notificación ajena' });
  }

  lista[index] = { ...lista[index], ...req.body };
  await guardarJSON('notificaciones', lista, actual?.sha);
  res.json(lista[index]);
});

app.delete('/api/notificaciones/:id', requireAuth, requirePermiso('notificaciones.marcar'), async (req, res) => {
  const actual = await leerJSON('notificaciones', true);
  const lista = actual ? actual.data.filter(n => n.id !== req.params.id) : [];
  await guardarJSON('notificaciones', lista, actual?.sha);
  res.json({ ok: true });
});

// ==========================================
// VALORACIONES Y CONFIG
// ==========================================
app.get('/api/valoraciones', requireAuth, requirePermiso('clientes.ver'), async (req, res) => {
  const data = await leerJSON('valoraciones');
  res.json(data ? data.data : []);
});
app.post('/api/valoraciones', requireAuth, async (req, res) => {
  const actual = await leerJSON('valoraciones', true);
  const lista = actual ? actual.data : [];
  const nueva = {
    ...req.body,
    id: Date.now().toString(),
    fecha: new Date().toISOString(),
    email: req.sesion.email || req.body.email,
    nombreCliente: req.sesion.nombre || req.body.nombreCliente
  };
  lista.push(nueva);
  await guardarJSON('valoraciones', lista, actual?.sha);
  res.status(201).json(nueva);
});

app.get('/api/credenciales', requireAuth, requirePermiso('credenciales.ver'), async (req, res) => {
  const data = await leerJSON('credenciales');
  const lista = data ? data.data : [];
  const safe = lista.map(({ password, ...rest }) => rest);
  res.json(safe);
});
app.post('/api/credenciales', requireAuth, requirePermiso('*'), async (req, res) => {
  const actual = await leerJSON('credenciales', true);
  const lista = actual ? actual.data : [];
  const nueva = {
    ...req.body,
    id: Date.now().toString(),
    rol: normalizarRol(req.body.rol)
  };
  lista.push(nueva);
  await guardarJSON('credenciales', lista, actual?.sha);
  const { password, ...safe } = nueva;
  res.status(201).json(safe);
});
app.put('/api/credenciales/:id', requireAuth, requirePermiso('*'), async (req, res) => {
  const actual = await leerJSON('credenciales', true);
  const lista = actual ? actual.data : [];
  const index = lista.findIndex(c => String(c.id) === String(req.params.id));
  if (index === -1) return res.status(404).json({ error: 'No encontrada' });
  const body = { ...req.body };
  if (body.rol != null) body.rol = normalizarRol(body.rol);
  lista[index] = { ...lista[index], ...body };
  await guardarJSON('credenciales', lista, actual?.sha);
  const { password, ...safe } = lista[index];
  res.json(safe);
});
app.delete('/api/credenciales/:id', requireAuth, requirePermiso('*'), async (req, res) => {
  const actual = await leerJSON('credenciales', true);
  const lista = actual ? actual.data.filter(c => String(c.id) !== String(req.params.id)) : [];
  await guardarJSON('credenciales', lista, actual?.sha);
  res.json({ ok: true });
});

app.get('/api/config', async (req, res) => {
  const data = await leerJSON('config');
  res.json(data ? data.data : {});
});
app.put('/api/config', requireAuth, requirePermiso('*'), async (req, res) => {
  const actual = await leerJSON('config', true);
  await guardarJSON('config', req.body, actual?.sha);
  res.json({ mensaje: 'Config actualizada', config: req.body });
});

// ==========================================
// DIAGNÓSTICO (nuevo método)
// ==========================================
/**
 * Devuelve exactamente lo que el servidor considera "tuyo" según tu sesión.
 * Úsalo para verificar el aislamiento sin depender del frontend.
 */
app.get('/api/diagnostico/sesion', requireAuth, async (req, res) => {
  try {
    const usuarios = (await leerJSON('usuarios'))?.data || [];
    const reservas = (await leerJSON('reservas'))?.data || [];
    const notifs = (await leerJSON('notificaciones'))?.data || [];

    const miId = String(req.sesion.id);
    const misUsuarios = usuarios.filter(u => String(u.gestorId || '') === miId);
    const ajenos = usuarios.filter(u => u.gestorId && String(u.gestorId) !== miId);

    res.json({
      sesion: {
        id: req.sesion.id,
        usuario: req.sesion.usuario,
        nombre: req.sesion.nombre,
        rol: req.sesion.rol
      },
      totales: {
        usuarios: usuarios.length,
        reservas: reservas.length,
        notificaciones: notifs.length
      },
      mios: {
        usuarios: misUsuarios.map(u => ({ id: u.id, nombre: u.nombre, email: u.email, gestorId: u.gestorId })),
        reservas: reservas.filter(r => String(r.gestorId || '') === miId).map(r => ({ id: r.id, codigo: r.codigo, email: r.email, gestorId: r.gestorId })),
        notificaciones: notifs.filter(n => String(n.gestorId || '') === miId).map(n => ({ id: n.id, tipo: n.tipo, gestorId: n.gestorId }))
      },
      ajenos: {
        usuarios: ajenos.map(u => ({ id: u.id, nombre: u.nombre, gestorId: u.gestorId }))
      }
    });
  } catch (e) {
    res.status(500).json({ error: 'Error en diagnóstico', detalle: e.message });
  }
});

// ==========================================
// ARRANQUE
// ==========================================
const PORT = process.env.PORT || 3000;
inicializarDatos().then(() => {
  app.listen(PORT, () => console.log(`🚀 Servidor en puerto ${PORT}`));
});
