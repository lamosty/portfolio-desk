import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { config, ROOT } from "../config";
import { loadThemes } from "../calc/themes";
import { shiftDate } from "../calc/wild-list";
import { buildPositioningSet, PLAIN_US_SYMBOL, type ExtendedEmptyMarker, type ExtendedRow, type FundRow, type OptionsRow, type PositioningPass,
  type PositioningSet } from "../calc/positioning-record";
import { recordBlock, type ShortRecordRow } from "../calc/positioning-read";
import { CHAIN_COLUMNS, get, parseOptionChain } from "./marketdata";
import type { MarketDataJob } from "./marketdata-usage";
import { bars, historyBars } from "./bars";
import { savedAccountBook } from "./account-book";

export const POSITIONING_STATUS = join("logs", "positioning-status.json");
/** `warnings` are about the set's sources (a missing account book), never symbols. */
export type PositioningRun = { pass: PositioningPass; session: string; startedAt: string; finishedAt: string; names: number; stored: number;
  skipped: number; empty: number; notFresh: number; failed: number; credits: number; shortDates: number; stopReason?: string; failureStop?: true;
  warnings?: string[] };
type Kind = "options" | "extended" | "short";

const dir = () => join(config().dataDir, "positioning");
const symbolFile = (kind: Kind, symbol: string) => {
  if (!PLAIN_US_SYMBOL.test(symbol)) throw new Error("Invalid positioning symbol.");
  return join(dir(), kind, `${symbol}.jsonl`);
};
const append = (file: string, row: unknown) => {
  mkdirSync(join(file, ".."), { recursive: true, mode: 0o700 });
  appendFileSync(file, JSON.stringify(row) + "\n", { mode: 0o600 });
};
const replace = (file: string, value: unknown) => {
  mkdirSync(join(file, ".."), { recursive: true, mode: 0o700 });
  const temp = `${file}.${crypto.randomUUID()}.tmp`;
  writeFileSync(temp, JSON.stringify(value) + "\n", { mode: 0o600, flag: "wx" });
  renameSync(temp, file);
};

export function appendOptionsRow(symbol: string, row: OptionsRow) { append(symbolFile("options", symbol), row); }
export function appendExtendedRow(symbol: string, row: ExtendedRow | ExtendedEmptyMarker) { append(symbolFile("extended", symbol), row); }
export function appendShortRow(symbol: string, row: ShortRecordRow) { append(symbolFile("short", symbol), row); }

/** Every parsed row in file order; a partly written last line is skipped. */
export function readPositioningRows<T>(kind: Kind, symbol: string, key: "session" | "settlementDate" = "session"): T[] {
  const file = symbolFile(kind, symbol);
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8").split("\n").flatMap(line => {
    try { const row = JSON.parse(line); return row && typeof row[key] === "string" ? [row as T] : []; } catch { return []; }
  });
}
export const readOptionsRows = (symbol: string) => readPositioningRows<OptionsRow>("options", symbol);
const isMarker = (r: ExtendedRow | ExtendedEmptyMarker): r is ExtendedEmptyMarker => (r as { empty?: unknown }).empty === true;
/** Session rows only; the backfill's empty markers would otherwise replace a real row for the same session on read. */
export const readExtendedRows = (symbol: string) => readPositioningRows<ExtendedRow | ExtendedEmptyMarker>("extended", symbol).filter((r): r is ExtendedRow => !isMarker(r));
export const readExtendedEmptyMarkers = (symbol: string) => readPositioningRows<ExtendedRow | ExtendedEmptyMarker>("extended", symbol).filter(isMarker);
export const readShortRows = (symbol: string) => readPositioningRows<ShortRecordRow>("short", symbol, "settlementDate");

export function appendPositioningRun(run: PositioningRun) { append(join(dir(), "runs.jsonl"), run); }
export function writePositioningSet(set: PositioningSet & { session: string }) { replace(join(dir(), "set.json"), set); }
export function readPositioningSet(): (PositioningSet & { session: string }) | undefined {
  const file = join(dir(), "set.json");
  if (!existsSync(file)) return;
  const set = JSON.parse(readFileSync(file, "utf8")) as PositioningSet & { session: string; groups?: { A?: unknown } };
  if (Array.isArray(set.names)) return set;
  // Written before the set was narrowed to holdings, peers and their funds: its group A was those names plus the
  // themes' group funds. It is read so until the next run of any pass rewrites the file.
  const { groups, ...rest } = set;
  return { ...rest, names: Array.isArray(groups?.A) ? groups.A.filter((s): s is string => typeof s === "string") : [] };
}
/** Written like the results-dates refresh status, for the nightly health sweep. Counts only. */
export function writePositioningStatus(run: PositioningRun) { replace(join(config().dataDir, POSITIONING_STATUS), run); }

/** The tracked table of single-stock leveraged and inverse funds, plus private rows from `positioning.funds`. */
export function leveragedFunds(): FundRow[] {
  const tracked = JSON.parse(readFileSync(join(ROOT, "config", "leveraged-funds.json"), "utf8")) as { funds: FundRow[] };
  return [...tracked.funds, ...(config().positioning?.funds ?? [])];
}

