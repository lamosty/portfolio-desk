import { useScoringConfig } from "./fixtures/scoring-settings";
import "./fixtures/scoring-config";
import { expect, test } from "bun:test";
import { grade, summarize } from "../src/grade";
import { linkIdeas, resolveIdeaFamilies, type Idea } from "../src/store";
const original: Idea = { id: "original", symbol: "TESTCO", source: "interactive", origin: "desk", action: "buy", direction: "long", createdAt: "2026-09-01T18:00:00Z", horizonDays: 30, thesis: "Original synthetic thesis", model: "engine / earlier", observationBasis: "next_common_close" };
const rows = (price: number) => Array.from({ length: 12 }, (_, n) => ({ date: new Date(Date.UTC(2026, 8, n + 1)).toISOString().slice(0, 10), close: n > 2 ? price : 100 }));

test("a different thesis from a newer model keeps independent returns for the same symbol/action/horizon", () => {
  const calls = linkIdeas([original, { ...original, id: "newer", createdAt: "2026-09-02T18:00:00Z", model: "engine / newer", thesis: "Different independent thesis" }, { ...original, id: "restated" }]);
  expect(calls.map((i) => i.amends ?? null)).toEqual([null, null, null]);
  const summary = summarize(calls.map((i) => grade(i, (s) => rows(s === "SPY" ? 100 : 120))));
  expect(summary.all.now).toEqual({ n: 3, avgPct: 20, avgVsBenchPct: 20, beatBenchPct: 100 });
  expect(summary.byModel["engine / newer"]?.now).toEqual({ n: 1, avgPct: 20, avgVsBenchPct: 20, beatBenchPct: 100 });
});

test("the named amendment defines identity even when instrument and origin change", () => {
  const calls = linkIdeas([original, { ...original, id: "amendment", amends: "original", symbol: "OTHERCO", origin: "owner" }, { ...original, id: "next-amendment", amends: "amendment" }]);
  expect(calls[1]?.rootId).toBe("original");
  expect(calls[2]?.rootId).toBe("original");
  const summary = summarize(calls.map((i) => grade(i, (s) => rows(s === "SPY" ? 100 : 120))));
  expect(summary.all.linkedCalls).toBe(2);
  expect(summary.all.now?.n).toBe(1);
});

test("temporary closing exits ignore intraday lows and exact ties, and stop at their last date", () => {
  const stock = ["2026-09-01", "2026-09-02", "2026-09-03", "2026-09-04", "2026-09-08"].map((date, i) =>
    ({ date, open: 100, high: 101, low: 80, close: i === 2 ? 95 : i >= 3 ? 94 : 100 }));
  const get = (symbol: string) => symbol === "TESTCO" ? stock : stock.map(b => ({ ...b, low: 100, close: 100 }));
  const closing = grade({ ...original, exitPrice: 95, exitBasis: "close" }, get);
  expect(closing.plan?.exitObservation?.date).toBe("2026-09-04");
  const expired = grade({ ...original, exitPrice: 95, exitBasis: "close", exitUntil: "2026-09-03" }, get);
  expect(expired.plan?.exitStatus).toBe("not_observed");
  expect(grade({ ...original, exitPrice: 95 }, get).plan?.exitObservation?.date).toBe("2026-09-03");
});

test("the current family inherits the entry gate and uses the amended exit while retaining dated rows", () => {
  const root = { ...original, entryMin: 85, entryMax: 100, entryCondition: "Synthetic results condition", stageFraction: .5, exitPrice: 80 };
  const amended = { ...original, id: "amended", amends: root.id, createdAt: "2026-09-02T18:00:00Z", entryMax: 95, exitPrice: 90, exitBasis: "close" as const };
  const cancelled = { ...original, id: "cancelled", amends: amended.id, createdAt: "2026-09-03T18:00:00Z", action: "cancelled plan" };
  const afterCancel = { ...original, id: "after-cancel", amends: cancelled.id, createdAt: "2026-09-04T18:00:00Z", exitPrice: 93 };
  const independent = { ...original, id: "independent", createdAt: afterCancel.createdAt };
  const journal = [root, amended, cancelled, afterCancel, independent], unchanged = structuredClone(journal);
  const asOf = resolveIdeaFamilies(journal, Date.parse(amended.createdAt));
  expect(asOf.get(root.id)).toMatchObject({ cancelled: false, head: {
    id: amended.id, exitPrice: 90, exitBasis: "close", entryMin: 85, entryMax: 95, entryCondition: root.entryCondition, stageFraction: .5,
  } });
  expect(asOf.get(root.id)?.history.map(i => [i.id, i.exitPrice, i.entryMin, i.entryMax])).toEqual([[root.id, 80, 85, 100], [amended.id, 90, undefined, 95]]);
  const current = resolveIdeaFamilies(journal);
  expect(current.get(root.id)).toMatchObject({ cancelled: true, head: { id: cancelled.id } });
  expect(current.get(root.id)?.history.at(-1)).toMatchObject({ id: afterCancel.id, exitPrice: 93 });
  expect(current.get(independent.id)).toMatchObject({ cancelled: false, head: { id: independent.id } });
  expect(journal).toEqual(unchanged);
});

useScoringConfig();
