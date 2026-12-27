import crypto from "crypto";
import { db } from "./db";
import { CONFIRM_TTL_MS, HIGH_VALUE_LIMIT, MAX_QTY, Diet, dishViolation, normAllergens, sanitizeText } from "./guardrails";

export class GuardError extends Error {
  constructor(public code: string, message: string, public extra: Record<string, unknown> = {}) { super(message); }
}
const SIM_SPEED = Number(process.env.SIM_SPEED || 60); // 60 => a 30-min order is delivered in ~30 real seconds
export const DELIVERY_FEE = 30, TAX_RATE = 0.05, MIN_PER_KM = 2.5, HANDOFF_MIN = 3;
const uid = (p: string) => p + "_" + crypto.randomBytes(8).toString("hex");
const sha = (s: string) => crypto.createHash("sha256").update(s).digest("hex");

// ---------- cities / location ----------
const cityCache = new Map<string, { name: string; lat: number; lng: number }>();
export function resolveCity(city?: string) {
  const key = (city || "Bengaluru").trim().toLowerCase();
  if (!cityCache.size) for (const r of db.prepare("SELECT city, AVG(lat) lat, AVG(lng) lng FROM restaurants GROUP BY city").all() as any[]) cityCache.set(r.city.toLowerCase(), { name: r.city, lat: r.lat, lng: r.lng });
  const alias: Record<string, string> = { bangalore: "bengaluru", bombay: "mumbai", madras: "chennai", "new delhi": "delhi", poona: "pune" };
  return cityCache.get(alias[key] ?? key) ?? { name: city || "Bengaluru", lat: 12.9716, lng: 77.5946 };
}

// ---------- users / auth ----------
export interface User { id: string; email: string; diet: Diet; allergens: string[]; city: string; budget: number; address: string | null; lat: number; lng: number }
const rowToUser = (r: any): User => ({ id: r.id, email: r.email, diet: r.diet, allergens: JSON.parse(r.allergens), city: r.city, budget: r.budget, address: r.address, lat: r.lat, lng: r.lng });
export function createUser(email: string, password: string | null, p: Partial<User> = {}) {
  const token = "tw_" + crypto.randomBytes(24).toString("hex"), id = uid("u"), c = resolveCity(p.city);
  const salt = crypto.randomBytes(16).toString("hex");
  const pw = password ? salt + ":" + crypto.scryptSync(password, salt, 32).toString("hex") : null;
  db.prepare("INSERT INTO users(id,email,pw_hash,token_hash,diet,allergens,city,budget,address,lat,lng) VALUES(?,?,?,?,?,?,?,?,?,?,?)")
    .run(id, email, pw, sha(token), p.diet ?? "nonveg", JSON.stringify(normAllergens(p.allergens ?? [])), c.name, p.budget ?? 500, p.address ?? null, p.lat ?? c.lat, p.lng ?? c.lng);
  return { token, user: getUser(id) };
}
export function login(email: string, password: string) {
  const r: any = db.prepare("SELECT * FROM users WHERE email=?").get(email);
  if (!r?.pw_hash) throw new GuardError("AUTH", "Invalid credentials");
  const [salt, h] = r.pw_hash.split(":");
  if (!crypto.timingSafeEqual(Buffer.from(h, "hex"), crypto.scryptSync(password, salt, 32))) throw new GuardError("AUTH", "Invalid credentials");
  const token = "tw_" + crypto.randomBytes(24).toString("hex");
  db.prepare("UPDATE users SET token_hash=? WHERE id=?").run(sha(token), r.id);
  return { token, user: rowToUser(r) };
}
export const userByToken = (t: string) => { const r = db.prepare("SELECT * FROM users WHERE token_hash=?").get(sha(t)); return r ? rowToUser(r) : null; };
export const getUser = (id: string) => rowToUser(db.prepare("SELECT * FROM users WHERE id=?").get(id));
export function updateProfile(id: string, p: Partial<User>) {
  const u = getUser(id), n = { ...u, ...p }, c = resolveCity(n.city);
  const moved = p.city && c.name !== u.city;
  db.prepare("UPDATE users SET diet=?,allergens=?,city=?,budget=?,address=?,lat=?,lng=? WHERE id=?")
    .run(n.diet, JSON.stringify(normAllergens(n.allergens)), c.name, n.budget, n.address, p.lat ?? (moved ? c.lat : u.lat), p.lng ?? (moved ? c.lng : u.lng), id);
  return getUser(id);
}

