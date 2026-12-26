#!/usr/bin/env bun
/**
 * Newswatch gate. scripts/run-job.sh asks it, after the price-watch poll and before the model starts,
 * whether anything happened that the hourly watch exists for. It starts the model only for:
 * - a new filing or headline for a holding since the last check, read through the news tool's own
 *   free feeds (SEC EDGAR, GlobeNewswire, reviewed issuer RSS) and their caches: no MarketData credits;
 * - a holding 5% or more from its previous close: the newest saved broker reading (the account
 *   refresher writes one every few minutes; the gate never connects to the broker) against the last
 *   previous US session's local close. Each 5-point step runs once per holding per New York day, in each
 *   direction: first at 5%, again at 10%, and so on. A move that stays at 6% does not wake the model
 *   every hour; falling back from 10% to 5% runs nothing, a turn from +6% to -6% runs;
 * - an agreed-price alarm this run's poll would deliver. Alarms are enqueued only after a published
 *   note, and a skipped run publishes none, so skipping would hold the alarm back.
 * An uncovered company runs once per New York day; later checks list the gap. Other uncertainty runs
 * the model as before, with the reason.
 *
 * "Since" and the steps reached today live in <dataDir>/logs/newswatch-gate.json. run-job.sh advances
 * them after a skip or after a model run that published; a failed or limited run leaves them, so the
 * next run sees the same news and the same step again. The news cutoff is the earliest successful
 * feed fetch, so a cached snapshot cannot hide a release published before this gate started.
 */
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PUBLISHED_CALENDAR, settledUSSessionDate } from "../src/data/volume";
import type { DeskConfig } from "../src/config";

export const MOVE_PCT = 5;
/** The account refresher writes a reading about every five minutes while the broker is connected. */
export const READING_MAX_AGE_MS = 20 * 60_000;
/** Dead or tiny positions often have no local closes; below this weight they are listed, not a reason to run. */
export const UNCHECKED_WEIGHT_PCT = 1;

export type GateReading = {
  /** "statement": the end-of-day statement in the reading's shape; holdings only, never a move check. */
  source?: "reading" | "statement";
  fetchedAt: string; netLiquidation: number; baseCurrency: string; fx: Record<string, number>;
  positions: { symbol: string; secType: string; currency: string; marketPrice: number; marketValue: number; option?: { underlying: string } }[];
};
export type GateNewsItem = { headline: string; source: string; publishedAt: string; link: string; symbols: string[]; form?: string };
export type GateNews = {
  items: GateNewsItem[]; totalItems: number;
  coverage: { source: string; symbols?: string[]; status: string; observedAt?: string; error?: string; windowTruncated?: boolean }[];
  sourcePauses?: { source: string; until: string | null }[];
};
/** The furthest 5-point step each holding reached in each direction on one New York day. */
export type MoveSteps = { day: string; holdings: Record<string, { up: number; down: number }> };
export type UncoveredNews = { day: string; symbols: string[] };
export type GateMove = { symbol: string; movePct: number; price: number; previousClose: number; previousCloseDate: string; weightPct: number;
  /** False when a published run already handled this step today. */
  newStep?: boolean };
export type GateDeps = {
  now: number; since: string; sinceBasis: string;
  reading: GateReading | undefined;
  closes: (symbol: string) => { date: string; close: number }[];
  news: (symbols: string[], since: string) => Promise<GateNews>;
  /** Symbols with an agreed-price alarm waiting on this run's publication; throws when unknown. */
  alarms: () => string[];
  /** Steps that published runs already handled; ignored unless from the reading's New York day. */
  reached?: MoveSteps;
  uncoveredNews?: UncoveredNews;
  instruments?: NonNullable<DeskConfig["dailyPage"]>["instruments"];
};
export type GateResult = {
  decision: "run" | "skip"; checkedAt: string; since: string; sinceBasis: string; newsThrough: string;
  reasons: string[]; cannotTell: string[]; paused: string[]; holdings: string[]; news: GateNewsItem[]; newsTotal: number;
  moves: GateMove[]; largestMove?: GateMove; unchecked: { symbol: string; weightPct: number; why: string }[]; alarms: string[];
  /** Today's reached steps including this check's moves, saved once the run publishes. */
  steps?: MoveSteps;
  uncoveredNews?: UncoveredNews;
};

const nyDate = (iso: string) => new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(iso));
export const eastern = (iso: string) => new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(iso)) + " ET";
const pct = (n: number) => `${n > 0 ? "+" : ""}${n.toFixed(1)}%`;
const unique = <T,>(xs: T[]) => [...new Set(xs)];

