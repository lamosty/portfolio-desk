import { config } from "../config";
import { optionPositioning } from "../data/positioning";
import { optionInputs } from "../calc/option-inputs";
import { bars } from "../data/bars";
import { budgetStatus, earnings, incomeChain, optionActivity, optionChain, qualifySelectedOptions, selectedOptionQuote, optionRelativeValue, relativeValueChain, type OptionRow } from "../data/marketdata";
import { earningsWindow } from "../data/earnings";
import { sessionClock } from "../data/volume";
import { round } from "../calc/indicators";
import { bsPrice, conservativeEvaluation, evaluate, quoteExecution, type Leg, type Strategy } from "../calc/options";
import { addDays } from "../mirror";
import { accountView, candidateSymbols, DIRECTION, EARNINGS_DATE_NOTE, optionEarningsRisk } from "./shared";


// ---------- options ----------

const PUT_STRATS: Strategy[] = ["short_put", "long_put", "put_credit_spread", "put_debit_spread"];

function chainWindow(spot: number, dte: number): [number, number] {
  const w = dte <= 60 ? 0.2 : dte <= 180 ? 0.35 : 0.5;
  return [spot * (1 - w), spot * (1 + w)];
}

function spotFor(sym: string): number {
  const last = bars(sym).at(-1);
  if (!last) throw new Error(`No local bars for ${sym}; cannot size the strike window.`);
  return last.close;
}

