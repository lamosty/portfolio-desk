import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { config } from "../config";
import { bars } from "../data/bars";
import { statementDate } from "../data/account-readings";
import { BetCardMarketBusyError, betCardChains, budgetStatus, selectedOptionQuote, quote, type OptionQuote, type OptionRow } from "../data/marketdata";
import { quoteSession, quoteTiming, usRegularCloseMinute } from "../data/volume";
import { betDirection, calculateBetCard, nearestStrikeIV, validateBetCard, type BetCardArgs } from "../calc/bet-card";
import { fieldObservation, lastRegularClose, optionInputs, premiumObservation, quoteContractMatches, selectedContract, selectedContractIdentity, usableSelectedQuote } from "../calc/option-inputs";
import { sessionInstant } from "../price-watch-model";
import { bsDelta } from "../calc/options";
import { horizonBand, nyDate, recordKind } from "../grade";
import { savedRecordByKind } from "./scoreboard";
import { hiddenBet } from "../drivers";
import { signsCovering } from "../signs";
import { type AccountView, accountView } from "./shared";
import { freshnessFields } from "../data/freshness";

/** The spot's own time from whichever evidence chose it (stock quote, chain underlying or
 * spread observations); late during US regular hours (src/data/freshness.ts). Choice unchanged. */
export function currentPriceFreshness(priceEvidence: unknown, now?: string) {
  const pe = priceEvidence as { underlying?: { at?: string; updated?: string }; updated?: string;
    timing?: { snapshotUpdatedAt?: string | null; lastTrade?: { at?: string | null } } } | undefined;
  const at = pe?.underlying?.at ?? pe?.underlying?.updated ?? pe?.timing?.snapshotUpdatedAt ?? pe?.updated ?? pe?.timing?.lastTrade?.at;
  const { asOf, ...late } = freshnessFields(at, now);
  return { currentPriceAsOf: asOf, ...late };
}


/** A card describes a hypothetical addition, never an instruction or an executed position. */
/** Signs ride on the returned card only; the archived card stays the market's odds. */
export async function betCard(args: BetCardArgs) {
  const card = await computeBetCard(args), signs = signsCovering(card.symbol);
  const record = args.lean ? (() => {
    const at = "timestamp" in card ? card.timestamp : new Date(Date.now()).toISOString(), day = nyDate(at);
    const days = (Date.parse(`${args.horizon}T00:00:00Z`) - Date.parse(`${day}T00:00:00Z`)) / 864e5;
    const down = betDirection(args.position) === "down", position = args.position;
    const action = position.kind === "shares" ? "buy" : position.kind !== "vertical_spread" ? position.kind
      : down ? position.legs[0]?.right === "put" ? "put_debit_spread" : "call_credit_spread"
        : position.legs[0]?.right === "put" ? "put_credit_spread" : "call_debit_spread";
    const kind = recordKind({ id: "card", symbol: card.symbol, action, direction: down ? "short" : "long", origin: "desk", source: "interactive",
      createdAt: at, horizonDays: days, thesis: args.lean!.reason, deskView: args.lean!.action === "buy" ? "act" : args.lean!.action === "dont-buy" ? "skip" : "wait" });
    if (!kind) return undefined;
    const band = horizonBand(days), { line, coinFlip } = savedRecordByKind()[kind][band];
    return { kind, band, line, coinFlip };
  })() : undefined;
  return { ...card, ...(signs ? { warningSigns: signs } : {}), ...(record ? { record } : {}) };
}

