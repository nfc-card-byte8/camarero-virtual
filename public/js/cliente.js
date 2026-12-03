import { io } from '/socket.io/socket.io.esm.min.js';
import { $, $$, esc, money, api, storage, toast, vibrate } from './common.js';
import { T, LANG_NAMES, LOCALES, detectLang } from './i18n.js';

const token = decodeURIComponent(location.pathname.split('/').pop());
const state = {
  lang: detectLang(storage.get('lang')),
  config: null,
  table: null,
  menu: [],
  cart: new Map(storage.get(`cart:${token}`, [])),
  orders: new Map(),
  tab: 'menu',
  result: null, // { kind: 'paid'|'cash'|'pending', orderId }
  waiter: null, // null | 'open' | 'dispatched'
  payMethod: 'card',
};

const t = (key, vars = {}) => (T[state.lang][key] ?? T.es[key] ?? key).replace(/\{(\w+)\}/g, (_, k) => vars[k]);
const fmt = (cents) => money(cents, state.config?.currency, LOCALES[state.lang]);
const itemsById = () => new Map(state.menu.flatMap((c) => c.items).map((i) => [i.id, i]));
const name = (obj) => obj?.[state.lang] || obj?.es || '';

// ---------- Pedidos guardados en este móvil ----------
const ORDERS_KEY = `orders:${token}`;
function myOrderIds() {
  const twelveHours = 12 * 3600 * 1000;
  return storage.get(ORDERS_KEY, []).filter((o) => Date.now() - o.at < twelveHours);
}
function rememberOrder(id) {
  storage.set(ORDERS_KEY, [...myOrderIds().filter((o) => o.id !== id), { id, at: Date.now() }]);
}
async function loadOrders() {
  const ids = myOrderIds().map((o) => o.id);
  if (!ids.length) return;
  const list = await api(`/api/t/${encodeURIComponent(token)}/orders?ids=${ids.join(',')}`);
  for (const o of list) state.orders.set(o.id, o);
}

function saveCart() {
  storage.set(`cart:${token}`, [...state.cart]);
}
function cartTotal() {
  const byId = itemsById();
  let total = 0;
  let count = 0;
  for (const [id, qty] of state.cart) {
    const item = byId.get(id);
    if (!item) continue;
    total += item.price_cents * qty;
    count += qty;
  }
  return { total, count };
}

// ---------- Render ----------
function renderChrome() {
  document.documentElement.lang = state.lang;
  $('#restaurant').textContent = state.config?.restaurant || '';
  $('#tableLabel').textContent = state.table ? `${t('table')} ${state.table.number}` : '';
  $('#tabMenu').textContent = t('menu');
  const pending = [...state.orders.values()].filter((o) => !['delivered', 'cancelled'].includes(o.kitchen_status)).length;
  $('#tabOrders').textContent = t('myOrders') + (pending ? ` (${pending})` : '');
  $('#tabMenu').setAttribute('aria-selected', !state.result && state.tab === 'menu');
  $('#tabOrders').setAttribute('aria-selected', !state.result && state.tab === 'orders');

  const sel = $('#lang');
  sel.innerHTML = Object.entries(LANG_NAMES)
    .map(([code, label]) => `<option value="${code}" ${code === state.lang ? 'selected' : ''}>${label}</option>`)
    .join('');

  const { total, count } = cartTotal();
  const bar = $('#cartBar');
  bar.classList.toggle('hidden', !count || state.tab !== 'menu' || !!state.result);
  bar.innerHTML = `<span>${esc(t('viewCart'))} (${count})</span><span>${fmt(total)}</span>`;

  const wb = $('#waiterBtn');
  wb.classList.toggle('called', !!state.waiter);
  wb.textContent = state.waiter === 'dispatched' ? `🏃 ${t('waiterOnTheWay')}` : state.waiter ? `🔔 ${t('waiterCalled')}` : `🔔 ${t('callWaiter')}`;
}

