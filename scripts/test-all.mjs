// Cross-platform test runner: starts a throwaway server on a fresh DB, runs every deterministic test, stops it.
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs"; import os from "node:os"; import path from "node:path";
const PORT = process.env.TEST_PORT || "3456", DB = path.join(os.tmpdir(), "twiggy-test.db"), BASE = `http://localhost:${PORT}`;
for (const s of ["", "-wal", "-shm"]) fs.rmSync(DB + s, { force: true });
const env = { ...process.env, PORT, DB_PATH: DB, BASE, NODE_OPTIONS: "--disable-warning=ExperimentalWarning" };
const run = (file) => spawnSync(process.execPath, ["--import", "tsx", file], { env, stdio: "inherit" }).status === 0;
const server = spawn(process.execPath, ["--import", "tsx", "src/server.ts"], { env, stdio: "ignore" });
let ok = false;
for (let i = 0; i < 60 && !ok; i++) { try { ok = (await fetch(BASE + "/health")).ok; } catch { await new Promise((r) => setTimeout(r, 500)); } }
if (!ok) { console.error("server did not start"); server.kill(); process.exit(1); }
let pass = true;
for (const [label, file] of [["tools, auth, guardrails, lifecycle", "test/smoke.ts"], ["agent ordering gate (fake model)", "test/agent-gate.ts"], ["guardrail fuzz (45k adds, no LLM)", "eval/guardrail-fuzz.ts"]]) { console.log(`\n== ${label} ==`); pass = run(file) && pass; }
server.kill(); console.log(pass ? "\nALL TESTS PASSED" : "\nSOME TESTS FAILED"); process.exit(pass ? 0 : 1);