export async function evaluateGate(d: GateDeps): Promise<GateResult> {
  const reasons: string[] = [], cannotTell: string[] = [];
  const result: GateResult = { decision: "skip", checkedAt: new Date(d.now).toISOString(), since: d.since, sinceBasis: d.sinceBasis,
    newsThrough: d.since, reasons, cannotTell, paused: [], holdings: [], news: [], newsTotal: 0, moves: [], unchecked: [], alarms: [] };

  try {
    result.alarms = unique(d.alarms());
    if (result.alarms.length) reasons.push(`agreed-price alarm due for ${result.alarms.join(", ")}`);
  } catch { cannotTell.push("the price-watch journal could not be read for pending alarms"); }

  const r = d.reading;
  if (!r) cannotTell.push("no saved account reading");
  else {
    result.holdings = unique(r.positions.map(p => (p.option?.underlying || p.symbol).trim().toUpperCase()).filter(Boolean));
    const age = d.now - Date.parse(r.fetchedAt);
    if (r.source === "statement") cannotTell.push(`no saved account reading newer than the end-of-day statement of ${r.fetchedAt}`);
    else if (!(age <= READING_MAX_AGE_MS)) cannotTell.push(`the newest saved account reading is ${Number.isFinite(age) ? Math.round(age / 60_000) + " minutes" : "of unknown"} old`);
    else checkMoves(r, d, result);
  }

  if (result.holdings.length) {
    const companies = result.holdings.filter(s => {
      const kind = d.instruments?.[s]?.kind;
      return kind ? kind === "company" : r!.positions.some(p => (p.option?.underlying || p.symbol).trim().toUpperCase() === s && (p.option || p.secType === "STK"));
    });
    const day = nyDate(result.checkedAt);
    const handled = new Set(d.uncoveredNews?.day === day ? d.uncoveredNews.symbols : []);
    const recordUncovered = (symbols: string[]) => {
      for (const symbol of symbols) {
        const why = `no news source checked for ${d.instruments?.[symbol]?.name ?? symbol}`;
        if (!handled.has(symbol)) cannotTell.push(why);
        else {
          const weightPct = r!.positions.filter(p => (p.option?.underlying || p.symbol).trim().toUpperCase() === symbol)
            .reduce((sum, p) => sum + Math.abs(p.marketValue * (p.currency === r!.baseCurrency ? 1 : r!.fx[p.currency] ?? 0)), 0) / r!.netLiquidation * 100;
          result.unchecked.push({ symbol, weightPct: Math.round(weightPct * 100) / 100, why });
        }
        handled.add(symbol);
      }
      result.uncoveredNews = { day, symbols: [...handled].sort() };
    };
    try {
      const n = await d.news(result.holdings, d.since);
      result.news = n.items; result.newsTotal = n.totalItems;
      const observed = n.coverage.filter(c => c.status === "ok").map(c => Date.parse(c.observedAt ?? ""));
      // A warm cache can predate a headline published just before this check.
      // An unknown observation time cannot safely move the cutoff forward.
      if (observed.length && observed.every(Number.isFinite)) result.newsThrough = new Date(Math.min(d.now, ...observed)).toISOString();
      const uncovered = companies.filter(s => !n.coverage.some(c => c.status === "ok" && c.symbols?.includes(s)));
      recordUncovered(uncovered);
      if (n.totalItems) reasons.push(`${n.totalItems} new filing${n.totalItems === 1 ? "" : "s"} or headline${n.totalItems === 1 ? "" : "s"} for ${unique(n.items.flatMap(i => i.symbols.filter(s => result.holdings.includes(s)))).join(", ") || "holdings"}`);
      // A source the desk paused after it refused or blocked us is a known gap with a retry time, not a
      // failure of this check: counting a known pause would repeatedly run the model without new evidence.
      // The model's news tool has the same gap. Other failures still run.
      const paused = new Map((n.sourcePauses ?? []).map(p => [p.source, p.until]));
      const failed = new Map<string, { source: string; error: string; symbols: string[] }>();
      for (const c of n.coverage) {
        if (c.status === "error" && paused.has(c.source)) continue;
        if (c.status === "error") {
          const key = c.source + "\n" + (c.error ?? ""), row = failed.get(key) ?? { source: c.source, error: c.error ?? "", symbols: [] };
          row.symbols.push(...(c.symbols ?? []).filter(s => !uncovered.includes(s)));
          if (!c.symbols?.length || row.symbols.length) failed.set(key, row);
        } else if (c.windowTruncated) cannotTell.push(`${c.source} returned a full page newer than the last check for ${(c.symbols ?? []).join(", ")}`);
      }
      for (const f of failed.values()) cannotTell.push(`${f.source} failed for ${unique(f.symbols).join(", ") || "a holding"}${f.error ? ` (${f.error.slice(0, 120)})` : ""}`);
      for (const [source, until] of paused) result.paused.push(`${source} is paused after refusing the desk${until ? ` until ${eastern(until)}` : ""}, so its releases were not checked`);
    } catch (e) {
      recordUncovered(companies);
      if (!companies.length) cannotTell.push(`the news source failed (${e instanceof Error ? e.message.slice(0, 120) : "unknown error"})`);
    }
  }

  const stepped = result.moves.filter(m => m.newStep);
  if (stepped.length) reasons.push(stepped.map(m => `${m.symbol} ${pct(m.movePct)}`).join(", ") + " from the previous close");
  if (cannotTell.length) reasons.push(`could not tell: ${cannotTell.join("; ")}`);
  result.decision = reasons.length ? "run" : "skip";
  return result;
}

