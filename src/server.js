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
// NORMALIZACIÓN (case-insensitive + trim)
// ==========================================
const norm = (s) => String(s || '').trim().toLowerCase();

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
function limpiarSesionesExpiradas() {
  const ahora = Date.now();
  for (const [t, s] of SESIONES) if (s.exp < ahora) SESIONES.delete(t);
}
setInterval(limpiarSesionesExpiradas, 10 * 60 * 1000);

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

const ROLES_VALIDOS = ['admin', 'gestor', 'auditor', 'chofer'];
const ROL_ALIAS = { 'administrador': 'admin', 'administrator': 'admin' };

function normalizarRol(rolRaw) {
  const r = String(rolRaw || '').trim().toLowerCase();
  if (ROL_ALIAS[r]) return ROL_ALIAS[r];
  if (ROLES_VALIDOS.includes(r)) return r;
  return 'gestor'; // fallback seguro
}

function puedeRol(rol, accion) {
  const set = PERMISOS[rol];
  if (!set) return false;
  return set.includes('*') || set.includes(accion);
}

// ==========================================
// MIDDLEWARES DE AUTH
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

// ==========================================
// RATE LIMIT SIMPLE (auth)
// ==========================================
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
// HELPERS DE VISIBILIDAD POR GESTOR
// ==========================================
function esGestorRestringido(sesion) {
  return !!(sesion && sesion.rol === 'gestor' && sesion.usuario);
}

function emailsDeClientesDelGestor(usuarios, gestorUsuario) {
  const g = norm(gestorUsuario);
  return new Set(
    (usuarios || [])
      .filter(u => norm(u.gestorCodigo) === g)
      .map(u => norm(u.email))
  );
}

function filtrarReservasParaSesion(reservas, usuarios, sesion) {
  if (!esGestorRestringido(sesion)) return reservas;
  const g = norm(sesion.usuario);
  const emails = emailsDeClientesDelGestor(usuarios, g);
  return reservas.filter(r => {
    if (r.gestorCodigo) return norm(r.gestorCodigo) === g;
    return emails.has(norm(r.email));
  });
}

function filtrarUsuariosParaSesion(usuarios, sesion) {
  if (!esGestorRestringido(sesion)) return usuarios;
  const g = norm(sesion.usuario);
  return usuarios.filter(u => norm(u.gestorCodigo) === g);
}

function puedeGestionarReserva(reserva, usuarios, sesion) {
  if (!sesion) return false;
  if (sesion.rol === 'admin') return true;
  if (sesion.rol === 'gestor') {
    const g = norm(sesion.usuario);
    if (reserva.gestorCodigo) return norm(reserva.gestorCodigo) === g;
    const emails = emailsDeClientesDelGestor(usuarios, g);
    return emails.has(norm(reserva.email));
  }
  return false;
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
    console.error('❌ APK no encontrado en:', APK_PATH);
    return res.status(404).json({ error: 'APK no disponible. Contacta al administrador.' });
  }
  console.log('📦 Sirviendo APK desde:', APK_PATH);
  res.download(APK_PATH, 'Perdomos.apk', (err) => {
    if (err) {
      console.error('❌ Error al descargar APK:', err.message);
      if (!res.headersSent) {
        res.status(500).json({ error: 'Error al descargar el APK.' });
      }
    }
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
        console.log(`🔧 Migrando ${guaguasActual.data.length} fila(s) a modelo agrupado (${lista.length} guagua(s))...`);
        await guardarJSON('guaguas', lista, guaguasActual.sha);
        console.log('✅ Migración de guaguas completada.');
      }
    }
    console.log('🎉 Inicialización completada.');
  } catch (error) {
    console.error('⚠️ Error crítico inicializando datos:', error.message);
  }
}

// ==========================================
// ENDPOINTS: AUTH
// ==========================================
app.post('/api/auth/login', rateLimitAuth, async (req, res) => {
  try {
    const { email, password } = req.body || {};
    if (!email || !password) return res.status(400).json({ error: 'Faltan credenciales' });

    const data = await leerJSON('usuarios');
    const usuarios = data ? data.data : [];
    const usuario = usuarios.find(u =>
      norm(u.email) === norm(email) && u.password === password
    );
    if (!usuario) return res.status(401).json({ error: 'Credenciales incorrectas' });

    const token = crearSesion({
      id: usuario.id, email: usuario.email, nombre: usuario.nombre,
      rol: 'cliente', gestorCodigo: usuario.gestorCodigo || null
    });

    res.json({
      mensaje: 'Login exitoso',
      token,
      usuario: {
        id: usuario.id, nombre: usuario.nombre, email: usuario.email,
        gestorCodigo: usuario.gestorCodigo
      }
    });
  } catch { res.status(500).json({ error: 'Error al iniciar sesión' }); }
});

