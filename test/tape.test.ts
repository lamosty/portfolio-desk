import { useScoringConfig } from "./fixtures/scoring-settings";
import "./fixtures/scoring-config";
import { expect, test } from "bun:test";
import { grade, summarize, type Graded } from "../src/grade";
import type { Idea } from "../src/store";

const g = (id: string, day: string, flow: NonNullable<Idea["tape"]>["flow"] | undefined, pct: number, extra: Partial<Graded> = {}): Graded => ({
  id, symbol: "SYN", action: "buy", source: "interactive", origin: "desk", model: "Synthetic", createdAt: `${day}T14:00:00Z`,
  kind: "stock", sessions: 64, nowPct: pct + 1, nowVsBenchPct: pct,
  checkpoints: { "5d": { pct: pct + 1, vsBenchPct: pct }, "21d": { pct: pct + 1, vsBenchPct: pct }, "63d": { pct: pct + 1, vsBenchPct: pct } },
  ...(flow ? { tape: { flow, story: "Synthetic story." } } : {}), ...extra,
});
const today = "2026-11-03";

test("tape uses existing share grading and counts in inclusive 30/90/all call-date windows", () => {
  const calls = [g("new", today, "with", 6), g("30-edge", "2026-10-05", "with", -2),
    g("31", "2026-10-04", "against", -5), g("90-edge", "2026-08-06", "mixed", 3), g("91", "2026-08-05", undefined, -1)];
  const s = summarize(calls, calls, undefined, today);
  expect(s.byTape["30d"].with).toEqual(summarize(calls.slice(0, 2), calls, undefined, today).byModel.Synthetic!);
  expect(s.byTape["30d"].with.now).toEqual({ n: 2, avgPct: 3, avgVsBenchPct: 2, beatBenchPct: 50 });
  expect(s.byTape["30d"].against).toEqual({ ideas: 0 });
  expect(s.byTape["90d"].against.now).toMatchObject({ n: 1, avgVsBenchPct: -5 });
  expect(s.byTape["90d"].mixed.ideas).toBe(1);
  expect(s.byTape["90d"].none.ideas).toBe(0);
  expect(s.byTape.all.none).toMatchObject({ ideas: 1, now: { n: 1, avgVsBenchPct: -1 }, d5: { n: 1 }, d21: { n: 1 }, d63: { n: 1 } });
});

test("options, intents, unfilled calls and evidence amendments cannot inflate tape returns", () => {
  const calls = [g("root", today, "with", 4), g("amendment", today, "against", 99, { amends: "root", rootId: "root" }),
    g("option", today, "with", 99, { kind: "option" }), g("intent", today, "with", 99, { kind: "intent" }),
    ...(["pending", "unknown", "not_filled"] as const).map(fill => g(fill, today, "mixed", 99, { fill })),
    g("ungraded", today, undefined, 99, { sessions: 0, nowPct: undefined, nowVsBenchPct: undefined, checkpoints: {}, ungraded: "No closes." })];
  const s = summarize(calls, calls, undefined, today).byTape.all;
  expect(s.with).toMatchObject({ ideas: 1, now: { n: 1, avgVsBenchPct: 4 } });
  expect(s.against).toEqual({ ideas: 1, linkedCalls: 1 });
  expect(s.mixed.now).toBeUndefined();
  expect(s.mixed).toMatchObject({ ideas: 3, pendingFill: 1, unknownFill: 1, notFilled: 1 });
  expect(s.none).toEqual({ ideas: 1, ungraded: 1 });
});

test("sell labels retain the existing direction-adjusted benchmark result", () => {
  const call: Idea = { id: "sell", createdAt: "2026-09-01T13:00:00Z", source: "interactive", symbol: "SYN", action: "sell", direction: "short",
    horizonDays: 2, thesis: "Synthetic sale.", tape: { flow: "with", story: "Synthetic group weakness." } };
  const result = grade(call, symbol => [{ date: "2026-09-01", close: 100 }, { date: "2026-09-02", close: 100 }, { date: "2026-09-03", close: symbol === "SPY" ? 102 : 90 }]);
  expect(result.tape).toEqual(call.tape);
  expect(result.nowVsBenchPct).toBe(12);
  expect(summarize([result], [result], undefined, today).byTape.all.with.now?.avgVsBenchPct).toBe(12);
});

useScoringConfig();
