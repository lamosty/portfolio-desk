import { useScoringConfig } from "./fixtures/scoring-settings";
import "./fixtures/scoring-config";
import { expect, test } from "bun:test";
import { grade, summarize, type Graded } from "../src/grade";
import { ideaCallCheck, validateContrarian, type Idea } from "../src/store";
import type { FindCheckNote } from "../src/agreement-types";

const notes: Record<string, { createdAt: string; symbols: string[]; model?: string }> = {
  "check.md": { createdAt: "2026-09-01T10:00:00Z", symbols: ["SYN", "SYNTWO"], model: "Synthetic writer" },
  "review.md": { createdAt: "2026-09-01T11:00:00Z", symbols: ["SYN", "SYNTWO"], model: "Synthetic reviewer" },
  "opposition.md": { createdAt: "2026-09-01T12:00:00Z", symbols: ["SYN", "SYNTWO"], model: "Synthetic opponent" },
  "shared-model.md": { createdAt: "2026-09-01T12:00:00Z", symbols: ["SYN"], model: "Synthetic writer" },
  "shared-review.md": { createdAt: "2026-09-01T12:00:00Z", symbols: ["SYN"], model: "Synthetic writer" },
  "unattributed.md": { createdAt: "2026-09-01T12:00:00Z", symbols: ["SYN"] },
  "unattributed-check.md": { createdAt: "2026-09-01T12:00:00Z", symbols: ["SYN"] },
  "unattributed-review.md": { createdAt: "2026-09-01T12:00:00Z", symbols: ["SYN"] },
};
const findNote: FindCheckNote = file => notes[file];
const idea = (extra: Partial<Idea> = {}): Idea => ({ id: "synthetic", createdAt: "2026-09-01T13:00:00Z", source: "interactive",
  symbol: "SYN", action: "buy", direction: "long", horizonDays: 30, thesis: "Synthetic call for testing only.",
  model: "Synthetic logger", check: "check.md", review: "review.md", verdict: "agree", ...extra });
const graded = (id: string, pct: number, extra: Partial<Graded> = {}): Graded => ({ ...idea(), id, origin: "desk", kind: "stock", sessions: 2,
  nowPct: pct, nowVsBenchPct: pct, observationEndDate: "2026-09-03", plan: { horizonDate: "2026-09-03" }, checkpoints: {}, pendingEntry: undefined, ...extra });

test("a shared note validates per-call flip/keep/size, independently of callCheck", () => {
  for (const symbol of ["SYN", "SYNTWO"]) for (const stance of ["flip", "keep"] as const) {
    const call = idea({ symbol, contrarian: { note: "opposition.md", stance, sizePct: 0 } });
    expect(() => validateContrarian(call, findNote)).not.toThrow();
    expect(ideaCallCheck(call, [call], findNote)).toEqual(ideaCallCheck({ ...call, contrarian: undefined }, [call], findNote));
  }
  expect(() => validateContrarian(idea(), findNote)).not.toThrow();
  const invalid = [null, { note: "../opposition.md", stance: "flip" }, { note: "absent.md", stance: "keep" },
    { note: "check.md", stance: "flip" }, { note: "review.md", stance: "keep" }, { note: "opposition.md", stance: "against" },
    ...[-1, 101, NaN, Infinity, "2"].map(sizePct => ({ note: "opposition.md", stance: "flip", sizePct }))];
  for (const contrarian of invalid) expect(() => validateContrarian(idea({ contrarian: contrarian as any }), findNote)).toThrow();
  expect(() => validateContrarian(idea({ symbol: "OTHER", contrarian: { note: "opposition.md", stance: "keep" } }), findNote)).toThrow("does not include OTHER");
});

test("grade retains call-specific voice evidence and uses its existing signed sell return", () => {
  const call = idea({ action: "sell", horizonDays: 2, entryDate: "2026-09-01", entryPrice: 100, benchEntry: 100, contrarian: { note: "opposition.md", stance: "flip", sizePct: 1.3 } });
  const g = grade(call, symbol => [{ date: "2026-09-01", close: 100 }, { date: "2026-09-02", close: 100 }, { date: "2026-09-03", close: symbol === "SPY" ? 100 : 110 }]);
  expect(g.nowPct).toBe(-10);
  expect(g.contrarian).toEqual(call.contrarian);
  expect(summarize([g], [g], findNote).voices.contrarian).toMatchObject({ n: 1, right: 1, hitRatePct: 100 });
});

test("voices score backing a win and opposing a loss, by note model with same-writer counts", () => {
  const calls = [graded("win", 10, { contrarian: { note: "opposition.md", stance: "flip" } }),
    graded("loss", -5, { verdict: "disagree", contrarian: { note: "opposition.md", stance: "flip" } }),
    graded("keep", 3, { review: "shared-review.md", contrarian: { note: "shared-model.md", stance: "keep", sizePct: 2 } })];
  const voices = summarize(calls, calls, findNote).voices;
  expect(voices.writer).toMatchObject({ right: 2, n: 3, hitRatePct: 66.7, sameModelAsWriter: 3 });
  expect(voices.reviewer).toMatchObject({ right: 3, n: 3, hitRatePct: 100, sameModelAsWriter: 1 });
  expect(voices.contrarian).toMatchObject({ right: 2, n: 3, hitRatePct: 66.7, sameModelAsWriter: 1 });
  expect(voices.contrarian.byModel["Synthetic opponent"]).toEqual({ right: 1, n: 2, hitRatePct: 50, sameModelAsWriter: 0 });
  expect(voices.contrarian.byModel["Synthetic writer"]?.sameModelAsWriter).toBe(1);
  expect(voices.writer.byModel["Synthetic logger"]).toBeUndefined();
});

