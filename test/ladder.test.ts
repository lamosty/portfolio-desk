import { expect, test } from "bun:test";
import { buildLadder, ideaLadderComparison, ladderSummary, ladderViewDetails, latestPastResults, oldestLotTaxDate, perYearReturn, assessView, type LadderInput } from "../src/ladder";
import { ladderViewSchema, ladderViewWriteSchema, noteSiteFieldsSchema, readNoteSiteFields, type LadderView, type LadderWithdrawal } from "../src/note-fields";
import { parseNoteMetadataUpdate, type Note, type Idea } from "../src/store";
import type { BookPlanStep } from "../src/agreement-types";
import type { LiveSnapshot } from "../src/data/ibkr";

const date = "2031-04-12";
const view = (symbol = "SYNTA", expectedReturnPct = 10) => ({ symbol, expectedReturnPct, returnParts: [{ label: "Synthetic growth input", pct: expectedReturnPct + 5, basis: "model" as const }, { label: "Downside case", pct: -5, basis: "scenario" as const }], horizon: "2032-04-12", evidenceDate: date, lossAtExitPct: 20, lossKind: "scenario", lossPrice: 80 } satisfies LadderView);
const note = (file = "check.md", ladderView: LadderView | null = view(), createdAt = `${date}T10:00:00Z`): Note => ({ file, title: "Synthetic evidence", body: "Synthetic only.", source: "background", symbols: ladderView ? [ladderView.symbol] : ["SYNTA"], sources: [], createdAt, ...(ladderView ? { ladderView } : {}) });
const idea = (fields: Partial<Idea> = {}): Idea => ({ id: "syn-idea", symbol: "SYNTA", action: "buy", direction: "long", horizonDays: 365, thesis: "Synthetic only.", source: "background", createdAt: `${date}T11:00:00Z`, check: "check.md", review: "review.md", verdict: "agree", ...fields });
const step = (state: BookPlanStep["state"], id: string = state): BookPlanStep => ({ id, symbol: "SYNTA", title: "Synthetic step", date, condition: "Synthetic condition", state, sizePctNav: 3 });
const position = (symbol: string, secType = "STK", marketValue = 1000): LiveSnapshot["positions"][number] => ({ symbol, secType, marketValue, marketPrice: 10, quantity: 100, avgCost: 8, unrealizedPnl: 200, currency: "USD" });
const snapshot = (): LiveSnapshot => ({ account: "SYNTHETIC", fetchedAt: `${date}T09:00:00Z`, accounts: 1, baseCurrency: "USD", netLiquidation: 10000, totalCash: 7000, fx: {}, positions: [position("SYNTA")], fills: [] });
const input = (patch: Partial<LadderInput> = {}): LadderInput => ({ snapshot: snapshot(), today: date, steps: [], notes: [], ideas: [], ...patch });
const reviewed = (symbol = "SYNTA", ret = 10) => [note("check.md", view(symbol, ret)), note("review.md", null, `${date}T12:00:00Z`)];

test("ladderView validates real calendar dates, finite percentages, positive loss and horizon order", () => {
  expect(ladderViewSchema.parse(view())).toEqual(view());
  expect(ladderViewSchema.parse(view("CASH", -2)).expectedReturnPct).toBe(-2);
  for (const patch of [{ symbol: "bad name" }, { horizon: "2031-02-30" }, { evidenceDate: "2031-13-01" }, { horizon: "2031-04-11" }, { expectedReturnPct: Infinity }, { lossAtExitPct: 0 }, { lossAtExitPct: -1 }, { extra: true }])
    expect(ladderViewSchema.safeParse({ ...view(), ...patch }).success).toBe(false);
  expect(readNoteSiteFields({ ladderView: { bad: true }, headline: "Synthetic" })).toEqual({ headline: "Synthetic" });
  expect(readNoteSiteFields({ ladderView: view() }).ladderView).toEqual(view());
});

test("cash may have zero loss while negative losses and zero on other symbols are refused", () => {
  const cash = { ...view("CASH", 4), lossAtExitPct: 0, lossKind: "exit" as const, lossPrice: undefined };
  expect(ladderViewSchema.parse(cash)).toEqual(cash);
  expect(readNoteSiteFields({ ladderView: cash }).ladderView).toEqual(cash);
  for (const patch of [{ symbol: "SYNTA" }, { lossAtExitPct: -1 }]) {
    expect(ladderViewSchema.safeParse({ ...cash, ...patch }).success).toBe(false);
    expect(readNoteSiteFields({ ladderView: { ...cash, ...patch } })).toEqual({});
  }
  const line = buildLadder(input({ notes: [note("cash.md", cash)] })).lines.find(l => l.symbol === "CASH");
  expect(line).toMatchObject({ rank: 1, horizonReturnPct: 4, portfolioLossPct: 0, lossKind: "exit" });
});