export async function optionChainTool(args: { mode?: "positioning"; symbol?: string; side?: "call" | "put"; dte?: number; expiration?: string; activity?: boolean; relativeValue?: boolean; income?: "covered_call" | "short_put"; cashPctNav?: number; symbols?: string[]; universe?: "holdings"; expiryFrom?: string; expiryTo?: string; fetch?: boolean }) {
  if (args.mode === "positioning") {
    if (args.relativeValue || args.income || args.activity || args.side || args.expiration || args.dte || args.expiryFrom || args.expiryTo) throw new Error("Positioning uses both sides of the nearest three expirations; choose one option_chain mode.");
    const symbols = await candidateSymbols(args);
    if (!symbols.length) throw new Error("Positioning needs symbol, symbols or universe='holdings'.");
    const rows = [];
    for (const sym of symbols) rows.push(await optionPositioning(sym, args.fetch));
    return { mode: "positioning", rows, costEstimate: { maxNewCredits: args.fetch ? symbols.length : 0, refreshCreditsPerSymbol: 1 }, budget: budgetStatus() };
  }
  if (args.relativeValue) {
    if (args.income || args.activity) throw new Error("Choose relativeValue, income or activity for this basket.");
    const symbols = await candidateSymbols(args);
    if (!symbols.length) throw new Error("Relative value needs symbol, symbols or universe='holdings'.");
    const today = sessionClock(new Date().toISOString()).date;
    const from = args.expiryFrom ?? today, to = args.expiryTo ?? addDays(today, Math.max(180, (args.dte ?? 30) + 90));
    if (to < from) throw new Error("Expiry end precedes start.");
    const costEstimate = { candidates: symbols, expiryRange: { from, to }, mode: "cached", maxNewRequests: symbols.length, maxNewCredits: symbols.length, planAllowanceRequestsPerDay: 10_000,
      note: "Default reads stored chain-IV histories and EOD bars for zero credits. Optional fetch=true refreshes one cached both-side chain/name, without prices or per-contract requests. Desk budget and provider reserve still apply." };
    const rows = [];
    for (const sym of symbols) {
      let current: OptionRow[] | undefined, refreshUnavailable: string | undefined;
      if (args.fetch) try { current = await relativeValueChain(sym, from, to); } catch (e) { refreshUnavailable = (e as Error).message; }
      rows.push({ ...optionRelativeValue(sym, { current, tenorDays: args.dte ?? 30, from, to }), ...(refreshUnavailable ? { refreshUnavailable } : {}) });
    }
    return { relativeValue: true, rows, costEstimate, budget: budgetStatus(), ...(!args.fetch ? { next: "Stored data shown with its dates. Use the same arguments with fetch=true for the optional cached refresh at the previewed cost." } : {}) };
  }
  if (args.income) {
    if (args.activity) throw new Error("Choose income or activity for this basket.");
    const now = Date.now();
    const today = sessionClock(new Date(now).toISOString()).date;
    const from = args.expiryFrom ?? addDays(today, 14);
    const to = args.expiryTo ?? addDays(today, 56);
    if (from < addDays(today, 14) || to > addDays(today, 56) || to < from) throw new Error("Income expiries must be inside the next 2–8 weeks.");
    let accountError: string | undefined;
    const acct = await accountView().catch((e) => { accountError = (e as Error).message; return undefined; });
    const covered = args.income === "covered_call";
    const shares = new Map<string, number>();
    const pledged = new Map<string, number>();
    for (const h of acct?.holdings ?? []) {
      if (h.assetClass === "STK" && h.currency === "USD") shares.set(h.symbol, (shares.get(h.symbol) ?? 0) + h.quantity);
      if (h.currency === "USD" && h.option && ["C", "CALL"].includes(h.option.right.toUpperCase()) && h.quantity < 0) {
        const sym = h.option.underlying;
        pledged.set(sym, (pledged.get(sym) ?? 0) + Math.abs(h.quantity) * h.option.multiplier);
      }
    }
    const requested = [...new Set([...(args.symbols ?? []), ...(args.symbol ? [args.symbol] : [])].map((s) => s.trim().toUpperCase()).filter(Boolean))];
    const candidates = covered ? requested.length ? requested : [...shares.keys()] : await candidateSymbols(args);
    const excluded: { symbol: string; reason: string }[] = [];
    const symbols = candidates.filter((sym) => {
      if (!covered || (shares.get(sym) ?? 0) - (pledged.get(sym) ?? 0) >= 100) return true;
      excluded.push({ symbol: sym, reason: "Fewer than 100 unpledged USD-listed shares in the covered account." });
      return false;
    });
    const costEstimate = { candidates: symbols, expiryRange: { from, to }, mode: "cached", maxNewRequests: symbols.length * 2, maxNewCredits: symbols.length * 2, planAllowanceRequestsPerDay: 10_000,
      note: "One cached chain with bid/ask and one earnings request per unique symbol. Cache hits cost zero; no per-contract live/delayed requests. Preview fetches no paid market data." };
    const context = { income: args.income, expiryRange: { from, to }, cashBudgetPctNav: args.cashPctNav ?? null, excluded,
      account: acct ? { source: acct.source, asOf: acct.asOf, ...(acct.note ? { note: acct.note } : {}) } : { unavailable: accountError }, costEstimate };
    if (!args.fetch) return { ...context, budget: budgetStatus(), next: symbols.length ? "Use the same arguments with fetch=true to retrieve this income basket." : covered ? acct ? "No eligible covered-call holdings in the covered account." : "Account unavailable; covered-share eligibility could not be checked." : "Pass put candidate symbols (or universe=holdings); cashPctNav sizes a cash budget, it does not choose names." };
    const fx = acct?.baseCurrency === "USD" ? 1 : acct?.fxToBase.USD;
    const nav = acct?.navBase;
    const navPct = (usd: number) => nav !== undefined && Number.isFinite(nav) && nav > 0 && fx !== undefined && Number.isFinite(fx) && fx > 0 ? usd * fx / nav * 100 : undefined;
    const rows = [];
    for (const sym of symbols) {
      try {
        const chain = await incomeChain(sym, covered ? "call" : "put", from, to);
        const unique = new Map<string, OptionRow>();
        for (const row of chain) {
          const old = unique.get(row.optionSymbol);
          if (!old || (row.updated ?? "") > (old.updated ?? "")) unique.set(row.optionSymbol, row);
        }
        let earningsRows: Awaited<ReturnType<typeof earnings>> | undefined;
        let earningsError: string | undefined;
        try { earningsRows = await earnings(sym); } catch (e) { earningsError = (e as Error).message; }
        const contracts = [...unique.values()].filter((row) => row.side === (covered ? "call" : "put") && row.expiration >= from && row.expiration <= to && Number.isFinite(row.strike) && row.strike > 0).sort((a, b) => a.expiration.localeCompare(b.expiration) || a.strike - b.strike).map((row) => {
          const dte = Math.round((Date.parse(row.expiration) - Date.parse(today)) / 864e5);
          const q = quoteExecution(row);
          const positiveBid = row.bid !== undefined && Number.isFinite(row.bid) && row.bid > 0;
          const executable = q.executable && positiveBid;
          const underlying = row.underlyingPrice > 0 && Number.isFinite(row.underlyingPrice) ? row.underlyingPrice : undefined;
          const premiumPct = positiveBid && underlying ? row.bid! / underlying * 100 : undefined;
          const collateralPct = covered ? undefined : navPct(row.strike * row.multiplier);
          const calendar = earningsRows ? earningsWindow(earningsRows, row.expiration) : undefined;
          return { optionSymbol: row.optionSymbol, strike: row.strike, expiry: row.expiration, dte, delta: round(row.delta, 3) ?? null, multiplier: row.multiplier,
            quotedAt: row.updated ?? null, source: row.source, fieldSources: row.fieldSources, priceBasis: "bid", premiumUnit: "USD/share", quoteQuality: !positiveBid && q.quality === "executable" ? "unavailable" : q.quality, executable,
            quoteIssues: [...q.reasons, ...(!positiveBid ? ["No positive bid to receive."] : [])], bid: row.bid ?? null, ask: row.ask ?? null,
            executablePremium: executable ? row.bid! : null,
            premiumPctUnderlying: executable ? round(premiumPct, 3) ?? null : null,
            annualizedPremiumPctUnderlying: executable && premiumPct !== undefined ? round(premiumPct * 365 / dte, 3) : null,
            observedBidPremiumPctUnderlying: round(premiumPct, 3) ?? null,
            observedBidAnnualizedPctUnderlying: premiumPct !== undefined ? round(premiumPct * 365 / dte, 3) : null,
            distanceToStrikePct: underlying ? round((row.strike / underlying - 1) * 100, 3) : null,
            ...(covered ? { coveredContractsAvailable: Math.floor(Math.max(0, (shares.get(sym) ?? 0) - (pledged.get(sym) ?? 0)) / row.multiplier) } : {
              collateralPctNav: round(collateralPct, 3) ?? null,
              ...(collateralPct === undefined ? { collateralUnavailable: "NAV or USD-to-base FX unavailable; no parity assumed." } : {}),
              contractsWithinCashBudget: args.cashPctNav !== undefined && collateralPct !== undefined && collateralPct > 0 ? Math.floor(args.cashPctNav / collateralPct) : null,
            }),
            ...(calendar ?? { earningsBeforeExpiry: null, spansEarnings: null }),
          };
        });
        rows.push({ symbol: sym, contracts, coverage: { receivedContracts: chain.length, duplicatesRemoved: chain.length - unique.size, shownContracts: contracts.length, excludedOutsideWindowOrSide: unique.size - contracts.length }, ...(earningsError ? { earningsUnavailable: earningsError } : {}) });
      } catch (e) { rows.push({ symbol: sym, unavailable: (e as Error).message }); }
    }
    return { ...context, rows, budget: budgetStatus(), method: "Standard 100-share contracts; one-contract gross put collateral is strike × multiplier, before premium. Premium ratios use the underlying in the same contract snapshot; annualized is simple premium/underlying × 365/calendar days, not a forecast or total return. Gross premium includes intrinsic value; distance is signed (strike/underlying − 1). Earnings between today and each expiry are flagged, including dates before the two-week expiry range. Cached or overnight quotes can be stale: observed bid ratios remain dated illustrations; executable premium needs uncrossed, positive bid/ask and a quote no older than five minutes. Share coverage subtracts outstanding short-call commitments; long calls are not assumed to release pledged shares. All covered-share capacities and cash-budget capacities are alternatives, not additive across the basket. A passed cashPctNav is caller-designated cash, not verified settled USD or unencumbered buying power.", earningsDateNote: EARNINGS_DATE_NOTE };
  }
  if (args.activity) {
    if (args.expiration || args.side || args.dte !== undefined) throw new Error("Activity uses both sides over expiryFrom/expiryTo; expiration, side and dte are not supported. Use expiryFrom/expiryTo for the activity window, or omit activity for a single-expiry chain.");
    const symbols = await candidateSymbols(args);
    if (!symbols.length) throw new Error("Activity needs symbols or universe='holdings'.");
    const today = sessionClock(new Date().toISOString()).date;
    const from = args.expiryFrom ?? today;
    const to = args.expiryTo ?? new Date(Date.parse(`${from}T12:00:00Z`) + 45 * 864e5).toISOString().slice(0, 10);
    if (to < from) throw new Error("Expiry end precedes start.");
    const costEstimate = { candidates: symbols, expiryRange: { from, to }, mode: "cached", maxNewRequests: symbols.length, maxNewCredits: symbols.length, planAllowanceRequestsPerDay: 10_000,
      note: "One cached chain request per unique symbol, both sides/all strikes; live/delayed chain pricing is per contract and is not used here. Cache hits cost zero. Desk budget and provider remaining balance still apply." };
    if (!args.fetch) return { activity: true, costEstimate, budget: budgetStatus(), next: "Use the same arguments with fetch=true to retrieve this basket." };
    const rows: unknown[] = [];
    for (const sym of symbols) {
      try { rows.push(await optionActivity(sym, from, to)); }
      catch (e) { rows.push({ symbol: sym, unavailable: (e as Error).message }); }
    }
    return { activity: true, costEstimate, rows, budget: budgetStatus() };
  }
  if (!args.symbol || !args.side) throw new Error("A single-expiry chain needs symbol and side; activity=true accepts candidate lists.");
  const sym = args.symbol.toUpperCase();
  const spot = spotFor(sym);
  const dte = args.dte ?? 30;
  const rows = await optionChain(sym, { side: args.side, dte, expiration: args.expiration, strikeRange: chainWindow(spot, dte) });
  if (!rows.length) return { symbol: sym, note: "No contracts returned for that expiration/side." };
  const S = rows[0]!.underlyingPrice || spot;
  const T = Math.max(rows[0]!.dte, 1) / 365;
  const near = [...rows].sort((a, b) => Math.abs(a.strike - S) - Math.abs(b.strike - S)).slice(0, 25).sort((a, b) => a.strike - b.strike);
  const volatility = optionRelativeValue(sym, { tenorDays: dte });
  return {
    symbol: sym,
    underlying: S, underlyingSource: rows[0]!.fieldSources?.underlyingPrice ?? rows[0]!.source ?? "local_daily_bars", underlyingAt: rows[0]!.fieldTimes?.underlyingPrice ?? rows[0]!.updated,
    expiration: rows[0]!.expiration,
    dte: rows[0]!.dte,
    updated: rows[0]!.updated,
    volatility,
    ...await optionEarningsRisk(sym, rows[0]!.expiration),
    rows: near.map((r) => ({
      optionSymbol: r.optionSymbol,
      updated: r.updated,
      source: r.source, fieldSources: r.fieldSources, receivedAt: r.receivedAt, fieldTimes: r.fieldTimes, volumeUnit: r.volumeUnit, marketDataType: r.marketDataType, fallbackReason: r.fallbackReason,
      bid: r.bid, ask: r.ask, gamma: r.gamma, vega: r.vega, theta: r.theta,
      multiplier: r.multiplier,
      multiplierSource: r.multiplierSource,
      strike: r.strike,
      delta: round(r.delta, 3),
      ivPct: r.iv ? round(r.iv * 100, 1) : undefined,
      ivMinusRV20Pp: r.iv !== undefined && Number.isFinite(r.iv) && r.iv > 0 && volatility.realizedVolatility.rv20.pct !== null ? round(r.iv * 100 - volatility.realizedVolatility.rv20.pct, 3) : null,
      ivMinusRV60Pp: r.iv !== undefined && Number.isFinite(r.iv) && r.iv > 0 && volatility.realizedVolatility.rv60.pct !== null ? round(r.iv * 100 - volatility.realizedVolatility.rv60.pct, 3) : null,
      modelMid: r.iv ? round(bsPrice(S, r.strike, T, config().riskFreeRate, r.iv, r.side)) : undefined,
      openInterest: r.openInterest,
      volume: r.volume,
    })),
    note: "modelMid is priced from the contract's implied vol, not a live quote; options_calc fetches real bid/ask for the legs it uses.",
    budget: budgetStatus(),
  };
}

