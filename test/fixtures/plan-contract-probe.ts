import { mock } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
// A standing plan's fund the account no longer holds still gets its saved broker contract.
const dir = mkdtempSync(join(tmpdir(), "desk-plan-contract-"));
process.env.DESK_DATA_DIR = join(dir, "desk"); process.env.OML_DIR = join(dir, "absent"); process.env.MARKETDATA_API_TOKEN = "synthetic";
const now = Date.parse("2026-10-22T22:00:00Z"), NativeDate = Date;
globalThis.Date = new Proxy(NativeDate, { construct: (target, args) => Reflect.construct(target, args.length ? args : [now]), get: (target, key) => key === "now" ? () => now : Reflect.get(target, key) });
const put = (path: string, body: unknown) => { mkdirSync(join(path, ".."), { recursive: true }); writeFileSync(path, JSON.stringify(body)); };
put(join(dir, "desk/desk.config.json"), { timeZone: "Europe/Berlin", benchmark: "BENCH", universesFile: "universes.json", marketdata: { dailyBudget: 1000, reserveFloor: 3 } });
put(join(dir, "desk/universes.json"), { universes: { synthetic: ["BENCH"] } });
put(join(dir, "desk/standing-plans.json"), [{ name: "Synthetic plan", confirmedOn: "2026-01-01", firstWeek: "2026-02-16", weekStartDay: 1, timeZone: "Europe/Berlin",
  instruments: [{ symbol: "DEMOFUND", currency: "USD", conId: 4242 }, { symbol: "DEMOEUR", currency: "EUR" }], scoreSymbol: "DEMOFUND", averageBars: 2, rankBars: 30,
  weeklyBaseAmount: 75, currency: "EUR", table: [{ min: 0, max: 100.0000001, multiplier: 1 }], doneBand: [96, 104] }]);
mock.module("../../src/data/ibkr", () => ({ liveSnapshot: async () => ({ fetchedAt: "2026-10-22T22:00:00Z", positions: [] }) }));
mock.module("../../src/data/broker-endpoint", () => ({ requireBrokerOn: () => {}, probeBrokerEndpoint: async () => ({ status: "connected" }) }));
const asked: { symbol: string; contract?: unknown }[] = [];
const bar = (date: string) => ({ date, open: 100, high: 100, low: 100, close: 100, volume: 100 });
mock.module("../../src/data/ibkr-bars", () => ({ IBKR_BAR_SPACING_MS: 0, openIbkrBars: async () => ({
  daily: async (symbol: string, _from: string, _to: string, contract?: unknown) => { asked.push({ symbol, contract }); return contract ? [bar("2026-10-21"), bar("2026-10-22")] : []; },
  codes: [], close: () => {} }) }));
let requests = 0;
globalThis.fetch = (async () => { requests++; return Response.json({ s: "no_data" }); }) as unknown as typeof fetch;
try {
  const { collectBars } = await import("../../src/data/collect-bars");
  await collectBars({ symbols: ["DEMOFUND", "DEMOEUR"] });
  console.log(JSON.stringify({ asked, requests }));
} finally { rmSync(dir, { recursive: true, force: true }); }
