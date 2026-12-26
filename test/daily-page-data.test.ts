import { expect, test } from "bun:test";
import { purchaseState } from "../src/data/daily-page";
import { standingPlanPurchaseFacts, type EvidencePlan, type OriginalExecution, type OriginalReport } from "../src/calc/standing-plan-evidence";
const plan: EvidencePlan = { name: "Synthetic rule", confirmedOn: "2026-12-01", firstWeek: "2027-04-05", scoreSymbol: "SYNTH", instruments: [{ symbol: "SYNTH", currency: "USD", conId: 42 }],
  weeklyBaseAmount: 80, currency: "USD", timeZone: "Europe/Berlin", doneBand: [96, 104] };
const row = (patch: Partial<OriginalExecution> = {}): OriginalExecution => ({ account: "synthetic-book", symbol: "SYNTH", currency: "USD", assetClass: "STK", conId: 42,
  execId: null, date: "2027-04-06", side: "BUY", quantity: 1, price: 80, fxRateToBase: null, ...patch });
const report = (executions: OriginalExecution[], patch: Partial<OriginalReport> = {}): OriginalReport => ({ account: "synthetic-book", from: "2027-04-05", through: "2027-04-08", baseCurrency: "USD",
  generatedAt: "2027-04-09T05:00:00Z", observationAt: "2027-04-09T05:00:00Z", valid: true, executions, ...patch });
const facts = (rows: OriginalExecution[], patch: Partial<OriginalReport> = {}) => standingPlanPurchaseFacts(plan, { week: "2027-04-05", through: "2027-04-08", scheduled: 80 },
  { account: "synthetic-book", now: "2027-04-09T06:00:00Z", reports: [report(rows, patch)], unverifiedExecutions: [], readingAsOf: null });