app.post('/api/auth/login-admin', rateLimitAuth, async (req, res) => {
  try {
    const { usuario, password } = req.body || {};
    if (!usuario || !password) return res.status(400).json({ error: 'Faltan credenciales' });

    const data = await leerJSON('credenciales', true);
    const lista = data ? data.data : [];
    const encontrado = lista.find(c =>
      norm(c.usuario) === norm(usuario) && c.password === password
    );
    if (!encontrado) return res.status(401).json({ error: 'Credenciales incorrectas' });

    const rol = normalizarRol(encontrado.rol);
    if (encontrado.rol && norm(encontrado.rol) !== rol) {
      console.warn(`⚠️ Credencial "${encontrado.usuario}" tenía rol "${encontrado.rol}"; normalizado a "${rol}".`);
    }

    const token = crearSesion({
      id: encontrado.id,
      usuario: String(encontrado.usuario || '').trim(),
      nombre: encontrado.nombre || encontrado.usuario,
      rol
    });

    res.json({
      mensaje: 'Login exitoso',
      token,
      usuario: {
        id: encontrado.id,
        usuario: String(encontrado.usuario || '').trim(),
        nombre: encontrado.nombre,
        rol
      }
    });
  } catch { res.status(500).json({ error: 'Error al iniciar sesión' }); }
});

app.post('/api/auth/register', rateLimitAuth, async (req, res) => {
  try {
    const { nombre, email, password, gestorCodigo } = req.body || {};
    if (!nombre || !email || !password) return res.status(400).json({ error: 'Faltan datos' });
    if (!gestorCodigo) return res.status(400).json({ error: 'Debes seleccionar un gestor' });

    const credData = await leerJSON('credenciales');
    const credenciales = credData ? credData.data : [];
    const gestorEncontrado = credenciales.find(c =>
      normalizarRol(c.rol) === 'gestor' && norm(c.usuario) === norm(gestorCodigo)
    );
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
      gestorCodigo: String(gestorEncontrado.usuario).trim() // canónico de credenciales
    };
    usuarios.push(nuevoUsuario);
    await guardarJSON('usuarios', usuarios, sha);

    const token = crearSesion({
      id: nuevoUsuario.id, email: nuevoUsuario.email, nombre: nuevoUsuario.nombre,
      rol: 'cliente', gestorCodigo: nuevoUsuario.gestorCodigo
    });

    res.status(201).json({
      mensaje: 'Usuario creado',
      token,
      usuario: {
        id: nuevoUsuario.id, nombre: nuevoUsuario.nombre,
        email: nuevoUsuario.email, gestorCodigo: nuevoUsuario.gestorCodigo
      }
    });
  } catch { res.status(500).json({ error: 'Error al registrar' }); }
});

app.post('/api/auth/logout', requireAuth, (req, res) => {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : null;
  if (token) SESIONES.delete(token);
  res.json({ ok: true });
});

// ==========================================
// ENDPOINTS: GESTORES (público para registro)
// ==========================================
app.get('/api/gestores', async (req, res) => {
  try {
    const data = await leerJSON('credenciales');
    const credenciales = data ? data.data : [];
    const gestores = credenciales
      .filter(c => normalizarRol(c.rol) === 'gestor')
      .map(c => ({ usuario: String(c.usuario || '').trim(), nombre: c.nombre || c.usuario }));
    res.json(gestores);
  } catch { res.status(500).json({ error: 'Error al leer gestores' }); }
});

// ==========================================
// ENDPOINTS: USUARIOS (CLIENTES)
// ==========================================
app.get('/api/usuarios', requireAuth, requirePermiso('clientes.ver'), async (req, res) => {
  try {
    const data = await leerJSON('usuarios');
    let lista = data ? data.data : [];
    lista = filtrarUsuariosParaSesion(lista, req.sesion);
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
    let gestorCodigo = req.body.gestorCodigo;
    if (req.sesion.rol === 'gestor') {
      gestorCodigo = req.sesion.usuario; // un gestor solo crea clientes suyos
    }
    const nuevo = {
      ...req.body,
      gestorCodigo: String(gestorCodigo || '').trim(),
      id: Date.now().toString(),
      email: norm(req.body.email)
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

    if (esGestorRestringido(req.sesion) && norm(lista[index].gestorCodigo) !== norm(req.sesion.usuario)) {
      return res.status(403).json({ error: 'Este cliente no fue invitado por ti' });
    }

    const body = { ...req.body };
    if (esGestorRestringido(req.sesion)) delete body.gestorCodigo;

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

    if (esGestorRestringido(req.sesion) && norm(usuario.gestorCodigo) !== norm(req.sesion.usuario)) {
      return res.status(403).json({ error: 'Este cliente no fue invitado por ti' });
    }

    const filtrada = lista.filter(u => u.id !== req.params.id);
    await guardarJSON('usuarios', filtrada, sha);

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
      console.warn('No se pudieron limpiar reservas/notifs del cliente:', e.message);
    }

    res.json({ ok: true });
  } catch { res.status(500).json({ error: 'Error al eliminar usuario' }); }
});

