import { sessionClock } from "../data/volume";

// Option structure math on a lognormal (Black-Scholes) model. Probabilities use the option market's
// own implied volatility and the risk-free drift, so they describe what the market is pricing, not a
// forecast. European-exercise approximations: early assignment and dividends are ignored.

export const normCdf = (x: number): number => {
  // Abramowitz & Stegun 7.1.26 via erf; absolute error < 1.5e-7.
  const t = 1 / (1 + 0.3275911 * (Math.abs(x) / Math.SQRT2));
  const y = 1 - ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-(x * x) / 2);
  return x >= 0 ? (1 + y) / 2 : (1 - y) / 2;
};

export type Right = "call" | "put";

export function bsPrice(S: number, K: number, T: number, r: number, sigma: number, right: Right): number {
  if (T <= 0 || sigma <= 0) return Math.max(0, right === "call" ? S - K : K - S);
  const d1 = (Math.log(S / K) + (r + (sigma * sigma) / 2) * T) / (sigma * Math.sqrt(T));
  const d2 = d1 - sigma * Math.sqrt(T);
  return right === "call" ? S * normCdf(d1) - K * Math.exp(-r * T) * normCdf(d2) : K * Math.exp(-r * T) * normCdf(-d2) - S * normCdf(-d1);
}

export function bsDelta(S: number, K: number, T: number, r: number, sigma: number, right: Right): number {
  const d1 = (Math.log(S / K) + (r + (sigma * sigma) / 2) * T) / (sigma * Math.sqrt(T));
  return right === "call" ? normCdf(d1) : normCdf(d1) - 1;
}

/** Implied volatility by bisection; undefined when the price is outside no-arbitrage bounds. */
export function impliedVol(price: number, S: number, K: number, T: number, r: number, right: Right): number | undefined {
  let lo = 0.005;
  let hi = 5;
  if (price < bsPrice(S, K, T, r, lo, right) || price > bsPrice(S, K, T, r, hi, right)) return undefined;
  for (let i = 0; i < 100; i++) {
    const mid = (lo + hi) / 2;
    if (bsPrice(S, K, T, r, mid, right) > price) hi = mid;
    else lo = mid;
  }
  return (lo + hi) / 2;
}

/** Market-implied (risk-neutral) probability that the price ends above X at expiry. */
export function probAbove(S: number, X: number, T: number, r: number, sigma: number): number {
  if (X <= 0) return 1;
  const d2 = (Math.log(S / X) + (r - (sigma * sigma) / 2) * T) / (sigma * Math.sqrt(T));
  return normCdf(d2);
}

export type Leg = {
  action: "buy" | "sell";
  right: Right;
  strike: number;
  price: number;
  iv: number;
  optionSymbol?: string;
  bid?: number;
  ask?: number;
  delta?: number;
  /** "quote" = the provider's mid; "model" = Black-Scholes from implied vol because no quote came back. */
  priceSource?: "quote" | "model";
  updated?: string;
  dataSource?: "ibkr" | "marketdata";
  fieldSources?: Record<string, string>;
  fieldTimes?: Record<string, string>;
  multiplier?: number;
  multiplierSource?: "standard_contract_filter" | "ibkr_contract";
};

type LegTerms = Pick<Leg, "action" | "right" | "strike" | "price">;

/** Profit per share of option legs held to expiry, given the underlying's price then. */
export function expiryPnl(legs: LegTerms[], spotAtExpiry: number): number {
  return legs.reduce((a, l) => {
    const intrinsic = l.right === "call" ? Math.max(0, spotAtExpiry - l.strike) : Math.max(0, l.strike - spotAtExpiry);
    return a + (l.action === "buy" ? intrinsic - l.price : l.price - intrinsic);
  }, 0);
}

/**
 * Money at risk per share, the base for grading an options idea: the debit for bought structures,
 * the maximum loss for sold puts and credit spreads, and the share price when the loss is open-ended
 * upward (a covered call's short call, graded as the overlay on shares already held).
 */
