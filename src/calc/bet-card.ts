import { bsPrice, expiryPnl, normCdf, probAbove } from "./options";

export type BetSpreadLeg = { action: "buy" | "sell"; right: "call" | "put"; strike: number; premium?: number };
export type BetPosition = { kind: "shares"; quantity: number; entry?: number }
  | { kind: "long_call" | "long_put" | "short_put"; strike: number; expiration: string; contracts: number; premium?: number }
  | { kind: "vertical_spread"; expiration: string; contracts: number; legs: [BetSpreadLeg, BetSpreadLeg] };
// An up card's odds are of ending above its target and below its exit; a down card's (a position that
// gains when the price falls) of ending below its target and above its exit.
export type OddsPair = { aboveTargetPct: number; belowExitPct: number } | { belowTargetPct: number; aboveExitPct: number };
export type DeskOdds = OddsPair & { evidence: string };
export type BetCardArgs = {
  symbol: string; horizon: string; position: BetPosition; target: number; exit: number;
  extraPrices?: number[]; deskOdds?: DeskOdds; includeHolding?: boolean; absolute?: boolean;
  lean?: { action: "buy" | "dont-buy" | "buy-when"; reason: string };
};
export type SmileRow = { strike: number; iv?: number; side: "call" | "put" };
export type BetExpiry = { expiration: string; years: number; rows: SmileRow[] };
export type BetHolding = { quantity: number; last?: number;
  option?: { right: string; strike: number; expiry: string; multiplier: number } };

// Builder placeholders; the owner has not confirmed these portfolio-loss thresholds.
export const BET_CARD_RISK_THRESHOLDS = [0.25, 0.5, 1, 2] as const;
export function riskLevel(lossPctNav: number): number {
  return BET_CARD_RISK_THRESHOLDS.findIndex(limit => lossPctNav <= limit) + 1 || 5;
}
const positive = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n) && n > 0;
const dateValid = (s: string) => /^\d{4}-\d{2}-\d{2}$/.test(s) && Number.isFinite(Date.parse(s)) && new Date(s).toISOString().slice(0, 10) === s;
/** "down" for a long put and for a vertical worth more at expiry at its lower strike than at its higher one
 * (a put debit or call credit spread); every other supported position gains when the price rises. */
