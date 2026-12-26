import { expect, test } from "bun:test";
import { nextWildWeek, wildCandidate, wildExpiry, ticketColumns } from "../src/calc/wild-list";
import { reportMoves } from "../src/calc/report-moves";
import { probAbove } from "../src/calc/options";
import { sessionInstant } from "../src/price-watch-model";
import { wildPremium } from "../src/wild";
import type { OptionRow } from "../src/data/marketdata";

const at = "2026-10-30T20:30:00Z";
const history = { ...reportMoves([], [], [], "2026-10-30"), n: 8, meanAbsPct: 15, up: { n: 4, medianPct: 20, p75Pct: 30, reached: [] }, down: { n: 4, medianPct: 20, p75Pct: 30, reached: [] },
  reactions: [.30, -.30, .20, -.20, .10, -.10, .05, -.05].map(move => ({ date: "2026-01-01", from: "2026-01-01", through: "2026-01-02", acceptedAt: "2026-01-01T21:00:00Z", move })) };
const rows = (): OptionRow[] => ["2026-11-06", "2026-11-13"].flatMap(expiration => (["call", "put"] as const).flatMap(side => [70, 75, 80, 85, 90, 100, 110, 115, 120, 125, 130].map(strike => ({ optionSymbol: `SYN-${expiration}-${side}-${strike}`, expiration, dte: 7, side, strike, iv: .5, bid: .8, ask: 1, underlyingPrice: 100, updated: at, multiplier: 100 as const, multiplierSource: "standard_contract_filter" as const }))));
const object = (row: ReturnType<typeof wildCandidate>["tickets"][number]) => Object.fromEntries(ticketColumns.map((name, i) => [name, row[i]]));

test("next Monday–Friday and earliest expiry strictly after report, within ten sessions", () => {
  expect(nextWildWeek("2026-10-30")).toEqual({ from: "2026-11-02", to: "2026-11-06" });
  expect(nextWildWeek("2026-11-02").from).toBe("2026-11-09");
  expect(wildExpiry("2026-11-04", ["2026-11-04", "2026-11-13", "2026-11-06"])).toBe("2026-11-06");
  expect(wildExpiry("2026-11-04", ["2026-12-18"])).toBeUndefined();
});
test("both sides, ask, gross directional multiples, history value and bet-card odds use one consistent chain", () => {
  const card = wildCandidate(rows(), "2026-11-04", history, at, .04);
  expect(card.tickets).toHaveLength(8); expect(card.expiration).toBe("2026-11-06");
  expect(ticketColumns).not.toContain("topPrice"); expect(ticketColumns).not.toContain("historyFlag");
  const call = object(card.tickets[0]!), put = object(card.tickets[4]!);
  expect(call).toMatchObject({ side: "call", targetOtmPct: 10, strike: 110, actualOtmPct: 10, ask: 1, medianPayoffMultiple: 10, p75PayoffMultiple: 20, historyValue: 3.75, historyValueToAsk: 3.75, historyN: 8 });
  expect(put).toMatchObject({ side: "put", strike: 90, historyValue: 3.75, historyValueToAsk: 3.75 });
  const years = (sessionInstant("2026-11-06", 960) - Date.parse(at)) / (365.25 * 864e5);
  expect(call.beyondStrikePct as number).toBeCloseTo(100 * probAbove(100, 110, years, .04, .5), 3);
  expect(card.impliedMovePct).toBe(1.8);
});
test("nearest strikes retain actual distance; missing IV, stale and crossed quotes stay explicit", () => {
  const sparse = rows().filter(r => r.strike !== 110).map(r => ({ ...r, iv: undefined }));
  const card = wildCandidate(sparse, "2026-11-04", history, at, .04);
  expect(object(card.tickets[0]!)).toMatchObject({ strike: 115, actualOtmPct: 15, beyondStrikePct: null });
  const bad = wildCandidate(rows().map(r => ({ ...r, bid: 2, ask: 1 })), "2026-11-04", history, at, .04);
  expect(object(bad.tickets[0]!)).toMatchObject({ ask: null, medianPayoffMultiple: null, historyValueToAsk: null });
  const stale = wildCandidate(rows().map(r => ({ ...r, updated: "2026-10-01T20:00:00Z" })), "2026-11-04", history, at, .04);
  expect(object(stale.tickets[0]!).ask).toBeNull();
});
test("thin history withholds fixed-rule value; inconsistent chain units fail rather than infer split factors", () => {
  const card = wildCandidate(rows(), "2026-11-04", { ...history, reactions: history.reactions.slice(1), n: 7 }, at, .04);
  expect(object(card.tickets[0]!)).toMatchObject({ historyValue: null, historyValueToAsk: null, historyN: 7 });
  expect(() => wildCandidate(rows(), "2026-11-04", history, at, .04, [{ date: "2026-10-30", close: 25 }])).toThrow("chain/close basis");
  expect(() => wildCandidate(rows().map((r, i) => ({ ...r, underlyingPrice: i % 2 ? 400 : 100 })), "2026-11-04", history, at, .04)).toThrow("inconsistent chain spot");
});

