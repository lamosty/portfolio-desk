// All instruments, posters and prices in this file are synthetic.
import { useScoringConfig } from "./fixtures/scoring-settings";
import { expect, test } from "bun:test";
import type { Bar } from "../src/data/bars";
import { grade, summarize, type Graded } from "../src/grade";
import { ownerPostsLine, type OwnerPost } from "../src/owner-posts";
import type { Idea } from "../src/store";

useScoringConfig();

const bar = (date: string, close: number): Bar => ({ date, close, open: close, low: close, high: close, volume: 1 });
const idea = (over: Partial<Idea>): Idea => ({ id: "call", createdAt: "2026-09-01T18:00:00Z", source: "interactive", origin: "x:@ficposter", symbol: "FICX", action: "buy", direction: "long", horizonDays: 30, thesis: "Synthetic thesis", ...over });
const call = (over: Partial<Graded>): Graded => ({ id: "c", symbol: "FICX", action: "buy", source: "interactive", origin: "x:@ficposter", createdAt: "2026-10-20T15:00:00Z", kind: "stock", direction: "long", sessions: 5, nowPct: 1, nowVsBenchPct: 2, benchNowPct: -1, checkpoints: {}, ...over });
const noBars = () => [] as Bar[];

test("graded long and short share calls carry their direction and the benchmark's own return", () => {
  const stock = [bar("2026-09-01", 50), bar("2026-09-02", 50), bar("2026-09-03", 45)];
  const bench = [bar("2026-09-01", 500), bar("2026-09-02", 510), bar("2026-09-03", 520)];
  const get = (s: string) => s === "SPY" ? bench : stock;
  expect(grade(idea({}), get)).toMatchObject({ direction: "long", nowPct: -10, nowVsBenchPct: -12, benchNowPct: 2 });
  expect(grade(idea({ action: "short", direction: "short" }), get)).toMatchObject({ direction: "short", nowPct: 10, nowVsBenchPct: 12, benchNowPct: 2 });
});

test("every graded call made while the benchmark fell carries the one-direction label", () => {
  const s = summarize([call({ id: "a", benchNowPct: -3 }), call({ id: "b", benchNowPct: -0.4, direction: "short" })], undefined, undefined, "2026-11-01", noBars);
  expect(s.byOrigin["x:@ficposter"]!.market).toMatchObject({ graded: { n: 2, marketUp: 0, marketDown: 2, marketFlat: 0 },
    oneMarketDirection: "falling", label: "one market direction only" });
});

test("graded calls in both market directions carry no label", () => {
  const s = summarize([call({ id: "a", benchNowPct: -3 }), call({ id: "b", benchNowPct: 2 }), call({ id: "c", benchNowPct: 0 })], undefined, undefined, "2026-11-01", noBars);
  const market = s.byOrigin["x:@ficposter"]!.market!;
  expect(market.graded).toEqual({ n: 3, marketUp: 1, marketDown: 1, marketFlat: 1 });
  expect(market.oneMarketDirection).toBeUndefined();
  expect(market.mostlyMarketDirection).toBeUndefined();
  expect(market.label).toBeUndefined();
});

test("ninety percent of graded calls one way carries the softer label, for the desk as for a poster", () => {
  const calls = (origin: string, down: number, other: number) => [
    ...Array.from({ length: down }, (_, i) => call({ id: `${origin}-d${i}`, origin, benchNowPct: -2 })),
    ...Array.from({ length: other }, (_, i) => call({ id: `${origin}-o${i}`, origin, benchNowPct: i ? 0 : 1 })),
  ];
  const s = summarize([...calls("desk", 9, 1), ...calls("owner", 18, 2), ...calls("x:@ficposter", 8, 2)], undefined, undefined, "2026-11-01", noBars);
  expect(s.byOrigin.desk!.market).toMatchObject({ mostlyMarketDirection: "falling", label: "mostly one market direction (9 of 10)" });
  expect(s.byOrigin.desk!.market!.oneMarketDirection).toBeUndefined();
  expect(s.byOrigin.owner!.market!.label).toBe("mostly one market direction (18 of 20)");
  expect(s.byOrigin["x:@ficposter"]!.market!.label).toBeUndefined();
});