export function betDirection(p: BetPosition): "up" | "down" {
  if (p.kind === "long_put") return "down";
  if (p.kind === "vertical_spread" && Array.isArray(p.legs) && p.legs.length === 2) {
    const [low, high] = p.legs.map(l => l.strike).sort((a, b) => a - b) as [number, number];
    const worth = (price: number) => p.legs.reduce((sum, l) => sum + (l.action === "buy" ? 1 : -1) * Math.max(0, l.right === "call" ? price - l.strike : l.strike - price), 0);
    return worth(low) > worth(high) ? "down" : "up";
  }
  return "up";
}
/** The chance of the target's side and of the exit's side, whichever names the card's direction uses. */
export function targetExitOdds(odds: OddsPair) {
  return "belowTargetPct" in odds ? { target: odds.belowTargetPct, exit: odds.aboveExitPct } : { target: odds.aboveTargetPct, exit: odds.belowExitPct };
}
/** A saved card's two odds for a reader. Cards saved before down cards existed carry no direction and are up cards. */
export function savedCardOdds(direction: unknown, odds: unknown) {
  const o = (odds && typeof odds === "object" ? odds : {}) as Record<string, unknown>;
  return direction === "down" ? { down: true, target: o.belowTargetPct, exit: o.aboveExitPct } : { down: false, target: o.aboveTargetPct, exit: o.belowExitPct };
}
export function validateBetCard(args: BetCardArgs): string | undefined {
  if (args.lean !== undefined && (!args.lean || !["buy", "dont-buy", "buy-when"].includes(args.lean.action)
    || typeof args.lean.reason !== "string" || !args.lean.reason.trim() || args.lean.reason.length > 300 || /[\r\n]/.test(args.lean.reason))) return "Lean needs an action and a one-line reason of 1 to 300 characters.";
  if (!/^[A-Z][A-Z0-9.-]{0,11}$/i.test(args.symbol)) return "Only US stock or ETF symbols with listed standard options are supported.";
  if (!dateValid(args.horizon)) return "Horizon must be a valid YYYY-MM-DD date.";
  if (!positive(args.target) || !positive(args.exit)) return "Target and exit must both be positive prices.";
  if ((args.extraPrices?.length ?? 0) > 4 || args.extraPrices?.some(p => !positive(p))) return "Provide up to four positive extra prices.";
  const p = args.position;
  if (p.kind === "shares") {
    if (!positive(p.quantity) || p.entry !== undefined && !positive(p.entry)) return "Share quantity and entry must be positive.";
  } else {
    if (p.kind === "vertical_spread") {
      if (!Array.isArray(p.legs) || p.legs.length !== 2 || p.legs.some(l => !l || !["buy", "sell"].includes(l.action)
        || !["call", "put"].includes(l.right) || !positive(l.strike) || l.premium !== undefined && (!Number.isFinite(l.premium) || l.premium < 0))
        || p.legs[0].action === p.legs[1].action || p.legs[0].right !== p.legs[1].right || p.legs[0].strike === p.legs[1].strike)
        return "A defined-risk vertical needs exactly two different strikes of the same call or put type, one bought and one sold, on the card's underlying and expiration. Naked short legs have undefined risk and are not supported.";
    } else if (!["long_call", "long_put", "short_put"].includes(p.kind)) return "Only shares, long calls, long puts, short puts or defined-risk vertical spreads are supported. Naked short calls have undefined risk.";
    else if (!positive(p.strike) || p.premium !== undefined && (!Number.isFinite(p.premium) || p.premium < 0)) return "Option strike or premium is invalid.";
    if (!Number.isInteger(p.contracts) || p.contracts < 1 || p.contracts > 100) return "Option contracts must be an integer from 1 to 100.";
    if (!dateValid(p.expiration) || p.expiration !== args.horizon) return "Option horizon must equal its expiration.";
  }
  const down = betDirection(p) === "down";
  if (down ? args.target >= args.exit : args.target <= args.exit) return down
    ? "This position gains when the price falls, so its target must be below its exit."
    : "This position gains when the price rises, so its target must be above its exit.";
  const d = args.deskOdds as (Record<string, unknown> & { evidence?: unknown }) | undefined;
  if (d) {
    const names = down ? ["belowTargetPct", "aboveExitPct"] : ["aboveTargetPct", "belowExitPct"];
    const other = down ? ["aboveTargetPct", "belowExitPct"] : ["belowTargetPct", "aboveExitPct"];
    if (other.some(key => key in d) || !names.every(key => key in d)) return down
      ? "This position gains when the price falls, so its desk odds are the chances of ending below the target and above the exit (belowTargetPct and aboveExitPct)."
      : "This position gains when the price rises, so its desk odds are the chances of ending above the target and below the exit (aboveTargetPct and belowExitPct).";
    const [a, b] = names.map(key => d[key]);
    if (!(typeof a === "number" && typeof b === "number") || ![a, b].every(n => Number.isFinite(n) && n >= 0 && n <= 100)
      || a + b > 100 || typeof d.evidence !== "string" || !d.evidence.trim() || d.evidence.length > 300) return "Desk odds must sum to at most 100%, with evidence of 1 to 300 characters.";
  }
}

/** Nearest listed strike first; a missing IV there falls back to the nearest usable ATM row. */
export function nearestStrikeIV(rows: SmileRow[], level: number, spot: number) {
  const preferred = level < spot ? "put" : "call";
  const ordered = [...rows].sort((a, b) => Math.abs(a.strike - level) - Math.abs(b.strike - level)
    || Number(b.side === preferred) - Number(a.side === preferred) || a.strike - b.strike);
  const nearest = ordered[0];
  const atm = [...rows].filter(row => positive(row.iv)).sort((a, b) => Math.abs(a.strike - spot) - Math.abs(b.strike - spot) || a.strike - b.strike)[0];
  const chosen = nearest && positive(nearest.iv) ? nearest : atm;
  if (!chosen || !positive(chosen.iv)) throw new Error("No usable implied volatility in the selected expiry.");
  return { iv: chosen.iv, strike: chosen.strike, side: chosen.side, basis: chosen === nearest ? "nearest_strike" : "atm_fallback" };
}

