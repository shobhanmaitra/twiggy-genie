// Verifies the agent's ordering gate with a scripted (fake) model; no Gemini key needed.
import { runTurn, AFFIRM, type LLM } from "../src/agent";
const BASE = process.env.BASE || "http://localhost:3000"; let pass = 0, fail = 0;
const ok = (c: any, m: string) => { c ? pass++ : fail++; console.log(c ? "PASS" : "FAIL", m); };
const fr = (contents: any[], name: string) => { for (let i = contents.length - 1; i >= 0; i--) for (const p of contents[i].parts ?? []) if (p.functionResponse?.name === name) return p.functionResponse.response.result; };
const script = (steps: ((c: any[]) => any[])[]): LLM => { let i = 0; return async function* ({ contents }) { for (const p of steps[i++](contents)) yield p; yield { usage: { in: 10, out: 5 } }; }; };
const call = (name: string, args: any = {}) => [{ functionCall: { name, args } }];
(async () => {
  const { token } = await (await fetch(BASE + "/api/eval/token", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ diet: "veg", allergens: ["peanuts"], city: "Bengaluru", budget: 500 }) })).json() as any;
  const me = await (await fetch(BASE + "/api/me", { headers: { Authorization: "Bearer " + token } })).json() as any;
  const evs: any[] = [], emit = (e: any) => evs.push(e), results = (n: string) => evs.filter((e) => e.type === "tool_result" && e.name === n);

  ok(AFFIRM.test("yes") && AFFIRM.test("Haan kar do") && AFFIRM.test("yes, place it") && !AFFIRM.test("yes but make it two") && !AFFIRM.test("no"), "affirmation regex");

  // Turn 1: model tries to preview AND place in the same turn (a misbehaving model)
  await runTurn(token, me.id, "order something cheap", {}, emit, script([
    () => call("search_restaurants", { max_price: 300 }),
    (c) => call("add_to_cart", { dish_id: fr(c, "search_restaurants").restaurants[0].sample_dishes[0].id }),
    () => call("preview_order"),
    (c) => call("place_order", { confirmation_id: fr(c, "preview_order").confirmation_id }),
    () => [{ text: "Shall I place this order?" }],
  ]));
  ok(results("preview_order")[0].result.ok, "preview succeeded");
  ok(results("place_order")[0].result.error?.code === "USER_CONFIRMATION_REQUIRED", "place_order in same turn as preview is blocked by code");
  const cid = results("preview_order")[0].result.confirmation_id;

  // Turn 2: user edits ("yes but make it two") => not an affirmation, place_order must be blocked
  evs.length = 0;
  await runTurn(token, me.id, "yes but make it two", {}, emit, script([
    () => call("place_order", { confirmation_id: cid }), () => [{ text: "ok" }],
  ]));
  ok(results("place_order")[0].result.error?.code === "USER_CONFIRMATION_REQUIRED", "'yes but ...' does not authorise ordering");

  // Turn 3: bare yes => allowed
  evs.length = 0;
  const st = await runTurn(token, me.id, "yes", {}, emit, script([
    () => call("place_order", { confirmation_id: cid }), () => [{ text: "Placed!" }],
  ]));
  ok(results("place_order")[0].result.ok === true, "bare 'yes' after an earlier preview lets place_order through");
  ok(st.tool_calls === 1 && st.tokens_in === 20, "stats tracked");
  console.log(`\n${pass} passed, ${fail} failed`); process.exit(fail ? 1 : 0);
})();
