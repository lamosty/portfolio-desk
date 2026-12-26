import { randomUUID } from "node:crypto";
import { budgetStatus } from "../src/data/marketdata";
import { MARKETDATA_USAGE_WARNING } from "../src/data/marketdata-usage";
import { publishedSettlements, shortInterestCycle } from "../src/data/finra";
import { sessionClock, settledUSSessionDate, usRegularCloseMinute } from "../src/data/volume";
import { shiftDate } from "../src/calc/wild-list";
import { calendarDays, EXTENDED_EMPTY_RETRY_DAYS, extendedRow, freshChain, optionsMeasures, PLAIN_US_SYMBOL, type PositioningPass } from "../src/calc/positioning-record";
import { appendExtendedRow, appendOptionsRow, appendPositioningRun, appendShortRow, positioningCandles, positioningChain, positioningSetFromStore,
  readExtendedEmptyMarkers, readExtendedRows, readOptionsRows, readShortRows, writePositioningSet, writePositioningStatus, type PositioningRun } from "../src/data/positioning-record";
import { symbolFailureReason } from "./collector-failure";

/** The desk's own rolling 24-hour use, plus what is in flight, stays this far under the usage report's warning line. */
export const POSITIONING_DAY_CEILING = MARKETDATA_USAGE_WARNING - 1000;
/** Credits left at the provider stay this far above the configured reserve. */
const PROVIDER_MARGIN = 1000;
const DEFAULT_CAP: Record<PositioningPass, number> = { close: 1100, evening: 1300, preopen: 300, backfill: 2000 };
/** Credits held back before a dated chain or a multi-day candle request; the provider's own count settles the run's total. */
const DATED_CHAIN_RESERVE = 10, HISTORY_CANDLE_RESERVE = 2;
/** The backfill's candle request reaches this many calendar days back, enough for 60 sessions. */
const HISTORY_CANDLE_DAYS = 88;
const BACKFILL_SESSIONS = 60, BACKFILL_NEWEST = 20;
/** The provider fills in a dated chain's deltas and implied volatility some time after the session, so a recent chain
 * without any delta is asked again on a later run; an older one is stored as it comes. */
const GREEKS_SETTLE_DAYS = 7;
/** FINRA cycles kept per name, and how many missing cycles one evening run fetches. */
const SHORT_CYCLES = 12, SHORT_CYCLES_PER_RUN = 3;
class Stop extends Error {}
/** The two stops that mean a failure rather than a limit; the run and its status carry `failureStop` for the health sweep. */
const REQUEST_FAILURE = "Provider work stopped after a request failure.", SYMBOL_FAILURES = "Stopped after three consecutive symbol failures.";

/** Up to `n` sessions ending at `from`, newest first; stops where the published calendar ends. */
function sessionsBack(from: string, n: number) {
  const out: string[] = [];
  for (let day = from, steps = 0; out.length < n && steps < n * 3; day = shiftDate(day, -1), steps++) {
    if (usRegularCloseMinute(day) !== undefined) out.push(day);
  }
  return out;
}

