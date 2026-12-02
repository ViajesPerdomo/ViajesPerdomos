import express from 'express';
import cors from 'cors';
import path from 'path';
import { fileURLToPath } from 'url';
import webpush from 'web-push';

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
// CONFIGURACIÓN WEB PUSH (VAPID)
// ==========================================
const VAPID_PUBLIC  = process.env.VAPID_PUBLIC_KEY;
const VAPID_PRIVATE = process.env.VAPID_PRIVATE_KEY;
const VAPID_EMAIL   = process.env.VAPID_EMAIL || 'mailto:admin@perdomos.com';

if (VAPID_PUBLIC && VAPID_PRIVATE) {
  webpush.setVapidDetails(VAPID_EMAIL, VAPID_PUBLIC, VAPID_PRIVATE);
  console.log('✅ Web Push configurado con VAPID.');
} else {
  console.warn('⚠️ VAPID no configurado. Los push no funcionarán hasta añadir VAPID_PUBLIC_KEY y VAPID_PRIVATE_KEY en Render.');
}

const cache = {
  guaguas: null, reservas: null, usuarios: null, credenciales: null, config: null,
  valoraciones: null, origenes: null, destinos: null, choferes: null, notificaciones: null,
  push_suscripciones: null
};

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
  const body = {
    message: `Actualizar ${nombreArchivo}.json`,
    content: Buffer.from(JSON.stringify(contenidoJSON, null, 2)).toString('base64'),
    branch: GITHUB_BRANCH
  };
  if (shaExistente) body.sha = shaExistente;

  const res = await githubApi(`${nombreArchivo}.json`, { method: 'PUT', body: JSON.stringify(body) });
  if (!res.ok) throw new Error('Error guardando en GitHub');

  try {
    const data = await res.json();
    if (data?.content?.sha) {
      cache[nombreArchivo] = { data: contenidoJSON, sha: data.content.sha };
      return true;
    }
  } catch { /* fallback abajo */ }

  await leerJSON(nombreArchivo, true);
  return true;
}

// ==========================================
// HELPER: ENVIAR PUSH A UN USUARIO
// ==========================================
/**
 * Envía una notificación push a todas las suscripciones de un email.
 * Limpia automáticamente las suscripciones expiradas (404/410).
 */
async function enviarPushAUsuario(email, payload) {
  if (!VAPID_PUBLIC || !VAPID_PRIVATE) return; // Sin VAPID, no hacer nada
  if (!email) return;

  const emailNorm = String(email).toLowerCase().trim();
  const data = await leerJSON('push_suscripciones', true);
  if (!data || !Array.isArray(data.data)) return;

  const suscripciones = data.data.filter(s => String(s.email).toLowerCase().trim() === emailNorm);
  if (suscripciones.length === 0) return;

  let listaActualizada = [...data.data];
  let huboCambios = false;

  for (const sub of suscripciones) {
    try {
      await webpush.sendNotification(sub.suscripcion, JSON.stringify(payload));
      console.log(`📨 Push enviado a ${emailNorm}`);
    } catch (err) {
      // 404 / 410 → suscripción inválida, eliminar
      if (err.statusCode === 404 || err.statusCode === 410) {
        console.log(`🧹 Suscripción expirada eliminada: ${emailNorm}`);
        listaActualizada = listaActualizada.filter(s => s.endpoint !== sub.endpoint);
        huboCambios = true;
      } else {
        console.warn(`⚠️ Error push a ${emailNorm}:`, err.statusCode || err.message);
      }
    }
  }

  if (huboCambios) {
    await guardarJSON('push_suscripciones', listaActualizada, data.sha);
  }
}

// ==========================================
// DESCARGA DE APK
// ==========================================
import fs from 'fs';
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
      if (!res.headersSent) res.status(500).json({ error: 'Error al descargar el APK.' });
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
    if (!await leerJSON('push_suscripciones')) await guardarJSON('push_suscripciones', []);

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
// ENDPOINTS: GESTORES Y AUTH
// ==========================================
app.get('/api/gestores', async (req, res) => {
  try {
    const data = await leerJSON('credenciales');
    const credenciales = data ? data.data : [];
    const gestores = credenciales.filter(c => c.rol === 'gestor').map(c => ({ usuario: c.usuario, nombre: c.nombre }));
    res.json(gestores);
  } catch { res.status(500).json({ error: 'Error al leer gestores' }); }
});

