import { beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
let proof: any;
beforeAll(async () => {
  const dir = mkdtempSync(join(tmpdir(), "desk-ibkr-market-"));
  try {
    const child = Bun.spawn([process.execPath, "run", join(import.meta.dir, "fixtures/ibkr-market-probe.ts"), dir], { stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    if (code) throw new Error(stderr);
    proof = JSON.parse(stdout);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}, 60_000);

test("live stock ticks are preferred and cached with receipt and trade clocks", () => {
  expect(proof.live).toMatchObject({ last: 100, bid: 99, ask: 101, source: "ibkr", marketDataType: 1, updated: "2026-10-01T13:59:00.000Z", lastTradeAt: "2026-10-01T13:59:00.000Z", fieldSources: { last: "ibkr", bid: "ibkr", ask: "ibkr" } });
  expect(proof.cached).toEqual(proof.live);
});
test("delayed, frozen, denied and absent zero quotes fall back to the paid provider", () => {
  for (const [name, reason] of [["delayed", "IBKR market data type 3"], ["frozen", "IBKR market data type 2"], ["none", "IBKR request error 354"], ["zero", "IBKR no usable quote"]]) expect(proof[name!]).toMatchObject({ last: 90, bid: 89, ask: 91, source: "marketdata", fallbackReason: reason, fieldSources: { last: "marketdata" } });
  expect(proof.paid).toBe(8);
});
test("actual single-expiry contracts carry quotes, model greeks, OI and contract volume", () => {
  expect(proof.chain.map((r: any) => r.strike)).toEqual([90, 95, 100, 105, 110]);
  expect(proof.chain[2]).toMatchObject({ optionSymbol: "TESTCO261002C00100000", expiration: "2026-10-02", dte: 1, bid: 2, ask: 4, iv: .25, delta: .5, gamma: .02, vega: .1, theta: -1, openInterest: 40, volume: 25, volumeUnit: "contracts", multiplier: 100, multiplierSource: "ibkr_contract", fieldSources: { iv: "ibkr_model", bid: "ibkr" } });
  expect(proof.option).toMatchObject({ bid: 2, ask: 4, mid: 3, source: "ibkr" });
});
test("missing broker greeks are supplemented without replacing broker execution sides", () => {
  expect(proof.hybrid[2]).toMatchObject({ bid: 2, ask: 4, iv: .3, delta: .4, fieldSources: { bid: "ibkr", ask: "ibkr", iv: "marketdata", delta: "marketdata" }, fieldTimes: { iv: "2026-10-01T14:00:00.000Z" } });
  expect(proof.hybrid[2].gamma).toBeUndefined();
});
test("daily and intraday TRADES preserve missing OHLC and volume, and date boundaries", () => {
  expect(proof.daily.map((b: any) => [b.date, b.close, b.high, b.low, b.volume])).toEqual([["2026-09-29", 100, 101, 97, 50], ["2026-09-30", 102, undefined, undefined, undefined]]);
  expect(proof.minute.map((b: any) => [b.time, b.close, b.volume, b.source])).toEqual([["2026-09-30T13:30:00.000Z", 100, 10, "ibkr"], ["2026-09-30T13:31:00.000Z", 101, 20, "ibkr"]]);
  expect(proof.historical).toEqual([{ end: "20261001 00:00:00 US/Eastern", duration: "2 D", size: "1 day", what: "TRADES", rth: 1, format: 1 }, { end: "20261001 00:00:00 US/Eastern", duration: "1 D", size: "1 min", what: "TRADES", rth: 0, format: 2 }]);
});
test("subscriptions drain, lines are bounded and historical budgets survive requests", () => {
  expect(proof.maximumLines).toBe(4); expect(proof.active).toBe(0);
  expect(proof.disconnects).toBe(proof.connects);
  expect(proof.sameRequestBlocked).toBe(true); expect(proof.budgetBlocked).toBe(true);
  expect(new Set(proof.clientIds).size).toBe(1); expect(proof.clientIds[0]).toBeGreaterThan(10000);
});

// Permission does not invent a market when the near-money contract has no execution sides.
test("an empty live option quote falls back before opening the rest of its chain", () => {
  expect(proof.emptyChain).toHaveLength(5);
  expect(proof.emptyChain[2]).toMatchObject({ optionSymbol: "NOQUOTE261002C00100000", source: "marketdata", iv: .3, fallbackReason: "IBKR no option execution sides (live permission)" });
});
test("a broken US historical farm stays unavailable rather than waiting on invented coverage", () => {
  expect(proof.farm).toEqual({ unavailable: "IBKR no US historical farm connection" });
});

test("a broker line-limit error backs off across symbols and does not hammer TWS", () => {
  expect(proof.lines).toMatchObject({ last: 90, source: "marketdata", fallbackReason: "IBKR request error 101" });
  expect(proof.skipped).toMatchObject({ last: 90, source: "marketdata", fallbackReason: "IBKR request error 101" });
  expect(proof.lineConnections).toBe(1);
});

// One unanswered connect used to put the rest of a live quotes call on delayed data for a
// minute, and option quotes sent the compact symbol that the broker refuses with error 200.
test("a stalled connect is retried once, a second stall holds back briefly, and option symbols go out padded", async () => {
  const dir = mkdtempSync(join(tmpdir(), "desk-ibkr-stall-"));
  try {
    const child = Bun.spawn([process.execPath, "run", join(import.meta.dir, "fixtures/ibkr-market-probe.ts"), dir, "stall"], { stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    if (code) throw new Error(stderr);
    expect(JSON.parse(stdout)).toEqual({
      optionLocalSymbols: ["QQQ   261002P00100000"], optionSymbol: "QQQ261002P00100000", optionSource: "ibkr",
      retried: "ibkr", retriedConnects: 2,
      stalled: ["marketdata", "IBKR connection timeout"], stalledConnects: 2,
      held: ["marketdata", "IBKR connection timeout"], heldConnects: 0,
      refusalSaved: false,
    });
  } finally { rmSync(dir, { recursive: true, force: true }); }
}, 30_000);

test("web/demo readers stay isolated; revoked option sides fall back and underlying clocks survive", async () => {
  const dir = mkdtempSync(join(tmpdir(), "desk-ibkr-boundary-"));
  try {
    const child = Bun.spawn([process.execPath, "run", join(import.meta.dir, "fixtures/ibkr-market-probe.ts"), dir, "audit"], { stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    if (code) throw new Error(stderr);
    expect(JSON.parse(stdout)).toEqual({ cachedConnects: 0, postConnects: 0, demoConnects: 0, unchanged: true, lastOnlySource: "marketdata", underlyingAt: "2026-10-01T13:59:00.000Z", ids: [93] });
  } finally { rmSync(dir, { recursive: true, force: true }); }
}, 30_000);
