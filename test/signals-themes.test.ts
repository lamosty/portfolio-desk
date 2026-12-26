import { describe, expect, test } from "bun:test";
import { themeChanges } from "../src/calc/themes";
import type { Bar } from "../src/data/bars";

const sessions = Array.from({ length: 300 }, (_, i) => new Date(Date.UTC(2025, 0, 1 + i)).toISOString().slice(0, 10));
const history = (fn: (i: number) => number): Bar[] => sessions.map((date, i) => ({ date, close: fn(i), high: fn(i), low: fn(i), open: fn(i), volume: 1000 }));
const flat = history(() => 100);
const rising = history((i) => i < 295 ? 100 : 120);
const falling = history((i) => i < 295 ? 100 : 80);
const change = (members: string[], hs: [string, Bar[]][], n = 5, prior?: string[]) => themeChanges(members, new Map(hs), sessions, n, prior);

describe("theme breadth on fixed comparable baskets", () => {
  test("1 and 4 weeks give literal percentage-point changes with constituents and dates", () => {
    for (const n of [5, 20]) {
      const r = change(["TSTA", "TSTB"], [["TSTA", rising], ["TSTB", falling]], n);
      expect(r.above50d).toMatchObject({ denominator: 2, constituents: ["TSTA", "TSTB"], aboveBefore: 0, aboveNow: 1, pctBefore: 0, pctNow: 50, changePp: 50, newlyAbove: ["TSTA"], newlyBelow: [] });
      expect(r.above200d.changePp).toBe(50);
      expect(r.membershipBasis).toBe("current basket restated; prior membership unobserved");
    }
    expect(change(["TSTA"], [["TSTA", rising]]).from).toBe("2025-10-22");
    expect(change(["TSTA"], [["TSTA", rising]], 20).from).toBe("2025-10-07");
  });
  test("adding an already strong constituent cannot manufacture improving breadth", () => {
    const strong = history((i) => i < 200 ? 50 : 100 + (i - 200));
    const r = change(["TSTA", "TSTNEW"], [["TSTA", flat], ["TSTNEW", strong]], 5, ["TSTA"]);
    expect(r.addedMembers).toEqual(["TSTNEW"]);
    expect(r.above50d).toMatchObject({ denominator: 1, pctBefore: 0, pctNow: 0, changePp: 0, constituents: ["TSTA"] });
    expect(r.above200d.changePp).toBe(0);
    expect(r.newlyMakingHighs).toEqual([]);
    const cold = change(["TSTA", "TSTNEW"], [["TSTA", flat], ["TSTNEW", strong]]);
    expect(cold.above50d.changePp).toBe(0);
  });
  test("removing a weak constituent cannot manufacture improvement", () => {
    const r = change(["TSTA"], [["TSTA", rising]], 5, ["TSTA", "TSTREMOVED"]);
    expect(r.removedMembers).toEqual(["TSTREMOVED"]);
    expect(r.above50d).toMatchObject({ denominator: 1, pctBefore: 0, pctNow: 100, changePp: 100 });
    const unchanged = change(["TSTA"], [["TSTA", flat]], 5, ["TSTA", "TSTREMOVED"]);
    expect(unchanged.above50d.changePp).toBe(0);
  });
  test("stale or gapped bars are excluded at both endpoints, with no false improvement", () => {
    const stale = falling.slice(0, -1);
    const gap = falling.filter((_, i) => i !== 290);
    const r = change(["TSTA", "TSTSTALE", "TSTGAP"], [["TSTA", flat], ["TSTSTALE", stale], ["TSTGAP", gap]]);
    expect(r.above50d).toMatchObject({ denominator: 1, constituents: ["TSTA"], pctBefore: 0, pctNow: 0, changePp: 0, excluded: ["TSTGAP", "TSTSTALE"] });
    expect(r.above200d.changePp).toBe(0);
    expect(r.newlyMakingHighs).toEqual([]);
    expect(r.highsExcluded).toEqual(["TSTGAP", "TSTSTALE"]);
  });
  test("insufficient 200-day history is absent rather than below the moving average", () => {
    const r = change(["TSTSHORT"], [["TSTSHORT", rising.slice(-100)]]);
    expect(r.above50d.changePp).toBe(100);
    expect(r.above200d).toMatchObject({ denominator: 0, constituents: [], excluded: ["TSTSHORT"] });
    expect(r.above200d.pctNow).toBeUndefined();
    expect(r.above200d.changePp).toBeUndefined();
  });
  test("new strict closing highs have dates; existing leaders, ties and short history do not", () => {
    const leader = history((i) => 100 + i);
    const tie = history(() => 100);
    const r = change(["TSTNEW", "TSTLEAD", "TSTTIE", "TSTSHORT"], [["TSTNEW", rising], ["TSTLEAD", leader], ["TSTTIE", tie], ["TSTSHORT", rising.slice(-100)]]);
    expect(r.newlyMakingHighs).toEqual([{ symbol: "TSTNEW", date: "2025-10-23", close: 120 }]);
    expect(r.highsDenominator).toBe(3);
    expect(r.highsExcluded).toEqual(["TSTSHORT"]);
    expect(change(["TSTNEW"], [["TSTNEW", rising]], 20).newlyMakingHighs).toEqual([{ symbol: "TSTNEW", date: "2025-10-23", close: 120 }]);
  });
  test("an unchanged basket is reproducible and duplicate membership cannot inflate it", () => {
    const a = change(["TSTA", "TSTA", "TSTB"], [["TSTA", rising], ["TSTB", falling]]);
    const b = change(["TSTB", "TSTA"], [["TSTA", rising], ["TSTB", falling]]);
    expect(a).toEqual(b);
    expect(a.above50d.denominator).toBe(2);
    expect(a.medianReturnPct).toBe(0);
  });
});