app.post('/api/auth/register', async (req, res) => {
  try {
    const { nombre, email, password, gestorCodigo } = req.body;
    if (!gestorCodigo) return res.status(400).json({ error: 'Debes seleccionar un gestor' });
    const data = await leerJSON('usuarios', true);
    const usuarios = data ? data.data : [];
    const sha = data ? data.sha : null;
    if (usuarios.find(u => u.email === email)) return res.status(400).json({ error: 'Correo registrado' });
    const nuevoUsuario = { id: Date.now().toString(), nombre, email, password, gestorCodigo };
    usuarios.push(nuevoUsuario);
    await guardarJSON('usuarios', usuarios, sha);
    res.status(201).json({ mensaje: 'Usuario creado', usuario: nuevoUsuario });
  } catch { res.status(500).json({ error: 'Error al registrar' }); }
});

app.post('/api/auth/login', async (req, res) => {
  try {
    const { email, password } = req.body;
    const data = await leerJSON('usuarios');
    const usuarios = data ? data.data : [];
    const usuario = usuarios.find(u => u.email === email && u.password === password);
    if (!usuario) return res.status(401).json({ error: 'Credenciales incorrectas' });
    res.json({ mensaje: 'Login exitoso', usuario });
  } catch { res.status(500).json({ error: 'Error al iniciar sesión' }); }
});

// ==========================================
// ENDPOINTS: USUARIOS
// ==========================================
app.get('/api/usuarios', async (req, res) => {
  try {
    const data = await leerJSON('usuarios');
    res.json(data ? data.data : []);
  } catch { res.status(500).json({ error: 'Error al leer usuarios' }); }
});

app.post('/api/usuarios', async (req, res) => {
  try {
    const actual = await leerJSON('usuarios', true);
    const lista = actual ? actual.data : [];
    const sha = actual ? actual.sha : null;
    if (lista.find(u => u.email === req.body.email)) return res.status(400).json({ error: 'Correo ya registrado' });
    const nuevo = { ...req.body, id: Date.now().toString() };
    lista.push(nuevo);
    await guardarJSON('usuarios', lista, sha);
    res.status(201).json(nuevo);
  } catch { res.status(500).json({ error: 'Error al crear usuario' }); }
});

app.put('/api/usuarios/:id', async (req, res) => {
  try {
    const actual = await leerJSON('usuarios', true);
    const lista = actual ? actual.data : [];
    const sha = actual ? actual.sha : null;
    const index = lista.findIndex(u => u.id === req.params.id);
    if (index === -1) return res.status(404).json({ error: 'Usuario no encontrado' });
    lista[index] = { ...lista[index], ...req.body };
    await guardarJSON('usuarios', lista, sha);
    res.json(lista[index]);
  } catch { res.status(500).json({ error: 'Error al actualizar usuario' }); }
});

app.delete('/api/usuarios/:id', async (req, res) => {
  try {
    const actual = await leerJSON('usuarios', true);
    const lista = actual ? actual.data.filter(u => u.id !== req.params.id) : [];
    const sha = actual ? actual.sha : null;
    await guardarJSON('usuarios', lista, sha);
    res.json({ ok: true });
  } catch { res.status(500).json({ error: 'Error al eliminar usuario' }); }
});

// ==========================================
// ENDPOINTS: ORÍGENES Y DESTINOS
// ==========================================
app.get('/api/origenes', async (req, res) => {
  const data = await leerJSON('origenes');
  res.json(data ? data.data : []);
});
app.post('/api/origenes', async (req, res) => {
  const actual = await leerJSON('origenes', true);
  const lista = actual ? actual.data : [];
  if (lista.includes(req.body.nombre)) return res.status(400).json({ error: 'Ya existe' });
  lista.push(req.body.nombre);
  await guardarJSON('origenes', lista, actual?.sha);
  res.status(201).json(lista);
});
app.delete('/api/origenes/:nombre', async (req, res) => {
  const actual = await leerJSON('origenes', true);
  const lista = actual ? actual.data.filter(o => o !== req.params.nombre) : [];
  await guardarJSON('origenes', lista, actual?.sha);
  res.json({ ok: true });
});