test("purchase enum respects actual buying, gross reversals/sales and strict unknown-side/clock blockers", () => {
  expect(purchaseState(facts([row()]))).toBe("bought"); expect(purchaseState(facts([row({ quantity: .5 })]))).toBe("part");
  expect(purchaseState(facts([]))).toBe("none_complete");
  expect(purchaseState(facts([row(), row({ side: "SELL", price: 81 })]))).toBe("roundtrip_complete");
  expect(purchaseState(facts([row({ side: "SELL" })]))).toBe("sales_complete");
  expect(purchaseState(facts([row({ date: null })]))).toBe("day_unknown");
  expect(purchaseState(facts([row({ date: null, side: null })]))).toBe("unavailable");
  expect(purchaseState(facts([row(), row({ side: "SELL", quantity: 2 })]))).toBe("unavailable");
  const unzoned = facts([row()], { generatedAt: "20270409;050000", observationAt: null });
  expect(purchaseState(unzoned)).toBe("no_trades"); expect(unzoned.canConfirmGrossBuyAbsence).toBe(false); expect(unzoned.hasObservedGrossBuys).toBe(false);
  expect(purchaseState(facts([row({ quantity: 1e154, price: 1e153 })]))).toBe("size_unknown");
});
async function probe(mode: string) {
  const proc = Bun.spawn([process.execPath, "test/fixtures/daily-page-data-probe.ts", mode], { stdout: "pipe", stderr: "pipe" });
  const [output, error, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  expect(code, error).toBe(0); const result = JSON.parse(output); expect(result.calls).toEqual({ network: 0, broker: 0 }); expect(result.unchanged).toBe(true); return { ...result, diagnosticOutput: error };
}
test("a holding uses its latest live exit and reports a conflicting Book line", async () => {
  for (const mode of ["exit-skipped", "exit-skipped-missing-close", "exit-waiting", "exit-option", "exit-post-unjudged", "exit-older", "exit-sale-long", "exit-sale-short", "exit-book-waiting-buy", "exit-book-expired", "exit-book-above", "exit-amended", "exit-book-cancelled", "exit-journal-expired", "exit-close-equal"]) {
    const r = await probe(mode); expect(r.error, mode).toBeUndefined();
    expect(r.data.holdings.find((h: any) => h.symbol === "SYNTH").flag, mode).toBeNull();
    expect(r.data.holdingChecks[0], mode).toBe("checked");
  }
  const missing = await probe("exit-missing-close"); expect(missing.error).toBeUndefined();
  expect(missing.data.holdings.find((h: any) => h.symbol === "SYNTH").flag).toBeNull(); expect(missing.data.holdingChecks[0]).toBe("partial");
  const cleared = await probe("exit-cleared"); expect(cleared.error).toBeUndefined();
  expect(cleared.data.holdings.find((h: any) => h.symbol === "SYNTH").flag).toBeNull(); expect(cleared.data.holdingChecks[0]).toBe("checked");
  expect(cleared.diagnosticOutput).toContain("SYNTH: no sell line: newest decision synthetic-head sets no exit");
  for (const mode of ["exit-current", "exit-equal", "exit-owner", "exit-post-act", "exit-book-undated", "exit-book-expired-fallback"]) {
    const r = await probe(mode); expect(r.error, mode).toBeUndefined();
    expect(r.data.holdings.find((h: any) => h.symbol === "SYNTH").flag, mode).toBe("exit reached");
    expect(r.data.holdingChecks[0], mode).toBe("checked");
  }
  for (const mode of ["exit-book-wins", "exit-book-crossed"]) {
    const r = await probe(mode); expect(r.error, mode).toBeUndefined();
    expect(r.data.holdings.find((h: any) => h.symbol === "SYNTH").flag, mode).toBe("Book and logged sell lines disagree");
    expect(r.html).toContain("Book and logged sell lines disagree");
  }
  const standalone = await probe("exit-book-standalone"); expect(standalone.error).toBeUndefined();
  expect(standalone.data.holdings.find((h: any) => h.symbol === "SYNTH").flag).toBe("Book sell line reached");
}, 10_000);
test("Book exits require a readable journal and disclose competing sell lines", async () => {
  const unreadable = await probe("exit-book-corrupt");
  expect(unreadable.error).toBeUndefined();
  expect(unreadable.data.holdings.find((h: any) => h.symbol === "SYNTH").flag).toBeNull();
  expect(unreadable.data.holdingChecks[0]).not.toBe("checked");
  const conflict = await probe("exit-book-double");
  expect(conflict.error).toBeUndefined();
  expect(conflict.html).toContain("Book and logged sell lines disagree");
});
test("a dated range touch reaches the exit even if the stock closes above it", async () => {
  const r = await probe("exit-touch-date");
  expect(r.error).toBeUndefined();
  expect(r.data.holdings.find((h: any) => h.symbol === "SYNTH").flag).toBe("exit reached");
});
test("the current plan retains its inherited waiting terms on the daily page", async () => {
  const r = await probe("waiting-inherited"); expect(r.error).toBeUndefined();
  expect(r.data.waiting[0]).toMatchObject({ decisionId: "amended-waiting", lower: 95, upper: 102, gate: true, hit: false });
  expect(r.data.actions).toHaveLength(0);
});
test("selection diagnostics name the input index, symbol and missing configuration field", async () => {
  const missing = await probe("config-missing"); expect(missing.error).toContain("currentDecisionIds[1] (SYNTH)"); expect(missing.error).toContain("dailyPage.instruments[SYNTH]"); expect(missing.error).toContain("desk.config.json");
  const wrongKind = await probe("config-kind"); expect(wrongKind.error).toContain("dailyPage.instruments[SYNTH].kind=company");
  for (const field of ["currency", "name", "venue"]) expect((await probe("config-" + field)).error).toContain("dailyPage.instruments[SYNTH]." + field);
  expect((await probe("selection-index")).error).toContain("currentDecisionIds[1] (SYNTH) must select the operative owner or desk plan");
  const configured = await probe("normal"); expect(configured.error).toBeUndefined(); expect(configured.data.waiting[0].decisionId).toBe("synthetic-head");
  expect((await probe("config-fund-missing")).error).toContain("dailyPage.instruments[INDEX]");
  const planMissing = await probe("config-plan-missing"); expect(planMissing.error).toContain("synthetic-rule"); expect(planMissing.error).toContain("dailyPage.instruments[ASSET]");
  const holdingMissing = await probe("config-holding-missing"); expect(holdingMissing.error).toBeUndefined();
  expect(holdingMissing.html).toContain("dailyPage.instruments[SYNTH]"); expect(holdingMissing.html).toContain("desk.config.json");
});
test("an owner plan and a carried sale remain selected over unrelated research", async () => {
  const owner = await probe("selection-owner"); expect(owner.error).toBeUndefined();
  expect(owner.data.waiting[0]).toMatchObject({ decisionId: "synthetic-head", status: "proposed" });
  expect(owner.data.actions).toHaveLength(0);
  for (const mode of ["selection-post", "sale-carried", "selection-bought", "selection-bought-add"]) {
    const r = await probe(mode); expect(r.error, mode).toBeUndefined();
    expect(r.data.actions[0].source.decisionId, mode).toBe(mode === "sale-carried" ? "synthetic-sale" : "synthetic-head");
    expect(r.html, mode).toContain(mode === "sale-carried" ? "sell at the open" : "buy the first half");
    expect(r.data.actions[0].proposed, mode).toBe(true);
  }
  expect((await probe("selection-post-unbought")).error).toContain("must select the operative owner or desk plan");
  for (const mode of ["selection-bought-skipped", "selection-bought-ambiguous", "selection-bought-sale", "selection-bought-trim",
    "selection-bought-linked-families", "selection-bought-linked-other-symbol", "selection-bought-linked-future"])
    expect((await probe(mode)).error, mode).toContain("must select the operative owner or desk plan");
});
test("a recorded share purchase rejects unpriced option actions anywhere in the plan history", async () => {
  for (const mode of ["selection-bought-option-put", "selection-bought-option-calls", "selection-bought-option-history", "selection-bought-option-later"])
    expect((await probe(mode)).error, mode).toContain("must select the operative owner or desk plan");
});
test("selected fund sales and company trims show full stated size without inventing stage, limit or consent", async () => {
  for (const mode of ["sale-fund", "sale-company", "sale-unverified-trigger", "sale-missing", "sale-partial-latest"]) {
    const r = await probe(mode); expect(r.error, mode).toBeUndefined(); expect(r.data.waiting).toHaveLength(0);
    const action = r.data.actions[0]; expect(action).toMatchObject({ side: "sell", sizePct: 4, proposed: true, bookAgreed: false, priceNote: "Sale at the open; no limit set" });
    expect(action.stageFraction).toBeUndefined(); expect(action.price).toBeNull(); expect(action.now).toBe(mode === "sale-missing" ? null : mode === "sale-partial-latest" ? 102.98 : 102.99);
    expect(r.html).toContain(mode === "sale-missing" ? "No saved complete close" : "Last saved complete close");
    expect(r.html).toContain("Sale at the open; no limit set"); expect(r.html).toContain("Say yes to the ones you want.");
    if (mode === "sale-missing") expect(r.data.actionChecks[0]).toBe("partial");
    if (mode === "sale-unverified-trigger") expect(r.triggerProbe).toEqual({ completed: null, unverified: 0, verifiedControl: 1 });
  }
  for (const mode of ["sale-book-agreed", "sale-owner-agreed"]) {
    const r = await probe(mode); expect(r.error, mode).toBeUndefined(); expect(r.data.actions[0]).toMatchObject({ side: "sell", proposed: false, bookAgreed: mode === "sale-book-agreed" });
    expect(r.html).not.toContain("Say yes to the ones you want.");
  }
});
test("the three-action limit retains the accepted annotated sales", async () => {
  const r = await probe("sale-many"); expect(r.error).toBeUndefined();
  expect(r.data.actions.map((a: any) => a.source.decisionId)).toEqual(["synthetic-sale", "sale-SYNTH", "sale-EXTRA"]);
  expect(r.html).toContain("Three orders");
});
test("saved projection uses breadth60/native completed moves, independent base/fixed week and strict unzoned unknown", async () => {
  const result = await probe("normal"); expect(result.error).toBeUndefined(); const d = result.data;
  expect(d.actions).toHaveLength(1); expect(d.actions[0].sizePct).toBe(2); expect(d.waiting).toHaveLength(1); expect(d.moveDate).toBe("2027-04-08");
  expect(d.dip.breadth.points).toHaveLength(60); expect(d.plan.basePct).toBe(.8); expect(d.plan.purchaseState).toBe("no_trades"); expect(d.plan.coveredThrough).toBeNull();
  expect(result.html).toContain("This week: 0.80% of your portfolio.</p>"); expect(result.html).not.toContain("no estimate"); expect(result.html).not.toContain("synthetic-book");
  expect(JSON.stringify(d.plan)).not.toMatch(/weeklyBaseAmount|netLiquidation|activityNote|"quantity"|"totals"|"bought"/);
});
test("three full histories among a thousand members cannot supply any daily-page breadth reading", async () => {
  const r = await probe("breadth-sparse"); expect(r.error).toBeUndefined();
  expect(r.data.dip.breadth).toMatchObject({ members: 1000, covered: 3, currentPct: null });
  expect(r.data.dip.breadth.points).toHaveLength(60);
  expect(r.data.dip.breadth.points.every((p: any) => p.pct === null)).toBe(true);
  expect(r.html).toContain("How many stocks are above their 50-day average is not known today");
  expect(r.html).toContain("3 of 1000 tracked stocks have the latest window.");
  expect(r.html).not.toContain("100% of stocks"); expect(r.html).not.toContain('class="breadth"');
});
test("universe breadth follows the US benchmark while a target fund retains its own lagged price", async () => {
  const r = await probe("dip-breadth-calendar"); expect(r.error).toBeUndefined();
  expect(r.data.dip).toMatchObject({ symbol: "INDEX", priceAt: "2027-04-07" });
  expect(r.data.dip.price).toBeCloseTo(102.98);
  expect(r.data.dip.breadth).toMatchObject({ members: 3, covered: 2, minimumFraction: .95, asOf: "2027-04-08" });
  expect(r.data.dip.breadth.points.at(-1)).toEqual({ date: "2027-04-08", pct: null });
  expect(r.data.dip.breadth.points.some((p: any) => p.date === "2027-02-15")).toBe(false);
  // The April 7 point is history, not today's reading; April 8 lacks coverage.
  expect(r.html).toContain("is not known today: the newest close the desk has is April 8, with 2 of 3 tracked stocks.");
  expect(r.html).not.toContain("at the April 7 close"); expect(r.html).not.toContain("at the April 8 close");
  expect(r.html).toContain("2 of 3 tracked stocks have the latest window.");
  expect(r.html).toContain("A reading needs at least 95% coverage.");
});
test("breadth for the last completed US session still renders when the dip fund date lags or is absent, while stale breadth stays unknown", async () => {
  const lagged = await probe("dip-breadth-lagged-fund"); expect(lagged.error).toBeUndefined();
  expect(lagged.data.dip).toMatchObject({ symbol: "INDEX", priceAt: "2027-04-07" });
  expect(lagged.data.dip.breadth).toMatchObject({ members: 2, covered: 2, asOf: "2027-04-08", currentPct: 100 });
  expect(lagged.html).toContain("100% of stocks were above their 50-day average at the April 8 close.");
  expect(lagged.html).not.toContain("is not known today");
  const unheld = await probe("dip-breadth-no-fund-date"); expect(unheld.error).toBeUndefined();
  expect(unheld.data.dip).toMatchObject({ symbol: "INDEX", price: null, priceAt: null });
  expect(unheld.data.dip.breadth).toMatchObject({ members: 2, covered: 2, asOf: "2027-04-08", currentPct: 100 });
  expect(unheld.html).toContain("100% of stocks were above their 50-day average at the April 8 close.");
  expect(unheld.html).toContain("Most stocks are holding. For the index itself, the desk cannot tell today.");
  const stale = await probe("dip-breadth-stale"); expect(stale.error).toBeUndefined();
  expect(stale.data.dip).toMatchObject({ symbol: "INDEX", priceAt: "2027-04-07" });
  expect(stale.data.dip.breadth).toMatchObject({ members: 2, covered: 2, asOf: "2027-04-07", currentPct: null });
  expect(stale.html).toContain("How many stocks are above their 50-day average is not known today: the newest close the desk has is April 7, with 2 of 2 tracked stocks.");
  expect(stale.html).not.toContain("at the April 7 close"); expect(stale.html).not.toContain('class="big"');
});
test("an open idea on a future or index symbol cannot empty the page", async () => {
  const result = await probe("future-head");
  expect(result.error).toBeUndefined();
  expect(result.data.accountAt).toBeTruthy();
});
test("source selection rejects stale heads/plan mismatch/missing plan and preserves explicit config selection", async () => {
  for (const mode of ["stale-head", "plan-mismatch", "plan-missing"]) expect((await probe(mode)).error).toBeDefined();
  expect((await probe("plan-config")).error).toBeUndefined();
});
test("absent execution stage cannot create full action; missing/unknown/lagged headed predecessors remain dash", async () => {
  const absent = await probe("no-stage"); expect(absent.error).toBeUndefined(); expect(absent.data.actions).toHaveLength(0); expect(absent.data.actionChecks[0]).not.toBe("checked");
  for (const mode of ["missing-middle", "unknown-close", "lagged"]) { const r = await probe(mode); expect(r.error).toBeUndefined(); expect(r.data.holdings.find((h: any) => h.symbol === "SYNTH").movePct).toBeNull(); }
});
test("Monday standing action follows Berlin calendar on every page, not a first-page snapshot", async () => {
  const r = await probe("monday"); expect(r.error).toBeUndefined(); expect(r.data.actions.some((a: any) => a.source.kind === "standing_plan")).toBe(true);
});

test("a readable owned unknown history cannot be replaced with affirmative legacy closes", async () => {
  const r = await probe("owned-unknown"); expect(r.error).toBeUndefined(); expect(r.data.holdings.find((h: any) => h.symbol === "SYNTH").movePct).toBeNull();
});
test("native single-leg collateral uses the explicit stage once and rejects incompatible currency or size", async () => {
  const good = await probe("option-native"); expect(good.error).toBeUndefined(); const a = good.data.actions.find((a: any) => a.option);
  expect(a.sizePct).toBe(45); expect(a.price).toBe(2); expect(a.option.strike).toBe(45); expect(a.now).toBeNull();
  for (const mode of ["option-size", "option-currency"]) { const bad = await probe(mode); expect(bad.error).toBeUndefined(); expect(bad.data.actions.some((a: any) => a.option)).toBe(false); }
});

test("a selected configured benchmark plan is not presented as a company purchase plan", async () => {
  const r = await probe("plan-index"); expect(r.error).toBeUndefined(); expect(r.data.plan).toBeNull(); expect(r.data.actions.some((a: any) => a.source.kind === "standing_plan")).toBe(false);
});

test("an agreed zone reached only by an old saved close cannot create a reached action", async () => {
  const r = await probe("agreed-stale"); expect(r.error).toBeUndefined(); expect(r.data.waiting[0].status).toBe("agreed"); expect(r.data.waiting[0].hit).toBe(false); expect(r.data.actions).toHaveLength(0);
});

test("Book price pings match the current symbol, exact upper price, below operator and inclusive expiry without granting consent", async () => {
  for (const status of ["proposed", "agreed"]) {
    for (const variant of ["matching", "today", "wrong-level", "wrong-symbol", "expired", "wrong-op", "undated"]) {
      const r = await probe("book-" + status + "-" + variant); expect(r.error).toBeUndefined();
      const bookWatched = variant === "matching" || variant === "today";
      expect(r.data.waiting[0]).toMatchObject({ status, bookWatched, watched: false, hit: false, upper: 102 });
      expect(r.data.actions).toHaveLength(0);
      if (bookWatched && status === "agreed") expect(r.html).toContain("The desk pings you at this agreed price.");
      if (bookWatched && status === "proposed") expect(r.html).toContain("The desk pings you at this price; buying still needs your yes.");
    }
  }
  expect((await probe("normal")).data.waiting[0].bookWatched).toBe(false);
});

test("Book plan agreement links current and root ideas for display without changing action or watch eligibility", async () => {
  const baseline = await probe("normal");
  // The seeded agreements store makes the standing-plan action checked.
  expect(baseline.data.actionChecks[2]).toBe("checked");
  for (const variant of ["id", "root", "done", "no-date", "unlinked", "wrong-id"]) {
    const r = await probe("plan-agreed-" + variant); expect(r.error).toBeUndefined();
    const bookAgreed = variant === "id" || variant === "root";
    expect(r.data.waiting[0]).toMatchObject({ bookAgreed, status: "proposed", watched: false, hit: false, bookWatched: false });
    expect(r.data.actions).toHaveLength(baseline.data.actions.length);
    expect(r.data.actions[0]).toMatchObject({ bookAgreed, proposed: true, sizePct: 2, price: 102 });
    expect(r.data.actionChecks).toEqual(baseline.data.actionChecks);
    expect(r.html.includes("Say yes to the ones you want.")).toBe(!bookAgreed);
  }
});

test("an original qualified cached bid retains its clock; conflicting native quote units stay unavailable", async () => {
  const good = await probe("option-bid"); expect(good.error).toBeUndefined(); const a = good.data.actions.find((a: any) => a.option);
  expect(a.now).toBe(1.9); expect(a.observedAt).toBe("2027-04-09T15:03:00Z"); expect(a.nowNote).toBe("Bid at last read");
  const bad = await probe("option-quote-conflict"); expect(bad.error).toBeUndefined(); expect(bad.data.actions.find((a: any) => a.option).now).toBeNull();
});

test("affirmative weekly buying never creates a second full Monday order", async () => {
  const r = await probe("monday-bought"); expect(r.error).toBeUndefined(); expect(r.data.plan.purchaseState).toBe("part_partial");
  expect(r.data.actions.some((a: any) => a.source.kind === "standing_plan")).toBe(false);
});

test("native put collateral stays distinct from the explicit stage's maximum-loss budget", async () => {
  const r = await probe("option-risk"); expect(r.error).toBeUndefined(); expect(r.data.actions.find((a: any) => a.option).sizePct).toBe(45);
});

test("share limits cannot override either entry bound or resurrect a withdrawn intent", async () => {
  for (const mode of ["share-above", "share-below", "share-withdrawn"]) {
    const r = await probe(mode); expect(r.error).toBeUndefined(); expect(r.data.actions).toHaveLength(0);
    expect(r.data.actionChecks[0]).toBe("partial"); expect(r.data.waiting[0]).toMatchObject({ lower: 95, upper: 102, sizePct: 4 });
  }
  for (const [mode, price] of [["share-valid", 101], ["share-lower", 95], ["share-upper", 102]] as const) {
    const r = await probe(mode); expect(r.error).toBeUndefined(); expect(r.data.actions).toHaveLength(1);
    expect(r.data.actions[0]).toMatchObject({ price, sizePct: 2, stageFraction: .5, side: "buy" });
    expect(r.data.waiting[0]).toMatchObject({ lower: 95, upper: 102, sizePct: 4 });
  }
});

test("issuer instant supplies the same local date and clock to filtering, sorting, today labels and holding flags", async () => {
  const crossing = await probe("event-crossing"); expect(crossing.error).toBeUndefined();
  expect(crossing.data.events[0]).toMatchObject({ id: "earnings:SYNTH:2027Q1", date: "2027-04-10", time: "00:00" });
  expect(crossing.data.holdings[0].flag).toBe("results tomorrow"); expect(crossing.html).not.toContain("Today at 00:00");
  const same = await probe("event-same"); expect(same.error).toBeUndefined();
  expect(same.data.events.some((event: { id: string }) => event.id.startsWith("release:"))).toBe(false);
  expect(same.data.events[0]).toMatchObject({ date: "2027-04-09", time: "22:00" });
  expect(same.data.holdings[0].flag).toBe("results today"); expect(same.html).toContain("Today at 22:00");
  const following = await probe("event-following"); expect(following.error).toBeUndefined();
  expect(following.data.events[0]).toMatchObject({ date: "2027-04-10", time: "00:00" });
  expect(following.data.holdings[0].flag).toBe("results today"); expect(following.html).toContain("Today at 00:00");
  const ambiguous = await probe("event-ambiguous"); expect(ambiguous.error).toBeUndefined();
  expect(ambiguous.data.events[0]).toMatchObject({ date: "2027-04-09", time: null, timingLabel: "After the US close" });
  expect(ambiguous.data.holdings[0].flag).toBe("results today"); expect(ambiguous.html).toContain("After the US close"); expect(ambiguous.html).not.toContain("16:00 CET");
  const ambiguousUnknown = await probe("event-ambiguous-unknown"); expect(ambiguousUnknown.error).toBeUndefined();
  expect(ambiguousUnknown.data.events[0]).toMatchObject({ date: "2027-04-09", time: null, timingLabel: "16:00 CET" });
  expect(ambiguousUnknown.data.holdings[0].flag).toBe("results today"); expect(ambiguousUnknown.html).toContain("16:00 CET");
  const outside = await probe("event-outside"); expect(outside.error).toBeUndefined();
  expect(outside.data.events.some((e: any) => e.id === "earnings:SYNTH:2027Q1")).toBe(false);
  expect(outside.data.holdings[0].flag).toBeNull();
});
test("unresolved issuer clocks fall back to session timing when known and print the raw clock only when reportTime is unknown", async () => {
  const afterClose = await probe("event-unresolved-after-close"); expect(afterClose.error).toBeUndefined();
  expect(afterClose.data.events[0]).toMatchObject({ date: "2027-04-09", time: null, timingLabel: "After the US close", confirmed: true });
  expect(afterClose.html).toContain("After the US close"); expect(afterClose.html).not.toContain("3:15 p.m."); expect(afterClose.html).not.toContain("Invented zone");
  const beforeOpen = await probe("event-unresolved-before-open"); expect(beforeOpen.error).toBeUndefined();
  expect(beforeOpen.data.events[0]).toMatchObject({ date: "2027-04-09", time: null, timingLabel: "Before the US open", confirmed: true });
  expect(beforeOpen.html).toContain("Before the US open"); expect(beforeOpen.html).not.toContain("6:45 a.m."); expect(beforeOpen.html).not.toContain("Invented zone");
  const unknown = await probe("event-unresolved-unknown"); expect(unknown.error).toBeUndefined();
  expect(unknown.data.events[0]).toMatchObject({ date: "2027-04-09", time: null, timingLabel: "3:15 p.m. Invented zone", confirmed: true });
  expect(unknown.html).toContain("3:15 p.m. Invented zone"); expect(unknown.html).not.toContain("Times are Berlin.");
});
test("a current owner fund target selects same-symbol informational technicals without native holdings or invented orders", async () => {
  const r = await probe("dip-current"); expect(r.error).toBeUndefined(); const d = r.data.dip;
  expect(d).toMatchObject({ symbol: "INDEX", targetDecisionId: "owner-fund-target", technicalBasis: "saved_symbol_technicals", priceAt: "2027-04-08", price: 102.99 });
  expect(d.levels[0]).toBeCloseTo(102.745); expect(d.levels[1]).toBeCloseTo(101.995); expect(d.levels[2]).toBe(88);
  expect(r.data.holdings.some((h: any) => h.symbol === "INDEX")).toBe(false); expect(r.data.actions).toHaveLength(0);
  expect(r.data.waiting).toHaveLength(1); expect(r.html).not.toContain("Nothing found"); expect(r.html).not.toContain("Not checked:");
  expect(r.html).not.toContain("no estimate"); expect(r.html).toContain("Invented Company is");
});
test("informational dip cannot upgrade unknown completion, foreign currency/calendar or a withdrawn owner target", async () => {
  for (const mode of ["dip-unknown", "dip-currency", "dip-calendar"]) {
    const r = await probe(mode); expect(r.error).toBeUndefined(); expect(r.data.dip.price).toBeNull();
    expect(r.data.dip.levels).toEqual([null, null, 88]); expect(r.data.dip.technicalBasis).toBeUndefined(); expect(r.data.actions).toHaveLength(0);
  }
  expect((await probe("dip-withdrawn")).error).toContain("open current live head");
});
