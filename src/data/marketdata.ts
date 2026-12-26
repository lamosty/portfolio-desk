import { politeFetch } from "./polite-http";
import { earningsConfirmations, earningsView, type EarningsConfirmation, type EarningsGuidance, type IssuerResult } from "./earnings";
import { cachedDataOnly, requireProviderAccess } from "./access";
import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, closeSync, existsSync, openSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { config, currentMarketDataDailyBudget, secret } from "../config";
import { compareOptionActivity, ivHistoryComparison, realizedVolatility, summarizeOptionActivity, volatilitySurface, type ActivityContract, type VolatilityContract } from "../calc/options";
import { bars } from "./bars";
import { lastCompletedUsClose } from "./hyperliquid";
import { sessionInstant } from "../price-watch-model";
import { sessionClock, usRegularCloseMinute, settledUSSessionDate, quoteTiming as baseQuoteTiming, quoteSession, US_SESSION_HOLIDAYS } from "./volume";
import { cachedIBKRQuote, ibkrQuote, ibkrOptionQuote, ibkrOptionChain, ibkrBetCardChain, ibkrBetCardContractDetails, ibkrOptionExpirations, cachedOptionResolution, ibkrBars, waitForIBKRMarket, type IBKRResult, type Provenance, type MarketBar } from "./ibkr-market";
import { resolutionFromDetails, selectedContractIdentity, usableSelectedQuote, type ContractBasis, type ResolutionEvidence } from "../calc/option-inputs";
import { marketDataUsage, validMarketDataJob, MARKETDATA_RESERVATION_TTL_MS, type LedgerRow, type ProviderRow, type MarketDataJob } from "./marketdata-usage";
const sourced = <T extends object>(value: T, fallbackReason?: string): T & Provenance => ({ ...value, source: "marketdata", ...("volume" in value ? { volumeUnit: (value as Provenance).volumeUnit ?? "shares" as const } : {}), fieldSources: Object.fromEntries(Object.entries(value).filter(([, v]) => typeof v === "number").map(([k]) => [k, "marketdata"])), ...(fallbackReason ? { fallbackReason } : {}) });

// Direct MarketData.app reads using a configured key. Requests are kept small:
// - chains are fetched without price columns (one credit per strike window) and only the contracts
//   actually evaluated are quoted (one credit each);
// - every response is cached on disk (minutes while US markets are open, hours otherwise);
// - the desk has its own rolling 24h budget, and it stops entirely when the account has fewer than
//   `reserveFloor` credits left today, according to the configured provider reserve.
// Every desk process (each Claude or Codex session and each background job runs its own server)
// shares <dataDir>/logs/marketdata.jsonl. A request reserves its credit there under a lock before it
// goes out and logs what the provider charged when it returns, so two desk processes can't both
// take the last credit of the desk's budget. Both producers append provider observations to the
// shared usage ledger when OML exists, or the desk's own ledger otherwise. The floor checks the
// newest balance either of them saw, valid until the provider's daily reset (9:30 New York), not an
// account-wide reservation: OML can spend between that reading and a desk request.

const BASE = "https://api.marketdata.app";

type Columns = Record<string, unknown[]> & { s?: string; errmsg?: string };

const logFile = () => join(config().dataDir, "logs", "marketdata.jsonl");

// Set once by the runner's serve entry point, before accepting requests. Native sessions
// stay unattributed. This label affects accounting only; it grants no provider permission.
let jobContext: Readonly<MarketDataJob> | undefined;
export function setMarketDataJob(context: unknown) {
  if (jobContext || !validMarketDataJob(context)) throw new Error("Invalid or already initialized MarketData job context.");
  jobContext = Object.freeze({ ...context });
}

/** A reservation this old without a logged response belongs to a process that died mid-request. */
const RESERVATION_TTL_MS = MARKETDATA_RESERVATION_TTL_MS;
const outageDebit = (row: LedgerRow) => row.purpose === "outage-bars" && !!row.providerDay;

function ledgerRows(): LedgerRow[] {
  if (!existsSync(logFile())) return [];
  const rows: LedgerRow[] = [];
  for (const line of readFileSync(logFile(), "utf8").split("\n")) {
    if (!line) continue;
    try {
      rows.push(JSON.parse(line) as LedgerRow);
    } catch {
      // skip malformed lines
    }
  }
  return rows;
}

const providerUsageDir = () => {
  const shared = join(config().omlDir, "data", "provider-usage", "marketdata-app");
  // An existing legacy installation must create its first observation here too, not fork
  // into the desk just because no usage file has been written yet. Empty OML_DIR is absent.
  return existsSync(shared) || existsSync(join(config().omlDir, "data")) ? shared : join(config().dataDir, "provider-usage", "marketdata-app");
};

/** Shared account observations, not another sum of desk request costs. */
function providerRows(): ProviderRow[] {
  const dir = providerUsageDir();
  if (!existsSync(dir)) return [];
  const rows: ProviderRow[] = [];
  for (const f of readdirSync(dir).filter((x) => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(x)).sort().slice(-2)) {
    for (const line of readFileSync(join(dir, f), "utf8").split("\n")) {
      try {
        const row = JSON.parse(line);
        if (row && typeof row.observedAt === "string" && Number.isFinite(Date.parse(row.observedAt))) rows.push(row);
      } catch { /* empty/partial append */ }
    }
  }
  return rows;
}

/** US regular session in UTC, padded to cover both EDT and EST; holidays are ignored. */
export function usMarketOpen(now = new Date()): boolean {
  const day = now.getUTCDay();
  const minutes = now.getUTCHours() * 60 + now.getUTCMinutes();
  return day >= 1 && day <= 5 && minutes >= 13 * 60 + 30 && minutes < 21 * 60;
}

export type BudgetStatus = {
  /** Desk credits charged in the last 24h, plus reservations whose process died mid-request. */
  usedLast24h: number;
  /** Desk credits reserved and still on the wire, across all desk processes. */
  inFlight: number;
  /** Analyst reservations only; outage collection has its own durable ceiling. */
  analystInFlight?: number;
  budget: number;
  /** Credits left on the account today (shared with OML), from the newest provider response. */
  providerRemaining: number | null;
  providerAsOf?: string;
  providerResetsAt?: string;
  reserveFloor: number;
  /** Observed charged credits by evidenced job, separate from the enforcement counter. */
  usageLast24h: ReturnType<typeof marketDataUsage>;
};

export function budgetStatus(now = Date.now()): BudgetStatus {
  const dailyBudget = currentMarketDataDailyBudget();
  const { reserveFloor } = config().marketdata;
  const cutoff = now - 24 * 3600_000;
  let used = 0;
  const open = new Map<string, LedgerRow>();
  const deskRows = ledgerRows();
  for (const r of deskRows) {
    const at = Date.parse(r.at);
    if (r.reserved) {
      if (r.id) open.set(r.id, r);
      continue;
    }
    if (r.id) open.delete(r.id);
    if (at >= cutoff && !outageDebit(r)) used += r.consumed ?? r.expectedCredits ?? 1;
  }
  let inFlight = 0, analystInFlight = 0;
  for (const row of open.values()) {
    const at = Date.parse(row.at);
    if (now - at < RESERVATION_TTL_MS) { inFlight += row.reserved ?? 1; if (!outageDebit(row)) analystInFlight += row.reserved ?? 1; }
    else if (at >= cutoff && !outageDebit(row)) used += row.reserved ?? 1;
  }
  const shared = providerRows();
  // Reconcile mirrors before selecting a balance. Shared append order breaks timestamp ties:
  // two completed requests can have the same millisecond, but the later debit still counts.
  const mirrored = new Set(shared.flatMap(r => r.deskRequestId ? [r.deskRequestId] : []));
  const observations = [
    ...shared.map(r => ({ at: r.observedAt, consumed: r.consumed, remaining: r.remaining, reset: r.resetsAt })),
    ...deskRows.filter(r => !r.reserved && (!r.id || !mirrored.has(r.id))),
  ].sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  // Window identity survives a lost response/balance. Reservations retain the observed
  // reset too; absence of a balance must never turn a known day into a new bootstrap.
  const windows = [...observations.map(r => ({ at: r.at, reset: r.reset })),
    ...deskRows.filter(r => r.providerDay).map(r => ({ at: r.at, reset: r.providerDay }))]
    .sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  const window = windows.findLast(r => !!r.reset && Date.parse(r.reset) > now);
  const balanceIndex = observations.findLastIndex(r => typeof r.remaining === "number" && !!window && r.reset === window.reset);
  const balance = observations[balanceIndex];
  let remaining = balance?.remaining ?? null;
  if (balance) for (const r of observations.slice(balanceIndex + 1)) {
    if (r.consumed == null) { remaining = null; break; }
    remaining = remaining! - r.consumed;
  }
  return { usedLast24h: used, inFlight, ...(analystInFlight !== inFlight ? { analystInFlight } : {}), budget: dailyBudget, providerRemaining: remaining, ...(balance ? { providerAsOf: balance.at } : {}), ...(window ? { providerResetsAt: window.reset! } : {}), reserveFloor, usageLast24h: marketDataUsage(deskRows, shared, now) };
}

const dailyCandlePath = (path?: string) => !!path && /^\/v1\/stocks\/candles\/D\//.test(path);
const collectionDebit = (row: LedgerRow) => row.purpose === "outage-bars" || row.purpose === "collection-bars" || (!row.purpose && dailyCandlePath(row.path));
function collectionInWindow(row: LedgerRow, day: string | undefined): boolean {
  if (!day || !collectionDebit(row)) return false;
  const explicit = row.providerDay ?? row.reset;
  if (explicit) return explicit === day;
  // Legacy daily-candle debits/reservations lack purpose or reset. Count them conservatively
  // by the provider's exchange-local reset window, including a DST change.
  if (!Number.isFinite(Date.parse(row.at))) return true;
  const end = sessionClock(day), at = sessionClock(row.at);
  const previous = new Date(Date.parse(`${end.date}T12:00:00Z`) - 864e5).toISOString().slice(0, 10);
  return (at.date === previous && at.minute >= end.minute) || (at.date === end.date && at.minute < end.minute);
}