/** Daily close-to-close returns from the stored bars, keyed by session date. */
function storedReturns() {
  const memo = new Map<string, Map<string, number>>();
  return (symbol: string) => {
    let out = memo.get(symbol);
    if (!out) {
      out = new Map();
      const rows = historyBars(symbol).filter(b => b.close > 0);
      for (let i = 1; i < rows.length; i++) out.set(rows[i]!.date, rows[i]!.close / rows[i - 1]!.close - 1);
      memo.set(symbol, out);
    }
    return out;
  };
}

/** The run's set from the private data folder: holdings, the themes their peers are picked from, funds and configured peers.
 * Holdings come from the saved account book, the chooser the page, the ladder and the results jobs read, with no
 * age limit, as before. A missing book adds the same warning those readers give and leaves the set with no holdings,
 * so the run stores nothing for them and its status says why. Only US-dollar shares are collected; other holdings
 * (options, funds in other currencies, non-US listings) are counted in `skippedHoldings`. */
export function positioningSetFromStore(builtAt: string, warnings: string[] = [], book = savedAccountBook(warnings)): PositioningSet {
  if (!book) warnings.push("No saved account reading or end-of-day statement: holding coverage is unavailable.");
  const positions = book?.account.positions.filter(p => p.quantity !== 0) ?? [];
  const holdings = [...new Set(positions.filter(p => p.currency === "USD" && p.secType === "STK").map(p => p.symbol.toUpperCase()))]
    .filter(s => PLAIN_US_SYMBOL.test(s));
  const kept = new Set(holdings);
  const skippedHoldings = new Set(positions.map(p => (p.option?.underlying ?? p.symbol).toUpperCase()).filter(s => !kept.has(s))).size;
  const themes: Record<string, string[]> = {};
  for (const [key, members] of Object.entries(loadThemes().universes)) {
    if (key.startsWith("_") || key === "inverse" || !Array.isArray(members)) continue;
    themes[key] = members;
  }
  return buildPositioningSet({ builtAt, holdings, skippedHoldings, themes,
    funds: leveragedFunds(), peers: config().positioning?.peers ?? {}, returnsOf: storedReturns() });
}

/** The stored record for one name, read back as plain lines; undefined when nothing is stored. No provider call. */
export function positioningRecord(symbol: string, detail = false) {
  const sym = symbol.toUpperCase();
  if (!PLAIN_US_SYMBOL.test(sym)) return;
  const options = readOptionsRows(sym), extended = readExtendedRows(sym), short = readShortRows(sym);
  if (!options.length && !extended.length && !short.length) return;
  const links = readPositioningSet()?.holdings[sym], funds = links ? leveragedFunds() : [];
  return recordBlock({ bars: bars(sym), options, extended, short, detail, ...(links ? {
    funds: links.funds.flatMap(fund => {
      const row = funds.find(f => f.fund.toUpperCase() === fund && f.underlying.toUpperCase() === sym);
      return row ? [{ row, bars: bars(fund) }] : [];
    }),
    peers: links.peers.map(s => ({ symbol: s, bars: bars(s), options: readOptionsRows(s), short: readShortRows(s) })),
  } : {}) });
}

type RequestOptions = { beforeRequest: () => void; onCredits: (credits: number) => void; attribution: MarketDataJob; credits?: number };
const once = (opts: RequestOptions, onFetchedAt: (at: number) => void) => ({ mode: false, ttlOpenMin: 0, ttlClosedMin: 0, cache: false, forceFresh: true, onFetchedAt, ...opts });

/** Every expiry to 70 days out, all strikes, standard contracts. Undated it is the session's closing chain in cached mode;
 * dated it is the provider's history for that session, which refuses `mode`. */
export async function positioningChain(symbol: string, session: string, opts: RequestOptions, dated = false) {
  let fetchedAt = 0;
  const c = await get(`/v1/options/chain/${symbol}/`, { ...(dated ? { date: session } : { mode: "cached" }), expiration: "all", from: session,
    to: shiftDate(session, 70), columns: `${CHAIN_COLUMNS},bid,ask`, nonstandard: "false" }, once(opts, at => { fetchedAt = at; }));
  return { rows: parseOptionChain(c), empty: !c.optionSymbol, fetchedAt: new Date(fetchedAt).toISOString() };
}

/** 30-minute candles with extended hours, for one session or from an earlier date through it. */
export async function positioningCandles(symbol: string, session: string, opts: RequestOptions, from = session) {
  let fetchedAt = 0;
  const c = await get(`/v1/stocks/candles/30/${symbol}/`, { from, to: session, extended: "true", adjustsplits: "true", adjustdividends: "false" },
    once(opts, at => { fetchedAt = at; }));
  return { candles: c as { t?: number[]; o?: number[]; c?: number[]; v?: number[] }, fetchedAt: new Date(fetchedAt).toISOString() };
}
