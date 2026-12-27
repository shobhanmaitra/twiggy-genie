import express from "express";
import { rateLimit } from "express-rate-limit";
import { z } from "zod";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { seed } from "./seed";
import * as S from "./service";
import { buildMcp } from "./mcp";
import { runTurn, resetSession } from "./agent";

seed();
const app = express();
app.use(express.json({ limit: "100kb" }));
app.get("/health", (_q, r) => { r.json({ ok: true }); });

const Profile = z.object({ diet: z.enum(["veg", "jain", "eggetarian", "nonveg"]).optional(), allergens: z.array(z.string()).max(20).optional(), city: z.string().optional(), lat: z.number().min(-90).max(90).optional(), lng: z.number().min(-180).max(180).optional(), budget: z.number().int().positive().max(100000).optional(), address: z.string().max(300).optional() });
const wrap = (fn: (q: any, r: any) => any) => (q: any, r: any) => {
  try { r.json(fn(q, r)); } catch (e: any) {
    if (e instanceof S.GuardError) return r.status(e.code === "AUTH" ? 401 : e.code === "NOT_FOUND" ? 404 : 409).json({ error: { code: e.code, message: e.message, ...e.extra } });
    if (e instanceof z.ZodError) return r.status(400).json({ error: { code: "BAD_REQUEST", message: e.issues.map((i) => i.path.join(".") + ": " + i.message).join("; ") } });
    if (String(e?.message).includes("UNIQUE")) return r.status(409).json({ error: { code: "EXISTS", message: "Email already registered" } });
    console.error(e); r.status(500).json({ error: { code: "INTERNAL", message: "Internal error" } });
  }
};
const auth: express.RequestHandler = (q: any, r, next) => {
  const t = /^Bearer (.+)$/.exec(q.headers.authorization || "")?.[1], u = t && S.userByToken(t);
  if (!u) return void r.status(401).set("WWW-Authenticate", 'Bearer realm="twiggy"').json({ error: { code: "AUTH", message: "Missing or invalid bearer token" } });
  q.user = u; next();
};

// ---- auth + profile (M1)
const authLimit = rateLimit({ windowMs: 60_000, limit: 30 });
app.post("/api/auth/signup", authLimit, wrap((q) => { const b = z.object({ email: z.string().email(), password: z.string().min(8) }).and(Profile).parse(q.body); const { email, password, ...p } = b; return S.createUser(email, password, p as any); }));
app.post("/api/auth/login", authLimit, wrap((q) => { const b = z.object({ email: z.string().email(), password: z.string() }).parse(q.body); return S.login(b.email, b.password); }));
app.get("/api/me", auth, wrap((q) => q.user));
app.put("/api/me", auth, wrap((q) => S.updateProfile(q.user.id, Profile.parse(q.body) as any)));

// ---- eval contract
app.post("/api/eval/token", rateLimit({ windowMs: 60_000, limit: 300 }), wrap((q) => {
  if (process.env.EVAL_TOKEN_ENABLED === "false") throw new S.GuardError("NOT_FOUND", "disabled");
  const p = Profile.parse(q.body ?? {});
  return { token: S.createUser(`eval_${Date.now()}_${Math.random().toString(36).slice(2)}@eval.local`, null, p as any).token };
}));

// ---- commerce API (M2); same service layer as MCP
app.get("/api/restaurants", auth, wrap((q) => { const x = q.query, n = (v: any) => (v === undefined || v === "" ? undefined : +v); return S.searchRestaurants(q.user.id, { query: x.q, cuisine: x.cuisine, veg_only: x.veg === "true" || undefined, max_price: n(x.max_price), min_rating: n(x.min_rating), max_eta_min: n(x.max_eta), min_spice: n(x.min_spice), max_spice: n(x.max_spice), include_closed: x.include_closed === "true" }); }));
app.get("/api/restaurants/:id/menu", auth, wrap((q) => S.getMenu(q.user.id, q.params.id, { safe_only: q.query.safe_only === "true" })));
app.get("/api/cart", auth, wrap((q) => S.viewCart(q.user.id)));
app.post("/api/cart/items", auth, wrap((q) => S.addToCart(q.user.id, z.object({ dish_id: z.string(), quantity: z.number().int().optional(), mode: z.enum(["add", "set"]).optional(), replace_cart: z.boolean().optional(), max_total: z.number().positive().optional() }).parse(q.body))));
app.post("/api/orders/preview", auth, wrap((q) => S.previewOrder(q.user.id, z.object({ max_total: z.number().positive().optional() }).parse(q.body ?? {}))));
app.post("/api/orders", auth, wrap((q) => S.placeOrder(q.user.id, z.object({ confirmation_id: z.string(), confirm_high_value: z.boolean().optional() }).parse(q.body))));
app.get("/api/orders", auth, wrap((q) => ({ orders: S.listOrders(q.user.id) })));
app.get("/api/orders/:id", auth, wrap((q) => S.trackOrder(q.user.id, q.params.id)));
app.post("/api/orders/:id/cancel", auth, wrap((q) => S.cancelOrder(q.user.id, q.params.id)));
// G3: live tracking over SSE
app.get("/api/orders/:id/stream", auth, (q: any, r) => {
  r.set({ "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" }); r.flushHeaders();
  let last = "";
  const tick = () => { try { const t = S.trackOrder(q.user.id, q.params.id), k = t.status + t.eta_minutes_remaining; if (k !== last) { last = k; r.write(`data: ${JSON.stringify(t)}\n\n`); } if (["DELIVERED", "CANCELLED"].includes(t.status)) { clearInterval(iv); r.end(); } } catch { clearInterval(iv); r.end(); } };
  const iv = setInterval(tick, 1000); tick(); q.on("close", () => clearInterval(iv));
});

// ---- Genie chat: SSE stream of agent events. The agent talks to /mcp like any other MCP client.
app.post("/api/chat", auth, rateLimit({ windowMs: 60_000, limit: 40 }), async (q: any, r) => {
  const b = z.object({ message: z.string().max(2000).default(""), confirm: z.boolean().optional() }).safeParse(q.body);
  if (!b.success || (!b.data.message && !b.data.confirm)) return void r.status(400).json({ error: { code: "BAD_REQUEST", message: "message required" } });
  r.set({ "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" }); r.flushHeaders();
  await runTurn(q.headers.authorization.slice(7), q.user.id, b.data.message, { confirm: b.data.confirm }, (e) => r.write(`data: ${JSON.stringify(e)}\n\n`));
  r.end();
});
app.post("/api/chat/reset", auth, wrap((q) => { resetSession(q.user.id); return { ok: true }; }));
app.use(express.static("public"));

// ---- MCP (M3): stateless Streamable HTTP, one server instance per request bound to the caller
app.post("/mcp", auth, async (q: any, r) => {
  const server = buildMcp(q.user.id), transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  r.on("close", () => { transport.close(); server.close(); });
  await server.connect(transport); await transport.handleRequest(q, r, q.body);
});
app.all("/mcp", (_q, r) => { r.status(405).json({ jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed" }, id: null }); });

export const start = (port = +(process.env.PORT || 3000)) => app.listen(port, () => console.log("twiggy on", port));
if (process.argv[1]?.endsWith("server.ts")) start();
export default app;