export function riskBasis(legs: LegTerms[], spot: number): number {
  const top = Math.max(spot, ...legs.map((l) => l.strike)) * 10;
  if (expiryPnl(legs, top * 2) < expiryPnl(legs, top) - 1e-9) return spot;
  const worst = Math.min(...[0, ...legs.map((l) => l.strike), top].map((x) => expiryPnl(legs, x)));
  // A structure that can't lose (rare) still needs a positive base; any real loss is the base itself.
  return worst < -1e-9 ? -worst : spot * 0.001;
}

export type Strategy =
  | "short_put"
  | "covered_call"
  | "long_call"
  | "long_put"
  | "call_debit_spread"
  | "put_credit_spread"
  | "put_debit_spread"
  | "call_credit_spread";

export const STRATEGIES: Strategy[] = ["short_put", "covered_call", "long_call", "long_put", "call_debit_spread", "put_credit_spread", "put_debit_spread", "call_credit_spread"];

export type Evaluation = {
  strategy: Strategy;
  underlying: number;
  dte: number;
  legs: (Omit<Leg, "iv"> & { ivPct: number })[];
  multiplier: number;
  /** Per contract (using multiplier). Positive = you receive premium, negative = you pay. */
  netPremium: number;
  maxProfit: number | "unlimited";
  maxLoss: number;
  breakeven: number;
  /** Cash tied up per contract: collateral for short puts/spreads, premium for debits, share value for covered calls. */
  capital: number;
  returnOnCapitalPct?: number;
  annualizedPct?: number;
  probProfitPct: number;
  probMaxProfitPct?: number;
  expectedMove1SdPct: number;
  notes: string[];
};

const r2 = (x: number) => Math.round(x * 100) / 100;
const pct = (x: number) => Math.round(x * 1000) / 10;

