import { expect, setDefaultTimeout, test } from "bun:test";
import { betDirection, calculateBetCard, horizonIV, interpolateVariance, nearestStrikeIV, positionPnl, riskLevel, savedCardOdds, threeBucketExpectedValue, validateBetCard, type BetCardArgs, type BetPosition } from "../src/calc/bet-card";
import { bsPrice } from "../src/calc/options";

setDefaultTimeout(30_000);

const args: BetCardArgs = { symbol: "AAA", horizon: "2026-11-20", position: { kind: "shares", quantity: 100 }, target: 120, exit: 80 };
const context = { spot: 100, years: 1, rate: .02, navUsd: 10000,
  expiries: [{ expiration: args.horizon, years: 1, rows: [80, 100, 120].map(strike => ({ strike, iv: .2, side: "call" as const })) }] };
test("risk-neutral probabilities match known normal values and touch formula", () => {
  const card = calculateBetCard({ ...args, target: 100 * Math.exp(.2), exit: 100 * Math.exp(-.2) }, context);
  expect(card.marketOdds.aboveTargetPct).toBeCloseTo(15.8655254, 4);
  expect(card.marketOdds.belowExitPct).toBeCloseTo(15.8655254, 4);
  expect(card.marketOdds.betweenPct).toBeCloseTo(68.2689492, 4);
  expect(card.marketOdds.approximateTouch.aboveTargetPct).toBeCloseTo(31.7310508, 4);
  expect(calculateBetCard({ ...args, target: 90, exit: 80 }, context).marketOdds.approximateTouch.aboveTargetPct).toBe(100);
});
test("total variance interpolation differs from averaging IV; exact and first expiry cases", () => {
  expect(interpolateVariance(.2, { years: .3, iv: .4 }, { years: .1, iv: .2 })).toBeCloseTo(.026, 10);
  expect(interpolateVariance(.1, { years: .1, iv: .2 })).toBeCloseTo(.004, 10);
  expect(interpolateVariance(.05, { years: .1, iv: .2 })).toBeCloseTo(.002, 10);
  expect(() => interpolateVariance(.4, { years: .3, iv: .4 })).toThrow();
  const iv = horizonIV([{ expiration: "a", years: .1, rows: [{ strike: 100, iv: .2, side: "call" }] },
    { expiration: "b", years: .3, rows: [{ strike: 100, iv: .4, side: "call" }] }], .2, 100, 100);
  expect(iv.iv).toBeCloseTo(Math.sqrt(.13), 10);
  expect(iv.basis).toBe("interpolated_total_variance");
});
test("nearest listed strike chooses smile IV and missing IV falls back to ATM", () => {
  const rows = [{ strike: 80, iv: .4, side: "put" as const }, { strike: 100, iv: .2, side: "call" as const }, { strike: 120, side: "call" as const }];
  expect(nearestStrikeIV(rows, 82, 100)).toMatchObject({ strike: 80, iv: .4, basis: "nearest_strike" });
  expect(nearestStrikeIV(rows, 119, 100)).toMatchObject({ strike: 100, iv: .2, basis: "atm_fallback" });
  expect(() => nearestStrikeIV([], 100, 100)).toThrow();
});
for (const [kind, low, high] of [["long_call", -1000, 3000], ["long_put", 3000, -1000], ["short_put", -3000, 1000]] as const) test(`${kind} scenario payoff includes premium, contracts and multiplier`, () => {
  const position: BetPosition = { kind, strike: 100, expiration: args.horizon, contracts: 2, premium: 5 };
  expect(positionPnl(position, 80, 100)).toBe(low);
  expect(positionPnl(position, 120, 100)).toBe(high);
  // A long put gains when the price falls, so its target is the low price and its exit the high one.
  const down = kind === "long_put";
  const c = calculateBetCard({ ...args, absolute: true, position, ...(down ? { target: 80, exit: 120 } : {}) }, context);
  expect(c.scenarios.find(s => s.label === "exit")!.proposed.pnlUsd).toBe(down ? high : low);
  expect(c.scenarios.find(s => s.label === "target")!.proposed.pnlPctNav).toBe((down ? low : high) / 100);
  if (kind === "long_put") expect(c.fifthPercentileLossPctNav).toBe(10);
});
test("shares use live default entry, explicit entry, portfolio percentages and privacy", () => {
  expect(positionPnl({ kind: "shares", quantity: 20 }, 120, 100)).toBe(400);
  expect(positionPnl({ kind: "shares", quantity: 20, entry: 110 }, 120, 100)).toBe(200);
  const c = calculateBetCard(args, { ...context, rate: 0 });
  expect(c.scenarios[0]!.proposed.pnlPctNav).toBe(20);
  expect(c.scenarios[0]!.proposed).not.toHaveProperty("pnlUsd");
  expect(c.expectedValue.proposed.pnlPctNav).toBeCloseTo(0, 3);
});
test("numeric option expectation agrees with undiscounted Black-Scholes payoff", () => {
  const c = calculateBetCard({ ...args, absolute: true, position: { kind: "long_call", strike: 100, expiration: args.horizon, contracts: 1, premium: 5 } }, context);
  const exact = (bsPrice(100, 100, 1, .02, .2, "call") * Math.exp(.02) - 5) * 100;
  expect(c.expectedValue.proposed.pnlUsd!).toBeCloseTo(exact, 0);
});
test("risk thresholds include boundary values", () => {
  for (const [loss, expected] of [[0, 1], [.25, 1], [.250001, 2], [.5, 2], [.500001, 3], [1, 3], [1.000001, 4], [2, 4], [2.000001, 5]]) expect(riskLevel(loss!)).toBe(expected!);
});
test("three-bucket expectation and edge use the same scenario payoffs", () => {
  expect(threeBucketExpectedValue({ aboveTargetPct: 40, belowExitPct: 20 }, 200, -100, 0)).toBe(60);
  const c = calculateBetCard({ ...args, deskOdds: { aboveTargetPct: 50, belowExitPct: 10, evidence: "Synthetic measured evidence." } }, context);
  expect(c.threeBucket!.desk.pnlPctNav).toBe(8);
  expect(c.threeBucket!.edge.pnlPctNav).toBeCloseTo(8 - c.threeBucket!.market.pnlPctNav, 5);
});
test("existing shares and early/same/late options contribute incremental scenario P&L", () => {
  const c = calculateBetCard({ ...args, absolute: true }, { ...context, holdings: [
    { quantity: 10, last: 100 },
    { quantity: -1, last: 3, option: { right: "P", strike: 100, expiry: "2026-11-13", multiplier: 100 } },
    { quantity: 1, last: 5, option: { right: "C", strike: 100, expiry: args.horizon, multiplier: 100 } },
    { quantity: 1, last: 5, option: { right: "C", strike: 100, expiry: "2026-12-18", multiplier: 100 } },
  ] });
  const laterMark = bsPrice(120, 100, 28 / 365, .02, .2, "call");
  expect(c.scenarios[0]!.combined!.pnlUsd!).toBeCloseTo(2000 + 200 + 300 + 1500 + (laterMark - 5) * 100, 4);
  expect(c.holding!.method).toContain("assumes the scenario price is reached");
  expect(calculateBetCard({ ...args, includeHolding: false }, context).scenarios[0]).not.toHaveProperty("combined");
});
test("invalid probabilities, mismatched expiration and reversed levels are rejected", () => {
  expect(validateBetCard({ ...args, deskOdds: { aboveTargetPct: 60, belowExitPct: 50, evidence: "x" } })).toBeDefined();
  expect(validateBetCard({ ...args, target: 70 })).toBeDefined();
  expect(validateBetCard({ ...args, position: { kind: "long_call", strike: 100, expiration: "2026-12-18", contracts: 1 } })).toBeDefined();
});
// Invented positions that gain when the price falls, on the flat 20% chain above.
const longPut: BetPosition = { kind: "long_put", strike: 100, expiration: args.horizon, contracts: 1, premium: 5 };
const putDebit: BetPosition = { kind: "vertical_spread", expiration: args.horizon, contracts: 1,
  legs: [{ action: "buy", right: "put", strike: 110, premium: 12 }, { action: "sell", right: "put", strike: 90, premium: 3 }] };
