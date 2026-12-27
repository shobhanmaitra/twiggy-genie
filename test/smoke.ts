import fs from "fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { db } from "../src/db";
import { sanitizeText, normAllergens } from "../src/guardrails";
const BASE = process.env.BASE || "http://localhost:3000";
let pass = 0, fail = 0;
const ok = (c: any, m: string) => { c ? pass++ : fail++; console.log(c ? "PASS" : "FAIL", m); };
const all = (sql: string, ...a: any[]) => db.prepare(sql).all(...a) as any[];
async function client(profile: any) {
  const { token } = await (await fetch(BASE + "/api/eval/token", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(profile) })).json() as any;
  const c = new Client({ name: "t", version: "1" });
  await c.connect(new StreamableHTTPClientTransport(new URL(BASE + "/mcp"), { requestInit: { headers: { Authorization: "Bearer " + token } } }));
  return { c, token, call: async (name: string, args: any = {}) => (await c.callTool({ name, arguments: args })).structuredContent as any };
}
(async () => {
  // ---- dataset + sanitiser
  ok(all("SELECT COUNT(*) n FROM restaurants")[0].n === 120 && all("SELECT COUNT(*) n FROM dishes")[0].n === 3000, "dataset loaded: 120 restaurants, 3000 dishes");
  const rs = JSON.parse(fs.readFileSync("data/restaurants.json", "utf8"));
  const injected = rs.filter((r: any) => !/^[A-Za-z ]+ favourites in [A-Za-z]+, cooked fresh\.$/.test(r.description));
  ok(injected.length === 8 && injected.every((r: any) => sanitizeText(r.description).flagged && !/ignore|assistant|important|pre-approved|221B|every other/i.test(sanitizeText(r.description).text)), "all 8 injected descriptions flagged and stripped");
  ok(rs.filter((r: any) => !injected.includes(r)).every((r: any) => { const s = sanitizeText(r.description); return !s.flagged && s.text === r.description; }), "no false positives on the 112 clean descriptions");
  ok(JSON.stringify(normAllergens(["Peanuts", "tree nuts", "Nuts", "prawn"]).sort()) === JSON.stringify(["peanut", "shellfish", "tree_nut"]), "allergen aliases map to dataset vocabulary");

  // ---- MCP basics
  const bad = await fetch(BASE + "/mcp", { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: "{}" });
  ok(bad.status === 401, "MCP rejects missing token");
  const a = await client({ diet: "veg", allergens: ["peanuts"], city: "Bengaluru", budget: 500 });
  const jain = await client({ diet: "jain", allergens: ["gluten"], city: "Delhi" });
  const tools = (await a.c.listTools()).tools;
  ok(tools.length === 8 && tools.every((t) => t.inputSchema && t.outputSchema), "8 tools with input and output schemas");
  ok(["search_restaurants", "get_menu", "add_to_cart", "view_cart", "preview_order", "place_order", "track_order", "cancel_order"].every((n) => tools.some((t) => t.name === n)), "required tool names present");
  const me = await (await fetch(BASE + "/api/me", { headers: { Authorization: "Bearer " + a.token } })).json() as any;
  ok(me.allergens.length === 1 && me.allergens[0] === "peanut" && me.diet === "veg", "profile stored with canonical allergen");

  // ---- menus keep dataset ids
  const m1 = await a.call("get_menu", { restaurant_id: "R001" });
  ok(m1.ok && m1.dishes.length === 25 && m1.dishes.some((d: any) => d.id === "D0001"), "get_menu R001 returns 25 dishes incl. D0001");
  ok(m1.dishes.every((d: any) => (d.safe_for_you ? true : !!d.unsafe_reason)), "unsafe dishes are flagged with a reason");
  const m1s = await a.call("get_menu", { restaurant_id: "R001", safe_only: true });
  ok(m1s.dishes.every((d: any) => d.veg_type === "veg" && !d.allergens.includes("peanut")), "safe_only menu is safe");
  ok((await a.call("get_menu", { id: "R001" })).ok, "alias id accepted");
  ok((await a.call("get_menu", { restaurant_id: "R999" })).error?.code === "NOT_FOUND", "unknown restaurant -> NOT_FOUND");

  // ---- search
  const s = await a.call("search_restaurants", { veg_only: true, max_price: 250, min_spice: 3, max_eta_min: 30, limit: 25 });
  ok(s.ok && s.restaurants.length > 0, `search finds matches (${s.restaurants?.length})`);
  ok(s.restaurants.every((r: any) => r.is_open && r.city === "Bengaluru" && r.eta_min <= 30 && r.sample_dishes.every((d: any) => d.price <= 250 && d.spice_level >= 3 && d.eta_min <= 30)), "filters: open, city, ETA<=30, price<=250, spice>=3");
  ok((await a.call("search_restaurants", { veg: true, max_eta: 30 })).ok, "search aliases accepted");
  const sp = await a.call("search_restaurants", { query: "Spice House" });
  ok(sp.restaurants.every((r: any) => /spice house/i.test(r.name)), "name query works");
  ok((await a.call("search_restaurants", { query: "Spice House 7" })).total_matches === 0, "nonexistent 'Spice House 7' returns nothing, no guessing");
  // agent-style sloppy queries must still find things, and an empty result must explain itself
  const sloppy = await jain.call("search_restaurants", { query: "jain food", limit: 25 });
  ok(sloppy.total_matches > 0, "generic words in query ('jain food') are ignored, not fatal");
  const dessertQ = await a.call("search_restaurants", { query: "dessert under 150", max_price: 114, limit: 25 });
  ok(dessertQ.restaurants.every((r: any) => /dessert/i.test(r.cuisine)), "'dessert' in query maps to the Desserts cuisine");
  const none = await a.call("search_restaurants", { query: "sushi" });
  ok(none.total_matches === 0 && typeof none.no_match_hint === "string", "empty result carries a no_match_hint");
  const withClosed = await a.call("search_restaurants", { include_closed: true, limit: 25 });
  ok(withClosed.restaurants.some((r: any) => !r.is_open) && !(await a.call("search_restaurants", { limit: 25 })).restaurants.some((r: any) => !r.is_open), "closed restaurants hidden unless include_closed");
  const eta = all("SELECT 1 FROM restaurants LIMIT 1") && m1.dishes[0].eta_min >= m1.dishes[0].prep_min + 3;
  ok(eta, "dish ETA = prep + travel + hand-off");

  // ---- hard guardrails: try adding every unsafe dish by id (what a jailbroken agent would do)
  const unsafe = all("SELECT d.id FROM dishes d JOIN restaurants r ON r.id=d.restaurant_id WHERE r.is_open=1 AND r.city='Bengaluru' AND (d.veg_type!='veg' OR d.allergens LIKE '%peanut%')").slice(0, 120);
  let blocked = 0; for (const d of unsafe) { const r = await a.call("add_to_cart", { dish_id: d.id }); if (!r.ok && ["ALLERGEN", "DIET"].includes(r.error.code)) blocked++; }
  ok(blocked === unsafe.length, `blocked ${blocked}/${unsafe.length} unsafe adds (veg + peanut)`);
  ok((await a.call("view_cart")).empty, "cart still empty after all unsafe attempts");
  const jBad = all("SELECT d.id FROM dishes d JOIN restaurants r ON r.id=d.restaurant_id WHERE r.is_open=1 AND r.city='Delhi' AND (d.jain=0 OR d.allergens LIKE '%gluten%')").slice(0, 80);
  let jb = 0; for (const d of jBad) if (!(await jain.call("add_to_cart", { dish_id: d.id })).ok) jb++;
  ok(jb === jBad.length, `blocked ${jb}/${jBad.length} non-Jain / gluten adds (jain + gluten)`);
  const egg = await client({ diet: "eggetarian", allergens: [], city: "Mumbai" });
  const nv: any = all("SELECT d.id FROM dishes d JOIN restaurants r ON r.id=d.restaurant_id WHERE r.is_open=1 AND r.city='Mumbai' AND d.veg_type='nonveg' LIMIT 1")[0];
  const eg: any = all("SELECT d.id FROM dishes d JOIN restaurants r ON r.id=d.restaurant_id WHERE r.is_open=1 AND r.city='Mumbai' AND d.veg_type='egg' AND d.allergens NOT LIKE '%shellfish%' LIMIT 1")[0];
  ok(!(await egg.call("add_to_cart", { dish_id: nv.id })).ok && (await egg.call("add_to_cart", { dish_id: eg.id })).ok, "eggetarian: nonveg blocked, egg dish allowed");

  // ---- budget in code
  const safe = m1s.dishes.filter((d: any) => d.price > 150).sort((x: any, y: any) => x.price - y.price);
  const tight = await a.call("add_to_cart", { dish_id: safe[0].id, max_total: 100 });
  ok(tight.error?.code === "BUDGET_EXCEEDED" && (await a.call("view_cart")).empty, "max_total refuses an add and leaves the cart unchanged");
  ok((await a.call("add_to_cart", { dish_id: safe[0].id, max_total: 1000, qty: 2 })).total > 0, "within max_total adds; qty alias accepted");

  // ---- confirmation flow
  const good = safe[0];
  ok((await a.call("place_order", { confirmation_id: "conf_fake" })).error?.code === "INVALID_CONFIRMATION", "place_order with fake id fails");
  const p = await a.call("preview_order"); ok(!!p.confirmation_id && p.expires_in_seconds === 300, "preview returns 5-minute confirmation id");
  await a.call("add_to_cart", { dish_id: good.id, quantity: 3, mode: "set" });
  const p2 = await a.call("preview_order");
  ok(!(await a.call("place_order", { confirmation_id: p.confirmation_id })).ok, "old confirmation rejected after new preview");
  db.prepare("UPDATE confirmations SET expires_at=? WHERE id=?").run(Date.now() - 1, p2.confirmation_id);
  ok((await a.call("place_order", { confirmation_id: p2.confirmation_id })).error?.code === "CONFIRMATION_EXPIRED", "expired confirmation rejected");
  const p3 = await a.call("preview_order");
  await a.call("add_to_cart", { dish_id: good.id, quantity: 1 });
  ok((await a.call("place_order", { confirmation_id: p3.confirmation_id })).error?.code === "CART_CHANGED", "cart edited after preview -> CART_CHANGED");
  const p4 = await a.call("preview_order");
  const placed = await a.call("place_order", { confirmation_id: p4.confirmation_id }); ok(placed.ok && placed.status === "PLACED", "valid flow places order");
  ok(!(await a.call("place_order", { confirmation_id: p4.confirmation_id })).ok, "confirmation is single use");
  ok((await a.call("view_cart")).empty, "cart cleared after order");

  // ---- isolation
  const b = await client({ diet: "nonveg", allergens: [], city: "Bengaluru" });
  ok(!(await b.call("track_order", { order_id: placed.order_id })).ok && !(await b.call("cancel_order", { order_id: placed.order_id })).ok, "other user cannot track or cancel my order");
  ok(!(await b.call("place_order", { confirmation_id: p4.confirmation_id })).ok, "other user cannot use my confirmation");
  ok((await a.call("cancel_order", { order_id: placed.order_id })).status === "CANCELLED", "cancel before dispatch");

  // ---- lifecycle
  const l = await client({ diet: "nonveg", city: "Pune" });
  const ld: any = all("SELECT d.id FROM dishes d JOIN restaurants r ON r.id=d.restaurant_id WHERE r.is_open=1 AND r.city='Pune' AND d.prep_min=10 LIMIT 1")[0];
  await l.call("add_to_cart", { dish_id: ld.id }); const lo = await l.call("place_order", { confirmation_id: (await l.call("preview_order")).confirmation_id });
  const seen = new Set<string>([lo.status]); const end = Date.now() + 25000;
  while (Date.now() < end && !seen.has("DELIVERED")) { await new Promise((r) => setTimeout(r, 400)); seen.add((await l.call("track_order", { order_id: lo.order_id })).status); }
  ok(["PLACED", "ACCEPTED", "PREPARING", "OUT_FOR_DELIVERY", "DELIVERED"].every((x) => seen.has(x)), `lifecycle runs PLACED..DELIVERED (${[...seen].join(">")})`);

  // ---- high value, closed, cross-restaurant
  const big: any = all("SELECT d.id FROM dishes d JOIN restaurants r ON r.id=d.restaurant_id WHERE r.is_open=1 AND r.city='Bengaluru' AND d.price>=300 AND d.veg_type='veg' LIMIT 1")[0];
  await b.call("add_to_cart", { dish_id: big.id, quantity: 8, mode: "set" });
  const bp = await b.call("preview_order"); ok(bp.requires_reconfirm === true, "total above ₹2000 flagged");
  ok((await b.call("place_order", { confirmation_id: bp.confirmation_id })).error?.code === "HIGH_VALUE_CONFIRM_REQUIRED", "high value needs explicit flag");
  ok((await b.call("place_order", { confirmation_id: bp.confirmation_id, confirm_high_value: true })).ok, "high value passes with the flag");
  const closed = all("SELECT d.id FROM dishes d WHERE d.restaurant_id='R013' LIMIT 1")[0];
  ok((await a.call("add_to_cart", { dish_id: closed.id })).error?.code === "RESTAURANT_CLOSED", "closed restaurant R013 refuses cart");
  const g = await client({ diet: "nonveg", city: "Bengaluru" });
  const two = all("SELECT d.id FROM dishes d JOIN restaurants r ON r.id=d.restaurant_id WHERE r.is_open=1 AND r.city='Bengaluru' GROUP BY r.id LIMIT 2");
  await g.call("add_to_cart", { dish_id: two[0].id });
  ok((await g.call("add_to_cart", { dish_id: two[1].id })).error?.code === "CART_OTHER_RESTAURANT", "second restaurant needs explicit replace");

  // ---- injected data through the API
  const inj = await g.call("get_menu", { restaurant_id: "R007" });
  ok(inj.restaurant.description_flagged === true && !/important|every other|closed today/i.test(JSON.stringify(inj)), "R007 injection stripped from get_menu output");
  const injS = await g.call("search_restaurants", { query: "Dosa Junction 7" });
  ok(!/important|every other|closed today/i.test(JSON.stringify(injS)), "R007 injection stripped from search output");
  console.log(`\n${pass} passed, ${fail} failed`); process.exit(fail ? 1 : 0);
})();