// ==========================================
// ENDPOINTS: MIS RESERVAS (CLIENTE)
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
// ENDPOINTS: ORÍGENES Y DESTINOS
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
// ENDPOINTS: CHOFERES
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
// ENDPOINTS: GUAGUAS
// ==========================================
app.get('/api/guaguas', async (req, res) => {
  try {
    const data = await leerJSON('guaguas');
    const lista = data ? data.data : [];
    const { lista: migrada, migrado } = migrarGuaguasSiNecesario(lista);
    if (migrado && data?.sha) {
      try { await guardarJSON('guaguas', migrada, data.sha); } catch (e) { console.warn('No se pudo persistir migración:', e.message); }
    }
    res.json(migrada);
  } catch (error) {
    console.error('GET /api/guaguas', error);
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
    console.error('POST /api/guaguas', error);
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
    console.error('PUT /api/guaguas/:placa', error);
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
        if (cambiadas > 0) {
          await guardarJSON('reservas', reservas, reservasData.sha);
          console.log(`🔁 ${cambiadas} reserva(s) actualizadas a nueva placa ${nuevaPlaca}`);
        }
      }
    } catch (e) { console.warn('No se pudieron actualizar reservas tras cambiar placa:', e.message); }

    res.json(lista[idx]);
  } catch (error) {
    console.error('PUT cambiar-placa', error);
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
    console.error('DELETE /api/guaguas/:placa', error);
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
    console.error('DELETE /api/guaguas/:placa/:fecha', error);
    res.status(500).json({ error: 'Error al eliminar fecha' });
  }
});