function renderMenu() {
  const cats = state.menu.filter((c) => c.items.length);
  return `
    <nav class="cat-nav">${cats.map((c) => `<a href="#cat-${c.slug}">${esc(name(c.name))}</a>`).join('')}</nav>
    ${cats
      .map(
        (c) => `
      <section class="cat" id="cat-${c.slug}">
        <h2>${esc(name(c.name))}</h2>
        ${c.items
          .map((i) => {
            const qty = state.cart.get(i.id) || 0;
            return `
          <div class="item ${i.available ? '' : 'soldout'}">
            <div class="info">
              <div class="name">${esc(name(i.name))}</div>
              ${name(i.description) ? `<div class="desc">${esc(name(i.description))}</div>` : ''}
              <div class="price">${fmt(i.price_cents)}</div>
            </div>
            ${
              !i.available
                ? `<span class="chip">${esc(t('unavailable'))}</span>`
                : qty
                  ? `<div class="stepper"><button data-dec="${i.id}" aria-label="-">−</button><span class="qty">${qty}</span><button data-inc="${i.id}" aria-label="+">+</button></div>`
                  : `<div class="stepper"><button class="add" data-inc="${i.id}">${esc(t('add'))}</button></div>`
            }
          </div>`;
          })
          .join('')}
      </section>`
      )
      .join('')}`;
}

const STEPS = ['new', 'preparing', 'ready', 'delivered'];
function renderOrderCard(o) {
  const byId = itemsById();
  const step = STEPS.indexOf(o.kitchen_status);
  return `
    <article class="card order-card">
      <header>
        <strong>${esc(t('orderN', { n: o.number }))}</strong>
        <span class="chip chip-${o.kitchen_status}">${esc(t(`st_${o.kitchen_status}`))}</span>
      </header>
      <ul>${o.items.map((i) => `<li>${i.quantity} × ${esc(name(byId.get(i.menu_item_id)?.name) || '')}</li>`).join('')}</ul>
      <div class="muted">${fmt(o.total_cents)} · ${esc(t(o.payment_method))}${o.receipt_number ? ` · ${esc(t('receipt'))} ${esc(o.receipt_number)}` : ''}</div>
      ${o.kitchen_status === 'cancelled' ? '' : `<div class="progress">${STEPS.map((_, i) => `<span class="${i <= step ? 'on' : ''}"></span>`).join('')}</div>`}
    </article>`;
}

function renderOrders() {
  const list = [...state.orders.values()].sort((a, b) => b.id - a.id);
  if (!list.length) return `<p class="muted" style="padding:2rem 0;text-align:center">${esc(t('noOrders'))}</p>`;
  return list.map(renderOrderCard).join('');
}

function renderResult() {
  const o = state.orders.get(state.result.orderId);
  if (!o) return '';
  let icon, title, text;
  if (o.payment_status === 'paid') {
    icon = '✅';
    title = t('paidTitle');
    text = t('paidText', { n: o.number });
  } else if (o.payment_method === 'cash') {
    icon = '💶';
    title = t('cashTitle');
    text = t('cashText', { n: o.number });
  } else if (o.payment_status === 'cancelled') {
    icon = '⚠️';
    title = '';
    text = t('cancelledText');
  } else {
    icon = '⏳';
    title = t('sending');
    text = '';
  }
  return `
    <section class="result">
      <div class="icon">${icon}</div>
      ${title ? `<h1>${esc(title)}</h1>` : ''}
      ${text ? `<p>${esc(text)}</p>` : ''}
    </section>
    ${renderOrderCard(o)}
    <button class="btn btn-primary btn-block" id="newOrder">${esc(t('newOrder'))}</button>`;
}

function render() {
  renderChrome();
  const app = $('#app');
  if (!state.table) return;
  if (state.result) app.innerHTML = renderResult();
  else app.innerHTML = state.tab === 'menu' ? renderMenu() : renderOrders();
}

