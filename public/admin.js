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
// UTILIDADES
// ==========================================
function hoyISO() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`;
}

function formatFecha(str) {
  if (!str) return '?';
  const partes = str.split('-');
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
  const noLeidas = NOTIFICACIONES.filter(n => !n.leida);
  const badge = $('#notif-badge');
  if (noLeidas.length > 0) {
    badge.textContent = noLeidas.length;
    badge.style.display = 'inline-block';
    $('#toast-count').textContent = noLeidas.length;
    $('#toast-banner').style.display = 'block';
    if (!audioInterval) { reproducirSonido(); audioInterval = setInterval(reproducirSonido, 300000); }
  } else {
    badge.style.display = 'none';
    $('#toast-banner').style.display = 'none';
    if (audioInterval) { clearInterval(audioInterval); audioInterval = null; }
  }
}

// ==========================================
// LOGIN Y CARGA DE DATOS
// ==========================================
$('#btn-login').addEventListener('click', async () => {
  const user = $('#login-user').value.trim();
  const pass = $('#login-pass').value;
  if (!user || !pass) return alert('Completa usuario y contraseña');
  try {
    const res = await fetch('/api/credenciales');
    CREDENCIALES = await res.json();
    const encontrado = CREDENCIALES.find(c => c.usuario === user && c.password === pass);
    if (encontrado) { CURRENT_USER = encontrado; iniciarPanel(); }
    else alert('Credenciales incorrectas');
  } catch { alert('Error de conexión'); }
});

async function iniciarPanel() {
  iniciarAudio();
  $('#login-screen').classList.add('hidden');
  $('#app').classList.add('visible');
  await cargarTodo();
  chequearNotificaciones();
  if (pollingInterval) clearInterval(pollingInterval);
  pollingInterval = setInterval(async () => { if (!document.hidden) await cargarTodo(); }, 30000);
  if (notifPollingInterval) clearInterval(notifPollingInterval);
  notifPollingInterval = setInterval(chequearNotificaciones, 15000);
}

$('#btn-logout').addEventListener('click', () => {
  $('#app').classList.remove('visible');
  $('#login-screen').classList.remove('hidden');
  if (audioInterval) { clearInterval(audioInterval); audioInterval = null; }
  if (pollingInterval) { clearInterval(pollingInterval); pollingInterval = null; }
  if (notifPollingInterval) { clearInterval(notifPollingInterval); notifPollingInterval = null; }
  if (html5QrCode) { html5QrCode.stop().then(() => { html5QrCode.clear(); html5QrCode = null; }).catch(()=>{}); }
  sessionStorage.removeItem('reservaEscaneadaActual');
  reservaEscaneadaActual = null; CURRENT_USER = null;
  $('#login-user').value = ''; $('#login-pass').value = '';
});

// Navegación UI
$('#btn-menu').addEventListener('click', () => { $('#sidebar').classList.add('open'); $('#sidebar-overlay').classList.add('open'); });
$('#btn-close-sidebar').addEventListener('click', () => { $('#sidebar').classList.remove('open'); $('#sidebar-overlay').classList.remove('open'); });
$('#sidebar-overlay').addEventListener('click', () => { $('#sidebar').classList.remove('open'); $('#sidebar-overlay').classList.remove('open'); });

$$('.nav-item').forEach(btn => {
  btn.addEventListener('click', () => {
    $$('.nav-item').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
    $$('.view').forEach(v => v.classList.remove('active'));
    $(`#view-${btn.dataset.view}`).classList.add('active');
    $('#topbar-title').textContent = btn.textContent.trim();
    if (btn.dataset.view !== 'escaner' && html5QrCode) {
      html5QrCode.stop().then(() => { html5QrCode.clear(); html5QrCode = null; }).catch(()=>{});
    }
    if (btn.dataset.view === 'escaner') {
      setTimeout(() => { $('#qr-resultado').style.display = 'none'; iniciarEscaner(); }, 300);
    }
    if (window.innerWidth < 768) { $('#sidebar').classList.remove('open'); $('#sidebar-overlay').classList.remove('open'); }
  });
});

$('#toast-banner').addEventListener('click', () => document.querySelector('[data-view="notificaciones"]').click());

document.querySelectorAll('[data-close-modal]').forEach(btn => {
  btn.addEventListener('click', () => document.getElementById(btn.dataset.closeModal).classList.remove('open'));
});

async function fetchSafe(url, fallback) {
  try { const res = await fetch(url); if (!res.ok) throw new Error(url); return await res.json(); } catch { return fallback; }
}

async function cargarTodo() {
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

  agruparGuaguas();
  renderDashboard(); renderRutas(); renderGuaguas(); renderChoferes();
  renderReservas(); renderClientes(); renderCredenciales(); renderNotificaciones();
  cargarConfigPWA(); chequearNotificaciones();
}

function renderDashboard() {
  const activas = GUAGUAS_AGRUPADAS.filter(g => g.estado === 'funcionamiento').length;
  const pendientes = RESERVAS.filter(r => r.estado === 'pendiente').length;
  $('#stat-guaguas').textContent = activas;
  $('#stat-reservas').textContent = pendientes;
}

