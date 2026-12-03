import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { io as ioc } from 'socket.io-client';
import { createApp } from '../src/server.js';
import { openDb } from '../src/db.js';

const env = { NODE_ENV: 'test', SESSION_SECRET: 'test-secret', TABLE_COUNT: '5' };
let ctx, base, tableToken, tables, caja, cocina, camarero;

async function req(path, { method = 'GET', body, token } = {}) {
  const headers = {};
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await fetch(base + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, body: await res.json().catch(() => null) };
}
const login = async (role, pin) => (await req('/api/staff/login', { method: 'POST', body: { role, pin } })).body.token;

function connect(auth) {
  return new Promise((resolve, reject) => {
    const s = ioc(base, { auth, transports: ['websocket'] });
    s.on('connect', () => resolve(s));
    s.on('connect_error', reject);
  });
}
function nextEvent(socket, name, predicate = () => true, ms = 2000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timeout esperando ${name}`)), ms);
    const handler = (data) => {
      if (!predicate(data)) return;
      clearTimeout(timer);
      socket.off(name, handler);
      resolve(data);
    };
    socket.on(name, handler);
  });
}

before(async () => {
  ctx = createApp({ env, db: openDb(':memory:') });
  await new Promise((r) => ctx.http.listen(0, r));
  base = `http://127.0.0.1:${ctx.http.address().port}`;
  tables = ctx.service.listTables();
  tableToken = tables[2].token; // mesa 3
  caja = await login('caja', '1111');
  cocina = await login('cocina', '2222');
  camarero = await login('camarero', '3333');
});

after(async () => {
  ctx.io.close();
  await new Promise((r) => ctx.http.close(r));
});

test('la mesa ve la carta en los 5 idiomas', async () => {
  const { status, body } = await req(`/api/t/${tableToken}`);
  assert.equal(status, 200);
  assert.equal(body.table.number, 3);
  const item = body.menu[0].items[0];
  for (const l of ['es', 'en', 'de', 'fr', 'it']) assert.ok(item.name[l], `falta nombre en ${l}`);
  assert.equal((await req('/api/t/no-existe')).status, 404);
});

test('PIN incorrecto y permisos por rol', async () => {
  assert.equal((await req('/api/staff/login', { method: 'POST', body: { role: 'caja', pin: '0000' } })).status, 401);
  assert.equal((await req('/api/staff/state')).status, 401);
  assert.equal((await req('/api/staff/report', { token: cocina })).status, 403);
});

