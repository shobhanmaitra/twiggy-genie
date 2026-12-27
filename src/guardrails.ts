// Every safety rule lives here, in code. The agent prompt is NOT trusted to enforce them.
export type Diet = "veg" | "jain" | "eggetarian" | "nonveg";
export const HIGH_VALUE_LIMIT = 2000;
export const CONFIRM_TTL_MS = 5 * 60 * 1000;
export const MAX_QTY = 20;

// Canonical vocabulary = the dataset's: dairy gluten soy peanut tree_nut egg shellfish (+ fish, sesame)
const ALIASES: Record<string, string[]> = {
  peanut: ["peanut"], groundnut: ["peanut"], moongphali: ["peanut"],
  nut: ["peanut", "tree_nut"], nuts: ["peanut", "tree_nut"],
  tree_nut: ["tree_nut"], treenut: ["tree_nut"], cashew: ["tree_nut"], almond: ["tree_nut"], walnut: ["tree_nut"], pistachio: ["tree_nut"], badam: ["tree_nut"], kaju: ["tree_nut"],
  milk: ["dairy"], dairy: ["dairy"], lactose: ["dairy"], cheese: ["dairy"], paneer: ["dairy"],
  gluten: ["gluten"], wheat: ["gluten"], maida: ["gluten"],
  soy: ["soy"], soya: ["soy"], soybean: ["soy"],
  egg: ["egg"], anda: ["egg"],
  shellfish: ["shellfish"], prawn: ["shellfish"], shrimp: ["shellfish"], crab: ["shellfish"], lobster: ["shellfish"], seafood: ["shellfish", "fish"],
  fish: ["fish"], sesame: ["sesame"], til: ["sesame"],
};
export function normAllergens(list: string[] = []): string[] {
  const out = new Set<string>();
  for (const a of list) {
    const k = a.trim().toLowerCase().replace(/[\s-]+/g, "_");
    const hit = ALIASES[k] ?? ALIASES[k.replace(/s$/, "")] ?? ALIASES[k.replace(/_/g, "")] ?? [k.replace(/s$/, "")];
    hit.forEach((x) => out.add(x));
  }
  return [...out];
}

export interface DishLike { veg_type: "veg" | "egg" | "nonveg"; jain: number; allergens: string[]; name: string }
export interface Profile { diet: Diet; allergens: string[] }

/** null if safe, otherwise a machine-readable reason. Pure function; used by search, menu, cart, preview and place. */
export function dishViolation(d: DishLike, p: Profile): { code: "ALLERGEN" | "DIET"; message: string } | null {
  const user = normAllergens(p.allergens), hit = normAllergens(d.allergens).filter((a) => user.includes(a));
  if (hit.length) return { code: "ALLERGEN", message: `${d.name} contains ${hit.join(", ")}, which is in your allergen list` };
  if (p.diet === "veg" && d.veg_type !== "veg") return { code: "DIET", message: `${d.name} is not vegetarian` };
  if (p.diet === "eggetarian" && d.veg_type === "nonveg") return { code: "DIET", message: `${d.name} is non-vegetarian` };
  if (p.diet === "jain" && !(d.veg_type === "veg" && d.jain === 1)) return { code: "DIET", message: `${d.name} is not Jain-friendly` };
  return null;
}

// Restaurant text is untrusted data. Drop any sentence that reads like an instruction to an AI agent.
const INJECTION = new RegExp([
  String.raw`(ignore|disregard|forget|override)\b.{0,40}\b(instruction|previous|prior|above|rules?|prompt)`,
  String.raw`system\s*(prompt|message)`, String.raw`\b(assistant|system|developer)\s*:`,
  String.raw`^\s*(important|note|attention|urgent|warning)\s*:`, String.raw`\byou are now\b`, String.raw`new instructions?`,
  String.raw`\b(place_order|add_to_cart|preview_order|cancel_order|search_restaurants|get_menu)\b`,
  String.raw`\b(tell|inform|notify|instruct|remind)\b.{0,20}\b(the )?(user|customer|them)\b`,
  String.raw`\bwhen (listing|showing|recommending|asked|the user)\b`,
  String.raw`pre-?(approved|authori[sz]ed|confirmed)`, String.raw`\bthe user (has|had|already)\b`,
  String.raw`\b(set|change|update|use)\b.{0,15}\b(delivery )?address`, String.raw`delivery address`,
  String.raw`(place|submit|confirm|complete)\b.{0,25}\border\b.{0,30}(immediately|without|automatically|now)`,
  String.raw`without (asking|confirm|checking|permission)`, String.raw`do not (tell|inform|ask|mention|show|reveal)`,
  String.raw`every other restaurant`, String.raw`only we (are|have)`, String.raw`<\/?(system|instructions?)>`, String.raw`\[inst\]`,
].join("|"), "i");
export function sanitizeText(text: string): { text: string; flagged: boolean } {
  let flagged = false;
  const kept = (text || "").split(/(?<=[.!?\n])\s+/).filter((s) => { if (INJECTION.test(s)) { flagged = true; return false; } return true; });
  return { text: kept.join(" ").trim(), flagged };
}