// ---------- Carrito ----------
function openCart() {
  const byId = itemsById();
  const { total } = cartTotal();
  const card = state.config.card;
  if (!card) state.payMethod = 'cash';
  const back = document.createElement('div');
  back.className = 'sheet-backdrop';
  back.innerHTML = `
    <div class="sheet" role="dialog" aria-modal="true">
      <h2>${esc(t('cart'))} <button class="close" aria-label="×">×</button></h2>
      ${
        state.cart.size
          ? [...state.cart]
              .map(([id, qty]) => {
                const i = byId.get(id);
                if (!i) return '';
                return `<div class="cart-line">
                  <span class="name">${esc(name(i.name))}<br><small class="muted">${fmt(i.price_cents)}</small></span>
                  <div class="stepper"><button data-dec="${id}">−</button><span class="qty">${qty}</span><button data-inc="${id}">+</button></div>
                </div>`;
              })
              .join('')
          : `<p class="muted">${esc(t('emptyCart'))}</p>`
      }
      <p><label>${esc(t('note'))}<br><textarea id="note" maxlength="300" placeholder="${esc(t('notePh'))}">${esc(storage.get(`note:${token}`, ''))}</textarea></label></p>
      <div class="total-row"><span>${esc(t('total'))}</span><span>${fmt(total)}</span></div>
      <strong>${esc(t('payWith'))}</strong>
      <div class="pay-options">
        ${card ? `<label><input type="radio" name="pay" value="card" ${state.payMethod === 'card' ? 'checked' : ''}><strong>💳 ${esc(t('card'))}</strong><small>${esc(t('cardHint'))}</small></label>` : ''}
        <label><input type="radio" name="pay" value="cash" ${state.payMethod === 'cash' ? 'checked' : ''}><strong>💶 ${esc(t('cash'))}</strong><small>${esc(t('cashHint'))}</small></label>
      </div>
      <button class="btn btn-primary btn-block" id="submitOrder" ${state.cart.size ? '' : 'disabled'}>
        ${esc(state.payMethod === 'cash' ? t('orderCash') : t('order'))} · ${fmt(total)}
      </button>
    </div>`;
  document.body.append(back);
  const close = () => back.remove();
  back.addEventListener('click', (e) => {
    if (e.target === back || e.target.closest('.close')) close();
  });
  back.addEventListener('input', (e) => {
    if (e.target.id === 'note') storage.set(`note:${token}`, e.target.value);
  });
  back.addEventListener('change', (e) => {
    if (e.target.name === 'pay') {
      state.payMethod = e.target.value;
      close();
      openCart();
    }
  });
  back.addEventListener('click', (e) => {
    const inc = e.target.closest('[data-inc]');
    const dec = e.target.closest('[data-dec]');
    if (inc || dec) {
      changeQty(Number((inc || dec).dataset.inc || (inc || dec).dataset.dec), inc ? 1 : -1);
      close();
      if (state.cart.size) openCart();
    }
  });
  $('#submitOrder', back).addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true;
    btn.textContent = t('sending');
    try {
      const res = await api(`/api/t/${encodeURIComponent(token)}/orders`, {
        method: 'POST',
        body: {
          items: [...state.cart].map(([id, quantity]) => ({ id, quantity })),
          method: state.payMethod,
          lang: state.lang,
          note: $('#note', back).value,
        },
      });
      rememberOrder(res.order.id);
      state.orders.set(res.order.id, res.order);
      state.cart.clear();
      saveCart();
      storage.remove(`note:${token}`);
      if (res.checkout_url) {
        location.href = res.checkout_url; // Stripe Checkout
        return;
      }
      close();
      state.result = { orderId: res.order.id };
      render();
    } catch (err) {
      toast(err.message || t('error'), 'error');
      btn.disabled = false;
      btn.textContent = t('order');
    }
  });
}