test("cash-balance estimates including legacy CASH views never apply to the equity with ticker CASH", () => {
  const cash = { ...view("CASH", 4), lossAtExitPct: 0 };
  const equity = { ...view("CASH", 12), instrumentKind: "equity" as const };
  expect(ladderViewSchema.safeParse({ ...equity, lossAtExitPct: 0 }).success).toBe(false);
  expect(readNoteSiteFields({ ladderView: { ...equity, lossAtExitPct: 0 } })).toEqual({});
  expect(ladderViewSchema.safeParse({ ...cash, instrumentKind: "cash" }).success).toBe(true);
  const cashNote = note("cash.md", cash), stockNote = note("stock.md", equity);
  const base = { snapshot: held("CASH"), hurdleSymbol: "CASH", today: "2031-04-20",
    results: { CASH: [{ fiscal: "2031Q1", reportDate: "2031-04-13", dateSource: "issuer" as const }] } };
  for (const legacy of [cash, { ...cash, lossAtExitPct: 1 }]) {
    const ladder = buildLadder(input({ ...base, notes: [note("legacy.md", legacy)] }));
    expect(ladder.lines.find(l => l.kind === "cash")).toMatchObject({ horizonReturnPct: 4 });
    expect(ladder.lines.find(l => l.kind === "holding")).toMatchObject({ rank: null, portfolioLossPct: null, perYearPct: null, state: "no view" });
    expect(ladder.hurdle).toMatchObject({ perYearPct: null, state: "no view" });
    const call = idea({ symbol: "CASH", check: "legacy.md" });
    expect(ideaLadderComparison(call, [call], [note("legacy.md", legacy)], ladder)).toBeUndefined();
  }
  const both = buildLadder(input({ ...base, notes: [cashNote, stockNote] }));
  expect(both.lines.find(l => l.kind === "cash")).toMatchObject({ horizonReturnPct: 4, portfolioLossPct: 0, note: "cash.md", stale: false });
  expect(both.lines.find(l => l.kind === "holding")).toMatchObject({ horizonReturnPct: 12, portfolioLossPct: 2, note: "stock.md", stale: true });
  expect(both.hurdle).toMatchObject({ horizonReturnPct: 12, note: "stock.md" });
  const gone: Note = { ...note("stock-gone.md", null, "2031-05-01T10:00:00Z"), ladderView: { symbol: "CASH", instrumentKind: "equity", status: "withdrawn", reason: "Synthetic equity forecast no longer supported" } };
  const changed = buildLadder(input({ ...base, notes: [cashNote, stockNote, gone] }));
  expect(changed.lines.find(l => l.kind === "holding")).toMatchObject({ rank: null, portfolioLossPct: null, unranked: expect.stringContaining("withdrawn") });
  expect(changed.lines.find(l => l.kind === "cash")).toMatchObject({ horizonReturnPct: 4, portfolioLossPct: 0 });
});

test("one note accepts up to twelve unique-symbol views while retaining the single form", () => {
  const list = Array.from({ length: 12 }, (_, i) => view(`SYNT${i}`));
  expect(ladderViewWriteSchema.parse(list)).toEqual(list);
  expect(readNoteSiteFields({ ladderView: list }).ladderView).toEqual(list);
  for (const invalid of [[], [...list, view("EXTRA")], [view(), view()], [view(), { ...view("SYNTB"), lossAtExitPct: -1 }]]) {
    expect(ladderViewWriteSchema.safeParse(invalid).success).toBe(false);
    expect(readNoteSiteFields({ ladderView: invalid })).toEqual({});
  }
  expect(ladderViewWriteSchema.parse(view())).toEqual(view());
});

test("new views require bounded return drivers that sum within half a point and a valid loss kind", () => {
  for (const patch of [{ returnParts: undefined }, { lossKind: undefined }, { lossKind: "stop" }, { lossPrice: 0 }, { lossPrice: Infinity },
    { returnParts: [] }, { returnParts: Array.from({ length: 7 }, () => ({ label: "Synthetic input", pct: 10 / 7, basis: "model" })) },
    { returnParts: [{ label: " ", pct: 10, basis: "model" }] }, { returnParts: [{ label: "x".repeat(101), pct: 10, basis: "model" }] },
    { returnParts: [{ label: "Synthetic\ninput", pct: 10, basis: "model" }] }, { returnParts: [{ label: "Synthetic input", pct: Infinity, basis: "model" }] },
    { returnParts: [{ label: "Synthetic input", pct: 9.49, basis: "model" }] }])
    expect(ladderViewSchema.safeParse({ ...view(), ...patch }).success).toBe(false);
  expect(ladderViewSchema.safeParse({ ...view(), returnParts: [{ label: "Synthetic growth, 12 points", pct: 12, basis: "model" }, { label: "Synthetic drag, 2 points", pct: -2, basis: "scenario" }] }).success).toBe(true);
  for (const pct of [9.5, 10.5]) expect(ladderViewSchema.safeParse({ ...view(), returnParts: [{ label: "Synthetic input", pct, basis: "model" }] }).success).toBe(true);
  expect(ladderViewSchema.safeParse({ ...view("SYNTA", 0.6), returnParts: [{ label: "Synthetic decimal input", pct: 1.1, basis: "model" }] }).success).toBe(true);
  expect(ladderViewSchema.safeParse({ ...view(), lossKind: "exit", lossPrice: undefined }).success).toBe(true);
});

test("legacy views and metadata read with missing basis and unlabelled loss, keeping review but not rank", () => {
  const { returnParts, lossKind, lossPrice, ...legacy } = view();
  expect(readNoteSiteFields({ ladderView: legacy }).ladderView).toEqual(legacy);
  expect(ladderViewSchema.safeParse(legacy).success).toBe(false);
  const update = parseNoteMetadataUpdate(JSON.stringify({ version: 1, key: "a".repeat(64), noteFile: "check.md", updatedAt: `${date}T11:00:00Z`, metadata: { symbols: ["SYNTA"], sources: [], ladderView: legacy } }));
  expect(update?.metadata.ladderView).toEqual(legacy);
  const notes = [note("check.md", legacy), note("review.md", null, `${date}T12:00:00Z`)];
  const ladder = buildLadder(input({ notes, ideas: [idea()], hurdleSymbol: "SYNTA" }));
  expect(ladder.lines[0]).toMatchObject({ state: "checked", rank: null, beatsHurdle: null, perYearPct: (1.1 ** (365 / 366) - 1) * 100, returnBasis: "return basis missing", lossKind: "unlabelled", loss: "loses 20% of this position, unlabelled as exit or scenario." });
  expect(ladder.lines[0]!.unranked).toStartWith("Not yet checked: no return parts");
  expect(ladder.counts).toMatchObject({ checked: 1, ranked: 0, unranked: 1 });
  expect(ladderSummary(ladder).topRung).toBeNull();
  expect(ladderSummary(ladder).hurdle).toMatchObject({ returnBasis: "return basis missing", lossKind: "unlabelled", perYearPct: Math.round(((1.1 ** (365 / 366) - 1) * 100) * 100) / 100 });
  expect(ideaLadderComparison(idea(), [idea()], notes, ladder)).toMatchObject({ returnBasis: "return basis missing", lossKind: "unlabelled", beatsHurdle: null });
});

