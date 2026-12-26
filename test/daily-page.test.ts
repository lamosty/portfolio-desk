import { useTimeZone } from "./fixtures/time-zone";
useTimeZone("Europe/Berlin");
import { expect, test } from "bun:test";
import { mkdtempSync, writeFileSync, readFileSync, statSync, symlinkSync, linkSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validateDailyHand, pageText, emptyDailyPage, renderDailyPage, waitingState, dipAnswer, HandError, type DailyPageData, type DailyHand, type WaitingRow } from "../src/daily-page";
import { portfolioProjection, readingShares, pageCompanyName, uniquePageEvents } from "../src/data/daily-page";
import { writePageFile, readPageHand } from "../src/data/page-file";
import type { LiveSnapshot } from "../src/data/ibkr";
const hand: DailyHand = { version: 3, currentDecisionIds: [] };
const data = (): DailyPageData => ({ ...emptyDailyPage("2027-04-09T06:00:00Z"), accountAt: "2027-04-08T21:15:00Z", latestBar: "2027-04-08",
  holdings: [{ symbol: "SYNTH", name: "Invented Company", weightPct: 20, movePct: 1, flag: null }], moveDate: "2027-04-08",
  cashPct: 80, investedPct: 20, stripReason: null, actionChecks: ["checked", "checked", "checked", "checked"], holdingChecks: ["checked", "checked", "checked", "checked"] });
const waiting = (patch: Partial<WaitingRow> = {}): WaitingRow => ({ decisionId: "synthetic-head", name: "Invented Company", currency: "USD",
  price: 51, lower: 45, upper: 50, status: "proposed", gate: false, hit: false, watched: false, bookWatched: false, bookAgreed: false, at: "2027-04-08T21:00:00Z", basis: "snapshot", sizePct: 4, ...patch });
const reading = (): LiveSnapshot => ({ account: "synthetic-book", fetchedAt: "2027-04-08T21:15:00Z", accounts: 1, baseCurrency: "EUR",
  netLiquidation: 10000, totalCash: 8000, fx: { USD: .8 }, fills: [], positions: [{ symbol: "SYNTH", secType: "STK", currency: "USD",
    conId: 42, primaryExchange: "NYSE", quantity: 2, marketPrice: 1250, marketValue: 2500, avgCost: 1000, unrealizedPnl: 500 }] });
