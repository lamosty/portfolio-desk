import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

// Every input is invented; each child has a synthetic HOME and refuses outside requests.
// Scratch is deliberately retained for the lead and the host's hourly tidy.
const root = mkdtempSync(join(tmpdir(), "money-regressions-"));
writeFileSync(join(root, "desk.config.json"), JSON.stringify({ timeZone: "Europe/Berlin", benchmark: "SPY", bookDir: join(root, "book"), marketdata: { dailyBudget: 0 } }));

async function probe(file: string, args: string[] = []) {
  const child = Bun.spawn([process.execPath, file, ...args], { cwd: join(import.meta.dir, ".."),
    env: { PATH: process.env.PATH!, HOME: root, TMPDIR: tmpdir(), DESK_ENV_FILE: join(root, "absent.env"), DESK_HTTP_STATE_DIR: root, DESK_HTTP_PACE_MS: "0" }, stdout: "pipe", stderr: "pipe" });
  const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  if (code !== 0) throw new Error(`Synthetic probe exited ${code}: ${err}`);
  return JSON.parse(out.trim().split("\n").at(-1)!);
}

test("the completed euro account return includes FX gains on unchanged dollar shares", async () => {
  const dir = join(root, "session-fx");
  for (const sub of ["market-history", "account-readings", "flex", "cache/bars"]) mkdirSync(join(dir, sub), { recursive: true });
  writeFileSync(join(dir, "desk.config.json"), JSON.stringify({ timeZone: "Europe/Berlin", benchmark: "SPY", bookDir: join(dir, "book"), marketdata: { dailyBudget: 0 } }));
  const dates = ["2026-11-19", "2026-11-20"];
  writeFileSync(join(dir, "market-history/aaa.json"), JSON.stringify({ series: { TRADES: dates.map(date => ({ date, open: 100, high: 100, low: 100, close: 100, complete: true,
    provenance: { source: "synthetic", adjustment: "unadjusted price; dividends unadjusted", session: "regular", currency: "USD", fetchedAt: `${date}T22:00:00Z` } })) } }));
  for (const [i, date] of dates.entries()) {
    const rate = i ? 1 : 0.9, fetchedAt = `${date}T21:00:00.000Z`;
    writeFileSync(join(dir, "account-readings", `${fetchedAt.replaceAll(":", "-")}.json`), JSON.stringify({ account: "SYNTHETIC", fetchedAt, accounts: 1,
      baseCurrency: "EUR", netLiquidation: 1000 * rate, totalCash: 0, fx: { EUR: 1, USD: rate }, fills: [],
      positions: [{ symbol: "AAA", secType: "STK", currency: "USD", quantity: 10, marketPrice: 100, marketValue: 1000, avgCost: 100, unrealizedPnl: 0 }] }));
  }
  const result = await probe("test/fixtures/account-opening-probe.ts", [dir, "2026-11-20T22:00:00.000Z", "review-fx"]);
  expect(result.session.return.pct).toBeCloseTo((1000 / 900 - 1) * 100, 1);
  expect(result.session.return.basis).toContain("Positions-and-fills attribution");
  expect(result.openWith).toContain("cash and deposits not counted");
}, 30_000);