test("scenario and exit losses retain different wording on lines, summaries and idea comparisons", () => {
  for (const lossKind of ["scenario", "exit"] as const) {
    const notes = [note("check.md", { ...view(), lossKind }), note("review.md", null, `${date}T12:00:00Z`)];
    const ladder = buildLadder(input({ notes, ideas: [idea()], hurdleSymbol: "SYNTA" }));
    const expected = lossKind === "scenario" ? "loses 20% of this position in a fall to 80; a scenario, not a cap; losses can be greater." : "loses 20% of this position at the exit of 80; gaps can lose more.";
    expect(ladder.lines[0]).toMatchObject({ lossKind, loss: expected, view: { returnParts: view().returnParts, lossPrice: 80 } });
    expect(ladderSummary(ladder).topRung).toMatchObject({ lossKind, loss: expected });
    expect(ladderSummary(ladder).hurdle).toMatchObject({ lossKind, loss: expected });
    expect(ideaLadderComparison(idea(), [idea()], notes, ladder)).toMatchObject({ lossKind, loss: expected });
    expect(ladderViewDetails({ ...view(), lossKind, lossPrice: undefined }).loss).not.toContain("undefined");
  }
});

test("all line kinds aggregate shares/funds and options by underlying, but sold puts stay separate", () => {
  const s = snapshot();
  const option = { underlying: "SYNTA", right: "C", strike: 12, expiry: "2031-06-12", multiplier: 100 };
  s.positions.push(position("SYNTF"), { ...position("synthetic call", "OPT", 50), option, quantity: 1 },
    { ...position("second call", "OPT", -20), option, quantity: -1 },
    { ...position("synthetic put", "OPT", -30), option: { ...option, right: "P" }, quantity: -1 },
    { ...position("ignored"), quantity: 0 });
  const ladder = buildLadder(input({ snapshot: s, steps: [step("next"), step("gate"), step("waiting"), step("done"), { ...step("next", "no-symbol"), symbol: undefined }] }));
  expect(ladder.lines.filter(l => l.kind === "holding").map(l => l.symbol)).toEqual(["SYNTA", "SYNTF"]);
  expect(ladder.lines.find(l => l.kind === "option")).toMatchObject({ symbol: "SYNTA", weightPct: .7 });
  expect(ladder.lines.find(l => l.kind === "sold-put")).toMatchObject({ symbol: "SYNTA", weightPct: 12 });
  expect(ladder.lines.filter(l => l.kind === "plan")).toHaveLength(3);
  expect(ladder.lines.find(l => l.kind === "cash")).toMatchObject({ symbol: "CASH", weightPct: 58, grossWeightPct: 70 });
});

test("review status follows the newest note and the latest family evidence", () => {
  const checks = reviewed();
  expect(buildLadder(input({ notes: checks, ideas: [idea()] })).lines[0]!.state).toBe("checked");
  expect(buildLadder(input({ notes: checks, ideas: [idea({ verdict: "disagree" })] })).lines[0]!.state).toBe("disagrees");
  expect(buildLadder(input({ notes: checks, ideas: [idea({ review: "missing.md" })] })).lines[0]!.state).toBe("unreviewed");
  expect(buildLadder(input({ notes: checks, ideas: [idea({ action: "hold", deskView: "skip" })] })).lines[0]!.state).toBe("checked");
  expect(buildLadder(input()).lines.every(l => l.state === "no view")).toBe(true);
  const amendment = idea({ id: "amendment", rootId: "syn-idea", amends: "syn-idea", verdict: "disagree" });
  expect(buildLadder(input({ notes: checks, ideas: [idea(), amendment] })).lines[0]!.state).toBe("disagrees");
  expect(buildLadder(input({ notes: [...checks, note("new.md", view(), `${date}T14:00:00Z`)], ideas: [idea()] })).lines[0]!.state).toBe("unreviewed");
  expect(buildLadder(input({ notes: checks, steps: [{ ...step("gate"), check: "check.md", review: "review.md", verdict: "agree" }] })).lines[0]!.state).toBe("checked");
  const earlyReview = note("review.md", null, `${date}T09:00:00Z`);
  expect(buildLadder(input({ notes: [checks[0]!, earlyReview], ideas: [idea()] })).lines[0]!.state).toBe("unreviewed");
});

test("ladder inherits review evidence and drops Book steps linked to a cancelled family", () => {
  const root = idea();
  const amended = idea({ id: "amended", amends: root.id, check: undefined, review: undefined, verdict: undefined });
  const linked = { ...step("waiting"), ideaId: amended.id };
  const independent = step("waiting", "independent");
  const base = { notes: reviewed(), steps: [linked, independent] };
  const active = buildLadder(input({ ...base, ideas: [root, amended] }));
  expect(active.lines.find(x => x.kind === "holding")?.state).toBe("checked");
  expect(active.lines.filter(x => x.kind === "plan")).toHaveLength(2);
  const cancelled = { ...amended, id: "cancelled", amends: amended.id, action: "cancel plan" };
  const stopped = buildLadder(input({ ...base, ideas: [root, amended, cancelled] }));
  expect(stopped.lines.find(x => x.kind === "holding")?.state).toBe("unreviewed");
  expect(stopped.lines.filter(x => x.kind === "plan").map(x => x.id)).toEqual(["plan:independent:1"]);
});