function checkMoves(r: GateReading, d: GateDeps, out: GateResult) {
  const day = nyDate(r.fetchedAt);
  const previousSession = day >= PUBLISHED_CALENDAR.first && day <= PUBLISHED_CALENDAR.last ? settledUSSessionDate(`${day}T12:00:00Z`) : undefined;
  const weight = (p: GateReading["positions"][number]) => {
    const fx = p.currency === r.baseCurrency ? 1 : r.fx[p.currency];
    return r.netLiquidation > 0 && fx && Number.isFinite(fx) ? Math.abs(p.marketValue * fx / r.netLiquidation * 100) : NaN;
  };
  const stock = new Map(r.positions.filter(p => !p.option).map(p => [p.symbol.trim().toUpperCase(), p]));
  const holdings: MoveSteps["holdings"] = structuredClone(d.reached?.day === day ? d.reached.holdings : {});
  const bySymbol = new Map<string, number>();
  for (const p of r.positions) {
    const s = (p.option?.underlying || p.symbol).trim().toUpperCase();
    bySymbol.set(s, (bySymbol.get(s) ?? 0) + (Number.isFinite(weight(p)) ? weight(p) : 0));
  }
  for (const [symbol, weightPct] of bySymbol) {
    const price = stock.get(symbol)?.marketPrice;
    let why = "";
    if (!stock.has(symbol)) why = "option only; the underlying's price is not in the account reading";
    else if (!(typeof price === "number" && price > 0)) why = "no current mark";
    const prev = previousSession && previousSession >= PUBLISHED_CALENDAR.first ? d.closes(symbol).find(b => b.date === previousSession && b.close > 0) : undefined;
    if (!why && !prev) why = previousSession && previousSession >= PUBLISHED_CALENDAR.first ? `no previous close for ${previousSession} in local history` : "previous US session is outside the published calendar";
    if (why) {
      out.unchecked.push({ symbol, weightPct: Math.round(weightPct * 100) / 100, why });
      if (weightPct >= UNCHECKED_WEIGHT_PCT) out.cannotTell.push(`${symbol} (${weightPct.toFixed(1)}% of the portfolio): ${why}`);
      continue;
    }
    const move: GateMove = { symbol, movePct: (price! / prev!.close - 1) * 100, price: price!, previousClose: prev!.close, previousCloseDate: prev!.date, weightPct: Math.round(weightPct * 100) / 100 };
    if (!out.largestMove || Math.abs(move.movePct) > Math.abs(out.largestMove.movePct)) out.largestMove = move;
    const step = moveStep(move.movePct);
    if (!step) continue;
    const dir = move.movePct > 0 ? "up" : "down", had = holdings[symbol] ?? { up: 0, down: 0 };
    move.newStep = step > had[dir];
    holdings[symbol] = { ...had, [dir]: Math.max(step, had[dir]) };
    out.moves.push(move);
  }
  out.moves.sort((a, b) => Math.abs(b.movePct) - Math.abs(a.movePct));
  out.steps = { day, holdings };
}

/** 5% is step 1, 10% step 2; the epsilon keeps 105 / 100 at step 1 despite float error. */
const moveStep = (movePct: number) => Math.floor(Math.abs(movePct) / MOVE_PCT + 1e-9);

