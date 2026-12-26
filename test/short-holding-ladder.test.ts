import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

// Every input is invented and uses a private data folder.
// Scratch is deliberately retained for the lead and the host's hourly tidy.
const root = mkdtempSync(join(tmpdir(), "money-regressions-"));
const previous = { DESK_DATA_DIR: process.env.DESK_DATA_DIR, OML_DIR: process.env.OML_DIR, DESK_ENV_FILE: process.env.DESK_ENV_FILE };
beforeAll(() => {
  process.env.DESK_DATA_DIR = root;
  process.env.OML_DIR = join(root, "source");
  process.env.DESK_ENV_FILE = join(root, "absent.env");
});
afterAll(() => {
  for (const [key, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
});
writeFileSync(join(root, "desk.config.json"), JSON.stringify({ timeZone: "Europe/Berlin", benchmark: "SPY", bookDir: join(root, "book"), marketdata: { dailyBudget: 0 } }));

test("a short share position does not inherit the long share forecast's positive return", async () => {
  const { buildLadder } = await import("../src/ladder");
  const date = "2031-04-12", view = { symbol: "AAA", expectedReturnPct: 20, horizon: "2032-04-12", evidenceDate: date, lossAtExitPct: 20,
    lossKind: "scenario" as const, lossPrice: 80, returnParts: [{ label: "Synthetic growth", pct: 25, basis: "model" as const }, { label: "Downside case", pct: -5, basis: "scenario" as const }] };
  const result = buildLadder({ today: date, steps: [], ideas: [], notes: [{ file: "check.md", title: "Synthetic", body: "Synthetic", source: "background", symbols: ["AAA"], sources: [], createdAt: `${date}T10:00:00Z`, ladderView: view }],
    snapshot: { account: "SYNTHETIC", fetchedAt: `${date}T09:00:00Z`, accounts: 1, baseCurrency: "USD", netLiquidation: 10000, totalCash: 11000, fx: {}, fills: [],
      positions: [{ symbol: "AAA", secType: "STK", currency: "USD", quantity: -100, marketPrice: 10, marketValue: -1000, avgCost: 10, unrealizedPnl: 0 }] } });
  const line = result.lines.find(row => row.symbol === "AAA")!;
  // A +20% underlying move loses the short money. Without a directional view, leave it unranked.
  expect(line).toMatchObject({ direction: "short", rank: null, perYearPct: null, horizonReturnPct: null, portfolioLossPct: null });
  expect(line.unranked).toContain("short holding");
  expect(line.view).toBeUndefined();
  expect(line.loss).toBeUndefined();
});