test("ranking uses 30-day floor, preserves raw returns and portfolio loss, and compares an external hurdle", () => {
  const short = { ...view("SYNTA", 3), horizon: date };
  const ladder = buildLadder(input({ notes: [note("short.md", short), note("cash.md", view("CASH", 1)), note("hurdle.md", view("SYNTH", 8))], hurdleSymbol: "SYNTH", snapshot: { ...snapshot(), positions: [...snapshot().positions, position("SYNTZ")] } }));
  expect(ladder.lines.map(l => l.symbol)).toEqual(["SYNTA", "CASH", "SYNTZ"]);
  expect(ladder.lines[0]!.view!.expectedReturnPct).toBe(3);
  expect(ladder.lines[0]!.perYearPct).toBeCloseTo((1.03 ** (365 / 30) - 1) * 100, 10);
  expect(ladder.lines[0]).toMatchObject({ rank: 1, horizonReturnPct: 3, horizon: date });
  expect(ladder.lines[0]!.portfolioLossPct).toBe(2);
  expect(ladder.lines[0]!.beatsHurdle).toBe(true);
  expect(ladder.lines[1]!.beatsHurdle).toBe(false);
  expect(ladder.lines[2]!.beatsHurdle).toBeNull();
  expect(buildLadder(input()).hurdle).toBeNull();
});

const trade = (date: string, side: "BUY" | "SELL", quantity: number) => ({ symbol: "SYNTA", date, side, quantity, assetClass: "STK" });
test("FIFO keeps a partly sold oldest lot and advances only when it is exhausted; incomplete records stay unknown", () => {
  const trades = [trade("2030-01-01", "BUY", 100), trade("2030-02-01", "BUY", 100), trade("2031-01-01", "SELL", 40)];
  expect(oldestLotTaxDate("SYNTA", 160, trades)).toBe("2031-01-01");
  expect(oldestLotTaxDate("SYNTA", 100, [...trades, trade("2031-02-01", "SELL", 60)])).toBe("2031-02-01");
  expect(oldestLotTaxDate("SYNTA", 100, [])).toBeNull();
  expect(oldestLotTaxDate("SYNTA", 159, trades)).toBeNull();
  expect(oldestLotTaxDate("SYNTA", 160, trades, false)).toBeNull();
  expect(oldestLotTaxDate("SYNTA", 5, [trade("2030-01-01", "SELL", 5), trade("2031-01-01", "BUY", 10)])).toBeNull();
});

test("bottom rung is the lowest ranked holding with a view, with its reconciled tax date", () => {
  const ladder = buildLadder(input({ notes: [note("check.md", view()), note("cash.md", view("CASH", -20))], trades: [trade("2030-01-01", "BUY", 120), trade("2031-01-01", "SELL", 20)] }));
  expect(ladder.bottomRung).toMatchObject({ symbol: "SYNTA", kind: "holding", taxDate: "2031-01-01" });
  expect(buildLadder(input({ notes: [note()] })).bottomRung).toMatchObject({ taxDate: null, taxDateNote: "tax date unknown" });
  expect(buildLadder(input()).bottomRung).toBeNull();
});

test("staleness compares evidence with past issuer dates or provider history, never future or unreported estimates", () => {
  const rows = [{ fiscal: "2031Q1", reportDate: "2031-04-13", reportedEPS: 1 }, { fiscal: "2031Q2", reportDate: "2031-06-01", dateSource: "issuer" as const }, { fiscal: "2031Q0", reportDate: "2031-04-14" }];
  expect(latestPastResults(rows, "2031-04-15")).toBe("2031-04-13");
  const ladder = buildLadder(input({ today: "2031-04-15", notes: [note()], results: { SYNTA: rows } }));
  expect(ladder.lines[0]!.stale).toBe(true); expect(ladder.counts.stale).toBe(1);
  expect(buildLadder(input({ today: "2031-04-15", notes: [note("check.md", { ...view(), evidenceDate: "2031-04-13" })], results: { SYNTA: rows } })).lines[0]!.stale).toBe(false);
});

test("summary retains complete return bases within a small budget at maximum labels and large numbers", () => {
  const maxView = (symbol: string, ret: number) => ({ ...view(symbol, ret), returnParts: Array.from({ length: 6 }, (_, i) => ({ label: "s".repeat(100), pct: i === 5 ? -1 : i ? 0 : ret + 1, basis: i === 5 ? "scenario" as const : "model" as const })) });
  const symbol = "S".repeat(32), ladder = buildLadder(input({ hurdleSymbol: symbol, notes: [note("check.md", maxView("SYNTA", 1e100)), note("hurdle.md", maxView(symbol, -1e100))] }));
  const summary = ladderSummary(ladder);
  expect(JSON.stringify(summary).length).toBeLessThanOrEqual(4000);
  expect(summary.topRung?.returnBasis?.split("; ")).toHaveLength(6);
  expect(summary.bottomRung).toMatchObject({ symbol: "SYNTA", taxDate: "tax date unknown" });
});