/** Linear interpolation of sigma² × time. Before the first expiry, scale from variance zero today. */
export function interpolateVariance(years: number, after: { years: number; iv: number }, before?: { years: number; iv: number }) {
  if (!positive(years) || after.years < years || before && before.years >= years) throw new Error("Expiries must bracket the horizon.");
  if (after.years === years || !before) return after.iv ** 2 * years;
  const weight = (years - before.years) / (after.years - before.years);
  return before.iv ** 2 * before.years * (1 - weight) + after.iv ** 2 * after.years * weight;
}
export function horizonIV(expiries: BetExpiry[], years: number, level: number, spot: number) {
  const ordered = [...expiries].sort((a, b) => a.years - b.years);
  const after = ordered.find(e => e.years >= years);
  const before = ordered.filter(e => e.years < years).at(-1);
  if (!after) throw new Error("No option expiry on or after the horizon.");
  const hi = nearestStrikeIV(after.rows, level, spot);
  const lo = before && after.years !== years ? nearestStrikeIV(before.rows, level, spot) : undefined;
  const variance = interpolateVariance(years, { years: after.years, iv: hi.iv }, before && lo ? { years: before.years, iv: lo.iv } : undefined);
  return { iv: Math.sqrt(variance / years), totalVariance: variance,
    expiries: [...(before && lo ? [{ expiration: before.expiration, years: before.years, ...lo }] : []), { expiration: after.expiration, years: after.years, ...hi }],
    basis: lo ? "interpolated_total_variance" : after.years === years ? "exact_expiry" : "first_expiry_constant_iv" };
}
export function positionPnl(position: BetPosition, price: number, spot: number): number {
  if (position.kind === "shares") return position.quantity * (price - (position.entry ?? spot));
  if (position.kind === "vertical_spread") return expiryPnl(spreadLegs(position), price) * 100 * position.contracts;
  if (position.premium === undefined) throw new Error("Option premium is required for payoff calculation.");
  const intrinsic = Math.max(0, position.kind === "long_call" ? price - position.strike : position.strike - price);
  return (position.kind === "short_put" ? position.premium - intrinsic : intrinsic - position.premium) * 100 * position.contracts;
}
function spreadLegs(position: Extract<BetPosition, { kind: "vertical_spread" }>) {
  return position.legs.map(l => {
    if (l.premium === undefined) throw new Error("Both spread leg premiums are required for payoff calculation.");
    return { ...l, price: l.premium };
  });
}
export function threeBucketExpectedValue(odds: OddsPair, targetPnl: number, exitPnl: number, currentPnl: number) {
  const { target, exit } = targetExitOdds(odds);
  return (target * targetPnl + exit * exitPnl + (100 - target - exit) * currentPnl) / 100;
}
const rounded = (n: number) => {
  if (!Number.isFinite(n)) throw new Error("Derived card value is not finite.");
  return Number(n.toFixed(6));
};

