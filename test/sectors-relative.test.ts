import { expect, test } from "bun:test";
import type { Bar } from "../src/data/bars";
import { expectedHistorySessions } from "../src/data/volume";
import { sectorRelativeReturns } from "../src/calc/sectors-relative";

const dates = expectedHistorySessions([], "2026-08-31", "2026-06-01").slice(-61);
const rows = (gain: number): Bar[] => dates.map((date, i) => ({ date, close: 100 + gain * i / 60,
  provenance: { source: "synthetic", currency: "USD", adjustment: "none", session: "regular" } }));
const histories = () => new Map([["SPY", rows(6)], ["QQQ", rows(12)], ["SYNA", rows(30)], ["SYNB", rows(18)]]);
const now = "2026-09-01T13:00:00Z";

test("group and stock windows subtract each fund's own closes on identical dates", () => {
  const r = sectorRelativeReturns(histories(), now);
  expect(r.context).toMatchObject({ asOf: "2026-08-31", settledThrough: "2026-08-31", stale: false,
    benchmarks: { SPY: { d60: { returnPct: 6 } }, QQQ: { d60: { returnPct: 12 } } },
    windows: { d60: { from: dates[0], asOf: dates.at(-1), sessions: 60 } } });
  expect(r.measure(["SYNA", "SYNB", "SYNA"]).d60).toEqual({ returnPct: 24, vsSpyPp: 18, vsQqqPp: 12, eligibleMembers: 2, totalMembers: 2 });
  expect(r.measure(["SYNA"]).d60).toMatchObject({ returnPct: 30, vsSpyPp: 24, vsQqqPp: 18 });
  const own20 = (130 / 120 - 1) * 100, spy20 = (106 / 104 - 1) * 100, qqq20 = (112 / 108 - 1) * 100;
  expect(r.measure(["SYNA"]).d20).toMatchObject({ returnPct: 8.33, vsSpyPp: Math.round((own20 - spy20) * 100) / 100, vsQqqPp: Math.round((own20 - qqq20) * 100) / 100 });
});

test("a missing benchmark close leaves its comparison null without shifting dates", () => {
  const h = histories(); h.set("QQQ", rows(12).filter((_, i) => i !== 50));
  const r = sectorRelativeReturns(h, now);
  expect(r.context.benchmarks.QQQ.d20).toMatchObject({ returnPct: null, unavailable: expect.any(String) });
  expect(r.measure(["SYNA"]).d20).toMatchObject({ returnPct: 8.33, vsSpyPp: 6.41, vsQqqPp: null });
  expect(r.measure(["SYNA"]).d60).toMatchObject({ vsSpyPp: 24, vsQqqPp: null });
});

test("partial, duplicate, missing and mixed-basis stock windows are excluded independently", () => {
  for (const change of [
    (b: Bar[]) => b.filter((_, i) => i !== 10),
    (b: Bar[]) => b.map((x, i) => i === 10 ? { ...x, complete: false } : x),
    (b: Bar[]) => [...b, b[10]!],
    (b: Bar[]) => b.map((x, i) => i === 10 ? { ...x, provenance: { ...x.provenance!, adjustment: "splits" } } : x),
  ]) {
    const h = histories(); h.set("SYNB", change(rows(18)));
    const r = sectorRelativeReturns(h, now);
    expect(r.measure(["SYNA", "SYNB"]).d60).toMatchObject({ returnPct: 30, eligibleMembers: 1, totalMembers: 2 });
    expect(r.measure(["SYNB"]).d60).toMatchObject({ returnPct: null, vsSpyPp: null, vsQqqPp: null, eligibleMembers: 0 });
    expect(r.measure(["SYNB"]).d20.eligibleMembers).toBe(1);
  }
});

test("unknown provenance, no benchmarks and unfinished sessions remain explicit", () => {
  const h = histories(); h.set("SYNA", rows(30).map(({ provenance, ...b }) => b));
  expect(sectorRelativeReturns(h, now).measure(["SYNA"]).d60.returnPct).toBeNull();
  expect(sectorRelativeReturns(new Map(), now).context.asOf).toBeNull();
  const empty = sectorRelativeReturns(new Map([["SYNA", rows(30)]]), now);
  expect(empty.measure(["SYNA"]).d20).toMatchObject({ returnPct: null, vsSpyPp: null });
  for (const s of ["SPY", "QQQ"]) h.set(s, [...h.get(s)!, { ...rows(1)[0]!, date: "2026-09-01", close: 1000 }]);
  expect(sectorRelativeReturns(h, now).context.asOf).toBe("2026-08-31");
});