async function computeBetCard(args: BetCardArgs) {
  const symbol = args.symbol.trim().toUpperCase();
  const input = { ...args, symbol, includeHolding: args.includeHolding ?? true };
  const unavailable = (reason: string) => ({ symbol, horizon: args.horizon, status: "unavailable" as const, reason, budget: budgetStatus() });
  const invalid = validateBetCard(input);
  if (invalid) return unavailable(invalid);
  const closeMinute = usRegularCloseMinute(args.horizon);
  if (closeMinute === undefined) return unavailable("Horizon must be a US trading day with a known regular close.");
  const horizonAt = sessionInstant(args.horizon, closeMinute);
  if (horizonAt <= Date.now()) return unavailable("Horizon must be in the future.");
  try {
    const p = input.position;
    const side = p.kind === "vertical_spread" ? p.legs[0].right : p.kind === "long_put" || p.kind === "short_put" ? "put" : "call";
    const hint = bars(symbol).at(-1)?.close ?? (args.target + args.exit) / 2;
    const positionStrikes = p.kind === "shares" ? [] : p.kind === "vertical_spread" ? p.legs.map(l => l.strike) : [p.strike];
    const strikes = [hint * .65, hint * 1.35, args.target, args.exit, ...positionStrikes];
    const { chains, qualify } = await betCardChains(symbol, args.horizon, side, [Math.max(.01, Math.min(...strikes)), Math.max(...strikes)], [args.target, args.exit, ...positionStrikes]);
    if (!chains.length || chains.some(rows => !rows.length)) return unavailable(`No listed standard ${symbol} ${side} chains bracket ${args.horizon}.`);
    let spot: number | undefined;
    let priceEvidence: unknown;
    const selectedRows: OptionRow[] = [];
    let lastClose: { basis: "last-close"; asOf: string; label: string } | undefined;
    if (p.kind === "shares") {
      const q = await quote(symbol);
      spot = q.last ?? (q.bid !== undefined && q.ask !== undefined && q.bid <= q.ask ? (q.bid + q.ask) / 2 : undefined);
      priceEvidence = { basis: q.last !== undefined ? "stock_last" : "stock_bid_ask_mid", source: q.source,
        updated: q.updated, timing: quoteTiming(q), fieldSources: q.fieldSources, fieldTimes: q.fieldTimes };
    } else {
      for (const strike of positionStrikes) {
        const row = chains.flat().find(row => row.expiration === p.expiration && row.strike === strike && row.side === side);
        if (!row) return unavailable(`No listed ${symbol} ${p.expiration} ${side} at strike ${strike} in the selected chains.`);
        selectedRows.push(row);
      }
      const row = p.kind === "vertical_spread" ? [...selectedRows].filter(r => Number.isFinite(r.underlyingPrice) && r.underlyingPrice! > 0
        && Number.isFinite(Date.parse(r.fieldTimes?.underlyingPrice ?? r.updated ?? "")))
        .sort((a, b) => Date.parse(b.fieldTimes?.underlyingPrice ?? b.updated!) - Date.parse(a.fieldTimes?.underlyingPrice ?? a.updated!) || a.strike - b.strike)[0] : selectedRows[0]!;
      spot = row?.underlyingPrice ?? (p.kind === "vertical_spread" ? hint : undefined);
      priceEvidence = { basis: "option_chain_underlying", source: row?.fieldSources?.underlyingPrice ?? row?.source,
        updated: row?.fieldTimes?.underlyingPrice ?? row?.updated };
    }
    if (spot === undefined || !Number.isFinite(spot) || spot <= 0) return unavailable("Current underlying price is unavailable.");
    const qualifiedRows = new Set<OptionRow>();
    for (const rows of chains) {
      const required = new Set<OptionRow>();
      for (const level of [spot, args.target, args.exit]) {
        const chosen = nearestStrikeIV(rows, level, spot);
        const row = rows.find(r => r.strike === chosen.strike && r.side === chosen.side && r.iv === chosen.iv);
        if (!row) return unavailable(`No matching ${symbol} ${rows[0]!.expiration} ${side} at strike ${chosen.strike} for the implied volatility used.`);
        required.add(row);
      }
      for (const row of selectedRows) if (row.expiration === rows[0]!.expiration) required.add(row);
      const selected = rows.filter(row => required.has(row));
      await qualify(selected);
      for (const row of selected) qualifiedRows.add(row);
      const identityAt = Date.now();
      const identityFailure = (row: OptionRow) => row.identityUnavailable ?? selectedContractIdentity(row, symbol, identityAt).unavailable;
      const positionFailure = selectedRows.filter(row => required.has(row)).map(identityFailure).find(Boolean);
      if (positionFailure) return unavailable(positionFailure);
      for (const row of selected) {
        if (p.kind === "vertical_spread" && !selectedRows.includes(row)) continue;
        const failure = identityFailure(row);
        if (failure) return unavailable(failure);
      }
    }
    if (p.kind === "vertical_spread") {
      const identities = selectedRows.map(row => {
        const u = row.resolution!.underlyings[0]!, c = u.contract;
        return JSON.stringify([c.conId, c.symbol, c.secType, c.currency, c.primaryExch, u.stockType, row.multiplier]);
      });
      if (new Set(identities).size !== 1) return unavailable("Spread legs do not share the same verified underlying contract identity.");
      const quotes = new Map<OptionRow, OptionQuote>();
      for (const row of [...selectedRows].sort((a, b) => a.strike - b.strike)) {
        if (p.legs[selectedRows.indexOf(row)]!.premium !== undefined) continue;
        const now = Date.now(), priceAt = quoteSession(new Date(now).toISOString()) === "regular" ? now : lastRegularClose(now)?.at;
        if (priceAt === undefined) return unavailable("No supported regular close for spread prices.");
        const observed = { ...row, contractBasis: selectedContract(row, symbol, now) };
        const q = quoteContractMatches(row, observed, symbol, now) && premiumObservation(observed, priceAt).accepted
          ? observed : await selectedOptionQuote(row, symbol);
        quotes.set(row, q);
      }
      let now = Date.now(), closed = quoteSession(new Date(now).toISOString()) !== "regular";
      let close = closed ? lastRegularClose(now) : undefined, priceAt = closed ? close?.at : now;
      if (priceAt === undefined) return unavailable("No supported regular close for spread prices.");
      let refreshed: OptionQuote | undefined;
      const stockObservations = (atPrice: number) => [...selectedRows, ...quotes.values(), ...(refreshed ? [refreshed] : [])].map(q => {
        const at = q.fieldTimes?.underlyingPrice ?? q.updated;
        const observed = q.source === "marketdata" && q.fieldSources?.underlyingPrice === "marketdata" && at
          ? { ...q, fieldTimes: { ...q.fieldTimes, underlyingPrice: at } } : q;
        return { optionSymbol: q.optionSymbol, value: q.underlyingPrice, ...fieldObservation(observed, "underlyingPrice", atPrice) };
      })
        .filter(o => o.accepted && o.value !== undefined && Number.isFinite(o.value) && o.value > 0)
        .sort((a, b) => Date.parse(b.at!) - Date.parse(a.at!) || a.optionSymbol.localeCompare(b.optionSymbol) || String(a.source).localeCompare(String(b.source)));
      let observations = stockObservations(priceAt);
      if (!observations.length) {
        const row = [...selectedRows].sort((a, b) => a.strike - b.strike)[0]!;
        const q = await selectedOptionQuote(row, symbol);
        now = Date.now();
        if (quoteContractMatches(row, q, symbol, now)) refreshed = q;
        closed = quoteSession(new Date(now).toISOString()) !== "regular";
        close = closed ? lastRegularClose(now) : undefined;
        priceAt = closed ? close?.at : now;
        if (priceAt === undefined) return unavailable("No supported regular close for spread prices.");
        observations = stockObservations(priceAt);
      }
      const newest = observations[0];
      if (!newest) return unavailable("No usable dated underlying price for the spread.");
      if (observations.some(o => o.at === newest.at && o.value !== newest.value)) return unavailable("Spread underlying prices conflict at the latest observation time.");
      spot = newest.value!;
      const legs = [], premiums = [];
      for (let i = 0; i < p.legs.length; i++) {
        const l = p.legs[i]!, row = selectedRows[i]!;
        if (l.premium !== undefined) {
          legs.push(l); premiums.push({ optionSymbol: row.optionSymbol, basis: "supplied_premium" }); continue;
        }
        const q = quotes.get(row)!, observed = { ...row, contractBasis: selectedContract(row, symbol, now) };
        const accepted = [q, observed].find(q => quoteContractMatches(row, q, symbol, now) && premiumObservation(q, priceAt).accepted);
        if (!accepted) return unavailable("Spread option inputs unavailable: fresh_uncrossed_selected_sides_required.");
        if (accepted.bid! > (row.side === "call" ? spot : row.strike) || accepted.ask! > (row.side === "call" ? spot : row.strike))
          return unavailable("Spread option inputs unavailable: native_option_premium_bound_exceeded.");
        legs.push({ ...l, premium: premiumObservation(accepted, priceAt).mid! });
        premiums.push({ optionSymbol: row.optionSymbol, basis: closed ? "last-close" : "observed_bid_ask_mid", source: accepted.source,
          updated: accepted.updated, fieldSources: accepted.fieldSources, fieldTimes: accepted.fieldTimes });
      }
      input.position = { ...p, legs: legs as typeof p.legs };
      // The common dated spot can select new odds rows after the initial qualification.
      for (const rows of chains) {
        const required = new Set([spot, args.target, args.exit].map(level => {
          const chosen = nearestStrikeIV(rows, level, spot!);
          return rows.find(r => r.strike === chosen.strike && r.side === chosen.side && r.iv === chosen.iv)!;
        }));
        const pending = [...required].filter(row => !qualifiedRows.has(row));
        if (pending.length) await qualify(pending);
        for (const row of required) {
          const failure = row.identityUnavailable ?? selectedContractIdentity(row, symbol, Date.now()).unavailable;
          if (failure) return unavailable(failure);
        }
      }
      if (close) lastClose = { basis: "last-close", asOf: close.date, label: `as of the ${close.date} close; not a live price; not for entering orders now` };
      priceEvidence = { underlying: { ...newest, observations, asynchronous: new Set(observations.map(o => o.at)).size > 1 },
        premiums: premiums.sort((a, b) => a.optionSymbol.localeCompare(b.optionSymbol)) };
    } else if (p.kind !== "shares" && selectedRows[0] && p.premium === undefined) {
      const row = selectedRows[0];
      // Broker chains already contain observed execution sides. Reuse them before
      // spending the single quote; a delayed provider response must never become a live mid.
      const observed = { ...row, contractBasis: selectedContract(row, symbol, Date.now()) };
      const q = usableSelectedQuote(row, observed, symbol, Date.now()) ? observed : await selectedOptionQuote(row, symbol);
      if (usableSelectedQuote(row, q, symbol, Date.now())) {
        spot = q.underlyingPrice!;
        input.position = { ...p, premium: (q.bid! + q.ask!) / 2 };
        priceEvidence = { underlying: { basis: "selected_option_underlying", value: spot, ...fieldObservation(q, "underlyingPrice", Date.now()) }, premium: { basis: "observed_bid_ask_mid", source: q.source,
          updated: q.updated, fieldSources: q.fieldSources, fieldTimes: q.fieldTimes, marketDataType: q.marketDataType } };
      } else {
        if (quoteSession(new Date().toISOString()) === "regular") return unavailable("Selected option has no usable live bid and ask for a midpoint.");
        const saved = [q, observed].map(quote => optionInputs([{ row, quote, action: "buy" }], symbol, Date.now(), config().riskFreeRate)).find(r => r.ok);
        if (!saved || !("basis" in saved)) return unavailable("No saved quotes from the last session for the selected option.");
        const leg = saved.legs[0]!;
        spot = saved.S;
        input.position = { ...p, premium: leg.price };
        lastClose = { basis: saved.basis, asOf: saved.asOf, label: saved.label };
        priceEvidence = { underlying: saved.commonSpot, premium: { ...lastClose, source: leg.dataSource, updated: leg.updated, fieldSources: leg.fieldSources, fieldTimes: leg.fieldTimes } };
      }
      // The accepted quote can move ATM to a row not used by the discovery price.
      for (const rows of chains) {
        const chosen = nearestStrikeIV(rows, spot, spot);
        const atm = rows.find(r => r.strike === chosen.strike && r.side === chosen.side && r.iv === chosen.iv)!;
        if (!qualifiedRows.has(atm)) { await qualify([atm]); qualifiedRows.add(atm); }
        const failure = atm.identityUnavailable ?? selectedContractIdentity(atm, symbol, Date.now()).unavailable;
        if (failure) return unavailable(failure);
      }
    }
    const acct = await accountView();
    const fx = acct.baseCurrency === "USD" ? 1 : acct.fxToBase.USD;
    if (!acct.navBase || !Number.isFinite(acct.navBase) || acct.navBase <= 0 || !fx || !Number.isFinite(fx) || fx <= 0)
      return unavailable("Account portfolio value or USD conversion is unavailable.");
    const now = Date.now(), years = (horizonAt - now) / (365 * 864e5);
    if (years <= 0) return unavailable("Horizon elapsed while obtaining market inputs.");
    const holdings = acct.holdings.filter(h => h.option?.underlying === symbol || h.assetClass === "STK" && h.symbol === symbol);
    const math = calculateBetCard(input, { spot, years, rate: config().riskFreeRate, navUsd: acct.navBase / fx,
      expiries: chains.map(rows => ({ expiration: rows[0]!.expiration, years: (sessionInstant(rows[0]!.expiration,
        usRegularCloseMinute(rows[0]!.expiration) ?? 960) - now) / (365 * 864e5), rows })),
      holdings: holdings.map(h => ({ ...h, option: h.option ? { ...h.option, expiry: statementDate(h.option.expiry) } : undefined })),
      ...(holdings.some(h => h.currency !== "USD") ? { holdingUnavailable: "A same-name holding is not denominated in USD." } : {}) });
    const closed = quoteSession(new Date(now).toISOString()) !== "regular";
    const hidden = cardHiddenBet(input.position, symbol, spot, selectedRows, fx, acct, horizonAt, now);
    const optionQuoteTimes = [...new Set(chains.flat().map(row => row.updated).filter((at): at is string => !!at))].sort();
    const optionPriceTiming = { basis: closed ? "last_available_session" : "regular_session", quotedAt: optionQuoteTimes,
      description: closed ? `The market is closed. Option prices are from the last available session; quote time: ${optionQuoteTimes.join(", ") || "unavailable"}.`
        : "Option quote times are retained; a regular-session request alone does not establish quote freshness." };
    const card = { status: "computed" as const, symbol, horizon: args.horizon, timestamp: new Date(now).toISOString(), inputs: input,
      // `asOf` here is lastClose's session date, so the live price's time is currentPriceAsOf.
      ...lastClose, currentPrice: spot, ...currentPriceFreshness(priceEvidence, new Date(now).toISOString()), priceEvidence, account: { source: acct.source, asOf: acct.asOf, baseCurrency: acct.baseCurrency },
      optionPriceTiming,
      chainEvidence: chains.map(rows => ({ expiration: rows[0]!.expiration, side, contracts: rows.length,
        sources: [...new Set(rows.map(row => row.source))], updated: [...new Set(rows.map(row => row.updated))] })),
      ...math, hiddenBet: hidden, deskOdds: args.deskOdds ?? null, ...(args.lean !== undefined ? { lean: args.lean } : {}), budget: budgetStatus(),
      method: "Risk-neutral lognormal terminal odds, not forecasts; nearest listed strike IV per level with ATM fallback. Interpolate total variance between listed expiries; before the first expiry use constant IV. Exact expiry needs one chain. ACT/365 to US regular close, configured risk-free rate, no dividends, fees, funding or early assignment. Chain and quote times are retained; configured provider mode/cache applies. Midpoints are illustrations, not fills. Touch odds and three-bucket expectations are approximations; scenario prices are terminal values, not stop executions. Risk thresholds are builder placeholders, unconfirmed by the owner." };
    try {
      appendFileSync(join(config().dataDir, "bet-cards.jsonl"), JSON.stringify(card) + "\n", { mode: 0o600 });
      return { ...card, archive: { status: "saved" as const } };
    } catch {
      return { ...card, archive: { status: "failed" as const, reason: "Card computed, but its archive append failed." } };
    }
  } catch (error) {
    if (error instanceof BetCardMarketBusyError) return unavailable(error.message);
    // Provider/authentication exceptions may contain private context; expose no raw response here.
    return unavailable("Market inputs or account sizing are unavailable; check the chain, quote and data-budget readers.");
  }
}

