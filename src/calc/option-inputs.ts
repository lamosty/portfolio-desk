import { bsDelta, impliedVol, type Leg } from "./options";
import { quoteSession, sessionClock, usRegularCloseMinute } from "../data/volume";
import type { OptionQuote, OptionRow } from "../data/marketdata";
import type { ContractDetails } from "@stoqey/ib";
import { isUSPrimaryListing } from "../data/account-readings";
import { brokerContractDate } from "../data/ibkr-contract-date";

export type ContractBasis = { symbol: string; expiration: string; strike: number; right: "call" | "put"; currency: string; underlyingUnit: string; multiplier: number; settlement: string; source: string };
export type SelectedOption = { row: OptionRow; quote: OptionQuote; action: Leg["action"] };
export type ResolutionEvidence = { source:"ibkr_contract_details"; observedAt:string; underlyings:ContractDetails[]; option:ContractDetails; optionAlternatives:ContractDetails[];
  definitions:{underConId:number;tradingClass:string;multiplier:string;expirations:string[]}[] };
export type OptionQualification = Omit<ResolutionEvidence, "option" | "optionAlternatives"> & { optionDetails: ContractDetails[] };

export function resolutionFromDetails(details: OptionQualification, optionSymbol: string): ResolutionEvidence | undefined {
  const { optionDetails, ...evidence } = details;
  const localSymbol = (d: ContractDetails) => String(d.contract.localSymbol ?? "").replaceAll(" ", "");
  const option = optionDetails.find(d => localSymbol(d) === optionSymbol);
  if (option) return { ...evidence, option,
    optionAlternatives: optionDetails.filter(d => d.contract.conId === option.contract.conId || localSymbol(d) === optionSymbol) };
}

const positive = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n) && n > 0;
const iso = (n: number) => new Date(n).toISOString();