// ==========================================
// RUTAS (ORÍGENES Y DESTINOS)
// ==========================================
function renderRutas() {
  $('#lista-origenes').innerHTML = ORIGENES.map(o => `
    <div style="display:flex; justify-content:space-between; padding:0.5rem; border-bottom:1px solid var(--border);">
      ${escapeHtml(o)} <button class="btn-danger" style="padding:0.2rem 0.5rem; font-size:0.7rem;" onclick="eliminarOrigen('${o}')">🗑️</button>
    </div>`).join('');
  $('#lista-destinos').innerHTML = DESTINOS.map(d => `
    <div style="display:flex; justify-content:space-between; padding:0.5rem; border-bottom:1px solid var(--border);">
      ${escapeHtml(d)} <button class="btn-danger" style="padding:0.2rem 0.5rem; font-size:0.7rem;" onclick="eliminarDestino('${d}')">🗑️</button>
    </div>`).join('');
}

window.agregarOrigen = async () => {
  const val = $('#nuevo-origen-input').value.trim();
  if (!val) return;
  await fetch('/api/origenes', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ nombre: val }) });
  $('#nuevo-origen-input').value = ''; cargarTodo();
};

window.agregarDestino = async () => {
  const val = $('#nuevo-destino-input').value.trim();
  if (!val) return;
  await fetch('/api/destinos', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ nombre: val }) });
  $('#nuevo-destino-input').value = ''; cargarTodo();
};

window.eliminarOrigen = async (nombre) => {
  if (confirm(`¿Eliminar el origen "${nombre}"?`)) {
    await fetch(`/api/origenes/${nombre}`, { method: 'DELETE' }); cargarTodo();
  }
};

window.eliminarDestino = async (nombre) => {
  if (confirm(`¿Eliminar el destino "${nombre}"?`)) {
    await fetch(`/api/destinos/${nombre}`, { method: 'DELETE' }); cargarTodo();
  }
};

// ==========================================
// RESERVAS (GESTIÓN DE ESTADOS)
// ==========================================
function renderReservas() {
  const fecha = $('#filtro-fecha-reserva').value;
  let lista = RESERVAS;
  if (fecha) lista = lista.filter(r => r.fechaViaje === fecha);

  lista.sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0));

  $('#lista-reservas').innerHTML = lista.map(r => {
    const g = GUAGUAS_AGRUPADAS.find(x => x.placa === r.guaguaId);
    
    let botonesAccion = '';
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

    let motivoHtml = '';
    if (r.motivoCancelacion) {
      motivoHtml = `<p style="font-size:0.8rem; color:var(--danger); margin-top:0.5rem; background:#fef2f2; padding:0.4rem; border-radius:4px;"><strong>Motivo:</strong> ${escapeHtml(r.motivoCancelacion)}</p>`;
    }

    return `
    <div class="item-card" style="${r.estado === 'pendiente' ? 'border-left: 4px solid var(--accent);' : ''}">
      <div class="item-header">
        <div class="item-title">${escapeHtml(r.nombre)}</div>
        <span class="estado ${r.estado}">${r.estado}</span>
      </div>
      <div style="font-size:0.9rem;">
        <strong>Guagua:</strong> ${g ? g.placa : r.guaguaId || '?'} | <strong>Ruta:</strong> ${g ? `${g.origen} → ${g.destino}` : '?'}<br>
        Código: ${r.codigo} | Fecha Viaje: ${formatFecha(r.fechaViaje)}<br>
        Pasajeros: ${r.cantidad} | Total: ${r.total} ${r.moneda}<br>
        Email: ${escapeHtml(r.email)} | Tel: ${escapeHtml(r.telefono || 'N/A')}
      </div>
      ${motivoHtml}
      <div class="item-actions">
        ${botonesAccion}
        <button class="btn-secondary" style="flex:0.5;" onclick="eliminarReserva('${r.id}')">🗑️</button>
      </div>
    </div>`;
  }).join('') || '<p>No hay reservas registradas.</p>';
}

window.cambiarEstadoReserva = async (id, nuevoEstado) => {
  const reserva = RESERVAS.find(r => r.id === id);
  if (!reserva) return;
  if (!confirm(`¿Estás seguro de cambiar el estado a "${nuevoEstado}"?`)) return;

  try {
    await fetch(`/api/reservas/${id}`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ estado: nuevoEstado })
    });
    await fetch('/api/notificaciones', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tipo: 'info', mensaje: `Reserva ${reserva.codigo} marcada como ${nuevoEstado}.`, cliente: reserva.nombre })
    });
    cargarTodo();
  } catch { alert('Error al actualizar reserva'); }
};

window.abrirMotivo = (id, accion) => {
  $('#motivo-reserva-id').value = id;
  $('#motivo-accion').value = accion;
  $('#modal-motivo-titulo').textContent = accion === 'rechazada' ? 'Rechazar Reserva' : 'Cancelar Reserva';
  $('#motivo-texto').value = '';
  $('#modal-motivo').classList.add('open');
};