// A provider day is identified by its live reset header, never by UTC midnight.
export const OUTAGE_BAR_DAILY_LIMIT = 2000;
export function outageBarBudget(now = Date.now()) {
  const b = budgetStatus(now), day = b.providerResetsAt;
  let usedToday = 0, inFlight = 0, unobserved = 0;
  const open = new Map<string, LedgerRow>();
  for (const row of ledgerRows()) {
    if (row.reserved) { if (row.id) open.set(row.id, row); continue; }
    if (row.id) open.delete(row.id);
    if (collectionInWindow(row, day)) usedToday += row.consumed ?? 1;
  }
  for (const row of open.values()) {
    if (!collectionInWindow(row, day)) continue;
    if (now - Date.parse(row.at) < RESERVATION_TTL_MS) inFlight += row.reserved ?? 1;
    else {
      // A crashed request may have been billed. Retain its debit until this provider day ends.
      usedToday += row.reserved ?? 1;
      if (!b.providerAsOf || Date.parse(row.at) >= Date.parse(b.providerAsOf)) unobserved += row.reserved ?? 1;
    }
  }
  const creditsAvailable = !day || b.providerRemaining === null ? 0 : Math.max(0, Math.floor(Math.min(
    OUTAGE_BAR_DAILY_LIMIT - usedToday - inFlight,
    b.providerRemaining - b.reserveFloor - b.budget - b.inFlight - unobserved)));
  return { limit: OUTAGE_BAR_DAILY_LIMIT, usedToday, inFlight, creditsAvailable, providerDay: day };
}

/** A short section no other desk process can enter at the same time: read the ledger, decide, append. */
function withLedgerLock<T>(fn: () => T): T {
  const lock = join(config().dataDir, "logs", "marketdata.lock");
  const start = Date.now();
  for (;;) {
    try {
      closeSync(openSync(lock, "wx"));
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      // The section takes milliseconds; a lock this old was left by a process that died holding it.
      try {
        if (Date.now() - statSync(lock).mtimeMs > 5_000) rmSync(lock, { force: true });
      } catch {
        // released in the meantime
      }
      if (Date.now() - start > 10_000) throw new Error("The desk's MarketData ledger stayed locked for 10 s; try again.");
      Bun.sleepSync(5);
    }
  }
  try {
    return fn();
  } finally {
    rmSync(lock, { force: true });
  }
}

/** Check both budgets and reserve the request cost, atomically across desk processes. */
function reserve(path: string, outageBars: boolean | "bootstrap" = false, collectionBars = false, credits = 1, requestAttribution?: MarketDataJob): { id: string; providerDay?: string; purpose?: LedgerRow["purpose"]; attribution?: MarketDataJob } {
  return withLedgerLock(() => {
    const b = budgetStatus();
    const analystInFlight = b.analystInFlight ?? b.inFlight;
    const collection = collectionBars || !!outageBars;
    const purpose: LedgerRow["purpose"] = outageBars ? "outage-bars" : collection ? "collection-bars" : dailyCandlePath(path) ? "analyst" : undefined;
    let providerDay = collection ? b.providerResetsAt : undefined;
    if (collection && providerDay) {
      const daily = outageBarBudget();
      if (daily.usedToday + daily.inFlight >= daily.limit) throw new Error("Outage collection provider-day cap reached; retained existing bars for later refill.");
    }
    const expanded = !!outageBars && (outageBars !== "bootstrap" || !!b.providerResetsAt);
    if (expanded) {
      const outage = outageBarBudget();
      providerDay = outage.providerDay;
      if (!outage.creditsAvailable) throw new Error(outage.usedToday + outage.inFlight >= outage.limit
        ? "Outage collection provider-day cap reached; retained existing bars for later refill."
        : "Outage collection stopped to preserve the provider reserve and full analyst allowance; a current provider balance is required.");
    } else if (b.usedLast24h + analystInFlight + credits > b.budget) throw new Error(`Desk MarketData.app budget used (${b.usedLast24h + analystInFlight}/${b.budget} credits in 24h, counting requests in flight). Use cached/EOD data or raise marketdata.dailyBudget in private desk.config.json.`);
    if (b.providerRemaining !== null && b.providerRemaining - b.inFlight - credits < b.reserveFloor) {
      throw new Error(`MarketData.app has ${b.providerRemaining} credits left today (as of ${b.providerAsOf}); the rest is below the configured reserve until the ${b.providerResetsAt} reset.`);
    }
    const id = randomUUID().slice(0, 8);
    const attribution = requestAttribution ?? jobContext;
    appendFileSync(logFile(), JSON.stringify({ at: new Date().toISOString(), id, reserved: credits, path, ...(purpose ? { purpose, ...(collection ? { providerDay } : {}) } : {}), ...(attribution ? { attribution } : {}) }) + "\n");
    return { id, providerDay, purpose, attribution };
  });
}

export async function get(path: string, params: Record<string, string | number | undefined>, opts: { mode?: boolean; ttlOpenMin: number; ttlClosedMin: number; resetAtUsClose?: boolean; onFetchedAt?: (at: number) => void; forceFresh?: boolean; cache?: boolean; beforeRequest?: () => void | Promise<void>; onCredits?: (credits: number) => void; outageBars?: boolean | "bootstrap"; collectionBars?: boolean; signal?: AbortSignal; deadline?: number; responseBytes?: number; credits?: number; attribution?: MarketDataJob }): Promise<Columns> {
  if (!Number.isSafeInteger(opts.credits ?? 1) || (opts.credits ?? 1) < 1) throw new Error("Invalid MarketData reservation cost.");
  const alarmCheck = () => { if (opts.signal?.aborted || opts.deadline !== undefined && performance.now() >= opts.deadline) throw new Error("Owned market observation expired."); };
  alarmCheck();
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== "") q.set(k, String(v));
  if (opts.mode !== false) q.set("mode", config().marketdata.mode);
  const url = `${BASE}${path}?${q}`;

  const cacheFile = join(config().dataDir, "cache", "md", `${createHash("sha1").update(url).digest("hex")}.json`);
  const now = Date.now(), nowIso = new Date(now).toISOString();
  const clock = opts.resetAtUsClose ? sessionClock(nowIso) : undefined;
  const end = clock ? usRegularCloseMinute(clock.date) : undefined;
  const open = clock ? end !== undefined && clock.minute >= 570 && clock.minute < end : usMarketOpen(new Date(now));
  const close = opts.resetAtUsClose ? lastCompletedUsClose(nowIso) : undefined;
  const ttlMs = (open ? opts.ttlOpenMin : opts.ttlClosedMin) * 60_000;
  // `cache: false` neither reads nor writes the request cache: for dated, never-repeated requests.
  if (opts.cache !== false && !opts.forceFresh && existsSync(cacheFile)) {
    const c = JSON.parse(readFileSync(cacheFile, "utf8")) as { at: number; body: Columns };
    // Closing the session must not extend an intraday quote's life to six hours.
    const missesClose = close !== undefined && c.at < Date.parse(close.at);
    if (!missesClose && (cachedDataOnly() || now - c.at < ttlMs)) { opts.onFetchedAt?.(c.at); return c.body; }
  }

  requireProviderAccess("MarketData", path.split("/").filter(Boolean).at(-1));
  const token = secret("MARKETDATA_API_TOKEN");
  if (!token) throw new Error("MARKETDATA_API_TOKEN is not configured (checked env, desk env file and legacy source .env)");
  alarmCheck();
  let reservation: ReturnType<typeof reserve> | undefined;
  // The response settles the reservation; a request that fails on the wire counts one credit.
  const settle = (row: Record<string, unknown>) => {
    if (!reservation) return;
    const { id, providerDay, purpose, attribution } = reservation;
    appendFileSync(logFile(), JSON.stringify({ at: new Date().toISOString(), id, path, ...((opts.credits ?? 1) > 1 ? { expectedCredits: opts.credits } : {}), ...(purpose ? { purpose, ...(["outage-bars", "collection-bars"].includes(purpose) ? { providerDay: row.reset ?? providerDay } : {}) } : {}), ...(attribution ? { attribution } : {}), ...row }) + "\n");
  };
  let res: Response;
  // Host pacing sends MarketData requests one second apart, and a caller's own
  // synchronous work can hold a queued request further (the black-swan watch reads
  // its whole stored X archive in one go). Start the response limit at dispatch so
  // a request never expires before it is sent; an alarm's deadline, or a
  // 150-second cap, bounds the whole wait.
  let requestEnd = opts.deadline ?? performance.now() + 150_000;
  const dispatched = new AbortController();
  const requestSignal = AbortSignal.any([...(opts.signal ? [opts.signal] : []), dispatched.signal, AbortSignal.timeout(Math.max(1, requestEnd - performance.now()))]);
  try {
    alarmCheck();
    const pending = politeFetch(url, { headers: { Authorization: `Bearer ${token}`, Accept: "application/json" }, signal: requestSignal, ...(opts.signal ? { redirect: "error" as const } : {}) }, { beforeRequest: async () => {
      await opts.beforeRequest?.(); alarmCheck();
      reservation = reserve(path, opts.outageBars, opts.collectionBars, opts.credits, opts.attribution);
      requestEnd = Math.min(requestEnd, performance.now() + (opts.signal ? 15_000 : 20_000));
      const limit = AbortSignal.timeout(Math.max(1, requestEnd - performance.now()));
      limit.addEventListener("abort", () => dispatched.abort(limit.reason), { once: true });
    } });
    res = opts.signal ? await ownedMarketRead(pending, requestSignal, requestEnd, r => { void r.body?.cancel().catch(()=>{}); }) : await pending;
    alarmCheck();
    if (opts.signal && res.redirected) { void res.body?.cancel().catch(()=>{}); throw new Error("Owned market observation refused redirect."); }
  } catch (e) {
    settle({ status: 0, consumed: null, error: (e as Error).name });
    if (reservation) opts.onCredits?.(opts.credits ?? 1);
    throw e;
  }
  if (!reservation) throw new Error("MarketData request was not dispatched.");
  const { id } = reservation;
  const header = (h: string) => { const raw = res.headers.get(h)?.trim(), n = raw && /^-?\d+$/.test(raw) ? Number(raw) : NaN; return Number.isSafeInteger(n) && (h.endsWith("remaining") || n >= 0) ? n : null; };
  const reset = header("x-api-ratelimit-reset");
  const resetDate = reset === null ? undefined : new Date(reset * 1000);
  const consumed = header("x-api-ratelimit-consumed"), remaining = header("x-api-ratelimit-remaining"), resetsAt = resetDate && Number.isFinite(resetDate.getTime()) ? resetDate.toISOString() : null;
  settle({ status: res.status, consumed, remaining, ...(resetsAt ? { reset: resetsAt } : {}) });
  opts.onCredits?.(consumed ?? opts.credits ?? 1);
  // Exactly one shared observation per actual response. Cache hits never reach this point.
  // Keep OML's existing schema so both producers see the same account balance, without adding
  // this copy to the desk's rolling budget a second time.
  const dir = providerUsageDir(), observedAt = new Date().toISOString();
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  appendFileSync(join(dir, `${observedAt.slice(0, 10)}.jsonl`), JSON.stringify({ schemaVersion: 1, providerId: "marketdata-app",
    capability: path.includes("/chain/") ? "market.option-chain.v1" : path.includes("/earnings/") ? "market.earnings.v1" : path.includes("/candles/") ? "market.intraday-bars.v1" : "market.quotes.v1",
    observedAt, deskRequestId: id, unit: "credits", limit: header("x-api-ratelimit-limit"), consumed, remaining, resetsAt }) + "\n", { mode: 0o600 });
  const body = opts.signal ? await boundedMarketBody(res, requestSignal, requestEnd, opts.responseBytes ?? 1048576) as Columns : (await res.json().catch(() => ({}))) as Columns;
  alarmCheck();
  if(opts.signal && JSON.stringify(body).includes(token))throw new Error("Owned market observation refused secret-bearing response.");
  // Keep a failed HTTP status in the text: collectors skip one symbol on 400/404 instead of
  // stopping, and callers such as earnings() retain only the message.
  if (body.s === "error") throw new Error(`MarketData.app error${res.ok ? "" : ` ${res.status}`}: ${body.errmsg ?? "unknown"}`);
  if (!res.ok && body.s !== "no_data") throw new Error(`MarketData.app ${res.status}: ${body.errmsg ?? res.statusText}`);
  const out = body.s === "no_data" ? {} : body;
  const fetchedAt = Date.now();
  alarmCheck();
  if (opts.cache !== false) writeFileSync(cacheFile, JSON.stringify({ at: fetchedAt, body: out }));
  opts.onFetchedAt?.(fetchedAt);
  return out;
}

