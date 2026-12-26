import { expect, test } from "bun:test";
import { marketDataUsage, validMarketDataJob, type LedgerRow, type MarketDataJob, type ProviderRow } from "../src/data/marketdata-usage";

const now = Date.parse("2026-10-16T14:00:00Z");
const at = (ago: number) => new Date(now - ago).toISOString();
const job = (name: string, n = 1): MarketDataJob => ({ source: "runner", job: name, runId: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}` });

test("overlapping jobs use charged requests, deduplicate mirrors and keep old/legacy usage unclassified", () => {
  const desk: LedgerRow[] = [
    { at: at(1000), id: "a", reserved: 1, attribution: job("morning") },
    { at: at(900), id: "b", reserved: 1, attribution: job("research") },
    { at: at(800), id: "b", consumed: 5, attribution: job("research") },
    { at: at(700), id: "a", consumed: 2, attribution: job("morning") },
    { at: at(600), consumed: 3 },
    { at: at(500), id: "c", consumed: 0, attribution: job("morning", 2) },
    { at: at(400), id: "d", consumed: 4, purpose: "outage-bars", providerDay: at(-5000) },
  ];
  const shared: ProviderRow[] = [
    { observedAt: at(799), deskRequestId: "b", consumed: 5 },
    { observedAt: at(699), deskRequestId: "a", consumed: 2 },
    { observedAt: at(698), deskRequestId: "a", consumed: 2 },
    { observedAt: at(599), consumed: 7 },
    { observedAt: at(399), deskRequestId: "d", consumed: 4 },
  ];
  const u = marketDataUsage(desk, shared, now);
  expect(u).toMatchObject({ consumedCredits: 21, deskConsumedCredits: 14, sharedOnlyConsumedCredits: 7, unclassifiedConsumedCredits: 14, outsideEnforcementConsumedCredits: 4, unknownDebitRequests: 0, inFlightReservedCredits: 0, staleReservedCredits: 0 });
  expect(u.byJob.find(g => g.job === "morning")).toMatchObject({ consumedCredits: 2 });
  expect(u.byJob.find(g => g.job === "research")).toMatchObject({ consumedCredits: 5 });
  expect(u.coverage).toMatchObject({ mirroredDeskObservations: 3, duplicateMirrors: 1 });
});

test("unknown debits, stale reservations and in-flight credit amounts never masquerade as charged credits", () => {
  const u = marketDataUsage([
    { at: at(300000), id: "failed", reserved: 1, attribution: job("research") },
    { at: at(290000), id: "failed", consumed: null, attribution: job("research") },
    { at: at(120000), id: "stale", reserved: 3 },
    { at: at(119999), id: "flying", reserved: 2, attribution: job("morning") },
    { at: at(20), id: "negative", consumed: -1 },
  ], [{ observedAt: at(100), consumed: null, remaining: 7000 }], now);
  expect(u).toMatchObject({ consumedCredits: 0, unknownDebitRequests: 3, staleReservedCredits: 3, inFlightReservedCredits: 2, warning: false });
  expect(u.byJob.find(g => g.job === "research")).toMatchObject({ unknownDebitRequests: 1, staleReservedCredits: 0 });
});

test("mirror recovers a missing charged header but does not allocate legacy balance movements", () => {
  const u = marketDataUsage([
    { at: at(1000), id: "recover", consumed: null, attribution: job("morning") },
    { at: at(3000), id: "lost", reserved: 1, attribution: job("research") },
  ], [
    { observedAt: at(990), deskRequestId: "recover", consumed: 4 },
    { observedAt: at(2900), deskRequestId: "lost", consumed: 2 },
    { observedAt: at(2000), consumed: 1, remaining: 8000, resetsAt: at(-60000) },
    { observedAt: at(100), remaining: 7000, resetsAt: at(-50000) },
  ], now);
  expect(u).toMatchObject({ consumedCredits: 7, unclassifiedConsumedCredits: 1, unknownDebitRequests: 1, staleReservedCredits: 0 });
  expect(u.byJob.find(g => g.job === "research")).toMatchObject({ consumedCredits: 2, deskConsumedCredits: 2 });
});

test("rolling inclusive cutoff uses settlement time, independent of provider reset or mirror timestamp", () => {
  const u = marketDataUsage([
    { at: at(86400001), id: "old", consumed: 100 },
    { at: at(86400000), id: "edge", consumed: 3, reset: at(3600000) },
    { at: at(5000), consumed: 4, reset: at(-1000) },
    { at: at(-1), consumed: 500 },
    { at: at(90000000), id: "old-reservation", reserved: 9 },
  ], [
    { observedAt: at(86400000), deskRequestId: "old", consumed: 100 },
    { observedAt: at(0), consumed: 2, resetsAt: at(3600000) },
    { observedAt: at(-1), consumed: 1000 },
  ], now);
  expect(u.consumedCredits).toBe(9);
  expect(u.staleReservedCredits).toBe(0);
  expect(u.from).toBe("2026-10-15T14:00:00.000Z");
  expect(u.through).toBe("2026-10-16T14:00:00.000Z");
});

test("warning is strictly above 7,500 known charged credits, not reservation estimates", () => {
  const desk = [{ at: at(100), consumed: 7500 }, { at: at(120000), id: "stale", reserved: 99 }];
  expect(marketDataUsage(desk, [], now).warning).toBe(false);
  expect(marketDataUsage([...desk, { at: at(1), consumed: 1 }], [], now).warning).toBe(true);
  expect(marketDataUsage([], [], now)).toMatchObject({ consumedCredits: 0, byJob: [], warning: false });
});

test("job labels are bounded and cannot be inferred from arbitrary caller fields", () => {
  expect(validMarketDataJob(job("personas/options"))).toBe(true);
  for (const value of [{ ...job("morning"), source: "native" }, job("../morning"), job("x".repeat(81)), { ...job("morning"), runId: "guessed" }, null]) expect(validMarketDataJob(value)).toBe(false);
  const u = marketDataUsage([{ at: at(1), consumed: 2, attribution: { ...job("morning"), source: "native" } as any }], [], now);
  expect(u.unclassifiedConsumedCredits).toBe(2);
});