window.confirmarCambioEstadoConMotivo = async () => {
  const id = $('#motivo-reserva-id').value;
  const accion = $('#motivo-accion').value;
  const motivo = $('#motivo-texto').value.trim();

  if (!motivo) return alert('Debes escribir un motivo para continuar.');

  const reserva = RESERVAS.find(r => r.id === id);
  if (!reserva) return;

  try {
    await fetch(`/api/reservas/${id}`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ estado: accion, motivoCancelacion: motivo })
    });

    await fetch('/api/notificaciones', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        tipo: 'reserva_afectada',
        mensaje: `Reserva ${reserva.codigo} ${accion === 'rechazada' ? 'rechazada' : 'cancelada'} por el administrador. Motivo: ${motivo}`,
        cliente: reserva.nombre, email: reserva.email, codigoReserva: reserva.codigo
      })
    });

    $('#modal-motivo').classList.remove('open');
    cargarTodo();
  } catch { alert('Error al procesar'); }
};

window.eliminarReserva = async (id) => {
  if (confirm('¿Eliminar esta reserva permanentemente?')) {
    await fetch(`/api/reservas/${id}`, { method: 'DELETE' }); cargarTodo();
  }
};

// ==========================================
// NOTIFICACIONES
// ==========================================
function renderNotificaciones() {
  const cont = $('#lista-notificaciones');
  if (NOTIFICACIONES.length === 0) { cont.innerHTML = '<p>No hay notificaciones.</p>'; return; }

  const listaOrdenada = [...NOTIFICACIONES].sort((a, b) => new Date(b.fecha || 0) - new Date(a.fecha || 0));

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
  await fetch(`/api/notificaciones/${id}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ leida: true }) });
  cargarTodo();
};

window.marcarInformado = async (id) => {
  await fetch(`/api/notificaciones/${id}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ informada: true, leida: true }) });
  cargarTodo();
};