test("missing notes and unknown metadata do not invent voices or independent model agreement", () => {
  const calls = [graded("missing", 5, { check: undefined, review: undefined, verdict: undefined }),
    graded("unknown", -5, { check: "unattributed-check.md", review: "unattributed-review.md", contrarian: { note: "unattributed.md", stance: "flip" } }),
    graded("absent", 5, { review: "absent.md", contrarian: { note: "absent.md", stance: "keep" } })];
  const voices = summarize(calls, calls, findNote).voices;
  expect(voices.writer.n).toBe(3);
  expect(voices.writer.byModel["Synthetic logger"]?.n).toBe(2);
  expect(voices.reviewer).toMatchObject({ n: 1, right: 0, sameModelAsWriter: 0 });
  expect(voices.contrarian.byModel.unknown).toEqual({ right: 1, n: 1, hitRatePct: 100, sameModelAsWriter: 0 });
  expect(summarize([]).voices.contrarian).toEqual({ n: 0, right: 0, hitRatePct: null, sameModelAsWriter: 0, byModel: {} });
});

test("evidence amendments and first option activation retain a single independent outcome", () => {
  const root = graded("root", -10), evidence = graded("evidence", -10, { amends: "root", rootId: "root", check: undefined, review: undefined, verdict: undefined,
    contrarian: { note: "opposition.md", stance: "flip" } });
  const pending = graded("pending", 99, { kind: "option", pendingEntry: { condition: "traded", fillBy: "2026-09-10", note: "Synthetic reference." } });
  const activated = graded("activated", 99, { kind: "option", amends: "pending", rootId: "pending", option: { expiry: "2026-09-18", status: "settled", returnOnRiskPct: -100 },
    contrarian: { note: "opposition.md", stance: "flip" } });
  const later = { ...activated, id: "later", amends: "activated" };
  const calls = [root, evidence, pending, activated, later];
  const voices = summarize(calls, calls, findNote).voices;
  expect(voices.writer).toMatchObject({ n: 2, right: 0 });
  expect(voices.contrarian).toMatchObject({ n: 2, right: 2 });
  expect(summarize([root], calls, findNote).voices.contrarian.n).toBe(1);
});

test("voice N excludes pending, missing, intent, open and model-priced outcomes like the scoreboard", () => {
  const calls: Graded[] = [graded("good", 10), ...["pending", "not_filled", "unknown"].map(fill => graded(fill, 99, { fill: fill as Graded["fill"] })),
    graded("no-price", 99, { nowPct: undefined }), graded("no-benchmark", 99, { nowVsBenchPct: undefined }), graded("no-session", 99, { sessions: 0 }),
    graded("intent", 99, { kind: "intent" }), graded("open", 99, { kind: "option", option: { expiry: "2026-12-18", status: "open" } }),
    graded("model", 99, { kind: "option", option: { expiry: "2026-09-18", status: "settled", returnOnRiskPct: 99, modelPriced: true } }),
    graded("bad", 99, { kind: "option", ungraded: "Synthetic unavailable premium.", option: { expiry: "2026-09-18", status: "settled", returnOnRiskPct: 99 } })];
  expect(summarize(calls, calls, findNote).voices.writer).toMatchObject({ n: 2, right: 2 });
  expect(summarize(calls, calls, findNote).voices.outcomeBasis).toEqual({ benchmarkExcess: 1, absoluteStockReturnFallback: 1, optionReturnOnRisk: 0 });
});

test("voices wait for horizon or 20 sessions, and prefer horizon excess over a later absolute gain", () => {
  const atHorizon = graded("mature", 40, { nowVsBenchPct: 30, plan: { horizonDate: "2026-09-03", horizon: { date: "2026-09-03", pct: 10, vsBenchPct: -5 } },
    contrarian: { note: "opposition.md", stance: "flip" } });
  const future = graded("future", 99, { plan: { horizonDate: "2026-10-01" } });
  const shortLegacy = graded("legacy-open", 99, { plan: undefined, sessions: 19 });
  const legacy = graded("legacy-mature", -10, { plan: undefined, sessions: 20, nowVsBenchPct: 2 });
  const voices = summarize([atHorizon, future, shortLegacy, legacy], undefined, findNote).voices;
  expect(voices.open).toBe(2);
  expect(voices.writer).toMatchObject({ n: 2, right: 1 });
  expect(voices.contrarian).toMatchObject({ n: 1, right: 1 });
  expect(voices.outcomeBasis.benchmarkExcess).toBe(2);
});

test("legacy missing horizon can still be graded without inventing a horizon date", () => {
  const call = idea({ horizonDays: undefined as any, entryDate: "2026-09-01", entryPrice: 100 });
  const rows = Array.from({ length: 22 }, (_, n) => ({ date: new Date(Date.parse("2026-09-01") + n * 864e5).toISOString().slice(0, 10), close: 100 + n }));
  const g = grade(call, () => rows);
  expect(g.plan?.horizonDate).toBeUndefined();
  expect(g.sessions).toBe(20);
  expect(summarize([g], [g], findNote).voices.writer.n).toBe(1);
});

useScoringConfig();
