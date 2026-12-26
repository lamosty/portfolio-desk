import { expect, test } from "bun:test";
import { reconcileBandLedger, type BandLedger, type BandLedgerEntry, type BandTrade } from "../src/calc/btc-band-rule";

const entry = (): BandLedgerEntry => ({
  fitSunday: "2026-10-25", noticeAt: "2026-10-28T07:00:00Z", action: { kind: "buyback", percentile: 25, fraction: .25 },
  sliceBase: 200, products: [{ symbol: "FICX", currency: "EUR", conId: 1, name: "Fictional fund", listing: "Fictional exchange", units: 20, valueBase: 200 }],
  tradingDates: ["2026-10-28", "2026-10-29", "2026-10-30", "2026-11-02", "2026-11-03"],
  scheduledByWeek: [{ week: "2026-10-26", through: "2026-11-01", amountBase: 100 }, { week: "2026-11-02", through: "2026-11-08", amountBase: 100 }],
  delivery: "sent", status: "pending", appliedBase: 0,
});
const ledger = (): BandLedger => ({ version: 1, startsOn: "2026-10-01", baseCurrency: "EUR", saleCashBase: 1000, entries: [entry()] });
const buyback: BandTrade = { id: "extra", date: "2026-10-28", symbol: "FICX", currency: "EUR", conId: 1, side: "BUY", valueBase: 150 };
const ordinary: BandTrade = { ...buyback, id: "normal", date: "2026-10-26", valueBase: 100 };

test("a late-week buyback stays pending until executions cover the first scheduled week", () => {
  const narrow = reconcileBandLedger(ledger(), [buyback], "2026-11-03", "2026-10-28");
  expect(narrow.entries[0]!.status).toBe("pending");
  expect(narrow.entries[0]!.appliedBase).toBe(0);
  expect(narrow.saleCashBase).toBe(1000);
  const full = reconcileBandLedger(ledger(), [ordinary, buyback], "2026-11-03", "2026-10-26");
  const recovered = reconcileBandLedger(narrow, [ordinary, buyback], "2026-11-03", "2026-10-26");
  expect(recovered).toEqual(full);
  expect(recovered.saleCashBase).toBe(850);
  expect(recovered.entries[0]!.status).toBe("matched");
  expect(reconcileBandLedger(recovered, [ordinary, buyback], "2026-11-03", "2026-10-26")).toEqual(recovered);
});

test("narrower later evidence preserves partial allocations until a full report can settle them", () => {
  const partial = reconcileBandLedger(ledger(), [ordinary, buyback], "2026-10-30", "2026-10-26");
  expect(partial.entries[0]!.status).toBe("pending");
  expect(partial.saleCashBase).toBe(850);
  const narrow = reconcileBandLedger(partial, [buyback], "2026-11-03", "2026-10-28");
  expect(narrow).toEqual(partial);
  const settled = reconcileBandLedger(narrow, [ordinary, buyback], "2026-11-03", "2026-10-26");
  expect(settled.saleCashBase).toBe(850);
  expect(settled.entries[0]!.status).toBe("matched");
});

test("a fully covered empty buyback can lapse while sales still need only their notice window", () => {
  const narrow = reconcileBandLedger(ledger(), [], "2026-11-03", "2026-10-28");
  expect(narrow.entries[0]!.status).toBe("pending");
  expect(reconcileBandLedger(narrow, [], "2026-11-03", "2026-10-26").entries[0]!.status).toBe("lapsed");
  const sale = ledger(); sale.entries[0]!.action = { kind: "sale", percentile: 75, fraction: .05 };
  const reconciled = reconcileBandLedger(sale, [{ ...buyback, side: "SELL" }], "2026-11-03", "2026-10-28");
  expect(reconciled.saleCashBase).toBe(1150);
  expect(reconciled.entries[0]!.status).toBe("matched");
});
