import { io } from '/socket.io/socket.io.esm.min.js';
import { $, esc, money, time, minutesSince, api, toast, beep, vibrate, staffLogin, staffLogoutOn401 } from './common.js';

const state = { token: null, alerts: [], orders: [], connected: false };
const fail = staffLogoutOn401('camarero');

staffLogin('camarero', 'Camarero', (token, logout) => {
  state.token = token;
  state.logout = logout;
  start();
});

async function refresh() {
  try {
    const data = await api('/api/staff/state', { token: state.token });
    state.alerts = data.alerts;
    state.orders = data.orders;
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
  socket.on('alert', ({ alert, message }) => {
    // Avisos nuevos (llamada, efectivo, listo) y órdenes de Caja.
    if (message && alert.status !== 'done') {
      toast(message, 'alert', 10000);
      beep(alert.status === 'dispatched' ? 4 : 2);
      vibrate();
    }
    refresh();
  });
  socket.on('refresh', refresh);
  socket.on('order', refresh);
  setInterval(render, 30000);
}

document.addEventListener('click', async (e) => {
  const b = e.target.closest('[data-done]');
  if (b) {
    b.disabled = true;
    try {
      await api(`/api/staff/alerts/${b.dataset.done}/done`, { method: 'POST', token: state.token });
      await refresh();
    } catch (err) {
      fail(err);
      b.disabled = false;
    }
  }
  if (e.target.closest('[data-logout]')) state.logout();
});

const WHAT = {
  call_waiter: ['🔔 Llama al camarero', 'Atendido'],
  cash_payment: ['💶 Cobrar en EFECTIVO', null],
  food_ready: ['🍽️ Recoger y ENTREGAR', 'Entregado'],
};

function card(a) {
  const order = a.order_id ? state.orders.find((o) => o.id === a.order_id) : null;
  const [title, doneLabel] = WHAT[a.type];
  return `
    <article class="card w-card t-${a.type} ${a.status}">
      ${a.status === 'dispatched' ? '<div class="chip chip-new">CAJA TE ENVÍA</div>' : ''}
      <div class="big">MESA ${a.table_number}</div>
      <div><strong>${title}</strong>${a.order_number ? ` · pedido #${a.order_number}` : ''}</div>
      ${order && a.type === 'cash_payment' ? `<div class="big">${money(order.total_cents, order.currency)}</div>` : ''}
      ${order ? `<div class="items-inline">${order.items.map((i) => `${i.quantity}× ${esc(i.name)}`).join(', ')}</div>` : ''}
      <div class="muted">${time(a.created_at)} · hace ${minutesSince(a.created_at)} min</div>
      ${
        doneLabel
          ? `<p><button class="btn btn-ok btn-block" data-done="${a.id}">${doneLabel}</button></p>`
          : '<p class="muted">Cobra al cliente y entrega el dinero en Caja; Caja confirma el cobro y el pedido pasa a cocina.</p>'
      }
    </article>`;
}

function render() {
  // Primero lo que Caja ha asignado, luego por antigüedad.
  const list = [...state.alerts].sort((a, b) => (a.status === 'dispatched' ? 0 : 1) - (b.status === 'dispatched' ? 0 : 1) || a.id - b.id);
  $('#app').innerHTML = `
    <header class="s-header">
      <span class="status-dot ${state.connected ? 'on' : ''}"></span>
      <h1>Camarero</h1>
      <nav><button class="link" data-logout>Salir</button></nav>
    </header>
    <main class="w-list">
      ${list.map(card).join('') || '<p class="muted" style="text-align:center">Sin avisos. Las mesas que te necesiten aparecerán aquí.</p>'}
    </main>`;
}