/** Resolution responses establish stock units; an OCC name or multiplier alone cannot. */
export function selectedContractIdentity(row: OptionRow, symbol: string, now: number): { basis: ContractBasis; unavailable?: never } | { basis?: never; unavailable: string } {
  const unavailable = (step: string) => ({ unavailable: `Contract qualification for ${symbol} ${row.optionSymbol}: ${step}.` });
  const e=row.resolution, t=Date.parse(e?.observedAt ?? "");
  if (!e) return unavailable("no saved IBKR stock, option and security-definition evidence");
  if (e.source!=="ibkr_contract_details" || !Number.isFinite(t) || t>now || !Number.isFinite(now)) return unavailable("invalid evidence source or observation date");
  if (!Array.isArray(e.underlyings) || !e.underlyings.length || e.underlyings.length>20 || e.underlyings.some(d=>!d?.contract)) return unavailable("missing or invalid underlying contract details");
  const identities=e.underlyings.map(d=>JSON.stringify([d.contract.symbol,d.contract.secType,d.contract.currency,d.contract.primaryExch,d.contract.conId,d.stockType]));
  if (new Set(identities).size!==1) return unavailable("conflicting underlying contract details");
  const u=e.underlyings[0]!,c=u.contract,o=e.option?.contract;
  if(c.symbol!==symbol || c.secType!=="STK" || c.currency!=="USD" || !isUSPrimaryListing(c.primaryExch) || !Number.isSafeInteger(c.conId) || c.conId!<=0
    || u.stockType && !["COMMON","ETF","ADR"].includes(u.stockType)) return unavailable("underlying details do not identify an eligible US common stock, ETF or ADR");
  if (!o) return unavailable("option contract details are missing");
  if (o.symbol!==symbol || o.secType!=="OPT" || o.currency!=="USD"
    || !Number.isSafeInteger(o.conId) || o.conId!<=0 || e.option.underConId!==c.conId || e.option.underSymbol!==symbol || e.option.underSecType!=="STK")return unavailable("option details do not match the qualified USD underlying");
  if(!Array.isArray(e.optionAlternatives) || !e.optionAlternatives.length || e.optionAlternatives.length>20 || e.optionAlternatives.some(d=>!d?.contract || JSON.stringify([d.contract,d.underConId,d.underSymbol,d.underSecType,d.realExpirationDate])!==JSON.stringify([o,e.option.underConId,e.option.underSymbol,e.option.underSecType,e.option.realExpirationDate])))return unavailable("option contract details are ambiguous or conflicting");
  const m = row.optionSymbol.match(/^([A-Z.]+)(\d{6})([CP])(\d{8})$/);
  if (!m || m[1] !== symbol || !Number.isFinite(Date.parse(row.expiration)) || new Date(row.expiration).toISOString().slice(0,10) !== row.expiration || `20${m[2]!.slice(0,2)}-${m[2]!.slice(2,4)}-${m[2]!.slice(4,6)}` !== row.expiration
    || (m[3] === "C" ? "call" : "put") !== row.side || Number(m[4]) / 1000 !== row.strike || !positive(row.strike)
    || row.multiplier !== 100 || !["standard_contract_filter", "ibkr_contract"].includes(row.multiplierSource)) return unavailable("requested contract symbol, expiry, strike, side or multiplier does not match");
  if (String(o.localSymbol ?? "").replaceAll(" ","")!==row.optionSymbol || o.strike!==row.strike || o.right!==(row.side==="call"?"C":"P")
    || Number(o.multiplier)!==100 || typeof o.tradingClass!=="string" || !o.tradingClass || brokerContractDate(o.lastTradeDateOrContractMonth)!==row.expiration.replaceAll("-","")
    || e.option.realExpirationDate && e.option.realExpirationDate!==row.expiration.replaceAll("-","")) return unavailable("broker option details disagree on the symbol, strike, side, multiplier, trading class or expiry");
  if (!Array.isArray(e.definitions) || e.definitions.length>60 || e.definitions.some(d=>!d || !Array.isArray(d.expirations))
    || !e.definitions.some(d=>d.underConId===c.conId && d.tradingClass===o.tradingClass && Number(d.multiplier)===100 && d.expirations.includes(row.expiration.replaceAll("-","")))) return unavailable("no matching security definition for the underlying, trading class, multiplier and expiry");
  // ADR options deliver depositary shares, not the issuer's foreign ordinary shares.
  return { basis: { symbol, expiration: row.expiration, strike: row.strike, right: row.side, currency: "USD", underlyingUnit: u.stockType === "ADR" ? "american_depositary_share" : "common_share", multiplier: 100,
    settlement: "us_stock_regular_close", source: "ibkr_resolved_stock_option" } };
}

export function selectedContract(row: OptionRow, symbol: string, now: number): ContractBasis | undefined {
  return selectedContractIdentity(row, symbol, now).basis;
}

export function fieldObservation(q: OptionQuote, field: string, now: number) {
  const source = q.fieldSources?.[field] ?? q.source;
  const unmixed = q.source === "marketdata" && Object.values(q.fieldSources ?? {}).every(s => s === "marketdata");
  const at = q.fieldTimes?.[field] ?? (unmixed ? q.updated : undefined);
  const t = Date.parse(at ?? "");
  const supported = source === "marketdata" || q.source === "ibkr" && q.marketDataType === 1 && ["ibkr", "ibkr_model"].includes(source ?? "");
  const fresh = supported && Number.isFinite(t) && t <= now && now - t <= 300_000
    && quoteSession(at) === "regular" && sessionClock(at!).date === sessionClock(iso(now)).date;
  return { accepted: fresh, at, source, timeBasis: source === "marketdata" ? "provider_snapshot" : "local_receipt" };
}

export function premiumObservation(q: OptionQuote, now: number) {
  const bid = fieldObservation(q, "bid", now), ask = fieldObservation(q, "ask", now);
  const usable = typeof q.bid === "number" && Number.isFinite(q.bid) && q.bid >= 0 && positive(q.ask) && q.bid <= q.ask;
  const mid = usable ? (q.bid! + q.ask!) / 2 : undefined;
  return { accepted: usable && positive(mid) && bid.accepted && ask.accepted, bid, ask, mid:positive(mid)?mid:undefined };
}