/** Options use only their verified contract's delta or its own strike IV at the card clock. */
function cardHiddenBet(p: BetCardArgs["position"], symbol: string, spot: number, rows: OptionRow[], fx: number, acct: AccountView, horizonAt: number, now: number) {
  try {
    const years = (horizonAt - now) / (365 * 864e5);
    const deltas = rows.map(row => {
      const side = row.side, verified = selectedContract(row, symbol, now);
      return verified && typeof row.delta === "number" && Number.isFinite(row.delta)
        && (side === "call" ? row.delta >= 0 && row.delta <= 1 : row.delta >= -1 && row.delta <= 0) ? row.delta
        : verified && Number.isFinite(row.iv) && row.iv! > 0 && years > 0
          ? bsDelta(spot, row.strike, years, config().riskFreeRate, row.iv!, side) : undefined;
    });
    const delta = deltas.some(d => d === undefined) ? undefined : p.kind === "vertical_spread"
      ? deltas.reduce<number>((sum, d, i) => sum + d! * (p.legs[i]!.action === "buy" ? 1 : -1), 0) : deltas[0];
    const shares = p.kind === "shares" ? p.quantity : delta === undefined ? undefined
      : (p.kind === "short_put" ? -1 : 1) * delta * p.contracts * 100;
    if (!acct.navBase) return { unavailable: "Account portfolio value is unavailable." };
    const hidden = hiddenBet(acct.holdings, { symbol, weightPct: shares === undefined ? 0 : shares * spot * fx / acct.navBase * 100 }, nyDate(new Date(now).toISOString()));
    if (shares === undefined || !Number.isFinite(shares)) return { ...hidden,
      leftOut: [...hidden.leftOut, { symbol: rows.find((_, i) => deltas[i] === undefined)?.optionSymbol ?? symbol, weightPct: null, reason: "delta unknown" }],
      line: hidden.line + " Reading incomplete: the proposed option is left out (delta unknown)." };
    return hidden;
  } catch { return { unavailable: "Holding sensitivities could not be read." }; }
}