function ownedMarketRead<T>(p: Promise<T>, signal: AbortSignal, end: number, late?: (v:T)=>void): Promise<T> {
  return new Promise((resolve,reject)=>{let stopped=false;const clean=()=>{clearTimeout(timer);signal.removeEventListener("abort",stop);};const stop=()=>{stopped=true;clean();reject(new Error("Owned market observation expired."));};const timer=setTimeout(stop,Math.max(0,end-performance.now()));signal.addEventListener("abort",stop,{once:true});p.then(v=>{if(stopped||signal.aborted||performance.now()>=end){late?.(v);stop();}else{clean();resolve(v);}},()=>stop());if(signal.aborted)stop();});
}
async function boundedMarketBody(res: Response, signal: AbortSignal, end: number, maximum: number) {
  if(!res.body || maximum<1 || maximum>1048576)throw new Error("Owned market body unavailable.");
  const reader=res.body.getReader();const chunks:Uint8Array[]=[];let bytes=0;
  try {for(;;){const value=await ownedMarketRead(reader.read(),signal,end);if(value.done)break;bytes+=value.value.byteLength;if(bytes>maximum)throw new Error("Owned market body exceeded bounds.");chunks.push(value.value);}return JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(Buffer.concat(chunks)));}finally{void reader.cancel().catch(()=>{});}
}
/** Alarm-only indicative midpoint; never manufacture lastTradeAt or executable sides. */
export async function alarmIndicativePrice(symbol:string,signal:AbortSignal,deadline:number):Promise<Quote> {
  const c=await get("/v1/stocks/prices/"+encodeURIComponent(symbol)+"/",{mode:"live",extended:"false"},{mode:false,forceFresh:true,ttlOpenMin:0,ttlClosedMin:0,signal,deadline});
  if(c.s!=="ok"||!Array.isArray(c.symbol)||c.symbol.length!==1||c.symbol[0]!==symbol||!Array.isArray(c.mid)||c.mid.length!==1||typeof c.mid[0]!=="number"||!Number.isFinite(c.mid[0])||c.mid[0]<=0||!Array.isArray(c.updated)||c.updated.length!==1)throw new Error("Indicative price identity unavailable.");
  return {symbol,source:"marketdata",indicativeMid:col<number>(c,"mid",0),indicativeAt:isoTime(col(c,"updated",0)),priceEvidenceBasis:"provider_smartmid_indicative",fieldSources:{indicativeMid:"marketdata_smartmid"},receivedAt:new Date().toISOString()};
}
/** Missing delayed tail remains explicit; no day-range interpolation. */
export async function alarmMinuteBars(symbol:string,from:string,to:string,signal:AbortSignal,deadline:number):Promise<IntradayCandle[]> {
  const c=await get("/v1/stocks/candles/1/"+encodeURIComponent(symbol)+"/",{from,to,extended:"false",adjustsplits:"true",adjustdividends:"false"},{mode:false,forceFresh:true,ttlOpenMin:0,ttlClosedMin:0,signal,deadline});
  const n=c.t?.length??0;if(n>390||!["t","o","h","l","c"].every(k=>Array.isArray(c[k])&&c[k]!.length===n)) {if(c.s===undefined&&!n)return [];throw new Error("Minute coverage unavailable.");}
  return c.t!.map((t,i)=>sourced({time:isoTime(t)??"",open:col<number>(c,"o",i),high:col<number>(c,"h",i),low:col<number>(c,"l",i),close:col<number>(c,"c",i)}));
}
/** A delayed provider close cannot be complete before close+15m. */
export async function alarmDailyClose(symbol:string,day:string,signal:AbortSignal,deadline:number):Promise<import("./bars").Bar[]> {
  const end=usRegularCloseMinute(day);const at=end===undefined?NaN:sessionInstant(day,end);if(!Number.isFinite(at)||Date.now()<at+16*60000)return [];
  const c=await get("/v1/stocks/candles/D/"+encodeURIComponent(symbol)+"/",{from:day,to:day,adjustsplits:"true",adjustdividends:"false"},{mode:false,forceFresh:true,ttlOpenMin:0,ttlClosedMin:0,signal,deadline});
  if(c.t?.length!==1||isoDate(c.t[0])!==day||typeof c.c?.[0]!=="number"||!Number.isFinite(c.c[0])||c.c[0]<=0)return [];
  return [{date:day,close:c.c[0],complete:true,provenance:{source:"marketdata",fetchedAt:new Date().toISOString(),currency:"USD",session:"regular",adjustment:"splits"}}];
}

const col = <T>(c: Columns, k: string, i: number): T | undefined => (c[k] as T[] | undefined)?.[i] ?? undefined;
const isoDate = (unix: unknown) => (typeof unix === "number" ? new Date(unix * 1000).toISOString().slice(0, 10) : undefined);
const isoTime = (unix: unknown) => (typeof unix === "number" ? new Date(unix * 1000).toISOString() : undefined);

export type OptionRow = Provenance & {
  resolution?: ResolutionEvidence;
  identityUnavailable?: string;
  gamma?: number;
  vega?: number;
  theta?: number;
  optionSymbol: string;
  expiration: string;
  dte: number;
  side: "call" | "put";
  strike: number;
  iv?: number;
  delta?: number;
  openInterest?: number;
  volume?: number;
  underlyingPrice: number;
  updated?: string;
  bid?: number;
  ask?: number;
  multiplier: number;
  multiplierSource: "standard_contract_filter" | "ibkr_contract";
};

export const CHAIN_COLUMNS = "optionSymbol,expiration,dte,side,strike,iv,delta,openInterest,volume,underlyingPrice,updated";

/**
 * One expiration, one side, a strike window, greeks but no prices. Excluding price columns keeps a
 * whole window at one credit; real bid/ask comes from optionQuote() for the contracts actually used.
 */
export async function marketDataOptionChain(
  symbol: string,
  opts: { dte?: number; expiration?: string; side: "call" | "put"; strikeRange: [number, number] },
): Promise<OptionRow[]> {
  const c = await get(`/v1/options/chain/${encodeURIComponent(symbol.toUpperCase())}/`, {
    ...(opts.expiration ? { expiration: opts.expiration } : { dte: opts.dte ?? 30 }),
    side: opts.side,
    strike: `${Math.floor(opts.strikeRange[0])}-${Math.ceil(opts.strikeRange[1])}`,
    columns: CHAIN_COLUMNS,
    nonstandard: "false",
  }, { ttlOpenMin: 20, ttlClosedMin: 360 });
  return parseOptionChain(c);
}

/** A bounded single-expiry TWS read. Missing broker IV/greeks can be supplemented by the
 * paid chain, with each field's provider preserved; executable sides remain the broker's. */
export async function optionChain(symbol: string, opts: { dte?: number; expiration?: string; side: "call" | "put"; strikeRange: [number, number] }): Promise<OptionRow[]> {
  const ib = await ibkrOptionChain(symbol, opts);
  if (!ib.value) return (await marketDataOptionChain(symbol, opts)).map((r) => ({ ...r, fallbackReason: ib.unavailable }));
  if (ib.value.every((r) => r.iv !== undefined && r.delta !== undefined)) return ib.value;
  let supplement: OptionRow[];
  try { supplement = await marketDataOptionChain(symbol, { ...opts, expiration: ib.value[0]!.expiration }); }
  catch { return ib.value; } // Missing means unavailable, never a modelled or fabricated tick.
  const byContract = new Map(supplement.map((r) => [r.optionSymbol, r]));
  return ib.value.map((r) => {
    const md = byContract.get(r.optionSymbol);
    if (!md) return r;
    const out = { ...r, fieldSources: { ...r.fieldSources } };
    for (const key of ["iv", "delta", "gamma", "vega", "theta", "openInterest", "volume"] as const) if (out[key] === undefined && md[key] !== undefined) { out[key] = md[key]; out.fieldSources[key] = "marketdata"; out.fieldTimes = { ...out.fieldTimes, ...(md.updated ? { [key]: md.updated } : {}) }; }
    return out;
  });
}