export function quoteContractMatches(row: OptionRow, q: OptionQuote, symbol: string, now: number) {
  const basis = selectedContract(row, symbol, now);
  return !!basis && q.optionSymbol === row.optionSymbol && !!q.contractBasis
    && ["symbol", "expiration", "strike", "right", "currency", "underlyingUnit", "multiplier", "settlement"].every(k =>
      q.contractBasis![k as keyof ContractBasis] === basis[k as keyof ContractBasis]);
}

/** Cache/acquisition check; the whole structure is checked again at its final clock. */
export function usableSelectedQuote(row: OptionRow, q: OptionQuote, symbol: string, now: number) {
  return quoteContractMatches(row, q, symbol, now) && premiumObservation(q, now).accepted && positive(q.underlyingPrice) && fieldObservation(q, "underlyingPrice", now).accepted;
}

function expiryTime(expiration: string): number | undefined {
  const end = usRegularCloseMinute(expiration);
  if (end === undefined) return undefined;
  let t = Date.parse(`${expiration}T12:00:00Z`);
  for (let i = 0; i < 3; i++) { const c = sessionClock(iso(t)); t += (end - c.minute) * 60_000; }
  return t;
}

/** Most recent completed US regular close at or before `now`, within the published calendar. */
export function lastRegularClose(now: number) {
  const today = sessionClock(iso(now)).date;
  for (let n = 0; n <= 10; n++) {
    const date = new Date(Date.parse(`${today}T12:00:00Z`) - n * 864e5).toISOString().slice(0, 10), at = expiryTime(date);
    if (at !== undefined && at <= now) return { date, at };
  }
}

/** Outside the regular session, values come from quotes saved in the last completed session,
 * judged at its close: never live prices and never order inputs. */
export function optionInputs(selected: SelectedOption[], symbol: string, evaluatedAt: number, rate: number) {
  if (quoteSession(iso(evaluatedAt)) === "regular") return valueAt(selected, symbol, evaluatedAt, evaluatedAt, rate);
  const close = lastRegularClose(evaluatedAt);
  if (!close) return valueAt(selected, symbol, evaluatedAt, evaluatedAt, rate, "supported_regular_session_required");
  const result = valueAt(selected, symbol, evaluatedAt, close.at, rate);
  const unsaved = !result.ok && (result.reason === "fresh_selected_underlying_required"
    || result.reason === "fresh_uncrossed_selected_sides_required" && result.observations.some(o => !o.premium.bid.accepted || !o.premium.ask.accepted));
  if (!result.ok) return unsaved ? { ...result, reason: "no_saved_quotes_from_last_session" } : result;
  return { ...result, basis: "last-close" as const, asOf: close.date, label: `as of the ${close.date} close; not a live price; not for entering orders now` };
}