/** Evaluate one structure. Legs must be ordered as the strategy expects (see pickLegs in server). */
export function evaluate(strategy: Strategy, S: number, dte: number, r: number, legs: Leg[], valuationT?: number): Evaluation {
  if (valuationT !== undefined && (!Number.isFinite(valuationT) || valuationT <= 0)) throw new Error("Positive finite option valuation time required.");
  const T = valuationT ?? Math.max(dte, 1) / 365;
  const m = legs[0]?.multiplier ?? 100;
  if (!Number.isFinite(m) || m <= 0 || legs.some((l) => (l.multiplier ?? 100) !== m)) {
    throw new Error("Option legs need the same positive contract multiplier.");
  }
  const [a, b] = legs as [Leg, Leg | undefined];
  const ivRef = legs.find((l) => l.action === "sell")?.iv ?? a.iv;
  const above = (x: number) => probAbove(S, x, T, r, ivRef);
  const notes: string[] = [];
  let e: Omit<Evaluation, "strategy" | "underlying" | "dte" | "legs" | "expectedMove1SdPct" | "notes" | "multiplier">;

  switch (strategy) {
    case "short_put": {
      const credit = a.price;
      const be = a.strike - credit;
      e = { netPremium: credit * m, maxProfit: credit * m, maxLoss: be * m, breakeven: be, capital: a.strike * m, probProfitPct: pct(above(be)), probMaxProfitPct: pct(above(a.strike)) };
      notes.push(`If assigned you own ${m} shares at an effective ${r2(be)} (${r2((be / S - 1) * 100)}% vs now).`);
      break;
    }
    case "covered_call": {
      const credit = a.price;
      e = { netPremium: credit * m, maxProfit: (a.strike - S + credit) * m, maxLoss: (S - credit) * m, breakeven: S - credit, capital: S * m, probProfitPct: pct(above(S - credit)), probMaxProfitPct: pct(above(a.strike)) };
      notes.push(`Needs ${m} shares per contract. Premium yield ${r2((credit / S) * 100)}% now; market-implied chance the shares are called away: ${pct(above(a.strike))}%.`);
      break;
    }
    case "long_call": {
      const debit = a.price;
      e = { netPremium: -debit * m, maxProfit: "unlimited", maxLoss: debit * m, breakeven: a.strike + debit, capital: debit * m, probProfitPct: pct(above(a.strike + debit)) };
      if (a.delta) notes.push(`Controls ~${Math.round(a.delta * m)} shares of exposure for ${r2(debit * m)} premium.`);
      break;
    }
    case "long_put": {
      const debit = a.price;
      e = { netPremium: -debit * m, maxProfit: (a.strike - debit) * m, maxLoss: debit * m, breakeven: a.strike - debit, capital: debit * m, probProfitPct: pct(1 - above(a.strike - debit)) };
      break;
    }
    case "call_debit_spread": {
      const debit = a.price - b!.price;
      const width = b!.strike - a.strike;
      e = { netPremium: -debit * m, maxProfit: (width - debit) * m, maxLoss: debit * m, breakeven: a.strike + debit, capital: debit * m, probProfitPct: pct(above(a.strike + debit)), probMaxProfitPct: pct(above(b!.strike)) };
      break;
    }
    case "put_credit_spread": {
      const credit = a.price - b!.price;
      const width = a.strike - b!.strike;
      e = { netPremium: credit * m, maxProfit: credit * m, maxLoss: (width - credit) * m, breakeven: a.strike - credit, capital: (width - credit) * m, probProfitPct: pct(above(a.strike - credit)), probMaxProfitPct: pct(above(a.strike)) };
      break;
    }
    case "put_debit_spread": {
      const debit = a.price - b!.price;
      const width = a.strike - b!.strike;
      e = { netPremium: -debit * m, maxProfit: (width - debit) * m, maxLoss: debit * m, breakeven: a.strike - debit, capital: debit * m, probProfitPct: pct(1 - above(a.strike - debit)), probMaxProfitPct: pct(1 - above(b!.strike)) };
      break;
    }
    case "call_credit_spread": {
      const credit = a.price - b!.price;
      const width = b!.strike - a.strike;
      e = { netPremium: credit * m, maxProfit: credit * m, maxLoss: (width - credit) * m, breakeven: a.strike + credit, capital: (width - credit) * m, probProfitPct: pct(1 - above(a.strike + credit)), probMaxProfitPct: pct(1 - above(a.strike)) };
      break;
    }
  }

  const gain = typeof e.maxProfit === "number" ? e.maxProfit : undefined;
  const roc = gain !== undefined && e.capital > 0 && e.netPremium > 0 ? gain / e.capital : undefined;
  if (legs.some((l) => l.bid !== undefined && l.ask !== undefined && l.ask - l.bid > Math.max(0.1, l.price * 0.15))) {
    notes.push("Wide bid/ask on at least one leg: use a limit order near mid, expect a worse fill.");
  }
  return {
    strategy,
    underlying: r2(S),
    multiplier: m,
    dte,
    legs: legs.map(({ iv, ...l }) => ({ ...l, price: r2(l.price), ivPct: Math.round(iv * 1000) / 10 })),
    ...e,
    netPremium: r2(e.netPremium),
    maxProfit: typeof e.maxProfit === "number" ? r2(e.maxProfit) : e.maxProfit,
    maxLoss: r2(e.maxLoss),
    breakeven: r2(e.breakeven),
    capital: r2(e.capital),
    ...(roc !== undefined ? { returnOnCapitalPct: pct(roc), annualizedPct: pct(valuationT === undefined ? (roc * 365) / Math.max(dte, 1) : roc / T) } : {}),
    expectedMove1SdPct: pct(ivRef * Math.sqrt(T)),
    notes,
  };
}

/** Bid/ask-side illustration at the quote time, never a promise of a fill. The five-minute
 * freshness window matches the quote cache; delayed and overnight quotes are not executable now. */