test("the lean counts an amended call once and leaves out intents", () => {
  const s = summarize([
    call({ id: "root", direction: "short" }),
    call({ id: "amend", amends: "root", rootId: "root", direction: "short", createdAt: "2026-10-28T15:00:00Z" }),
    call({ id: "skipped", direction: "long", createdAt: "2026-10-22T15:00:00Z", nowPct: undefined, nowVsBenchPct: undefined, benchNowPct: undefined }),
    call({ id: "hold", kind: "intent", direction: "long", createdAt: "2026-10-30T15:00:00Z" }),
  ], undefined, undefined, "2026-11-01", noBars);
  const market = s.byOrigin["x:@ficposter"]!.market!;
  expect(market.lean).toEqual({ long: 1, short: 1, net: "even" });
  expect(market.calls).toEqual({ from: "2026-10-20", to: "2026-10-22" });
  expect(market.graded.n).toBe(s.byOrigin["x:@ficposter"]!.now!.n);
});

test("the span return runs from the close before the first call to the last call date, read once", () => {
  const bench = [bar("2026-10-16", 90), bar("2026-10-19", 100), bar("2026-10-20", 98), bar("2026-10-23", 95), bar("2026-10-26", 99)];
  let reads = 0;
  const s = summarize([call({ id: "a" }), call({ id: "b", createdAt: "2026-10-24T01:00:00Z" }), call({ id: "c", origin: "x:@ficother" })],
    undefined, undefined, "2026-11-01", () => (reads++, bench));
  expect(s.byOrigin["x:@ficposter"]!.market!.benchmark).toEqual({ symbol: "SPY", from: "2026-10-19", to: "2026-10-23", pct: -5 });
  expect(s.byOrigin["x:@ficposter"]!.market!.lean.net).toBe("long");
  expect(reads).toBe(1);
  const missing = summarize([call({})], undefined, undefined, "2026-11-01", () => bench.slice(2));
  expect(missing.byOrigin["x:@ficposter"]!.market!.benchmark).toEqual({ symbol: "SPY", unavailable: "no SPY close before 2026-10-20" });
});

test("the weekly poster line names a one-direction record and stays plain without it", () => {
  const post: OwnerPost = { id: "00000000-0000-4000-8000-000000000001", handle: "@ficposter", pastedAt: "2026-10-20T15:00:00.000Z",
    conversation: "https://board.example/hosts/h/claude/c1", claim: "Synthetic claim", tickers: ["FICX"], kind: "x-post", excerpt: "" };
  const week = { sent: 1, recorded: 1, rows: [post] };
  const now = { n: 11, avgPct: 3, avgVsBenchPct: 7.6, beatBenchPct: 60 };
  const market = { calls: { from: "2026-10-20", to: "2026-11-20" }, benchmark: { symbol: "SPY", from: "2026-10-19", to: "2026-11-20", pct: -4 },
    lean: { long: 4, short: 13, net: "short" as const }, graded: { n: 11, marketUp: 0, marketDown: 11, marketFlat: 0 } };
  expect(ownerPostsLine(week, { "x:@ficposter": { ideas: 17, now, market: { ...market, oneMarketDirection: "falling", label: "one market direction only" } } }))
    .toContain("@ficposter (+7.6% vs the benchmark across 11 calls, all graded while the benchmark fell: one market direction only)");
  expect(ownerPostsLine(week, { "x:@ficposter": { ideas: 17, now, market } })).toContain("@ficposter (+7.6% vs the benchmark across 11 calls).");
  const mostly = { ...market, graded: { n: 11, marketUp: 1, marketDown: 10, marketFlat: 0 }, mostlyMarketDirection: "falling" as const, label: "mostly one market direction (10 of 11)" as const };
  expect(ownerPostsLine(week, { "x:@ficposter": { ideas: 17, now, market: mostly } }))
    .toContain("@ficposter (+7.6% vs the benchmark across 11 calls, 10 of 11 graded while the benchmark fell: mostly one market direction)");
});
