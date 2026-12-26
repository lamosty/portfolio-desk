import { expect, test } from "bun:test";
import { ideaCallCheck, ideaNeedsCheck, type Idea } from "../src/store";

const idea: Idea = { id: "synthetic-call", createdAt: "2026-10-22T10:00:00Z", source: "interactive", symbol: "SYN", action: "buy", direction: "long", horizonDays: 30, thesis: "Synthetic call." };
const fields = { check: "2026-10-22-07-00--synthetic-check.md", review: "2026-10-22-08-00--synthetic-review.md", verdict: "agree" as const };

test("only desk trade calls require checking, including options and unrecognised trade structures", () => {
  for (const action of ["buy", "add", "sell", "trim", "short_put", "covered_call", "buy put", "sell put", "call_debit_spread", "synthetic strategy"])
    expect(ideaNeedsCheck({ ...idea, action })).toBe(true);
  for (const action of ["hold", "hold shares", "watch", "watch-list", "wait", "wait for results", "skip", "avoid", "dont_buy", "don't buy shares", "do not buy", "dont-buy", "dont_buy_shares", "don’t buy shares"])
    expect(ideaNeedsCheck({ ...idea, action, deskView: "act" })).toBe(false);
  for (const deskView of ["skip", "wait"] as const) expect(ideaNeedsCheck({ ...idea, deskView })).toBe(false);
  expect(ideaNeedsCheck({ ...idea, action: "long_call", bucket: "wild", deskView: "act" })).toBe(false);
  expect(ideaNeedsCheck({ ...idea, origin: "owner", action: "keep shares", deskView: "act" })).toBe(false);
  expect(ideaNeedsCheck({ ...idea, origin: "x:@synthetic" })).toBe(false);
  expect(ideaNeedsCheck({ ...idea, origin: "owner" })).toBe(false);
  expect(ideaNeedsCheck({ ...idea, origin: "x:@synthetic", deskView: "act" })).toBe(true);
  expect(ideaNeedsCheck({ ...idea, origin: " Desk " })).toBe(true);
});

test("a family uses its latest evidence-bearing amendment as a unit and ignores unrelated calls", () => {
  const findNote = (file: string) => ({ createdAt: file === fields.check ? "2026-10-22T07:00:00Z" : "2026-10-22T08:00:00Z", symbols: ["SYN"] });
  const checked = { ...idea, ...fields, id: "checked", amends: idea.id, rootId: idea.id };
  const later = { ...idea, id: "later", amends: checked.id, rootId: idea.id };
  expect(ideaCallCheck(later, [idea, checked, later], findNote).state).toBe("checked");
  expect(ideaCallCheck(idea, [idea, { ...checked, rootId: "unrelated" }], findNote).state).toBe("not_checked");
  expect(ideaCallCheck(later, [idea, checked, { ...later, review: fields.review }], findNote).state).toBe("not_checked");
  expect(ideaCallCheck(later, [idea, checked, { ...later, ...fields, verdict: "disagree" }], findNote).state).toBe("disagrees");
  expect(ideaCallCheck({ ...later, symbol: "OTHER" }, [idea, checked, later], findNote).state).toBe("not_checked");
});
