# Camarero Virtual

Sistema fullstack para pedir y pagar desde la mesa con una tarjeta NFC, con pantallas en tiempo real para **Caja**, **Cocina** y **Camarero**.

## Qué hace

**Cliente (móvil, desde la tarjeta NFC de la mesa)**
- Cada mesa tiene su propia URL (`/m/<código>`), que se graba en la tarjeta NFC. El cliente acerca el móvil y se abre la carta de esa mesa.
- Carta en español, inglés, alemán, francés e italiano. Se abre en el idioma del móvil y se puede cambiar con el selector.
- Va añadiendo productos al pedido, puede dejar una nota para cocina y elige cómo pagar:
  - **Tarjeta**: pasa a Stripe Checkout. Al volver pagado ve la confirmación.
  - **Efectivo**: Caja y camarero reciben el aviso **EFECTIVO MESA X**. El camarero cobra, Caja confirma, y entonces el pedido entra en cocina.
- Cuando el pago está confirmado se disparan las 3 acciones:
  1. **Caja** recibe el pedido completo, la mesa y el comprobante (`R-AAAAMMDD-####`), con mensaje de confirmación.
  2. **Cocina** recibe la comanda en pantalla: mesa, hora y productos.
  3. El **cliente** ve la confirmación y el botón **Llamar al camarero**, que avisa a Caja y al camarero.
- Puede hacer más pedidos; cada uno es independiente y entra en cocina por orden de llegada. En "Mis pedidos" ve el estado en directo (en cocina, en preparación, listo, entregado).

**Caja** (`/caja`)
- Ve los cobros del día (tarjeta y efectivo), confirma los cobros en efectivo y cancela pedidos sin pagar.
- Recibe los avisos (efectivo, llamada de mesa, **LISTO MESA X**) y con **Enviar camarero** manda al camarero a la mesa.
- Controla la cocina (puede aceptar, marcar listo o entregado cualquier pedido).
- Imprime el recibo de cada pedido y el **reporte diario** (`/caja/reporte`): total cobrado, por forma de pago, productos vendidos, por hora, por mesa y detalle.
- Pestaña **Mesas / NFC** con la URL que hay que grabar en cada tarjeta, y pestaña **Carta** para marcar productos como agotados.

**Cocina** (`/cocina`), pensada para una pantalla grande
- Columnas Nuevas / En preparación / Listas, por orden de llegada, con aviso sonoro al entrar una comanda.
- **Aceptar y preparar** y después **Pedido listo**, que avisa a Caja con **LISTO MESA X**. Las comandas con más de 20 minutos se marcan en rojo.

**Camarero** (`/camarero`), pensado para el móvil
- Recibe los avisos de mesa (llamadas, cobros en efectivo, comida lista) con sonido y vibración. Los que le asigna Caja salen arriba y resaltados.
- Marca **Atendido** o **Entregado** al terminar.

## Flujo

```
Cliente ──pide──▶ Tarjeta ──Stripe──▶ PAGADO ─┬─▶ Caja: pedido + mesa + comprobante
                 Efectivo ──▶ aviso EFECTIVO   ├─▶ Cocina: comanda (Nueva)
                   (camarero cobra,            └─▶ Cliente: confirmación + "Llamar al camarero"
                    Caja confirma) ──▶ PAGADO
Cocina: Nueva ─Aceptar─▶ En preparación ─Listo─▶ aviso "LISTO MESA X" a Caja
Caja: Enviar camarero ─▶ Camarero entrega ─▶ Entregado (el cliente lo ve en directo)
```

## Tecnología

- **Node.js 22.13 o superior** con Express y Socket.IO (tiempo real).
- **SQLite** integrado en Node (`node:sqlite`): un único archivo, sin instalar base de datos.
- **Stripe Checkout** para los pagos con tarjeta (se verifica por webhook y también al volver el cliente).
- Frontend en HTML, CSS y JavaScript sin paso de compilación (carpeta `public/`).

## Puesta en marcha

```bash
npm install
cp .env.example .env    # edita los valores
npm start               # o: npm run dev (se reinicia al cambiar código)
```

Al arrancar se imprime la URL de Caja, Cocina, Camarero y la de la mesa 1. La primera vez se crean las mesas (`TABLE_COUNT`, 12 por defecto) y la carta de ejemplo de `data/menu.seed.json`.

**PINs del personal:** sin configurar, en desarrollo son `1111` (caja), `2222` (cocina) y `3333` (camarero). En producción (`NODE_ENV=production`) hay que definir `CAJA_PIN`, `COCINA_PIN`, `CAMARERO_PIN` y `SESSION_SECRET`, o el servidor no arranca.

### Stripe (modo test)