test('pago con tarjeta: Caja recibe comprobante, Cocina la comanda y el cliente el estado', async () => {
  const menu = (await req(`/api/t/${tableToken}`)).body.menu;
  const [a, b] = menu.flatMap((c) => c.items);

  const staff = await connect({ staffToken: caja });
  const client = await connect({ tableToken });
  try {
    const res = await req(`/api/t/${tableToken}/orders`, {
      method: 'POST',
      body: { items: [{ id: a.id, quantity: 2 }, { id: b.id, quantity: 1 }], method: 'card', lang: 'de', price: 1 },
    });
    assert.equal(res.status, 200);
    assert.match(res.body.checkout_url, /pago-demo/);
    const order = res.body.order;
    assert.equal(order.total_cents, a.price_cents * 2 + b.price_cents);
    assert.equal(order.kitchen_status, 'waiting_payment');

    // No aparece en cocina hasta que se paga
    let state = await req('/api/staff/state', { token: cocina });
    assert.equal(state.body.kitchen.length, 0);

    const paidEvt = nextEvent(staff, 'order', (e) => e.order.payment_status === 'paid');
    const clientEvt = nextEvent(client, 'order', (o) => o.payment_status === 'paid');
    const paid = await req(`/api/t/${tableToken}/orders/${order.id}/demo-pay`, { method: 'POST' });
    assert.equal(paid.body.payment_status, 'paid');

    const evt = await paidEvt;
    assert.match(evt.message, /PAGADO pedido #\d+ mesa 3/);
    assert.match(evt.order.receipt_number, /^R-\d{8}-\d{4}$/);
    assert.equal((await clientEvt).kitchen_status, 'new');

    state = await req('/api/staff/state', { token: cocina });
    assert.equal(state.body.kitchen.length, 1);
    assert.equal(state.body.kitchen[0].table_number, 3);

    // Cocina: aceptar -> preparando -> listo => aviso LISTO MESA 3 a Caja
    assert.equal((await req(`/api/staff/orders/${order.id}/status`, { method: 'POST', token: cocina, body: { status: 'ready' } })).status, 409);
    await req(`/api/staff/orders/${order.id}/status`, { method: 'POST', token: cocina, body: { status: 'preparing' } });
    const readyAlert = nextEvent(staff, 'alert', (e) => e.alert.type === 'food_ready');
    await req(`/api/staff/orders/${order.id}/status`, { method: 'POST', token: cocina, body: { status: 'ready' } });
    const ra = await readyAlert;
    assert.match(ra.message, /^LISTO MESA 3/);

    // Caja manda al camarero; el camarero entrega
    const disp = await req(`/api/staff/alerts/${ra.alert.id}/dispatch`, { method: 'POST', token: caja });
    assert.equal(disp.body.status, 'dispatched');
    const delivered = nextEvent(client, 'order', (o) => o.kitchen_status === 'delivered');
    await req(`/api/staff/alerts/${ra.alert.id}/done`, { method: 'POST', token: camarero });
    await delivered;
    assert.equal(ctx.service.getOrder(order.id).kitchen_status, 'delivered');
  } finally {
    staff.close();
    client.close();
  }
});

test('pago en efectivo: aviso EFECTIVO MESA X y no pasa a cocina hasta que Caja confirma', async () => {
  const token = tables[0].token; // mesa 1
  const item = (await req(`/api/t/${token}`)).body.menu[0].items[0];
  const staff = await connect({ staffToken: camarero });
  try {
    const cashAlert = nextEvent(staff, 'alert', (e) => e.alert.type === 'cash_payment');
    const res = await req(`/api/t/${token}/orders`, { method: 'POST', body: { items: [{ id: item.id, quantity: 1 }], method: 'cash' } });
    assert.equal(res.body.checkout_url, undefined);
    const alert = await cashAlert;
    assert.match(alert.message, /^EFECTIVO MESA 1/);

    let kitchen = (await req('/api/staff/state', { token: cocina })).body.kitchen;
    assert.ok(!kitchen.some((o) => o.id === res.body.order.id));

    // El camarero no puede confirmar el cobro; Caja sí.
    assert.equal((await req(`/api/staff/orders/${res.body.order.id}/confirm-cash`, { method: 'POST', token: camarero })).status, 403);
    const ok = await req(`/api/staff/orders/${res.body.order.id}/confirm-cash`, { method: 'POST', token: caja });
    assert.equal(ok.body.payment_status, 'paid');
    assert.equal(ok.body.confirmed_by, 'caja');

    kitchen = (await req('/api/staff/state', { token: cocina })).body.kitchen;
    assert.ok(kitchen.some((o) => o.id === res.body.order.id));
    const alerts = (await req('/api/staff/state', { token: caja })).body.alerts;
    assert.ok(!alerts.some((a) => a.id === alert.alert.id), 'el aviso de efectivo se cierra');
  } finally {
    staff.close();
  }
});

test('llamar al camarero avisa a Caja y camarero; Caja lo envía y el cliente lo ve', async () => {
  const token = tables[4].token; // mesa 5
  const waiter = await connect({ staffToken: camarero });
  const client = await connect({ tableToken: token });
  try {
    const evt = nextEvent(waiter, 'alert', (e) => e.alert.type === 'call_waiter');
    await req(`/api/t/${token}/call-waiter`, { method: 'POST' });
    const { alert, message } = await evt;
    assert.equal(message, 'MESA 5 LLAMA AL CAMARERO');
    // Pulsar dos veces no duplica el aviso
    await req(`/api/t/${token}/call-waiter`, { method: 'POST' });
    const open = (await req('/api/staff/state', { token: caja })).body.alerts.filter((a) => a.type === 'call_waiter' && a.table_number === 5);
    assert.equal(open.length, 1);

    const seen = nextEvent(client, 'waiter', (w) => w.status === 'dispatched');
    await req(`/api/staff/alerts/${alert.id}/dispatch`, { method: 'POST', token: caja });
    await seen;
    await req(`/api/staff/alerts/${alert.id}/done`, { method: 'POST', token: camarero });
  } finally {
    waiter.close();
    client.close();
  }
});

test('varios pedidos por mesa entran en cocina por orden de llegada', async () => {
  const token = tables[1].token;
  const item = (await req(`/api/t/${token}`)).body.menu[1].items[0];
  const ids = [];
  for (let i = 0; i < 3; i++) {
    const r = await req(`/api/t/${token}/orders`, { method: 'POST', body: { items: [{ id: item.id, quantity: i + 1 }], method: 'card' } });
    ids.push(r.body.order.id);
  }
  // Se pagan en otro orden: cocina respeta el orden de pago (llegada a cocina)
  for (const id of [ids[1], ids[0], ids[2]]) await req(`/api/t/${token}/orders/${id}/demo-pay`, { method: 'POST' });
  const kitchen = (await req('/api/staff/state', { token: cocina })).body.kitchen.filter((o) => ids.includes(o.id)).map((o) => o.id);
  assert.deepEqual(kitchen, [ids[1], ids[0], ids[2]]);
  const numbers = ids.map((id) => ctx.service.getOrder(id).daily_number);
  assert.deepEqual(numbers, [...numbers].sort((a, b) => a - b));
});

test('validaciones: precios del servidor, productos agotados y pedidos ajenos', async () => {
  const menu = (await req(`/api/t/${tableToken}`)).body.menu;
  const item = menu[2].items[0];
  assert.equal((await req(`/api/t/${tableToken}/orders`, { method: 'POST', body: { items: [], method: 'cash' } })).status, 400);
  assert.equal((await req(`/api/t/${tableToken}/orders`, { method: 'POST', body: { items: [{ id: item.id, quantity: 0 }], method: 'cash' } })).status, 400);
  assert.equal((await req(`/api/t/${tableToken}/orders`, { method: 'POST', body: { items: [{ id: item.id, quantity: 1 }], method: 'bitcoin' } })).status, 400);

  await req(`/api/staff/menu/${item.id}`, { method: 'PATCH', token: caja, body: { available: false } });
  assert.equal((await req(`/api/t/${tableToken}/orders`, { method: 'POST', body: { items: [{ id: item.id, quantity: 1 }], method: 'cash' } })).status, 409);
  await req(`/api/staff/menu/${item.id}`, { method: 'PATCH', token: caja, body: { available: true } });

  // Un pedido de la mesa 3 no se puede pagar desde la mesa 4
  const r = await req(`/api/t/${tableToken}/orders`, { method: 'POST', body: { items: [{ id: item.id, quantity: 1 }], method: 'card' } });
  assert.equal((await req(`/api/t/${tables[3].token}/orders/${r.body.order.id}/demo-pay`, { method: 'POST' })).status, 404);
  const other = await req(`/api/t/${tables[3].token}/orders?ids=${r.body.order.id}`);
  assert.deepEqual(other.body, []);
});

test('reporte diario', async () => {
  const { status, body } = await req('/api/staff/report', { token: caja });
  assert.equal(status, 200);
  const paid = body.orders.filter((o) => o.payment_status === 'paid');
  assert.equal(body.totals.orders_paid, paid.length);
  assert.equal(body.totals.revenue_cents, paid.reduce((s, o) => s + o.total_cents, 0));
  assert.equal(body.by_method.cash.count + body.by_method.card.count, paid.length);
  assert.ok(body.by_method.cash.count >= 1 && body.by_method.card.count >= 1);
  assert.ok(body.products.length > 0);
  assert.equal((await req('/api/staff/report?date=ayer', { token: caja })).status, 400);
});