/** One log line; symbols and percentages only, never account details. */
export function gateLine(g: GateResult) {
  if (g.decision === "run") return `run: ${g.reasons.join("; ")}${g.paused.length ? `; ${g.paused.join("; ")}` : ""}`;
  const largest = g.largestMove ? `largest move ${g.largestMove.symbol} ${pct(g.largestMove.movePct)}` : "no move checked";
  const moved = g.moves.length ? `no holding moved a further ${MOVE_PCT}% today (${g.moves.map(m => `${m.symbol} ${pct(m.movePct)}`).join(", ")} already handled)`
    : `no holding moved ${MOVE_PCT}% (${largest})`;
  const paused = g.paused.length ? `; ${g.paused.join("; ")}` : "";
  const unchecked = g.unchecked.length ? `; unchecked: ${g.unchecked.map(u => `${u.symbol}: ${u.why}`).join("; ")}` : "";
  return `skip: no new filing or headline for ${g.holdings.length} holding${g.holdings.length === 1 ? "" : "s"} since ${eastern(g.since)}, ${moved}, no agreed-price alarm due${unchecked}${paused}`;
}

/** The block the model reads first, so it starts from what triggered the run. */
export function gateTrigger(g: GateResult) {
  const lines = [`Newswatch gate: the code check before this run (${eastern(g.checkedAt)}) started it for these reasons.`];
  if (g.alarms.length) lines.push(`- Agreed-price alarm due for ${g.alarms.join(", ")}: the trusted runner delivers it after this run's note is published.`);
  for (const i of g.news.slice(0, 40)) lines.push(`- New since ${eastern(g.since)}: ${i.symbols.join("/")} ${i.form ? i.form + ": " : ""}${i.headline} (${i.source}, ${eastern(i.publishedAt)}) ${i.link}`);
  if (g.newsTotal > 40) lines.push(`- ${g.newsTotal - 40} more items: read the news tool.`);
  for (const m of g.moves) lines.push(`- ${m.symbol} is ${pct(m.movePct)} from its previous close (${m.previousClose} on ${m.previousCloseDate}) at ${m.price} in the saved account reading${m.newStep ? "" : `; an earlier run today already handled this ${MOVE_PCT}% step`}.`);
  for (const c of g.cannotTell) lines.push(`- The gate could not tell: ${c}.`);
  for (const p of g.paused) lines.push(`- Coverage gap: ${p}.`);
  lines.push("Start from these items; the rest of the brief applies as usual.");
  return lines.join("\n") + "\n";
}

type GateState = { since: string; advancedAt: string; outcome: "skip" | "run"; moveSteps?: MoveSteps; uncoveredNews?: UncoveredNews };
export const gateStatePath = (dataDir: string) => join(dataDir, "logs", "newswatch-gate.json");

/** Gate state first; else the news tool's own baseline (last successful newswatch start); else 24 hours. */
export function gateSince(dataDir: string, now = Date.now()): { since: string; sinceBasis: string } {
  try {
    const s = JSON.parse(readFileSync(gateStatePath(dataDir), "utf8")) as GateState;
    if (typeof s.since === "string" && Number.isFinite(Date.parse(s.since)) && Date.parse(s.since) <= now) return { since: new Date(s.since).toISOString(), sinceBasis: "gate_state" };
  } catch { /* missing or unreadable: fall back below */ }
  const receipts = join(dataDir, "logs", "runs.jsonl");
  let last: string | undefined;
  if (existsSync(receipts)) for (const line of readFileSync(receipts, "utf8").split("\n")) {
    try {
      const r = JSON.parse(line);
      if (r.job === "newswatch" && [0, 3].includes(r.exitCode) && r.endedAt && Number.isFinite(Date.parse(r.startedAt))) {
        const at = new Date(r.startedAt).toISOString(); if (!last || at > last) last = at;
      }
    } catch { /* partial line */ }
  }
  return last ? { since: last, sinceBasis: "last_newswatch" } : { since: new Date(now - 864e5).toISOString(), sinceBasis: "last_24h" };
}

/** Today's handled steps; the gate ignores another day's. */
export function gateSteps(dataDir: string): MoveSteps | undefined {
  try { const s = JSON.parse(readFileSync(gateStatePath(dataDir), "utf8")) as GateState; return s.moveSteps?.day && s.moveSteps.holdings ? s.moveSteps : undefined; } catch { return undefined; }
}

export function gateUncoveredNews(dataDir: string): UncoveredNews | undefined {
  try { const s = JSON.parse(readFileSync(gateStatePath(dataDir), "utf8")) as GateState; return s.uncoveredNews; } catch { return undefined; }
}