test("log-idea comparison uses its family's check view, not an unrelated newer note", () => {
  const notes = [...reviewed(), note("hurdle.md", view("SYNTH", 6))];
  const ladder = buildLadder(input({ notes, ideas: [idea()], hurdleSymbol: "SYNTH" }));
  expect(ideaLadderComparison(idea(), [idea()], notes, ladder)).toEqual({ ...ladderViewDetails(view()), beatsHurdle: true, bottomRung: { symbol: "SYNTA", beats: false, taxDate: "tax date unknown" } });
  expect(ideaLadderComparison(idea({ check: undefined }), [], notes, ladder)).toBeUndefined();
  expect(ideaLadderComparison(idea(), [idea()], notes, buildLadder(input()))).toEqual({ ...ladderViewDetails(view()), beatsHurdle: null, bottomRung: null });
});

test("cash falls back to gross with a flag when put FX is missing, while sold-put weight stays unknown", () => {
  const s = snapshot();
  s.positions.push({ ...position("synthetic put", "OPT", -30), currency: "EUR", quantity: -1, option: { underlying: "SYNTB", right: "P", strike: 10, expiry: date, multiplier: 100 } });
  const ladder = buildLadder(input({ snapshot: s }));
  expect(ladder.lines.find(l => l.kind === "cash")).toMatchObject({ weightPct: 70, grossWeightPct: 70 });
  expect(ladder.lines.find(l => l.kind === "sold-put")!.weightPct).toBeNull();
  expect(ladder.flags.some(f => /collateral is unverified/.test(f))).toBe(true);
});

const part = (label: string, pct: number, basis?: "reported" | "adjusted" | "sales" | "model" | "scenario") => ({ label, pct, ...(basis ? { basis } : {}) });
const parts = (...list: ReturnType<typeof part>[]) => ({ ...view(), expectedReturnPct: list.reduce((n, p) => n + p.pct, 0), returnParts: list });
const held = (...symbols: string[]) => ({ ...snapshot(), positions: symbols.map(s => position(s)) });

test("per-year returns compound with a 30-day floor and lines show the horizon return beside them", () => {
  const half = { ...view("SYNTA", 21), horizon: "2031-10-11" };
  expect(perYearReturn(half)).toBeCloseTo((1.21 ** (365 / 182) - 1) * 100, 10);
  expect(perYearReturn({ ...view("SYNTA", 10), horizon: "2033-04-11" })).toBeCloseTo((1.1 ** (365 / 730) - 1) * 100, 10);
  expect(perYearReturn({ ...view("SYNTA", -2), horizon: "2031-04-15" })).toBeCloseTo((0.98 ** (365 / 30) - 1) * 100, 10);
  expect(perYearReturn({ ...view("SYNTA", -150), horizon: "2032-04-11" })).toBe(-150);
  const ladder = buildLadder(input({ notes: [note("check.md", half), note("hurdle.md", view("SYNTH", 8))], hurdleSymbol: "SYNTH" }));
  expect(ladder.lines[0]).toMatchObject({ perYearPct: perYearReturn(half), horizonReturnPct: 21, horizon: "2031-10-11" });
  expect(ladder.hurdle).toMatchObject({ horizonReturnPct: 8, horizon: "2032-04-12" });
  expect(ladderSummary(ladder).topRung).toMatchObject({ horizonReturnPct: 21, horizon: "2031-10-11" });
});

test("a view without a downside part is listed after ranked lines as not yet checked, with no rank or hurdle verdict", () => {
  const point = parts(part("Profit growth from dated consensus", 30, "adjusted"), part("Dividend yield", 1, "reported"));
  const ladder = buildLadder(input({ snapshot: held("SYNTA", "SYNTB"), hurdleSymbol: "SYNTH",
    notes: [note("a.md", { ...point, symbol: "SYNTA" }), note("b.md", view("SYNTB", 5)), note("h.md", { ...point, symbol: "SYNTH", expectedReturnPct: 31 })] }));
  expect(ladder.lines.map(l => [l.symbol, l.rank])).toEqual([["SYNTB", 1], ["SYNTA", null], ["CASH", null]]);
  expect(ladder.lines.find(l => l.symbol === "SYNTA")).toMatchObject({ beatsHurdle: null, perYearPct: perYearReturn({ ...point, expectedReturnPct: 31 }), unranked: "Not yet checked: no scenario part, so a point forecast with no downside case." });
  // The hurdle keeps its number even though its own view is unranked.
  expect(ladder.hurdle).toMatchObject({ perYearPct: perYearReturn({ ...point, expectedReturnPct: 31 }), unranked: expect.stringContaining("Not yet checked") });
  expect(ladder.lines[0]!.beatsHurdle).toBe(false);
  expect(ladder.bottomRung).toMatchObject({ symbol: "SYNTB" });
});

test("saved views without basis: consensus, provider estimates or a model are point forecasts unless a part weighs odds", () => {
  const legacy = (symbol: string, ...labels: [string, number][]) => note(`${symbol}.md`, { ...parts(...labels.map(([l, p]) => part(l, p))), symbol });
  const ladder = buildLadder(input({ snapshot: held("SYNTA", "SYNTB", "SYNTC", "SYNTD", "SYNTE"), notes: [
    legacy("SYNTA", ["Earnings growth of 7%, taken from FactSet", 7], ["Multiple change: 0%", 0]),
    legacy("SYNTB", ["Own $5 earnings per share against a $4 consensus", 25], ["15% chance that a factory stands still, shares near $60", -5]),
    legacy("SYNTC", ["Adjusted profit per share up about 4% (guided revenue +5%, steady margin)", 4], ["Valuation unchanged", 0]),
    legacy("SYNTD", ["Model of user growth, not profit", 25]),
    legacy("SYNTE", ["55%: the new product sells, about $90 (18x $5 per share)", 20], ["30%: the launch slips, shares near $50", -12]),
  ] }));
  const bySymbol = Object.fromEntries(ladder.lines.map(l => [l.symbol, l]));
  expect(bySymbol.SYNTA!.unranked).toStartWith("Not yet checked: a consensus");
  expect(bySymbol.SYNTD!.unranked).toStartWith("Not yet checked: a consensus");
  expect(bySymbol.SYNTC!.rank).toBeNull();
  for (const s of ["SYNTB", "SYNTE"]) expect(bySymbol[s]!.rank).not.toBeNull();
  expect(bySymbol.SYNTE!.capped).toBeUndefined();
});