window.marcarTodasLeidas = async () => {
  for (const n of NOTIFICACIONES.filter(x => !x.leida && x.tipo !== 'alerta_critica')) {
    await fetch(`/api/notificaciones/${n.id}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ leida: true }) });
  }
  cargarTodo();
};

// ==========================================
// GUAGUAS
// ==========================================
function renderGuaguas() {
  const cont = $('#lista-guaguas');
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
        <div class="item-title">🚌 ${g.placa} (${g.estado})</div>
        <div class="item-price">${g.precio} ${g.moneda}</div>
      </div>
      <div style="font-size:0.9rem; color:var(--muted);">
        Ruta: ${g.origen || '?'} → ${g.destino || '?'}<br>
        Salida: ${g.salida || '—'} | Dur: ${g.duracion}h | Asientos: ${g.asientos}<br>
        Chofer: ${choferAsignado ? escapeHtml(choferAsignado.nombre) : 'Sin asignar'}
        ${g.motivoTaller ? `<br>Motivo Taller: ${escapeHtml(g.motivoTaller)}` : ''}
      </div>
      ${fechasHTML}
      <div class="item-actions">
        <button class="btn-secondary" onclick="editarGuagua('${g.placa}')">✏️ Editar</button>
        <button class="btn-danger" onclick="eliminarGuagua('${g.placa}')">🗑️</button>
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
  .forEach(sel => $(sel).addEventListener('change', renderGuaguas));

// MODAL GUAGUA
$('#btn-nueva-guagua').addEventListener('click', () => {
  $('#modal-titulo-guagua').textContent = 'Nueva Guagua';
  $('#g-aviso-edicion').style.display = 'none';
  $('#g-id').value = '';
  $('#g-placa').value = '';
  $('#g-placa').disabled = false;
  $('#g-origen').innerHTML = '<option value="">-- Sin Origen --</option>' + ORIGENES.map(o => `<option>${o}</option>`).join('');
  $('#g-destino').innerHTML = '<option value="">-- Sin Destino --</option>' + DESTINOS.map(d => `<option>${d}</option>`).join('');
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

window.editarGuagua = (placa) => {
  const g = GUAGUAS_AGRUPADAS.find(x => x.placa === placa);
  if (!g) return;

  $('#modal-titulo-guagua').textContent = 'Editar Guagua';
  $('#g-aviso-edicion').style.display = 'block';
  $('#g-id').value = g.placa;
  $('#g-placa').value = g.placa;
  $('#g-placa').disabled = false;

  $('#g-origen').innerHTML = '<option value="">-- Sin Origen --</option>' + ORIGENES.map(o => `<option ${g.origen === o ? 'selected' : ''}>${o}</option>`).join('');
  $('#g-destino').innerHTML = '<option value="">-- Sin Destino --</option>' + DESTINOS.map(d => `<option ${g.destino === d ? 'selected' : ''}>${d}</option>`).join('');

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
  $('#g-motivo-taller-div').style.display = $('#g-estado').value === 'taller' ? 'block' : 'none';
}
function toggleTipoProgramacion() {
  const tipo = $('#g-tipo-programacion').value;
  $('#programacion-unica').style.display = tipo === 'unico' ? 'block' : 'none';
  $('#programacion-recurrente').style.display = tipo === 'recurrente' ? 'block' : 'none';
}

async function guardarGuagua() {
  const btnGuardar = document.querySelector('#modal-guagua .modal-footer .btn-primary');
  if (btnGuardar.disabled) return;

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
      const msg = `⚠️ Conflictos de horario detectados:\n\n${detalle}${conflictos.length > 3 ? `\n... y ${conflictos.length - 3} más` : ''}\n\n¿Continuar de todos modos?`;
      if (!confirm(msg)) return;
    }
  }

  const pasajerosPorFecha = {};
  if (idOriginal) {
    RESERVAS.filter(r => r.guaguaId === idOriginal && ['pendiente','confirmada'].includes(r.estado))
      .forEach(r => {
        pasajerosPorFecha[r.fechaViaje] = (pasajerosPorFecha[r.fechaViaje] || 0) + Number(r.cantidad || 0);
      });
    for (const fecha of fechasAProgramar) {
      const p = pasajerosPorFecha[fecha] || 0;
      if (p > asientosNuevos) {
        return alert(`❌ No puedes reducir asientos a ${asientosNuevos}. El ${formatFecha(fecha)} ya tiene ${p} pasajeros reservados.`);
      }
    }
  }

  btnGuardar.disabled = true;
  btnGuardar.textContent = 'Guardando...';

  try {
    if (idOriginal) {
      const guaguaActual = GUAGUAS_AGRUPADAS.find(g => g.placa === idOriginal);
      const fechasViejas = guaguaActual ? guaguaActual.fechas.map(f => f.fecha) : [];
      const fechasEliminadas = fechasViejas.filter(f => !fechasAProgramar.includes(f));

      for (const fecha of fechasEliminadas) {
        const reservasDeFecha = RESERVAS.filter(r =>
          r.guaguaId === idOriginal && r.fechaViaje === fecha && ['pendiente','confirmada'].includes(r.estado)
        );
        for (const r of reservasDeFecha) {
          await fetch(`/api/reservas/${r.id}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ estado: 'cancelada_admin' }) });
          await fetch('/api/notificaciones', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({
            tipo: 'reserva_afectada',
            mensaje: `Reserva ${r.codigo} cancelada porque la fecha ${formatFecha(fecha)} fue eliminada de la guagua ${idOriginal}.`,
            cliente: r.nombre, email: r.email, codigoReserva: r.codigo
          }) });
        }
      }

      if (idOriginal !== placa) {
        for (const r of RESERVAS.filter(r => r.guaguaId === idOriginal)) {
          await fetch(`/api/reservas/${r.id}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ guaguaId: placa }) });
        }
        for (const c of CHOFERES.filter(c => c.guaguaId === idOriginal)) {
          await fetch(`/api/choferes/${c.id}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ guaguaId: placa }) });
        }
      }

      await fetch(`/api/guaguas/${idOriginal}`, { method: 'DELETE' });

      for (const fecha of fechasAProgramar) {
        const pasajeros = pasajerosPorFecha[fecha] || 0;
        const asientosDisp = Math.max(0, asientosNuevos - pasajeros);
        await fetch('/api/guaguas', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            id: placa, placa, origen, destino, precio, moneda,
            salida, duracion, asientos: asientosNuevos, asientosDisp,
            estado, motivoTaller, imagen: fotoGuaguaBase64, fecha
          })
        });
      }
    } else {
      for (const fecha of fechasAProgramar) {
        await fetch('/api/guaguas', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            id: placa, placa, origen, destino, precio, moneda,
            salida, duracion, asientos: asientosNuevos, asientosDisp: asientosNuevos,
            estado, motivoTaller, imagen: fotoGuaguaBase64, fecha
          })
        });
      }
    }

    document.getElementById('modal-guagua').classList.remove('open');
    await cargarTodo();
  } catch (err) {
    alert('Error al guardar: ' + err.message);
  } finally {
    btnGuardar.disabled = false;
    btnGuardar.textContent = 'Guardar';
  }
}

window.eliminarGuagua = async (placa) => {
  const guagua = GUAGUAS_AGRUPADAS.find(g => g.placa === placa);
  if (!guagua) return;

  const reservasActivas = RESERVAS.filter(r =>
    r.guaguaId === placa && ['pendiente','confirmada'].includes(r.estado)
  );

  let msg = `¿Eliminar la guagua ${placa}?\nSe eliminarán ${guagua.fechas.length} fecha(s) programada(s).`;
  if (reservasActivas.length > 0) msg += `\n\n⚠️ Tiene ${reservasActivas.length} reserva(s) activa(s). Se cancelarán y notificarán a los clientes.`;
  msg += '\n\n¿Continuar?';
  if (!confirm(msg)) return;
  if (reservasActivas.length > 0 && !confirm('⚠️ ÚLTIMA ADVERTENCIA: Acción irreversible. ¿Confirmar?')) return;

  try {
    for (const r of reservasActivas) {
      await fetch(`/api/reservas/${r.id}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ estado: 'cancelada_admin' }) });
      await fetch('/api/notificaciones', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({
        tipo: 'reserva_afectada',
        mensaje: `Reserva ${r.codigo} cancelada por eliminación de la guagua ${placa}.`,
        cliente: r.nombre, email: r.email, codigoReserva: r.codigo
      }) });
    }
    for (const c of CHOFERES.filter(c => c.guaguaId === placa)) {
      await fetch(`/api/choferes/${c.id}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ guaguaId: '', rutaAsignada: '' }) });
    }
    await fetch(`/api/guaguas/${placa}`, { method: 'DELETE' });
    await cargarTodo();
  } catch (err) {
    alert('Error al eliminar: ' + err.message);
  }
};

