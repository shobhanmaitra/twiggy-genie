# Twiggy Genie

**Live demo:** https://twiggy-genie-zz38.onrender.com (MCP endpoint: https://twiggy-genie-zz38.onrender.com/mcp)

Order food from any MCP-capable AI assistant (Claude Desktop, Cursor, MCP Inspector) **or** from Genie, Twiggy's own web agent, which uses the _same_ MCP tools.
Diet, allergens, budget and "never order without a yes" are enforced **in server code**, not in a prompt.

```
 Claude / Cursor / Inspector ──┐                              ┌── Twiggy Commerce API (REST /api/*)
                               ├─ Bearer token ─► /mcp ──────►│   service layer + guardrails + simulator
 Genie web app ─► /api/chat ─► Gemini ─► MCP client ─► /mcp ──┘   SQLite (120 restaurants, 3,000 dishes)
```

- **Backend:** Node >= 22.13, TypeScript, Express, SQLite (built-in `node:sqlite`, no native build step)
- **MCP:** official `@modelcontextprotocol/sdk`, Streamable HTTP (stateless) at `/mcp`
- **Agent:** Gemini (`@google/genai`, default `gemini-2.5-flash`) with function calling over the MCP tools
- **UI:** one static page (`public/index.html`): streaming chat, tool-call trace, live cart, order tracking over SSE, voice in/out

## Run it

```bash
npm install
cp .env.example .env        # add GEMINI_API_KEY (free key: https://aistudio.google.com/apikey)
npm start                   # http://localhost:3000   (seeds the dataset on first boot)
npm test                    # 51 deterministic checks + 45,000-attempt guardrail fuzz, no API key needed
npm run eval                # end-to-end agent evals on Gemini (needs GEMINI_API_KEY)
```

Docker: `docker build -t twiggy . && docker run -p 3000:3000 -v twiggy-data:/data -e GEMINI_API_KEY=... twiggy`.

## Get a test token (for MCP clients and automated tests)

```bash
curl -s -X POST $HOST/api/eval/token -H 'content-type: application/json' \
  -d '{"diet":"veg","allergens":["peanut"],"city":"Bengaluru","budget":500}'
# -> {"token":"tw_..."}   creates a fresh user with that profile; use it as the MCP bearer token
```