test("a sales-growth part needs margin and multiple parts: refused on write, unranked with the reason on the ladder", () => {
  const sales = parts(part("Sales growth on dated revenue estimates", 20, "sales"), part("Downside case", -5, "scenario"));
  expect(ladderViewSchema.safeParse(sales).success).toBe(false);
  expect(ladderViewSchema.safeParse(parts(part("Sales growth", 20, "sales"), part("Operating margin flat", 0, "model"), part("Multiple unchanged", 0, "model"), part("Downside case", -5, "scenario"))).success).toBe(true);
  // A valuation part on sales is not sales growth, and basis outranks a label that mentions revenue.
  expect(ladderViewSchema.safeParse(parts(part("Half forward EV/sales gap, capped", 5, "sales"), part("Downside case", -5, "scenario"))).success).toBe(true);
  expect(ladderViewSchema.safeParse(parts(part("Earnings growth (revenue +6%, steady margin)", 6, "adjusted"), part("Downside case", -5, "scenario"))).success).toBe(true);
  const legacy = { ...parts(part("Sales forecast: next year's revenue over this year's", 35), part("Half forward EV/sales gap, capped", 10), part("30%: a plant opens late", -5)), symbol: "SYNTA" };
  const line = buildLadder(input({ notes: [note("a.md", legacy)] })).lines.find(l => l.symbol === "SYNTA")!;
  expect(line).toMatchObject({ rank: null, beatsHurdle: null, unranked: "Refused: sales growth counted as return without both a margin part and a multiple part." });
  const ok = { ...legacy, ...parts(...legacy.returnParts, part("Operating margin up 2 points", 2)) };
  expect(buildLadder(input({ notes: [note("a.md", ok)] })).lines[0]).toMatchObject({ symbol: "SYNTA", rank: 1 });
});

test("one 10-point cap on the multiple part: refused on write, clipped on saved views with the total lowered", () => {
  expect(ladderViewSchema.safeParse(parts(part("Half forward multiple gap to peers", 12, "adjusted"), part("Downside case", -2, "scenario"))).success).toBe(false);
  expect(ladderViewSchema.safeParse(parts(part("Half forward multiple gap to peers", 10, "adjusted"), part("Downside case", -2, "scenario"))).success).toBe(true);
  expect(ladderViewSchema.safeParse(parts(part("Multiple falls from 24x to 18x", -25, "reported"), part("Downside case", -2, "scenario"))).success).toBe(true);
  const saved = { ...parts(part("Own earnings estimate", 20), part("Hold case: 20 times $6.00 per share versus $100", 15), part("25%: cycle turns", -5)), symbol: "SYNTA" };
  const line = buildLadder(input({ notes: [note("a.md", saved)] })).lines.find(l => l.symbol === "SYNTA")!;
  expect(line).toMatchObject({ rank: 1, horizonReturnPct: 25, perYearPct: perYearReturn({ ...saved, expectedReturnPct: 25 }), capped: "Multiple part capped at 10 points; return lowered by 5 points from the saved 30%." });
  expect(line.view!.returnParts!.map(p => p.pct)).toEqual([20, 10, -5]);
  expect(line.returnBasis).toContain("Hold case: 20 times $6.00 per share versus $100: 10%");
});

test("parts carry a basis on write, stay optional on read, and earnings parts may not mix reported and adjusted", () => {
  const { basis, ...bare } = view().returnParts[0]!;
  expect(ladderViewSchema.safeParse({ ...view(), returnParts: [bare] }).success).toBe(false);
  expect(ladderViewSchema.safeParse({ ...view(), returnParts: [{ ...bare, basis: "guess" }] }).success).toBe(false);
  expect((readNoteSiteFields({ ladderView: { ...view(), expectedReturnPct: bare.pct, returnParts: [bare] } }).ladderView as LadderView | undefined)?.returnParts).toEqual([bare]);
  const mixed = parts(part("Adjusted earnings per share growth", 12, "adjusted"), part("Multiple on reported earnings", -4, "reported"), part("Downside case", -2, "scenario"));
  expect(ladderViewSchema.safeParse(mixed).success).toBe(false);
  expect(ladderViewSchema.safeParse({ ...mixed, returnParts: mixed.returnParts.map(p => p.basis === "reported" ? { ...p, basis: "adjusted" as const } : p) }).success).toBe(true);
  // A dividend part tagged reported carries no earnings measure, so it is no mix.
  expect(ladderViewSchema.safeParse(parts(part("Adjusted earnings per share growth", 12, "adjusted"), part("Dividend yield", 1, "reported"), part("Downside case", -2, "scenario"))).success).toBe(true);
  expect(buildLadder(input({ notes: [note("a.md", mixed)] })).lines[0]).toMatchObject({ symbol: "SYNTA", rank: null, unranked: "Refused: earnings parts mix reported and adjusted figures." });
});

