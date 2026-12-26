import { digest, normalizeDecision, type Decision } from "../../src/price-watch-model";
import { projectPriceWatch } from "../../src/price-watch";
import type { Quote } from "../../src/data/marketdata";
import type { DeskConfig } from "../../src/config";

export const clock = Date.parse("2027-02-10T15:04:00Z");
export const installationConfig = () => ({ priceWatch: { enabled: true, cadence: { timeZone: "America/New_York", weekdays: [1, 2, 3, 4, 5],
  start: "09:30", end: "16:00", everyMinutes: 60, verifiedAt: "2027-02-09T12:00:00Z" } } }) as DeskConfig;
export const seed = (id: string, symbol = "AAA"): Decision => ({ id, symbol, createdAt: "2027-02-10T15:00:00Z", source: "interactive",
  action: "buy", direction: "long", horizonDays: 30, thesis: "Synthetic dashboard test only.", sizePctNav: 1.5,
  entryMin: 70, entryMax: 75, fillBy: "2027-02-16", orderIntent: { kind: "limit", side: "buy", price: 74, currency: "USD", unit: "share", validUntil: "2027-02-16", state: "open" } });
export const quote: Quote = { symbol: "AAA", last: 73, source: "ibkr", marketDataType: 1, lastTradeAt: "2027-02-10T15:03:00Z",
  fieldSources: { last: "ibkr" }, fieldTimes: { last: "2027-02-10T15:03:00Z" }, updated: "2027-02-10T15:03:00Z" };
export function decisions() {
  const first = normalizeDecision(seed("synthetic-plan"), undefined);
  const words = "I agree to the synthetic dashboard test plan.";
  const agreed = normalizeDecision({ ...seed("synthetic-agreed"), deskView: "wait", amends: first.id, createdAt: "2027-02-10T15:02:00Z",
    ownerAgreement: { agreedAt: "2027-02-10T15:01:00Z", words, evidence: { kind: "note", reference: "synthetic-evidence.md", digest: digest(words) } } }, first);
  const gated = normalizeDecision({ ...seed("synthetic-gated", "BBB"), entryNotBefore: "2027-02-11",
    entryCondition: 'Synthetic results must confirm demand, funding and the full product timetable before entry. <img src=x onerror="alert(1)"> ' + "The dated evidence must support each condition before any execution is considered. ".repeat(5) }, undefined);
  const close = normalizeDecision({ ...seed("synthetic-close", "CCC"), action: "market_watch", orderIntent: undefined,
    entryMin: undefined, entryMax: undefined, marketWatch: { kind: "close_below", levels: [66, 61], eventUntil: "2027-02-16", currency: "USD", adjustment: "splits", deliveryPolicy: "next_regular_close" } }, undefined);
  const option = normalizeDecision({ ...seed("synthetic-option", "DDD"), structure: "Synthetic call", legs: [{ action: "buy", right: "call", strike: 78, price: 2 }], expiry: "2027-02-19",
    orderIntent: { kind: "limit", side: "buy", price: 2, currency: "USD", unit: "option_premium_unit", validUntil: "2027-02-16", state: "open" } }, undefined);
  return [first, agreed, gated, close, option];
}
export function inputs(mode = "active") {
  const ideas = decisions(), plans = projectPriceWatch(ideas, { AAA: quote }, clock, mode);
  const acct = { asOf: "20270209", source: "flex_eod", markAsOf: "20270209", markBasis: "statement_mark", cashPct: 55, investedPct: 45,
    holdings: [{ symbol: "AAA", currency: "USD", weightPct: 30 }, { symbol: "MISSING", currency: "EUR", weightPct: null, weightUnavailable: "Synthetic FX unavailable." }],
    restingOrders: { coverage: "complete", current: false, source: "ibkr_last_live", asOf: "2027-02-08T15:10:00Z", note: "Synthetic dated reading.",
      orders: ["BUY", "SELL"].map(side => ({ symbol: "AAA", secType: "STK", currency: "USD", exchange: "SMART", side, quantity: 4,
        orderType: "LMT", limit: side === "BUY" ? 69 : 82, stop: null, timeInForce: "GTD", goodTill: "20270216 16:00:00 US/Eastern", status: "Submitted", filledQuantity: null })) } };
  const latest = plans.filter(p => !p.decision.marketWatch).map(p => ({ decision: p.decision, entry: { fillBy: p.decision.fillBy, observedOn: p.decision.symbol === "AAA" ? quote.lastTradeAt : undefined, status: "traded" }, horizon: { ended: false } }));
  const changes = { openIdeas: { ideas: latest }, priceWatch: { plans, asOf: new Date(clock).toISOString(), integrity: [] },
    ownerMode: { mode, until: "2027-02-16", timeZone: "Europe/Berlin", expired: null, note: { createdAt: "2027-02-10T12:00:00Z", file: "private-test-file.md", body: "Private synthetic text is not a dashboard field." } } };
  return { acct, changes };
}
