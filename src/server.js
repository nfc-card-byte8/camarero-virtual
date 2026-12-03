import express from 'express';
import { createServer } from 'node:http';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Server as SocketServer } from 'socket.io';
import { openDb } from './db.js';
import { createService, HttpError, LANGS, businessDate } from './service.js';
import { createAuth } from './auth.js';
import { createPayments } from './payments.js';

const PUBLIC_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'public');

export function createApp({ env = process.env, db = openDb(env.DB_FILE) } = {}) {
  const app = express();
  const http = createServer(app);
  const io = new SocketServer(http);
  const auth = createAuth(env);
  const payments = createPayments(env);

  // ---------- Tiempo real ----------
  const service = createService(db, {
    currency: (env.CURRENCY || 'eur').toLowerCase(),
    notify(ev) {
      if (ev.type === 'order') {
        io.to('staff').emit('order', { order: ev.order, message: ev.message || null });
        io.to(`table:${ev.order.table_id}`).emit('order', ev.public);
      } else if (ev.type === 'alert') {
        io.to('staff').emit('alert', { alert: ev.alert, message: ev.message || null });
        if (ev.alert.type === 'call_waiter') {
          io.to(`table:${ev.alert.table_id}`).emit('waiter', { status: ev.alert.status });
        }
      } else if (ev.type === 'alerts-changed') {
        io.to('staff').emit('refresh', {});
      } else if (ev.type === 'menu') {
        io.emit('menu', {});
      }
    },
  });

  io.use((socket, next) => {
    const { staffToken, tableToken } = socket.handshake.auth || {};
    if (staffToken) {
      const role = auth.verify(staffToken);
      if (!role) return next(new Error('unauthorized'));
      socket.data.role = role;
      return next();
    }
    if (tableToken) {
      try {
        socket.data.tableId = service.getTableByToken(tableToken).id;
        return next();
      } catch {
        return next(new Error('unknown table'));
      }
    }
    next(new Error('unauthorized'));
  });
  io.on('connection', (socket) => {
    if (socket.data.role) {
      socket.join('staff');
      socket.join(`role:${socket.data.role}`);
    } else {
      socket.join(`table:${socket.data.tableId}`);
    }
  });

  // ---------- Utilidades ----------
  const wrap = (fn) => async (req, res, next) => {
    try {
      const out = await fn(req, res);
      if (out !== undefined && !res.headersSent) res.json(out);
    } catch (err) {
      next(err);
    }
  };
  // RENDER_EXTERNAL_URL lo pone Render automáticamente con la URL pública del servicio.
  const baseUrl = (req) => (env.PUBLIC_URL || env.RENDER_EXTERNAL_URL || `${req.protocol}://${req.get('host')}`).replace(/\/$/, '');
  const requireRole =
    (...roles) =>
    (req, _res, next) => {
      const token = (req.get('authorization') || '').replace(/^Bearer /, '');
      const role = auth.verify(token);
      if (!role) return next(new HttpError(401, 'Sesión no válida'));
      if (roles.length && !roles.includes(role)) return next(new HttpError(403, 'Sin permiso'));
      req.role = role;
      next();
    };
  const orderOfTable = (token, id) => {
    const table = service.getTableByToken(token);
    const order = service.getOrder(Number(id));
    if (order.table_id !== table.id) throw new HttpError(404, 'Pedido no encontrado');
    return { table, order };
  };

  if (env.TRUST_PROXY) app.set('trust proxy', env.TRUST_PROXY);

  // ---------- Webhook de Stripe (necesita el cuerpo sin parsear) ----------
  app.post(
    '/api/stripe/webhook',
    express.raw({ type: 'application/json' }),
    wrap(async (req) => {
      let event;
      try {
        event = payments.constructWebhookEvent(req.body, req.get('stripe-signature'));
      } catch (err) {
        throw new HttpError(400, `Webhook no válido: ${err.message}`);
      }
      const session = event.data.object;
      const orderId = Number(session.metadata?.order_id) || service.findOrderIdByStripeSession(session.id);
      if (orderId) {
        if (
          ['checkout.session.completed', 'checkout.session.async_payment_succeeded'].includes(event.type) &&
          session.payment_status === 'paid'
        ) {
          service.markPaid(orderId, { by: 'stripe', paymentIntent: session.payment_intent });
        } else if (['checkout.session.expired', 'checkout.session.async_payment_failed'].includes(event.type)) {
          const o = service.getOrder(orderId);
          if (o.payment_status === 'awaiting_payment') service.cancelOrder(orderId, 'stripe');
        }
      }
      return { received: true };
    })
  );

  app.use(express.json({ limit: '100kb' }));

  // ---------- API pública (cliente en la mesa) ----------
  app.get('/api/config', (_req, res) =>
    res.json({
      currency: service.currency,
      langs: LANGS,
      card: payments.cardAvailable,
      demo_payments: payments.demo,
      restaurant: env.RESTAURANT_NAME || 'Camarero Virtual',
    })
  );

  app.get(
    '/api/t/:token',
    wrap((req) => {
      const table = service.getTableByToken(req.params.token);
      return { table: { number: table.number }, menu: service.getMenu() };
    })
  );

  app.post(
    '/api/t/:token/orders',
    wrap(async (req) => {
      const { items, method, lang, note } = req.body || {};
      if (method === 'card' && !payments.cardAvailable) throw new HttpError(400, 'Pago con tarjeta no disponible');
      const table = service.getTableByToken(req.params.token);
      const order = service.createOrder({ token: req.params.token, items, method, lang, note });
      if (method === 'cash') return { order: service.publicOrder(order) };

      // Nombres del producto en el idioma del cliente para la página de Stripe.
      const names = new Map(service.getMenu({ includeUnavailable: true }).flatMap((c) => c.items).map((i) => [i.id, i.name]));
      order.items = order.items.map((i) => ({ ...i, display_name: names.get(i.menu_item_id)?.[order.lang] || i.name }));
      try {
        const checkout = await payments.createCheckout({ order, table, lang: order.lang, baseUrl: baseUrl(req) });
        if (checkout.id) service.attachStripeSession(order.id, checkout.id);
        return { order: service.publicOrder(order), checkout_url: checkout.url };
      } catch (err) {
        service.cancelOrder(order.id, 'stripe');
        console.error('Error creando el pago en Stripe:', err.message);
        throw new HttpError(502, 'No se pudo iniciar el pago');
      }
    })
  );

  app.get(
    '/api/t/:token/orders',
    wrap((req) => {
      const table = service.getTableByToken(req.params.token);
      const ids = String(req.query.ids || '')
        .split(',')
        .map(Number)
        .filter((n) => Number.isInteger(n) && n > 0)
        .slice(0, 100);
      return service
        .listOrders({ ids })
        .filter((o) => o.table_id === table.id)
        .map(service.publicOrder);
    })
  );

  // Vuelta desde Stripe: se verifica el pago directamente con Stripe (por si el webhook tarda o no está configurado).
  app.post(
    '/api/t/:token/orders/:id/verify',
    wrap(async (req) => {
      const { order } = orderOfTable(req.params.token, req.params.id);
      if (order.payment_status === 'awaiting_payment' && order.stripe_session_id && payments.stripe) {
        const session = await payments.retrieveSession(order.stripe_session_id);
        if (session?.payment_status === 'paid' && session.metadata?.order_id === String(order.id)) {
          return service.publicOrder(service.markPaid(order.id, { by: 'stripe', paymentIntent: session.payment_intent }));
        }
      }
      return service.publicOrder(service.getOrder(order.id));
    })
  );

  // Pago simulado (solo sin Stripe y fuera de producción).
  app.post(
    '/api/t/:token/orders/:id/demo-pay',
    wrap((req) => {
      if (!payments.demo) throw new HttpError(404, 'No disponible');
      const { order } = orderOfTable(req.params.token, req.params.id);
      if (order.payment_method !== 'card') throw new HttpError(400, 'Solo pedidos con tarjeta');
      return service.publicOrder(service.markPaid(order.id, { by: 'stripe' }));
    })
  );

  app.post(
    '/api/t/:token/call-waiter',
    wrap((req) => {
      const alert = service.callWaiter(req.params.token);
      return { status: alert.status };
    })
  );

  // ---------- API del personal ----------
  app.post(
    '/api/staff/login',
    wrap((req) => {
      const { role, pin } = req.body || {};
      return { token: auth.login(role, pin), role };
    })
  );

  app.get(
    '/api/staff/state',
    requireRole(),
    wrap((req) => ({
      role: req.role,
      date: businessDate(),
      orders: req.role === 'cocina' ? [] : service.listOrders(),
      kitchen: service.kitchenQueue(),
      alerts: req.role === 'cocina' ? [] : service.openAlerts(),
    }))
  );

  app.post(
    '/api/staff/orders/:id/confirm-cash',
    requireRole('caja'),
    wrap((req) => {
      const o = service.getOrder(Number(req.params.id));
      if (o.payment_method !== 'cash') throw new HttpError(400, 'Este pedido no es en efectivo');
      return service.markPaid(o.id, { by: 'caja' });
    })
  );

  app.post(
    '/api/staff/orders/:id/cancel',
    requireRole('caja'),
    wrap((req) => service.cancelOrder(Number(req.params.id)))
  );

  app.post(
    '/api/staff/orders/:id/status',
    requireRole(),
    wrap((req) => {
      const status = req.body?.status;
      const allowed = { caja: ['preparing', 'ready', 'delivered'], cocina: ['preparing', 'ready'], camarero: ['delivered'] }[req.role];
      if (!allowed.includes(status)) throw new HttpError(403, 'Sin permiso para ese cambio');
      return service.setKitchenStatus(Number(req.params.id), status);
    })
  );

  app.post(
    '/api/staff/alerts/:id/dispatch',
    requireRole('caja'),
    wrap((req) => service.dispatchAlert(Number(req.params.id)))
  );

  app.post(
    '/api/staff/alerts/:id/done',
    requireRole('caja', 'camarero'),
    wrap((req) => service.completeAlert(Number(req.params.id)))
  );

  app.get(
    '/api/staff/orders/:id',
    requireRole('caja'),
    wrap((req) => service.getOrder(Number(req.params.id)))
  );

  app.get(
    '/api/staff/report',
    requireRole('caja'),
    wrap((req) => service.dailyReport(req.query.date ? String(req.query.date) : undefined))
  );

  app.get(
    '/api/staff/tables',
    requireRole('caja'),
    wrap((req) => service.listTables().map((t) => ({ number: t.number, url: `${baseUrl(req)}/m/${t.token}` })))
  );

  app.get(
    '/api/staff/menu',
    requireRole('caja'),
    wrap(() => service.getMenu({ includeUnavailable: true }))
  );

  app.patch(
    '/api/staff/menu/:id',
    requireRole('caja'),
    wrap((req) => {
      service.setItemAvailability(Number(req.params.id), !!req.body?.available);
      return { ok: true };
    })
  );

  // ---------- Páginas ----------
  app.get('/healthz', (_req, res) => res.json({ ok: true }));
  app.get('/m/:token', (_req, res) => res.sendFile(resolve(PUBLIC_DIR, 'cliente.html')));
  app.get('/caja', (_req, res) => res.sendFile(resolve(PUBLIC_DIR, 'caja.html')));
  app.get('/caja/reporte', (_req, res) => res.sendFile(resolve(PUBLIC_DIR, 'reporte.html')));
  app.get('/caja/recibo/:id', (_req, res) => res.sendFile(resolve(PUBLIC_DIR, 'recibo.html')));
  app.get('/cocina', (_req, res) => res.sendFile(resolve(PUBLIC_DIR, 'cocina.html')));
  app.get('/camarero', (_req, res) => res.sendFile(resolve(PUBLIC_DIR, 'camarero.html')));
  app.use(express.static(PUBLIC_DIR, { index: 'index.html' }));

  app.use('/api', (_req, _res, next) => next(new HttpError(404, 'No encontrado')));
  app.use((err, _req, res, _next) => {
    const status = err.status || (err.type === 'entity.parse.failed' ? 400 : 500);
    if (status >= 500 && !(err instanceof HttpError)) console.error(err);
    res.status(status).json({ error: status >= 500 && !(err instanceof HttpError) ? 'Error interno' : err.message });
  });

  return { app, http, io, db, service, auth, payments };
}