/** Bet cards acquire at most the two bracketing expiries, never a whole surface.
 * Expiry inventory costs at most one credit, in addition to the existing chain/quote budget.
 * https://www.marketdata.app/docs/api/options/expirations/
 */
export class BetCardMarketBusyError extends Error {
  constructor() { super("The IBKR market reader is busy with another job; retry in a few minutes."); }
}

async function betCardBrokerRead<T>(run: () => Promise<IBKRResult<T>>, deadline: number): Promise<IBKRResult<T>> {
  const result = await waitForIBKRMarket(run, deadline);
  if (result.unavailable === "IBKR market reader busy") throw new BetCardMarketBusyError();
  return result;
}

/** Resolve discovered contracts for one expiry and side, with one details-only broker read if needed. */
export async function qualifySelectedOptions(rows: OptionRow[], symbol: string, readDetails = ibkrBetCardContractDetails) {
  const unresolved = rows.filter(row => !row.resolution);
  if (!unresolved.length) return;
  const saved = cachedOptionResolution(unresolved, symbol, { diagnostics: true });
  const missing: OptionRow[] = [];
  for (const row of unresolved) {
    const result = saved?.get(row);
    row.resolution = result?.value;
    row.identityUnavailable = result?.unavailable;
    if (!result?.value && (!result?.unavailable || result.lookupRequired)) missing.push(row);
  }
  const first = missing[0];
  if (!first) return;
  const details = cachedDataOnly() ? undefined : await readDetails(symbol, first);
  const now = Date.now();
  for (const row of missing) {
    if (details?.value) {
      const resolution = resolutionFromDetails(details.value, row.optionSymbol);
      if (!resolution) {
        row.identityUnavailable = `Contract qualification for ${symbol} ${row.optionSymbol}: broker option details have no matching listed contract.`;
        continue;
      }
      const check = selectedContractIdentity({ ...row, resolution }, symbol, now);
      row.identityUnavailable = check.unavailable;
      if (check.basis) row.resolution = resolution;
    } else if (details) {
      row.identityUnavailable = `Contract qualification for ${symbol} ${row.optionSymbol}: details-only lookup unavailable (${details.unavailable ?? "no broker response"}).`;
    } else {
      row.identityUnavailable ??= selectedContractIdentity(row, symbol, now).unavailable;
    }
  }
}

export async function betCardChains(symbol: string, horizon: string, side: "call" | "put", strikeRange: [number, number], levels: number[] = []) {
  // One shared deadline across inventory, both chains and qualification, rather than
  // restarting a 75-second queue at every step. A busy reader is not missing coverage.
  const deadline = performance.now() + 75_000;
  const qualify = (rows: OptionRow[]) =>
    qualifySelectedOptions(rows, symbol, (sym, expiry) => betCardBrokerRead(() => ibkrBetCardContractDetails(sym, expiry), deadline));
  const ib = await betCardBrokerRead(() => ibkrOptionExpirations(symbol), deadline);
  // MarketData refuses cached mode outside its quote endpoints, so the inventory asks without a mode.
  const inventory = ib.value ?? ((await get(`/v1/options/expirations/${encodeURIComponent(symbol.toUpperCase())}/`, {},
    { mode: false, ttlOpenMin: 20, ttlClosedMin: 360 })).expirations ?? []).map(value => typeof value === "string" ? value : isoDate(value) ?? "");
  const today = sessionClock(new Date().toISOString()).date;
  const dates = [...new Set(inventory)].filter(day => /^\d{4}-\d{2}-\d{2}$/.test(day) && day >= today).sort();
  const after = dates.find(day => day >= horizon), before = dates.filter(day => day < horizon).at(-1);
  const chains: OptionRow[][] = [];
  if (!after) return { chains, qualify };
  for (const expiration of [...(before && after !== horizon ? [before] : []), after]) {
    const opts = { expiration, side, strikeRange };
    const broker = await betCardBrokerRead(() => ibkrBetCardChain(symbol, opts, levels), deadline);
    let rows = broker.value;
    if (!rows) {
      rows = (await marketDataOptionChain(symbol, opts)).map(row => ({ ...row, fallbackReason: broker.unavailable }));
    }
    else if (rows.some(row => row.iv === undefined)) {
      // As in optionChain, supplement missing IV from one budgeted chain at this expiry.
      let supplement: OptionRow[] = [];
      try { supplement = await marketDataOptionChain(symbol, opts); } catch { /* Preserve missing IV for the labelled ATM fallback. */ }
      rows = rows.map(row => {
        const md = supplement.find(candidate => candidate.optionSymbol === row.optionSymbol);
        return row.iv !== undefined || md?.iv === undefined ? row : { ...row, iv: md.iv,
          fieldSources: { ...row.fieldSources, iv: "marketdata" }, fieldTimes: { ...row.fieldTimes, iv: md.updated! } };
      });
    }
    rows = rows.filter(row => row.expiration === expiration && row.side === side && row.multiplier === 100);
    chains.push(rows);
  }
  return { chains, qualify };
}

export function parseOptionChain(c: Columns): OptionRow[] {
  const n = (c.optionSymbol as unknown[] | undefined)?.length ?? 0;
  const rows: OptionRow[] = [];
  for (let i = 0; i < n; i++) {
    rows.push({
      optionSymbol: String(col(c, "optionSymbol", i)),
      expiration: isoDate(col(c, "expiration", i)) ?? "",
      dte: Number(col(c, "dte", i) ?? 0),
      side: col<string>(c, "side", i) === "put" ? "put" : "call",
      strike: Number(col(c, "strike", i)),
      iv: col<number>(c, "iv", i),
      delta: col<number>(c, "delta", i),
      openInterest: col<number>(c, "openInterest", i),
      volume: col<number>(c, "volume", i),
      underlyingPrice: Number(col(c, "underlyingPrice", i)),
      updated: isoTime(col(c, "updated", i)),
      bid: col<number>(c, "bid", i),
      ask: col<number>(c, "ask", i),
      // The API has no multiplier field. Only standard contracts are requested.
      multiplier: 100,
      multiplierSource: "standard_contract_filter",
    });
  }
  return rows.sort((a, b) => a.strike - b.strike).map((r) => ({ ...sourced(r), volumeUnit: "contracts" as const, fieldSources: { ...sourced(r).fieldSources, multiplier: "marketdata_standard_contract_filter" } }));
}

export type OptionQuote = Provenance & { optionSymbol: string; bid?: number; ask?: number; mid?: number; last?: number; iv?: number; delta?: number; underlyingPrice?: number; updated?: string; contractBasis?: ContractBasis };

export async function marketDataOptionQuote(optionSymbol: string): Promise<OptionQuote> {
  const c = await get(`/v1/options/quotes/${encodeURIComponent(optionSymbol)}/`, {}, { ttlOpenMin: 5, ttlClosedMin: 360 });
  return sourced({
    optionSymbol,
    bid: col<number>(c, "bid", 0),
    ask: col<number>(c, "ask", 0),
    mid: col<number>(c, "mid", 0),
    last: col<number>(c, "last", 0),
    iv: col<number>(c, "iv", 0),
    delta: col<number>(c, "delta", 0),
    underlyingPrice: col<number>(c, "underlyingPrice", 0),
    updated: isoTime(col(c, "updated", 0)),
  });
}

export async function optionQuote(optionSymbol: string): Promise<OptionQuote> {
  const ib = await ibkrOptionQuote(optionSymbol);
  return ib.value ?? sourced(await marketDataOptionQuote(optionSymbol), ib.unavailable);
}

/** Selected legs only: observe cached fields, then one broker attempt and at most one live provider request. */
export async function selectedOptionQuote(row: OptionRow, symbol: string): Promise<OptionQuote> {
  if (!row.resolution && !row.identityUnavailable) {
    const saved = cachedOptionResolution(row, symbol, { diagnostics: true });
    row.resolution = saved?.value;
    row.identityUnavailable = saved?.unavailable;
  }
  const { basis: contractBasis, unavailable } = selectedContractIdentity(row, symbol, Date.now());
  const empty = (reason: string): OptionQuote => ({ optionSymbol:row.optionSymbol, contractBasis, fallbackReason:reason });
  if (!contractBasis) return empty(row.identityUnavailable ?? unavailable);
  const associate = (q: OptionQuote): OptionQuote => ({ ...q, contractBasis:q.contractBasis ?? contractBasis });
  const path = `/v1/options/quotes/${encodeURIComponent(row.optionSymbol)}/`;
  const liveUrl = `${BASE}${path}?mode=live`;
  const parse = (c: Columns): OptionQuote => associate(sourced({ optionSymbol:String(col(c,"optionSymbol",0) ?? row.optionSymbol),
    bid:col<number>(c,"bid",0),ask:col<number>(c,"ask",0),mid:col<number>(c,"mid",0),iv:col<number>(c,"iv",0),delta:col<number>(c,"delta",0),
    underlyingPrice:col<number>(c,"underlyingPrice",0),updated:isoTime(col(c,"updated",0)) }));
  let cached: OptionQuote | undefined;
  try { cached=parse(JSON.parse(readFileSync(join(config().dataDir,"cache","md",`${createHash("sha1").update(liveUrl).digest("hex")}.json`),"utf8")).body); } catch { /* no stored live observation */ }
  if (cached && usableSelectedQuote(row,cached,symbol,Date.now())) return cached;
  // In cached-only mode the broker helper also refuses acquisition.
  const ib = await ibkrOptionQuote(row.optionSymbol, { selected:true, accept:q=>usableSelectedQuote(row,associate(q),symbol,Date.now()) });
  const broker = ib.value && associate(ib.value);
  if (broker && usableSelectedQuote(row,broker,symbol,Date.now())) return broker;
  if (cachedDataOnly()) return broker ?? cached ?? empty("No accepted stored selected quote");
  if (config().marketdata.mode === "delayed") return broker ?? empty("Configured provider entitlement is delayed; live request skipped");
  try {
    const q=parse(await get(path,{ mode:"live" },{mode:false,forceFresh:true,ttlOpenMin:0,ttlClosedMin:0}));
    return {...q, fallbackReason:ib.unavailable};
  } catch { return broker ?? empty("Selected live quote unavailable; no retry"); }
}