// Fotos
async function procesarImagen(file, maxW, maxH) {
  return new Promise((resolve) => {
    const reader = new FileReader();
    reader.onload = (e) => {
      const img = new Image();
      img.onload = () => {
        const canvas = document.createElement('canvas');
        let width = img.width, height = img.height;
        if (width > maxW) { height = height * (maxW / width); width = maxW; }
        if (height > maxH) { width = width * (maxH / height); height = maxH; }
        canvas.width = width; canvas.height = height;
        canvas.getContext('2d').drawImage(img, 0, 0, width, height);
        resolve(canvas.toDataURL('image/jpeg', 0.7));
      };
      img.src = e.target.result;
    };
    reader.readAsDataURL(file);
  });
}

window.procesarFotoGuagua = async (input) => {
  if (!input.files[0]) return;
  fotoGuaguaBase64 = await procesarImagen(input.files[0], 600, 400);
  $('#g-foto-preview').src = fotoGuaguaBase64;
  $('#g-foto-preview').style.display = 'block';
};

window.procesarFotoChofer = async (input) => {
  if (!input.files[0]) return;
  fotoChoferBase64 = await procesarImagen(input.files[0], 300, 300);
  $('#c-foto-preview').src = fotoChoferBase64;
};

// ==========================================
// CHOFERES
// ==========================================
function renderChoferes() {
  const cont = $('#lista-choferes');
  if (CHOFERES.length === 0) { cont.innerHTML = '<p>No hay choferes registrados.</p>'; return; }

  const hoyStr = hoyISO();
  const ahora = new Date();
  const minutosAhora = ahora.getHours() * 60 + ahora.getMinutes();

  cont.innerHTML = CHOFERES.map(c => {
    let estadoMostrar = c.estado;
    if (c.guaguaId) {
      const g = GUAGUAS_AGRUPADAS.find(x => x.placa === c.guaguaId);
      if (g && g.salida && g.duracion) {
        const hayHoy = g.fechas.some(f => f.fecha === hoyStr);
        if (hayHoy) {
          const [h, m] = g.salida.split(':').map(Number);
          const inicio = h * 60 + m;
          const finH = inicio + (g.duracion * 60);
          if (minutosAhora >= inicio && minutosAhora <= finH) estadoMostrar = 'en_ruta';
        }
      }
    }
    const badgeClase = estadoMostrar === 'trabajando' ? 'confirmada' : estadoMostrar === 'en_ruta' ? 'completada' : 'cancelada';
    return `
    <div class="item-card">
      <img src="${c.foto || 'https://cdn-icons-png.flaticon.com/512/149/149071.png'}" class="chofer-foto" style="margin: 0 auto 0.5rem;" />
      <div class="item-header" style="justify-content: center;"><div class="item-title">${escapeHtml(c.nombre)}</div></div>
      <div style="font-size:0.9rem; text-align: center;">
        Carnet: ${escapeHtml(c.carnet)}<br>Tel: ${escapeHtml(c.telefono)}<br>
        Guagua: ${escapeHtml(c.guaguaId || 'Ninguna')}<br>
        Ruta: ${escapeHtml(c.rutaAsignada || 'Ninguna')}<br>
        <span class="estado ${badgeClase}">${estadoMostrar.toUpperCase()}</span>
      </div>
      <div class="item-actions">
        <button class="btn-secondary" onclick="editarChofer('${c.id}')">✏️</button>
        <button class="btn-danger" onclick="eliminarChofer('${c.id}')">🗑️</button>
      </div>
    </div>`;
  }).join('');
}

$('#btn-nuevo-chofer').addEventListener('click', () => {
  $('#modal-titulo-chofer').textContent = 'Nuevo Chofer';
  $('#c-id-chofer').value = '';
  $('#c-nombre-chofer').value = '';
  $('#c-carnet').value = ''; $('#c-telefono').value = '';
  $('#c-foto-preview').src = 'https://cdn-icons-png.flaticon.com/512/149/149071.png';
  fotoChoferBase64 = null;
  $('#c-tipo-asignacion').value = 'ninguna';
  $('#asignacion-por-ruta').style.display = 'none';
  $('#asignacion-por-guagua').style.display = 'none';
  $('#c-estado').value = 'trabajando';
  $('#modal-chofer').classList.add('open');
});