// Arranque directo: `npm start`
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { http, auth, payments, service } = createApp();
  const port = Number(process.env.PORT || 3000);
  http.listen(port, () => {
    const base = process.env.PUBLIC_URL || process.env.RENDER_EXTERNAL_URL || `http://localhost:${port}`;
    console.log(`\nCamarero Virtual escuchando en ${base}`);
    console.log(`  Caja:      ${base}/caja`);
    console.log(`  Cocina:    ${base}/cocina`);
    console.log(`  Camarero:  ${base}/camarero`);
    console.log(`  Mesa 1:    ${base}/m/${service.listTables()[0]?.token}`);
    if (auth.usingDevPins) console.log('  ⚠ PINs de desarrollo: caja 1111, cocina 2222, camarero 3333');
    if (payments.demo && process.env.NODE_ENV === 'production') console.log('  ⚠ DEMO_PAYMENTS=true: el pago con tarjeta es SIMULADO. Quítalo y pon STRIPE_SECRET_KEY para cobrar de verdad');
    else if (payments.demo) console.log('  ⚠ Sin STRIPE_SECRET_KEY: pago con tarjeta en MODO DEMO (simulado)');
    else if (!payments.stripe) console.log('  ⚠ Sin STRIPE_SECRET_KEY: solo pago en efectivo');
  });
}