export function quoteExecution(l: { bid?: number; ask?: number; updated?: string; optionSymbol?: string; right?: string; strike?: number }, now = Date.now()) {
  const name = l.optionSymbol ?? `${l.right} ${l.strike}`;
  const reasons: string[] = [];
  const bidAsk = l.bid !== undefined && l.ask !== undefined && Number.isFinite(l.bid) && Number.isFinite(l.ask) && l.bid >= 0 && l.ask > 0;
  const crossed = bidAsk && l.bid! > l.ask!;
  if (!bidAsk) reasons.push(`${name}: no usable bid/ask.`);
  else if (crossed) reasons.push(`${name}: crossed bid/ask.`);
  const at = Date.parse(l.updated ?? "");
  if (!Number.isFinite(at)) reasons.push(`${name}: quote time unavailable.`);
  else if (at > now) reasons.push(`${name}: future quote (${l.updated}).`);
  else if (now - at > 5 * 60_000) reasons.push(`${name}: stale quote (${l.updated}).`);
  return { executable: reasons.length === 0, usablePrices: bidAsk && !crossed, reasons,
    quality: crossed ? "crossed" as const : !bidAsk ? "unavailable" as const : reasons.length ? "stale" as const : "executable" as const };
}

export function conservativeEvaluation(strategy: Strategy, S: number, dte: number, r: number, legs: Leg[], now = Date.now(), valuationT?: number) {
  if (valuationT !== undefined && (!Number.isFinite(valuationT) || valuationT <= 0)) throw new Error("Positive finite option valuation time required.");
  const reasons: string[] = [];
  let usablePrices = true;
  const priced = legs.map((l) => {
    const q = quoteExecution(l, now);
    if (!q.usablePrices) usablePrices = false;
    reasons.push(...q.reasons);
    return { ...l, price: l.action === "buy" ? l.ask! : l.bid! };
  });
  const evaluation = usablePrices ? evaluate(strategy, S, dte, r, priced, valuationT) : undefined;
  if (evaluation && (evaluation.maxLoss < 0 || evaluation.capital <= 0 || (typeof evaluation.maxProfit === "number" && evaluation.maxProfit < 0))) {
    reasons.push("Premium implies an impossible or inverted structure for the stated strategy.");
  }
  return { executable: reasons.length === 0, reasons, ...(evaluation ? { evaluation } : {}), priceBasis: "buy at ask, sell at bid", freshnessWindowSeconds: 300 };
}

export type ActivityContract = { optionSymbol: string; expiration: string; strike: number; side: "call" | "put"; updated?: string; volume?: number; openInterest?: number };
const activityNumber = (x: number | undefined): x is number => x !== undefined && Number.isFinite(x) && x >= 0;

