#!/usr/bin/env bun
// After the US close, fetch the just-settled session's daily bar for every breadth member
// that lacks it, in MarketData bulk requests (one credit per symbol), so the washout
// reading exists at the close instead of after the six-hour settled sweep.
// The bars are written exactly as the sweep writes MarketData bars. The sweep then sees
// them as up to date, and its next run fetches them again as its overlap and checks the
// close and adjustment basis like any other stored bar.
// The reading is saved for display only: the 07:00 poll stays the one place that arms
// and sends, so nobody is woken at night for something the owner can only act on at the open.
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { config } from "../src/config";
import { breadthHistory, deskBreadthSource, MIN_BREADTH_COVERAGE } from "../src/calc/breadth";
import { BREADTH_CLOSE, type BreadthCloseReading } from "../src/breadth-watch";
import { saveLevelJson } from "../src/level-watch";
import { budgetStatus, get, outageBarBudget } from "../src/data/marketdata";
import { BAR_ADJUSTMENT, marketDataBarSymbol } from "../src/data/collect-bars";
import { deskBarFile, deskHistoryBars, type Bar } from "../src/data/bars";
import { sessionClock, settledUSSessionDate } from "../src/data/volume";

type Columns = Record<string, unknown[]> & { s?: string };
export type CloseCandles = (symbols: string[], date: string, credits: number) => Promise<{ columns: Columns; fetchedAt: string }>;
const CHUNK = 500;

const bulkCandles = (runId: string): CloseCandles => async (symbols, date, credits) => {
  let at = Date.now();
  const columns = await get("/v1/stocks/bulkcandles/D/", { symbols: symbols.join(","), date, adjustsplits: "true" },
    { mode: false, forceFresh: true, ttlOpenMin: 0, ttlClosedMin: 0, credits, collectionBars: true,
      attribution: { source: "runner", job: "close-breadth", runId }, onFetchedAt: t => { at = t; } });
  return { columns, fetchedAt: new Date(at).toISOString() };
};

const lastComplete = (rows: Bar[]) => rows.filter(b => b.complete !== false).at(-1);
const num = (c: Columns, key: string, i: number) => { const v = c[key]?.[i]; return typeof v === "number" && Number.isFinite(v) ? v : undefined; };

