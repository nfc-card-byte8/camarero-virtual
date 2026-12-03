import { io } from '/socket.io/socket.io.esm.min.js';
import { $, esc, money, time, minutesSince, api, toast, beep, staffLogin, staffLogoutOn401, KITCHEN_LABEL, PAYMENT_LABEL, METHOD_LABEL } from './common.js';

const state = { token: null, data: null, tab: 'orders', filter: 'active', tables: null, menu: null, connected: false };
const fail = staffLogoutOn401('caja');
const call = (path, opts = {}) => api(path, { ...opts, token: state.token });

staffLogin('caja', 'Caja', (token, logout) => {
  state.token = token;
  state.logout = logout;
  start();
});

async function refresh() {
  try {
    state.data = await call('/api/staff/state');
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
  socket.on('connect_error', (err) => {
    if (err.message === 'unauthorized') fail({ status: 401 });
  });
  const onEvent = ({ message }) => {
    if (message) {
      toast(message, 'alert', 9000);
      beep(message.startsWith('LISTO') || message.startsWith('EFECTIVO') || message.includes('LLAMA') ? 3 : 2);
    }
    refresh();
  };
  socket.on('order', onEvent);
  socket.on('alert', onEvent);
  socket.on('refresh', refresh);
  socket.on('menu', () => state.tab === 'menu' && loadMenu());
  setInterval(render, 30000); // refresca los minutos de espera
}

// ---------- Acciones ----------
async function act(fn, ok) {
  try {
    await fn();
    if (ok) toast(ok, 'ok', 3000);
    await refresh();
  } catch (err) {
    fail(err);
  }
}
const actions = {
  dispatch: (id) => act(() => call(`/api/staff/alerts/${id}/dispatch`, { method: 'POST' }), 'Camarero enviado'),
  done: (id) => act(() => call(`/api/staff/alerts/${id}/done`, { method: 'POST' }), 'Aviso cerrado'),
  confirmCash: (orderId) => {
    const o = state.data.orders.find((x) => x.id === orderId);
    if (o && !confirm(`¿Confirmas que se han cobrado ${money(o.total_cents, o.currency)} en efectivo de la mesa ${o.table_number}?`)) return;
    act(() => call(`/api/staff/orders/${orderId}/confirm-cash`, { method: 'POST' }), 'Cobro confirmado. Pedido enviado a cocina');
  },
  cancel: (orderId) => {
    if (!confirm('¿Cancelar este pedido no pagado?')) return;
    act(() => call(`/api/staff/orders/${orderId}/cancel`, { method: 'POST' }), 'Pedido cancelado');
  },
  status: (orderId, status) => act(() => call(`/api/staff/orders/${orderId}/status`, { method: 'POST', body: { status } })),
  receipt: (orderId) => window.open(`/caja/recibo/${orderId}`, '_blank', 'width=420,height=700'),
  toggleItem: async (id, available) => {
    try {
      await call(`/api/staff/menu/${id}`, { method: 'PATCH', body: { available } });
      await loadMenu();
    } catch (err) {
      fail(err);
    }
  },
};

document.addEventListener('click', (e) => {
  const b = e.target.closest('[data-act]');
  if (!b) return;
  const { act: a, id, status } = b.dataset;
  if (a === 'tab') {
    state.tab = b.dataset.tab;
    if (state.tab === 'tables' && !state.tables) loadTables();
    if (state.tab === 'menu') loadMenu();
    return render();
  }
  if (a === 'filter') {
    state.filter = b.dataset.filter;
    return render();
  }
  if (a === 'logout') return state.logout();
  if (a === 'toggleItem') return actions.toggleItem(Number(id), b.dataset.available === '1');
  actions[a]?.(Number(id), status);
});

async function loadTables() {
  try {
    state.tables = await call('/api/staff/tables');
    render();
  } catch (err) {
    fail(err);
  }
}
async function loadMenu() {
  try {
    state.menu = await call('/api/staff/menu');
    render();
  } catch (err) {
    fail(err);
  }
}

// ---------- Render ----------
const ALERT_TITLE = { cash_payment: '💶 EFECTIVO', call_waiter: '🔔 LLAMA AL CAMARERO', food_ready: '🍽️ LISTO' };

function renderAlert(a) {
  const order = a.order_id ? state.data.orders.find((o) => o.id === a.order_id) : null;
  const btns = [];
  if (a.status === 'open') btns.push(`<button class="btn btn-sm btn-info" data-act="dispatch" data-id="${a.id}">Enviar camarero</button>`);
  if (a.type === 'cash_payment' && order) {
    btns.push(`<button class="btn btn-sm btn-ok" data-act="confirmCash" data-id="${order.id}">Confirmar cobro ${money(order.total_cents, order.currency)}</button>`);
    btns.push(`<button class="btn btn-sm btn-danger" data-act="cancel" data-id="${order.id}">Cancelar</button>`);
  } else {
    btns.push(`<button class="btn btn-sm" data-act="done" data-id="${a.id}">${a.type === 'food_ready' ? 'Entregado' : 'Atendido'}</button>`);
  }
  return `
    <div class="card alert-card t-${a.type} ${a.status}">
      <div class="title">${ALERT_TITLE[a.type] || 'Aviso'} · MESA ${a.table_number}${a.order_number ? ` · #${a.order_number}` : ''}</div>
      <div class="muted">${time(a.created_at)} · hace ${minutesSince(a.created_at)} min${a.status === 'dispatched' ? ` · <strong>camarero enviado ${time(a.dispatched_at)}</strong>` : ''}</div>
      ${order ? `<div class="items-inline">${order.items.map((i) => `${i.quantity}× ${esc(i.name)}`).join(', ')}</div>` : ''}
      <div class="actions">${btns.join('')}</div>
    </div>`;
}

function kpis() {
  const orders = state.data.orders;
  const paid = orders.filter((o) => o.payment_status === 'paid');
  const total = paid.reduce((s, o) => s + o.total_cents, 0);
  const cashPending = orders.filter((o) => o.payment_method === 'cash' && o.payment_status === 'awaiting_payment').length;
  const inKitchen = state.data.kitchen.filter((o) => ['new', 'preparing'].includes(o.kitchen_status)).length;
  const ready = state.data.kitchen.filter((o) => o.kitchen_status === 'ready').length;
  const cur = orders[0]?.currency || 'eur';
  return `
    <div class="kpis">
      <div class="card kpi"><div class="v">${money(total, cur)}</div><div class="l">Cobrado hoy</div></div>
      <div class="card kpi"><div class="v">${paid.length}</div><div class="l">Pedidos pagados</div></div>
      <div class="card kpi"><div class="v">${cashPending}</div><div class="l">Efectivo por confirmar</div></div>
      <div class="card kpi"><div class="v">${inKitchen}</div><div class="l">En cocina</div></div>
      <div class="card kpi"><div class="v">${ready}</div><div class="l">Listos para servir</div></div>
    </div>`;
}

function orderActions(o) {
  const b = [];
  if (o.payment_status === 'paid') b.push(`<button class="btn btn-sm" data-act="receipt" data-id="${o.id}">Recibo</button>`);
  if (o.payment_status === 'awaiting_payment' && o.payment_method === 'cash')
    b.push(`<button class="btn btn-sm btn-ok" data-act="confirmCash" data-id="${o.id}">Confirmar cobro</button>`);
  if (o.payment_status === 'awaiting_payment') b.push(`<button class="btn btn-sm btn-danger" data-act="cancel" data-id="${o.id}">Cancelar</button>`);
  const next = { new: ['preparing', 'Aceptar'], preparing: ['ready', 'Marcar listo'], ready: ['delivered', 'Entregado'] }[o.kitchen_status];
  if (next) b.push(`<button class="btn btn-sm" data-act="status" data-id="${o.id}" data-status="${next[0]}">${next[1]}</button>`);
  return b.join(' ');
}

const FILTERS = {
  active: ['Activos', (o) => !['delivered', 'cancelled'].includes(o.kitchen_status)],
  unpaid: ['Sin pagar', (o) => o.payment_status === 'awaiting_payment'],
  paid: ['Pagados', (o) => o.payment_status === 'paid'],
  all: ['Todos', () => true],
};

function renderOrders() {
  const list = state.data.orders.filter(FILTERS[state.filter][1]).sort((a, b) => b.daily_number - a.daily_number);
  return `
    <div class="filters">${Object.entries(FILTERS)
      .map(([k, [label]]) => `<button class="btn btn-sm" data-act="filter" data-filter="${k}" aria-pressed="${state.filter === k}">${label}</button>`)
      .join('')}</div>
    <div class="table-wrap"><table class="list">
      <thead><tr><th>#</th><th>Hora</th><th>Mesa</th><th>Pedido</th><th class="num">Total</th><th>Pago</th><th>Cocina</th><th></th></tr></thead>
      <tbody>${
        list
          .map(
            (o) => `<tr>
          <td><strong>${o.daily_number}</strong></td>
          <td>${time(o.created_at)}</td>
          <td><strong>${o.table_number}</strong></td>
          <td class="items-inline">${o.items.map((i) => `${i.quantity}× ${esc(i.name)}`).join('<br>')}${o.note ? `<br><em>“${esc(o.note)}”</em>` : ''}</td>
          <td class="num">${money(o.total_cents, o.currency)}</td>
          <td>${METHOD_LABEL[o.payment_method]}<br><span class="chip chip-${o.payment_status}">${PAYMENT_LABEL[o.payment_status]}</span></td>
          <td><span class="chip chip-${o.kitchen_status}">${KITCHEN_LABEL[o.kitchen_status]}</span></td>
          <td>${orderActions(o)}</td>
        </tr>`
          )
          .join('') || `<tr><td colspan="8" class="muted">Sin pedidos</td></tr>`
      }</tbody>
    </table></div>`;
}

function renderKitchen() {
  const cols = [
    ['new', 'Nuevas'],
    ['preparing', 'En preparación'],
    ['ready', 'Listas para servir'],
  ];
  return `<div class="k-board" style="padding:0">${cols
    .map(
      ([st, label]) => `<div><h2>${label}</h2>${
        state.data.kitchen
          .filter((o) => o.kitchen_status === st)
          .map(
            (o) => `<div class="card" style="margin-bottom:.75rem">
              <strong>MESA ${o.table_number}</strong> · #${o.daily_number} · pagado ${time(o.paid_at)} (${minutesSince(o.paid_at)} min)
              <div class="items-inline">${o.items.map((i) => `${i.quantity}× ${esc(i.name)}`).join(', ')}</div>
              <div style="margin-top:.4rem">${orderActions(o)}</div>
            </div>`
          )
          .join('') || '<p class="muted">—</p>'
      }</div>`
    )
    .join('')}</div>`;
}

function renderTables() {
  if (!state.tables) return '<p class="muted">Cargando…</p>';
  return `
    <p class="muted">Graba cada URL en la tarjeta NFC de su mesa (con una app como “NFC Tools”, registro tipo URL).</p>
    <div class="table-wrap"><table class="list"><thead><tr><th>Mesa</th><th>URL para la tarjeta NFC</th><th></th></tr></thead><tbody>
      ${state.tables
        .map(
          (t) => `<tr><td><strong>${t.number}</strong></td><td><code>${esc(t.url)}</code></td>
          <td><a class="btn btn-sm" href="${esc(t.url)}" target="_blank">Abrir</a></td></tr>`
        )
        .join('')}
    </tbody></table></div>`;
}

function renderMenuAdmin() {
  if (!state.menu) return '<p class="muted">Cargando…</p>';
  return state.menu
    .map(
      (c) => `<h3 style="margin-top:1rem">${esc(c.name.es)}</h3>
      <div class="table-wrap"><table class="list"><tbody>${c.items
        .map(
          (i) => `<tr><td>${esc(i.name.es)}</td><td class="num">${money(i.price_cents)}</td>
          <td>${i.available ? '<span class="chip chip-paid">Disponible</span>' : '<span class="chip chip-cancelled">Agotado</span>'}</td>
          <td><button class="btn btn-sm" data-act="toggleItem" data-id="${i.id}" data-available="${i.available ? 0 : 1}">${i.available ? 'Marcar agotado' : 'Volver a ofrecer'}</button></td></tr>`
        )
        .join('')}</tbody></table></div>`
    )
    .join('');
}

const TABS = { orders: 'Pedidos de hoy', kitchen: 'Control de cocina', tables: 'Mesas / NFC', menu: 'Carta' };

function render() {
  if (!state.data) return;
  const alerts = state.data.alerts;
  const body = { orders: renderOrders, kitchen: renderKitchen, tables: renderTables, menu: renderMenuAdmin }[state.tab]();
  $('#app').innerHTML = `
    <header class="s-header">
      <span class="status-dot ${state.connected ? 'on' : ''}" title="${state.connected ? 'Conectado' : 'Sin conexión'}"></span>
      <h1>Caja</h1>
      <nav>
        <a href="/caja" aria-current="page">Panel</a>
        <a href="/caja/reporte" target="_blank">Reporte diario</a>
        <a href="/cocina" target="_blank">Pantalla cocina</a>
        <a href="/camarero" target="_blank">Camarero</a>
        <button class="link" data-act="logout">Salir</button>
      </nav>
    </header>
    <main class="s-main">
      ${kpis()}
      <div class="grid-caja">
        <section class="panel">
          <h2>Avisos <span class="count">${alerts.length}</span></h2>
          ${alerts.map(renderAlert).join('') || '<p class="muted">Sin avisos pendientes.</p>'}
        </section>
        <section class="panel">
          <div class="tabs-caja">${Object.entries(TABS)
            .map(([k, label]) => `<button class="btn btn-sm" data-act="tab" data-tab="${k}" aria-selected="${state.tab === k}">${label}</button>`)
            .join('')}</div>
          ${body}
        </section>
      </div>
    </main>`;
}