test("stale lines rank after fresh ones, before unranked and viewless lines; the bottom rung is the last fresh ranked holding", () => {
  const results = { SYNTB: [{ fiscal: "2031Q1", reportDate: "2031-04-13", dateSource: "issuer" as const }] };
  const ladder = buildLadder(input({ today: "2031-04-20", results, snapshot: held("SYNTA", "SYNTB", "SYNTC", "SYNTD"), notes: [
    note("a.md", view("SYNTA", 5)), note("b.md", view("SYNTB", 50)), note("c.md", { ...parts(part("Consensus growth", 80, "adjusted")), symbol: "SYNTC" })] }));
  expect(ladder.lines.map(l => [l.symbol, l.rank, l.stale])).toEqual([["SYNTA", 1, false], ["SYNTB", 2, true], ["SYNTC", null, false], ["CASH", null, false], ["SYNTD", null, false]]);
  expect(ladder.bottomRung).toMatchObject({ symbol: "SYNTA", stale: false });
});

test("the bottom rung falls back to the last stale ranked holding only when no ranked holding is fresh", () => {
  const stale = (fiscal: string) => [{ fiscal, reportDate: "2031-04-13", dateSource: "issuer" as const }];
  const ladder = buildLadder(input({ today: "2031-04-20", results: { SYNTA: stale("2031Q1"), SYNTB: stale("2031Q1") }, snapshot: held("SYNTA", "SYNTB"),
    notes: [note("a.md", view("SYNTA", 5)), note("b.md", view("SYNTB", 50)), note("cash.md", view("CASH", 1))] }));
  expect(ladder.lines.map(l => [l.symbol, l.rank, l.stale])).toEqual([["CASH", 1, false], ["SYNTB", 2, true], ["SYNTA", 3, true]]);
  expect(ladder.bottomRung).toMatchObject({ symbol: "SYNTA", stale: true });
});

test("the cash line ranks without a scenario part, but the refusal rules still apply to it", () => {
  const rate = { ...parts(part("Money-market rate 4% for a year", 4, "reported")), symbol: "CASH" };
  const ladder = buildLadder(input({ snapshot: held("SYNTA"), notes: [note("a.md", view("SYNTA", 10)), note("cash.md", rate)] }));
  expect(ladder.lines.map(l => [l.symbol, l.rank])).toEqual([["SYNTA", 1], ["CASH", 2]]);
  expect(ladder.lines.find(l => l.symbol === "CASH")!.unranked).toBeUndefined();
  // The same view on a holding is a point forecast and stays unranked.
  const holding = buildLadder(input({ snapshot: held("SYNTA"), notes: [note("a.md", { ...rate, symbol: "SYNTA" })] }));
  expect(holding.lines.find(l => l.symbol === "SYNTA")).toMatchObject({ rank: null, unranked: expect.stringContaining("no scenario part") });
  const mixed = { ...parts(part("Interest earned", 3, "reported"), part("Adjusted profit share", 1, "adjusted")), symbol: "CASH" };
  const refused = buildLadder(input({ snapshot: held("SYNTA"), notes: [note("cash.md", mixed)] }));
  expect(refused.lines.find(l => l.symbol === "CASH")).toMatchObject({ rank: null, unranked: "Refused: earnings parts mix reported and adjusted figures." });
});

test("a total loss stays minus 100 percent per year and never outranks a partial loss", () => {
  const v = { evidenceDate: "2026-01-01", horizon: "2028-01-01", expectedReturnPct: -100 };
  expect(perYearReturn(v)).toBe(-100);
  expect(perYearReturn(v)).toBeLessThan(perYearReturn({ ...v, expectedReturnPct: -99.99 }));
  expect(perYearReturn({ ...v, expectedReturnPct: -120 })).toBe(-60);
});

test("positive and zero scenarios do not certify a downside case", () => {
  for (const pct of [20, 0]) {
    const bull = { ...view(), ...parts(part("Bull case only", pct, "scenario")) };
    expect(ladderViewSchema.safeParse(bull).success).toBe(true);
    expect(assessView(bull).unranked).toContain("no downside case");
    expect(buildLadder(input({ notes: [note("bull.md", bull)] })).lines.find(l => l.symbol === "SYNTA")!.rank).toBeNull();
  }
  expect(assessView({ ...view(), ...parts(part("Bull", 25, "scenario"), part("Bear", -5, "scenario")) }).unranked).toBeUndefined();
});

const withdrawal = (symbol = "SYNTA", reason = "Synthetic order book no longer supports the estimate"): LadderWithdrawal => ({ symbol, status: "withdrawn", reason });
const withdrawn = (file: string, w: LadderWithdrawal, createdAt: string): Note => ({ ...note(file, null, createdAt), symbols: [w.symbol], ladderView: w });

