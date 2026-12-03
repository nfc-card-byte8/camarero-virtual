import { tx } from './db.js';

export const LANGS = ['es', 'en', 'de', 'fr', 'it'];
const KITCHEN_FLOW = {
  // estado actual -> estados a los que se puede pasar
  new: ['preparing'],
  preparing: ['ready'],
  ready: ['delivered'],
};

export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const now = () => new Date().toISOString();

export function businessDate(date = new Date(), timeZone = process.env.TIMEZONE || 'Europe/Madrid') {
  // en-CA formatea como YYYY-MM-DD
  return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(date);
}

/**
 * Lógica de negocio. `notify(event)` se llama cada vez que algo cambia, para
 * que la capa de tiempo real (Socket.IO) avise a Caja, Cocina, Camareros y Cliente.
 */
export function createService(db, { notify = () => {}, currency = process.env.CURRENCY || 'eur' } = {}) {
  const q = {
    tableByToken: db.prepare('SELECT * FROM tables WHERE token = ? AND active = 1'),
    tableById: db.prepare('SELECT * FROM tables WHERE id = ?'),
    tables: db.prepare('SELECT * FROM tables ORDER BY number'),
    categories: db.prepare('SELECT * FROM categories ORDER BY position'),
    items: db.prepare('SELECT * FROM menu_items ORDER BY category_id, position'),
    itemById: db.prepare('SELECT * FROM menu_items WHERE id = ?'),
    order: db.prepare(`SELECT o.*, t.number AS table_number FROM orders o JOIN tables t ON t.id = o.table_id WHERE o.id = ?`),
    orderBySession: db.prepare('SELECT id FROM orders WHERE stripe_session_id = ?'),
    orderItems: db.prepare('SELECT * FROM order_items WHERE order_id = ? ORDER BY id'),
    nextNumber: db.prepare('SELECT COALESCE(MAX(daily_number), 0) + 1 AS n FROM orders WHERE business_date = ?'),
    alert: db.prepare(`SELECT a.*, t.number AS table_number, o.daily_number AS order_number
                       FROM alerts a JOIN tables t ON t.id = a.table_id LEFT JOIN orders o ON o.id = a.order_id
                       WHERE a.id = ?`),
  };

  function hydrateOrder(row) {
    if (!row) return null;
    return { ...row, items: q.orderItems.all(row.id) };
  }

  function getOrder(id) {
    const order = hydrateOrder(q.order.get(id));
    if (!order) throw new HttpError(404, 'Pedido no encontrado');
    return order;
  }

  /** Lo que ve el cliente de su pedido (sin datos internos). */
  function publicOrder(o) {
    return {
      id: o.id,
      number: o.daily_number,
      table: o.table_number,
      payment_method: o.payment_method,
      payment_status: o.payment_status,
      kitchen_status: o.kitchen_status,
      total_cents: o.total_cents,
      currency: o.currency,
      receipt_number: o.receipt_number,
      created_at: o.created_at,
      paid_at: o.paid_at,
      items: o.items.map((i) => ({ menu_item_id: i.menu_item_id, quantity: i.quantity, unit_price_cents: i.unit_price_cents })),
    };
  }

  function emitOrder(order, message) {
    notify({ type: 'order', order, public: publicOrder(order), message });
  }

  function getAlert(id) {
    const a = q.alert.get(id);
    if (!a) throw new HttpError(404, 'Aviso no encontrado');
    return a;
  }

  function createAlert(type, tableId, orderId = null) {
    const { lastInsertRowid } = db
      .prepare('INSERT INTO alerts (type, table_id, order_id, created_at) VALUES (?, ?, ?, ?)')
      .run(type, tableId, orderId, now());
    return getAlert(Number(lastInsertRowid));
  }

  function alertMessage(a) {
    switch (a.type) {
      case 'call_waiter':
        return `MESA ${a.table_number} LLAMA AL CAMARERO`;
      case 'cash_payment':
        return `EFECTIVO MESA ${a.table_number} (pedido #${a.order_number})`;
      case 'food_ready':
        return `LISTO MESA ${a.table_number} (pedido #${a.order_number})`;
      default:
        return `Aviso mesa ${a.table_number}`;
    }
  }

  function emitAlert(alert, message = alertMessage(alert)) {
    notify({ type: 'alert', alert, message });
  }

  return {
    currency,

    getTableByToken(token) {
      const t = q.tableByToken.get(String(token || ''));
      if (!t) throw new HttpError(404, 'Mesa no encontrada');
      return t;
    },

    listTables() {
      return q.tables.all();
    },

    getMenu({ includeUnavailable = false } = {}) {
      const items = q.items.all().filter((i) => includeUnavailable || i.available);
      return q.categories.all().map((c) => ({
        id: c.id,
        slug: c.slug,
        name: JSON.parse(c.names),
        items: items
          .filter((i) => i.category_id === c.id)
          .map((i) => ({
            id: i.id,
            slug: i.slug,
            price_cents: i.price_cents,
            available: !!i.available,
            name: JSON.parse(i.names),
            description: JSON.parse(i.descriptions),
          })),
      }));
    },

    setItemAvailability(itemId, available) {
      const res = db.prepare('UPDATE menu_items SET available = ? WHERE id = ?').run(available ? 1 : 0, itemId);
      if (!res.changes) throw new HttpError(404, 'Producto no encontrado');
      notify({ type: 'menu' });
    },

    /**
     * Crea un pedido. Los precios se calculan siempre en el servidor.
     * Tarjeta: queda esperando a Stripe. Efectivo: se avisa a Caja y camarero.
     */
    createOrder({ token, items, method, lang = 'es', note = '' }) {
      const table = this.getTableByToken(token);
      if (!['card', 'cash'].includes(method)) throw new HttpError(400, 'Método de pago no válido');
      if (!Array.isArray(items) || items.length === 0) throw new HttpError(400, 'El pedido está vacío');
      if (items.length > 50) throw new HttpError(400, 'Demasiados productos');

      const merged = new Map();
      for (const { id, quantity } of items) {
        const qty = Number(quantity);
        if (!Number.isInteger(qty) || qty < 1 || qty > 50) throw new HttpError(400, 'Cantidad no válida');
        merged.set(Number(id), (merged.get(Number(id)) || 0) + qty);
      }
      const lines = [...merged].map(([id, quantity]) => {
        const item = q.itemById.get(id);
        if (!item) throw new HttpError(400, `Producto ${id} no existe`);
        if (!item.available) throw new HttpError(409, `${JSON.parse(item.names).es} no está disponible`);
        return { item, quantity };
      });
      const total = lines.reduce((s, l) => s + l.item.price_cents * l.quantity, 0);
      const safeLang = LANGS.includes(lang) ? lang : 'es';

      const orderId = tx(db, () => {
        const date = businessDate();
        const n = q.nextNumber.get(date).n;
        const { lastInsertRowid } = db
          .prepare(
            `INSERT INTO orders (table_id, business_date, daily_number, payment_method, total_cents, currency, lang, note, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .run(table.id, date, n, method, total, currency, safeLang, String(note || '').slice(0, 300) || null, now());
        const ins = db.prepare(
          'INSERT INTO order_items (order_id, menu_item_id, name, quantity, unit_price_cents) VALUES (?, ?, ?, ?, ?)'
        );
        for (const { item, quantity } of lines) {
          ins.run(lastInsertRowid, item.id, JSON.parse(item.names).es, quantity, item.price_cents);
        }
        return Number(lastInsertRowid);
      });

      const order = getOrder(orderId);
      if (method === 'cash') {
        emitOrder(order, `Pedido #${order.daily_number} mesa ${order.table_number}: pago en EFECTIVO pendiente`);
        emitAlert(createAlert('cash_payment', table.id, order.id));
      } else {
        emitOrder(order);
      }
      return order;
    },

    attachStripeSession(orderId, sessionId) {
      db.prepare('UPDATE orders SET stripe_session_id = ? WHERE id = ?').run(sessionId, orderId);
    },

    findOrderIdByStripeSession(sessionId) {
      return q.orderBySession.get(sessionId)?.id ?? null;
    },

    /**
     * Marca un pedido como pagado y dispara las 3 acciones:
     * 1) Caja recibe pedido + mesa + comprobante, 2) la comanda entra en Cocina,
     * 3) el cliente ve la confirmación y el botón de llamar al camarero.
     * Es idempotente (Stripe puede avisar varias veces).
     */
    markPaid(orderId, { by, paymentIntent = null } = {}) {
      const changed = tx(db, () => {
        const o = q.order.get(orderId);
        if (!o) throw new HttpError(404, 'Pedido no encontrado');
        if (o.payment_status === 'paid') return false;
        if (o.payment_status === 'cancelled') throw new HttpError(409, 'El pedido está cancelado');
        const receipt = `R-${o.business_date.replaceAll('-', '')}-${String(o.daily_number).padStart(4, '0')}`;
        db.prepare(
          `UPDATE orders SET payment_status = 'paid', kitchen_status = 'new', paid_at = ?, receipt_number = ?,
                  confirmed_by = ?, stripe_payment_intent = COALESCE(?, stripe_payment_intent) WHERE id = ?`
        ).run(now(), receipt, by, paymentIntent, orderId);
        // Cierra el aviso de efectivo si lo había.
        db.prepare(`UPDATE alerts SET status = 'done', done_at = ? WHERE order_id = ? AND type = 'cash_payment' AND status != 'done'`).run(
          now(),
          orderId
        );
        return true;
      });
      const order = getOrder(orderId);
      if (changed) {
        const how = order.payment_method === 'cash' ? 'efectivo (confirmado por Caja)' : 'tarjeta (Stripe)';
        emitOrder(order, `PAGADO pedido #${order.daily_number} mesa ${order.table_number} — ${how} — ${order.receipt_number}`);
        notify({ type: 'alerts-changed' });
      }
      return order;
    },

    cancelOrder(orderId, reason = 'caja') {
      const o = getOrder(orderId);
      if (o.payment_status === 'paid') throw new HttpError(409, 'No se puede cancelar un pedido ya pagado');
      if (o.payment_status === 'cancelled') return o;
      db.prepare(`UPDATE orders SET payment_status = 'cancelled', kitchen_status = 'cancelled', cancelled_at = ? WHERE id = ?`).run(
        now(),
        orderId
      );
      db.prepare(`UPDATE alerts SET status = 'done', done_at = ? WHERE order_id = ? AND status != 'done'`).run(now(), orderId);
      const order = getOrder(orderId);
      emitOrder(order, reason === 'stripe' ? null : `Pedido #${order.daily_number} mesa ${order.table_number} cancelado`);
      notify({ type: 'alerts-changed' });
      return order;
    },

    /** Cocina: new -> preparing -> ready. Caja/camarero: ready -> delivered. */
    setKitchenStatus(orderId, status) {
      const o = getOrder(orderId);
      const allowed = KITCHEN_FLOW[o.kitchen_status] || [];
      if (!allowed.includes(status)) {
        throw new HttpError(409, `No se puede pasar de "${o.kitchen_status}" a "${status}"`);
      }
      const col = { preparing: 'accepted_at', ready: 'ready_at', delivered: 'delivered_at' }[status];
      db.prepare(`UPDATE orders SET kitchen_status = ?, ${col} = ? WHERE id = ?`).run(status, now(), orderId);
      const order = getOrder(orderId);

      if (status === 'ready') {
        emitOrder(order);
        emitAlert(createAlert('food_ready', order.table_id, order.id));
      } else if (status === 'delivered') {
        db.prepare(`UPDATE alerts SET status = 'done', done_at = ? WHERE order_id = ? AND type = 'food_ready' AND status != 'done'`).run(
          now(),
          orderId
        );
        emitOrder(order);
        notify({ type: 'alerts-changed' });
      } else {
        emitOrder(order);
      }
      return order;
    },

    callWaiter(token) {
      const table = this.getTableByToken(token);
      // Evita duplicados: si ya hay una llamada abierta de esta mesa, se reutiliza.
      const open = db
        .prepare(`SELECT id FROM alerts WHERE table_id = ? AND type = 'call_waiter' AND status != 'done'`)
        .get(table.id);
      const alert = open ? getAlert(open.id) : createAlert('call_waiter', table.id);
      emitAlert(alert);
      return alert;
    },

    /** Caja manda al camarero a la mesa. */
    dispatchAlert(alertId) {
      const a = getAlert(alertId);
      if (a.status === 'done') throw new HttpError(409, 'El aviso ya está cerrado');
      db.prepare(`UPDATE alerts SET status = 'dispatched', dispatched_at = ? WHERE id = ?`).run(now(), alertId);
      const alert = getAlert(alertId);
      const what = { call_waiter: 'ATENDER', cash_payment: 'COBRAR EFECTIVO', food_ready: 'ENTREGAR COMIDA' }[a.type];
      emitAlert(alert, `CAJA: camarero a MESA ${alert.table_number} — ${what}`);
      return alert;
    },

    /** El camarero (o Caja) cierra el aviso. Para "food_ready" marca el pedido como entregado. */
    completeAlert(alertId) {
      const a = getAlert(alertId);
      if (a.type === 'cash_payment') {
        throw new HttpError(409, 'El cobro en efectivo lo confirma Caja desde el pedido');
      }
      if (a.status === 'done') return a;
      db.prepare(`UPDATE alerts SET status = 'done', done_at = ? WHERE id = ?`).run(now(), alertId);
      if (a.type === 'food_ready' && a.order_id) {
        const o = getOrder(a.order_id);
        if (o.kitchen_status === 'ready') this.setKitchenStatus(o.id, 'delivered');
      }
      const alert = getAlert(alertId);
      emitAlert(alert, null);
      return alert;
    },

    getOrder,
    publicOrder,

    listOrders({ date = businessDate(), ids } = {}) {
      let rows;
      if (ids) {
        if (ids.length === 0) return [];
        rows = db
          .prepare(
            `SELECT o.*, t.number AS table_number FROM orders o JOIN tables t ON t.id = o.table_id
             WHERE o.id IN (${ids.map(() => '?').join(',')}) ORDER BY o.id`
          )
          .all(...ids);
      } else {
        rows = db
          .prepare(
            `SELECT o.*, t.number AS table_number FROM orders o JOIN tables t ON t.id = o.table_id
             WHERE o.business_date = ? ORDER BY o.daily_number`
          )
          .all(date);
      }
      return rows.map(hydrateOrder);
    },

    /** Comandas para la pantalla de cocina, por orden de llegada (hora de pago). */
    kitchenQueue() {
      return db
        .prepare(
          `SELECT o.*, t.number AS table_number FROM orders o JOIN tables t ON t.id = o.table_id
           WHERE o.kitchen_status IN ('new','preparing','ready') ORDER BY o.paid_at, o.id`
        )
        .all()
        .map(hydrateOrder);
    },

    openAlerts() {
      return db
        .prepare(
          `SELECT a.*, t.number AS table_number, o.daily_number AS order_number
           FROM alerts a JOIN tables t ON t.id = a.table_id LEFT JOIN orders o ON o.id = a.order_id
           WHERE a.status != 'done' ORDER BY a.created_at, a.id`
        )
        .all()
        .map((a) => ({ ...a, message: alertMessage(a) }));
    },

    /** Reporte diario para Caja. */
    dailyReport(date = businessDate()) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new HttpError(400, 'Fecha no válida');
      const orders = this.listOrders({ date });
      const paid = orders.filter((o) => o.payment_status === 'paid');
      const sum = (arr) => arr.reduce((s, o) => s + o.total_cents, 0);
      const byMethod = {
        card: { count: 0, total_cents: 0 },
        cash: { count: 0, total_cents: 0 },
      };
      for (const o of paid) {
        byMethod[o.payment_method].count++;
        byMethod[o.payment_method].total_cents += o.total_cents;
      }
      const products = new Map();
      for (const o of paid) {
        for (const i of o.items) {
          const p = products.get(i.menu_item_id) || { name: i.name, quantity: 0, total_cents: 0 };
          p.quantity += i.quantity;
          p.total_cents += i.quantity * i.unit_price_cents;
          products.set(i.menu_item_id, p);
        }
      }
      const tables = new Map();
      for (const o of paid) {
        const t = tables.get(o.table_number) || { table: o.table_number, orders: 0, total_cents: 0 };
        t.orders++;
        t.total_cents += o.total_cents;
        tables.set(o.table_number, t);
      }
      const hours = new Map();
      const hourFmt = new Intl.DateTimeFormat('es-ES', { timeZone: process.env.TIMEZONE || 'Europe/Madrid', hour: '2-digit', hourCycle: 'h23' });
      for (const o of paid) {
        const h = hourFmt.format(new Date(o.paid_at));
        const e = hours.get(h) || { hour: h, orders: 0, total_cents: 0 };
        e.orders++;
        e.total_cents += o.total_cents;
        hours.set(h, e);
      }
      const prepTimes = paid
        .filter((o) => o.accepted_at && o.ready_at)
        .map((o) => (new Date(o.ready_at) - new Date(o.paid_at)) / 60000);
      return {
        date,
        currency,
        totals: {
          orders_paid: paid.length,
          revenue_cents: sum(paid),
          average_ticket_cents: paid.length ? Math.round(sum(paid) / paid.length) : 0,
          orders_cancelled: orders.filter((o) => o.payment_status === 'cancelled').length,
          orders_unpaid: orders.filter((o) => o.payment_status === 'awaiting_payment').length,
          average_kitchen_minutes: prepTimes.length ? Math.round((prepTimes.reduce((a, b) => a + b, 0) / prepTimes.length) * 10) / 10 : null,
        },
        by_method: byMethod,
        products: [...products.values()].sort((a, b) => b.quantity - a.quantity),
        tables: [...tables.values()].sort((a, b) => a.table - b.table),
        hours: [...hours.values()].sort((a, b) => a.hour.localeCompare(b.hour)),
        orders,
      };
    },
  };
}
