import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { createHmac, randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS tables (
  id          INTEGER PRIMARY KEY,
  number      INTEGER NOT NULL UNIQUE,
  token       TEXT    NOT NULL UNIQUE,
  active      INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS categories (
  id          INTEGER PRIMARY KEY,
  slug        TEXT    NOT NULL UNIQUE,
  position    INTEGER NOT NULL DEFAULT 0,
  names       TEXT    NOT NULL            -- JSON {es,en,de,fr,it}
);

CREATE TABLE IF NOT EXISTS menu_items (
  id          INTEGER PRIMARY KEY,
  category_id INTEGER NOT NULL REFERENCES categories(id),
  slug        TEXT    NOT NULL UNIQUE,
  price_cents INTEGER NOT NULL,
  position    INTEGER NOT NULL DEFAULT 0,
  available   INTEGER NOT NULL DEFAULT 1,
  names       TEXT    NOT NULL,           -- JSON {es,en,de,fr,it}
  descriptions TEXT   NOT NULL DEFAULT '{}'
);

-- Un pedido (comanda). Una mesa puede tener muchos pedidos; cada uno es independiente.
CREATE TABLE IF NOT EXISTS orders (
  id                INTEGER PRIMARY KEY,
  table_id          INTEGER NOT NULL REFERENCES tables(id),
  business_date     TEXT    NOT NULL,     -- YYYY-MM-DD en la zona horaria del local
  daily_number      INTEGER NOT NULL,     -- nº de comanda del día (orden de llegada)
  payment_method    TEXT    NOT NULL CHECK (payment_method IN ('card','cash')),
  -- awaiting_payment -> paid | cancelled
  payment_status    TEXT    NOT NULL DEFAULT 'awaiting_payment',
  -- waiting_payment -> new -> preparing -> ready -> delivered
  kitchen_status    TEXT    NOT NULL DEFAULT 'waiting_payment',
  total_cents       INTEGER NOT NULL,
  currency          TEXT    NOT NULL,
  lang              TEXT    NOT NULL DEFAULT 'es',
  note              TEXT,
  stripe_session_id TEXT UNIQUE,
  stripe_payment_intent TEXT,
  receipt_number    TEXT,
  confirmed_by      TEXT,                 -- 'stripe' | 'caja'
  created_at        TEXT    NOT NULL,
  paid_at           TEXT,
  accepted_at       TEXT,
  ready_at          TEXT,
  delivered_at      TEXT,
  cancelled_at      TEXT,
  UNIQUE (business_date, daily_number)
);
CREATE INDEX IF NOT EXISTS idx_orders_date ON orders(business_date);

CREATE TABLE IF NOT EXISTS order_items (
  id               INTEGER PRIMARY KEY,
  order_id         INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  menu_item_id     INTEGER NOT NULL REFERENCES menu_items(id),
  name             TEXT    NOT NULL,      -- nombre en español (cocina / caja)
  quantity         INTEGER NOT NULL,
  unit_price_cents INTEGER NOT NULL
);

-- Avisos para Caja y camareros.
--  type: call_waiter (cliente llama), cash_payment (cobrar en efectivo), food_ready (LISTO MESA X)
--  status: open -> dispatched (Caja envía al camarero) -> done
CREATE TABLE IF NOT EXISTS alerts (
  id            INTEGER PRIMARY KEY,
  type          TEXT    NOT NULL,
  table_id      INTEGER NOT NULL REFERENCES tables(id),
  order_id      INTEGER REFERENCES orders(id),
  status        TEXT    NOT NULL DEFAULT 'open',
  created_at    TEXT    NOT NULL,
  dispatched_at TEXT,
  done_at       TEXT
);
CREATE INDEX IF NOT EXISTS idx_alerts_status ON alerts(status);
`;

export function openDb(file = process.env.DB_FILE || resolve(ROOT, 'data', 'camarero.db')) {
  if (file !== ':memory:') mkdirSync(dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec(SCHEMA);
  seed(db);
  return db;
}

export function tx(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

export function tableToken(number, secret = process.env.TABLE_SECRET) {
  if (!secret) return randomBytes(9).toString('base64url');
  return createHmac('sha256', secret).update(`mesa-${number}`).digest('base64url').slice(0, 12);
}

function seed(db) {
  const tableCount = Number(process.env.TABLE_COUNT || 12);
  const insert = db.prepare('INSERT OR IGNORE INTO tables (number, token) VALUES (?, ?)');
  for (let n = 1; n <= tableCount; n++) insert.run(n, tableToken(n));
  // Con TABLE_SECRET los códigos de mesa son siempre los mismos aunque se borre la base de datos,
  // así las tarjetas NFC ya grabadas siguen funcionando.
  if (process.env.TABLE_SECRET) {
    const update = db.prepare('UPDATE tables SET token = ? WHERE number = ? AND token != ?');
    for (const { number } of db.prepare('SELECT number FROM tables').all()) {
      const token = tableToken(number);
      update.run(token, number, token);
    }
  }

  const hasMenu = db.prepare('SELECT COUNT(*) AS n FROM menu_items').get().n > 0;
  if (hasMenu) return;
  const menuFile = process.env.MENU_FILE || resolve(ROOT, 'data', 'menu.seed.json');
  const menu = JSON.parse(readFileSync(menuFile, 'utf8'));
  tx(db, () => {
    const insCat = db.prepare('INSERT INTO categories (slug, position, names) VALUES (?, ?, ?)');
    const insItem = db.prepare(
      'INSERT INTO menu_items (category_id, slug, price_cents, position, names, descriptions) VALUES (?, ?, ?, ?, ?, ?)'
    );
    menu.categories.forEach((cat, ci) => {
      const { lastInsertRowid } = insCat.run(cat.slug, ci, JSON.stringify(cat.name));
      cat.items.forEach((item, ii) => {
        insItem.run(
          lastInsertRowid,
          item.slug,
          item.price_cents,
          ii,
          JSON.stringify(item.name),
          JSON.stringify(item.description || {})
        );
      });
    });
  });
}
