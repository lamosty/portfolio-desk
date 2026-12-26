import { expect, test } from "bun:test";
import { resolveIdeaFamilies, resolveOperativePlan, type Idea } from "../src/store";

const today = "2027-04-09";
const idea = (id: string, patch: Partial<Idea> = {}): Idea => ({ id, symbol: "SYNTH", createdAt: "2027-04-08T15:00:00Z",
  source: "interactive", origin: "desk", action: "buy", direction: "long", horizonDays: 30, thesis: "Synthetic business test.", ...patch });
const selected = (ideas: Idea[], bought = new Set<string>()) => resolveOperativePlan("SYNTH", resolveIdeaFamilies(ideas).values(), today, bought)?.id;

test("owner families outrank later desk research; the newest wins within equal authority", () => {
  const owner = idea("owner-plan", { origin: "owner" });
  const desk = idea("desk-plan", { createdAt: "2027-04-08T16:00:00Z" });
  expect(selected([owner, desk])).toBe(owner.id);
  expect(selected([idea("earlier"), desk])).toBe(desk.id);
  expect(selected([owner, idea("later-owner", { origin: "owner", createdAt: desk.createdAt })])).toBe("later-owner");
});

test("outside posts require owner action even when the desk marked them act", () => {
  const post = idea("post", { origin: "x:@synthetic", deskView: "act" });
  const desk = idea("desk", { createdAt: "2027-04-08T16:00:00Z" });
  expect(selected([post])).toBeUndefined();
  expect(selected([post, desk])).toBe(desk.id);
  expect(selected([post, desk], new Set([post.id]))).toBe(post.id);
  const amendment = idea("owner-amendment", { origin: "owner", amends: post.id, createdAt: "2027-04-08T15:30:00Z" });
  expect(selected([post, amendment, desk])).toBe(amendment.id);
});

test("authority is inherited through amendments but closed and expired families cannot return", () => {
  const owner = idea("owner", { origin: "owner" }), desk = idea("desk");
  const amendment = idea("amendment", { amends: owner.id, createdAt: "2027-04-08T16:00:00Z" });
  expect(selected([owner, amendment, desk])).toBe(amendment.id);
  const cancelled = idea("cancel", { amends: amendment.id, action: "cancelled", createdAt: "2027-04-08T17:00:00Z" });
  const reopen = idea("reopen", { origin: "owner", amends: cancelled.id, createdAt: "2027-04-08T18:00:00Z" });
  expect(selected([owner, amendment, cancelled, reopen, desk])).toBe(desk.id);
  expect(selected([idea("expired", { origin: "owner", createdAt: "2027-02-01T15:00:00Z" }), desk])).toBe(desk.id);
  expect(selected([idea("filled-window", { origin: "owner", entryMax: 90, fillBy: "2027-04-08" }), desk])).toBe(desk.id);
});

test("carried sales remain operative while options, skipped and waiting research cannot replace them", () => {
  const sale = idea("sale", { action: "sell", direction: "short" });
  for (const patch of [
    { deskView: "skip" as const }, { deskView: "wait" as const },
    { legs: [{ action: "buy" as const, right: "call" as const, strike: 100, price: 2 }] },
  ]) expect(selected([sale, idea("unrelated", { createdAt: "2027-04-08T16:00:00Z", ...patch })])).toBe(sale.id);
});

test("a bought choice grants authority to purchases, never to sales or later sale amendments", () => {
  const desk = idea("desk", { createdAt: "2027-04-08T17:00:00Z" });
  for (const action of ["buy", "add"]) {
    const post = idea("post", { origin: "x:@synthetic", action });
    expect(selected([post, desk], new Set([post.id]))).toBe(post.id);
  }
  for (const action of ["sell", "trim", "exit", "reduce", "cut"]) {
    const post = idea("post", { origin: "x:@synthetic", action });
    expect(selected([post, desk], new Set([post.id]))).toBe(desk.id);
    const purchase = idea("purchase", { origin: "x:@synthetic" });
    const sale = idea("sale", { origin: "x:@synthetic", action, amends: purchase.id, createdAt: "2027-04-08T16:00:00Z" });
    expect(selected([purchase, sale, desk], new Set([purchase.id]))).toBe(desk.id);
  }
});