/** Cached bid/ask chain: one credit per call, including all standard strikes in the window. */
export async function incomeChain(symbol: string, side: "call" | "put", from: string, to: string): Promise<OptionRow[]> {
  const c = await get(`/v1/options/chain/${encodeURIComponent(symbol.toUpperCase())}/`, {
    expiration: "all", from, to, side, columns: `${CHAIN_COLUMNS},bid,ask`, nonstandard: "false", mode: "cached",
  }, { mode: false, ttlOpenMin: 5, ttlClosedMin: 360 });
  return parseOptionChain(c);
}

/** Both sides and every strike in one cached, reserved request. No quote or
 * expiration-inventory request is needed by the weekly wild list. */
export async function wildChain(symbol: string, from: string, to: string, onCredits: (credits: number) => void = () => {}) {
  let fetchedAt: number | undefined;
  const c = await get(`/v1/options/chain/${encodeURIComponent(symbol.toUpperCase())}/`, {
    expiration: "all", from, to, columns: `${CHAIN_COLUMNS},bid,ask`, nonstandard: "false", mode: "cached",
  }, { mode: false, ttlOpenMin: 5, ttlClosedMin: 360, onFetchedAt: at => { fetchedAt = at; }, onCredits });
  return { rows: parseOptionChain(c), fetchedAt: fetchedAt ? new Date(fetchedAt).toISOString() : null };
}

/** Both sides and all strikes use one reserved cached-mode request.
 * MarketData rejects `date` for the current session with 400 "Invalid date. The
 * date parameter is used for historical queries only",
 * so the just-closed session is requested undated, like option_chain activity.
 * An undated chain may drop day-zero expiries after the close and can roll to a
 * different session: https://www.marketdata.app/docs/api/options/chain/ — the
 * collector's fetchedAt and per-contract `updated` checks keep only this session.
 * Past sessions keep the dated EOD request, which carries no `mode`: MarketData answers
 * 400 when `mode` is sent with a historical `date`. */
export async function flowChain(symbol: string, from: string, to: string, opts: { onCredits: (credits: number) => void; beforeRequest: () => void }) {
  let fetchedAt: number | undefined;
  const historical = from < sessionClock(new Date().toISOString()).date;
  const c = await get(`/v1/options/chain/${encodeURIComponent(symbol.toUpperCase())}/`, {
    ...(historical ? { date: from } : {}), expiration: "all", from, to, columns: `${CHAIN_COLUMNS},bid,ask`, nonstandard: "false", ...(historical ? {} : { mode: "cached" }),
  }, { mode: false, ttlOpenMin: 5, ttlClosedMin: 5, onFetchedAt: at => { fetchedAt = at; }, ...opts });
  return { rows: parseOptionChain(c), fetchedAt: fetchedAt ? new Date(fetchedAt).toISOString() : null };
}

export type Quote = Provenance & { indicativeMid?: number; indicativeAt?: string; priceEvidenceBasis?: "provider_smartmid_indicative"; symbol: string; last?: number; bid?: number; ask?: number; changePct?: number; volume?: number; updated?: string; snapshotTimeBasis?: string };

/** US share clock only, not proof of venue, executable quotes or an overnight fill. */
export function equityQuoteSession(time?: string) {
  if (!time || !Number.isFinite(Date.parse(time))) return "unknown";
  const { date, minute } = sessionClock(time);
  if (date < "2026-01-01" || date > "2028-12-31") return quoteSession(time);
  const day = new Date(`${date}T12:00:00Z`).getUTCDay();
  // Sunday–Thursday evenings belong to the following US trading date. Friday
  // morning belongs to Thursday evening; there is no Friday-night/weekend window.
  if (minute >= 20 * 60 && day >= 0 && day <= 4) {
    const next = new Date(Date.parse(`${date}T12:00:00Z`) + 864e5).toISOString().slice(0,10);
    if (!US_SESSION_HOLIDAYS.has(next)) return "overnight";
  }
  if (minute < 3 * 60 + 50 && day >= 1 && day <= 5 && !US_SESSION_HOLIDAYS.has(date)) return "overnight";
  return quoteSession(time);
}

/** Classify US overnight clock windows without upgrading receipt/snapshot times
 * into exchange book times or claiming a displayed spread is live. */
export function quoteTiming(q: Quote) {
  const timing = baseQuoteTiming(q);
  return { ...timing,
    lastTrade: { ...timing.lastTrade, session: equityQuoteSession(timing.lastTrade.at ?? undefined) },
    bid: { ...timing.bid, observedSession: equityQuoteSession(timing.bid.at ?? undefined) },
    ask: { ...timing.ask, observedSession: equityQuoteSession(timing.ask.at ?? undefined) },
    sessionBasis: "US share clock windows including broker overnight (20:00–03:50 New York, Sunday evening to Friday morning) and scheduled NYSE closures, 2026–2028; venue not inferred. Bid/ask times are local receipts, not exchange book times; the displayed spread is not certified live." };
}

/** Watcher-only bulk indicative midpoints: one HTTP request, but one reserved credit per symbol.
 * Use the same live SmartMid price as alarmIndicativePrice, preserving its native clock.
 * https://www.marketdata.app/docs/api/stocks/prices/ */
export async function marketDataLevelPrices(symbols: string[], signal: AbortSignal) {
  const unique = [...new Set(symbols)];
  if (!unique.length) return {};
  const c = await get("/v1/stocks/prices/", { symbols: unique.join(","), extended: "false", mode: "live" }, {
    mode: false,
    forceFresh: true, ttlOpenMin: 0, ttlClosedMin: 0, signal, credits: unique.length,
    attribution: { source: "runner", job: "level-watch", runId: randomUUID() },
  });
  const out: Record<string, { price: number; at: number; previous?: number }> = {};
  for (let i = 0; i < (c.symbol?.length ?? 0); i++) {
    const symbol = col<string>(c, "symbol", i), price = col<number>(c, "mid", i), updated = isoTime(col(c, "updated", i)), change = col<number>(c, "change", i);
    if (!symbol || !unique.includes(symbol) || typeof price !== "number" || !Number.isFinite(price) || price <= 0 || !updated) continue;
    const previous = typeof change === "number" && Number.isFinite(change) ? price - change : undefined;
    out[symbol] = { price, at: Date.parse(updated), ...(previous !== undefined && previous > 0 ? { previous } : {}) };
  }
  return out;
}

export async function marketDataQuote(symbol: string): Promise<Quote> {
  const c = await get(`/v1/stocks/quotes/${encodeURIComponent(symbol.toUpperCase())}/`, {}, { ttlOpenMin: 5, ttlClosedMin: 360, resetAtUsClose: true });
  return parseQuote(symbol, c);
}

export async function quote(symbol: string, opts: { waitForReader?: boolean } = {}): Promise<Quote> {
  const ib = opts.waitForReader
    ? await waitForIBKRMarket(() => ibkrQuote(symbol), performance.now() + 20_000)
    : await ibkrQuote(symbol);
  return ib.value ?? sourced(await marketDataQuote(symbol), ib.unavailable);
}

/** Read an already-paid stock quote only. Follow-through never spends credits to refresh it. */
export function cachedQuote(symbol: string, dataDir = config().dataDir): Quote | undefined {
  const ib = cachedIBKRQuote(symbol, dataDir);

  const url = `${BASE}/v1/stocks/quotes/${encodeURIComponent(symbol.toUpperCase())}/?mode=${config().marketdata.mode}`;
  const file = join(dataDir, "cache", "md", `${createHash("sha1").update(url).digest("hex")}.json`);
  try {
    const { body } = JSON.parse(readFileSync(file, "utf8")) as { body: Columns };
    const md = body && typeof body === "object" ? parseQuote(symbol, body) : undefined;
    return ib && (!md || Date.parse(ib.updated ?? "") >= Date.parse(md.updated ?? "")) ? ib : md;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT" && !(e instanceof SyntaxError) && !(e instanceof RangeError)) throw e;
    return ib;
  }
}

function parseQuote(symbol: string, c: Columns): Quote {
  const cp = col<number>(c, "changepct", 0);
  return sourced({
    symbol: symbol.toUpperCase(),
    snapshotTimeBasis: "provider snapshot update; last-trade and bid/ask exchange timestamps unavailable",
    last: col<number>(c, "last", 0),
    bid: col<number>(c, "bid", 0),
    ask: col<number>(c, "ask", 0),
    changePct: cp === undefined ? undefined : Math.round(cp * 10000) / 100,
    volume: col<number>(c, "volume", 0),
    updated: isoTime(col(c, "updated", 0)),
  });
}