1. Copia la clave secreta de test (`sk_test_...`) de <https://dashboard.stripe.com/test/apikeys> en `STRIPE_SECRET_KEY`.
2. Para recibir el webhook en local, con la [Stripe CLI](https://docs.stripe.com/stripe-cli):
   ```bash
   stripe listen --forward-to localhost:3000/api/stripe/webhook
   ```
   y pon el `whsec_...` que muestra en `STRIPE_WEBHOOK_SECRET`. En producción crea el endpoint `https://TU-DOMINIO/api/stripe/webhook` en el panel de Stripe con los eventos `checkout.session.completed`, `checkout.session.async_payment_succeeded`, `checkout.session.async_payment_failed` y `checkout.session.expired`.
3. Paga con la tarjeta de prueba `4242 4242 4242 4242`, cualquier fecha futura y cualquier CVC.

Sin `STRIPE_SECRET_KEY` y fuera de producción, el pago con tarjeta funciona en **modo demo**: una página simulada para probar el flujo completo sin Stripe. En producción sin clave solo se ofrece efectivo.

### Tarjetas NFC

En Caja, pestaña **Mesas / NFC**, aparece la URL de cada mesa. Grábala en la tarjeta como registro de tipo URL (por ejemplo con la app gratuita "NFC Tools"). Pon `PUBLIC_URL` con el dominio real antes de grabarlas. Los códigos de las mesas son aleatorios, así que nadie puede pedir para otra mesa cambiando un número.

### Personalizar la carta

Edita `data/menu.seed.json` (nombre y descripción en los 5 idiomas, precio en céntimos) **antes del primer arranque**, o borra `data/camarero.db` para volver a crearla. Desde Caja se pueden marcar productos como agotados.

## Pruebas

```bash
npm test
```

Prueban de punta a punta el pago con tarjeta, el pago en efectivo, la llamada al camarero, el orden de llegada de varios pedidos, las validaciones (precios calculados en el servidor, productos agotados, pedidos de otra mesa) y el reporte diario.

## Variables de entorno

| Variable | Para qué |
| --- | --- |
| `PORT` | Puerto (3000) |
| `PUBLIC_URL` | URL pública, para las tarjetas NFC y la vuelta de Stripe |
| `RESTAURANT_NAME` | Nombre en la carta y el recibo |
| `TIMEZONE` | Zona horaria del reporte diario (`Europe/Madrid`) |
| `CURRENCY` | Moneda (`eur`) |
| `TABLE_COUNT` | Mesas a crear (12) |
| `CAJA_PIN`, `COCINA_PIN`, `CAMARERO_PIN` | PINs del personal |
| `SESSION_SECRET` | Secreto para las sesiones del personal |
| `TABLE_SECRET` | Hace que los links de las mesas sean siempre los mismos |
| `DEMO_PAYMENTS` | `true` permite el pago simulado en producción mientras no haya Stripe |
| `STRIPE_SECRET_KEY` | Clave secreta de Stripe (`sk_test_...` en pruebas) |
| `STRIPE_WEBHOOK_SECRET` | Secreto del webhook de Stripe |
| `DB_FILE` | Ruta del archivo SQLite |
| `TRUST_PROXY` | Ponlo a `1` detrás de un proxy (Render, Railway, Nginx…) |

## Publicar en Render

[![Deploy to Render](https://render.com/images/deploy-to-render-button.svg)](https://render.com/deploy?repo=https://github.com/nfc-card-byte8/camarero-virtual)

1. Pulsa el botón de arriba e inicia sesión en Render (puedes entrar con tu cuenta de GitHub).
2. Render lee `render.yaml` y te pide los valores que faltan: los PINs de Caja, Cocina y Camarero (obligatorios), el nombre del restaurante y, si ya las tienes, las claves de Stripe test. Las claves de Stripe pueden quedar vacías: mientras tanto el pago con tarjeta es simulado (`DEMO_PAYMENTS=true`).
3. Pulsa **Apply / Deploy Blueprint** y espera a que termine (2–3 minutos).
4. Tu sistema queda en `https://<nombre-del-servicio>.onrender.com`: `/caja`, `/cocina`, `/camarero`, `/caja/reporte`. Los links de cada mesa salen en Caja → **Mesas / NFC**.

**Plan gratuito:** el servicio se duerme tras 15 minutos sin visitas (la siguiente visita tarda alrededor de un minuto) y al dormirse o redesplegar se borran los pedidos y el reporte. Los links de las mesas se mantienen gracias a `TABLE_SECRET`, así que las tarjetas NFC grabadas siguen valiendo. Para usarlo de verdad en el restaurante, cambia el servicio a un plan de pago (siempre encendido) y añade un disco persistente como se indica al final de `render.yaml`.

**Para cobrar con Stripe:** pon `STRIPE_SECRET_KEY` en Render (Environment), crea el webhook `https://<tu-servicio>.onrender.com/api/stripe/webhook` en Stripe, copia su `whsec_...` en `STRIPE_WEBHOOK_SECRET` y pon `DEMO_PAYMENTS` a `false`.

## Otros despliegues

Cualquier servicio que ejecute Node con disco persistente sirve (Railway, Fly.io, un VPS). Necesita HTTPS para Stripe y para que los móviles abran la URL de la tarjeta sin avisos. Guarda `data/camarero.db` en un volumen persistente y define `TABLE_SECRET` para que los links de las mesas no cambien.

## Próximos pasos posibles

- Editor de la carta desde Caja (productos, precios, fotos, alérgenos).
- Varios camareros con zonas o mesas asignadas.
- Propinas, dividir la cuenta y factura simplificada.
- Exportar el reporte a Excel o PDF y cierre de caja.