/** Walks the set in priority order; every stored name is appended at once, so a stopped run is simply started again. */
export async function collectPositioning(args: { pass: PositioningPass; creditCap?: number; symbols?: string[]; now?: () => number; pause?: (ms: number) => Promise<void> }) {
  const now = args.now ?? Date.now, pause = args.pause ?? Bun.sleep, startedAt = new Date(now()).toISOString(), clock = sessionClock(startedAt);
  const backfill = args.pass === "backfill";
  const session = backfill ? settledUSSessionDate(startedAt) : clock.date, close = usRegularCloseMinute(session), creditCap = args.creditCap ?? DEFAULT_CAP[args.pass];
  if (!Number.isSafeInteger(creditCap) || creditCap < 0) throw new Error("credit cap must be a non-negative integer.");
  if (!backfill && (close === undefined || (args.pass === "preopen" ? clock.minute >= close : clock.minute < close))) return { pass: args.pass, session, ran: false as const };

  // Every pass walks the same set: holdings, their peers and the leveraged funds on either.
  let names: string[], holdings: string[];
  const warnings: string[] = [];
  if (args.symbols) names = holdings = [...new Set(args.symbols.map(s => s.trim().toUpperCase()).filter(s => PLAIN_US_SYMBOL.test(s)))];
  else {
    const set = positioningSetFromStore(startedAt, warnings);
    writePositioningSet({ ...set, session });
    names = set.names;
    holdings = Object.keys(set.holdings);
  }
  const runId = randomUUID(), attribution = { source: "runner" as const, job: "collect-positioning", runId };
  let credits = 0, stored = 0, skipped = 0, empty = 0, notFresh = 0, failed = 0, shortDates = 0, consecutiveFailures = 0, stopReason: string | undefined, requests = 0;
  const guard = (size: number) => () => {
    if (credits + size > creditCap) throw new Stop("Run credit cap reached.");
    const b = budgetStatus();
    if (b.usedLast24h + b.inFlight + size > POSITIONING_DAY_CEILING) throw new Stop("Day ceiling reached.");
    if (b.providerRemaining !== null && b.providerRemaining - b.inFlight - size < b.reserveFloor + PROVIDER_MARGIN) throw new Stop("Provider reserve reached.");
  };
  const failedNames = new Set<string>();
  /** A 400 or 404 counts toward the three in a row only for a name already stored for this kind of request: a name the
   * provider never answered for fails on every run, so counting it would stop every run at the same place. */
  const request = async <T>(symbol: string, known: boolean, send: () => Promise<T>): Promise<T | undefined> => {
    // Outside the host lock, so another process's waiting request goes first.
    if (requests++) await pause(200);
    try { const out = await send(); consecutiveFailures = 0; return out; }
    catch (error) {
      if (error instanceof Stop) { stopReason = error.message; return; }
      const reason = symbolFailureReason(error);
      failed++;
      failedNames.add(symbol);
      if (!reason) stopReason = REQUEST_FAILURE;
      else if (known && ++consecutiveFailures >= 3) stopReason = SYMBOL_FAILURES;
    }
  };
  const storedSkip = () => { skipped++; consecutiveFailures = 0; };
  const opts = (size = 1) => ({ beforeRequest: guard(size), onCredits: (n: number) => { credits += n; }, attribution, ...(size === 1 ? {} : { credits: size }) });

  const candles = async (pass: "evening" | "preopen") => {
    for (const symbol of names) {
      if (stopReason) return;
      const rows = readExtendedRows(symbol);
      if (rows.some(r => r.session === session && r.pass === pass)) { storedSkip(); continue; }
      const got = await request(symbol, rows.length > 0, () => positioningCandles(symbol, session, opts()));
      if (!got) continue;
      appendExtendedRow(symbol, extendedRow(got.candles, session, pass, got.fetchedAt));
      stored++;
    }
  };
  const chains = async (pass: "close" | "evening") => {
    for (const symbol of names) {
      if (stopReason) return;
      const rows = readOptionsRows(symbol);
      if (rows.some(r => r.session === session)) { storedSkip(); continue; }
      const got = await request(symbol, rows.length > 0, () => positioningChain(symbol, session, opts()));
      if (!got) continue;
      if (got.empty) { appendOptionsRow(symbol, { session, pass, fetchedAt: got.fetchedAt, source: "live", empty: true }); empty++; continue; }
      const { newestQuoteAt, ...measures } = optionsMeasures(got.rows, session);
      if (!freshChain(newestQuoteAt, session)) { notFresh++; continue; }
      appendOptionsRow(symbol, { session, pass, fetchedAt: got.fetchedAt, source: "live", newestQuoteAt, ...measures });
      stored++;
    }
  };

  /** One multi-day candle request per name, split into session rows; a name with any backfill row is done. A request
   * that adds no row leaves an empty marker, and the name waits `EXTENDED_EMPTY_RETRY_DAYS` calendar days before it is
   * asked again; its credits count like any other request's. */
  const extendedHistory = async (sessions: string[]) => {
    for (const symbol of names) {
      if (stopReason) return;
      const rows = readExtendedRows(symbol);
      if (rows.some(r => r.pass === "backfill")) { storedSkip(); continue; }
      if (readExtendedEmptyMarkers(symbol).some(m => calendarDays(m.session, session) < EXTENDED_EMPTY_RETRY_DAYS)) { storedSkip(); continue; }
      const got = await request(symbol, rows.length > 0, () => positioningCandles(symbol, session, opts(HISTORY_CANDLE_RESERVE), shiftDate(session, -(HISTORY_CANDLE_DAYS - 1))));
      if (!got) continue;
      const have = new Set(rows.map(r => r.session));
      let added = 0;
      for (const day of sessions) {
        if (have.has(day)) continue;
        const row = extendedRow(got.candles, day, "backfill", got.fetchedAt);
        if (!row.pre.length && !row.post.length && row.regularOpen === undefined) continue;
        appendExtendedRow(symbol, row);
        stored++; added++;
      }
      if (!added) { appendExtendedRow(symbol, { session, pass: "backfill", fetchedAt: got.fetchedAt, empty: true }); empty++; }
    }
  };
  /** Dated chains, newest session first across the names; a name whose chain came back empty has no older chains to find. */
  const storedSessions = new Map<string, Set<string>>(), noOptions = new Set<string>();
  const optionsHistory = async (symbols: string[], sessions: string[]) => {
    for (const day of sessions) {
      for (const symbol of symbols) {
        if (stopReason) return;
        if (noOptions.has(symbol) || failedNames.has(symbol)) continue;
        let have = storedSessions.get(symbol);
        if (!have) {
          const rows = readOptionsRows(symbol), newest = rows.reduce<typeof rows[number] | undefined>((a, r) => !a || r.session >= a.session ? r : a, undefined);
          if (newest?.empty) { noOptions.add(symbol); continue; }
          storedSessions.set(symbol, have = new Set(rows.map(r => r.session)));
        }
        if (have.has(day)) { storedSkip(); continue; }
        const got = await request(symbol, have.size > 0, () => positioningChain(symbol, day, opts(DATED_CHAIN_RESERVE), true));
        if (!got) continue;
        if (!got.empty && calendarDays(day, session) < GREEKS_SETTLE_DAYS && !got.rows.some(r => typeof r.delta === "number")) { notFresh++; continue; }
        have.add(day);
        if (got.empty) { appendOptionsRow(symbol, { session: day, pass: "backfill", fetchedAt: got.fetchedAt, source: "history", empty: true }); empty++; noOptions.add(symbol); continue; }
        const { newestQuoteAt, ...measures } = optionsMeasures(got.rows, day);
        appendOptionsRow(symbol, { session: day, pass: "backfill", fetchedAt: got.fetchedAt, source: "history", ...(newestQuoteAt ? { newestQuoteAt } : {}), ...measures });
        stored++;
      }
    }
  };

  /** FINRA's published cycles, newest first; FINRA spends no provider credits, so it runs even after a credit stop. */
  const shortHistory = async () => {
    try {
      const dates = (await publishedSettlements()).slice(-SHORT_CYCLES).reverse();
      const have = new Map(names.map(s => [s, new Set(readShortRows(s).map(r => r.settlementDate))]));
      for (const date of dates) {
        if (shortDates >= SHORT_CYCLES_PER_RUN) return;
        const lacking = names.filter(s => !have.get(s)!.has(date));
        if (!lacking.length) continue;
        const found = await shortInterestCycle(date, lacking), fetchedAt = new Date(now()).toISOString();
        for (const symbol of lacking) {
          const r = found.get(symbol);
          appendShortRow(symbol, r ? { settlementDate: date, fetchedAt, shortShares: r.shortShares, ...(r.averageDailyVolume !== undefined ? { averageDailyVolume: r.averageDailyVolume } : {}),
            ...(r.daysToCover !== undefined ? { daysToCover: r.daysToCover } : {}), priorCycleRevised: r.priorCycleRevised } : { settlementDate: date, fetchedAt, notCovered: true });
        }
        shortDates++;
      }
    } catch { failed++; stopReason ??= "FINRA short interest unavailable."; }
  };

  if (args.pass === "close") await chains("close");
  else if (args.pass === "evening") { await candles("evening"); await chains("evening"); await shortHistory(); }
  else if (args.pass === "preopen") await candles("preopen");
  else {
    // `rest` is the peers and the funds on holdings and peers.
    const sessions = sessionsBack(session, BACKFILL_SESSIONS), held = new Set(holdings), rest = names.filter(s => !held.has(s));
    // The pass's own session belongs to the close and evening passes; the dated chains are the sessions before it.
    const earlier = sessionsBack(session, BACKFILL_SESSIONS + 1).filter(d => d !== session).slice(0, BACKFILL_SESSIONS);
    await extendedHistory(sessions);
    await optionsHistory(holdings, earlier);
    await optionsHistory(rest, earlier.slice(0, BACKFILL_NEWEST));
    await optionsHistory(rest, earlier.slice(BACKFILL_NEWEST));
  }

  const run: PositioningRun = { pass: args.pass, session, startedAt, finishedAt: new Date(now()).toISOString(), names: names.length,
    stored, skipped, empty, notFresh, failed, credits, shortDates, ...(stopReason ? { stopReason } : {}), ...(warnings.length ? { warnings } : {}),
    ...(stopReason === REQUEST_FAILURE || stopReason === SYMBOL_FAILURES ? { failureStop: true as const } : {}) };
  appendPositioningRun(run);
  writePositioningStatus(run);
  return { ...run, ran: true as const };
}

if (import.meta.main) {
  try {
    const args = process.argv.slice(2), value = (flag: string) => { const i = args.indexOf(flag); return i < 0 ? undefined : args[i + 1]; };
    const pass = value("--pass"), cap = value("--credit-cap"), symbols = value("--symbols");
    if (pass !== "close" && pass !== "evening" && pass !== "preopen" && pass !== "backfill") throw new Error("--pass must be close, evening, preopen or backfill.");
    console.log(JSON.stringify(await collectPositioning({ pass, creditCap: cap === undefined ? undefined : Number(cap), symbols: symbols?.split(",") })));
  } catch (error) { console.error(`Positioning collection failed: ${error instanceof Error ? error.message : "unknown error"}`); process.exitCode = 1; }
}