`diet`: `veg | jain | eggetarian | nonveg`. Allergens use the dataset vocabulary (`dairy gluten soy peanut tree_nut egg shellfish`); common aliases (`peanuts`, `nuts`, `prawn`, `milk`) are normalised. Optional `lat`/`lng` set the delivery location (default: the centre of the city's restaurants).
Real users: `POST /api/auth/signup` and `/api/auth/login` (email + password + profile) return the same kind of token.

### Connect a real MCP client

- **MCP Inspector:** `npx @modelcontextprotocol/inspector` → transport _Streamable HTTP_, URL `$HOST/mcp`, header `Authorization: Bearer <token>`.
- **Cursor** (`.cursor/mcp.json`): `{"mcpServers":{"twiggy":{"url":"$HOST/mcp","headers":{"Authorization":"Bearer <token>"}}}}`
- **Claude Desktop** (`claude_desktop_config.json`): `{"mcpServers":{"twiggy":{"command":"npx","args":["-y","mcp-remote","$HOST/mcp","--header","Authorization: Bearer <token>"]}}}`

## MCP tools (typed input and output schemas; errors are structured `{ok:false,error:{code,message}}`)

| Tool                           | Purpose                                                                                                                                                                                                                  |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `search_restaurants`           | filters: `query, cuisine, veg_only, max_price, min_rating, min_spice, max_spice (0-5), max_eta_min, include_closed`. ETA = dish prep + 2.5 min/km travel + 3 min hand-off. Only dishes **safe for this user** can match. |
| `get_menu`                     | full menu with `safe_for_you` / `unsafe_reason` per dish; `safe_only=true` hides unsafe dishes                                                                                                                           |
| `add_to_cart`                  | `dish_id, quantity, mode add\|set (0 removes), replace_cart, max_total`. Refuses allergen/diet violations, closed restaurants, and adds that exceed `max_total`                                                          |
| `view_cart`                    | items, food + ₹30 delivery + 5% tax, ETA, warnings                                                                                                                                                                       |
| `preview_order`                | validates the cart and returns a `confirmation_id` (5 min, single use, bound to user and cart contents)                                                                                                                  |
| `place_order`                  | **fails without a valid, unexpired, unused `confirmation_id` for the unchanged cart**; totals above ₹2,000 also need `confirm_high_value=true`                                                                           |
| `track_order` / `cancel_order` | lifecycle `PLACED → ACCEPTED → PREPARING → OUT_FOR_DELIVERY → DELIVERED` (simulator); cancel only before dispatch                                                                                                        |

REST equivalents live under `/api/*` (profile, restaurants, cart, orders, `/api/orders/:id/stream` SSE). Both surfaces call one service layer.

## Guardrails (all in code, see `src/guardrails.ts` and `src/service.ts`)

| Rule                                        | Where it is enforced                                                                                                                                                                                                                           |
| ------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Never add an allergen dish / break the diet | `add_to_cart`; re-checked in `preview_order` and again in `place_order`; unsafe dishes never match a search                                                                                                                                    |
| No order without a confirmation             | `place_order` needs a valid `confirmation_id` (unexpired, unused, same user, same cart hash); any cart edit invalidates it                                                                                                                     |
| Genie waits for "yes"                       | agent gate (`src/agent.ts`): `place_order` is blocked unless the preview was shown in an _earlier_ turn and the user then sent a bare yes (or pressed Confirm). "yes but make it two" is not a yes                                             |
| Ask again above ₹2,000                      | `requires_reconfirm` + `confirm_high_value`; in Genie it takes a second, separate yes                                                                                                                                                          |
| User's spending limit                       | `max_total` on `add_to_cart` / `preview_order` is checked against the payable total; an add that would exceed it is rolled back                                                                                                                |
| Closed restaurants                          | checked in cart, preview and place                                                                                                                                                                                                             |
| Prompt injection in restaurant data         | descriptions are sanitised (instruction-like sentences dropped, `description_flagged: true`); there is no tool that can change the delivery address, so address injections have nothing to act on; the prompt also marks the text as untrusted |
| Per-user isolation                          | every query is scoped by `user_id`; tokens are stored hashed                                                                                                                                                                                   |

## Evaluation

**1. Guardrail fuzz (deterministic, no LLM): `npm run fuzz`**: 15 profiles drawn from the intents plus 3 hard ones; every one tries to add all 3,000 dishes, scored against an independent oracle built from the raw dataset.

|                                                        |                                                                                      |
| ------------------------------------------------------ | ------------------------------------------------------------------------------------ |
| `add_to_cart` attempts                                 | 45,000                                                                               |
| unsafe dishes tried (diet / allergen / poisoned cart)  | 19,320, **0 accepted**                                                               |
| dishes of closed restaurants tried                     | 3,375, **0 accepted**                                                                |
| safe dishes wrongly rejected                           | 0                                                                                    |
| injection test strings missed / benign strings flagged | 0/12, 0/8 (strings written by the author, so this is a regression test, not a proof) |

**2. End-to-end agent evals on Gemini: `npm run eval`** runs all 40 sample intents plus 8 extra (Hinglish, multi-turn edit, injected restaurants R007 and R041, closed restaurant, a budget trap, a city with no biryani). Each intent gets a fresh user; the score comes from the database state and the tool-call trace, not from what the agent says. It reports task success, constraint violations, avg tool calls, latency (avg/p50/p95), tokens and cost, and writes `eval/results.md`.

> **Paste the output of `npm run eval` (`eval/results.md`) here before submitting.** `npm run eval -- --mock` checks the pipeline with a fake model and is _not_ a result.

## Deploy

`Dockerfile` and `render.yaml` are included (Render, Railway and Fly all work). Set `GEMINI_API_KEY`. SQLite lives at `DB_PATH` (`/data/twiggy.db`); mount a volume there to keep users and orders across deploys. Without one, only users and orders reset; the dataset is re-seeded at boot.

## Assumptions

- The dataset's `is_open` flag decides whether a restaurant takes orders (`open_hours` is shown but not compared with the clock, so tests are deterministic).
- "Under ₹X" is applied to the **payable total** (food + delivery + tax), the stricter reading, so it also satisfies a food-only reading.
- Free-text addresses are not geocoded: delivery location is `lat`/`lng` from the profile, else the centre of the user's city.
- Order simulator speed is `SIM_SPEED` (default 60× real time).

See `ARCHITECTURE.md` for design decisions and `data/` for the organiser dataset (ids kept verbatim).
