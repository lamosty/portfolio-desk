import { expect, test } from "bun:test";
import { join } from "node:path";
import { statementSnapshot } from "../src/data/account-book";
import { parseFlexPositions } from "../src/data/flex";
import type { LiveSnapshot } from "../src/data/ibkr";
import { buildLadder } from "../src/ladder";
import { playMoney } from "../src/play-money";
import { evaluateGate, type GateDeps, type GateReading } from "../scripts/newswatch-gate";

// Invented account, names and dates only.
const xml = (cash = true, value = ` positionValue="300" fxRateToBase="1"`) => `<FlexStatement accountId="FICTIONAL" fromDate="20310602" toDate="20310602" whenGenerated="20310602;230000">`
  + `<AccountInformation accountId="FICTIONAL" currency="USD"/>${cash ? `<CashReportCurrency currency="BASE_SUMMARY" endingCash="500"/>` : ""}`
  + `<OpenPosition symbol="FICY" assetCategory="STK" currency="USD" position="10" markPrice="30"${value}/></FlexStatement>`;
// The statement gives no cash figure; a net value from elsewhere is set so only the cash is missing.
const noCash = (): LiveSnapshot => ({ ...statementSnapshot(parseFlexPositions(xml(false))), netLiquidation: 1000, netLiquidationAvailable: true });

test("a statement without a cash figure leaves cash not known, never zero", () => {
  const s = statementSnapshot(parseFlexPositions(xml(false)));
  expect(Number.isNaN(s.totalCash)).toBe(true);
  expect(statementSnapshot(parseFlexPositions(xml())).totalCash).toBe(500);
});

test("the ladder shows unknown statement cash as not known", () => {
  const ladder = buildLadder({ snapshot: noCash(), accountSource: "statement", today: "2031-06-03", steps: [], notes: [], ideas: [] });
  expect(ladder.cash.cashPct).toBeNull();
  expect(ladder.accountSource).toBe("statement");
});

test("a play-pot holding without a statement value is listed as not known, not dropped and not zero", () => {
  const s = statementSnapshot(parseFlexPositions(xml(true, "")));
  expect(Number.isNaN(s.positions[0]!.marketValue)).toBe(true);
  const p = playMoney({ ...s, netLiquidation: 1000, netLiquidationAvailable: true }, { labels: [{ symbol: "FICZ", label: "core" }] },
    { pots: [{ pot: "play", capPct: 12, moveAbovePct: 20 }] }, "statement");
  expect(p.unlabelled).toEqual([{ symbol: "FICY", underlying: "FICY", pct: null, reason: "unlabelled, not counted" }]);
  expect(p.accountSource).toBe("statement");
  expect(p.asOf).toBe("2031-06-02");
});

// The move check needs a session inside the published US market calendar, so the gate uses the
// existing gate tests' Monday 2026-11-16 (previous session Friday 2026-11-13).
const NOW = Date.parse("2026-11-16T16:30:00Z");
const gateReading = (fetchedAt: string, source?: GateReading["source"]): GateReading => ({ ...(source ? { source } : {}), fetchedAt, netLiquidation: 1000,
  baseCurrency: "USD", fx: {}, positions: [{ symbol: "FICY", secType: "STK", currency: "USD", marketPrice: 120, marketValue: 300 }] });
const gateDeps = (reading: GateReading): GateDeps => ({ now: NOW, since: "2026-11-16T15:30:00.000Z", sinceBasis: "gate_state", reading,
  closes: () => [{ date: "2026-11-12", close: 90 }, { date: "2026-11-13", close: 100 }],
  news: async () => ({ items: [], totalItems: 0, coverage: [{ source: "SEC EDGAR", symbols: ["FICY"], status: "ok", observedAt: "2026-11-16T16:29:00Z" }] }), alarms: () => [] });

test("the news gate takes only the holdings from a statement and names it", async () => {
  const g = await evaluateGate(gateDeps(gateReading("2026-11-13", "statement")));
  expect(g.holdings).toEqual(["FICY"]);
  expect(g.moves).toEqual([]);
  expect(g.cannotTell).toContain("no saved account reading newer than the end-of-day statement of 2026-11-13");
  expect(g.cannotTell.join(" ")).not.toContain("newest saved account reading");
});

test("a fresh reading keeps the move check", async () => {
  for (const source of [undefined, "reading"] as const) {
    const g = await evaluateGate(gateDeps(gateReading(new Date(NOW - 3 * 60_000).toISOString(), source)));
    expect(g.moves.map(m => m.symbol)).toEqual(["FICY"]);
    expect(g.cannotTell.join(" ")).not.toContain("end-of-day statement");
  }
});

async function probe(mode: string) {
  const child = Bun.spawn([process.execPath, "test/fixtures/saved-account-book-probe.ts", mode], { cwd: join(import.meta.dir, ".."),
    env: { ...process.env }, stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  expect(code, err).toBe(0); return JSON.parse(out.trim().split("\n").at(-1)!);
}
const missing = "No saved account reading or end-of-day statement: holding coverage is unavailable.";

test("every moved reader takes the newer end-of-day statement over an older reading", async () => {
  const r = await probe("sites");
  expect(r.network).toBe(0);
  expect(r.chooser).toEqual({ kind: "statement", stamp: "2031-06-02", symbols: ["FICY"], warnings: ["Saved live reading ignored: account identity does not match."] });
  expect(r.play).toEqual({ asOf: "2031-06-02", accountSource: "statement", unlabelled: [{ symbol: "FICY", pct: 37.5 }] });
  expect(r.ladder).toMatchObject({ readingAt: "2031-06-02", accountSource: "statement", holdings: ["FICY"] });
  expect(r.ladder.flags).toContain("Saved live reading ignored: account identity does not match.");
  expect(r.results).toMatchObject({ missing: ["FICY"] });
  expect(r.results.warnings).toContain("Saved live reading ignored: account identity does not match.");
  expect(r.results.warnings).not.toContain(missing);
  expect(r.universe).toEqual(["FICY"]);
  expect(r.daily).toEqual({ accountAt: "2031-06-02", accountSource: "statement", holdings: ["FICY"] });
  expect(r.prep).toMatchObject({ code: 0, readingAt: "2031-06-02", accountSource: "statement", selected: ["FICY"] });
  expect(r.prep.warnings).toContain("Saved live reading ignored: account identity does not match.");
});

test("with neither a reading nor a statement the readers say so", async () => {
  const r = await probe("neither");
  expect(r.chooser).toMatchObject({ kind: null, symbols: [] });
  expect(r.results.warnings).toContain(missing);
  expect(r.prep).toMatchObject({ code: 0, readingAt: null, accountSource: null, selected: [] });
  expect(r.prep.warnings).toContain("No saved account reading or end-of-day statement: holding coverage is unavailable; no live broker request was made.");
  expect(r.ladder.flags).toContain("No saved account reading or end-of-day statement; holding coverage unavailable.");
  expect(r.ladder.accountSource).toBeNull();
  expect(r.daily).toEqual({ accountAt: null, accountSource: null, holdings: [] });
});

test("an undated statement supplies no account to the daily page", async () => {
  const r = await probe("undated");
  expect(r.chooser).toMatchObject({ kind: "statement", stamp: "undated", symbols: ["FICY"] });
  expect(r.daily).toEqual({ accountAt: null, accountSource: null, holdings: [] });
});