test("version3 rejects old schema, overrides, unknown keys and duplicate/dangling sources", () => {
  expect(validateDailyHand(hand)).toEqual(hand);
  for (const value of [{ call: "Wait." }, { version: 2 }, { ...hand, price: 50 }, { ...hand, currentDecisionIds: ["a", "a"] },
    { ...hand, actions: [{ source: { kind: "idea", decisionId: "a" }, verb: "buy", why: "Wait.", size: 2 }] },
    { ...hand, actions: [{ source: { kind: "idea", decisionId: "a" }, verb: "buy", why: "Wait." }, { source: { kind: "idea", decisionId: "a" }, verb: "buy", why: "Wait." }] }])
    expect(() => validateDailyHand(value)).toThrow();
  expect(() => validateDailyHand({ call: "Wait." })).toThrow("requires version 3");
  expect(() => renderDailyPage(data(), { ...hand, eventReasons: [{ eventId: "absent", why: "Wait." }] })).toThrow("dangling");
});
test("dangling annotations name every missing reference and the rendered references, including none", () => {
  const d = data();
  const extra: NonNullable<DailyHand["actions"]> = [
    { source: { kind: "idea", decisionId: "absent" }, verb: "buy", why: "Wait." },
    { source: { kind: "standing_plan", planId: "absent-plan" }, verb: "buy", why: "Wait." },
  ];
  const check = (input: DailyHand, message: string) => {
    expect(() => renderDailyPage(d, input)).toThrow(HandError);
    expect(() => renderDailyPage(d, input)).toThrow(message);
  };
  check({ ...hand, actions: extra }, "actions has dangling annotations: idea:absent, standing_plan:absent-plan. Rendered action sources: none.");
  d.actions = [{ source: { kind: "idea", decisionId: "rendered" }, company: "Invented Company", sizePct: 2, currency: "USD",
    price: 48, side: "buy", sizeNote: "of your portfolio", priceNote: "or lower", now: 49, nowNote: "At last read", bookAgreed: false, proposed: true },
    { source: { kind: "standing_plan", planId: "rendered-plan" }, company: "Invented asset", sizePct: 1, currency: "USD",
      price: 60, side: "buy", sizeNote: "of your portfolio", priceNote: "or lower", now: 61, nowNote: "At last read", bookAgreed: false, proposed: false }];
  const actions = [...d.actions.map(a => ({ source: a.source, verb: "buy", why: "Wait." })), extra[0]!];
  check({ ...hand, actions }, "actions has dangling annotations: idea:absent. Rendered action sources: idea:rendered, standing_plan:rendered-plan.");
  // A missing rendered-action annotation must not hide the sources needed for the retry.
  check({ ...hand, actions: extra }, "actions has dangling annotations: idea:absent, standing_plan:absent-plan. Rendered action sources: idea:rendered, standing_plan:rendered-plan.");
  check(hand, "actions[0] needs a matching annotation.");
  d.actions = [];
  const eventReasons = [{ eventId: "absent-event", why: "Wait." }, { eventId: "other-absent-event", why: "Wait." }];
  check({ ...hand, eventReasons }, "eventReasons has dangling annotations: absent-event, other-absent-event. Rendered event ids: none.");
  d.events = [{ id: "first-event", date: "2027-04-10", time: null, title: "First results", confirmed: true },
    { id: "second-event", date: "2027-04-11", time: null, title: "Second results", confirmed: true }];
  check({ ...hand, eventReasons }, "eventReasons has dangling annotations: absent-event, other-absent-event. Rendered event ids: first-event, second-event.");
});
test("Book pings describe proposed and agreed waiting prices without changing their status or price watcher", () => {
  for (const status of ["proposed", "agreed"] as const) {
    const d = data(); d.waiting = [waiting({ status })];
    const original = renderDailyPage(d, hand);
    expect(original).toContain(status === "proposed" ? "This price needs your agreement." : "This agreed price is not being watched.");
    d.waiting[0]!.bookWatched = true;
    const html = renderDailyPage(d, hand), section = html.split('<section class="prices"')[1]!;
    const message = status === "proposed" ? "The desk pings you at this price; buying still needs your yes." : "The desk pings you at this agreed price.";
    expect(html.split('<section class="prices"')[0]).toContain(message); expect(section).toContain(message);
    expect(html).not.toContain("not being watched"); expect(html).not.toContain("none is watched yet");
    if (status === "proposed") expect(html).not.toContain("proposed by the desk, not watched");
    // An agreed Book alarm is never called proposed; only the buy still is.
    if (status === "proposed") { expect(html).toContain("from your alarm at $50."); expect(html).not.toContain("the proposed $50"); expect(html).not.toContain("None is agreed"); }
    expect(d.waiting[0]).toMatchObject({ status, watched: false, hit: false }); expect(d.actions).toHaveLength(0);
  }
  const d = data(); d.waiting = [waiting({ status: "agreed", watched: true, bookWatched: true })];
  expect(renderDailyPage(d, hand)).toContain("The desk is watching this agreed price.");
  expect(renderDailyPage(d, hand)).toContain("The desk checks these agreed prices every hour the US market is open.");
});
test("bounded annotations name part/count and preserve exact accepted limits", () => {
  const a = { source: { kind: "idea", decisionId: "a" }, verb: "word ".repeat(6), why: "word ".repeat(22) };
  expect(validateDailyHand({ ...hand, actions: [a] }).actions![0]!.why.split(" ")).toHaveLength(22);
  expect(() => validateDailyHand({ ...hand, actions: [{ ...a, verb: "word ".repeat(7) }] })).toThrow("actions[0].verb has 7 words; limit 6");
  expect(() => validateDailyHand({ ...hand, actions: [{ ...a, why: "word ".repeat(23) }] })).toThrow("actions[0].why has 23 words; limit 22");
  expect(() => validateDailyHand({ ...hand, eventReasons: [{ eventId: "event", why: "word ".repeat(15) }] })).toThrow("eventReasons[0].why has 15 words; limit 14");
  expect(() => validateDailyHand({ ...hand, actions: [{ ...a, why: "One sentence. Another sentence." }] })).toThrow("one sentence");
  expect(() => validateDailyHand({ ...hand, currentDecisionIds: Array(51).fill("a") })).toThrow("at most 50");
});

test("Book-agreed proposed waiting rows use agreed wording and style while keeping their source status", () => {
  for (const gate of [false, true]) {
    const d = data(); d.waiting = [waiting({ bookAgreed: true, bookWatched: true, gate })];
    const before = JSON.stringify(d), html = renderDailyPage(d, hand);
    expect(html).toContain('class="agreed' + (gate ? '"' : ' near"'));
    expect(html).toContain("The desk pings you at this agreed price.");
    expect(html).toContain("Agreed prices are solid; proposals are hollow.");
    expect(html).not.toContain("you haven’t agreed"); expect(html).not.toContain("None is agreed");
    expect(html).not.toContain("buying needs your yes");
    if (!gate) expect(html).toContain("from your agreed $50.");
    expect(d.waiting[0]).toMatchObject({ status: "proposed", watched: false, hit: false });
    expect(JSON.stringify(d)).toBe(before);
  }
  const d = data(); d.waiting = [waiting({ bookAgreed: true, price: 49 })];
  expect(waitingState(d.waiting[0]!)).toMatchObject({ cell: "waits", hit: false, near: false });
  expect(renderDailyPage(d, hand)).toContain("This agreed price is not being watched.");
});