app.get('/api/destinos', async (req, res) => {
  const data = await leerJSON('destinos');
  res.json(data ? data.data : []);
});
app.post('/api/destinos', async (req, res) => {
  const actual = await leerJSON('destinos', true);
  const lista = actual ? actual.data : [];
  if (lista.includes(req.body.nombre)) return res.status(400).json({ error: 'Ya existe' });
  lista.push(req.body.nombre);
  await guardarJSON('destinos', lista, actual?.sha);
  res.status(201).json(lista);
});
app.delete('/api/destinos/:nombre', async (req, res) => {
  const actual = await leerJSON('destinos', true);
  const lista = actual ? actual.data.filter(d => d !== req.params.nombre) : [];
  await guardarJSON('destinos', lista, actual?.sha);
  res.json({ ok: true });
});

// ==========================================
// ENDPOINTS: CHOFERES
// ==========================================
app.get('/api/choferes', async (req, res) => {
  const data = await leerJSON('choferes');
  res.json(data ? data.data : []);
});

app.post('/api/choferes', async (req, res) => {
  const actual = await leerJSON('choferes', true);
  const lista = actual ? actual.data : [];
  const nuevo = { ...req.body, id: Date.now().toString() };
  lista.push(nuevo);
  await guardarJSON('choferes', lista, actual?.sha);
  res.status(201).json(nuevo);
});

app.put('/api/choferes/:id', async (req, res) => {
  const actual = await leerJSON('choferes', true);
  const lista = actual ? actual.data : [];
  const index = lista.findIndex(c => c.id === req.params.id);
  if (index === -1) return res.status(404).json({ error: 'No encontrado' });
  lista[index] = { ...lista[index], ...req.body };
  await guardarJSON('choferes', lista, actual?.sha);
  res.json(lista[index]);
});

app.delete('/api/choferes/:id', async (req, res) => {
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
    res.json(migrado ? migrada : lista);
  } catch (error) {
    console.error('GET /api/guaguas', error);
    res.status(500).json({ error: 'Error cargando guaguas' });
  }
});