/** Deduplicate contracts and align cumulative activity to one snapshot minute before adding it. */
export function summarizeOptionActivity(input: ActivityContract[]) {
  const unique = new Map<string, ActivityContract>();
  for (const row of input) {
    const prev = unique.get(row.optionSymbol);
    if (!prev || (row.updated ?? "") > (prev.updated ?? "")) unique.set(row.optionSymbol, row);
  }
  const timed = [...unique.values()].filter((r) => r.updated && Number.isFinite(Date.parse(r.updated)));
  const minute = timed.map((r) => r.updated!.slice(0, 16)).sort().at(-1);
  const aligned = timed.filter((r) => r.updated!.slice(0, 16) === minute);
  const totals = (rows: ActivityContract[]) => {
    const knownVolume = rows.reduce((s, r) => s + (activityNumber(r.volume) ? r.volume : 0), 0);
    const knownOi = rows.reduce((s, r) => s + (activityNumber(r.openInterest) ? r.openInterest : 0), 0);
    const volume = rows.length && rows.every((r) => activityNumber(r.volume)) ? knownVolume : null;
    const openInterest = rows.length && rows.every((r) => activityNumber(r.openInterest)) ? knownOi : null;
    return { contracts: rows.length, volume, openInterest, knownVolume, knownOpenInterest: knownOi, volumeToOpenInterest: volume !== null && openInterest !== null && openInterest > 0 ? Math.round(volume / openInterest * 1000) / 1000 : null };
  };
  const total = totals(aligned);
  const calls = totals(aligned.filter((r) => r.side === "call"));
  const puts = totals(aligned.filter((r) => r.side === "put"));
  const groups = (key: (r: ActivityContract) => string) => [...new Set(aligned.map(key))].sort().map((k) => {
    const rows = aligned.filter((r) => key(r) === k);
    const t = totals(rows);
    return { key: k, ...t, shareOfVolumePct: total.volume && t.volume !== null ? Math.round(t.volume / total.volume * 10000) / 100 : null };
  });
  const times = aligned.map((r) => r.updated!).sort();
  const strikes = groups((r) => `${r.expiration} ${r.strike}`).sort((a, b) => b.knownVolume - a.knownVolume || a.key.localeCompare(b.key));
  return {
    snapshotMinute: minute ? `${minute}:00.000Z` : null,
    quoteTimes: { earliest: times.at(0) ?? null, latest: times.at(-1) ?? null },
    coverage: { receivedContracts: input.length, duplicatesRemoved: input.length - unique.size, uniqueContracts: unique.size, alignedContracts: aligned.length, excludedOtherMinutes: timed.length - aligned.length, missingQuoteTime: unique.size - timed.length },
    total, calls, puts,
    callShareOfVolumePct: calls.volume !== null && total.volume ? Math.round(calls.volume / total.volume * 10000) / 100 : null,
    byExpiry: groups((r) => r.expiration), byStrike: strikes.slice(0, 20), strikeGroups: { total: strikes.length, shown: Math.min(20, strikes.length), selection: "Largest observed volume by expiry/strike; percentages use all aligned volume." },
    largestVolumeContracts: aligned.filter((r) => activityNumber(r.volume)).sort((a, b) => b.volume! - a.volume!).slice(0, 10).map((r) => ({ ...r, volumeToOpenInterest: activityNumber(r.openInterest) && r.openInterest > 0 ? Math.round(r.volume! / r.openInterest * 1000) / 1000 : null })),
    contracts: aligned,
  };
}

/** Changes use common contracts only; intraday cumulative volume needs the same session minute. */
export function compareOptionActivity(current: ActivityContract[], previous: ActivityContract[]) {
  const a = summarizeOptionActivity(current);
  const b = summarizeOptionActivity(previous);
  const prev = new Map(b.contracts.map((r) => [r.optionSymbol, r]));
  const common = a.contracts.filter((r) => prev.has(r.optionSymbol));
  const pairedOi = common.filter((r) => activityNumber(r.openInterest) && activityNumber(prev.get(r.optionSymbol)!.openInterest));
  const sameMinute = !!a.snapshotMinute && !!b.snapshotMinute && sessionClock(a.snapshotMinute).minute === sessionClock(b.snapshotMinute).minute;
  const pairedVol = common.filter((r) => activityNumber(r.volume) && activityNumber(prev.get(r.optionSymbol)!.volume));
  const priorVolume = pairedVol.reduce((s, r) => s + prev.get(r.optionSymbol)!.volume!, 0);
  const volume = pairedVol.reduce((s, r) => s + r.volume!, 0);
  return {
    previousSnapshotMinute: b.snapshotMinute, commonContracts: common.length, addedContracts: a.contracts.length - common.length, droppedContracts: b.contracts.length - common.length,
    oiComparedContracts: pairedOi.length, observedOpenInterestChange: pairedOi.length ? pairedOi.reduce((s, r) => s + r.openInterest! - prev.get(r.optionSymbol)!.openInterest!, 0) : null,
    volumeComparedContracts: sameMinute ? pairedVol.length : 0,
    volumeVsPreviousRatio: sameMinute && priorVolume > 0 ? Math.round(volume / priorVolume * 1000) / 1000 : null,
    volumeComparisonNote: sameMinute ? "Same snapshot minute, common contracts only." : "Different snapshot minutes: cumulative activity is not compared.",
  };
}

