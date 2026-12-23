import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const DATA_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'data');

const SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS users (
  id            TEXT PRIMARY KEY,
  email         TEXT UNIQUE,
  password_hash TEXT,
  name          TEXT NOT NULL,
  address       TEXT NOT NULL,
  city          TEXT NOT NULL,
  lat           REAL NOT NULL,
  lng           REAL NOT NULL,
  diet          TEXT NOT NULL CHECK (diet IN ('veg','jain','eggetarian','nonveg')),
  allergens     TEXT NOT NULL DEFAULT '[]',
  budget        INTEGER NOT NULL DEFAULT 500,
  is_eval       INTEGER NOT NULL DEFAULT 0,
  created_at    TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind       TEXT NOT NULL DEFAULT 'web',
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS restaurants (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL,
  city        TEXT NOT NULL,
  cuisine     TEXT NOT NULL,
  description TEXT NOT NULL,
  lat         REAL NOT NULL,
  lng         REAL NOT NULL,
  rating      REAL NOT NULL,
  open_hours  TEXT NOT NULL,
  is_open     INTEGER NOT NULL,
  price_band  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_restaurants_city ON restaurants(city);

CREATE TABLE IF NOT EXISTS dishes (
  id            TEXT PRIMARY KEY,
  restaurant_id TEXT NOT NULL REFERENCES restaurants(id),
  name          TEXT NOT NULL,
  veg_type      TEXT NOT NULL CHECK (veg_type IN ('veg','egg','nonveg')),
  jain_friendly INTEGER NOT NULL,
  spice_level   INTEGER NOT NULL,
  allergens     TEXT NOT NULL,
  price         INTEGER NOT NULL,
  prep_minutes  INTEGER NOT NULL,
  rating        REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_dishes_restaurant ON dishes(restaurant_id);

CREATE TABLE IF NOT EXISTS carts (
  user_id            TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  restaurant_id      TEXT REFERENCES restaurants(id),
  excluded_allergens TEXT NOT NULL DEFAULT '[]', -- allergies mentioned for this order only, on top of the profile
  version            INTEGER NOT NULL DEFAULT 0,
  updated_at         TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS cart_items (
  user_id  TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  dish_id  TEXT NOT NULL REFERENCES dishes(id),
  quantity INTEGER NOT NULL CHECK (quantity > 0),
  added_at TEXT NOT NULL,
  PRIMARY KEY (user_id, dish_id)
);

CREATE TABLE IF NOT EXISTS confirmations (
  id           TEXT PRIMARY KEY,
  user_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  cart_hash    TEXT NOT NULL,
  total        INTEGER NOT NULL,
  high_value   INTEGER NOT NULL,
  over_budget  INTEGER NOT NULL,
  address      TEXT,                          -- delivery address this confirmation vouches for
  created_at   TEXT NOT NULL,
  expires_at   TEXT NOT NULL,
  used_at      TEXT
);

CREATE TABLE IF NOT EXISTS orders (
  id              TEXT PRIMARY KEY,
  user_id         TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  restaurant_id   TEXT NOT NULL REFERENCES restaurants(id),
  confirmation_id TEXT NOT NULL UNIQUE REFERENCES confirmations(id),
  items           TEXT NOT NULL,
  total           INTEGER NOT NULL,
  address         TEXT NOT NULL,
  status          TEXT NOT NULL,
  eta_minutes     INTEGER NOT NULL,
  placed_at       TEXT NOT NULL,
  schedule        TEXT NOT NULL,
  timeline        TEXT NOT NULL,
  updated_at      TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_orders_user ON orders(user_id, placed_at);

-- Group orders (bonus): a host shares a link; friends add their own dishes; the host places one order.
CREATE TABLE IF NOT EXISTS group_orders (
  id            TEXT PRIMARY KEY,
  host_id       TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  restaurant_id TEXT NOT NULL REFERENCES restaurants(id),
  invite_hash   TEXT NOT NULL UNIQUE,          -- sha256 of the invite code; the code itself is never stored
  status        TEXT NOT NULL CHECK (status IN ('open','locked','ordered','cancelled')),
  order_id      TEXT REFERENCES orders(id),
  created_at    TEXT NOT NULL,
  expires_at    TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_groups_host ON group_orders(host_id, created_at);

CREATE TABLE IF NOT EXISTS group_members (
  group_id  TEXT NOT NULL REFERENCES group_orders(id) ON DELETE CASCADE,
  user_id   TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name      TEXT NOT NULL,
  joined_at TEXT NOT NULL,
  PRIMARY KEY (group_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_group_members_user ON group_members(user_id);

CREATE TABLE IF NOT EXISTS group_items (
  group_id TEXT NOT NULL REFERENCES group_orders(id) ON DELETE CASCADE,
  user_id  TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  dish_id  TEXT NOT NULL REFERENCES dishes(id),
  quantity INTEGER NOT NULL CHECK (quantity > 0),
  added_at TEXT NOT NULL,
  PRIMARY KEY (group_id, user_id, dish_id)
);
`;

export type DB = DatabaseSync;

let singleton: DatabaseSync | null = null;

export function openDb(path: string): DatabaseSync {
  const db = new DatabaseSync(path);
  db.exec(SCHEMA);
  // Columns added after the first release: add them to databases created before.
  const has = (table: string, column: string) => (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).some((c) => c.name === column);
  if (!has('confirmations', 'address')) db.exec('ALTER TABLE confirmations ADD COLUMN address TEXT');
  if (!has('carts', 'excluded_allergens')) db.exec("ALTER TABLE carts ADD COLUMN excluded_allergens TEXT NOT NULL DEFAULT '[]'");
  seedIfEmpty(db);
  return db;
}

export function getDb(path: string): DatabaseSync {
  if (!singleton) singleton = openDb(path);
  return singleton;
}

interface RawRestaurant {
  id: string; name: string; city: string; cuisine: string; description: string;
  lat: number; lng: number; rating: number; open_hours: string; is_open: boolean; price_band: number;
}
interface RawDish {
  id: string; restaurant_id: string; name: string; veg_type: string; jain_friendly: boolean;
  spice_level: number; allergens: string[]; price: number; prep_minutes: number; rating: number;
}

function seedIfEmpty(db: DatabaseSync): void {
  const row = db.prepare('SELECT COUNT(*) AS n FROM restaurants').get() as { n: number };
  if (row.n > 0) return;
  const restaurants = JSON.parse(readFileSync(join(DATA_DIR, 'restaurants.json'), 'utf8')) as RawRestaurant[];
  const dishes = JSON.parse(readFileSync(join(DATA_DIR, 'dishes.json'), 'utf8')) as RawDish[];
  const insR = db.prepare(
    `INSERT INTO restaurants (id,name,city,cuisine,description,lat,lng,rating,open_hours,is_open,price_band)
     VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
  );
  const insD = db.prepare(
    `INSERT INTO dishes (id,restaurant_id,name,veg_type,jain_friendly,spice_level,allergens,price,prep_minutes,rating)
     VALUES (?,?,?,?,?,?,?,?,?,?)`,
  );
  db.exec('BEGIN');
  try {
    for (const r of restaurants) {
      insR.run(r.id, r.name, r.city, r.cuisine, r.description, r.lat, r.lng, r.rating, r.open_hours, r.is_open ? 1 : 0, r.price_band);
    }
    for (const d of dishes) {
      insD.run(d.id, d.restaurant_id, d.name, d.veg_type, d.jain_friendly ? 1 : 0, d.spice_level,
        JSON.stringify(d.allergens ?? []), d.price, d.prep_minutes, d.rating);
    }
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}