const downArgs: BetCardArgs = { ...args, position: longPut, target: 80, exit: 120 };
test("a long put and a put debit spread with the target below the exit give a down card with 1 minus the up-style odds", () => {
  // Up-style odds at the same prices: above 80 (an up card's target) and below 120 (an up card's exit).
  const above80 = calculateBetCard({ ...args, target: 80, exit: 70 }, context).marketOdds as Record<string, any>;
  const below120 = calculateBetCard({ ...args, target: 130, exit: 120 }, context).marketOdds as Record<string, any>;
  for (const position of [longPut, putDebit]) {
    expect(betDirection(position)).toBe("down");
    const card = calculateBetCard({ ...downArgs, position }, context), odds = card.marketOdds as Record<string, any>;
    expect(card.direction).toBe("down");
    expect(Object.keys(card)[0]).toBe("direction");
    expect(odds).not.toHaveProperty("aboveTargetPct");
    expect(odds).not.toHaveProperty("belowExitPct");
    expect(odds.belowTargetPct).toBeCloseTo(100 - above80.aboveTargetPct, 5);
    expect(odds.aboveExitPct).toBeCloseTo(100 - below120.belowExitPct, 5);
    expect(odds.betweenPct).toBeCloseTo(100 - odds.belowTargetPct - odds.aboveExitPct, 5);
    expect(Object.keys(odds.approximateTouch)).toEqual(["belowTargetPct", "aboveExitPct", "method"]);
    expect(odds.approximateTouch.belowTargetPct).toBeCloseTo(2 * odds.belowTargetPct, 5);
    expect(odds.approximateTouch.aboveExitPct).toBeCloseTo(2 * odds.aboveExitPct, 5);
    expect(odds.targetIV.expiries[0].strike).toBe(80);
    expect(card.scenarios.find(s => s.label === "target")!.proposed.pnlPctNav).toBeGreaterThan(0);
    expect(card.scenarios.find(s => s.label === "exit")!.proposed.pnlPctNav).toBeLessThan(0);
  }
});
test("each position is refused the wrong way round, with one sentence saying which way it needs them", () => {
  for (const position of [longPut, putDebit, { ...putDebit, legs: [{ action: "sell", right: "call", strike: 90, premium: 12 }, { action: "buy", right: "call", strike: 110, premium: 3 }] } as BetPosition])
    expect(validateBetCard({ ...downArgs, position, target: 120, exit: 80 })).toBe("This position gains when the price falls, so its target must be below its exit.");
  for (const position of [{ kind: "long_call", strike: 100, expiration: args.horizon, contracts: 1, premium: 5 } as BetPosition, args.position])
    expect(validateBetCard({ ...args, position, target: 80, exit: 120 })).toBe("This position gains when the price rises, so its target must be above its exit.");
  expect(validateBetCard({ ...downArgs, target: 100, exit: 100 })).toContain("below its exit");
  expect(() => calculateBetCard({ ...downArgs, target: 120, exit: 80 }, context)).toThrow("target must be below its exit");
});
test("desk odds must use the pair of the card's direction, and a down card's three buckets use it", () => {
  const evidence = "Synthetic measured evidence.";
  expect(validateBetCard({ ...downArgs, deskOdds: { aboveTargetPct: 50, belowExitPct: 10, evidence } })).toContain("belowTargetPct and aboveExitPct");
  expect(validateBetCard({ ...args, deskOdds: { belowTargetPct: 50, aboveExitPct: 10, evidence } })).toContain("aboveTargetPct and belowExitPct");
  expect(validateBetCard({ ...downArgs, deskOdds: { belowTargetPct: 50, aboveExitPct: 10, aboveTargetPct: 1, evidence } as any })).toContain("belowTargetPct and aboveExitPct");
  expect(validateBetCard({ ...downArgs, deskOdds: { belowTargetPct: 60, aboveExitPct: 50, evidence } })).toContain("at most 100%");
  const c = calculateBetCard({ ...downArgs, absolute: true, deskOdds: { belowTargetPct: 50, aboveExitPct: 10, evidence } }, context);
  const pnl = (label: string) => c.scenarios.find(s => s.label === label)!.proposed.pnlUsd!;
  expect(c.threeBucket!.desk.pnlUsd).toBeCloseTo(threeBucketExpectedValue({ belowTargetPct: 50, aboveExitPct: 10 }, pnl("target"), pnl("exit"), pnl("current")), 6);
  expect(threeBucketExpectedValue({ belowTargetPct: 40, aboveExitPct: 20 }, 200, -100, 0)).toBe(60);
});
test("an up card gains no field and keeps its odds names; a saved card without a direction reads as up", () => {
  const card = calculateBetCard(args, context);
  expect(card).not.toHaveProperty("direction");
  expect(Object.keys(card)[0]).toBe("marketOdds");
  expect(Object.keys(card.marketOdds)).toEqual(["aboveTargetPct", "belowExitPct", "betweenPct", "targetIV", "exitIV", "approximateTouch"]);
  expect(Object.keys(card.marketOdds.approximateTouch)).toEqual(["aboveTargetPct", "belowExitPct", "method"]);
  expect(savedCardOdds(undefined, { aboveTargetPct: 30, belowExitPct: 20 })).toEqual({ down: false, target: 30, exit: 20 });
  expect(savedCardOdds("down", { belowTargetPct: 30, aboveExitPct: 20 })).toEqual({ down: true, target: 30, exit: 20 });
});
test("desk lean validates a separate one-line judgment and does not alter calculated odds", () => {
  const lean = { action: "buy-when" as const, reason: "Wait for results." };
  expect(validateBetCard({ ...args, lean })).toBeUndefined();
  expect(validateBetCard({ ...args, lean: { ...lean, reason: "Two\nlines" } })).toBeDefined();
  expect(validateBetCard({ ...args, lean: { ...lean, action: "agreed" as any } })).toBeDefined();
  expect(calculateBetCard({ ...args, lean }, context)).toEqual(calculateBetCard(args, context));
});
for (const [right, buyStrike, sellStrike, buyPremium, sellPremium, low, high, breakeven] of [
  ["call", 90, 110, 12, 3, -1800, 2200, 99],
  ["call", 110, 90, 3, 12, 1800, -2200, 99],
  ["put", 110, 90, 12, 3, 2200, -1800, 101],
  ["put", 90, 110, 3, 12, -2200, 1800, 101],
] as const) test(`${right} vertical ${buyStrike}/${sellStrike} bounds debit/credit risk and combined holding payoff`, () => {
  const position: BetPosition = { kind: "vertical_spread", expiration: args.horizon, contracts: 2, legs: [
    { action: "buy", right, strike: buyStrike, premium: buyPremium }, { action: "sell", right, strike: sellStrike, premium: sellPremium },
  ] };
  expect(positionPnl(position, 0, 100)).toBe(low);
  expect(positionPnl(position, 1e6, 100)).toBe(high);
  // The call credit and put debit spreads gain when the price falls: their target is 80 and their exit 120.
  const down = low > high;
  expect(betDirection(position)).toBe(down ? "down" : "up");
  const levels = down ? { target: 80, exit: 120 } : {};
  const card = calculateBetCard({ ...args, absolute: true, position, ...levels }, { ...context, holdings: [{ quantity: 10 }] });
  expect(card.spread).toMatchObject({ premium: buyPremium > sellPremium ? "debit" : "credit", netPremiumUsd: (sellPremium - buyPremium) * 200,
    maxLossUsd: -Math.min(low, high), maxGainUsd: Math.max(low, high), breakeven });
  expect(card.spread!.maxLossPctNav).toBe(-Math.min(low, high) / 100);
  expect(card.scenarios[0]!.proposed.pnlUsd).toBe(down ? low : high);
  expect(card.scenarios[0]!.combined!.pnlUsd).toBe(down ? low - 200 : high + 200);
  expect(card.scenarios[1]!.combined!.pnlUsd).toBe(down ? high + 200 : low - 200);
  expect(card.fifthPercentileLossPctNav).toBe(-Math.min(low, high) / 100);
  const up = calculateBetCard(args, context).marketOdds as Record<string, any>, odds = card.marketOdds as Record<string, any>;
  if (!down) expect(odds).toEqual(up);
  else expect([odds.belowTargetPct, odds.aboveExitPct, odds.targetIV, odds.exitIV]).toEqual([up.belowExitPct, up.aboveTargetPct, up.exitIV, up.targetIV]);
  expect(positionPnl({ ...position, legs: [...position.legs].reverse() as typeof position.legs }, 120, 100)).toBe(high);
  expect(calculateBetCard({ ...args, position, ...levels }, context).spread).not.toHaveProperty("maxLossUsd");
});
test("spread cards reject naked, mixed-right, extra, duplicate-strike and mismatched-expiry legs", () => {
  const p: Extract<BetPosition, { kind: "vertical_spread" }> = { kind: "vertical_spread", expiration: args.horizon, contracts: 1,
    legs: [{ action: "buy", right: "call", strike: 90, premium: 12 }, { action: "sell", right: "call", strike: 110, premium: 3 }] };
  for (const legs of [[p.legs[1]], [p.legs[0], { ...p.legs[1], action: "buy" }], [p.legs[0], { ...p.legs[1], right: "put" }],
    [p.legs[0], { ...p.legs[1], strike: 90 }], [...p.legs, p.legs[0]], [p.legs[0], { ...p.legs[1], premium: NaN }]]) {
    expect(validateBetCard({ ...args, position: { ...p, legs } as BetPosition })).toContain("defined-risk vertical");
  }
  expect(validateBetCard({ ...args, position: { ...p, expiration: "2026-12-18" } })).toContain("expiration");
  expect(validateBetCard({ ...args, position: { kind: "short_call", strike: 100, contracts: 1, expiration: args.horizon } as any })).toContain("undefined risk");
  expect(() => calculateBetCard({ ...args, position: { ...p, legs: [{ ...p.legs[0], premium: 30 }, p.legs[1]] } }, context)).toThrow("inverted structure");
  expect(() => positionPnl({ ...p, legs: [{ ...p.legs[0], premium: undefined }, p.legs[1]] }, 100, 100)).toThrow("Both spread leg premiums");
});
async function probe(mode: string, signs?: string) {
  const child = Bun.spawn([process.execPath, "test/fixtures/bet-card-probe.ts", mode, ...(signs ? [signs] : [])], { cwd: `${import.meta.dir}/..`, env: { DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!, PATH: process.env.PATH!, HOME: process.env.HOME!, TMPDIR: process.env.TMPDIR! }, stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  if (code) throw new Error(err || "Synthetic probe failed");
  return JSON.parse(out);
}
test("symbol without options returns unavailable without a quote, archive or chains", async () => {
  const r = await probe("no-options");
  expect(r.result.status).toBe("unavailable");
  expect(r.result.reason).toContain("No listed standard AAA call");
  expect(r.paths).toHaveLength(1);
  expect(r.archived).toBeUndefined();
});
for (const mode of ["bracket", "exact", "options", "archive-fail", "budget"]) test(`handler integration: ${mode}`, async () => {
  const r = await probe(mode);
  if (mode === "budget") { expect(r.result.status).toBe("unavailable"); expect(r.paths).toHaveLength(0); return; }
  expect(r.result.status).toBe("computed");
  expect(r.paths.filter((p: string) => p.includes("/chain/"))).toHaveLength(["exact", "options"].includes(mode) ? 1 : 2);
  expect(r.paths.filter((p: string) => p.includes("/quotes/"))).toHaveLength(1);
  expect(r.result.scenarios[0].proposed.pnlPctNav).toBe(mode === "options" ? 27 : 18);
  if (mode === "options") {
    expect(r.result.inputs.position.premium).toBe(5);
    expect(r.paths.some((p: string) => p.includes("/stocks/quotes/"))).toBe(false);
  }
  expect(r.result.archive.status).toBe(mode === "archive-fail" ? "failed" : "saved");
  expect(r.result).not.toHaveProperty("lean");
  if (mode !== "archive-fail") expect(r.archived.marketOdds).toEqual(r.result.marketOdds);
});
test("a Book warning sign on the symbol rides on the card, unavailable too, and never reaches the archive", async () => {
  const covered = await probe("bracket", "covered");
  expect(covered.result.status).toBe("computed");
  expect(covered.result.warningSigns.on.map((s: { id: string }) => s.id)).toEqual(["aaa-supply"]);
  expect(covered.archived).toBeDefined();
  expect(JSON.stringify(covered.archived)).not.toContain("warningSigns");
  const unavailable = await probe("no-options", "covered");
  expect(unavailable.result.status).toBe("unavailable");
  expect(unavailable.result.warningSigns.on.map((s: { id: string }) => s.id)).toEqual(["aaa-supply"]);
  expect((await probe("bracket", "other")).result).not.toHaveProperty("warningSigns");
  const broken = await probe("bracket", "broken");
  expect(broken.result.status).toBe("computed");
  expect(broken.result.warningSigns.on).toEqual([]);
  expect(broken.result.warningSigns.errors).toHaveLength(1);
});
test("computed desk lean is archived apart from odds without recording an owner choice", async () => {
  const r = await probe("lean");
  expect(r.result.lean).toEqual({ action: "dont-buy", reason: "Cash evidence is weak." });
  expect(r.archived.lean).toEqual(r.result.lean);
  expect(r.result.marketOdds).not.toHaveProperty("lean");
  for (const field of ["ownerChoice", "ownerAgreement", "choiceAt"]) expect(r.result).not.toHaveProperty(field);
});

test("a passed lean adds its kind and card horizon record without changing archived odds", async () => {
  for (const [mode, kind] of [["lean", "dont_buy"], ["record-buy", "buy_add"], ["registration", "buy_when"],
    ["record-bear", "sell_trim"], ["record-hedge", "hedge"], ["record-deploy", "deploy"]]) {
    const r = await probe(mode!);
    expect(r.result.record).toMatchObject({ kind, band: "weeks", coinFlip: true });
    expect(r.result.record.line).toContain("0 graded");
    expect(r.result.marketOdds).not.toHaveProperty("record");
  }
  expect((await probe("bracket")).result).not.toHaveProperty("record");
});

test("bounded broker chain handles over 60 listed strikes without changing the ordinary reader", async () => {
  const r = await probe("broker");
  expect(r.strikes).toEqual([80, 100, 120]);
  expect(r.original).toContain("over 60 contracts");
  expect(r.subscriptions).toBe(5); // One underlying per chain, only three options on the card.
  expect(r.active).toBe(0);
  expect(r.paths).toEqual([]);
}, 12000);
test("MCP registration accepts an option position, applies defaults and returns a computed card", async () => {
  const r = await probe("registration");
  expect(r.registered).toBe(true);
  expect(r.parsed.includeHolding).toBe(true);
  expect(r.result.lean).toEqual({ action: "buy-when", reason: "Only after the results." });
  expect(r.result.status).toBe("computed");
  expect(r.result.inputs.position.kind).toBe("long_call");
});
for (const mode of ["spread-live", "spread-supplied", "registration-spread"]) test(`a vertical card prices both legs and preserves bounded qualification: ${mode}`, async () => {
  const r = await probe(mode);
  expect(r.result.status).toBe("computed");
  expect(r.result.spread).toMatchObject({ premium: "debit", netPremiumPctNav: -16.2, maxLossPctNav: 16.2, maxGainPctNav: 19.8, breakeven: 99 });
  expect(r.result.inputs.position.legs.map((l: { premium: number }) => l.premium)).toEqual([12, 3]);
  expect(r.result.scenarios[0].proposed.pnlPctNav).toBe(19.8);
  expect(r.result.scenarios[0].combined.pnlPctNav).toBe(21.6);
  expect(r.result.hiddenBet.addedPct).toBe(90);
  expect(r.paths.filter((p: string) => p.includes("/chain/"))).toHaveLength(1);
  expect(r.paths.filter((p: string) => p.includes("/quotes/"))).toHaveLength(mode === "spread-supplied" ? 0 : 2);
  expect(r.paths.some((p: string) => p.includes("/stocks/quotes/"))).toBe(false);
  expect(r.lookups).toEqual([[80, 90, 100, 110, 120].map(strike => ({ expiration: "2026-11-20", strike }))]);
  if (mode !== "registration-spread") expect(r.archived.spread).toEqual(r.result.spread);
});
test("MCP spread legs cannot override the card's underlying symbol", async () => {
  const r = await probe("registration-spread-symbol");
  expect(r.rejected).toBe(true);
  expect(r.paths).toEqual([]);
});
for (const mode of ["spread-stale", "spread-identity"]) test(`a spread refuses an unusable second leg before publishing odds: ${mode}`, async () => {
  const r = await probe(mode);
  expect(r.result.status).toBe("unavailable");
  expect(r.result.reason).toContain(mode === "spread-stale" ? "fresh_uncrossed_selected_sides_required" : "same verified underlying");
  expect(r.result.marketOdds).toBeUndefined();
  expect(r.archived).toBeUndefined();
});
test("a closed-market spread uses both saved last-session sides and labels the card", async () => {
  const r = await probe("spread-off-hours");
  expect(r.result.status).toBe("computed");
  expect(r.result.basis).toBe("last-close");
  expect(r.result.spread.maxLossPctNav).toBe(16.2);
  expect(r.result.priceEvidence.premiums.map((p: { basis: string }) => p.basis)).toEqual(["last-close", "last-close"]);
}, 15000);
test("supplied spread premiums use one dated underlying observation regardless of leg order", async () => {
  const forward = await probe("spread-order-forward"), reversed = await probe("spread-order-reversed");
  for (const r of [forward, reversed]) {
    expect(r.result.status).toBe("computed");
    expect(r.result.currentPrice).toBe(103);
    expect(r.result.priceEvidence.underlying).toMatchObject({ value: 103, at: "2026-10-21T17:59:00.000Z", source: "marketdata" });
    expect(r.paths.filter((p: string) => p.includes("/quotes/"))).toHaveLength(0);
  }
  for (const field of ["currentPrice", "priceEvidence", "marketOdds", "scenarios", "expectedValue", "spread", "riskLevel", "hiddenBet"])
    expect(reversed.result[field]).toEqual(forward.result[field]);
});
for (const mode of ["spread-price-conflict", "spread-price-undated"]) test(`supplied premiums cannot bypass dated underlying evidence: ${mode}`, async () => {
  const r = await probe(mode);
  expect(r.result.status).toBe("unavailable");
  expect(r.result.reason).toContain(mode === "spread-price-conflict" ? "conflict" : "dated underlying price");
  expect(r.result.marketOdds).toBeUndefined();
});
test("a partially supplied spread requests only its missing premium", async () => {
  const r = await probe("spread-partial");
  expect(r.result.status).toBe("computed");
  expect(r.result.inputs.position.legs.map((l: { premium: number }) => l.premium)).toEqual([12, 3]);
  const requests = r.paths.filter((p: string) => p.includes("/quotes/"));
  expect(requests).toHaveLength(1);
  expect(requests[0]).toContain("00110000");
  expect(r.result.priceEvidence.premiums[0].basis).toBe("supplied_premium");
});
test("a supplied premium still requires the leg's qualified underlying identity", async () => {
  const r = await probe("spread-partial-identity");
  expect(r.result.status).toBe("unavailable");
  expect(r.result.reason).toContain("same verified underlying");
  expect(r.paths.filter((p: string) => p.includes("/quotes/"))).toHaveLength(0);
});
test("a resolved spread spot qualifies the newly selected at-the-money strike", async () => {
  const r = await probe("spread-moved-atm");
  expect(r.result.status).toBe("computed");
  expect(r.result.currentPrice).toBe(105);
  expect(r.result.atmIV.expiries[0].strike).toBe(105);
  expect(r.lookups).toEqual([
    [80, 90, 100, 110, 120].map(strike => ({ expiration: "2026-11-20", strike })),
    [{ expiration: "2026-11-20", strike: 105 }],
  ]);
});
for (const mode of ["spread-stock-refresh", "spread-stock-refresh-missing"]) test(`fresh spread sides with stale stock prices trigger one selected quote refresh: ${mode}`, async () => {
  const r = await probe(mode);
  const requests = r.paths.filter((p: string) => p.includes("/quotes/"));
  expect(requests).toHaveLength(1);
  expect(requests[0]).toContain("/options/quotes/AAA261120C00090000/");
  if (mode === "spread-stock-refresh-missing") {
    expect(r.result.status).toBe("unavailable");
    expect(r.result.reason).toContain("dated underlying price");
    expect(r.result.marketOdds).toBeUndefined();
    expect(r.archived).toBeUndefined();
  } else {
    expect(r.result.status).toBe("computed");
    expect(r.result.currentPrice).toBe(103);
    expect(r.result.priceEvidence.underlying).toMatchObject({ value: 103, at: "2026-10-21T18:00:00.000Z" });
    expect(r.result.inputs.position.legs.map((l: { premium: number }) => l.premium)).toEqual([12, 3]);
    expect(r.archived.currentPrice).toBe(103);
  }
});

test("a delayed option midpoint is unavailable rather than presented as live", async () => {
  const r = await probe("options-stale");
  expect(r.result.status).toBe("unavailable");
  expect(r.result.reason).toContain("no usable live bid and ask");
  expect(r.archived).toBeUndefined();
  expect(r.paths.filter((p: string) => p.includes("/quotes/"))).toHaveLength(1);
});

test("bet card refuses odds from the unqualified target strike when other strikes qualify", async () => {
  const r = await probe("partial-identity");
  expect(r.result.status).toBe("unavailable");
  expect(r.result.reason).toContain("AAA261113C00120000");
  expect(r.result.marketOdds).toBeUndefined();
});

test("provider chains qualify only the strikes used for odds, in one lookup per expiry", async () => {
  const r = await probe("wide-chain");
  expect(r.result.status).toBe("computed");
  expect(r.result.chainEvidence.map((e: { contracts: number }) => e.contracts)).toEqual([5, 5]);
  expect(r.lookups).toEqual(["2026-11-13", "2026-11-20"].map(expiration =>
    [80, 100, 120].map(strike => ({ expiration, strike }))));
});

test("closed market prices an option premium from the last session's saved quote, labelled", async () => {
  const r = await probe("off-hours-options");
  expect(r.result.status).toBe("computed");
  expect(r.result.basis).toBe("last-close");
  expect(r.result.label).toBe("as of the 2026-10-21 close; not a live price; not for entering orders now");
  expect(r.result.inputs.position.premium).toBe(5);
  expect(r.result.priceEvidence.premium).toMatchObject({ basis: "last-close", asOf: "2026-10-21", updated: "2026-10-21T19:59:00.000Z" });
}, 30000);

for (const mode of ["off-hours", "off-hours-no-stock-ticks", "off-hours-adr"]) test(`closed market resolves contracts without execution sides: ${mode}`, async () => {
  const r = await probe(mode);
  expect(r.result.status).toBe("computed");
  expect(r.result.optionPriceTiming.basis).toBe("last_available_session");
  expect(r.result.optionPriceTiming.quotedAt).toEqual(["2026-10-21T19:59:00.000Z"]);
  expect(r.result.optionPriceTiming.description).toContain("last available session");
  expect(r.result.optionPriceTiming.description).toContain("2026-10-21T19:59:00.000Z");
  expect(r.stockDetails).toBeGreaterThan(0);
  expect(r.optionDetails).toBeGreaterThan(0);
  expect(r.active).toBe(0);
  expect(r.paths.filter((p: string) => p.includes("/chain/"))).toHaveLength(1);
  expect(r.paths.some((p: string) => p.includes("/options/quotes/"))).toBe(false);
  if (mode === "off-hours-adr") expect(r.paths.some((p: string) => p.includes("/expirations/"))).toBe(false);
}, 30000);

for (const mode of ["backoff-fresh", "backoff-aged"]) test(`saved qualification survives connection backoff without admitting cached quotes: ${mode}`, async () => {
  const r = await probe(mode);
  expect(r.result.status).toBe("computed");
  expect(r.result.priceEvidence.source).toBe("marketdata");
  expect(r.backoffQuote).toEqual({ unavailable: "IBKR request error 101" });
  expect(r.subscriptions).toBe(2);
  expect(r.stockDetails).toBe(1);
  expect(r.optionDetails).toBe(1);
  expect(r.active).toBe(0);
});
for (const mode of ["backoff-missing", "backoff-future", "backoff-conflict"]) test(`backoff does not refresh or trust unavailable qualification: ${mode}`, async () => {
  const r = await probe(mode);
  expect(r.result.status).toBe("unavailable");
  expect(r.result.reason).toContain("AAA261120C00080000");
  expect(r.result.reason).toContain(mode === "backoff-future" ? "observation date" : mode === "backoff-conflict" ? "underlying details" : "IBKR request error 101");
  expect(r.archived).toBeUndefined();
  expect(r.subscriptions).toBe(2);
  expect(r.stockDetails).toBe(mode === "backoff-missing" ? 0 : 1);
  expect(r.optionDetails).toBe(mode === "backoff-missing" ? 0 : 1);
  expect(r.active).toBe(0);
});

test("off-hours fallback still refuses a conflicting broker stock identity", async () => {
  const r = await probe("off-hours-wrong-identity");
  expect(r.result.status).toBe("unavailable");
  expect(r.result.reason).toContain("AAA261120C00080000");
  expect(r.result.reason).toContain("underlying details");
  expect(r.archived).toBeUndefined();
}, 30000);

test("a bet card waits for another reader's lock and succeeds when it releases", async () => {
  const r = await probe("busy-release");
  expect(r.result.status).toBe("computed");
  expect(r.waitedMs).toBeGreaterThanOrEqual(1000);
  expect(r.waitedMs).toBeLessThan(75000);
  expect(r.sawWanted).toBe(true);
  expect(r.wantedRemains).toBe(false);
  expect(r.lockRemains).toBe(false);
  expect(r.active).toBe(0);
}, 15000);

test("a bet card stops waiting and reports busy without touching the other reader's lock", async () => {
  const r = await probe("busy-held");
  expect(r.result.status).toBe("unavailable");
  expect(r.result.reason).toBe("The IBKR market reader is busy with another job; retry in a few minutes.");
  expect(r.waitedMs).toBeGreaterThanOrEqual(60000);
  expect(r.waitedMs).toBeLessThanOrEqual(75000);
  expect(r.sawWanted).toBe(true);
  expect(r.wantedRemains).toBe(false);
  expect(r.lockRemains).toBe(true);
  expect(r.subscriptions).toBe(0);
  expect(r.paths).toEqual([]);
  expect(r.archived).toBeUndefined();
}, 10000);

test("hidden option exposure uses verified native delta, own-strike IV and actual subday close; unknown delta stays disclosed", async () => {
  const skew = await probe("delta-skew"), native = await probe("delta-native"), subday = await probe("delta-subday"), missing = await probe("delta-missing");
  for (const result of [skew, native, subday, missing]) expect(result.result.status).toBe("computed");
  expect(skew.result.hiddenBet.addedPct).toBe(30.47);
  expect(native.result.hiddenBet.addedPct).toBe(42);
  expect(subday.result.hiddenBet.addedPct).toBe(.01);
  expect(missing.result.hiddenBet.leftOut).toContainEqual({symbol: "AAA261120P00090000", weightPct: null, reason: "delta unknown"});
  expect(missing.result.hiddenBet.line).toContain("proposed option is left out");
});
