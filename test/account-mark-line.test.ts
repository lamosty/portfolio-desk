import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// The two-price line in log_idea's reply: a held name whose entry fell back to a dated close
// also shows the saved account's later mark when it is more than 1% away. The stored entry
// stays the close in every case. Every price, date and time here is invented.
const position = (symbol: string, marketPrice: number, currency = "USD", option?: object) =>
  ({ symbol, secType: option ? "OPT" : "STK", currency, quantity: 10, marketPrice, marketValue: marketPrice * 10, avgCost: 10, unrealizedPnl: 0, ...(option ? { option } : {}) });
const reading = (stamp: string, positions: object[]) => ({ kind: "reading", stamp,
  account: { account: "SYNTH", fetchedAt: stamp, accounts: 1, baseCurrency: "USD", netLiquidation: 1000, netLiquidationAvailable: true, totalCash: 0, fx: {}, fills: [], positions } });
const statement = (stamp: string, positions: object[]) => ({ ...reading(stamp, positions), kind: "statement" });
// 20:47 UTC on Mar 12 is 16:47 in New York (summer time began there on Mar 8), after that day's
// regular close, and 21:47 in Paris, still on winter time.
const evening = "2026-03-12T20:47:00Z";
const optionLegs = [{ action: "buy", right: "call", strike: 45, price: 1.85, priceSource: "quote", priceBasis: "mid", priceQuality: "mid-only", quotedAt: "2026-03-12T19:30:00Z" }];

test("log_idea names a later, different account mark beside the dated close, and stores the close", () => {
  const dir = mkdtempSync(join(tmpdir(), "desk-account-mark-"));
  try {
    const cases = [
      { name: "below", symbol: "SYNA", book: reading(evening, [position("SYNA", 41.2)]) },
      { name: "above", symbol: "SYNC", book: statement("2026-03-16", [position("SYNC", 44.3)]) },
      { name: "small", symbol: "SYND", book: reading(evening, [position("SYND", 43)]) },
      { name: "notHeld", symbol: "SYNE", book: reading(evening, [position("SYNZ", 41.2)]) },
      { name: "optionOnly", symbol: "SYNF", book: reading(evening, [position("SYNF", 2.35, "USD", { right: "C", strike: 45, expiry: "2026-06-18" })]) },
      { name: "earlier", symbol: "SYNG", book: reading("2026-03-12T19:15:00Z", [position("SYNG", 41.2)]) },
      { name: "sameDayStatement", symbol: "SYNH", book: statement("2026-03-12", [position("SYNH", 41.2)]) },
      { name: "live", symbol: "SYNI", price: 41.25, book: reading(evening, [position("SYNI", 41.2)]) },
      { name: "currency", symbol: "SYNJ", currency: "EUR", book: reading(evening, [position("SYNJ", 41.2)]) },
      { name: "noAccount", symbol: "SYNK", book: null },
      // Float noise in the saved mark and the close is rounded in the line: 2 decimals at 1 or above, 4 below.
      { name: "raw", symbol: "SYNM", close: 42.6512, book: reading(evening, [position("SYNM", 41.20330002)]) },
      { name: "belowOne", symbol: "SYNN", close: 0.84123, book: reading(evening, [position("SYNN", 0.81234567)]) },
      // An option idea on a held stock: its entry is the option's premium, so no line.
      { name: "optionIdea", symbol: "SYNL", idea: { action: "long_call", legs: optionLegs, expiry: "2026-06-18" }, book: reading(evening, [position("SYNL", 41.2)]) },
    ];
    writeFileSync(join(dir, "cases.json"), JSON.stringify(cases));
    const run = Bun.spawnSync([process.execPath, "test/fixtures/account-mark-probe.ts", dir], { cwd: join(import.meta.dir, ".."),
      env: { TMPDIR: process.env.TMPDIR!, PATH: process.env.PATH!, HOME: dir, TZ: "UTC" } });
    expect(run.exitCode, run.stderr.toString()).toBe(0);
    const out = JSON.parse(run.stdout.toString().trim().split("\n").at(-1)!);
    expect(out.below.accountMark).toBe("Your account marks this at 41.2 (Mar 12, 21:47 CET), 3.4% below the Mar 12 close of 42.65 used as the entry.");
    expect(out.above.accountMark).toBe("Your account marks this at 44.3 (Mar 16), 3.9% above the Mar 12 close of 42.65 used as the entry.");
    expect(out.raw.accountMark).toBe("Your account marks this at 41.2 (Mar 12, 21:47 CET), 3.4% below the Mar 12 close of 42.65 used as the entry.");
    expect(out.belowOne.accountMark).toBe("Your account marks this at 0.8123 (Mar 12, 21:47 CET), 3.4% below the Mar 12 close of 0.8412 used as the entry.");
    for (const name of ["small", "notHeld", "optionOnly", "earlier", "sameDayStatement", "live", "currency", "noAccount", "optionIdea"])
      expect(out[name].accountMark, name).toBeUndefined();
    for (const c of cases.filter(c => c.name !== "live" && c.name !== "optionIdea")) {
      const close = c.close ?? 42.65;
      expect(out[c.name].storedEntry, c.name).toBe(close);
      expect(out[c.name].entry, c.name).toBe(`2026-03-12 close ${close}`);
    }
    expect(out.live.storedEntry).toBe(41.25);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