const DEFAULT_DELTA: Record<Strategy, number> = {
  short_put: 0.25, covered_call: 0.25, long_call: 0.5, long_put: 0.5,
  call_debit_spread: 0.5, put_credit_spread: 0.3, put_debit_spread: 0.5, call_credit_spread: 0.3,
};

export async function optionsCalc(args: { symbol: string; strategy: Strategy; dte?: number; expiration?: string; strike?: number; targetDelta?: number; width?: number; secondStrike?: number; contracts?: number }) {
  const n = args.contracts === undefined ? 1 : args.contracts;
  if(typeof n!=="number" || !Number.isInteger(n) || n<1 || n>100)throw new Error("Option contract count must be an integer from 1 to 100; no acquisition performed.");
  if (args.secondStrike !== undefined && args.width !== undefined) throw new Error("Choose secondStrike or width, not both; no structure was priced.");
  const sym = args.symbol.toUpperCase();
  const right = PUT_STRATS.includes(args.strategy) ? "put" : "call";
  const spot = spotFor(sym);
  const dte = args.dte ?? 30;
  const strikeRange = chainWindow(spot, dte);
  // Keep explicitly requested legs inside the query, even outside the default spot window.
  const explicit = [args.strike, args.secondStrike].filter((k): k is number => k !== undefined);
  if (args.width !== undefined) {
    const anchor = args.strike;
    if (anchor !== undefined) explicit.push(anchor - args.width, anchor + args.width);
    else { strikeRange[0] = Math.max(0.01, strikeRange[0] - args.width); strikeRange[1] += args.width; }
  }
  if (explicit.length) { strikeRange[0] = Math.max(0.01, Math.min(strikeRange[0], Math.min(...explicit) - spot * 0.05)); strikeRange[1] = Math.max(strikeRange[1], Math.max(...explicit) + spot * 0.05); }
  const chain = (await optionChain(sym, { side: right, dte, expiration: args.expiration, strikeRange }))
    .filter((r) => r.side === right && (!args.expiration || r.expiration === args.expiration));
  if (!chain.length) throw new Error(`No ${right} contracts for ${sym} near ${args.expiration ?? `${dte} days`}.`);
  const discoverySpot = chain[0]!.underlyingPrice || spot;

  const byDelta = (d: number) => chain.filter((r) => r.delta !== undefined).reduce((best, r) => (Math.abs(Math.abs(r.delta!) - d) < Math.abs(Math.abs(best.delta ?? 9) - d) ? r : best), chain[0]!);
  const first = args.strike !== undefined ? chain.find((r) => r.strike === args.strike) : byDelta(args.targetDelta ?? DEFAULT_DELTA[args.strategy]);
  const nearest = (target: number, rows: OptionRow[]) => {
    const strikes = [...new Set(rows.map((r) => r.strike))].sort((a, b) => a - b);
    const below = strikes.filter((k) => k < target).at(-1);
    const above = strikes.find((k) => k > target);
    return [below, above].filter((k) => k !== undefined).join(", ") || "none";
  };
  if (!first) throw new Error(`Requested ${right} strike ${args.strike} is not available in the returned chain for ${sym}; no substitute was priced. Nearest listed strikes in this chain: ${nearest(args.strike!, chain)}.`);

  const spread = args.strategy.includes("spread");
  let second: OptionRow | undefined;
  if (spread) {
    const width = args.width ?? Math.max(1, Math.round(discoverySpot * 0.05));
    const up = args.strategy === "call_debit_spread" || args.strategy === "call_credit_spread";
    const target = args.secondStrike ?? (up ? first.strike + width : first.strike - width);
    const candidates = chain.filter((r) => r.expiration === first.expiration && (up ? r.strike > first.strike : r.strike < first.strike));
    if (args.secondStrike !== undefined || args.width !== undefined) {
      second = candidates.find((r) => r.strike === target);
      if (!second) throw new Error(`Requested second ${right} strike ${target} is not available in the spread direction for ${sym} on ${first.expiration} in the returned chain; no substitute was priced. Nearest listed strikes in the spread direction: ${nearest(target, candidates)}.`);
    } else {
      second = candidates.reduce<OptionRow | undefined>((best, r) => (!best || Math.abs(r.strike - target) < Math.abs(best.strike - target) ? r : best), undefined);
    }
    if (!second) throw new Error("No second strike available in that direction for the spread.");
  }

  const r = config().riskFreeRate;
  const firstAction: Leg["action"] = ["short_put", "covered_call", "put_credit_spread", "call_credit_spread"].includes(args.strategy) ? "sell" : "buy";
  await qualifySelectedOptions(second ? [first, second] : [first], sym);
  const selected = [{ row:first, quote:await selectedOptionQuote(first,sym), action:firstAction }];
  if (second) selected.push({row:second,quote:await selectedOptionQuote(second,sym),action:firstAction === "sell" ? "buy" : "sell"});
  // All enrichment settles before the one valuation clock; nothing is awaited below it.
  const acct = await accountView().catch(() => undefined);
  const earningsRisk = await optionEarningsRisk(sym, first.expiration);
  const volatility = optionRelativeValue(sym, { tenorDays:dte });
  const evaluatedAt = Date.now();
  const inputs = optionInputs(selected,sym,evaluatedAt,r);
  const selection = { basis:"discovery only; not current valuation or achieved target delta", rows:[first,...(second?[second]:[])].map(row=>({optionSymbol:row.optionSymbol,expiration:row.expiration,strike:row.strike,source:row.source,updated:row.updated,fieldSources:row.fieldSources,fieldTimes:row.fieldTimes})) };
  const base = {symbol:sym,expiration:first.expiration,contracts:n,...earningsRisk,volatility,selection,inputs,budget:budgetStatus(evaluatedAt)};
  if (!inputs.ok) return {...base,status:"unavailable",reason:inputs.reason,...(inputs.detail ? { detail:inputs.detail } : {})};
  const {S,T,legs} = inputs;
  // Last-close values stay readable after hours but are marked stale so no alarm, reprice or order accepts them.
  const lastClose = "basis" in inputs ? {basis:inputs.basis,asOf:inputs.asOf,label:inputs.label} : undefined;
  const logQuality = lastClose ? "stale" : "mid-only";
  const ev = evaluate(args.strategy,S,inputs.dte,r,legs,T);
  const conservative = conservativeEvaluation(args.strategy,S,inputs.dte,r,legs,evaluatedAt,T);
  const invalidStructure = [ev,conservative.evaluation].some(e=>e && (e.maxLoss<0 || e.capital<=0 || (typeof e.maxProfit === "number" && e.maxProfit<0)
    || [e.maxLoss,e.capital,e.netPremium,e.breakeven,e.probProfitPct,e.expectedMove1SdPct,e.probMaxProfitPct,e.annualizedPct,e.returnOnCapitalPct,typeof e.maxProfit === "number" ? e.maxProfit : undefined].some(v=>v!==undefined&&!Number.isFinite(v))
    || e.legs.some(l=>![l.price,l.ivPct,...(l.delta===undefined?[]:[l.delta])].every(Number.isFinite))));
  if (invalidStructure) return {...base,status:"unavailable",reason:"selected_premium_structure_invalid"};
  const nav = acct?.navBase;
  const fx = acct?.baseCurrency === "USD" ? 1 : acct?.fxToBase.USD;
  if(nav!=null && (typeof nav!=="number" || !Number.isFinite(nav) || nav<=0) || fx!=null && (typeof fx!=="number" || !Number.isFinite(fx) || fx<=0))return {...base,status:"unavailable",reason:"account_sizing_inputs_invalid"};
  const sizingAvailable=nav!=null && fx!=null;
  const navRatio = (amount: number) => sizingAvailable ? round((amount * n * fx! / nav!) * 100) : null;
  const totals = (e: typeof ev) => ({
    netPremium: round(e.netPremium * n), maxProfit: typeof e.maxProfit === "number" ? round(e.maxProfit * n) : e.maxProfit,
    maxLoss: round(e.maxLoss * n), capital: round(e.capital * n),
    capitalPctNav: navRatio(e.capital), maxLossPctNav: navRatio(e.maxLoss),
  });
  const midTotals=totals(ev), conservativeTotals=conservative.evaluation?totals(conservative.evaluation):undefined;
  const validTotals=(t:typeof midTotals)=>[t.netPremium,t.maxLoss,t.capital,...(t.maxProfit==="unlimited"?[]:[t.maxProfit]),...(sizingAvailable?[t.capitalPctNav,t.maxLossPctNav]:[])].every(v=>typeof v==="number"&&Number.isFinite(v));
  if(!validTotals(midTotals) || conservativeTotals && !validTotals(conservativeTotals))return {...base,status:"unavailable",reason:"derived_option_totals_or_sizing_nonfinite"};
  return {
    ...base,status:lastClose?"last_close":"current",...lastClose,...ev,
    legs: ev.legs.map((l,index)=>({...l,
      ivMinusRV20Pp: volatility.realizedVolatility.rv20.pct !== null ? round(legs[index]!.iv*100-volatility.realizedVolatility.rv20.pct,3) : null,
      ivMinusRV60Pp: volatility.realizedVolatility.rv60.pct !== null ? round(legs[index]!.iv*100-volatility.realizedVolatility.rv60.pct,3) : null,
    })),
    priceBasis:"mid illustration",totals:midTotals,sizing:{available:sizingAvailable,...(!sizingAvailable?{reason:"Account NAV or compatible FX unavailable"}:{})},
    conservative:{...conservative,...(conservative.evaluation?{totals:conservativeTotals}:{})},
    forLogIdea:{direction:DIRECTION[args.strategy],expiry:first.expiration,contracts:n,priceQuality:logQuality,legs:legs.map(l=>({
      action:l.action,right:l.right,strike:l.strike,price:round(l.price)!,priceSource:l.priceSource,dataSource:l.dataSource,fieldSources:l.fieldSources,fieldTimes:l.fieldTimes,
      priceBasis:"mid",priceQuality:logQuality,quotedAt:l.updated,
    }))},
    method:"Selected standard US stock/ETF contracts only. Fresh sides and common underlying are rechecked at one final clock; IV is a compatible observed input or a labelled European-model inversion. Mid and bid/ask-side outputs are illustrations, not guaranteed fills; probabilities are market-implied, not forecasts.",
  };
}
