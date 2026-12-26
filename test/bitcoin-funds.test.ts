import { tmpdir } from "node:os";
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import { BITCOIN_FUNDS, formatBitcoinFunds, fundChanges, refreshBitcoinFunds, type FundObservation } from "../src/data/bitcoin-funds";
const now = Date.parse("2026-12-03T12:00:00Z"), source = { symbol: "FIX", url: "https://issuer.example/holdings", terms: "https://issuer.example/terms", allowed: true, reason: "Fixture permission" };
const row = (date: string, btc: number, shares: number | null = null): FundObservation => ({ symbol: "FIX", date, btc, shares, perShare: shares === null ? null : .1, source: source.url, readAt: now });
test("holdings proxies include fees, share creations differ, and missing weekdays are not daily flows", () => {
  expect(fundChanges([row("2026-11-30", 100), row("2026-12-01", 99)], "FIX")[0]).toMatchObject({ btc: -1, complete: true, basis: "reported holdings change including fees" });
  expect(fundChanges([row("2026-11-30", 100, 1000), row("2026-12-01", 99, 1010)], "FIX")[0]?.btc).toBe(1);
  expect(fundChanges([row("2026-11-30", 100), row("2026-12-02", 110)], "FIX")[0]?.complete).toBe(false);
  expect(fundChanges([row("2026-11-27", 100), row("2026-11-30", 110)], "FIX")[0]?.complete).toBe(true);
});
test("terms exclusions never request issuers, and failed permitted reads are attempted once per day", async () => {
  const scratch = join(tmpdir(), "desk-big-holders/tests"); mkdirSync(scratch, { recursive: true }); const root = mkdtempSync(join(scratch, "funds-")); let calls = 0;
  const request = async () => { calls++; return new Response("unavailable", { status: 503 }); };
  const blocked = await refreshBitcoinFunds({ root, now, signal: new AbortController().signal, request }); expect(calls).toBe(0);
  const line = formatBitcoinFunds(blocked, now); expect(BITCOIN_FUNDS.every(s => line.includes(`${s.symbol} not covered`))).toBe(true); expect(line).toContain("Total unavailable; 5-day sum unavailable");
  const options = { root, now, signal: new AbortController().signal, sources: [source], request, parse: () => row("2026-12-02", 100) };
  await refreshBitcoinFunds(options); await refreshBitcoinFunds(options); expect(calls).toBe(1);
});
test("yesterday and five trading observations total only complete issuers, alongside chain deltas", () => {
  const observations = ["2026-11-25", "2026-11-26", "2026-11-27", "2026-11-30", "2026-12-01", "2026-12-02"].map((d, n) => row(d, 100 + n));
  const line = formatBitcoinFunds({ version: 1, attempted: {}, observations, errors: [] }, now, [source], { FIX: -2e8 });
  expect(line).toContain("Total 1.00 BTC across 1/1 funds; 5-day sum 5.00 BTC across 1/1 funds"); expect(line).toContain("on-chain -2.00 BTC"); expect(line).toContain("no tested edge");
});