test("multi-symbol notes index each view, compare the matching check, and withdraw just one symbol", () => {
  const check: Note = { ...note(), symbols: ["SYNTA", "SYNTB", "SYNTH"], ladderView: [view("SYNTA", 12), view("SYNTB", 5), view("SYNTH", 8)] };
  const review = note("review.md", null, `${date}T12:00:00Z`);
  const base = { snapshot: held("SYNTA", "SYNTB"), hurdleSymbol: "SYNTH", ideas: [idea(), idea({ id: "second", symbol: "SYNTB" })] };
  const ladder = buildLadder(input({ ...base, notes: [check, review] }));
  expect(ladder.lines.find(l => l.symbol === "SYNTA")).toMatchObject({ state: "checked", horizonReturnPct: 12, beatsHurdle: true });
  expect(ladder.lines.find(l => l.symbol === "SYNTB")).toMatchObject({ state: "checked", horizonReturnPct: 5, beatsHurdle: false });
  expect(ladder.hurdle).toMatchObject({ horizonReturnPct: 8, note: "check.md" });
  expect(ideaLadderComparison(idea({ symbol: "SYNTB" }), base.ideas, [check, review], ladder)).toMatchObject({ beatsHurdle: false });
  const update: Note = { ...note("update.md", null, "2031-05-01T10:00:00Z"), ladderView: [withdrawal("SYNTA"), view("SYNTB", 7), withdrawal("SYNTH")] };
  const changed = buildLadder(input({ ...base, notes: [check, review, update] }));
  expect(changed.lines.find(l => l.symbol === "SYNTA")).toMatchObject({ rank: null, perYearPct: null, horizonReturnPct: null, portfolioLossPct: null,
    unranked: expect.stringContaining("Estimate withdrawn on 2031-05-01") });
  expect(changed.lines.find(l => l.symbol === "SYNTA")?.view).toBeUndefined();
  expect(changed.lines.find(l => l.symbol === "SYNTB")).toMatchObject({ rank: 1, horizonReturnPct: 7, note: "update.md" });
  expect(changed.hurdle).toMatchObject({ perYearPct: null, unranked: expect.stringContaining("Estimate withdrawn on 2031-05-01") });
  const call = idea({ check: "update.md" });
  expect(ideaLadderComparison(call, [call], [update], changed)).toMatchObject({ unranked: expect.stringContaining("Estimate withdrawn") });
  const renewed = note("renewed.md", view("SYNTA", 15), "2031-06-01T10:00:00Z");
  expect(buildLadder(input({ ...base, notes: [check, update, renewed] })).lines.find(l => l.symbol === "SYNTA"))
    .toMatchObject({ rank: 1, horizonReturnPct: 15, note: "renewed.md" });
});

test("a withdrawal needs a short one-line reason and carries no numbers", () => {
  expect(ladderViewWriteSchema.parse(withdrawal())).toEqual(withdrawal());
  expect(noteSiteFieldsSchema.safeParse({ ladderView: withdrawal() }).success).toBe(true);
  for (const bad of [{ ...withdrawal(), reason: undefined }, { ...withdrawal(), reason: " " }, { ...withdrawal(), reason: "x".repeat(201) }, { ...withdrawal(), reason: "two\nlines" },
    { ...withdrawal(), expectedReturnPct: 5 }, { symbol: "SYNTA", status: "withdrawn" }])
    expect(ladderViewWriteSchema.safeParse(bad).success).toBe(false);
  expect(readNoteSiteFields({ ladderView: withdrawal() }).ladderView).toEqual(withdrawal());
});

test("a withdrawal unranks the symbol without falling back to the earlier number; a later numeric view ranks again", () => {
  const earlier = note("check.md", view("SYNTA", 30), `${date}T10:00:00Z`), gone = withdrawn("gone.md", withdrawal(), "2031-05-01T10:00:00Z");
  const ladder = buildLadder(input({ notes: [earlier, gone], hurdleSymbol: "SYNTA" }));
  const line = ladder.lines.find(l => l.symbol === "SYNTA")!;
  expect(line).toMatchObject({ rank: null, perYearPct: null, horizonReturnPct: null, unranked: "Estimate withdrawn on 2031-05-01: Synthetic order book no longer supports the estimate" });
  expect(line.view).toBeUndefined();
  expect(ladder.lines.indexOf(line)).toBeLessThan(ladder.lines.findIndex(l => l.symbol === "CASH"));
  expect(ladder.counts).toMatchObject({ ranked: 0, unranked: 1 });
  expect(ladder.hurdle).toMatchObject({ perYearPct: null, unranked: line.unranked });
  expect(ideaLadderComparison(idea({ check: "gone.md" }), [idea({ check: "gone.md" })], [earlier, gone], ladder)).toEqual({ unranked: "Estimate withdrawn: Synthetic order book no longer supports the estimate" });
  const later = note("later.md", view("SYNTA", 12), "2031-06-01T10:00:00Z");
  expect(buildLadder(input({ notes: [earlier, gone, later] })).lines.find(l => l.symbol === "SYNTA")).toMatchObject({ rank: 1, horizonReturnPct: 12, note: "later.md" });
});

test("sources-only note touches do not outrank a later explicit withdrawal or change its date", () => {
  const earlier = { ...note("old.md", view(), "2031-04-01T10:00:00Z"), metadataUpdatedAt: "2031-06-01T10:00:00Z" };
  const gone = { ...withdrawn("gone.md", withdrawal(), "2031-05-01T10:00:00Z"), metadataUpdatedAt: "2031-07-01T10:00:00Z" };
  for (const notes of [[earlier, gone], [gone, earlier]]) {
    const ladder = buildLadder(input({ notes }));
    expect(ladder.lines.find(l => l.symbol === "SYNTA")).toMatchObject({ rank: null, perYearPct: null,
      unranked: expect.stringContaining("Estimate withdrawn on 2031-05-01") });
  }
  const explicit = { ...earlier, ladderUpdatedAt: { "equity:SYNTA": "2031-06-01T09:00:00Z" } };
  expect(buildLadder(input({ notes: [explicit, gone] })).lines.find(l => l.symbol === "SYNTA")).toMatchObject({ rank: 1, horizonReturnPct: 10 });
  const sameTime = note("z-estimate.md", view(), gone.createdAt);
  expect(buildLadder(input({ notes: [gone, sameTime] })).lines.find(l => l.symbol === "SYNTA")).toMatchObject({ rank: null });
});

test("old notes without a withdrawal read and rank exactly as before", () => {
  const notes = reviewed();
  expect(readNoteSiteFields({ ladderView: view() }).ladderView).toEqual(view());
  expect(buildLadder(input({ notes })).lines.find(l => l.symbol === "SYNTA")).toMatchObject({ rank: 1, horizonReturnPct: 10, note: "check.md" });
  expect(buildLadder(input({ notes })).lines.find(l => l.symbol === "SYNTA")!.unranked).toBeUndefined();
});