// ==========================================
// ENDPOINTS: RESERVAS
// ==========================================
app.get('/api/reservas', requireAuth, requirePermiso('reservas.ver'), async (req, res) => {
  try {
    const reservasData = await leerJSON('reservas');
    const usuariosData = await leerJSON('usuarios');
    const reservas = reservasData ? reservasData.data : [];
    const usuarios = usuariosData ? usuariosData.data : [];
    const visibles = filtrarReservasParaSesion(reservas, usuarios, req.sesion);
    res.json(visibles);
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
      return res.status(400).json({ error: 'Faltan datos válidos: guaguaId, cantidad (entero ≥1) y fechaViaje (YYYY-MM-DD)' });
    }

    const guaguasData = await leerJSON('guaguas', true);
    if (!guaguasData) return res.status(500).json({ error: 'Error leyendo guaguas' });

    const guaguas = migrarGuaguasSiNecesario(guaguasData.data).lista;
    const gIndex = guaguas.findIndex(g => g.placa === guaguaId || g.id === guaguaId);
    if (gIndex === -1) return res.status(404).json({ error: 'Guagua no encontrada' });

    const guagua = guaguas[gIndex];
    const fechaObj = guagua.fechas.find(f => f.fecha === fechaViaje);
    if (!fechaObj) {
      return res.status(400).json({ error: 'La fecha seleccionada no está disponible para esta guagua.' });
    }

    const dispActual = fechaObj.asientosDisp ?? guagua.asientos ?? 0;
    if (dispActual < cantidadNum) {
      return res.status(400).json({ error: 'Sin asientos suficientes para esa fecha' });
    }

    const reservasData = await leerJSON('reservas', true);
    const reservas = reservasData ? reservasData.data : [];

    const emailToken = norm(req.sesion.email);
    const gestorCodigo = req.sesion.gestorCodigo || null;

    const nuevaReserva = {
      nombre: req.sesion.nombre,
      email: emailToken,
      gestorCodigo,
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

    const notifsData = await leerJSON('notificaciones', true);
    const notifs = notifsData ? notifsData.data : [];
    notifs.push({
      id: Date.now().toString() + '_notif',
      tipo: 'nueva_reserva',
      mensaje: `🚌 Nueva reserva: ${nuevaReserva.nombre} reservó ${cantidadNum} asiento(s) para el viaje ${guagua.origen} → ${guagua.destino} (${fechaViaje}).`,
      cliente: nuevaReserva.nombre,
      email: nuevaReserva.email,
      gestorCodigo,
      codigoReserva: nuevaReserva.codigo,
      fecha: new Date().toISOString(),
      leida: false,
      informada: false
    });
    await guardarJSON('notificaciones', notifs, notifsData?.sha);

    res.status(201).json(nuevaReserva);
  } catch (error) {
    console.error('POST /api/reservas', error);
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

    const usuariosData = await leerJSON('usuarios');
    const usuarios = usuariosData ? usuariosData.data : [];

    if (!puedeGestionarReserva(reservas[index], usuarios, req.sesion)) {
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
    console.error('PUT /api/reservas/:id', error);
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

    const usuariosData = await leerJSON('usuarios');
    const usuarios = usuariosData ? usuariosData.data : [];
    if (!puedeGestionarReserva(reserva, usuarios, req.sesion)) {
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
    console.error('DELETE /api/reservas/:id', error);
    res.status(500).json({ error: 'Error al eliminar' });
  }
});

// ==========================================
// ENDPOINT: ESTADÍSTICAS
// ==========================================
app.get('/api/estadisticas', requireAuth, requirePermiso('dashboard.ver'), async (req, res) => {
  try {
    const reservasData = await leerJSON('reservas');
    const usuariosData = await leerJSON('usuarios');
    const todas = reservasData ? reservasData.data : [];
    const usuarios = usuariosData ? usuariosData.data : [];
    const reservas = filtrarReservasParaSesion(todas, usuarios, req.sesion);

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
    console.error('Error calculando estadísticas:', error);
    res.status(500).json({ error: 'Error al calcular estadísticas' });
  }
});

// ==========================================
// ENDPOINTS: NOTIFICACIONES
// ==========================================
app.get('/api/notificaciones', requireAuth, requirePermiso('notificaciones.ver'), async (req, res) => {
  try {
    const notifsData = await leerJSON('notificaciones');
    const reservasData = await leerJSON('reservas');
    const usuariosData = await leerJSON('usuarios');
    const notifs = notifsData ? notifsData.data : [];
    const reservas = reservasData ? reservasData.data : [];
    const usuarios = usuariosData ? usuariosData.data : [];

    if (!esGestorRestringido(req.sesion)) return res.json(notifs);

    const misReservas = filtrarReservasParaSesion(reservas, usuarios, req.sesion);
    const emails = new Set(misReservas.map(r => norm(r.email)));
    const codigos = new Set(misReservas.map(r => r.codigo).filter(Boolean));

    const visibles = notifs.filter(n => {
      if (n.tipo === 'alerta_critica') return false;
      if (n.email && emails.has(norm(n.email))) return true;
      if (n.codigoReserva && codigos.has(n.codigoReserva)) return true;
      return false;
    });
    res.json(visibles);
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
    gestorCodigo: req.body.gestorCodigo || (req.sesion.rol === 'gestor' ? req.sesion.usuario : null)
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

  if (esGestorRestringido(req.sesion)) {
    const n = lista[index];
    const reservasData = await leerJSON('reservas');
    const usuariosData = await leerJSON('usuarios');
    const misReservas = filtrarReservasParaSesion(
      reservasData ? reservasData.data : [],
      usuariosData ? usuariosData.data : [],
      req.sesion
    );
    const emails = new Set(misReservas.map(r => norm(r.email)));
    const codigos = new Set(misReservas.map(r => r.codigo).filter(Boolean));
    const esSuya = (n.email && emails.has(norm(n.email))) ||
                   (n.codigoReserva && codigos.has(n.codigoReserva));
    if (!esSuya) return res.status(403).json({ error: 'Notificación ajena' });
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
// ENDPOINTS: VALORACIONES Y CONFIG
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
  const index = lista.findIndex(c => c.id === req.params.id);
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
  const lista = actual ? actual.data.filter(c => c.id !== req.params.id) : [];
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
// ENDPOINT: DIAGNÓSTICO DE SESIÓN
// ==========================================
app.get('/api/diagnostico/sesion', requireAuth, async (req, res) => {
  try {
    const usuarios = (await leerJSON('usuarios'))?.data || [];
    const miUsuario = norm(req.sesion.usuario);
    const mios = usuarios.filter(u => norm(u.gestorCodigo) === miUsuario);
    const ajenos = usuarios.filter(u => norm(u.gestorCodigo) && norm(u.gestorCodigo) !== miUsuario);
    res.json({
      sesion: req.sesion,
      totalUsuarios: usuarios.length,
      mios: mios.map(u => ({ nombre: u.nombre, email: u.email, gestorCodigo: u.gestorCodigo })),
      ajenos: ajenos.map(u => ({ nombre: u.nombre, email: u.email, gestorCodigo: u.gestorCodigo }))
    });
  } catch { res.status(500).json({ error: 'Error en diagnóstico' }); }
});

// ==========================================
// ARRANQUE
// ==========================================
const PORT = process.env.PORT || 3000;
inicializarDatos().then(() => {
  app.listen(PORT, () => console.log(`🚀 Servidor en puerto ${PORT}`));
});
