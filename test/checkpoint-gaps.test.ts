import { useScoringConfig } from "./fixtures/scoring-settings";
import "./fixtures/scoring-config";
import { expect, test } from "bun:test";
import { grade, summarize } from "../src/grade";
import type { Bar } from "../src/data/bars";
import type { Idea } from "../src/store";
const rows = (close: (n: number) => number): Bar[] => Array.from({ length: 30 }, (_, n) => ({ date: new Date(Date.UTC(2026, 8, n + 1)).toISOString().slice(0, 10), close: close(n), high: 130, low: 95, open: 100, volume: 1 }));
const stock = rows((n) => n < 6 ? 100 : n === 6 ? 110 : 120);
const bench = rows(() => 500);
const idea: Idea = { id: "checkpoint", symbol: "TESTCO", source: "interactive", action: "buy", direction: "long", createdAt: "2026-09-01T18:00:00Z", horizonDays: 6, thesis: "Synthetic endpoint proof", observationBasis: "next_common_close", exitPrice: 90 };

test("an earned five-session checkpoint survives a later missing stock session", () => {
  const before = grade(idea, (s) => (s === "SPY" ? bench : stock).slice(0, 8));
  expect(before.checkpoints["5d"]).toEqual({ pct: 10, vsBenchPct: 10 });
  const after = grade(idea, (s) => s === "SPY" ? bench : stock.filter((x) => x.date !== "2026-09-09"));
  expect(after.checkpoints["5d"]).toEqual({ pct: 10, vsBenchPct: 10 });
  expect(after.checkpoints["21d"]).toEqual({ pct: 20, vsBenchPct: 20 });
  expect(after.plan?.horizon).toEqual({ date: "2026-09-07", pct: 10, vsBenchPct: 10 });
  expect(after.missingCloseDates).toEqual(["2026-09-09"]);
  expect(summarize([after]).all.d5).toEqual({ n: 1, avgPct: 10, avgVsBenchPct: 10, beatBenchPct: 100 });
});

test("an unavailable checkpoint endpoint is omitted without suppressing other observed endpoints", () => {
  const after = grade({ ...idea, horizonDays: 30 }, (s) => s === "SPY" ? bench : stock.filter((x) => x.date !== "2026-09-07"));
  expect(after.checkpoints["5d"]).toBeUndefined();
  expect(after.checkpoints["21d"]).toEqual({ pct: 20, vsBenchPct: 20 });
  expect(after.nowPct).toBe(20);
  expect(after.plan?.exitStatus).toBe("unknown");
});

useScoringConfig();