window.editarChofer = (id) => {
  const c = CHOFERES.find(x => x.id === id); if (!c) return;
  $('#modal-titulo-chofer').textContent = 'Editar Chofer';
  $('#c-id-chofer').value = c.id;
  $('#c-nombre-chofer').value = c.nombre;
  $('#c-carnet').value = c.carnet;
  $('#c-telefono').value = c.telefono;
  $('#c-estado').value = c.estado;
  if (c.foto) $('#c-foto-preview').src = c.foto;
  fotoChoferBase64 = c.foto || null;

  if (c.rutaAsignada) {
    $('#c-tipo-asignacion').value = 'por_ruta';
    toggleAsignacionChofer();
    $('#c-select-ruta').value = c.rutaAsignada;
    cargarGuaguasDeRuta();
    $('#c-select-guagua-ruta').value = c.guaguaId || '';
  } else if (c.guaguaId) {
    $('#c-tipo-asignacion').value = 'por_guagua';
    toggleAsignacionChofer();
    $('#c-select-guagua').value = c.guaguaId;
    cargarRutasDeGuagua();
    $('#c-select-ruta-guagua').value = c.rutaAsignada || '';
  } else {
    $('#c-tipo-asignacion').value = 'ninguna';
    toggleAsignacionChofer();
  }
  $('#modal-chofer').classList.add('open');
};

function toggleAsignacionChofer() {
  const tipo = $('#c-tipo-asignacion').value;
  $('#asignacion-por-ruta').style.display = tipo === 'por_ruta' ? 'block' : 'none';
  $('#asignacion-por-guagua').style.display = tipo === 'por_guagua' ? 'block' : 'none';

  if (tipo === 'por_ruta') {
    const rutas = [...new Set(GUAGUAS_AGRUPADAS.filter(g => g.origen && g.destino).map(g => `${g.origen} → ${g.destino}`))];
    $('#c-select-ruta').innerHTML = '<option value="">-- Seleccione Ruta --</option>' + rutas.map(r => `<option>${r}</option>`).join('');
  }
  if (tipo === 'por_guagua') {
    const placas = GUAGUAS_AGRUPADAS.map(g => g.placa);
    $('#c-select-guagua').innerHTML = '<option value="">-- Seleccione Guagua --</option>' + placas.map(p => `<option>${p}</option>`).join('');
  }
}

window.cargarGuaguasDeRuta = () => {
  const ruta = $('#c-select-ruta').value;
  if (!ruta) return;
  const [origen, destino] = ruta.split(' → ');
  const filtradas = GUAGUAS_AGRUPADAS.filter(g => g.origen === origen && g.destino === destino);
  $('#c-select-guagua-ruta').innerHTML = filtradas.map(g => `<option>${g.placa}</option>`).join('');
};

window.cargarRutasDeGuagua = () => {
  const placa = $('#c-select-guagua').value;
  if (!placa) return;
  const g = GUAGUAS_AGRUPADAS.find(x => x.placa === placa);
  $('#c-select-ruta-guagua').innerHTML = g && g.origen && g.destino
    ? `<option>${g.origen} → ${g.destino}</option>` : '<option value="">-- Sin ruta --</option>';
};

async function guardarChofer() {
  const id = $('#c-id-chofer').value;
  const nombre = $('#c-nombre-chofer').value.trim();
  if (!nombre) return alert('El nombre es obligatorio');

  const tipo = $('#c-tipo-asignacion').value;
  let guaguaId = '', rutaAsignada = '';
  if (tipo === 'por_ruta') {
    rutaAsignada = $('#c-select-ruta').value;
    guaguaId = $('#c-select-guagua-ruta').value;
  } else if (tipo === 'por_guagua') {
    guaguaId = $('#c-select-guagua').value;
    rutaAsignada = $('#c-select-ruta-guagua').value;
  }

  const data = {
    nombre, carnet: $('#c-carnet').value, telefono: $('#c-telefono').value,
    guaguaId, rutaAsignada, estado: $('#c-estado').value, foto: fotoChoferBase64
  };

  const method = id ? 'PUT' : 'POST';
  const url = id ? `/api/choferes/${id}` : '/api/choferes';
  await fetch(url, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) });
  $('#modal-chofer').classList.remove('open');
  cargarTodo();
}

window.eliminarChofer = async (id) => {
  if (confirm('¿Eliminar este chofer?')) {
    await fetch(`/api/choferes/${id}`, { method: 'DELETE' }); cargarTodo();
  }
};

// ==========================================
// CLIENTES PWA
// ==========================================
function renderClientes() {
  const cont = $('#lista-clientes');
  if (USUARIOS.length === 0) { cont.innerHTML = '<p>No hay clientes registrados.</p>'; return; }
  cont.innerHTML = USUARIOS.map(u => `
    <div class="item-card">
      <div class="item-header"><div class="item-title">${escapeHtml(u.nombre)}</div></div>
      <div style="font-size:0.9rem; color:var(--muted);">
        Email: <strong>${escapeHtml(u.email)}</strong><br>
        Contraseña: ••••••••<br>
        Gestor: ${escapeHtml(u.gestorCodigo || 'N/A')}
      </div>
      <div class="item-actions">
        <button class="btn-secondary" onclick="editarCliente('${u.id}')">✏️ Editar</button>
        <button class="btn-danger" onclick="eliminarCliente('${u.id}')">🗑️</button>
      </div>
    </div>`).join('');
}

