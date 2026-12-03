import Stripe from 'stripe';

/**
 * Pasarela de pago. Con STRIPE_SECRET_KEY usa Stripe Checkout (modo test con sk_test_...).
 * Sin clave funciona en "modo demo": una página simulada de pago para probar el flujo completo.
 */
export function createPayments(env = process.env) {
  const key = env.STRIPE_SECRET_KEY;
  const stripe = key ? new Stripe(key) : null;

  return {
    stripe: !!stripe,
    // Sin Stripe: en desarrollo hay pago simulado. En producción solo si DEMO_PAYMENTS=true
    // (para probar el sistema publicado); si no, solo se acepta efectivo.
    demo: !stripe && (env.NODE_ENV !== 'production' || env.DEMO_PAYMENTS === 'true'),
    get cardAvailable() {
      return this.stripe || this.demo;
    },

    async createCheckout({ order, table, lang, baseUrl }) {
      const back = `${baseUrl}/m/${encodeURIComponent(table.token)}`;
      if (!stripe) {
        if (env.NODE_ENV === 'production' && env.DEMO_PAYMENTS !== 'true') throw new Error('Stripe no configurado');
        return { id: null, url: `${baseUrl}/pago-demo.html?order=${order.id}&t=${encodeURIComponent(table.token)}` };
      }
      const session = await stripe.checkout.sessions.create({
        mode: 'payment',
        locale: lang,
        line_items: order.items.map((i) => ({
          quantity: i.quantity,
          price_data: {
            currency: order.currency,
            unit_amount: i.unit_price_cents,
            product_data: { name: i.display_name || i.name },
          },
        })),
        client_reference_id: String(order.id),
        metadata: { order_id: String(order.id), table: String(table.number) },
        payment_intent_data: { metadata: { order_id: String(order.id), table: String(table.number) } },
        expires_at: Math.floor(Date.now() / 1000) + 30 * 60,
        success_url: `${back}?paid=${order.id}&session_id={CHECKOUT_SESSION_ID}`,
        cancel_url: `${back}?cancelled=${order.id}`,
      });
      return { id: session.id, url: session.url };
    },

    /** Consulta a Stripe si la sesión está pagada (lo usa la vuelta del cliente). */
    async retrieveSession(sessionId) {
      if (!stripe) return null;
      return stripe.checkout.sessions.retrieve(sessionId);
    },

    constructWebhookEvent(rawBody, signature) {
      if (!stripe) throw new Error('Stripe no configurado');
      if (!env.STRIPE_WEBHOOK_SECRET) throw new Error('Falta STRIPE_WEBHOOK_SECRET');
      return stripe.webhooks.constructEvent(rawBody, signature, env.STRIPE_WEBHOOK_SECRET);
    },
  };
}
