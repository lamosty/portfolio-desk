import { useScoringConfig } from "./fixtures/scoring-settings";
import "./fixtures/scoring-config";
import { expect, test } from "bun:test";
import { config } from "../src/config";
import { grade, summarize, type RiskMix } from "../src/grade";
import { mixReturn } from "../src/calc/drivers";
import type { Bar } from "../src/data/bars";
import type { Idea } from "../src/store";

const rows = (close: (n: number) => number): Bar[] => Array.from({ length: 30 }, (_, n) => ({ date: new Date(Date.UTC(2026, 8, n + 1)).toISOString().slice(0, 10), close: close(n), high: 1e6, low: 1, open: close(n), volume: 1 }));
// Entry is the first close after logging, Sep 2 (n = 1); everything moves once, on Sep 3.
const step = (before: number, after: number) => rows(n => n <= 1 ? before : after);
const spy = step(500, 550), qqq = step(400, 460), btc = step(50000, 40000), stock = step(100, 120);
const idea: Idea = { id: "mix", symbol: "JUMPY", source: "interactive", action: "buy", direction: "long", createdAt: "2026-09-01T18:00:00Z", horizonDays: 10, thesis: "Synthetic mix proof", observationBasis: "next_common_close" };
const getBars = (s: string) => s === "SPY" ? spy : stock;
const seen: string[] = [];
const mixOf = (sensitivities: { market: number; tilt: number; bitcoin: number }, series = { market: spy, nasdaq: qqq, bitcoin: btc }): RiskMix => ({ series,
  reading: (symbol, before) => { seen.push(`${symbol}|${before}`); return { sensitivities, explainedPct: 50, days: 252 }; } });

test("a jumpy stock that only did what its market sensitivity says earns nothing against its mix", () => {
  const g = grade(idea, getBars, mixOf({ market: 2, tilt: 0, bitcoin: 0 }));
  expect(g.nowPct).toBe(20);
  expect(g.nowVsBenchPct).toBe(10);
  expect(g.riskAdj).toMatchObject({ sensitivities: { market: 2, tilt: 0, bitcoin: 0 }, nowPct: 0, horizonPct: 0, checkpoints: { "5d": 0, "21d": 0 } });
  // Sensitivities are read for the entry date, from history before it.
  expect(seen.at(-1)).toBe("JUMPY|2026-09-02");
});

test("the mix includes the tech tilt and bitcoin, and a short call flips the sign", () => {
  // Market +10, tilt +5 (Nasdaq +15), bitcoin −20: mix = 10 + 5 − 10 = +5; the stock made +20.
  const long = grade(idea, getBars, mixOf({ market: 1, tilt: 1, bitcoin: 0.5 }));
  expect(long.riskAdj!.nowPct).toBe(15);
  const short = grade({ ...idea, id: "mix-short", action: "sell", direction: "short" }, getBars, mixOf({ market: 1, tilt: 1, bitcoin: 0.5 }));
  expect(short.nowVsBenchPct).toBe(-10);
  expect(short.riskAdj!.nowPct).toBe(-15);
});

test("summaries show the mix grade beside the benchmark grade, only for calls that have it", () => {
  const withMix = grade(idea, getBars, mixOf({ market: 2, tilt: 0, bitcoin: 0 }));
  const without = grade({ ...idea, id: "plain" }, getBars);
  expect(without.riskAdj).toBeUndefined();
  const s = summarize([withMix, without]).all.now!;
  expect(s).toMatchObject({ n: 2, avgVsBenchPct: 10, beatBenchPct: 100, mixN: 1, avgVsMixPct: 0, beatMixPct: 0 });
  expect(summarize([without]).all.now).toEqual({ n: 1, avgPct: 20, avgVsBenchPct: 10, beatBenchPct: 100 });
});

test("a stale or missing driver close leaves the mix grade out instead of reading as no move", () => {
  const staleBtc = btc.filter(b => b.date <= "2026-09-10");
  const g = grade(idea, getBars, mixOf({ market: 1, tilt: 0, bitcoin: 0.5 }, { market: spy, nasdaq: qqq, bitcoin: staleBtc }));
  expect(g.riskAdj!.nowPct).toBeUndefined();
  expect(g.riskAdj!.checkpoints["5d"]).toBeDefined();
  expect(mixReturn({ market: 1, tilt: 0, bitcoin: 0 }, { market: spy, nasdaq: qqq, bitcoin: btc }, "2026-09-02", "2026-09-30")).toBeCloseTo(0.1);
  expect(mixReturn({ market: 1, tilt: 0, bitcoin: 0 }, { market: spy, nasdaq: qqq, bitcoin: staleBtc }, "2026-09-02", "2026-09-30")).toBeUndefined();
});

useScoringConfig();

test("a non-dollar listing keeps its benchmark grade without a dollar-mix grade", () => {
  for (const symbol of ["ZZZA", "ZZZB", "EUROSTOCK"]) {
    const local = stock.map(b => ({ ...b, provenance: { source: "synthetic", currency: "EUR" } }));
    const g = grade({ ...idea, symbol }, s => s === "SPY" ? spy : local, mixOf({ market: 1, tilt: 0, bitcoin: 0 }));
    expect(g.nowVsBenchPct).toBe(10);
    expect(g.riskAdj).toBeUndefined();
  }
});

test("configured non-dollar twins exclude metadata-free local closes without changing USD grades", () => {
  const previous = config().drivers;
  try {
    config().drivers = undefined;
    const local = { ...idea, symbol: "ZZZA" };
    expect(grade(local, getBars, mixOf({ market: 1, tilt: 0, bitcoin: 0 })).riskAdj).toBeDefined();
    config().drivers = { nonDollarTwins: ["ZZZA"] };
    const g = grade(local, getBars, mixOf({ market: 1, tilt: 0, bitcoin: 0 }));
    expect(g.nowVsBenchPct).toBe(10);
    expect(g.riskAdj).toBeUndefined();
    expect(grade(idea, getBars, mixOf({ market: 1, tilt: 0, bitcoin: 0 })).riskAdj).toBeDefined();
  } finally { config().drivers = previous; }
});