test("Friday evening tickets log the displayed dated ask and count calendar days from Monday", () => {
  const quoteAt = "2026-10-30T20:00:00Z";
  const card = wildCandidate(rows().map(r => ({ ...r, ask: 1.234567, updated: quoteAt })), "2026-11-04", history, at, .04, [], 170);
  expect(card.forLogIdea).toEqual({ bucket: "wild", expiry: "2026-11-06", contracts: 1, horizonDays: 4 });
  expect(card.loggingUnavailableReason).toBeUndefined();
  expect(ticketColumns).not.toContain("forLogIdea");
  expect(ticketColumns).not.toContain("loggingUnavailableReason");
  for (const ticket of card.tickets) {
    const shown = object(ticket), side: "call" | "put" = shown.side === "call" ? "call" : "put";
    const record = { ...card.forLogIdea, action: side === "call" ? "long_call" : "long_put",
      legs: [{ action: "buy" as const, right: side, strike: shown.strike as number, price: shown.ask as number }] };
    expect(shown.priceBasis).toEqual({ quotedAt: quoteAt, basis: "dated ask; not live" });
    expect(wildPremium(JSON.parse(JSON.stringify(record)))).toBe(shown.costPerContractUsd as number);
    expect(wildPremium({ ...record, contracts: 2 })).toBeCloseTo(2 * (shown.costPerContractUsd as number), 6);
  }
});

test("missing, invalid, crossed, stale and undated asks have no logging price basis", () => {
  for (const change of [{ ask: undefined }, { ask: 0 }, { ask: -1 }, { ask: NaN }, { ask: Infinity }, { bid: 2, ask: 1 }, { updated: "2026-10-01T20:00:00Z" }, { updated: undefined }]) {
    const card = wildCandidate(rows().map(r => ({ ...r, ...change })), "2026-11-04", history, at, .04, [], 170);
    for (const ticket of card.tickets) expect(object(ticket)).toMatchObject({ ask: null, priceBasis: null, costPerContractUsd: null, maxContractsWithinCap: 0, overCap: false });
  }
});

test("each ticket retains its own quote timestamp rather than the chain's newest timestamp", () => {
  const earlier = "2026-10-30T19:59:00Z";
  const card = wildCandidate(rows().map(r => ({ ...r, updated: r.strike === 110 ? earlier : at })), "2026-11-04", history, at, .04, [], 170);
  expect(card.quoteNewest).toBe(at);
  expect(object(card.tickets[0]!)).toMatchObject({ priceBasis: { quotedAt: earlier } });
});

test("ticket cap counts whole standard contracts, including exact-cap and over-cap tickets", () => {
  for (const [ask, cap, maxContracts, overCap] of [[.85, 170, 2, false], [1.7, 170, 1, false], [1.71, 170, 0, true], [1, 0, 0, true]] as const) {
    const card = wildCandidate(rows().map(r => ({ ...r, ask })), "2026-11-04", history, at, .04, [], cap);
    expect(object(card.tickets[0]!)).toMatchObject({ costPerContractUsd: ask * 100, maxContractsWithinCap: maxContracts, overCap });
  }
});

test("entry calendar observes regular sessions, holidays and early closes", () => {
  for (const [listAt, reportDate, expiry, days] of [
    ["2026-10-30T19:00:00Z", "2026-11-04", "2026-11-06", 7],
    ["2026-10-30T20:00:00Z", "2026-11-04", "2026-11-06", 4],
    ["2026-11-25T21:30:00Z", "2026-11-25", "2026-11-27", 0],
    ["2026-11-27T18:30:00Z", "2026-12-01", "2026-12-04", 4],
  ] as const) {
    const chain = rows().map(r => ({ ...r, expiration: expiry, updated: listAt }));
    const card = wildCandidate(chain, reportDate, history, listAt, .04, [], 170);
    // A same-day expiry cannot satisfy log_idea's positive calendar-day horizon.
    if (!days) {
      expect(card.forLogIdea).toBeNull();
      expect(card.loggingUnavailableReason).toBe("No supported entry session before expiry.");
    } else expect(card.forLogIdea).toMatchObject({ horizonDays: days });
  }
});
