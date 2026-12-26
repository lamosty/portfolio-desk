import "./fixtures/scoring-config";
import { expect, test } from "bun:test";
import { applyStockRead, applyThemeRead, applyEquityHalts, applyEquityFilings, applyIndexExtras, newEquityMemory, sameTimeVolume,
  equityMemorySchema, equitySnapshotText, indexExtrasText, sparkQuote, type EquityMemory } from "../src/stress-equity";
import { newStressEpisode } from "../src/stress-watch";
import type { YahooBars } from "../src/data/yahoo-bars";

const M = 60_000, NOW = Date.parse("2027-06-07T15:00:00Z");
function bars(price: number, at = NOW): YahooBars {
  return { symbol: "FICX", previousClose: 100, bars: Array.from({ length: 7 }, (_, i) => {
    const time = at - (6 - i) * 5 * M, close = i === 6 ? price : 100;
    return { at: time, end: time + 5 * M, close, open: close, high: close, low: close, volume: 100 };
  }) };
}
function memory() { const m = newEquityMemory(); m.fund = { symbol: "FICQ", quote: { price: 99.6, previous: 100, at: NOW, readAt: NOW } }; return m; }
function stock(price: number, episode = newStressEpisode(NOW), m = memory(), at = NOW, multiple: number | null = null) {
  return applyStockRead(episode, m, "Fictional company", "FICX", "FICQ", bars(price, at), 2, at, multiple);
}
test("stock step begins at exactly one and a half deviations, then a further step and bounce", () => {
  const start = stock(100);
  expect(stock(97.001, start.episode, start.memory).lines).toEqual([]);
  const step = stock(97, start.episode, start.memory);
  expect(step.lines).toHaveLength(1); expect(step.lines[0]).toContain("Today: FICX -3.0%, FICQ -0.4%.");
  expect(stock(97.1, step.episode, step.memory).lines).toEqual([]);
  const next = stock(94.09, step.episode, step.memory); expect(next.lines).toHaveLength(1);
  expect(stock(94.09 * 1.05 - 0.001, next.episode, next.memory).lines).toEqual([]);
  const bounce = stock(94.09 * 1.05, next.episode, next.memory); expect(bounce.lines).toEqual([]); expect(bounce.quiet[0]).toContain("bounced");
  const after = stock(100, bounce.episode, bounce.memory); expect(after.lines).toEqual([]); expect(after.quiet).toEqual([]);
});
test("pre-market step and bounce need successive different bars; a missed condition resets confirmation", () => {
  const at = Date.parse("2027-06-07T12:00:00Z"), start = stock(100, newStressEpisode(at), memory(), at);
  const one = stock(97, start.episode, start.memory, at + 5 * M); expect(one.lines).toEqual([]);
  const same = stock(96.9, one.episode, one.memory, at + 5 * M); expect(same.lines).toEqual([]);
  const reset = stock(98, same.episode, same.memory, at + 10 * M); expect(reset.memory.pending).toBeNull();
  const again = stock(97, reset.episode, reset.memory, at + 15 * M); expect(again.lines).toEqual([]);
  const step = stock(96.8, again.episode, again.memory, at + 20 * M); expect(step.lines).toHaveLength(1);
  const oneBounce = stock(102, step.episode, step.memory, at + 25 * M); expect(oneBounce.lines).toEqual([]); expect(oneBounce.quiet).toEqual([]);
  const bounced = stock(102.1, oneBounce.episode, oneBounce.memory, at + 30 * M); expect(bounced.lines).toEqual([]); expect(bounced.quiet[0]).toContain("bounced");
});
test("speed and volume ride along without waking, and volume fires only once each session", () => {
  const start = stock(100), ride = stock(104, start.episode, start.memory, NOW + 5 * M, 5);
  expect(ride.lines).toEqual([]); expect(ride.episode.alsoSeen.speed).toContain("30 minutes"); expect(ride.episode.alsoSeen.volume).toContain("5.0 times");
  ride.episode.alsoSeen = {};
  const repeat = stock(100, ride.episode, ride.memory, NOW + 10 * M, 6);
  expect(repeat.lines).toEqual([]); expect(repeat.episode.alsoSeen.volume).toBeUndefined();
  const next = stock(100, repeat.episode, repeat.memory, NOW + 24 * 60 * M, 6);
  expect(next.episode.alsoSeen.volume).toContain("6.0 times");
});
test("same-time regular volume requires ten earlier sessions and compares the same span", () => {
  const current = bars(100).bars.map(b => ({ ...b, volume: 500 }));
  const now = Date.parse("2027-06-07T14:00:00Z");
  const from = (day: string, volume: number) => Array.from({ length: 7 }, (_, i) => ({ at: Date.parse(`${day}T13:30:00Z`) + i * 5 * M,
    end: Date.parse(`${day}T13:30:00Z`) + (i + 1) * 5 * M, open: 100, close: 100, high: 100, low: 100, volume }));
  const old = ["2027-06-04", "2027-06-03", "2027-06-02", "2027-06-01", "2027-05-28", "2027-05-27", "2027-05-26", "2027-05-25", "2027-05-24", "2027-05-21"];
  expect(sameTimeVolume(from("2027-06-07", 500), old.flatMap(d => from(d, 100)), now)).toBe(5);
  expect(sameTimeVolume(current, old.slice(1).flatMap(d => from(d, 100)), now)).toBeNull();
});
test("halt wakes once, then resumption once, with today's symbol filter", () => {
  const halt = { id: "synthetic", symbol: "FICX", day: "2027-06-07", time: "10:45:00", code: "LUDP", resumption: null, market: "Q" };
  const first = applyEquityHalts(newStressEpisode(NOW), memory(), "FICX", [halt, { ...halt, symbol: "FICY" }, { ...halt, day: "2027-06-04" }], NOW);
  expect(first.lines).toHaveLength(1); expect(first.lines[0]).toContain("volatility pause");
  expect(applyEquityHalts(first.episode, first.memory, "FICX", [halt], NOW).lines).toEqual([]);
  const resumed = applyEquityHalts(first.episode, first.memory, "FICX", [{ ...halt, resumption: "10:50:00" }], NOW);
  expect(resumed.lines).toHaveLength(1);
  expect(applyEquityHalts(resumed.episode, resumed.memory, "FICX", [{ ...halt, resumption: "10:50:00" }], NOW).lines).toEqual([]);
});
test("filing baseline is silent, new accessions wake once with items and link", () => {
  const m = memory(); m.filer = { cik: "0000000001" };
  const old = { form: "8-K", filed: "2027-06-07", accession: "0000000001-27-000001", doc: "fictional.htm", items: ["2.02"] };
  const first = applyEquityFilings(newStressEpisode(NOW), m, "FICX", [old], NOW); expect(first.lines).toEqual([]);
  const fresh = { ...old, accession: "0000000001-27-000002", form: "6-K" };
  const next = applyEquityFilings(first.episode, first.memory, "FICX", [old, fresh], NOW);
  expect(next.lines).toHaveLength(1); expect(next.lines[0]).toContain("6-K, items 2.02"); expect(next.lines[0]).toContain("https://www.sec.gov/Archives/");
  expect(applyEquityFilings(next.episode, next.memory, "FICX", [old, fresh], NOW).lines).toEqual([]);
});
function basket(prices: number[], now = NOW, previous?: EquityMemory) {
  const m = previous ? structuredClone(previous) : memory();
  m.members = prices.map((price, i) => ({ symbol: ["FICX", "FICY", "FICQ", "FICZ"][i]!, sigma: 2,
    reference: previous?.members[i]?.reference ?? null, quote: { price, previous: 100, at: now - 5 * M, readAt: now } }));
  return m;
}
test("basket uses saved references, equal member levels, steps and half/three-quarter breadth once a session", () => {
  const start = applyThemeRead(newStressEpisode(NOW), basket([100, 100, 100, 100]), "Fictional basket", 2, NOW);
  expect(start.memory.reading!.price).toBe(100);
  const half = applyThemeRead(start.episode, basket([96, 96, 100, 100], NOW + 5 * M, start.memory), "Fictional basket", 2, NOW + 5 * M);
  expect(half.memory.reading!.price).toBe(98); expect(half.lines).toHaveLength(1); expect(half.lines[0]).toContain("one half");
  const three = applyThemeRead(half.episode, basket([96, 96, 96, 100], NOW + 10 * M, half.memory), "Fictional basket", 2, NOW + 10 * M);
  expect(three.memory.reading!.price).toBe(97); expect(three.lines).toHaveLength(2); expect(three.lines[1]).toContain("three quarters");
  expect(applyThemeRead(three.episode, basket([96, 96, 96, 100], NOW + 15 * M, three.memory), "Fictional basket", 2, NOW + 15 * M).lines).toEqual([]);
  const changedPrevious = basket([100, 100, 100, 100], NOW + 24 * 60 * M, three.memory);
  changedPrevious.members.forEach(r => { r.quote!.previous = 110; });
  const nextDay = applyThemeRead(three.episode, changedPrevious, "Fictional basket", 2, NOW + 24 * 60 * M);
  expect(nextDay.memory.reading!.price).toBe(100); expect(nextDay.lines.some(l => l.includes("one half"))).toBe(true);
});
test("basket speed uses a saved reading 25 to 35 minutes old and never wakes", () => {
  const start = applyThemeRead(newStressEpisode(NOW), basket([100, 100, 100, 100]), "Fictional basket", 2, NOW);
  const speed = applyThemeRead(start.episode, basket([104, 104, 104, 104], NOW + 30 * M, start.memory), "Fictional basket", 2, NOW + 30 * M);
  expect(speed.lines).toEqual([]); expect(speed.episode.alsoSeen.speed).toContain("about 30 minutes");
  const late = applyThemeRead(start.episode, basket([104, 104, 104, 104], NOW + 36 * M, start.memory), "Fictional basket", 2, NOW + 36 * M);
  expect(late.memory.reading!.change30m).toBeNull();
});
test("VIX inversion needs two successful reads and wakes once, respecting the saved daily inversion", () => {
  const m = memory(); m.extras = ["^VIX", "^VIX3M"].map(symbol => ({ symbol, quote: { price: 20, previous: 19, at: NOW, readAt: NOW } }));
  const first = applyIndexExtras(newStressEpisode(NOW), m, NOW); expect(first.lines).toEqual([]);
  expect(applyIndexExtras(first.episode, first.memory, NOW).lines).toEqual([]);
  first.memory.extras.forEach(r => { r.quote.readAt = NOW + 4 * M; });
  const second = applyIndexExtras(first.episode, first.memory, NOW + 4 * M); expect(second.lines).toHaveLength(1);
  second.memory.extras.forEach(r => { r.quote.at = r.quote.readAt = NOW + 10 * M; });
  expect(applyIndexExtras(second.episode, second.memory, NOW + 10 * M).lines).toEqual([]);
  first.episode.fired.push("VIX curve inversion"); expect(applyIndexExtras(first.episode, first.memory, NOW + 5 * M).lines).toEqual([]);
});
test("all equity histories enforce their bounds", () => {
  const m = memory(); m.readings = Array.from({ length: 21 }, (_, i) => ({ at: NOW + i, price: 100 }));
  expect(equityMemorySchema.safeParse(m).success).toBe(false);
});
test("snapshots date retained readings and do not call a prior-day fund move today's", () => {
  const m = memory(); m.fund!.quote.at = m.fund!.quote.readAt = NOW - 24 * 60 * M;
  const start = stock(100, newStressEpisode(NOW), m);
  const step = stock(97, start.episode, start.memory);
  expect(step.lines[0]).toContain("Today: FICX -3.0%, FICQ unavailable.");
  expect(equitySnapshotText("Fictional company", "stock", ["FICX", "FICQ"], step.episode, step.memory, NOW + 24 * 60 * M)).toContain("At the last reading: FICX -3.0%");
  expect(indexExtrasText(newEquityMemory(), Date.parse("2027-06-07T07:00:00Z")).at(-1)).toContain("Index additions are resting; reading resumes");
});
test("basket quotes use the previous close until a bar has ended today", () => {
  const quote = { symbol: "FICX", previousClose: 100, points: [{ at: NOW, end: NOW + 5 * M, close: 97 }] };
  expect(sparkQuote(quote, NOW).price).toBe(100); expect(sparkQuote(quote, NOW).at).toBeNull();
  expect(sparkQuote(quote, NOW + 5 * M).price).toBe(97);
});