export async function closeBreadth(o: { now?: string; candles?: CloseCandles } = {}) {
  const cfg = config(), maxCredits = cfg.breadth?.closeCollect?.maxCredits ?? 0;
  if (!Number.isSafeInteger(maxCredits) || maxCredits < 0) throw new Error("breadth.closeCollect.maxCredits must be a whole number of credits.");
  if (maxCredits === 0) return { off: true as const, summary: "Close breadth collection is off: breadth.closeCollect.maxCredits is 0." };
  const budget = budgetStatus();
  if (maxCredits > budget.budget) throw new Error(`breadth.closeCollect.maxCredits (${maxCredits}) is above the desk's daily MarketData allowance (${budget.budget}).`);
  const now = o.now ?? new Date().toISOString(), session = settledUSSessionDate(now);
  // Noon in New York is before that day's 17:00 boundary, so this is the session before.
  const previous = settledUSSessionDate(`${session}T16:00:00Z`);
  const source = deskBreadthSource(), symbols = [...new Set([...source.members, cfg.benchmark])];
  // Only a stored history that ends exactly one session earlier is extended; anything else
  // (no desk file, a gap, another currency) stays the sweep's job, so no gap is created.
  let already = 0;
  const eligible = symbols.filter(symbol => {
    const last = lastComplete(deskHistoryBars(symbol));
    if (last?.date === session) already++;
    return existsSync(deskBarFile(symbol)) && last?.date === previous && (last.provenance?.currency ?? "USD") === "USD";
  });
  let written = 0, older = 0, spent = 0;
  if (eligible.length) {
    if (eligible.length > maxCredits)
      throw new Error(`Close breadth needs ${eligible.length} credits for ${session}; the cap is ${maxCredits}, short by ${eligible.length - maxCredits}.`);
    const daily = outageBarBudget(), analystInFlight = budget.analystInFlight ?? budget.inFlight;
    const rooms: [string, number][] = [["desk's 24-hour allowance", budget.budget - budget.usedLast24h - analystInFlight],
      ["collection's provider-day cap", daily.limit - daily.usedToday - daily.inFlight],
      ...budget.providerRemaining === null ? [] : [["provider balance above the reserve", budget.providerRemaining - budget.inFlight - budget.reserveFloor] as [string, number]]];
    const [name, room] = rooms.reduce((a, b) => b[1] < a[1] ? b : a);
    if (eligible.length > room) throw new Error(`Close breadth needs ${eligible.length} credits for ${session}; the ${name} has ${Math.max(0, room)} left, short by ${eligible.length - Math.max(0, room)}.`);
    const candles = o.candles ?? bulkCandles(randomUUID());
    for (let i = 0; i < eligible.length; i += CHUNK) {
      const chunk = eligible.slice(i, i + CHUNK), back = new Map(chunk.map(s => [marketDataBarSymbol(s).toUpperCase(), s]));
      const { columns: c, fetchedAt } = await candles([...back.keys()], session, chunk.length);
      spent += chunk.length;
      for (let r = 0; r < (c.symbol?.length ?? 0); r++) {
        const symbol = back.get(String(c.symbol![r]).toUpperCase()), t = num(c, "t", r);
        if (!symbol || t === undefined) continue;
        // An account without same-day data returns the previous bar for the date asked.
        if (sessionClock(new Date(t * 1000).toISOString()).date !== session) { older++; continue; }
        const open = num(c, "o", r), high = num(c, "h", r), low = num(c, "l", r), close = num(c, "c", r), volume = num(c, "v", r);
        if (![open, high, low, close].every(v => v !== undefined && v > 0)) continue;
        const file = deskBarFile(symbol), raw = JSON.parse(readFileSync(file, "utf8")) as { series: { TRADES: Bar[] }; meta?: Record<string, unknown> };
        if (lastComplete(raw.series.TRADES)?.date !== previous) continue;
        const merged = [...raw.series.TRADES, { date: session, open: open!, high: high!, low: low!, close: close!, ...(volume !== undefined ? { volume } : {}),
          complete: true, volumeComplete: volume !== undefined,
          provenance: { source: "marketdata-app", fetchedAt, adjustment: BAR_ADJUSTMENT, session: "regular", currency: "USD", volumeBasis: "provider reported trades" } } as Bar];
        const temp = `${file}.${process.pid}.tmp`;
        writeFileSync(temp, JSON.stringify({ ...raw, series: { ...raw.series, TRADES: merged },
          meta: { ...raw.meta, sources: [...new Set(merged.map(b => b.provenance?.source))], lastSyncAt: new Date().toISOString() } }));
        renameSync(temp, file);
        written++;
      }
    }
  }
  const fresh = deskBreadthSource(), dates = fresh.dates.filter(d => d <= session);
  const result = breadthHistory(fresh.members, fresh.readHistories(), dates, 1, MIN_BREADTH_COVERAGE), row = result.latest;
  const covered = row?.asOf === session ? row.above50dDenominator : 0, members = result.universeMembers;
  const fraction = members ? covered / members : 0, reading = row?.asOf === session ? row.pctAbove50d : null;
  const saved: BreadthCloseReading = { checkedAt: new Date().toISOString(), day: session, reading, coverage: { covered, members, fraction }, verdict: "at the 07:00 poll",
    ...(reading === null ? { note: `The ${session} close covers ${covered} of ${members} stocks (${Math.round((1 - fraction) * 1000) / 10}% missing); the settled sweep finishes overnight.` } : {}) };
  saveLevelJson(cfg.dataDir, BREADTH_CLOSE, saved);
  const left = symbols.length - already - written;
  return { off: false as const, session, credits: spent, written, older, left, reading: saved,
    summary: `Close breadth ${session}: ${written} bars written, ${spent} credits, ${left} left to the settled sweep`
      + (older ? `; ${older} members returned an older bar; the account may lack same-day data` : "")
      + `. ${reading === null ? saved.note : `${Number(reading.toFixed(1))}% above the 50-day average on ${covered} of ${members} stocks; verdict at the 07:00 poll.`}` };
}

if (import.meta.main) {
  const cfg = config();
  if (!process.argv.includes("--locked")) {
    // The settled sweep's own lock: the two never write bar files at the same time.
    const child = Bun.spawn(["flock", "-n", "-E", "75", join(cfg.dataDir, "logs", "job-collect-bars.lock"), process.execPath, import.meta.path, "--locked"], { stdout: "inherit", stderr: "inherit" });
    const code = await child.exited;
    if (code === 75) console.log("The settled bar sweep is running; it collects this close.");
    process.exitCode = code === 75 ? 0 : code;
  } else {
    try { console.log((await closeBreadth()).summary); }
    catch (e) { console.error((e as Error).message); process.exitCode = 1; }
  }
}