export type EstimateChange = { previousEPS: number; currentEPS: number; changeEPS: number; currency?: string; previousObservedAt: string; observedAt: string; previousProviderUpdated?: string; providerUpdated?: string };
export type EarningsRow = { reportDate: string; fiscal: string; reportTime?: string; estimatedEPS?: number; reportedEPS?: number; surpriseEPS?: number; surprisePct?: number; currency?: string; updated?: string; fetchedAt?: string; observedEstimateChange?: EstimateChange;
  dateStatus?: "estimated" | "confirmed"; dateSource?: "issuer" | "provider_historical" | "provider_projection";
  dateConfirmation?: EarningsConfirmation; providerDate?: { reportDate: string; reportTime?: string; dateStatus: "estimated" | "confirmed" } | null;
  issuerResult?: IssuerResult; guidance?: EarningsGuidance; surpriseWarning?: string;
  providerDiscrepancy?: { status: "unresolved"; kind: "date" | "fiscal"; issuerFiscalPeriods: string[]; note: string; supersededEstimate?: Pick<EarningsRow, "fiscal" | "reportDate" | "reportTime" | "estimatedEPS" | "currency" | "updated" | "fetchedAt"> };
  resultStatus?: "scheduled" | "past_date_no_provider_result" | "provider_result_available" | "issuer_result_available"; resultNote?: string; providerUnavailable?: string;
  epsBasis?: string; epsAccountingBasis?: "unspecified"; epsSource?: string; epsSourceUrl?: string; surpriseVerified?: false; surpriseBasis?: string;
};

/** Stored calendar evidence only, including issuer overrides. This synchronous
 * reader lets append-only idea logging compare the ladder without changing its API. */
export function cachedEarnings(symbol: string): EarningsRow[] {
  const file = join(config().dataDir, "cache", "earnings", `${symbol.toUpperCase().replace(/[^A-Z0-9-]/g, "_")}.json`);
  let rows: EarningsRow[] = [];
  if (existsSync(file)) {
    const saved = JSON.parse(readFileSync(file, "utf8"));
    if (!Array.isArray(saved.rows)) throw new Error("Cached earnings history is invalid.");
    rows = saved.rows;
  }
  return earningsView(symbol, rows);
}

/**
 * Reports from the past ~13 months plus scheduled reports within ~100 days. Release-day pending
 * actuals refresh after 15 min, recent releases after an hour, upcoming ten-day dates daily,
 * otherwise weekly. Explicit refresh checks estimates sooner and retains each observed period.
 */
export async function earnings(symbol: string, opts: { refresh?: boolean; onCredits?: (credits: number) => void; beforeRequest?: () => void } = {}): Promise<EarningsRow[]> {
  try { return earningsView(symbol, await providerEarnings(symbol, opts)); }
  catch (e) {
    // A provider outage cannot erase an independently recorded calendar confirmation.
    if (!earningsConfirmations(symbol).length) throw e;
    const file = join(config().dataDir, "cache", "earnings", `${symbol.toUpperCase().replace(/[^A-Z0-9-]/g, "_")}.json`);
    let cached: EarningsRow[] = [];
    try { if (existsSync(file)) cached = JSON.parse(readFileSync(file, "utf8")).rows; } catch { /* Original provider/cache failure remains explicit below. */ }
    return earningsView(symbol, cached, (e as Error).message);
  }
}

/** The saved results calendar with recorded issuer confirmations applied. Never asks the provider; empty when nothing is saved. */
export function savedEarnings(symbol: string, dataDir?: string): EarningsRow[] {
  const sym = symbol.toUpperCase();
  const root = dataDir ?? config().dataDir;
  let rows: EarningsRow[] = [];
  try {
    const saved = JSON.parse(readFileSync(join(root, "cache", "earnings", `${sym.replace(/[^A-Z0-9-]/g, "_")}.json`), "utf8")) as { rows?: EarningsRow[] };
    if (Array.isArray(saved.rows)) rows = saved.rows;
  } catch { /* Nothing saved yet. */ }
  for (const row of rows) row.reportedEPS = row.reportedEPS ?? undefined;
  return earningsView(sym, rows, undefined, root);
}

/** When the saved results calendar for a symbol was last fetched; older rows may lack their own fetchedAt. */
export function earningsFetchedAt(symbol: string, dataDir?: string): string | undefined {
  const root = dataDir ?? config().dataDir;
  const file = join(root, "cache", "earnings", `${symbol.toUpperCase().replace(/[^A-Z0-9-]/g, "_")}.json`);
  try {
    const saved = JSON.parse(readFileSync(file, "utf8")) as { fetched?: unknown; fetchedAt?: unknown };
    const at = typeof saved.fetchedAt === "string" ? saved.fetchedAt : typeof saved.fetched === "string" ? saved.fetched : undefined;
    return at && Number.isFinite(Date.parse(at)) ? at : undefined;
  } catch { return undefined; }
}

// The provider refuses results dates for some symbols with HTTP 400 or 404 (delisted or
// unlisted names) and says the same on every call. A refusal is remembered per symbol for seven days, for every caller
// including refresh, and answered from memory with the same error. Other statuses and network
// errors stay uncached, so a passing outage is retried as before.
const EARNINGS_REFUSAL_MS = 7 * 864e5;
type EarningsRefusal = { at: string; status: number; message: string };
const refusalFile = () => join(config().dataDir, "cache", "earnings-refused.json");
function readRefusals(): Record<string, EarningsRefusal> {
  try {
    const saved = JSON.parse(readFileSync(refusalFile(), "utf8"));
    return saved && typeof saved === "object" && !Array.isArray(saved) ? saved : {};
  } catch { return {}; }
}
function rememberRefusal(sym: string, status: number, message: string) {
  const all = readRefusals(), now = Date.now();
  for (const [k, v] of Object.entries(all)) if (!(now - Date.parse(v.at) < EARNINGS_REFUSAL_MS)) delete all[k];
  all[sym] = { at: new Date(now).toISOString(), status, message };
  const file = refusalFile(), temp = `${file}.${randomUUID()}.tmp`;
  mkdirSync(join(config().dataDir, "cache"), { recursive: true });
  writeFileSync(temp, JSON.stringify(all), { mode: 0o600 });
  renameSync(temp, file);
}

async function providerEarnings(symbol: string, opts: { refresh?: boolean; onCredits?: (credits: number) => void; beforeRequest?: () => void } = {}): Promise<EarningsRow[]> {
  const sym = symbol.toUpperCase();
  const file = join(config().dataDir, "cache", "earnings", `${sym.replace(/[^A-Z0-9-]/g, "_")}.json`);
  const today = sessionClock(new Date().toISOString()).date;
  const days = (a: string, b: string) => (Date.parse(a) - Date.parse(b)) / 864e5;
  const previous = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) as { fetched: string; fetchedAt?: string; rows: EarningsRow[] } : undefined;
  // Older cache files retained provider nulls. Null actuals mean unreported, just like absent ones.
  if (previous) for (const row of previous.rows) row.reportedEPS = row.reportedEPS ?? undefined;
  if (cachedDataOnly()) {
    if (previous) return previous.rows;
    requireProviderAccess("MarketData", sym);
  }
  if (previous && !opts.refresh) {
    // Refresh around the effective issuer date, not an obsolete provider projection.
    const effectiveRows = earningsView(sym, previous.rows);
    const pending = effectiveRows.filter((r) => r.reportedEPS === undefined);
    const releasing = pending.some((r) => days(r.reportDate, today) <= 1 && days(r.reportDate, today) >= -3);
    const hot = pending.some((r) => days(r.reportDate, today) <= 10 && days(r.reportDate, today) >= -3);
    const recent = effectiveRows.some((r) => days(today, r.reportDate) >= 0 && days(today, r.reportDate) <= 3);
    const ttl = releasing ? 15 * 60_000 : recent ? 3600_000 : hot ? 864e5 : 7 * 864e5;
    if (Date.now() - Date.parse(previous.fetchedAt ?? previous.fetched) < ttl) return previous.rows;
  }
  // The refusal memory is read only here, before the network request: cached rows, whether
  // cache-only or still fresh, are answered above even for a symbol whose refresh was refused.
  const refused = readRefusals()[sym];
  if (refused && Date.now() - Date.parse(refused.at) < EARNINGS_REFUSAL_MS) throw new Error(refused.message);
  const from = new Date(Date.now() - 400 * 864e5).toISOString().slice(0, 10);
  const to = new Date(Date.now() + 100 * 864e5).toISOString().slice(0, 10);
  let c: Awaited<ReturnType<typeof get>>;
  try {
    c = await get(`/v1/stocks/earnings/${encodeURIComponent(sym)}/`, { from, to }, { mode: false, ttlOpenMin: 0, ttlClosedMin: 0, onCredits: opts.onCredits, beforeRequest: opts.beforeRequest });
  } catch (e) {
    // get() keeps the HTTP status in its message: "MarketData.app 400: …" or "MarketData.app error 404: …".
    const status = Number(/^MarketData\.app (?:error )?(\d{3})\b/.exec((e as Error).message)?.[1]);
    if (status === 400 || status === 404) rememberRefusal(sym, status, (e as Error).message);
    throw e;
  }
  const n = (c.reportDate as unknown[] | undefined)?.length ?? 0;
  const rows: EarningsRow[] = [];
  const fetchedAt = new Date().toISOString();
  for (let i = 0; i < n; i++) {
    const estimate = col<number>(c, "estimatedEPS", i);
    const actual = col<number>(c, "reportedEPS", i);
    const surprise = estimate !== undefined && actual !== undefined ? actual - estimate : undefined;
    rows.push({
      reportDate: isoDate(col(c, "reportDate", i)) ?? "",
      fiscal: `${col(c, "fiscalYear", i)}Q${col(c, "fiscalQuarter", i)}`,
      reportTime: col<string>(c, "reportTime", i),
      estimatedEPS: estimate,
      reportedEPS: actual,
      surpriseEPS: surprise === undefined ? undefined : Math.round(surprise * 10000) / 10000,
      surprisePct: surprise !== undefined && estimate !== undefined && estimate !== 0 ? Math.round(surprise / Math.abs(estimate) * 10000) / 100 : undefined,
      currency: col<string>(c, "currency", i), updated: isoTime(col(c, "updated", i)), fetchedAt,
    });
  }
  rows.sort((a, b) => a.reportDate.localeCompare(b.reportDate));
  const observations = join(config().dataDir, "cache", "earnings", `${sym.replace(/[^A-Z0-9-]/g, "_")}-estimates.jsonl`);
  const previousRows = new Map(previous?.rows.map((r) => [r.fiscal, r]) ?? []);
  if (existsSync(observations)) for (const line of readFileSync(observations, "utf8").split("\n")) {
    if (!line) continue;
    const old = JSON.parse(line) as { fiscal: string; currency?: string; estimatedEPS: number; observedAt: string; providerUpdated?: string };
    if (!previousRows.has(old.fiscal)) previousRows.set(old.fiscal, { reportDate: "", fiscal: old.fiscal, currency: old.currency, estimatedEPS: old.estimatedEPS, fetchedAt: old.observedAt, updated: old.providerUpdated });
    else if ((previousRows.get(old.fiscal)!.fetchedAt ?? "") < old.observedAt) previousRows.set(old.fiscal, { ...previousRows.get(old.fiscal)!, currency: old.currency, estimatedEPS: old.estimatedEPS, fetchedAt: old.observedAt, updated: old.providerUpdated });
  }
  for (const row of rows) {
    const old = previousRows.get(row.fiscal);
    // A fiscal-period rollover, an unknown period, or a currency change is not an estimate revision.
    if (/^\d{4}Q[1-4]$/.test(row.fiscal) && old && old.currency === row.currency && old.estimatedEPS !== undefined && row.estimatedEPS !== undefined && old.estimatedEPS !== row.estimatedEPS) {
      row.observedEstimateChange = { previousEPS: old.estimatedEPS, currentEPS: row.estimatedEPS, currency: row.currency, changeEPS: Math.round((row.estimatedEPS - old.estimatedEPS) * 10000) / 10000,
        previousObservedAt: old.fetchedAt ?? previous!.fetchedAt ?? previous!.fetched, observedAt: fetchedAt, previousProviderUpdated: old.updated, providerUpdated: row.updated };
    } else if (old?.observedEstimateChange && old.estimatedEPS === row.estimatedEPS && old.currency === row.currency) {
      row.observedEstimateChange = old.observedEstimateChange;
    }
    if (/^\d{4}Q[1-4]$/.test(row.fiscal) && row.estimatedEPS !== undefined) appendFileSync(observations, JSON.stringify({ fiscal: row.fiscal, currency: row.currency, estimatedEPS: row.estimatedEPS, reportDate: row.reportDate, observedAt: fetchedAt, providerUpdated: row.updated }) + "\n");
  }
  writeFileSync(file, JSON.stringify({ fetched: today, fetchedAt, rows }));
  return rows;
}