test("changing symbol starts authority again without displacing the new symbol's owner plan", () => {
  const owner = idea("owner", { origin: "owner" });
  const other = idea("other-owner", { symbol: "OTHER", origin: "owner" });
  const changed = idea("changed", { amends: owner.id, symbol: "OTHER", createdAt: "2027-04-08T16:00:00Z" });
  expect(resolveOperativePlan("OTHER", resolveIdeaFamilies([owner, other, changed]).values(), today)?.id).toBe(other.id);
  expect(resolveOperativePlan("OTHER", resolveIdeaFamilies([owner, changed]).values(), today)?.id).toBe(changed.id);
  const returned = idea("returned", { amends: changed.id, createdAt: "2027-04-08T17:00:00Z" });
  const actual = idea("actual-owner", { origin: "owner" });
  expect(selected([owner, changed, returned, actual])).toBe(actual.id);
  const accepted = idea("accepted", { amends: changed.id, symbol: "OTHER", origin: "owner", createdAt: "2027-04-08T17:00:00Z" });
  expect(resolveOperativePlan("OTHER", resolveIdeaFamilies([owner, other, changed, accepted]).values(), today)?.id).toBe(accepted.id);
});

test("bought authority and option authority do not cross instrument changes", () => {
  const post = idea("post", { origin: "x:@synthetic", symbol: "OTHER" });
  const changed = idea("changed", { origin: "x:@synthetic", amends: post.id, createdAt: "2027-04-08T16:00:00Z" });
  const desk = idea("desk");
  expect(selected([post, changed, desk], new Set([post.id]))).toBe(desk.id);
  const option = idea("option-owner", { origin: "owner", legs: [{ action: "buy", right: "call", strike: 100, price: 2 }] });
  const shares = idea("shares", { amends: option.id, createdAt: "2027-04-08T16:00:00Z" });
  const owner = idea("share-owner", { origin: "owner" });
  expect(selected([option, shares, owner])).toBe(owner.id);
});

test("unpriced option actions cannot become share plans through a bought choice or owner origin", () => {
  const desk = idea("desk");
  for (const action of ["buy put", "buy calls", "add puts", "sell to open"]) {
    const post = idea("post", { origin: "x:@synthetic", action, legs: [], createdAt: "2027-04-08T16:00:00Z" });
    expect(selected([desk, post], new Set([post.id])), action).toBe(desk.id);
    expect(selected([desk, { ...post, origin: "owner" }]), action).toBe(desk.id);
  }
});

test("owner authority stops at an unpriced option amendment in either direction", () => {
  const actual = idea("actual-owner", { origin: "owner" });
  const owner = idea("original-owner", { origin: "owner" });
  const option = idea("option", { amends: owner.id, action: "buy put", createdAt: "2027-04-08T16:00:00Z" });
  expect(selected([owner, option, actual])).toBe(actual.id);
  const shares = idea("shares", { amends: option.id, createdAt: "2027-04-08T17:00:00Z" });
  expect(selected([owner, option, shares, actual])).toBe(actual.id);
  expect(selected([{ ...option, amends: undefined, origin: "owner" }, shares, actual])).toBe(actual.id);
  const accepted = idea("accepted-shares", { amends: shares.id, origin: "owner", createdAt: "2027-04-08T18:00:00Z" });
  expect(selected([owner, option, shares, actual, accepted])).toBe(accepted.id);
});

test("a share purchase cannot promote any family that contains an option version", () => {
  const desk = idea("desk");
  const option = idea("earlier-option", { origin: "x:@synthetic", action: "buy call", createdAt: "2027-04-08T14:00:00Z" });
  const shares = idea("shares", { origin: "x:@synthetic", amends: option.id, createdAt: "2027-04-08T16:00:00Z" });
  expect(selected([option, shares, desk], new Set([shares.id]))).toBe(desk.id);
  const purchase = idea("purchase", { origin: "x:@synthetic" });
  const laterOption = idea("later-option", { origin: "x:@synthetic", action: "buy put", amends: purchase.id, createdAt: "2027-04-08T16:00:00Z" });
  const returned = idea("returned-shares", { origin: "x:@synthetic", amends: laterOption.id, createdAt: "2027-04-08T17:00:00Z" });
  expect(selected([purchase, laterOption, returned, desk], new Set([purchase.id, returned.id]))).toBe(desk.id);
});
