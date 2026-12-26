import { expect, test } from "bun:test";
import { breadthHistory, breadthReadings } from "../src/calc/breadth";

const dates = Array.from({ length: 110 }, (_, i) => new Date(Date.UTC(2031, 0, i + 1)).toISOString().slice(0, 10));
const rising = dates.map((date, i) => ({ date, close: 100 + i, complete: true }));
const basket = (size: number, covered: number) => {
  const members = Array.from({ length: size }, (_, i) => "SYNTH" + i);
  return { members, histories: new Map(members.slice(0, covered).map(s => [s, rising])) };
};

test("sparse histories retain literal counts without publishing SMA50 percentages", () => {
  const { members, histories } = basket(1000, 3);
  const b = breadthHistory(members, histories, dates, 60, .5);
  expect(b.latest).toMatchObject({ above50d: 3, above50dDenominator: 3, pctAbove50d: null });
  expect(b.history).toHaveLength(60);
  expect(b.history.every(row => row.pctAbove50d === null)).toBe(true);
  expect(b.comparison?.above50d).toMatchObject({ sharedCovered: 3, previousPct: null, currentPct: null, changePercentagePoints: null });
});

test("SMA50 coverage counts unique members and includes exactly half, but never rounds up", () => {
  for (const [size, covered, expected] of [[1000, 500, 100], [1000, 499, null], [999, 499, null], [999, 500, 100]] as const) {
    const { members, histories } = basket(size, covered);
    const duplicated = [...members, ...members];
    const b = breadthHistory(duplicated, histories, dates, 1, .5);
    expect(b.universeMembers).toBe(size);
    expect(b.latest?.pctAbove50d).toBe(expected);
    expect(b.comparison?.above50d.currentPct).toBe(expected);
  }
});

test("a date losing coverage is omitted while a qualifying earlier observation remains", () => {
  const { members, histories } = basket(10, 5);
  histories.set(members[0]!, rising.slice(0, -1));
  const b = breadthHistory(members, histories, dates, 2, .5);
  expect(b.history.map(row => row.pctAbove50d)).toEqual([100, null]);
  expect(b.latest?.above50dDenominator).toBe(4);
  expect(b.comparison?.above50d).toMatchObject({ previousCovered: 5, currentCovered: 4, sharedCovered: 4, currentPct: null });
});

test("current coverage cannot lend legitimacy to an undersized shared comparison", () => {
  const { members, histories } = basket(10, 5);
  // This member has exactly 50 closes now and no full window one or five sessions ago.
  histories.set(members[0]!, rising.slice(-50));
  const b = breadthHistory(members, histories, dates, 1, .5);
  expect(b.latest?.pctAbove50d).toBe(100);
  expect(b.comparison?.above50d).toMatchObject({ currentCovered: 5, sharedCovered: 4, previousPct: null, currentPct: null });
});

test("default readings refuse a silently reduced universe and state the required coverage", () => {
  const { members, histories } = basket(1000, 3);
  const b = breadthHistory(members, histories, dates, 60);
  expect(b.latest).toMatchObject({ above50dDenominator: 3, pctAbove50d: null, washout: "unavailable", coverage50d: { minimumFraction: .95, sufficient: false } });
  expect(b.history.every(row => row.pctAbove50d === null)).toBe(true);
  expect(b.comparison?.above50d).toMatchObject({ sharedCovered: 3, previousPct: null, currentPct: null });
  expect(breadthReadings(members, histories, dates).readings.pctAbove50d).toEqual({ value: null, previous: null, change1w: null, denominator: 3, sharedDenominator: 3 });
});

test("invalid coverage fractions are rejected", () => {
  for (const fraction of [-1, 1.01, NaN, Infinity]) expect(() => breadthHistory([], new Map(), [], 20, fraction)).toThrow("min50dCoverage");
});

 test("default threshold includes 95 percent exactly and rejects incomplete stock coverage", () => {
  for (const [covered, sufficient] of [[950, true], [949, false], [838, false]] as const) {
    const { members, histories } = basket(1000, covered), b = breadthHistory(members, histories, dates, 1);
    expect(b.latest?.coverage50d.sufficient).toBe(sufficient);
    expect(b.latest?.pctAbove50d).toBe(sufficient ? 100 : null);
  }
 });