export type IntradayCandle = Provenance & { time: string; volume?: number; open?: number; high?: number; low?: number; close?: number };

/** One US date, including extended hours: at most 960 one-minute candles (one credit). */
export async function intradayCandles(symbol: string, day: string): Promise<IntradayCandle[]> {
  const ib = await ibkrBars(symbol, day, day, true);
  return ib.value ? ib.value.map((r) => ({ ...r, time: r.time! })) : (await marketDataIntradayCandles(symbol, day)).map((r) => sourced(r, ib.unavailable));
}

export async function marketDataIntradayCandles(symbol: string, day: string): Promise<IntradayCandle[]> {
  const current = day === sessionClock(new Date().toISOString()).date;
  const c = await get(`/v1/stocks/candles/1/${encodeURIComponent(symbol.toUpperCase())}/`, {
    from: day, to: day, extended: "true", adjustsplits: "true", adjustdividends: "false",
  }, { mode: false, ttlOpenMin: current ? 5 : 360, ttlClosedMin: current ? 5 : 360 });
  const rows = (c.t ?? []).map((t, i) => sourced({ time: isoTime(t) ?? "", volume: col<number>(c, "v", i), open: col<number>(c, "o", i), high: col<number>(c, "h", i), low: col<number>(c, "l", i), close: col<number>(c, "c", i) })).filter((b) => b.time).sort((a, b) => a.time.localeCompare(b.time));
  // Candles can be delayed 15 minutes, so wall-clock age alone cannot prove the latest bar is
  // complete. Omit the latest returned current-day bar; closed historical days keep every bar.
  return current ? rows.slice(0, -1) : rows;
}

/** Both sides and all strikes in an explicit expiry window. Cached mode is one credit per
 * candidate, irrespective of contract count; discovery never uses per-contract live pricing. */
export async function optionActivity(symbol: string, from: string, to: string) {
  const savedDir = join(config().dataDir, "cache", "options-activity", symbol.toUpperCase().replace(/[^A-Z0-9-]/g, "_"));
  if (cachedDataOnly() && existsSync(savedDir)) {
    const files = readdirSync(savedDir).filter((f) => /^\d{4}-\d{2}-\d{2}\.json$/.test(f)).sort();
    const latest = files.at(-1);
    if (latest) {
      const saved = JSON.parse(readFileSync(join(savedDir, latest), "utf8"));
      const { contracts, ...view } = saved;
      const priorSessions = files.slice(0, -1).slice(-10).map((f) => {
        const old = JSON.parse(readFileSync(join(savedDir, f), "utf8"));
        return { session: f.slice(0, 10), expiryRange: old.expiryRange, ...compareOptionActivity(contracts, old.contracts) };
      });
      return { symbol: symbol.toUpperCase(), session: latest.slice(0, 10), ...view, priorSessions, cached: true,
        requestedExpiryRange: { from, to },
        openInterestClock: "OI available before the shown session's open; volume is cumulative through the shown quote timestamps.",
        interpretation: "Stored activity retains its original expiry range and quote times. Activity is not proof of opening trades, purchases or institutional intent." };
    }
  }
  const c = await get(`/v1/options/chain/${encodeURIComponent(symbol.toUpperCase())}/`, {
    expiration: "all", from, to, columns: CHAIN_COLUMNS, nonstandard: "false", mode: "cached",
  }, { mode: false, ttlOpenMin: 5, ttlClosedMin: 360 });
  const summary = summarizeOptionActivity(parseOptionChain(c));
  const session = summary.snapshotMinute ? sessionClock(summary.snapshotMinute).date : undefined;
  const dir = join(config().dataDir, "cache", "options-activity", symbol.toUpperCase().replace(/[^A-Z0-9-]/g, "_"));
  if (!cachedDataOnly()) mkdirSync(dir, { recursive: true });
  const priorSessions = session ? readdirSync(dir).filter((f) => /^\d{4}-\d{2}-\d{2}\.json$/.test(f) && f.slice(0, 10) < session).sort().slice(-10).map((f) => {
    const old = JSON.parse(readFileSync(join(dir, f), "utf8")) as { contracts: ActivityContract[]; expiryRange: { from: string; to: string } };
    return { session: f.slice(0, 10), expiryRange: old.expiryRange, ...compareOptionActivity(summary.contracts, old.contracts) };
  }) : [];
  if (!cachedDataOnly() && session && summary.contracts.length) {
    const file = join(dir, `${session}.json`);
    const previous = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) as { snapshotMinute: string; quoteTimes?: { latest?: string } } : undefined;
    // A stale cache read cannot replace a later observation. One file per session deduplicates reads.
    if (!previous || summary.quoteTimes.latest! >= (previous.quoteTimes?.latest ?? previous.snapshotMinute)) writeFileSync(file, JSON.stringify({ ...summary, expiryRange: { from, to }, observedAt: new Date().toISOString() }));
  }
  const { contracts: _contracts, ...view } = summary;
  return { symbol: symbol.toUpperCase(), session: session ?? null, expiryRange: { from, to }, ...view, priorSessions,
    openInterestClock: "OI available before this session's open, settled after the prior session; volume is cumulative through the shown quote timestamps.",
    interpretation: "Contract volume is activity, not proof of opening trades, purchases, institutional intent or bullish flow. Ratios and concentrations cover only the timestamp-aligned returned contracts.",
  };
}

/** At most three calendar years: fewer than 1,000 daily sessions, one credit. */
export const DAILY_PRICE_ADJUSTMENT = "split-adjusted price; dividends unadjusted";
type DatedClose = MarketBar & { complete: boolean; volumeComplete: boolean; provenance: { source: string; fetchedAt: string; adjustment: string; session: string; currency: string; volumeBasis: string } };
function datedDailyBar(row: MarketBar, fetchedAt: string, source: "ibkr" | "marketdata", adjustment = DAILY_PRICE_ADJUSTMENT): DatedClose {
  const volumeKnown = row.volume !== undefined && Number.isFinite(row.volume) && row.volume >= 0;
  const complete = row.date <= settledUSSessionDate(fetchedAt) && Number.isFinite(row.close) && row.close > 0
    && (row.volume === undefined || volumeKnown);
  return { ...row, complete, volumeComplete: complete && volumeKnown,
    provenance: { source: source === "ibkr" ? "ibkr-tws-historical-bars" : "marketdata-app", fetchedAt,
      adjustment, session: "regular", currency: "USD", volumeBasis: source === "ibkr" ? "IBKR filtered trades" : "provider reported trades" } };
}

export async function dailyOHLCV(symbol: string, from: string, to: string, opts: { forceFresh?: boolean; adjustSplits?: boolean; beforeRequest?: () => void | Promise<void>; onCredits?: (credits: number) => void; outageBars?: boolean | "bootstrap"; collectionBars?: boolean } = {}) {
  if (Date.parse(to) - Date.parse(from) > 1095 * 864e5) throw new Error("Daily collector requests are bounded to three years.");
  let fetchedAt = Date.now();
  const c = await get(`/v1/stocks/candles/D/${encodeURIComponent(symbol.toUpperCase())}/`, {
    from, to, adjustsplits: String(opts.adjustSplits ?? true), adjustdividends: "false",
  }, { mode: false, ttlOpenMin: 60, ttlClosedMin: 360, forceFresh: opts.forceFresh, outageBars: opts.outageBars, collectionBars: opts.collectionBars, beforeRequest: opts.beforeRequest, onCredits: opts.onCredits, onFetchedAt: (at) => { fetchedAt = at; } });
  const rows = (c.t ?? []).flatMap((t, i) => {
    if (typeof t !== "number") return [];
    const date = sessionClock(new Date(t * 1000).toISOString()).date;
    return date >= from && date <= to ? [datedDailyBar({ date, open: col<number>(c, "o", i), high: col<number>(c, "h", i), low: col<number>(c, "l", i), close: col<number>(c, "c", i)!, volume: col<number>(c, "v", i) }, new Date(fetchedAt).toISOString(), "marketdata", opts.adjustSplits === false ? "unadjusted price; dividends unadjusted" : DAILY_PRICE_ADJUSTMENT)] : [];
  });
  return { bars: rows, fetchedAt: new Date(fetchedAt).toISOString() };
}