test("a Book-agreed proposed action drops the ask without changing the proposal or other asks", () => {
  const d = data(); d.actions = [{ source: { kind: "idea", decisionId: "a" }, company: "Invented Company", sizePct: 2, currency: "USD",
    price: 48, side: "buy", sizeNote: "of your portfolio", priceNote: "or lower", now: 49, nowNote: "At last read", proposed: true, bookAgreed: true }];
  const h: DailyHand = { ...hand, actions: [{ source: d.actions[0]!.source, verb: "buy", why: "Results can change the plan." }] };
  expect(renderDailyPage(d, h)).not.toContain("Say yes to the ones you want.");
  expect(d.actions[0]!.proposed).toBe(true);
  d.actions.push({ ...d.actions[0]!, source: { kind: "idea", decisionId: "b" }, bookAgreed: false });
  h.actions!.push({ ...h.actions![0]!, source: d.actions[1]!.source });
  expect(renderDailyPage(d, h)).toContain("Say yes to the ones you want.");
});
test("all free text keeps money/account/markup/link guards, including shorthand and written amounts", () => {
  const bad = ["Buy at $100", "100 CHF", "CAD 100", "one hundred euros", "half a euro", "AUD one hundred", "100 SEK", "twenty-five pounds",
    "1 000 CHF", "100CHF", "CHF100", "one point five bitcoin", "two ETH", "١٠٠ CHF", "１００ ＣＨＦ", "C\u200bHF 100", "CAD: 100", "100 (CHF)",
    "CHF (100)", "two and a half euros", "1m CHF", "CHF100k", "1.5bn CAD", "CAD 2MM", "3 million francs", "1mCHF", "250K euros", "USD 2tn",
    "U1234567", "Ｕ１２３４５６７", '<a href="x">Go</a>', "Read https://example.com", "www.example.com"];
  for (const value of bad) {
    expect(() => pageText(value, "part")).toThrow();
    const a = { source: { kind: "idea", decisionId: "a" }, verb: "buy", why: value };
    expect(() => validateDailyHand({ ...hand, actions: [a] })).toThrow();
    const d = data(); d.holdings[0]!.name = value; expect(() => renderDailyPage(d, hand)).toThrow();
  }
  try { pageText("CHF100k", "part"); } catch (e) { expect((e as Error).message).toBe("part contains a money amount; use portfolio shares or percentages."); }
  for (const text of ["Size 2% of your portfolio; risk 0.2%.", "Keep cash in CHF.", "CHF two percent of your portfolio.", "Consider all three ideas.",
    "Try two stages.", "Keep one holding.", "2% in Swiss francs.", "Imaginary release: 7 April 2032, 09:17.", "Track 100k observations."])
    expect(pageText(text, "part")).toBe(text);
});
test("inclusive price states and clipped geometry retain true distance, gates and agreement evidence", () => {
  for (const price of [45, 50]) {
    expect(waitingState(waiting({ price, status: "agreed", hit: true })).cell).toBe("at price");
    expect(waitingState(waiting({ price })).cell).toBe("in zone");
    expect(waitingState(waiting({ price, gate: true, status: "agreed", hit: true }))).toMatchObject({ cell: "waits", hit: false, near: false });
  }
  expect(waitingState(waiting({ price: 44, hit: true, status: "agreed" }))).toMatchObject({ cell: "below", hit: false, near: false });
  expect(waitingState(waiting({ price: 50, status: "agreed", hit: false })).cell).toBe("waits");
  expect(waitingState(waiting({ price: 200 })).distance).toBe(75);
  const d = data(); d.waiting = [waiting({ price: 200, status: "agreed" }), waiting({ price: 49, gate: true })];
  const html = renderDailyPage(d, hand); expect(html).toContain("75.0%"); expect(html).toContain('class="agreed"');
  expect(html).not.toContain('class="agreed near"'); expect(html).toContain("waits"); expect(html).not.toMatch(/(?:cx|x1|x2|width)="(?:NaN|Infinity)/);
});
test("nondecision check lists disappear without inventing verified absence", () => {
  const d = data(); d.actionChecks = ["not_checked", "checked", "partial", "not_checked"]; d.holdingChecks = ["checked", "not_checked", "partial", "not_checked"];
  const html = renderDailyPage(d, hand);
  expect(html).toContain("Nothing to do today.");
  expect(html).not.toContain("Not checked:");
  expect(html).not.toContain("check is incomplete");
  expect(html).not.toContain("Nothing else needs you."); expect(html).not.toContain("Nothing in your holdings needs you today.");
  d.actionChecks.fill("not_checked"); d.holdingChecks.fill("not_checked"); expect(renderDailyPage(d, hand)).not.toContain("Holdings not checked today.");
  expect(renderDailyPage(data(), hand)).not.toContain("Nothing else needs you.");
  const flagged = data(); flagged.holdings[0]!.flag = "exit reached"; expect(renderDailyPage(flagged, hand)).not.toContain("Nothing else needs you.");
});
test("opening selects the nearest usable proposed/agreed price even when other checks are unavailable", () => {
  const d = data(); d.actionChecks.fill("not_checked");
  d.waiting = [waiting({ price: 70 }), waiting({ decisionId: "nearest", name: "Invented Near", price: 52, status: "agreed", gate: true })];
  const html = renderDailyPage(d, hand);
  expect(html).toContain('Invented Company is 28.6% from the proposed $50.');
  expect(html).toContain("Waiting for its condition to be confirmed"); expect(html).not.toContain("Nothing found");
  expect(html).not.toContain("Not checked:"); expect(html).not.toContain("Nothing else needs you");
  d.waiting[1]!.status = "proposed"; d.waiting[1]!.gate = false;
  expect(renderDailyPage(d, hand)).toContain("Invented Near is 3.8% from the proposed $50.");
});
test("no-estimate plan collapses to its unchanged one-line share and its unavailable purchase facts stay unavailable", () => {
  const d = data(); d.plan = { id: "rule", title: "Invented rule", column: "dollar fund, about", currency: "USD", week: "2027-04-05", amountPct: .7, basePct: .2,
    purchaseState: "no_trades", missingDays: true, coveredThrough: null, monday: true, currentPrice: null, stepAt: null, scoreAt: null, currentRow: null,
    rows: [0, 1, 2].map(rowIndex => ({ rowIndex, lower: null, upper: null, multiplier: rowIndex })), progressPct: 0, progressAt: d.accountAt };
  const before = JSON.stringify(d.plan), html = renderDailyPage(d, hand);
  expect(html).toContain("This week: 0.70% of your portfolio.</p>"); expect(html).not.toContain("no estimate");
  expect(html).not.toContain('class="heads lad"'); expect(html).not.toContain("Trades not in yet"); expect(JSON.stringify(d.plan)).toBe(before);
});
test("owner target, moving averages and high keep distinct source labels without guessed fallback levels", () => {
  const d = data(); d.dip = { name: "Invented fund", symbol: "INDEX", currency: "USD", price: 102, priceAt: "2027-04-08", underHighPct: 2,
    levels: [100, 80, 90], targetDecisionId: "owner-target", technicalBasis: "saved_symbol_technicals", breadth: null };
  const html = renderDailyPage(d, hand);
  expect(html).toMatch(/\$80<\/span>.*?The 200-day average/); expect(html).toMatch(/\$90<\/span>.*?The drop you are waiting for/);
  expect(html).not.toContain("not available today"); expect(html).toContain("close 8 Apr");
  d.waiting = []; d.dip.price = 89; expect(renderDailyPage(d, hand)).toContain('<h1 id="h-act">Nothing to do today.</h1>');
});
test("dip known/unknown table and lowest-level override keep partial facts honest", () => {
  expect(dipAnswer(101, [100, 95, 90], 30)).toBe("Under the index, yes. In the index, not yet.");
  expect(dipAnswer(101, [100, 95, 90], null)).toBe("In the index, not yet. Under it, the desk cannot tell today.");
  expect(dipAnswer(null, [100, 95, 90], 45)).toBe("Most stocks are holding. For the index itself, the desk cannot tell today.");
  expect(dipAnswer(99, [100, 95, 90], null)).toBe("In the index, yes. Under it, the desk cannot tell today.");
  expect(dipAnswer(89, [100, 95, 90], null)).toBe("Yes. This is the drop you were waiting for.");
  expect(dipAnswer(null, [null, null, null], null)).toBe("The desk cannot tell today.");
  const d = data(); d.dip = { name: "Invented index fund", currency: "USD", price: null, priceAt: null, underHighPct: null, levels: [null, null, null],
    breadth: { points: [{ date: "2027-04-07", pct: 36 }, { date: "2027-04-08", pct: null }], currentPct: null, covered: 0, members: 10, asOf: "2027-04-08" } };
  const html = renderDailyPage(d, hand); expect(html).toContain('class="breadth"'); expect(html).not.toContain('class="ruler"'); expect(html).not.toContain('class="end" cx="290"');
});
test("native structured prices print; matching annotations cannot supply stages/contradict side", () => {
  const d = data(); d.actions = [{ source: { kind: "idea", decisionId: "a" }, company: "Invented Company", sizePct: 2, stageFraction: .5, currency: "USD",
    price: 48, side: "buy", sizeNote: "of your portfolio", priceNote: "or lower", now: 49, nowNote: "2% above", bookAgreed: false, proposed: true }];
  const h: DailyHand = { ...hand, actions: [{ source: { kind: "idea", decisionId: "a" }, verb: "buy the first half", why: "Results can change the plan." }] };
  expect(renderDailyPage(d, h)).toContain("$48"); expect(renderDailyPage(d, h)).toContain("2.0%");
  expect(() => renderDailyPage(d, hand)).toThrow("matching annotation");
  expect(() => renderDailyPage(d, { ...h, actions: [{ ...h.actions![0]!, verb: "buy the full stage" }] })).toThrow("contradicts");
  expect(() => renderDailyPage(d, { ...h, actions: [{ ...h.actions![0]!, verb: "sell shares" }] })).toThrow("contradicts");
  expect(() => renderDailyPage(d, { ...h, actions: [{ ...h.actions![0]!, verb: "buy the first quarter" }] })).toThrow("contradicts");
  expect(() => renderDailyPage(d, { ...h, actions: [{ ...h.actions![0]!, verb: "buy 50%" }] })).toThrow("structured economics");
});
test("only a share sale with no limit may render without a reference price", () => {
  const d = data(); d.actions = [{ source: { kind: "idea", decisionId: "sale" }, company: "Invented fund", sizePct: 2, currency: "USD", price: null,
    side: "sell", sizeNote: "of your portfolio", priceNote: "Sale at the open; no limit set", now: null, nowNote: "No saved complete close", proposed: true, bookAgreed: false }];
  const h: DailyHand = { ...hand, actions: [{ source: { kind: "idea", decisionId: "sale" }, verb: "sell at the open", why: "This funds the better opportunity." }] };
  expect(renderDailyPage(d, h)).toContain("No saved complete close");
  d.actions[0]!.side = "buy"; expect(() => renderDailyPage(d, h)).toThrow("economics are unavailable");
  d.actions[0]!.side = "sell"; d.actions[0]!.priceNote = "or higher"; expect(() => renderDailyPage(d, h)).toThrow("economics are unavailable");
  d.actions[0]!.priceNote = "Sale at the open; no limit set"; d.actions[0]!.option = { right: "put", strike: 50, expiry: "2027-04-16" };
  expect(() => renderDailyPage(d, h)).toThrow("economics are unavailable");
});
test("unrounded signed weights/residual/short/unknown portfolio rules and cash zero stay truthful", () => {
  const s = reading(); expect(readingShares(s).weights).toEqual([20]); expect(readingShares(s).cashPct).toBe(80);
  expect(portfolioProjection(s, ["Invented"]).stripReason).toBeNull();
  delete s.fx.USD; expect(portfolioProjection(s, ["Invented"]).stripReason).toBe("weight");
  s.fx.USD = .8; s.positions[0]!.marketValue = -2500; expect(portfolioProjection(s, ["Invented"]).stripReason).toBe("negative");
  s.positions[0]!.marketValue = 2500; s.totalCash = 7900; expect(portfolioProjection(s, ["Invented"]).stripReason).toBe("sum");
  s.totalCash = 8000; s.positions[0]!.secType = "OPT"; const p = portfolioProjection(s, ["Invented"]); expect(p.remainderPct).toBe(20);
  const d = data(); d.holdings = []; d.remainderPct = 20; expect(renderDailyPage(d, hand)).toContain("Everything else");
  const signed = data(); signed.stripReason = "negative"; signed.cashPct = -.01; signed.holdings[0]!.weightPct = -2;
  const html = renderDailyPage(signed, hand); expect(html).toContain("−2.0%"); expect(html).toContain("Cash</span>"); expect(html).toContain("0.0%"); expect(html).not.toContain('class="strip"');
});
test("sealed fixed section order, no specimens, moves head/dash, one breadth viewBox and no owner identifiers", () => {
  const d = data(); d.waiting = [waiting()]; d.dip = { name: "Invented index fund", currency: "USD", price: 102, priceAt: "2027-04-08", underHighPct: 2,
    levels: [100, 97, 92], breadth: { points: [{ date: "2027-04-07", pct: 38 }, { date: "2027-04-08", pct: 35 }], currentPct: 35, covered: 10, members: 12, asOf: "2027-04-08" } };
  d.plan = { id: "private-plan-token", title: "Invented asset plan", column: "dollar fund, about", currency: "USD", week: "2027-04-05", amountPct: .4, basePct: .2,
    purchaseState: "no_trades", missingDays: true, coveredThrough: null, monday: true, currentPrice: 23, stepAt: "2027-04-08", scoreAt: "2027-04-08", currentRow: 1,
    rows: [{ rowIndex: 0, lower: null, upper: 22, multiplier: 2 }, { rowIndex: 1, lower: 22, upper: null, multiplier: 1 }], progressPct: 35, progressAt: d.accountAt };
  d.events = [{ id: "private-event-token", date: "2027-04-09", time: "10:17", title: "Invented release", confirmed: true }, { id: "event2", date: "2027-04-12", time: null, title: "Invented results", confirmed: false }];
  d.holdings[0]!.movePct = null;
  const html = renderDailyPage(d, hand);
  expect(html).not.toMatch(/<(?:script|form|a|link|iframe|img)\b|\b(?:src|href)=|@import|url\(/i);
  expect(html).toContain("prefers-color-scheme:dark"); expect(html).toContain("default-src 'none'");
  expect(html).not.toMatch(/private-plan-token|private-event-token|Same blocks|First design|30-session|Market conditions/);
  const order = ['class="act"', 'class="prices"', 'class="dip"', 'class="btc"', 'class="hold"', 'class="next"', "<footer>"].map(s => html.indexOf(s));
  expect(order).toEqual([...order].sort((a, b) => a - b));
  expect(html.match(/viewBox=/g)).toHaveLength(1); expect(html).toContain("Thursday");
  expect(html).toContain("The desk does not have this week's trades in full yet.");
  expect(html).toContain("Trades not in yet."); expect(html).toContain("expected"); expect(html).not.toContain('class="mv"');
});
test("descriptor writes reject symlinks/hardlinks/FIFO-like destinations and preserve outside bytes/modes", () => {
  const dir = mkdtempSync(join(tmpdir(), "page-safe-"));
  try {
    const out = join(dir, "page.html"); writePageFile(out, "sealed"); expect(statSync(out).mode & 0o777).toBe(0o600);
    const original = readFileSync(out), mode = statSync(out).mode;
    symlinkSync(out, join(dir, "link")); expect(() => writePageFile(join(dir, "link"), "changed")).toThrow();
    expect(readFileSync(out)).toEqual(original); expect(statSync(out).mode).toBe(mode);
    linkSync(out, join(dir, "hard")); expect(() => writePageFile(out, "changed")).toThrow(); expect(readFileSync(out)).toEqual(original);
    const h = join(dir, "hand.json"); writeFileSync(h, JSON.stringify(hand)); expect(readPageHand(h)).toEqual(hand);
    symlinkSync(h, join(dir, "hand-link")); expect(() => readPageHand(join(dir, "hand-link"))).toThrow();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
async function command(dir: string, input: unknown, out: string) {
  writeFileSync(join(dir, "hand.json"), typeof input === "string" ? input : JSON.stringify(input));
  const proc = Bun.spawn([process.execPath, "scripts/daily-page.ts", "--hand", join(dir, "hand.json"), "--out", join(dir, out)], {
    env: { ...process.env, DESK_DATA_DIR: dir, OML_DIR: join(dir, "absent") }, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]); return { stdout, stderr, code };
}
test("CLI missing-account page succeeds privately; old/bad hand fails without stack/private value", async () => {
  const dir = mkdtempSync(join(tmpdir(), "page-cli-"));
  try {
    const good = await command(dir, hand, "page.html"); expect(good.code).toBe(0); expect(good.stderr).toBe(""); expect(good.stdout.trim()).toBe(join(dir, "page.html"));
    expect(readFileSync(join(dir, "page.html"), "utf8")).toContain("No usable saved account reading");
    expect(statSync(join(dir, "page.html")).mode & 0o777).toBe(0o600);
    const old = await command(dir, { call: "Private text" }, "old.html"); expect(old.code).toBe(1); expect(old.stderr).toContain("requires version 3"); expect(old.stderr).not.toContain("Private text");
    const invalid = await command(dir, "not JSON", "bad.html"); expect(invalid.code).toBe(1); expect(invalid.stderr).not.toContain(" at ");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("each waiting observation keeps its original date and compact quote while distance uses the exact price", () => {
  const d = data(); d.waiting = [waiting({ price: 164.2, lower: 120, upper: 150, at: "2027-04-08T15:03:00Z", sizePct: 4 })];
  const html = renderDailyPage(d, hand); expect(html).toContain("$164"); expect(html).toContain("$120–150"); expect(html).toContain("8 Apr, 17:03");
  expect(html).toContain("8.6%"); expect(html).toContain("Each full plan is a position of 4.0% of your portfolio."); expect(html).toContain('class="legend"');
});

test("the ruler turns its dot amber only at the verified lowest level", () => {
  const d = data(); d.dip = { name: "Invented fund", currency: "USD", price: 90, priceAt: "2027-04-08", underHighPct: 10, levels: [98, 95, 90], breadth: null };
  expect(renderDailyPage(d, hand)).toContain('class="now" style="fill:var(--act)"');
  d.dip.price = 91; expect(renderDailyPage(d, hand)).not.toContain('class="now" style="fill:var(--act)"');
});

test("an unresolved original issuer clock stays labelled and is never called Berlin time", () => {
  const d = data(); d.events = [{ id: "issuer", date: "2027-04-12", time: null, timingLabel: "14:17 Invented region clock", title: "Invented results", confirmed: true },
    { id: "release", date: "2027-04-13", time: null, title: "Invented release", confirmed: false }];
  const html = renderDailyPage(d, hand); expect(html).toContain("14:17 Invented region clock"); expect(html).not.toContain("Times are Berlin.");
});

test("an unconfirmed ceiling waits for its condition without a headline, distance or price marker", () => {
  const d = data();
  d.waiting = [waiting({ name: "Ficz", price: 64, lower: null, upper: 72, gate: true, condition: "results to pass", notBefore: "2027-04-10" })];
  d.events = [{ id: "earnings:FICZ:2027Q1", date: "2027-04-09", title: "Ficz results", time: null, timingLabel: "After the US close", confirmed: true }];
  const html = renderDailyPage(d, hand), act = html.match(/<section class="act".*?<\/section>/)![0], prices = html.match(/<section class="prices".*?<\/section>/)![0];
  expect(act).toContain("Today: Ficz results after the US close.");
  expect(prices).not.toContain("price counts only after"); expect(prices).toContain("Each full plan is a position of 4.0% of your portfolio.");
  expect(act).not.toContain("Price from"); expect(prices).toContain("up to $72"); expect(prices).toContain("Waiting for results to pass");
  for (const text of ["0.0%", "your price", "$72 or lower", 'class="dot"', "from its price"]) expect(prices.includes(text), text).toBe(false);
  for (const price of [600, 800]) expect(waitingState(waiting({ price, gate: true })).cell).toBe("waits");
  d.events = []; expect(renderDailyPage(d, hand)).toContain('<h1 id="h-act">Nothing to do today.</h1>');
});

test("company names prefer the existing lookup, then the source description, then the symbol", () => {
  expect(pageCompanyName("FICTA", undefined, "Ficta Inc")).toBe("Ficta");
  expect(pageCompanyName("FICX", "Ficx Group", "Ficx Group Inc Class C")).toBe("Ficx Group");
  expect(pageCompanyName("NEW", undefined, " New Company ")).toBe("New Company");
  expect(pageCompanyName("NEW", undefined, " ")).toBe("NEW");
  expect(() => pageCompanyName("NEW", undefined, "<script>bad</script>")).toThrow();
});

test("an older dated breadth point stays history: the caption says unknown with its close and coverage, and no current number is drawn", () => {
  const d = data(); d.dip = { name: "Invented fund", currency: "USD", price: 101, priceAt: "2027-04-08", underHighPct: 2,
    levels: [100, 95, 90], breadth: { currentPct: null, asOf: "2027-04-08", covered: 37, members: 100,
      points: [{ date: "2027-04-07", pct: 45 }, { date: "2027-04-08", pct: 37 }, { date: "2027-04-09", pct: null }] } };
  const html = renderDailyPage(d, hand);
  expect(html).toContain("How many stocks are above their 50-day average is not known today: the newest close the desk has is April 8, with 37 of 100 tracked stocks.");
  expect(html).not.toContain("37% of stocks were above"); expect(html).not.toContain('class="big"');
});
test("breadth for the last US session renders beside a target fund whose close date is one session ahead", () => {
  const d = data(); d.dip = { name: "Invented fund", currency: "USD", price: 101, priceAt: "2027-04-09", underHighPct: 2,
    levels: [100, 95, 90], breadth: { currentPct: 28.4, asOf: "2027-04-08", covered: 98, members: 100,
      points: [{ date: "2027-04-07", pct: 31 }, { date: "2027-04-08", pct: 28.4 }] } };
  const html = renderDailyPage(d, hand);
  expect(html).toContain("close 9 Apr");
  expect(html).toContain("28% of stocks were above their 50-day average at the April 8 close.");
  expect(html).toContain("Under the index, yes. In the index, not yet.");
  expect(html).not.toContain("is not known today");
});

test("sold puts net against cash without suppressing the bar or hiding real shorts and borrowing", () => {
  const s = reading(); s.totalCash = 8030;
  s.positions.push({ ...s.positions[0]!, symbol: "SYNTH-PUT", secType: "OPT", quantity: -1, marketValue: -37.5 });
  const projection = portfolioProjection(s, ["Invented Company", "Sold put"]);
  expect(projection.stripReason).toBeNull(); expect(projection.cashPct).toBeCloseTo(80); expect(projection.investedPct).toBe(20);
  expect(projection.visible.map(r => r.p.symbol)).toEqual(["SYNTH"]); expect(projection.remainderPct).toBeNull();
  const d = data(); Object.assign(d, { cashPct: projection.cashPct, investedPct: projection.investedPct, stripReason: projection.stripReason });
  expect(renderDailyPage(d, hand)).toContain('<svg class="strip"');
  expect(renderDailyPage(d, hand)).not.toContain("borrowed or held short");
  s.positions[0]!.marketValue = -2500; expect(portfolioProjection(s, ["Stock", "Put"]).stripReason).toBe("negative");
  s.positions[0]!.marketValue = 2500; s.totalCash = -1; expect(portfolioProjection(s, ["Stock", "Put"]).stripReason).toBe("negative");
  s.totalCash = 8030; s.positions.push({ ...s.positions[0]!, symbol: "OTHER", currency: "GBP" });
  expect(portfolioProjection(s, ["Stock", "Put", "Other"]).stripReason).toBe("weight");
});

test("calendar deduplicates symbol and fiscal period with issuer precedence, including malformed provider fiscal", () => {
  const issuer = { id: "earnings:FICY:2027Q1", date: "2026-10-28", title: "Ficy Inc results", time: null, confirmed: true, timingLabel: "After the US close" };
  const expected = { ...issuer, confirmed: false, timingLabel: undefined };
  const malformed = { ...expected, id: "earnings:FICY:undefinedQundefined" };
  const alphabet = { ...issuer, id: "earnings:FICX:2026Q3", title: pageCompanyName("FICX", undefined, "Ficx Group") + " results" };
  const nextPeriod = { ...issuer, id: "earnings:FICY:2027Q2", date: "2027-01-28" };
  for (const rows of [[expected, malformed, issuer, alphabet, nextPeriod], [issuer, malformed, expected, alphabet, nextPeriod]]) {
    const events = uniquePageEvents(rows);
    expect(events).toHaveLength(3); expect(events.find(e => e.id === issuer.id)).toEqual(issuer);
    expect(events.some(e => e.id.includes("undefined"))).toBe(false);
    const d = data(); d.events = events; const html = renderDailyPage(d, hand);
    expect(html).toContain("Ficx Group results"); expect(html).not.toContain("FICX results"); expect(html).not.toContain("<em>expected</em>");
  }
});


test("statement names lose repeated legal/share-class endings and use title case while configured names win", () => {
  for (const [source, name] of [["FICTK INC-CL A", "Fictk"], ["FICX GROUP INC-CL C", "Ficx Group"], ["FICTA INC", "Ficta"],
    ["FICTC LTD", "Fictc"], ["NEW COMPANY CORP CO LTD PLC NV SA AG ADR HOLDINGS", "New Company"], ["NEW COMPANY CL A/C", "New Company"]] as const)
    expect(pageCompanyName("NEW", undefined, source)).toBe(name);
  expect(pageCompanyName("FICTC", "FICTC", "FICTC LTD")).toBe("FICTC");
  expect(pageCompanyName("FICX", "Ficx Group", "FICX GROUP INC-CL C")).toBe("Ficx Group");
});

test("broker fund names separate index numbers from trailing share-class currency", () => {
  const name = pageCompanyName("ZZZB", undefined, "FICTIONAL GROWTH 100 USD ACC");
  expect(name).toBe("Fictional Growth 100 · Usd Acc");
  const d = data(); d.holdings[0]!.name = name;
  expect(renderDailyPage(d, hand)).toContain(name);
  for (const currency of ["USD", "EUR", "GBP", "CHF"]) for (const shareClass of ["ACC", "DIST"]) {
    const source = `FICTIONAL BROAD A&B 500 ${currency} ${shareClass}`;
    const fundName = pageCompanyName("FUND", undefined, source);
    expect(fundName).toBe(`Fictional Broad A&B 500 · ${currency[0]}${currency.slice(1).toLowerCase()} ${shareClass[0]}${shareClass.slice(1).toLowerCase()}`);
    d.holdings[0]!.name = fundName;
    expect(renderDailyPage(d, hand)).toContain("Fictional Broad A&amp;B 500 ·");
  }
  for (const source of ["100 USD ACC", "500 CHF DIST", "INVEST 100 USD", "FICTIONAL GROWTH 100 USD ACC 200 EUR", "FICTIONAL BROAD A&B 500 USD ACC 250 CHF", "INVEST 250 CHF IN FUND 500 EUR DIST",
    "INVEST 1.25 USD ACC", "INVEST -100 EUR DIST", "INVEST 100,000 CHF ACC", "INVEST 1 000 GBP ACC", "INVEST +100 USD ACC"])
    expect(() => pageCompanyName("SYNTH", undefined, source)).toThrow("money amount");
  expect(() => pageCompanyName("ZZZB", "100 USD", "FICTIONAL GROWTH 100 USD ACC")).toThrow("money amount");
  expect(() => pageText("FICTIONAL GROWTH 100 USD ACC", "part")).toThrow("money amount");
});