export function calculateBetCard(args: BetCardArgs, context: {
  spot: number; years: number; rate: number; expiries: BetExpiry[]; navUsd: number;
  holdings?: BetHolding[]; holdingUnavailable?: string;
}) {
  const invalid = validateBetCard(args);
  if (invalid) throw new Error(invalid);
  const { spot, years, rate, expiries, navUsd } = context;
  if (![spot, years, navUsd].every(positive) || !Number.isFinite(rate)) throw new Error("Price, horizon, NAV or rate unavailable.");
  const atm = horizonIV(expiries, years, spot, spot);
  const atTarget = horizonIV(expiries, years, args.target, spot), atExit = horizonIV(expiries, years, args.exit, spot);
  const down = betDirection(args.position) === "down";
  const aboveTarget = probAbove(spot, args.target, years, rate, atTarget.iv), aboveExit = probAbove(spot, args.exit, years, rate, atExit.iv);
  // Each card gives the chance of ending beyond its target and beyond its exit, on the side its direction implies.
  const targetPct = (down ? 1 - aboveTarget : aboveTarget) * 100, exitPct = (down ? aboveExit : 1 - aboveExit) * 100;
  if (targetPct + exitPct > 100) throw new Error("Observed smile produces inconsistent bucket probabilities.");
  const touchMethod = "Approximation: twice the terminal beyond-level probability, capped at 100%; not a first-passage model or a stop-fill guarantee.";
  const touchTarget = rounded(Math.min(100, 2 * targetPct)), touchExit = rounded(Math.min(100, 2 * exitPct));
  const marketOdds = down
    ? { belowTargetPct: rounded(targetPct), aboveExitPct: rounded(exitPct), betweenPct: rounded(100 - targetPct - exitPct), targetIV: atTarget, exitIV: atExit,
      approximateTouch: { belowTargetPct: touchTarget, aboveExitPct: touchExit, method: touchMethod } }
    : { aboveTargetPct: rounded(targetPct), belowExitPct: rounded(exitPct), betweenPct: rounded(100 - targetPct - exitPct), targetIV: atTarget, exitIV: atExit,
      approximateTouch: { aboveTargetPct: touchTarget, belowExitPct: touchExit, method: touchMethod } };
  const distributionPrice = (z: number) => spot * Math.exp((rate - atm.iv ** 2 / 2) * years + atm.iv * Math.sqrt(years) * z);
  const p5 = distributionPrice(-1.6448536269514722), p95 = distributionPrice(1.6448536269514722);
  const pnl = (price: number) => positionPnl(args.position, price, spot);
  const amount = (dollars: number) => ({ pnlPctNav: rounded(dollars / navUsd * 100), ...(args.absolute ? { pnlUsd: rounded(dollars) } : {}) });
  let spread;
  if (args.position.kind === "vertical_spread") {
    const legs = spreadLegs(args.position), strikes = legs.map(l => l.strike).sort((a, b) => a - b);
    const low = pnl(strikes[0]!), high = pnl(strikes[1]!);
    if (Math.min(low, high) > 0 || Math.max(low, high) < 0) throw new Error("Spread premiums imply an inverted structure for the stated strikes.");
    const netPremium = legs.reduce((sum, l) => sum + (l.action === "sell" ? l.price : -l.price), 0) * 100 * args.position.contracts;
    const maxLoss = Math.max(0, -Math.min(low, high)), maxGain = Math.max(0, Math.max(low, high));
    spread = { premium: netPremium > 0 ? "credit" : netPremium < 0 ? "debit" : "even",
      netPremiumPctNav: rounded(netPremium / navUsd * 100), maxLossPctNav: rounded(maxLoss / navUsd * 100), maxGainPctNav: rounded(maxGain / navUsd * 100),
      breakeven: rounded(strikes[0]! - low * (strikes[1]! - strikes[0]!) / (high - low)),
      ...(args.absolute ? { netPremiumUsd: rounded(netPremium), maxLossUsd: rounded(maxLoss), maxGainUsd: rounded(maxGain) } : {}) };
  }
  let holdingReason = context.holdingUnavailable;
  const holdings = context.holdings ?? [];
  for (const h of holdings) {
    if (!Number.isFinite(h.quantity) || h.option && (h.last === undefined || !Number.isFinite(h.last) || h.last < 0
      || !positive(h.option.strike) || !positive(h.option.multiplier) || !dateValid(h.option.expiry)
      || !["C", "P", "call", "put"].includes(h.option.right))) holdingReason ??= "An existing holding has no usable account mark or option terms.";
  }
  const holdingPnl = (price: number) => holdings.reduce((sum, h) => {
    if (!h.option) return sum + h.quantity * (price - spot);
    const o = h.option, remaining = Math.max(0, (Date.parse(o.expiry) - Date.parse(args.horizon)) / 864e5 / 365);
    const mark = bsPrice(price, o.strike, remaining, rate, atm.iv, o.right === "C" || o.right === "call" ? "call" : "put");
    return sum + (mark - h.last!) * o.multiplier * h.quantity;
  }, 0);
  const scenarioPrices = [{ label: "target", price: args.target }, { label: "exit", price: args.exit }, { label: "current", price: spot },
    ...(args.extraPrices ?? []).map(price => ({ label: "extra", price })), { label: "percentile5", price: p5 }, { label: "percentile95", price: p95 }];
  const scenarios = scenarioPrices.map(({ label, price }) => ({ label, price: rounded(price), proposed: amount(pnl(price)),
    ...(args.includeHolding === false ? {} : { combined: holdingReason ? null : amount(pnl(price) + holdingPnl(price)) }) }));
  // Integrate normal probability mass in 720 bins over ±9 sigma, including effectively all tail mass.
  const samples = Array.from({ length: 720 }, (_, i) => {
    const lower = -9 + i * 18 / 720, upper = lower + 18 / 720;
    return { pnl: pnl(distributionPrice((lower + upper) / 2)), weight: normCdf(upper) - normCdf(lower) };
  });
  const expected = samples.reduce((sum, s) => sum + s.pnl * s.weight, 0);
  // All supported payoffs are monotone; bearish spreads lose on the high-price tail.
  const fifthPnl = Math.min(pnl(p5), pnl(p95));
  const lossPct = Math.max(0, -fifthPnl / navUsd * 100);
  const bucketMarket = threeBucketExpectedValue(marketOdds, pnl(args.target), pnl(args.exit), pnl(spot));
  const bucketDesk = args.deskOdds && threeBucketExpectedValue(args.deskOdds, pnl(args.target), pnl(args.exit), pnl(spot));
  // A saved card without a direction is an up card, so an up card's output gains no field.
  return { ...(down ? { direction: "down" as const } : {}), marketOdds, atmIV: atm, percentilePrices: { percentile5: rounded(p5), percentile95: rounded(p95) }, scenarios,
    ...(spread ? { spread } : {}),
    expectedValue: { proposed: amount(expected), method: "Approximate undiscounted terminal P&L; numerical lognormal expectation at ATM IV and the risk-free drift, not a forecast. Financing, dividends and fees excluded." },
    ...(args.deskOdds ? { threeBucket: { market: amount(bucketMarket), desk: amount(bucketDesk!), edge: amount(bucketDesk! - bucketMarket),
      method: "Approximation: use target payoff above target, exit payoff below exit, and current-price payoff between; edge is desk minus market expectation." } } : {}),
    fifthPercentileLossPctNav: rounded(lossPct), riskLevel: riskLevel(lossPct),
    ...(args.includeHolding === false ? {} : { holding: { status: holdingReason ? "unavailable" : "included", count: holdings.length,
      ...(holdingReason ? { reason: holdingReason } : {}), method: "Incremental P&L from current stock price and account option marks; later options use European model marks at horizon ATM IV. For earlier expiries, assumes the scenario price is reached by that option's expiry." } }) };
}