$('#btn-nuevo-cliente').addEventListener('click', () => {
  $('#modal-cliente-titulo').textContent = 'Crear Cliente';
  $('#cli-id').value = ''; $('#cli-nombre').value = ''; $('#cli-email').value = ''; $('#cli-password').value = '';
  const sel = $('#cli-gestor');
  sel.innerHTML = '<option value="">-- Seleccione un gestor --</option>';
  CREDENCIALES.filter(c => c.rol === 'gestor').forEach(g => {
    sel.innerHTML += `<option value="${g.usuario}">${g.nombre} (${g.usuario})</option>`;
  });
  $('#modal-cliente').classList.add('open');
});

window.editarCliente = (id) => {
  const u = USUARIOS.find(x => x.id === id); if (!u) return;
  $('#modal-cliente-titulo').textContent = 'Editar Cliente';
  $('#cli-id').value = u.id; $('#cli-nombre').value = u.nombre;
  $('#cli-email').value = u.email; $('#cli-password').value = u.password || '';
  const sel = $('#cli-gestor');
  sel.innerHTML = '<option value="">-- Seleccione un gestor --</option>';
  CREDENCIALES.filter(c => c.rol === 'gestor').forEach(g => {
    sel.innerHTML += `<option value="${g.usuario}" ${u.gestorCodigo === g.usuario ? 'selected' : ''}>${g.nombre} (${g.usuario})</option>`;
  });
  $('#modal-cliente').classList.add('open');
};

async function guardarCliente() {
  const id = $('#cli-id').value;
  const data = {
    nombre: $('#cli-nombre').value, email: $('#cli-email').value,
    password: $('#cli-password').value, gestorCodigo: $('#cli-gestor').value
  };
  if (!data.nombre || !data.email || !data.password) return alert('Completa todos los campos');
  const method = id ? 'PUT' : 'POST';
  const url = id ? `/api/usuarios/${id}` : '/api/usuarios';
  await fetch(url, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) });
  $('#modal-cliente').classList.remove('open'); cargarTodo();
}

window.eliminarCliente = async (id) => {
  if (confirm('¿Seguro que deseas eliminar este cliente?')) {
    await fetch(`/api/usuarios/${id}`, { method: 'DELETE' }); cargarTodo();
  }
};

// ==========================================
// CREDENCIALES (STAFF)
// ==========================================
function renderCredenciales() {
  const cont = $('#lista-credenciales');
  if (CREDENCIALES.length === 0) { cont.innerHTML = '<p>No hay staff registrado.</p>'; return; }
  cont.innerHTML = CREDENCIALES.map(c => `
    <div class="item-card">
      <div class="item-header"><div class="item-title">${escapeHtml(c.nombre)}</div><span class="estado confirmada" style="background: var(--dark); color: white;">${escapeHtml(c.rol.toUpperCase())}</span></div>
      <div style="font-size:0.9rem; color:var(--muted);">Usuario: <strong>${escapeHtml(c.usuario)}</strong><br>Contraseña: ••••••••</div>
      <div class="item-actions">
        <button class="btn-secondary" onclick="editarCredencial('${c.id}')">✏️ Editar</button>
        <button class="btn-danger" onclick="eliminarCredencial('${c.id}')">🗑️</button>
      </div>
    </div>`).join('');
}

$('#btn-nueva-credencial').addEventListener('click', () => {
  $('#modal-credencial-titulo').textContent = 'Nuevo Staff';
  $('#cr-id').value = ''; $('#cr-nombre').value = ''; $('#cr-usuario').value = '';
  $('#cr-password').value = ''; $('#cr-rol').value = 'gestor';
  $('#modal-credencial').classList.add('open');
});

window.editarCredencial = (id) => {
  const c = CREDENCIALES.find(x => x.id === id); if (!c) return;
  $('#modal-credencial-titulo').textContent = 'Editar Staff';
  $('#cr-id').value = c.id; $('#cr-nombre').value = c.nombre;
  $('#cr-usuario').value = c.usuario; $('#cr-password').value = c.password || '';
  $('#cr-rol').value = c.rol;
  $('#modal-credencial').classList.add('open');
};

async function guardarCredencial() {
  const id = $('#cr-id').value;
  const data = {
    nombre: $('#cr-nombre').value, usuario: $('#cr-usuario').value,
    password: $('#cr-password').value, rol: $('#cr-rol').value
  };
  if (!data.nombre || !data.usuario || !data.password) return alert('Completa todos los campos');
  const method = id ? 'PUT' : 'POST';
  const url = id ? `/api/credenciales/${id}` : '/api/credenciales';
  await fetch(url, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) });
  $('#modal-credencial').classList.remove('open'); cargarTodo();
}

window.eliminarCredencial = async (id) => {
  if (confirm('¿Seguro que deseas eliminar este usuario?')) {
    await fetch(`/api/credenciales/${id}`, { method: 'DELETE' }); cargarTodo();
  }
};

// ==========================================
// PERSONALIZAR PWA
// ==========================================
function cargarConfigPWA() {
  $('#pwa-hero-titulo').value = PWA_CONFIG.heroTitulo || 'Viajes Perdomo';
  $('#pwa-hero-subtitulo').value = PWA_CONFIG.heroSubtitulo || 'Tu viaje, nuestra pasión';
}

