import { io } from '/socket.io/socket.io.esm.min.js';
import { $, esc, time, minutesSince, api, toast, beep, staffLogin, staffLogoutOn401 } from './common.js';

const LATE_MINUTES = 20;
const state = { token: null, kitchen: [], connected: false };
const fail = staffLogoutOn401('cocina');

staffLogin('cocina', 'Cocina', (token, logout) => {
  state.token = token;
  state.logout = logout;
  start();
});

async function refresh() {
  try {
    state.kitchen = (await api('/api/staff/state', { token: state.token })).kitchen;
    render();
  } catch (err) {
    fail(err);
  }
}

function start() {
  const socket = io({ auth: { staffToken: state.token } });
  socket.on('connect', () => {
    state.connected = true;
    refresh();
  });
  socket.on('disconnect', () => {
    state.connected = false;
    render();
  });
  socket.on('connect_error', (err) => err.message === 'unauthorized' && fail({ status: 401 }));
  socket.on('order', ({ order }) => {
    const known = state.kitchen.find((o) => o.id === order.id);
    if (order.kitchen_status === 'new' && (!known || known.kitchen_status !== 'new')) {
      toast(`NUEVA COMANDA · MESA ${order.table_number} · #${order.daily_number}`, 'alert', 8000);
      beep(3);
    }
    refresh();
  });
  setInterval(render, 30000);
}

document.addEventListener('click', async (e) => {
  const b = e.target.closest('[data-status]');
  if (b) {
    b.disabled = true;
    try {
      await api(`/api/staff/orders/${b.dataset.id}/status`, { method: 'POST', token: state.token, body: { status: b.dataset.status } });
      await refresh();
    } catch (err) {
      fail(err);
      b.disabled = false;
    }
  }
  if (e.target.closest('[data-logout]')) state.logout();
});

function ticket(o) {
  const mins = minutesSince(o.paid_at);
  const action = {
    new: ['preparing', 'Aceptar y preparar', 'btn-primary'],
    preparing: ['ready', '✔ Pedido listo', 'btn-ok'],
  }[o.kitchen_status];
  return `
    <article class="ticket ${o.kitchen_status} ${o.kitchen_status !== 'ready' && mins >= LATE_MINUTES ? 'late' : ''}">
      <div class="head">
        <span class="table-no">MESA ${o.table_number}</span>
        <span class="meta">#${o.daily_number}</span>
      </div>
      <div class="meta">Hora ${time(o.paid_at)} · hace ${mins} min${o.accepted_at ? ` · aceptada ${time(o.accepted_at)}` : ''}</div>
      <ul>${o.items.map((i) => `<li><b>${i.quantity}×</b> ${esc(i.name)}</li>`).join('')}</ul>
      ${o.note ? `<div class="note">📝 ${esc(o.note)}</div>` : ''}
      ${
        action
          ? `<button class="btn ${action[2]}" data-id="${o.id}" data-status="${action[0]}">${action[1]}</button>`
          : `<div class="meta">Lista ${time(o.ready_at)} · Caja avisada, esperando camarero</div>`
      }
    </article>`;
}

function render() {
  const col = (st, label) => {
    const list = state.kitchen.filter((o) => o.kitchen_status === st);
    return `<section class="k-col"><h2>${label} (${list.length})</h2>${list.map(ticket).join('') || '<p class="muted">—</p>'}</section>`;
  };
  $('#app').innerHTML = `
    <header class="s-header">
      <span class="status-dot ${state.connected ? 'on' : ''}"></span>
      <h1>Cocina</h1>
      <span>${new Date().toLocaleTimeString('es-ES', { hour: '2-digit', minute: '2-digit' })}</span>
      <nav><button class="link" data-logout>Salir</button></nav>
    </header>
    <main class="k-board">
      ${col('new', 'Nuevas')}
      ${col('preparing', 'En preparación')}
      ${col('ready', 'Listas')}
    </main>`;
}