// Relative-volatility facts. Provider IVs are decimals; returned volatility and spreads are
// percentage points. No extrapolated smiles, missing observations or buying/selling verdicts.
export type VolatilityContract = {
  optionSymbol?: string; expiration: string; side: Right; strike: number;
  iv?: number; delta?: number; underlyingPrice: number; updated?: string;
  bid?: number; ask?: number;
};
const volRound = (x: number) => Math.round(x * 1000) / 1000;
const positive = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x) && x > 0;

/** Linear interpolation within observed endpoints only, retaining exact observations. */
function interpolate(points: { x: number; y: number }[], x: number): number | null {
  const sorted = points.sort((a, b) => a.x - b.x);
  const exact = sorted.find((p) => p.x === x);
  if (exact) return exact.y;
  const low = sorted.filter((p) => p.x < x).at(-1), high = sorted.find((p) => p.x > x);
  return low && high ? low.y + (high.y - low.y) * (x - low.x) / (high.x - low.x) : null;
}

export function volatilitySurface(contracts: VolatilityContract[], observedAt: string) {
  const unique = new Map<string, VolatilityContract>();
  for (const row of contracts) {
    const key = row.optionSymbol || `${row.expiration}:${row.side}:${row.strike}`;
    const old = unique.get(key);
    if (!old || (row.updated ?? "") > (old.updated ?? "")) unique.set(key, row);
  }
  const dated = [...unique.values()].filter((r) => r.updated && Number.isFinite(Date.parse(r.updated)) && Date.parse(r.updated) <= Date.parse(observedAt));
  const asOf = dated.map((r) => r.updated!).sort().at(-1) ?? null;
  const minute = asOf?.slice(0, 16);
  const aligned = dated.filter((r) => r.updated!.slice(0, 16) === minute);
  const usable = aligned.filter((r) => positive(r.iv) && positive(r.strike) && positive(r.underlyingPrice)
    && !(r.bid !== undefined && r.ask !== undefined && r.bid > r.ask));
  const marks = usable.map((r) => r.underlyingPrice).sort((a, b) => a - b);
  const underlying = marks.length ? (marks[Math.floor((marks.length - 1) / 2)]! + marks[Math.floor(marks.length / 2)]!) / 2 : null;
  const session = asOf ? sessionClock(asOf).date : null;
  const expiries = [...new Set(usable.map((r) => r.expiration))].filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d) && Number.isFinite(Date.parse(d)) && session && d > session).sort();
  const termStructure = expiries.map((expiration) => {
    const rows = usable.filter((r) => r.expiration === expiration);
    const atm = (side: Right) => interpolate(rows.filter((r) => r.side === side).map((r) => ({ x: r.strike, y: r.iv! })), underlying!);
    const delta25 = (side: Right) => interpolate(rows.filter((r) => r.side === side && r.delta !== undefined && Number.isFinite(r.delta)
      && (side === "call" ? r.delta > 0 && r.delta < 1 && r.strike >= underlying! : r.delta < 0 && r.delta > -1 && r.strike <= underlying!))
      .map((r) => ({ x: Math.abs(r.delta!), y: r.iv! })), 0.25);
    const call = atm("call"), put = atm("put"), call25 = delta25("call"), put25 = delta25("put");
    return { expiration, dte: Math.round((Date.parse(expiration) - Date.parse(session!)) / 864e5),
      atmIVPct: call !== null && put !== null ? volRound((call + put) * 50) : null,
      callAtmIVPct: call === null ? null : volRound(call * 100), putAtmIVPct: put === null ? null : volRound(put * 100),
      call25DeltaIVPct: call25 === null ? null : volRound(call25 * 100), put25DeltaIVPct: put25 === null ? null : volRound(put25 * 100),
      putMinusCall25DeltaPp: call25 !== null && put25 !== null ? volRound((put25 - call25) * 100) : null };
  });
  return { asOf, session, underlying, termStructure,
    coverage: { received: contracts.length, duplicatesRemoved: contracts.length - unique.size, dated: dated.length, excludedOtherMinutes: dated.length - aligned.length, usableIV: usable.length },
    ...(!termStructure.length ? { unavailable: "No timestamp-aligned positive provider IV observations for unexpired contracts." } : {}) };
}