$('#btn-guardar-pwa').addEventListener('click', async () => {
  const nueva = {
    ...PWA_CONFIG,
    heroTitulo: $('#pwa-hero-titulo').value || 'Viajes Perdomo',
    heroSubtitulo: $('#pwa-hero-subtitulo').value || ''
  };
  await fetch('/api/config', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(nueva) });
  alert('Configuración guardada.');
  PWA_CONFIG = nueva;
});

// ==========================================
// ESCÁNER QR
// ==========================================
function iniciarEscaner() {
  if (html5QrCode) { html5QrCode.stop().then(() => html5QrCode.clear()).catch(()=>{}); }
  html5QrCode = new Html5Qrcode("qr-reader");
  html5QrCode.start({ facingMode: "environment" }, { fps: 10, qrbox: { width: 250, height: 250 } },
    (decodedText) => {
      html5QrCode.stop().then(() => html5QrCode.clear()).catch(()=>{});
      buscarReservaPorCodigo(decodedText.trim().toUpperCase());
    }, () => {}
  ).catch(() => { alert("Error al acceder a la cámara."); });
}

window.descargarReservasOffline = async () => {
  try {
    const res = await fetch('/api/reservas');
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const data = await res.json();
    localStorage.setItem('reservas_offline', JSON.stringify(data));
    alert(`✅ ${data.length} reservas guardadas para uso offline.`);
  } catch {
    alert('⚠️ No se pudieron descargar las reservas. Revisa tu conexión.');
  }
};

async function buscarReservaPorCodigo(codigo) {
  let lista = [];
  try {
    const res = await fetch('/api/reservas');
    if (!res.ok) throw new Error('Error de red');
    lista = await res.json();
    RESERVAS = lista;
    localStorage.setItem('reservas_offline', JSON.stringify(lista));
  } catch {
    lista = JSON.parse(localStorage.getItem('reservas_offline') || '[]');
  }

  const reserva = lista.find(r => r.codigo === codigo);
  const resDiv = $('#qr-resultado');
  resDiv.style.display = 'block';

  if (reserva) {
    reservaEscaneadaActual = reserva;
    try { sessionStorage.setItem('reservaEscaneadaActual', JSON.stringify(reserva)); } catch {}
    const g = GUAGUAS_AGRUPADAS.find(x => x.placa === reserva.guaguaId);
    const rutaTexto = g ? `${g.origen} → ${g.destino}` : 'Ruta desconocida';

    if (['cancelada','completada','cancelada_admin', 'rechazada'].includes(reserva.estado)) {
      reproducirSonido();
      resDiv.innerHTML = `<h3 style="color:var(--danger);">❌ RESERVA NO VÁLIDA (${reserva.estado})</h3><p>Cliente: ${escapeHtml(reserva.nombre)}</p>`;
      setTimeout(iniciarEscaner, 3000);
    } else {
      reproducirSonido();
      resDiv.innerHTML = `
        <h3 style="color:var(--success);">✅ RESERVA VÁLIDA</h3>
        <p><strong>Cliente:</strong> ${escapeHtml(reserva.nombre)}</p>
        <p><strong>Ruta:</strong> ${escapeHtml(rutaTexto)}</p>
        <p><strong>Fecha:</strong> ${formatFecha(reserva.fechaViaje)}</p>
        <p><strong>Pasajeros:</strong> ${reserva.cantidad}</p>
        <button class="btn-primary" style="margin-top: 1rem; width: 100%;" onclick="completarReserva()">✅ Marcar como Completada</button>`;
    }
  } else {
    reproducirSonido();
    resDiv.innerHTML = `<h3 style="color:var(--danger);">❌ QR INVÁLIDO</h3><p>No existe reserva con el código: ${escapeHtml(codigo)}</p>`;
    setTimeout(iniciarEscaner, 3000);
  }
}

window.completarReserva = async () => {
  if (!reservaEscaneadaActual) return;
  try {
    await fetch(`/api/reservas/${reservaEscaneadaActual.id}`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ estado: 'completada' })
    });
    alert('✅ Reserva Completada.');
    $('#qr-resultado').style.display = 'none';
    reservaEscaneadaActual = null;
    sessionStorage.removeItem('reservaEscaneadaActual');
    setTimeout(iniciarEscaner, 500);
  } catch {
    alert('⚠️ Sin conexión. No se pudo completar en el servidor.');
  }
};

(function recuperarEscaneoPendiente() {
  const raw = sessionStorage.getItem('reservaEscaneadaActual');
  if (raw) { try { reservaEscaneadaActual = JSON.parse(raw); } catch {} }
})();

// ==========================================
// INICIALIZACIÓN GLOBAL (Exponer al window)
// ==========================================
document.addEventListener('DOMContentLoaded', () => {
  window.guardarGuagua = guardarGuagua;
  window.guardarChofer = guardarChofer;
  window.guardarCliente = guardarCliente;
  window.guardarCredencial = guardarCredencial;
  window.toggleMotivoTaller = toggleMotivoTaller;
  window.toggleTipoProgramacion = toggleTipoProgramacion;
  window.toggleAsignacionChofer = toggleAsignacionChofer;
});