/** A newer day replaces the steps (the daily reset); the same day keeps the furthest step either side. */
function mergeSteps(a: MoveSteps | undefined, b: MoveSteps | undefined): MoveSteps | undefined {
  if (!b || (a && b.day < a.day)) return a;
  if (!a || b.day > a.day) return b;
  const holdings = structuredClone(a.holdings);
  for (const [s, h] of Object.entries(b.holdings)) holdings[s] = { up: Math.max(h.up, holdings[s]?.up ?? 0), down: Math.max(h.down, holdings[s]?.down ?? 0) };
  return { day: a.day, holdings };
}

/** Moves forward only, so a slow run finishing after a newer one cannot rewind "since" or forget a step. */
export function advanceGate(dataDir: string, newsThrough: string, outcome: "skip" | "run", now = Date.now(), steps?: MoveSteps, uncovered?: UncoveredNews) {
  if (!Number.isFinite(Date.parse(newsThrough))) throw new Error("invalid news observation time");
  const at = new Date(newsThrough).toISOString(), file = gateStatePath(dataDir);
  let state: GateState | undefined, current: string | undefined;
  try { state = JSON.parse(readFileSync(file, "utf8")) as GateState; if (Number.isFinite(Date.parse(state.since))) current = new Date(state.since).toISOString(); } catch { /* first run */ }
  const moveSteps = mergeSteps(state?.moveSteps, steps);
  const prior = state?.uncoveredNews;
  const uncoveredNews = !uncovered || prior && prior.day > uncovered.day ? prior
    : { day: uncovered.day, symbols: unique([...(prior?.day === uncovered.day ? prior.symbols : []), ...uncovered.symbols]).sort() };
  if (current && current >= at && JSON.stringify(moveSteps) === JSON.stringify(state?.moveSteps) && JSON.stringify(uncoveredNews) === JSON.stringify(prior)) return current;
  const since = current && current >= at ? current : at;
  const temp = `${file}.${crypto.randomUUID()}.tmp`;
  writeFileSync(temp, JSON.stringify({ since, advancedAt: new Date(now).toISOString(), outcome: since === at ? outcome : state!.outcome, ...(moveSteps ? { moveSteps } : {}), ...(uncoveredNews ? { uncoveredNews } : {}) } satisfies GateState) + "\n", { mode: 0o600, flag: "wx" });
  renameSync(temp, file);
  return since;
}

if (import.meta.main) {
  const [command, a, b] = process.argv.slice(2);
  const { config } = await import("../src/config");
  const dataDir = config().dataDir;
  if (command === "advance" && (a === "skip" || a === "run") && b) {
    const checked = JSON.parse(readFileSync(b, "utf8")) as Pick<GateResult, "newsThrough" | "steps" | "uncoveredNews">;
    advanceGate(dataDir, checked.newsThrough, a, Date.now(), checked.steps, checked.uncoveredNews);
  } else if (command === "check" && a) {
    // a: this run's price-watch invocation ("-" for none, as in a dry run); b: trigger file, written only on
    // run, with the observed cutoff and daily state beside it once the run publishes.
    const { savedAccountBook } = await import("../src/data/account-book");
    const { bars } = await import("../src/data/bars");
    const { newsFeed } = await import("../src/data/news");
    const { packetsAwaitingPublication } = await import("../src/price-watch-runner");
    const now = Date.now(), { since, sinceBasis } = gateSince(dataDir, now);
    let reading: GateReading | undefined;
    try { const book = savedAccountBook(); reading = book && { ...book.account, source: book.kind }; } catch { reading = undefined; }
    const g = await evaluateGate({
      now, since, sinceBasis, reading, reached: gateSteps(dataDir), uncoveredNews: gateUncoveredNews(dataDir), instruments: config().dailyPage?.instruments,
      closes: symbol => { try { return bars(symbol); } catch { return []; } },
      news: (symbols, from) => newsFeed(symbols, from, 200),
      alarms: () => a === "-" ? [] : packetsAwaitingPublication(dataDir, a).map(p => p.decision.symbol),
    });
    if (g.decision === "run" && b) {
      writeFileSync(b, gateTrigger(g), { mode: 0o600 });
    }
    if (b) writeFileSync(`${b}.state`, JSON.stringify({ newsThrough: g.newsThrough, steps: g.steps, uncoveredNews: g.uncoveredNews }) + "\n", { mode: 0o600 });
    console.log(gateLine(g));
  } else {
    console.error("usage: newswatch-gate.ts check <invocation|-> [trigger-file] | advance <skip|run> <check-state-file>");
    process.exit(2);
  }
}