/** Constant tenor interpolates total variance across expiries, never IV across changing maturities. */
export function constantTenorIV(surface: ReturnType<typeof volatilitySurface>, days = 30): number | null {
  const variance = interpolate(surface.termStructure.filter((r) => r.atmIVPct !== null).map((r) => ({ x: r.dte, y: (r.atmIVPct! / 100) ** 2 * r.dte })), days);
  return variance === null || days <= 0 ? null : volRound(Math.sqrt(variance / days) * 100);
}

/** N daily log returns, sample standard deviation, annualized with 252 trading sessions. */
export function realizedVolatility(rows: { date: string; close: number }[], sessions: 20 | 60, clock?: { date: string }[]) {
  const prices = [...new Map(rows.filter((r) => positive(r.close)).map((r) => [r.date, r])).values()].sort((a, b) => a.date.localeCompare(b.date));
  const dates = [...new Set((clock ?? prices).map((r) => r.date))].sort().slice(-(sessions + 1));
  const byDate = new Map(prices.map((r) => [r.date, r.close]));
  const missingDates = dates.filter((date) => !byDate.has(date));
  if (dates.length !== sessions + 1 || missingDates.length) return { sessions, asOf: dates.at(-1) ?? null, from: dates[0] ?? null, pct: null,
    unavailable: missingDates.length ? "Missing closes in the observed session window." : `Need ${sessions + 1} closes for ${sessions} returns.`, missingDates };
  const returns = dates.slice(1).map((date, i) => Math.log(byDate.get(date)! / byDate.get(dates[i]!)!));
  const mean = returns.reduce((a, b) => a + b, 0) / sessions;
  const variance = returns.reduce((sum, r) => sum + (r - mean) ** 2, 0) / (sessions - 1);
  return { sessions, asOf: dates.at(-1)!, from: dates[0]!, pct: volRound(Math.sqrt(variance * 252) * 100), continuity: clock ? "checked against observed benchmark sessions" : "local dates only; no external session clock" };
}

export function ivHistoryComparison(current: ReturnType<typeof volatilitySurface>, history: ReturnType<typeof volatilitySurface>[], days = 30) {
  const ivPct = constantTenorIV(current, days);
  const cutoff = current.session ? new Date(Date.parse(current.session) - 365 * 864e5).toISOString().slice(0, 10) : "";
  const bySession = new Map<string, ReturnType<typeof volatilitySurface>>();
  for (const snapshot of history) if (snapshot.session && current.session && snapshot.session < current.session && snapshot.session >= cutoff) {
    const old = bySession.get(snapshot.session);
    if (!old || (snapshot.asOf ?? "") > (old.asOf ?? "")) bySession.set(snapshot.session, snapshot);
  }
  const points = [...bySession.values()].sort((a, b) => a.session!.localeCompare(b.session!)).flatMap((s) => {
    const iv = constantTenorIV(s, days);
    return iv === null ? [] : [{ date: s.session!, ivPct: iv }];
  });
  const range = ivPct === null ? [] : [...points.map((p) => p.ivPct), ivPct];
  const low = range.length ? Math.min(...range) : null, high = range.length ? Math.max(...range) : null;
  return { tenorDays: days, asOf: current.asOf, ivPct, priorObservations: points.length, from: points[0]?.date ?? null, through: points.at(-1)?.date ?? null,
    excludedMissingTenor: bySession.size - points.length, minIVPct: low, maxIVPct: high,
    percentilePct: ivPct !== null && points.length ? volRound(points.filter((p) => p.ivPct < ivPct).length / points.length * 100) : null,
    rankPct: ivPct !== null && points.length && low !== high ? volRound((ivPct - low!) / (high! - low!) * 100) : null,
    ...(ivPct === null ? { unavailable: "No observed expiries bracketing the reference tenor; no extrapolation." } : !points.length ? { unavailable: "No prior comparable constant-tenor observations in the stored 365-calendar-day window." } : low === high ? { rankUnavailable: "Constant observed IV range." } : {}) };
}
