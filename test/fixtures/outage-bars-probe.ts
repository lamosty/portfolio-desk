import { mock } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const mode = process.argv[2]!, restarted = mode === "restart", dir = restarted ? process.argv[3]! : mkdtempSync(join(tmpdir(), "desk-outage-bars-"));
process.env.DESK_DATA_DIR = join(dir, "desk"); process.env.OML_DIR = join(dir, "absent"); process.env.MARKETDATA_API_TOKEN = "synthetic";
const now = Date.parse("2026-09-30T22:00:00Z"), NativeDate = Date, reset = "2026-10-01T13:30:00.000Z";
globalThis.Date = new Proxy(NativeDate, { construct: (target, args) => Reflect.construct(target, args.length ? args : [now]), get: (target, key) => key === "now" ? () => now : Reflect.get(target, key) });
const put = (path: string, body: unknown) => { mkdirSync(join(path, ".."), { recursive: true }); writeFileSync(path, JSON.stringify(body)); };
const names = ["BENCH", ...Array.from({ length: 164 }, (_, i) => `SYN${String(i).padStart(3, "0")}`)];
if (!restarted) put(join(dir, "desk/desk.config.json"), { benchmark: "BENCH", universesFile: "universes.json", marketdata: { dailyBudget: ["normal", "live-account", "connected-day-cap", "account-handshake"].includes(mode) ? 1000 : 5, reserveFloor: 3 } });
if (!restarted) put(join(dir, "desk/universes.json"), { universes: { synthetic: names } });
const bar = (date: string, close: number) => ({ date, open: close, high: close, low: close, close, volume: 100, provenance: { source: "synthetic", fetchedAt: "2026-09-29T22:00:00Z", adjustment: "split-adjusted price; dividends unadjusted" } });
if (!restarted) for (const symbol of names) put(join(dir, `desk/market-history/${symbol.toLowerCase()}.json`), { series: { TRADES: [bar("2026-09-29", 100)] } });
const log = join(dir, "desk/logs/marketdata.jsonl"); mkdirSync(join(log, ".."), { recursive: true });
let balance = mode === "floor" ? 10 : 5000;
if (!restarted) appendFileSync(log, JSON.stringify({ at: "2026-09-30T21:00:00Z", consumed: 1, remaining: ["bootstrap", "first-bootstrap"].includes(mode) ? undefined : balance, ...(mode !== "first-bootstrap" ? { reset } : {}) }) + "\n");
if (mode === "connected-day-cap") appendFileSync(log, JSON.stringify({ at: "2026-09-30T21:01:00Z", consumed: 2000, purpose: "outage-bars", providerDay: reset }) + "\n");
if (["lost-response", "lost-reserve"].includes(mode)) appendFileSync(log, JSON.stringify({ at: "2026-09-30T21:01:00Z", consumed: mode === "lost-response" ? 1999 : 1998, purpose: "outage-bars", providerDay: reset }) + "\n");
if (["prior-sweep", "transition"].includes(mode)) {
  if (mode === "prior-sweep") appendFileSync(log, JSON.stringify({ at: "2026-09-30T20:00:00Z", consumed: 150, path: "/v1/stocks/candles/D/OLD/", reset }) + "\n");
  appendFileSync(log, JSON.stringify({ at: "2026-09-30T21:01:00Z", consumed: mode === "prior-sweep" ? 1849 : 1998, purpose: "outage-bars", providerDay: reset }) + "\n");
}
if (["repeat", "reset", "bootstrap"].includes(mode)) {
  const providerDay = mode === "reset" ? "2026-09-30T13:30:00.000Z" : reset;
  appendFileSync(log, JSON.stringify({ at: "2026-09-30T21:01:00Z", consumed: mode === "bootstrap" ? 1999 : 1998, purpose: "outage-bars", providerDay }) + "\n");
  if (mode !== "bootstrap") appendFileSync(log, JSON.stringify({ at: "2026-09-30T21:02:00Z", id: "crashed", reserved: 1, purpose: "outage-bars", providerDay }) + "\n");
}
let accountAttempted = false;
mock.module("../../src/data/public-bars", () => ({ publicDailyBars: async () => { throw new Error("Synthetic public source unavailable"); } }));
mock.module("../../src/data/ibkr", () => ({ liveSnapshot: async () => { accountAttempted = true; if (mode === "live-account") return { fetchedAt: "2026-09-30T22:00:00Z", positions: [] }; throw new Error("Synthetic disconnected account"); } }));
let opens = 0, probes = 0;
mock.module("../../src/data/broker-endpoint", () => ({ requireBrokerOn: () => {}, probeBrokerEndpoint: async () => {
  probes++;
  return { status: (mode === "account-handshake" && !accountAttempted) || ["normal", "connected-day-cap", "live-account"].includes(mode) || (mode === "transition" && probes === 1) ? "connected" : "refused" };
} }));
mock.module("../../src/data/ibkr-bars", () => ({ IBKR_BAR_SPACING_MS: 1000, openIbkrBars: async () => { opens++; if (!["normal", "transition", "connected-day-cap"].includes(mode) || opens > 1) throw new Error("Synthetic no connection"); return ({ daily: async () => { throw new Error("Synthetic unavailable contract"); }, unavailable: ["normal", "transition"].includes(mode) ? undefined : "Synthetic disconnected broker", codes: [], close: () => {} }); } }));
let requests = 0;
globalThis.fetch = (async () => {
  requests++; balance--;
  if ((mode === "unknown" && requests === 2) || (["lost-response", "lost-reserve"].includes(mode) && requests === 1)) throw new Error("Synthetic provider connection failure");
  return Response.json({ s: "ok", t: [Date.parse("2026-09-29T04:00:00Z") / 1000, Date.parse("2026-09-30T04:00:00Z") / 1000], o: [100, 101], h: [100, 101], l: [100, 101], c: [100, 101], v: [100, 100] }, { headers: { "x-api-ratelimit-consumed": "1", "x-api-ratelimit-remaining": String(balance), "x-api-ratelimit-reset": String(Date.parse(reset) / 1000) } });
}) as unknown as typeof fetch;
try {
  const { collectBars } = await import("../../src/data/collect-bars"), md = await import("../../src/data/marketdata");
  const first = await collectBars({ ...(["live-account", "account-handshake"].includes(mode) ? {} : { symbols: ["transition", "first-bootstrap"].includes(mode) ? ["BENCH"] : names }) }); const firstRequests = requests;
  const second = ["repeat", "prior-sweep", "transition"].includes(mode) ? await collectBars({ symbols: names }) : undefined;
  let restart: any;
  if (["lost-response", "lost-reserve"].includes(mode)) {
    const child = Bun.spawn([process.execPath, import.meta.path, "restart", dir], { env: { TMPDIR: process.env.TMPDIR!, DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!, DESK_HTTP_STATE_DIR: process.env.DESK_HTTP_STATE_DIR!, PATH: process.env.PATH!, HOME: process.env.HOME! }, stdout: "pipe", stderr: "pipe" });
    const out = await new Response(child.stdout).text(), err = await new Response(child.stderr).text();
    if (await child.exited || err) throw new Error("Synthetic restarted collector failed");
    restart = JSON.parse(out);
  }
  const beforeAnalyst = md.budgetStatus();
  let analystOK = false;
  if (mode === "complete") { await md.get("/synthetic/analyst", {}, { mode: false, ttlOpenMin: 0, ttlClosedMin: 0 }); analystOK = true; }
  const ledger = readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line));
  console.log(JSON.stringify({ restart, first, second, firstRequests, requests, beforeAnalyst, analystOK, afterAnalyst: md.budgetStatus(), totalCollection: md.outageBarBudget(), collectionCharges: ledger.filter(r => !r.reserved && r.purpose === "outage-bars").reduce((n, r) => n + (r.consumed ?? 1), 0) }));
} finally { if (!restarted) rmSync(dir, { recursive: true, force: true }); }