app.post('/api/guaguas', async (req, res) => {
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
    if (!fecha) return res.status(400).json({ error: 'Falta la fecha' });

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

app.put('/api/guaguas/:placa', async (req, res) => {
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

app.put('/api/guaguas/:placa/cambiar-placa', async (req, res) => {
  try {
    const { nuevaPlaca } = req.body;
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

    lista[idx].id = nuevaPlaca;
    lista[idx].placa = nuevaPlaca;

    await guardarJSON('guaguas', lista, sha);
    res.json(lista[idx]);
  } catch (error) {
    console.error('PUT cambiar-placa', error);
    res.status(500).json({ error: 'Error al cambiar la placa' });
  }
});

app.delete('/api/guaguas/:placa', async (req, res) => {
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

app.delete('/api/guaguas/:placa/:fecha', async (req, res) => {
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
// ENDPOINTS: RESERVAS (CON NOTIFICACIÓN AUTOMÁTICA)
// ==========================================
app.get('/api/reservas', async (req, res) => {
  try {
    const data = await leerJSON('reservas');
    res.json(data ? data.data : []);
  } catch { res.status(500).json({ error: 'Error cargando reservas' }); }
});

app.post('/api/reservas', async (req, res) => {
  try {
    const { guaguaId, cantidad, fechaViaje } = req.body;
    if (!guaguaId || !cantidad || !fechaViaje) {
      return res.status(400).json({ error: 'Faltan datos: guaguaId, cantidad y fechaViaje son obligatorios' });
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
    if (dispActual < cantidad) {
      return res.status(400).json({ error: 'Sin asientos suficientes para esa fecha' });
    }

    const reservasData = await leerJSON('reservas', true);
    const reservas = reservasData ? reservasData.data : [];

    const nuevaReserva = {
      ...req.body,
      id: Date.now().toString(),
      codigo: 'VP-' + Math.random().toString(36).substring(2, 8).toUpperCase(),
      total: (guagua.precio || 0) * cantidad,
      moneda: guagua.moneda || 'CUP',
      estado: 'pendiente',
      createdAt: new Date().toISOString()
    };
    reservas.push(nuevaReserva);
    fechaObj.asientosDisp = dispActual - cantidad;

    await guardarJSON('reservas', reservas, reservasData?.sha);
    await guardarJSON('guaguas', guaguas, guaguasData.sha);

    // ✅ NOTIFICACIÓN INTERNA PARA EL ADMIN
    const notifsData = await leerJSON('notificaciones', true);
    const notifs = notifsData ? notifsData.data : [];
    notifs.push({
      id: Date.now().toString() + '_notif',
      tipo: 'nueva_reserva',
      mensaje: `🚌 Nueva reserva: ${nuevaReserva.nombre} reservó ${cantidad} asiento(s) para el viaje ${guagua.origen} → ${guagua.destino} (${fechaViaje}).`,
      cliente: nuevaReserva.nombre,
      email: nuevaReserva.email,
      codigoReserva: nuevaReserva.codigo,
      fecha: new Date().toISOString(),
      leida: false,
      informada: false
    });
    await guardarJSON('notificaciones', notifs, notifsData?.sha);

    // ✅ PUSH AL CLIENTE: confirmación de reserva creada
    enviarPushAUsuario(nuevaReserva.email, {
      title: '✅ Reserva recibida',
      body: `Tu reserva ${nuevaReserva.codigo} para ${guagua.origen} → ${guagua.destino} está pendiente de confirmación.`,
      url: '/cliente.html',
      icon: '/favicon.ico'
    }).catch(e => console.warn('Push cliente falló:', e.message));

    res.status(201).json(nuevaReserva);
  } catch (error) {
    console.error('POST /api/reservas', error);
    res.status(500).json({ error: 'Error al procesar reserva' });
  }
});

app.put('/api/reservas/:id', async (req, res) => {
  try {
    const reservasData = await leerJSON('reservas', true);
    if (!reservasData) return res.status(500).json({ error: 'Error leyendo reservas' });
    const reservas = reservasData.data;
    const index = reservas.findIndex(r => r.id === req.params.id);
    if (index === -1) return res.status(404).json({ error: 'No encontrada' });

    const estadoAnterior = reservas[index].estado;
    const estadoNuevo = req.body.estado;

    if (estadoNuevo === 'cancelada' && estadoAnterior !== 'cancelada') {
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

    // ✅ PUSH AL CLIENTE SEGÚN NUEVO ESTADO
    const reservaActualizada = reservas[index];
    const mensajesPush = {
      confirmada: {
        title: '✅ Reserva confirmada',
        body: `Tu reserva ${reservaActualizada.codigo} fue confirmada. ¡Buen viaje!`
      },
      cancelada: {
        title: '❌ Reserva cancelada',
        body: `Tu reserva ${reservaActualizada.codigo} fue cancelada.`
      },
      cancelada_admin: {
        title: '🚫 Reserva cancelada por el administrador',
        body: `Tu reserva ${reservaActualizada.codigo} fue cancelada. Motivo: ${reservaActualizada.motivoCancelacion || 'No especificado'}.`
      },
      rechazada: {
        title: '❌ Reserva rechazada',
        body: `Tu reserva ${reservaActualizada.codigo} fue rechazada. Motivo: ${reservaActualizada.motivoCancelacion || 'No especificado'}.`
      },
      completada: {
        title: '🎉 Viaje completado',
        body: `Gracias por viajar con Perdomos. ¡Esperamos verte pronto!`
      }
    };

    if (estadoNuevo && mensajesPush[estadoNuevo] && estadoNuevo !== estadoAnterior) {
      enviarPushAUsuario(reservaActualizada.email, {
        ...mensajesPush[estadoNuevo],
        url: '/cliente.html',
        icon: '/favicon.ico'
      }).catch(e => console.warn('Push estado falló:', e.message));
    }

    res.json(reservaActualizada);
  } catch (error) {
    console.error('PUT /api/reservas/:id', error);
    res.status(500).json({ error: 'Error al actualizar reserva' });
  }
});

app.delete('/api/reservas/:id', async (req, res) => {
  try {
    const reservasData = await leerJSON('reservas', true);
    if (!reservasData) return res.status(500).json({ error: 'Error leyendo reservas' });
    const reservas = reservasData.data;
    const reserva = reservas.find(r => r.id === req.params.id);

    if (reserva && ['pendiente', 'confirmada'].includes(reserva.estado)) {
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
app.get('/api/estadisticas', async (req, res) => {
  try {
    const reservasData = await leerJSON('reservas');
    const reservas = reservasData ? reservasData.data : [];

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
app.get('/api/notificaciones', async (req, res) => {
  const data = await leerJSON('notificaciones');
  res.json(data ? data.data : []);
});

app.post('/api/notificaciones', async (req, res) => {
  const actual = await leerJSON('notificaciones', true);
  const lista = actual ? actual.data : [];
  const nueva = {
    ...req.body,
    id: Date.now().toString(),
    fecha: new Date().toISOString(),
    leida: false,
    informada: false
  };
  lista.push(nueva);
  await guardarJSON('notificaciones', lista, actual?.sha);

  // ✅ PUSH AL CLIENTE si la notificación tiene email
  if (nueva.email) {
    enviarPushAUsuario(nueva.email, {
      title: nueva.tipo === 'nueva_reserva' ? '🎫 Nueva reserva' : '🔔 Notificación',
      body: nueva.mensaje,
      url: '/cliente.html',
      icon: '/favicon.ico'
    }).catch(e => console.warn('Push notif falló:', e.message));
  }

  res.status(201).json(nueva);
});

app.put('/api/notificaciones/:id', async (req, res) => {
  const actual = await leerJSON('notificaciones', true);
  const lista = actual ? actual.data : [];
  const index = lista.findIndex(n => n.id === req.params.id);
  if (index === -1) return res.status(404).json({ error: 'No encontrada' });
  lista[index] = { ...lista[index], ...req.body };
  await guardarJSON('notificaciones', lista, actual?.sha);
  res.json(lista[index]);
});

app.delete('/api/notificaciones/:id', async (req, res) => {
  const actual = await leerJSON('notificaciones', true);
  const lista = actual ? actual.data.filter(n => n.id !== req.params.id) : [];
  await guardarJSON('notificaciones', lista, actual?.sha);
  res.json({ ok: true });
});

// ==========================================
// ENDPOINTS: WEB PUSH (SUSCRIPCIÓN Y ENVÍO MANUAL)
// ==========================================
/**
 * POST /api/push/suscribir
 * Body: { email, suscripcion }
 * Guarda (o reemplaza) la suscripción push del usuario.
 */
app.post('/api/push/suscribir', async (req, res) => {
  try {
    const { email, suscripcion } = req.body;
    if (!email || !suscripcion || !suscripcion.endpoint) {
      return res.status(400).json({ error: 'Faltan datos: email y suscripcion.endpoint son obligatorios' });
    }

    const data = await leerJSON('push_suscripciones', true);
    const lista = data ? data.data : [];
    const sha = data ? data.sha : null;

    // Eliminar suscripciones del mismo endpoint (actualización) y del mismo email
    const filtrada = lista.filter(s => s.endpoint !== suscripcion.endpoint);

    filtrada.push({
      email: String(email).toLowerCase().trim(),
      endpoint: suscripcion.endpoint,
      suscripcion,
      createdAt: new Date().toISOString()
    });

    await guardarJSON('push_suscripciones', filtrada, sha);
    console.log(`✅ Suscripción push guardada para ${email}`);
    res.status(201).json({ ok: true });
  } catch (error) {
    console.error('POST /api/push/suscribir', error);
    res.status(500).json({ error: 'Error al guardar suscripción' });
  }
});

/**
 * POST /api/push/enviar
 * Body: { email, titulo, cuerpo, url? }
 * Envía una notificación push manual a un usuario.
 */
app.post('/api/push/enviar', async (req, res) => {
  try {
    const { email, titulo, cuerpo, url } = req.body;
    if (!email || !titulo || !cuerpo) {
      return res.status(400).json({ error: 'Faltan datos: email, titulo y cuerpo son obligatorios' });
    }
    if (!VAPID_PUBLIC || !VAPID_PRIVATE) {
      return res.status(500).json({ error: 'VAPID no configurado en el servidor' });
    }

    await enviarPushAUsuario(email, {
      title: titulo,
      body: cuerpo,
      url: url || '/cliente.html',
      icon: '/favicon.ico'
    });

    res.json({ ok: true, mensaje: 'Push enviado (puede haber suscripciones expiradas eliminadas)' });
  } catch (error) {
    console.error('POST /api/push/enviar', error);
    res.status(500).json({ error: 'Error al enviar push' });
  }
});

/**
 * GET /api/push/estado?email=...
 * Devuelve cuántas suscripciones activas tiene un email.
 */
app.get('/api/push/estado', async (req, res) => {
  try {
    const email = String(req.query.email || '').toLowerCase().trim();
    if (!email) return res.status(400).json({ error: 'Falta email' });
    const data = await leerJSON('push_suscripciones');
    const lista = data ? data.data : [];
    const count = lista.filter(s => String(s.email).toLowerCase().trim() === email).length;
    res.json({ email, suscripciones: count, vapidConfigurado: !!(VAPID_PUBLIC && VAPID_PRIVATE) });
  } catch {
    res.status(500).json({ error: 'Error consultando estado' });
  }
});

// ==========================================
// ENDPOINTS: VALORACIONES Y CONFIG
// ==========================================
app.get('/api/valoraciones', async (req, res) => {
  const data = await leerJSON('valoraciones');
  res.json(data ? data.data : []);
});
app.post('/api/valoraciones', async (req, res) => {
  const actual = await leerJSON('valoraciones', true);
  const lista = actual ? actual.data : [];
  const nueva = { ...req.body, id: Date.now().toString(), fecha: new Date().toISOString() };
  lista.push(nueva);
  await guardarJSON('valoraciones', lista, actual?.sha);
  res.status(201).json(nueva);
});

app.get('/api/credenciales', async (req, res) => {
  const data = await leerJSON('credenciales');
  res.json(data ? data.data : []);
});
app.post('/api/credenciales', async (req, res) => {
  const actual = await leerJSON('credenciales', true);
  const lista = actual ? actual.data : [];
  const nueva = { ...req.body, id: Date.now().toString() };
  lista.push(nueva);
  await guardarJSON('credenciales', lista, actual?.sha);
  res.status(201).json(nueva);
});
app.put('/api/credenciales/:id', async (req, res) => {
  const actual = await leerJSON('credenciales', true);
  const lista = actual ? actual.data : [];
  const index = lista.findIndex(c => c.id === req.params.id);
  if (index === -1) return res.status(404).json({ error: 'No encontrada' });
  lista[index] = { ...lista[index], ...req.body };
  await guardarJSON('credenciales', lista, actual?.sha);
  res.json(lista[index]);
});
app.delete('/api/credenciales/:id', async (req, res) => {
  const actual = await leerJSON('credenciales', true);
  const lista = actual ? actual.data.filter(c => c.id !== req.params.id) : [];
  await guardarJSON('credenciales', lista, actual?.sha);
  res.json({ ok: true });
});

app.get('/api/config', async (req, res) => {
  const data = await leerJSON('config');
  res.json(data ? data.data : {});
});
app.put('/api/config', async (req, res) => {
  const actual = await leerJSON('config', true);
  await guardarJSON('config', req.body, actual?.sha);
  res.json({ mensaje: 'Config actualizada', config: req.body });
});

// ==========================================
// ARRANQUE
// ==========================================
const PORT = process.env.PORT || 3000;
inicializarDatos().then(() => {
  app.listen(PORT, () => console.log(`🚀 Servidor en puerto ${PORT}`));
});
