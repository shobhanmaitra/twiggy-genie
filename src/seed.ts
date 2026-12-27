import fs from "fs";
import path from "path";
import { db } from "./db";
import { normAllergens } from "./guardrails";

const DATA = process.env.DATA_DIR || path.join(process.cwd(), "data");
/** Loads the organiser dataset (restaurants.json + dishes.json) once. Ids (R001, D0001) are kept verbatim. */
export function seed(force = false) {
  const n = (db.prepare("SELECT COUNT(*) c FROM restaurants").get() as any).c;
  if (n > 0 && !force) return;
  const rs = JSON.parse(fs.readFileSync(path.join(DATA, "restaurants.json"), "utf8"));
  const ds = JSON.parse(fs.readFileSync(path.join(DATA, "dishes.json"), "utf8"));
  const insR = db.prepare("INSERT INTO restaurants VALUES(?,?,?,?,?,?,?,?,?,?,?)");
  const insD = db.prepare("INSERT INTO dishes VALUES(?,?,?,?,?,?,?,?,?,?)");
  db.transaction(() => {
    db.exec("DELETE FROM cart_items; DELETE FROM confirmations; DELETE FROM orders; DELETE FROM dishes; DELETE FROM restaurants;");
    for (const r of rs) insR.run(r.id, r.name, r.cuisine, r.city, r.lat, r.lng, r.rating, r.price_band, r.open_hours, r.is_open ? 1 : 0, r.description);
    for (const d of ds) insD.run(d.id, d.restaurant_id, d.name, Math.round(d.price), d.veg_type, d.jain_friendly ? 1 : 0, d.spice_level, JSON.stringify(normAllergens(d.allergens)), d.prep_minutes, d.rating);
  })();
}
if (process.argv[1]?.endsWith("seed.ts")) { seed(true); console.log("seeded", db.prepare("SELECT (SELECT COUNT(*) FROM restaurants) restaurants,(SELECT COUNT(*) FROM dishes) dishes").get()); }
