import { useScoringConfig } from "./fixtures/scoring-settings";
import { useTimeZone } from "./fixtures/time-zone";
useTimeZone("Europe/Berlin");
import "./fixtures/scoring-config";
import { expect, test } from "bun:test";
import { grade } from "../src/grade";
import type { Idea } from "../src/store";
import { wildBudget, wildMonth, wildPremium, wildScoreboard, wildTickets, wildTicketMonth } from "../src/wild";

const cfg = { monthlyUsd: 900, ownerUsd: 250, deskUsd: 650, maxTicketUsd: 170 };
const idea = (id: string, extra: Partial<Idea> = {}): Idea => ({ id, symbol: "SYN", source: "interactive", bucket: "wild", action: "long_call", direction: "long", horizonDays: 30, createdAt: "2026-09-01T12:00:00Z", thesis: "Synthetic wild option ticket.", entryDate: "2026-09-01", entryPrice: 100, contracts: 2, expiry: "2026-09-18", legs: [{ action: "buy", right: "call", strike: 110, price: 1 }], ...extra });
const bars = [{ date: "2026-09-01", close: 100 }, { date: "2026-09-18", close: 115 }, { date: "2026-09-21", close: 90 }];

test("wild accepts bought calls and puts, and rejects shares, shorts, spreads and empty premiums", () => {
  expect(wildPremium(idea("call"))).toBe(200);
  expect(wildPremium(idea("put", { action: "long_put", contracts: 3, legs: [{ action: "buy", right: "put", strike: 80, price: 2 }] }))).toBe(600);
  for (const extra of [{ legs: undefined }, { action: "short_put", legs: [{ action: "sell", right: "put", strike: 80, price: 1 }] }, { action: "call_debit_spread" }, { contracts: 1.5 }, { expiry: "2026-02-30" }, { legs: [{ action: "buy", right: "call", strike: 110, price: 0 }] }, { legs: [...idea("one").legs!, ...idea("two").legs!] }] as Partial<Idea>[])
    expect(() => wildPremium(idea("invalid", extra))).toThrow("requires one bought long call or long put");
});

test("monthly spend partitions owner and every other origin, respects Berlin rollover, and needs no NAV", () => {
  expect(wildMonth("2026-09-30T22:30:00Z")).toBe("2026-10");
  const picks = [idea("owner", { origin: " Owner " }), idea("poster", { origin: "x:@synthetic" }), idea("old", { createdAt: "2026-08-01T12:00:00Z" })];
  expect(wildBudget(picks, cfg, "2026-09-20T12:00:00Z")).toEqual({ month: "2026-09", enabled: true, monthlyUsd: 900, owner: { budgetUsd: 250, spentUsd: 200, leftUsd: 50 }, desk: { budgetUsd: 650, spentUsd: 200, leftUsd: 450 } });
  expect(wildBudget(picks, cfg, "2026-10-01T12:00:00Z").owner.spentUsd).toBe(0);
});

test("a ticket logged after the close or on a weekend counts in the month of the next US session", () => {
  expect(wildTicketMonth("2026-10-30T19:00:00Z")).toBe("2026-10"); // Friday 15:00 New York, in session
  expect(wildTicketMonth("2026-10-30T23:09:16Z")).toBe("2026-11"); // after Friday's close; Monday is 2 November
  expect(wildTicketMonth("2026-10-31T10:00:00Z")).toBe("2026-11"); // Saturday
  const friday = [idea("friday", { createdAt: "2026-10-30T23:09:16Z" })];
  expect(wildBudget(friday, cfg, "2026-10-30T19:00:00Z")).toMatchObject({ month: "2026-10", desk: { spentUsd: 0 } });
  expect(wildBudget(friday, cfg, "2026-10-30T23:30:00Z")).toMatchObject({ month: "2026-11", desk: { spentUsd: 200 } });
});

test("conditional reference legs spend nothing, priced activation spends once, and research amendments add nothing", () => {
  const root = idea("root", { pendingEntry: true, entryMax: 100 }), priced = idea("priced", { amends: "root", rootId: "root", createdAt: "2026-10-01T12:00:00Z" });
  const later = idea("later", { amends: "priced", rootId: "root", contracts: 100 });
  expect(wildTickets([root])).toEqual([]);
  expect(wildTickets([root, priced, later])).toEqual([priced]);
  expect(wildBudget([root, priced, later], cfg, "2026-10-10T12:00:00Z").desk.spentUsd).toBe(200);
});

test("wild grades the expiry close by intrinsic value and contract count, not later prices", () => {
  const call = idea("call", { origin: "owner", ownerFill: { state: "seen", checkedAt: "2026-09-20T12:00:00Z" } }), put = idea("put", { action: "long_put", direction: "short", legs: [{ action: "buy", right: "put", strike: 120, price: 2 }], contracts: 1 });
  const grades = [grade(call, () => bars), grade(put, () => bars)];
  expect(grades[0]!.option).toMatchObject({ returnOnRiskPct: 400, settledOn: "2026-09-18", premiumUsd: 200, payoffUsd: 1000 });
  expect(grades[1]!.option).toMatchObject({ premiumUsd: 200, payoffUsd: 500 });
  const board = wildScoreboard([call, put], grades, cfg, "2026-09-20T12:00:00Z");
  expect(board.owner).toMatchObject({ tickets: 1, graded: 1, hitRatePct: 100, totalPremiumUsd: 200, totalPayoffUsd: 1000, payoffMultiple: 5, bestMultiple: 5 });
  expect(board.desk).toMatchObject({ tickets: 1, graded: 1, totalPremiumUsd: 200, totalPayoffUsd: 500, bestMultiple: 2.5 });
});

test("wild keeps open and unavailable tickets but excludes their returns, model prices and breakeven hits", () => {
  const open = idea("open", { expiry: "2026-10-16" }), model = idea("model", { legs: [{ ...idea("leg").legs![0]!, priceSource: "model" }] });
  const missing = idea("missing", { expiry: "2026-09-17" });
  const even = idea("even", { legs: [{ ...idea("leg").legs![0]!, price: 5 }] });
  const loss = idea("loss", { legs: [{ ...idea("leg").legs![0]!, strike: 150 }] });
  const picks = [open, model, missing, even, loss], grades = picks.map(i => grade(i, () => bars));
  expect(grades[2]!.ungraded).toContain("expiry date");
  const row = wildScoreboard(picks, grades, cfg, "2026-09-20T12:00:00Z").desk;
  expect(row).toMatchObject({ tickets: 5, graded: 2, hitRatePct: 0, totalPremiumUsd: 1200, totalPayoffUsd: 1000, bestMultiple: 1 });
});

useScoringConfig();