// Contract identity is checked at the real clock; prices, freshness and expiry time at priceAt.
function valueAt(selected: SelectedOption[], symbol: string, identityAt: number, evaluatedAt: number, rate: number, refused?: string) {
  const observations = selected.map(({ row, quote }) => ({ optionSymbol: row.optionSymbol, quote, premium: premiumObservation(quote, evaluatedAt),
    underlying: fieldObservation(quote, "underlyingPrice", evaluatedAt), iv: fieldObservation(quote, "iv", evaluatedAt) }));
  const fail = (reason: string, detail?: string) => ({ ok: false as const, reason, ...(detail ? { detail } : {}), evaluatedAt: iso(evaluatedAt), observations });
  if (refused) return fail(refused);
  if (!selected.length || selected.length > 2 || !Number.isFinite(rate)) return fail("option_inputs_unavailable");
  const unmatched = selected.find(({ row, quote }) => !quoteContractMatches(row, quote, symbol, identityAt));
  if (unmatched) return fail("selected_stock_option_resolution_unavailable_or_conflicting",
    unmatched.row.identityUnavailable ?? selectedContractIdentity(unmatched.row, symbol, identityAt).unavailable
    ?? `The quote does not match the qualified identity for ${symbol} ${unmatched.row.optionSymbol}.`);
  // A common spot requires the same resolved underlying, not merely equal symbols/prices.
  const underlyingIdentities = selected.map(({row}) => {
    const u=row.resolution!.underlyings[0]!, c=u.contract;
    return JSON.stringify([c.conId,c.symbol,c.secType,c.currency,c.primaryExch,u.stockType,row.multiplier]);
  });
  if (new Set(underlyingIdentities).size !== 1) return fail("common_resolved_underlying_identity_conflict",
    `Resolved ${symbol} underlying identities differ across ${selected.map(({ row }) => row.optionSymbol).join(", ")}.`);
  if (new Set(selected.map(s => s.row.expiration)).size !== 1) return fail("expiry_conflict");
  const expiresAt = expiryTime(selected[0]!.row.expiration);
  if (expiresAt === undefined || expiresAt <= evaluatedAt) return fail("supported_positive_expiry_required");
  if (observations.some(o => !o.premium.accepted)) return fail("fresh_uncrossed_selected_sides_required");
  const candidates = observations.filter(o => positive(o.quote.underlyingPrice) && o.underlying.accepted)
    .sort((a,b) => Date.parse(b.underlying.at!) - Date.parse(a.underlying.at!) || a.optionSymbol.localeCompare(b.optionSymbol));
  if (!candidates.length) return fail("fresh_selected_underlying_required");
  const newest = candidates[0]!;
  if (candidates.some(o => Date.parse(o.underlying.at!) === Date.parse(newest.underlying.at!) && o.quote.underlyingPrice !== newest.quote.underlyingPrice)) return fail("common_underlying_conflict");
  const S = newest.quote.underlyingPrice!, T = (expiresAt - evaluatedAt) / (365 * 864e5);
  if (selected.some(({row,quote}) => {
    const upper = row.side === "call" ? S : row.strike;
    return quote.bid! > upper || quote.ask! > upper;
  })) return fail("native_option_premium_bound_exceeded");
  const legs: Leg[] = [], ivEvidence: unknown[] = [];
  for (let i=0; i<selected.length; i++) {
    const {row,quote:q,action} = selected[i]!, o = observations[i]!;
    const provided = positive(q.iv) && o.iv.accepted && o.underlying.accepted && q.underlyingPrice === S
      && o.iv.source === o.underlying.source && Date.parse(o.iv.at!) === Date.parse(o.underlying.at!);
    const iv = provided ? q.iv : impliedVol(o.premium.mid!, S, row.strike, T, rate, row.side);
    if (!positive(iv)) return fail("compatible_iv_or_inversion_unavailable");
    const ivSource = provided ? o.iv.source! : "implied_from_selected_sides_and_common_spot";
    ivEvidence.push({ optionSymbol: row.optionSymbol, basis: provided ? "selected_quote" : "European_model_inversion", iv, premium: o.premium,
      commonSpot: {value:S,...newest.underlying}, T, rate, ...(provided ? {observation:o.iv} : {}) });
    const updated = [o.premium.bid.at!,o.premium.ask.at!].sort()[0]!;
    legs.push({ action, right:row.side, strike:row.strike, price:o.premium.mid!, iv, multiplier:row.multiplier, multiplierSource:row.multiplierSource,
      optionSymbol:row.optionSymbol,bid:q.bid,ask:q.ask,delta:bsDelta(S,row.strike,T,rate,iv,row.side), priceSource:"quote",dataSource:q.source,updated,
      fieldSources:{...q.fieldSources,iv:ivSource,delta:"black_scholes_common_spot",price:"accepted_bid_ask_mid",underlyingPrice:newest.underlying.source!},
      fieldTimes:{bid:o.premium.bid.at!,ask:o.premium.ask.at!,underlyingPrice:newest.underlying.at!,...(provided?{iv:o.iv.at!}:{})} });
  }
  return { ok:true as const, evaluatedAt:iso(evaluatedAt), expiresAt:iso(expiresAt), S, T, dte:T*365, legs, observations, ivEvidence,
    commonSpot:{value:S,...newest.underlying,optionSymbol:newest.optionSymbol,observations:candidates.map(o=>({optionSymbol:o.optionSymbol,value:o.quote.underlyingPrice,...o.underlying})),asynchronous:new Set(candidates.map(o=>o.underlying.at)).size>1} };
}