/** Session dates from the same candle provider; absent dates are not fabricated trading days. */
export async function marketDataDailyCloses(symbol: string, from: string, to: string): Promise<DatedClose[]> {
  const response = await dailyOHLCV(symbol, from, to);
  // Cache reads retain their original fetch time; a later read cannot settle an early candle.
  return response.bars.filter(b => b.complete && Number.isFinite(b.close) && b.close > 0).map(b => sourced(b)).sort((a, b) => a.date.localeCompare(b.date));
}

export async function dailyCloses(symbol: string, from: string, to: string): Promise<DatedClose[]> {
  const ib = await ibkrBars(symbol, from, to);
  return ib.value ? ib.value.map(b => datedDailyBar(b, b.receivedAt ?? new Date().toISOString(), "ibkr")).filter(b => b.complete)
    : (await marketDataDailyCloses(symbol, from, to)).map((r) => sourced(r, ib.unavailable));
}

export async function candleSessions(symbol: string, from: string, to: string): Promise<string[]> {
  return [...new Set((await dailyCloses(symbol, from, to)).map((b) => b.date))];
}

/** Explicit cached-only broad IV read: one request/credit, with no price columns. */
export async function relativeValueChain(symbol: string, from: string, to: string): Promise<OptionRow[]> {
  const c = await get(`/v1/options/chain/${encodeURIComponent(symbol.toUpperCase())}/`, {
    expiration: "all", from, to, columns: CHAIN_COLUMNS, nonstandard: "false", mode: "cached",
  }, { mode: false, ttlOpenMin: 5, ttlClosedMin: 360 });
  return parseOptionChain(c);
}

/** Reuse source chain-IV histories, caching only compact dated surfaces in the desk data dir. */
export function optionRelativeValue(symbol: string, opts: { current?: OptionRow[]; tenorDays?: number; from?: string; to?: string } = {}) {
  const sym = symbol.trim().toUpperCase();
  if (!/^[A-Z0-9][A-Z0-9._-]*$/.test(sym)) throw new Error("Invalid option underlying symbol.");
  const now = new Date().toISOString(), today = sessionClock(now).date;
  const own = join(config().dataDir, "options-chain", sym);
  const source = existsSync(own) ? own : join(config().omlDir, "data", "options-chain", sym);
  const dir = join(config().dataDir, "cache", "chain-iv", sym), observedDir = join(dir, "observed");
  const datedFiles = (path: string) => existsSync(path) ? readdirSync(path).filter((f) => /^\d{4}-\d{2}-\d{2}\.json$/.test(f) && f.slice(0, 10) <= today).sort() : [];
  const sourceNames = datedFiles(source), observedNames = datedFiles(observedDir);
  const fetched = opts.current ? volatilitySurface(opts.current, now) : undefined;
  const referenceDay = fetched?.session ?? [...sourceNames, ...observedNames].sort().at(-1)?.slice(0, 10) ?? today;
  const cutoff = new Date(Date.parse(referenceDay) - 365 * 864e5).toISOString().slice(0, 10);
  const files = sourceNames.filter((f) => f.slice(0, 10) >= cutoff);
  const history: ReturnType<typeof volatilitySurface>[] = [];
  let unreadable = 0;
  for (const file of files) {
    const path = join(source, file), cache = join(dir, file), stat = statSync(path);
    try {
      const old = existsSync(cache) ? JSON.parse(readFileSync(cache, "utf8")) as { version: number; mtimeMs: number; size: number; surface: ReturnType<typeof volatilitySurface> } : undefined;
      if (old?.version === 1 && old.mtimeMs === stat.mtimeMs && old.size === stat.size && (!old.surface.asOf || Date.parse(old.surface.asOf) <= Date.parse(now))) { history.push(old.surface); continue; }
    } catch { /* Rebuild a malformed compact cache from its source. */ }
    try {
      const raw = JSON.parse(readFileSync(path, "utf8")) as { asOf: string; underlyingPrice: number; contracts: { occSymbol?: string; expiration: string; right: string; strike: number; impliedVolatility?: number; delta?: number; quoteAsOf?: string; bid?: number; ask?: number }[]; greeksProvenance?: { source?: string } };
      if (!Array.isArray(raw.contracts) || !Number.isFinite(Date.parse(raw.asOf)) || Date.parse(raw.asOf) > Date.parse(now)) { unreadable++; continue; }
      // Model-derived sidecars are separate files and excluded; do not mix model and provider IV.
      if (raw.greeksProvenance?.source && raw.greeksProvenance.source !== "provider") { unreadable++; continue; }
      const contracts: VolatilityContract[] = raw.contracts.filter((r) => r.right === "C" || r.right === "P").map((r) => ({ optionSymbol: r.occSymbol, expiration: r.expiration,
        side: r.right === "P" ? "put" : "call", strike: r.strike, iv: r.impliedVolatility, delta: r.delta,
        underlyingPrice: raw.underlyingPrice, updated: r.quoteAsOf, bid: r.bid, ask: r.ask }));
      const surface = volatilitySurface(contracts, raw.asOf);
      if (!cachedDataOnly()) {
        mkdirSync(dir, { recursive: true });
        writeFileSync(cache, JSON.stringify({ version: 1, mtimeMs: stat.mtimeMs, size: stat.size, surface }));
      }
      history.push(surface);
    } catch { unreadable++; }
  }
  const observedFiles = observedNames.filter((f) => f.slice(0, 10) >= cutoff);
  for (const file of observedFiles) try {
    const surface = JSON.parse(readFileSync(join(observedDir, file), "utf8")) as ReturnType<typeof volatilitySurface>;
    if (surface.asOf && Date.parse(surface.asOf) <= Date.parse(now) && Array.isArray(surface.termStructure)) history.push(surface);
    else unreadable++;
  } catch { unreadable++; }
  const current = fetched ?? [...history].sort((a, b) => (a.asOf ?? "").localeCompare(b.asOf ?? "")).at(-1) ?? volatilitySurface([], now);
  if (!cachedDataOnly() && opts.current && current.session && current.termStructure.length) {
    const prior = history.filter((s) => s.session === current.session).sort((a, b) => (a.asOf ?? "").localeCompare(b.asOf ?? "")).at(-1);
    // Retain one provider observation per session. A stale cached read cannot replace a newer one.
    if (!prior || current.asOf! > prior.asOf!) {
      mkdirSync(observedDir, { recursive: true });
      writeFileSync(join(observedDir, `${current.session}.json`), JSON.stringify(current));
    }
  }
  const latestStoredAsOf = history.map((s) => s.asOf).filter((s): s is string => !!s).sort().at(-1) ?? null;
  const tenorDays = opts.tenorDays ?? 30;
  const referenceIV = ivHistoryComparison(current, history, tenorDays);
  const quoteClock = sessionClock(current.asOf ?? now);
  // Intraday IV must never see a later closing bar from the same civil date.
  // Scheduled NYSE early closes: https://www.nyse.com/trade/hours-calendars (2026–2028).
  const closeMinute = ["2026-11-27", "2026-12-24", "2027-11-26", "2028-07-03", "2028-11-24"].includes(quoteClock.date) ? 780 : 960;
  const beforeQuote = (b: { date: string }) => b.date < quoteClock.date || (b.date === quoteClock.date && quoteClock.minute >= closeMinute);
  const stock = bars(sym).filter(beforeQuote), benchmark = bars(config().benchmark).filter(beforeQuote);
  const rv20 = realizedVolatility(stock, 20, benchmark.length ? benchmark : undefined), rv60 = realizedVolatility(stock, 60, benchmark.length ? benchmark : undefined);
  const difference = (iv: number | null, rv: number | null) => iv !== null && rv !== null ? Math.round((iv - rv) * 1000) / 1000 : null;
  const termStructure = current.termStructure.filter((r) => (!opts.from || r.expiration >= opts.from) && (!opts.to || r.expiration <= opts.to)).map((r) => ({ ...r, atmIVMinusRV20Pp: difference(r.atmIVPct, rv20.pct), atmIVMinusRV60Pp: difference(r.atmIVPct, rv60.pct) }));
  return { symbol: sym, source: opts.current ? "marketdata_cached_chain" : "stored_chain_history", asOf: current.asOf, session: current.session,
    referenceIV: { ...referenceIV, minusRV20Pp: difference(referenceIV.ivPct, rv20.pct), minusRV60Pp: difference(referenceIV.ivPct, rv60.pct) },
    realizedVolatility: { rv20, rv60 }, termStructure,
    coverage: { ...current.coverage, latestStoredAsOf, currentOlderThanStored: !!(current.asOf && latestStoredAsOf && current.asOf < latestStoredAsOf), storedSnapshots: files.length, retainedDeskSessions: observedFiles.length, unreadableOrNonProviderSnapshots: unreadable, availableSurfaces: history.length },
    ...(current.unavailable ? { unavailable: current.unavailable } : {}),
    method: "Provider IV/delta, dated by quote timestamp; an independent Greeks clock is unavailable. Latest quote-minute cohort only, duplicates removed. DTE uses expiry minus the New York quote civil date. ATM IV linearly interpolates strikes on each side at the median observed underlying mark, then averages call and put IV; both sides required. 25-delta IV interpolates absolute provider delta among OTM contracts; skew = put minus call, percentage points. No smile extrapolation. Reference-tenor IV interpolates total variance across expiries. Percentile = fraction of prior comparable daily observations strictly below current IV; rank = position in the min/max range including current (null for a constant range or no history). History is the available part of the last 365 calendar days, not an assumed full year. RV = sample standard deviation of 20/60 close-to-close log returns × sqrt(252); dated local closes only, adjustment as supplied by the source. IV minus RV compares forward implied volatility with backward realized volatility, in percentage points; neither is a forecast or an execution price.",
  };
}