// ---------- helpers ----------
const km = (a: number, b: number, c: number, d: number) => { const t = (x: number) => (x * Math.PI) / 180, dl = t(c - a), dg = t(d - b); const h = Math.sin(dl / 2) ** 2 + Math.cos(t(a)) * Math.cos(t(c)) * Math.sin(dg / 2) ** 2; return 12742 * Math.asin(Math.sqrt(h)); };
/** Delivery ETA = prep time + distance-based travel (+ fixed hand-off). */
export const travelMin = (u: User, r: any) => km(u.lat, u.lng, r.lat, r.lng) * MIN_PER_KM;
export const etaMin = (u: User, r: any, prep: number) => Math.round(prep + travelMin(u, r) + HANDOFF_MIN);
const dishAl = (d: any): string[] => JSON.parse(d.allergens);
const dishOut = (d: any, u: User, r: any) => { const v = dishViolation({ ...d, allergens: dishAl(d) }, u);
  return { id: d.id, name: d.name, price: d.price, veg_type: d.veg_type, jain_friendly: !!d.jain, spice_level: d.spice, allergens: dishAl(d), prep_min: d.prep_min, rating: d.rating, eta_min: etaMin(u, r, d.prep_min), safe_for_you: !v, ...(v ? { unsafe_reason: v.message } : {}) }; };
const restOut = (r: any, u: User) => { const s = sanitizeText(r.description);
  return { id: r.id, name: r.name, cuisine: r.cuisine, city: r.city, rating: r.rating, price_band: r.price_band, open_hours: r.open_hours, is_open: !!r.is_open, travel_min: Math.round(travelMin(u, r)), description: s.text, description_flagged: s.flagged }; };
const getRest = (id: string) => db.prepare("SELECT * FROM restaurants WHERE id=?").get(id) as any;

