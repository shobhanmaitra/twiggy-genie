import { DatabaseSync } from "node:sqlite";
// Node's built-in SQLite (>= 22.13): no native build step. Thin shim keeps the call sites simple.
const raw = new DatabaseSync(process.env.DB_PATH || "twiggy.db");
let depth = 0;
export const db = {
  exec: (sql: string) => raw.exec(sql),
  prepare: (sql: string) => { const st = raw.prepare(sql); return { run: (...a: any[]) => st.run(...a), get: (...a: any[]) => st.get(...a) as any, all: (...a: any[]) => st.all(...a) as any[] }; },
  pragma: (q: string, o?: { simple?: boolean }) => { if (o?.simple) return Object.values(raw.prepare(`PRAGMA ${q}`).get() as any)[0]; raw.exec(`PRAGMA ${q}`); },
  /** better-sqlite3-style transaction: BEGIN IMMEDIATE ... COMMIT, ROLLBACK on throw (nested calls join the outer one). */
  transaction: <F extends (...a: any[]) => any>(fn: F) => ((...a: any[]) => {
    if (depth > 0) return fn(...a);
    raw.exec("BEGIN IMMEDIATE"); depth++;
    try { const r = fn(...a); raw.exec("COMMIT"); return r; } catch (e) { raw.exec("ROLLBACK"); throw e; } finally { depth--; }
  }) as F,
};
db.pragma("busy_timeout = 5000");
db.pragma("journal_mode = WAL");
db.pragma("foreign_keys = ON");
const SCHEMA_VERSION = 3;
if (Number(db.pragma("user_version", { simple: true })) < SCHEMA_VERSION) {
  db.exec("DROP TABLE IF EXISTS orders; DROP TABLE IF EXISTS confirmations; DROP TABLE IF EXISTS cart_items; DROP TABLE IF EXISTS users; DROP TABLE IF EXISTS dishes; DROP TABLE IF EXISTS restaurants;");
  db.pragma(`user_version = ${SCHEMA_VERSION}`);
}
db.exec(`
CREATE TABLE IF NOT EXISTS restaurants(id TEXT PRIMARY KEY,name TEXT,cuisine TEXT,city TEXT,lat REAL,lng REAL,rating REAL,price_band INT,open_hours TEXT,is_open INT,description TEXT);
CREATE TABLE IF NOT EXISTS dishes(id TEXT PRIMARY KEY,restaurant_id TEXT REFERENCES restaurants(id),name TEXT,price INT,veg_type TEXT CHECK(veg_type IN('veg','egg','nonveg')),jain INT,spice INT,allergens TEXT,prep_min INT,rating REAL);
CREATE INDEX IF NOT EXISTS ix_dish_rest ON dishes(restaurant_id);
CREATE TABLE IF NOT EXISTS users(id TEXT PRIMARY KEY,email TEXT UNIQUE,pw_hash TEXT,token_hash TEXT UNIQUE,diet TEXT DEFAULT 'nonveg',allergens TEXT DEFAULT '[]',city TEXT,budget INT DEFAULT 500,address TEXT,lat REAL,lng REAL);
CREATE TABLE IF NOT EXISTS cart_items(user_id TEXT REFERENCES users(id),dish_id TEXT REFERENCES dishes(id),restaurant_id TEXT,qty INT,PRIMARY KEY(user_id,dish_id));
CREATE TABLE IF NOT EXISTS confirmations(id TEXT PRIMARY KEY,user_id TEXT REFERENCES users(id),cart_hash TEXT,total INT,requires_reconfirm INT,expires_at INT,used INT DEFAULT 0);
CREATE TABLE IF NOT EXISTS orders(id TEXT PRIMARY KEY,user_id TEXT REFERENCES users(id),restaurant_id TEXT,items TEXT,subtotal INT,total INT,status TEXT,placed_at INT,eta_min INT,prep_min INT,cancelled INT DEFAULT 0);
CREATE INDEX IF NOT EXISTS ix_orders_user ON orders(user_id);
`);
