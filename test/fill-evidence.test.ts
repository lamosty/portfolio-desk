import "./fixtures/scoring-config";
import { expect, test } from "bun:test";
import { freshHoldingSet, reconcileOwnerFill } from "../src/fill-evidence";
import { grade } from "../src/grade";
import { wildBudget } from "../src/wild";
import type { Idea } from "../src/store";
import type { LiveSnapshot } from "../src/data/ibkr";
import type { Trade } from "../src/mirror";
const idea: Idea = { id: "fictional", createdAt: "2026-11-10T12:00:00Z", source: "interactive", symbol: "FICT", origin: "owner", action: "buy", direction: "long", horizonDays: 30, thesis: "Fictional" };
const fill: Trade = { date: "2026-11-10", underlying: "FICT", symbol: "FICT", side: "BUY", assetClass: "STK", realizedBase: 0, quantity: 3, price: 10, currency: "USD" };
test("owner fill seen is a directional date-window candidate; missing coverage never means not seen", () => {
  expect(reconcileOwnerFill(idea, { trades: [fill], coveredUntil: "" }).state).toBe("seen");
  expect(reconcileOwnerFill(idea, { trades: [], coveredFrom: "2026-11-01", coveredUntil: "2026-11-16" }).state).toBe("not-seen");
  for (const evidence of [{ trades: [], coveredUntil: "" }, { trades: [], coveredFrom: "2026-11-10", coveredUntil: "2026-11-16" }, { trades: [fill], coveredUntil: "2026-11-16", ambiguous: true }]) expect(reconcileOwnerFill(idea, evidence).state).toBe("unknown");
  expect(reconcileOwnerFill({ ...idea, action: "sell", direction: "short" }, { trades: [fill], coveredUntil: "2026-11-16", coveredFrom: "2026-11-01" }).state).toBe("not-seen");
});
test("owner paper buys and sells are excluded before any return is computed", () => {
  for (const state of [undefined, "unknown", "not-seen"] as const) {
    const g = grade({ ...idea, ...(state ? { ownerFill: { state, checkedAt: idea.createdAt } } : {}) }, () => { throw new Error("must not read bars"); }, undefined, { ownerFillRequired: true });
    expect(g.ungraded).toContain("fill"); expect(g.nowPct).toBeUndefined();
  }
  // Views outside the score keep the price path; a stored log-time fill state goes stale.
  expect(() => grade({ ...idea, ownerFill: { state: "unknown", checkedAt: idea.createdAt } }, () => { throw new Error("reads bars"); })).toThrow("reads bars");
});
test("wild spend uses exact option execution premium instead of the logged reservation", () => {
  const ticket: Idea = { ...idea, bucket: "wild", action: "long_call", contracts: 2, expiry: "2026-11-20", legs: [{ action: "buy", right: "call", strike: 10, price: 1 }] };
  const ownerFill = reconcileOwnerFill(ticket, { trades: [{ ...fill, symbol: "FICT261120C00010000", assetClass: "OPT", price: 0.6, quantity: 1, multiplier: 100 }], coveredUntil: "2026-11-16" });
  expect(ownerFill).toMatchObject({ state: "seen", premiumUsd: 60 });
  expect(wildBudget([{ ...ticket, ownerFill }], { monthlyUsd: 500, ownerUsd: 250, deskUsd: 250, maxTicketUsd: 200 }, idea.createdAt).owner.spentUsd).toBe(60);
});
test("only a fresh scoped complete account snapshot may disarm a sold holding", () => {
  const r = { account: "fictional-account", fetchedAt: "2026-12-03T15:00:00Z", positions: [{ symbol: "FICT", quantity: 0 }, { symbol: "HELD", quantity: 1 }] } as LiveSnapshot;
  const now = Date.parse(r.fetchedAt);
  expect([...freshHoldingSet(r, r.account, now)!]).toEqual(["HELD"]);
  expect(freshHoldingSet(r, "other-fictional", now)).toBeUndefined();
  expect(freshHoldingSet(r, r.account, now + 600001)).toBeUndefined();
  expect(freshHoldingSet(r, r.account, now - 1)).toBeUndefined();
  expect(freshHoldingSet({ ...r, fetchedAt: "invalid" }, r.account, now)).toBeUndefined();
});