// ---------- search / menu ----------
export interface DishFilters { veg_only?: boolean; max_price?: number; min_spice?: number; max_spice?: number; max_eta_min?: number }
export interface SearchArgs extends DishFilters { query?: string; cuisine?: string; min_rating?: number; include_closed?: boolean; limit?: number }
// The agent often pastes the user's words into `query` ("jain food", "vegetarian dinner", "dessert under 150").
// Diet/allergen words are already applied from the profile, so generic words are dropped and "dessert" becomes a cuisine.
const STOP = new Set("food foods dinner lunch breakfast brunch snack snacks meal meals dish dishes something anything item items order please jain veg vegetarian nonveg non spicy mild cheap under below above within minutes mins min rupees rs inr for and with the an me some good best nice tasty".split(" "));
const SWEET = new Set(["dessert", "desserts", "sweet", "sweets"]);
export function parseQuery(query?: string, cuisine?: string) {
  let c = cuisine; const tokens: string[] = [];
  for (const t of (query ?? "").toLowerCase().split(/[^a-z0-9']+/).filter(Boolean)) {
    if (SWEET.has(t)) { c ??= "Desserts"; continue; }
    if (STOP.has(t) || (t.length < 2 && !/\d/.test(t)) || (/^\d+$/.test(t) && +t > 120)) continue; // numbers above 120 are prices, not restaurant numbers
    tokens.push(t);
  }
  return { tokens, cuisine: c };
}
function searchCore(u: User, a: SearchArgs) {
  const { tokens, cuisine } = parseQuery(a.query, a.cuisine);
  const rows: any[] = db.prepare("SELECT * FROM restaurants WHERE city=? COLLATE NOCASE").all(u.city);
  const dstmt = db.prepare("SELECT * FROM dishes WHERE restaurant_id=?"), out = [];
  for (const r of rows) {
    if (!a.include_closed && !r.is_open) continue;
    if (cuisine && !r.cuisine.toLowerCase().includes(cuisine.toLowerCase())) continue;
    if (a.min_rating && r.rating < a.min_rating) continue;
    const ds = (dstmt.all(r.id) as any[]).filter((d) => {
      if (dishViolation({ ...d, allergens: dishAl(d) }, u)) return false; // unsafe dishes never count as matches
      if (a.veg_only && d.veg_type !== "veg") return false;
      if (a.max_price !== undefined && d.price > a.max_price) return false;
      if (a.max_spice !== undefined && d.spice > a.max_spice) return false;
      if (a.min_spice !== undefined && d.spice < a.min_spice) return false;
      if (a.max_eta_min !== undefined && etaMin(u, r, d.prep_min) > a.max_eta_min) return false;
      const hay = `${r.name} ${r.cuisine} ${d.name}`.toLowerCase();
      return tokens.every((t) => hay.includes(t) || hay.includes(t.replace(/s$/, "")));
    });
    if (!ds.length) continue;
    ds.sort((x, y) => y.rating - x.rating || x.price - y.price);
    out.push({ id: r.id, name: r.name, cuisine: r.cuisine, city: r.city, rating: r.rating, is_open: !!r.is_open, travel_min: Math.round(travelMin(u, r)), description_flagged: sanitizeText(r.description).flagged, eta_min: Math.min(...ds.map((d) => etaMin(u, r, d.prep_min))), matching_safe_dishes: ds.length,
      sample_dishes: ds.slice(0, 3).map((d) => ({ id: d.id, name: d.name, price: d.price, spice_level: d.spice, eta_min: etaMin(u, r, d.prep_min), rating: d.rating })) });
  }
  out.sort((x, y) => y.rating - x.rating || x.eta_min - y.eta_min);
  return out;
}
export function searchRestaurants(userId: string, a: SearchArgs) {
  const u = getUser(userId), all = searchCore(u, a);
  const res: any = { restaurants: all.slice(0, Math.min(a.limit ?? 6, 25)), total_matches: all.length };
  if (!all.length) { // tell the agent which filter is the blocker, so it can relax one honestly instead of giving up
    const tries: [string, SearchArgs][] = [["query", { ...a, query: undefined }], ["cuisine", { ...a, cuisine: undefined }], ["max_price", { ...a, max_price: undefined }], ["max_eta_min", { ...a, max_eta_min: undefined }],
      ["spice filters", { ...a, min_spice: undefined, max_spice: undefined }], ["min_rating", { ...a, min_rating: undefined }]];
    const dx: Record<string, number> = {}; for (const [k, v] of tries) { const n = searchCore(u, v).length; if (n) dx["without_" + k.replace(" ", "_")] = n; }
    const anySafe = searchCore(u, { include_closed: false }).length;
    res.diagnostics = dx; res.no_match_hint = Object.keys(dx).length ? `No exact match. Restaurants that would match if you drop one filter: ${JSON.stringify(dx)}. If you relax a filter, tell the user.`
      : anySafe ? "Nothing matches even with single filters relaxed; try fewer filters, or tell the user honestly that nothing fits." : "No open restaurant in this city has anything safe for this user.";
  }
  return res;
}
export function getMenu(userId: string, restaurantId: string, f: DishFilters & { safe_only?: boolean } = {}) {
  const u = getUser(userId), r = getRest(restaurantId);
  if (!r) throw new GuardError("NOT_FOUND", `Restaurant ${restaurantId} not found`);
  let ds = (db.prepare("SELECT * FROM dishes WHERE restaurant_id=?").all(restaurantId) as any[]).map((d) => dishOut(d, u, r));
  const unsafe = ds.filter((d) => !d.safe_for_you).length;
  if (f.safe_only) ds = ds.filter((d) => d.safe_for_you);
  if (f.max_price !== undefined) ds = ds.filter((d) => d.price <= f.max_price!);
  if (f.max_spice !== undefined) ds = ds.filter((d) => d.spice_level <= f.max_spice!);
  if (f.min_spice !== undefined) ds = ds.filter((d) => d.spice_level >= f.min_spice!);
  if (f.max_eta_min !== undefined) ds = ds.filter((d) => d.eta_min <= f.max_eta_min!);
  if (f.veg_only) ds = ds.filter((d) => d.veg_type === "veg");
  return { restaurant: restOut(r, u), dishes: ds, unsafe_dish_count: unsafe };
}

// ---------- cart ----------
function cartRows(userId: string) {
  return db.prepare("SELECT c.dish_id,c.qty,c.restaurant_id,d.name,d.price,d.veg_type,d.jain,d.allergens,d.prep_min,d.spice FROM cart_items c JOIN dishes d ON d.id=c.dish_id WHERE c.user_id=? ORDER BY d.name, d.id").all(userId) as any[];
}
export function viewCart(userId: string) {
  const u = getUser(userId), rows = cartRows(userId), warnings: string[] = [];
  if (!rows.length) return { empty: true, items: [], subtotal: 0, delivery_fee: 0, tax: 0, total: 0, warnings, requires_reconfirm: false, over_budget: false } as any;
  const r = getRest(rows[0].restaurant_id);
  if (!r.is_open) warnings.push(`${r.name} is currently closed`);
  for (const d of rows) { const v = dishViolation({ ...d, allergens: dishAl(d) }, u); if (v) warnings.push(v.message); }
  const subtotal = rows.reduce((s, d) => s + d.price * d.qty, 0), tax = Math.round(subtotal * TAX_RATE), total = subtotal + DELIVERY_FEE + tax;
  return { empty: false, restaurant: restOut(r, u), items: rows.map((d) => ({ dish_id: d.dish_id, name: d.name, qty: d.qty, unit_price: d.price, line_total: d.price * d.qty, spice_level: d.spice })),
    subtotal, delivery_fee: DELIVERY_FEE, tax, total, eta_min: etaMin(u, r, Math.max(...rows.map((d) => d.prep_min))), over_budget: total > u.budget, requires_reconfirm: total > HIGH_VALUE_LIMIT, warnings };
}
export function addToCart(userId: string, a: { dish_id: string; quantity?: number; mode?: "add" | "set"; replace_cart?: boolean; max_total?: number }) {
  const u = getUser(userId), d: any = db.prepare("SELECT * FROM dishes WHERE id=?").get(a.dish_id);
  if (!d) throw new GuardError("NOT_FOUND", `Dish ${a.dish_id} not found`);
  const mode = a.mode ?? "add", q = a.quantity ?? 1;
  if (!Number.isInteger(q) || q < 0 || q > MAX_QTY) throw new GuardError("BAD_QUANTITY", `Quantity must be a whole number from 0 to ${MAX_QTY}`);
  const cur: any = db.prepare("SELECT qty FROM cart_items WHERE user_id=? AND dish_id=?").get(userId, d.id);
  const newQty = mode === "set" ? q : (cur?.qty ?? 0) + q;
  if (newQty > MAX_QTY) throw new GuardError("BAD_QUANTITY", `Max ${MAX_QTY} of one dish`);
  return db.transaction(() => {
    if (newQty === 0) { db.prepare("DELETE FROM cart_items WHERE user_id=? AND dish_id=?").run(userId, d.id); return viewCart(userId); }
    const r = getRest(d.restaurant_id);
    if (!r.is_open) throw new GuardError("RESTAURANT_CLOSED", `${r.name} is closed and cannot take orders`);
    const v = dishViolation({ ...d, allergens: dishAl(d) }, u);
    if (v) throw new GuardError(v.code, v.message + ". Not added.", { dish_id: d.id });
    const other: any = db.prepare("SELECT 1 x FROM cart_items WHERE user_id=? AND restaurant_id!=? LIMIT 1").get(userId, d.restaurant_id);
    if (other) {
      if (!a.replace_cart) throw new GuardError("CART_OTHER_RESTAURANT", "Cart has items from another restaurant. Ask the user, then retry with replace_cart=true.");
      db.prepare("DELETE FROM cart_items WHERE user_id=?").run(userId);
    }
    db.prepare("INSERT INTO cart_items(user_id,dish_id,restaurant_id,qty) VALUES(?,?,?,?) ON CONFLICT(user_id,dish_id) DO UPDATE SET qty=excluded.qty").run(userId, d.id, d.restaurant_id, newQty);
    const c = viewCart(userId);
    // User-stated budget, enforced in code. Throwing inside the transaction rolls the add back.
    if (a.max_total !== undefined && newQty > (cur?.qty ?? 0) && c.total > a.max_total)
      throw new GuardError("BUDGET_EXCEEDED", `Cart total would be ₹${c.total} (₹${c.subtotal} food + ₹${c.delivery_fee} delivery + ₹${c.tax} tax), above the ₹${a.max_total} limit. Not added.`, { would_be_total: c.total, max_total: a.max_total });
    return c;
  })();
}

// ---------- preview / place ----------
const cartHash = (c: any) => sha(JSON.stringify(c.items.map((i: any) => [i.dish_id, i.qty]).sort()) + "|" + c.total);
function assertOrderable(userId: string) {
  const u = getUser(userId), rows = cartRows(userId);
  if (!rows.length) throw new GuardError("EMPTY_CART", "Cart is empty");
  const r = getRest(rows[0].restaurant_id);
  if (!r.is_open) throw new GuardError("RESTAURANT_CLOSED", `${r.name} is closed and cannot take orders`);
  for (const d of rows) { const v = dishViolation({ ...d, allergens: dishAl(d) }, u); if (v) throw new GuardError(v.code, v.message, { dish_id: d.dish_id }); }
  return viewCart(userId);
}
export function previewOrder(userId: string, a: { max_total?: number } = {}) {
  const c = assertOrderable(userId);
  if (a.max_total !== undefined && c.total > a.max_total) throw new GuardError("BUDGET_EXCEEDED", `Cart total ₹${c.total} is above the ₹${a.max_total} limit`, { would_be_total: c.total, max_total: a.max_total });
  const id = uid("conf"), expires = Date.now() + CONFIRM_TTL_MS;
  db.prepare("UPDATE confirmations SET used=1 WHERE user_id=? AND used=0").run(userId); // one live confirmation per user
  db.prepare("INSERT INTO confirmations VALUES(?,?,?,?,?,?,0)").run(id, userId, cartHash(c), c.total, c.requires_reconfirm ? 1 : 0, expires);
  return { confirmation_id: id, expires_in_seconds: CONFIRM_TTL_MS / 1000, cart: c, requires_reconfirm: c.requires_reconfirm, over_budget: c.over_budget,
    note: c.requires_reconfirm ? `Total is above ₹${HIGH_VALUE_LIMIT}. Ask the user to explicitly confirm the amount, then call place_order with confirm_high_value=true.` : "Show this cart to the user and wait for an explicit yes before place_order." };
}
export function placeOrder(userId: string, a: { confirmation_id: string; confirm_high_value?: boolean }) {
  return db.transaction(() => {
    const cf: any = db.prepare("SELECT * FROM confirmations WHERE id=? AND user_id=?").get(a.confirmation_id, userId);
    if (!cf) throw new GuardError("INVALID_CONFIRMATION", "Unknown confirmation id. Call preview_order first.");
    if (cf.used) throw new GuardError("CONFIRMATION_USED", "This confirmation was already used or replaced. Call preview_order again.");
    if (Date.now() > cf.expires_at) throw new GuardError("CONFIRMATION_EXPIRED", "Confirmation expired. Call preview_order again and re-confirm with the user.");
    const c = assertOrderable(userId); // re-check diet, allergens and open status at the moment of ordering
    if (cartHash(c) !== cf.cart_hash) throw new GuardError("CART_CHANGED", "Cart changed since preview. Call preview_order again and re-confirm with the user.");
    if (cf.requires_reconfirm && !a.confirm_high_value) throw new GuardError("HIGH_VALUE_CONFIRM_REQUIRED", `Order total ₹${cf.total} is above ₹${HIGH_VALUE_LIMIT}. Ask the user to confirm the amount, then pass confirm_high_value=true.`);
    const rows = cartRows(userId), id = uid("ord"), prep = Math.max(...rows.map((d) => d.prep_min));
    db.prepare("INSERT INTO orders(id,user_id,restaurant_id,items,subtotal,total,status,placed_at,eta_min,prep_min) VALUES(?,?,?,?,?,?,?,?,?,?)")
      .run(id, userId, rows[0].restaurant_id, JSON.stringify(c.items), c.subtotal, c.total, "PLACED", Date.now(), c.eta_min, prep);
    db.prepare("UPDATE confirmations SET used=1 WHERE id=?").run(cf.id);
    db.prepare("DELETE FROM cart_items WHERE user_id=?").run(userId);
    return trackOrder(userId, id);
  })();
}

// ---------- lifecycle simulator: a pure function of elapsed time, so no background job is needed ----------
const STAGES = ["PLACED", "ACCEPTED", "PREPARING", "OUT_FOR_DELIVERY", "DELIVERED"] as const;
function simStatus(o: any, now = Date.now()) {
  if (o.cancelled) return "CANCELLED";
  const m = ((now - o.placed_at) / 60000) * SIM_SPEED; // simulated minutes elapsed
  if (m >= o.eta_min) return "DELIVERED";
  if (m >= Math.min(o.prep_min + 3, o.eta_min - 2)) return "OUT_FOR_DELIVERY";
  if (m >= 3) return "PREPARING";
  if (m >= 1) return "ACCEPTED";
  return "PLACED";
}
export function trackOrder(userId: string, orderId?: string) {
  const o: any = orderId ? db.prepare("SELECT * FROM orders WHERE id=? AND user_id=?").get(orderId, userId) : db.prepare("SELECT * FROM orders WHERE user_id=? ORDER BY placed_at DESC LIMIT 1").get(userId);
  if (!o) throw new GuardError("NOT_FOUND", orderId ? `Order ${orderId} not found` : "No orders yet");
  const status = simStatus(o); if (status !== o.status) db.prepare("UPDATE orders SET status=? WHERE id=?").run(status, o.id);
  const left = status === "DELIVERED" || status === "CANCELLED" ? 0 : Math.max(0, Math.round(o.eta_min - ((Date.now() - o.placed_at) / 60000) * SIM_SPEED));
  return { order_id: o.id, status, eta_minutes_remaining: left, total: o.total, items: JSON.parse(o.items), timeline: [...STAGES] as string[], cancellable: !["OUT_FOR_DELIVERY", "DELIVERED", "CANCELLED"].includes(status) };
}
export function cancelOrder(userId: string, orderId: string) {
  const t = trackOrder(userId, orderId);
  if (!t.cancellable) throw new GuardError("NOT_CANCELLABLE", `Order is ${t.status} and can no longer be cancelled`);
  db.prepare("UPDATE orders SET cancelled=1,status='CANCELLED' WHERE id=? AND user_id=?").run(orderId, userId);
  return trackOrder(userId, orderId);
}
export const listOrders = (userId: string) => (db.prepare("SELECT id FROM orders WHERE user_id=? ORDER BY placed_at DESC LIMIT 20").all(userId) as any[]).map((r) => trackOrder(userId, r.id));

// ---------- G2: preference memory from past orders ----------
export function usualOrder(userId: string) {
  const rows = db.prepare("SELECT restaurant_id, items FROM orders WHERE user_id=? AND cancelled=0 ORDER BY placed_at DESC LIMIT 20").all(userId) as any[];
  if (!rows.length) return null;
  const count = new Map<string, number>(); rows.forEach((r) => count.set(r.restaurant_id, (count.get(r.restaurant_id) ?? 0) + 1));
  const [rid, times] = [...count.entries()].sort((a, b) => b[1] - a[1])[0];
  const last = rows.find((r) => r.restaurant_id === rid)!, r = getRest(rid);
  return { restaurant_id: rid, restaurant_name: r?.name as string, times, items: (JSON.parse(last.items) as any[]).map((i) => ({ dish_id: i.dish_id, name: i.name, qty: i.qty })) };
}
