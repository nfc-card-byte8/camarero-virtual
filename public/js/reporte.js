import { $, esc, money, time, api, staffLogin, staffLogoutOn401, KITCHEN_LABEL, PAYMENT_LABEL, METHOD_LABEL } from './common.js';

const fail = staffLogoutOn401('caja');
let token;
let date = new URLSearchParams(location.search).get('date') || '';

staffLogin('caja', 'Reporte diario · Caja', (t) => {
  token = t;
  load();
});

async function load() {
  try {
    const r = await api(`/api/staff/report${date ? `?date=${encodeURIComponent(date)}` : ''}`, { token });
    date = r.date;
    render(r);
  } catch (err) {
    fail(err);
  }
}

function render(r) {
  const m = (c) => money(c, r.currency);
  const tot = r.totals;
  const maxHour = Math.max(1, ...r.hours.map((h) => h.total_cents));
  $('#app').innerHTML = `
    <div class="print-page">
      <div class="no-print filters" style="justify-content:space-between">
        <label>Fecha <input type="date" id="date" value="${esc(r.date)}"></label>
        <button class="btn btn-primary" id="print">Imprimir</button>
      </div>
      <h1>Reporte diario · ${new Date(`${r.date}T12:00:00`).toLocaleDateString('es-ES', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })}</h1>
      <p class="muted">Generado ${new Date().toLocaleString('es-ES')}</p>

      <div class="kpis">
        <div class="card kpi"><div class="v">${m(tot.revenue_cents)}</div><div class="l">Total cobrado</div></div>
        <div class="card kpi"><div class="v">${tot.orders_paid}</div><div class="l">Pedidos pagados</div></div>
        <div class="card kpi"><div class="v">${m(tot.average_ticket_cents)}</div><div class="l">Ticket medio</div></div>
        <div class="card kpi"><div class="v">${tot.average_kitchen_minutes ?? '—'}${tot.average_kitchen_minutes != null ? ' min' : ''}</div><div class="l">Tiempo medio pago → listo</div></div>
      </div>

      <h2>Por forma de pago</h2>
      <table class="list"><thead><tr><th>Forma</th><th class="num">Pedidos</th><th class="num">Importe</th></tr></thead><tbody>
        <tr><td>Tarjeta (Stripe)</td><td class="num">${r.by_method.card.count}</td><td class="num">${m(r.by_method.card.total_cents)}</td></tr>
        <tr><td>Efectivo</td><td class="num">${r.by_method.cash.count}</td><td class="num">${m(r.by_method.cash.total_cents)}</td></tr>
        <tr><th>Total</th><th class="num">${tot.orders_paid}</th><th class="num">${m(tot.revenue_cents)}</th></tr>
      </tbody></table>
      <p class="muted">Cancelados: ${tot.orders_cancelled} · Sin pagar: ${tot.orders_unpaid}</p>

      <h2>Productos vendidos</h2>
      <table class="list"><thead><tr><th>Producto</th><th class="num">Uds.</th><th class="num">Importe</th></tr></thead><tbody>
        ${r.products.map((p) => `<tr><td>${esc(p.name)}</td><td class="num">${p.quantity}</td><td class="num">${m(p.total_cents)}</td></tr>`).join('') || '<tr><td colspan="3" class="muted">—</td></tr>'}
      </tbody></table>

      <h2 style="margin-top:1rem">Por hora</h2>
      <table class="list"><thead><tr><th>Hora</th><th class="num">Pedidos</th><th class="num">Importe</th><th style="width:40%"></th></tr></thead><tbody>
        ${r.hours
          .map(
            (h) => `<tr><td>${h.hour}:00</td><td class="num">${h.orders}</td><td class="num">${m(h.total_cents)}</td>
            <td><div style="height:10px;border-radius:5px;background:var(--primary);width:${Math.round((h.total_cents / maxHour) * 100)}%"></div></td></tr>`
          )
          .join('') || '<tr><td colspan="4" class="muted">—</td></tr>'}
      </tbody></table>

      <h2 style="margin-top:1rem">Por mesa</h2>
      <table class="list"><thead><tr><th>Mesa</th><th class="num">Pedidos</th><th class="num">Importe</th></tr></thead><tbody>
        ${r.tables.map((t) => `<tr><td>${t.table}</td><td class="num">${t.orders}</td><td class="num">${m(t.total_cents)}</td></tr>`).join('') || '<tr><td colspan="3" class="muted">—</td></tr>'}
      </tbody></table>

      <h2 style="margin-top:1rem">Detalle de pedidos</h2>
      <div class="table-wrap"><table class="list"><thead><tr><th>#</th><th>Hora</th><th>Mesa</th><th>Comprobante</th><th>Forma</th><th>Estado</th><th class="num">Total</th></tr></thead><tbody>
        ${r.orders
          .map(
            (o) => `<tr><td>${o.daily_number}</td><td>${time(o.created_at)}</td><td>${o.table_number}</td><td>${esc(o.receipt_number || '—')}</td>
            <td>${METHOD_LABEL[o.payment_method]}</td><td>${PAYMENT_LABEL[o.payment_status]} · ${KITCHEN_LABEL[o.kitchen_status]}</td><td class="num">${m(o.total_cents)}</td></tr>`
          )
          .join('') || '<tr><td colspan="7" class="muted">—</td></tr>'}
      </tbody></table></div>
    </div>`;
  $('#print').onclick = () => print();
  $('#date').onchange = (e) => {
    date = e.target.value;
    history.replaceState(null, '', `?date=${date}`);
    load();
  };
}