function changeQty(id, delta) {
  const q = (state.cart.get(id) || 0) + delta;
  if (q <= 0) state.cart.delete(id);
  else state.cart.set(id, Math.min(q, 50));
  saveCart();
  render();
}

// ---------- Eventos ----------
$('#app').addEventListener('click', (e) => {
  const inc = e.target.closest('[data-inc]');
  const dec = e.target.closest('[data-dec]');
  if (inc) changeQty(Number(inc.dataset.inc), 1);
  if (dec) changeQty(Number(dec.dataset.dec), -1);
  if (e.target.closest('#newOrder')) {
    state.result = null;
    state.tab = 'menu';
    render();
    scrollTo(0, 0);
  }
});
$('#tabMenu').addEventListener('click', () => {
  state.result = null;
  state.tab = 'menu';
  render();
});
$('#tabOrders').addEventListener('click', () => {
  state.result = null;
  state.tab = 'orders';
  render();
});
$('#cartBar').addEventListener('click', openCart);
$('#lang').addEventListener('change', (e) => {
  state.lang = e.target.value;
  storage.set('lang', state.lang);
  render();
});
$('#waiterBtn').addEventListener('click', async () => {
  try {
    const { status } = await api(`/api/t/${encodeURIComponent(token)}/call-waiter`, { method: 'POST' });
    state.waiter = status;
    toast(t('waiterCalled'), 'ok');
    render();
  } catch {
    toast(t('error'), 'error');
  }
});

// ---------- Arranque ----------
async function handleReturnFromStripe() {
  const params = new URLSearchParams(location.search);
  const paid = Number(params.get('paid'));
  const cancelled = Number(params.get('cancelled'));
  if (paid || cancelled) history.replaceState(null, '', location.pathname);
  if (cancelled) {
    toast(t('cancelledText'), 'warn');
    return;
  }
  if (!paid) return;
  state.result = { orderId: paid };
  // Stripe confirma por webhook, pero comprobamos también directamente (reintentos cortos).
  for (let i = 0; i < 5; i++) {
    try {
      const o = await api(`/api/t/${encodeURIComponent(token)}/orders/${paid}/verify`, { method: 'POST' });
      state.orders.set(o.id, o);
      render();
      if (o.payment_status !== 'awaiting_payment') break;
    } catch {}
    await new Promise((r) => setTimeout(r, 1500));
  }
}

async function init() {
  try {
    state.config = await api('/api/config');
    const data = await api(`/api/t/${encodeURIComponent(token)}`);
    state.table = data.table;
    state.menu = data.menu;
    document.title = `${state.config.restaurant} · ${t('table')} ${state.table.number}`;
  } catch {
    $('#app').innerHTML = `<p class="result">${esc(t('tableNotFound'))}</p>`;
    $('#bottom').classList.add('hidden');
    renderChrome();
    return;
  }
  await loadOrders().catch(() => {});
  render();
  handleReturnFromStripe();

  const socket = io({ auth: { tableToken: token } });
  socket.on('order', (o) => {
    if (!myOrderIds().some((x) => x.id === o.id)) return;
    const prev = state.orders.get(o.id);
    state.orders.set(o.id, o);
    if (prev && prev.kitchen_status !== o.kitchen_status) {
      if (o.kitchen_status === 'ready') vibrate();
      toast(`${t('orderN', { n: o.number })}: ${t(`st_${o.kitchen_status}`)}`, o.kitchen_status === 'ready' ? 'ok' : 'info');
    }
    render();
  });
  socket.on('waiter', ({ status }) => {
    state.waiter = status === 'done' ? null : status;
    if (status === 'dispatched') toast(t('waiterOnTheWay'), 'ok');
    render();
  });
  socket.on('menu', async () => {
    state.menu = (await api(`/api/t/${encodeURIComponent(token)}`)).menu;
    render();
  });
  socket.on('connect', () => loadOrders().then(render).catch(() => {}));
}

init();
