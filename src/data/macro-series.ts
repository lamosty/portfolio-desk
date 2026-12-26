import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { z } from "zod";

// Public daily (and one monthly) macro series with their whole saved history, one file per
// series. Each series is stored as its source publishes it: related series (Brent futures and
// Brent spot, TTF futures and the monthly European gas price) stay separate files and are never
// spliced, because their levels, calendars and roll effects differ.

export type MacroSource = "ecb" | "fred" | "bundesbank" | "yahoo";
export type MacroSeriesSpec = {
  key: string; name: string; unit: string; source: MacroSource;
  /** The source's own series id or symbol. */
  id: string;
  /** The public page or data address, never with a key. */
  link: string;
  /** How far back the daily run asks; "all" asks for the whole series every time. */
  lookBackDays: number | "all";
  /** A series is current while its newest value is at most this many calendar days old. */
  staleAfterDays: number;
  /** Yahoo replies must name this currency. */
  currency?: string;
};

// Yahoo series keep only closes above zero (yahooDailyCloses), so a day settled at zero or
// below is not stored: WTI settled below zero in April 2020. Every Yahoo series here feeds a
// percentage row on the leaders list, which cannot use such a value.
export const MACRO_SERIES: readonly MacroSeriesSpec[] = [
  { key: "eurusd", name: "Euro in US dollars, ECB reference rate", unit: "USD per EUR", source: "ecb", id: "EXR/D.USD.EUR.SP00.A",
    link: "https://data.ecb.europa.eu/data/datasets/EXR/EXR.D.USD.EUR.SP00.A", lookBackDays: 10, staleAfterDays: 7 },
  { key: "us2y", name: "US two-year Treasury yield", unit: "percent", source: "fred", id: "DGS2",
    link: "https://fred.stlouisfed.org/series/DGS2", lookBackDays: 10, staleAfterDays: 7 },
  { key: "de2y", name: "German two-year federal yield (Bundesbank, Svensson method)", unit: "percent", source: "bundesbank", id: "BBSIS/D.I.ZST.ZI.EUR.S1311.B.A604.R02XX.R.A.A._Z._Z.A",
    link: "https://api.statistiken.bundesbank.de/rest/data/BBSIS/D.I.ZST.ZI.EUR.S1311.B.A604.R02XX.R.A.A._Z._Z.A?format=csv&lang=en", lookBackDays: "all", staleAfterDays: 7 },
  { key: "brent", name: "Brent front-month futures", unit: "USD per barrel", source: "yahoo", id: "BZ=F", currency: "USD",
    link: "https://finance.yahoo.com/quote/BZ%3DF/", lookBackDays: 10, staleAfterDays: 7 },
  { key: "brent-spot", name: "Brent spot, Europe", unit: "USD per barrel", source: "fred", id: "DCOILBRENTEU",
    link: "https://fred.stlouisfed.org/series/DCOILBRENTEU", lookBackDays: 30, staleAfterDays: 12 },
  { key: "eu-gas", name: "Dutch TTF front-month gas futures", unit: "EUR per MWh", source: "yahoo", id: "TTF=F", currency: "EUR",
    link: "https://finance.yahoo.com/quote/TTF%3DF/", lookBackDays: 10, staleAfterDays: 7 },
  // Published one to two months late and dated the first of its month, so the daily run looks
  // back far enough to see a new month arrive.
  { key: "eu-gas-monthly", name: "European natural gas, monthly", unit: "USD per million BTU", source: "fred", id: "PNGASEUUSDM",
    link: "https://fred.stlouisfed.org/series/PNGASEUUSDM", lookBackDays: 200, staleAfterDays: 100 },
  { key: "wti", name: "WTI front-month futures", unit: "USD per barrel", source: "yahoo", id: "CL=F", currency: "USD",
    link: "https://finance.yahoo.com/quote/CL%3DF/", lookBackDays: 10, staleAfterDays: 7 },
];

export const macroSeriesSpec = (key: string) => MACRO_SERIES.find(s => s.key === key);

/** The series table in docs/jobs.md; a test keeps the doc equal to this rendering. */
export function macroSeriesTable(series: readonly MacroSeriesSpec[] = MACRO_SERIES) {
  const source = { ecb: "ECB", fred: "FRED", bundesbank: "Bundesbank", yahoo: "Yahoo" };
  return ["| Key | Series | Unit | Source | Daily run asks back | Stale after |", "|---|---|---|---|---|---|",
    ...series.map(s => `| \`${s.key}\` | ${s.name} | ${s.unit} | ${source[s.source]} \`${s.id}\` | ${s.lookBackDays === "all" ? "whole series" : `${s.lookBackDays} days`} | ${s.staleAfterDays} days |`)].join("\n");
}

export type MacroRow = { date: string; value: number };
const isoDate = (s: unknown): s is string => typeof s === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s) && Number.isFinite(Date.parse(s)) && new Date(s).toISOString().slice(0, 10) === s;
const rowSchema = z.object({ date: z.string().refine(isoDate, "invalid date"), value: z.number().finite() });
const fileSchema = z.object({ key: z.string(), name: z.string(), unit: z.string(), source: z.enum(["ecb", "fred", "bundesbank", "yahoo"]), link: z.string(), fetchedAt: z.iso.datetime(), rows: z.array(rowSchema) })
  .refine(f => f.rows.every((r, i) => i === 0 || f.rows[i - 1]!.date < r.date), "rows must ascend by date, one per date");
export type MacroSeriesFile = z.infer<typeof fileSchema>;

export class MacroStoreError extends Error {
  constructor(message: string) { super(message); this.name = "MacroStoreError"; }
}
const keyPattern = /^[a-z0-9][a-z0-9-]{0,40}$/;
export const macroSeriesFile = (root: string, key: string) => {
  if (!keyPattern.test(key)) throw new MacroStoreError("Invalid macro series key.");
  return join(root, "macro-series", `${key}.json`);
};

/** The stored series, or null when none was saved; a file that does not parse is an error, never an empty series. */
export function readMacroSeries(root: string, key: string): MacroSeriesFile | null {
  if (macroSeriesSpec(key)?.source === "fred") return null;
  const file = macroSeriesFile(root, key);
  if (!existsSync(file)) return null;
  let parsed: MacroSeriesFile;
  try { parsed = fileSchema.parse(JSON.parse(readFileSync(file, "utf8"))); }
  catch { throw new MacroStoreError(`Stored macro series ${key} does not parse.`); }
  if (parsed.key !== key) throw new MacroStoreError(`Stored macro series ${key} names another key.`);
  return parsed.source === "fred" ? null : parsed;
}

/** The collector's last run, written to logs/ beside the other job results. */
export type MacroSeriesState = { state: "ok" | "live-only" | "failed"; lastDate?: string; added: number; changed: number; error?: string };
/** attempted contains this pass only. Each entry gives the newest returned date,
 * or null for a failed or empty response. Read series for the retained date. */
export type MacroStatus = { attempted?: Record<string, string | null>; excluded?: string[]; ranAt: string; mode: "daily" | "backfill"; series: Record<string, MacroSeriesState> };
export const macroStatusFile = (root: string) => join(root, "logs", "macro-series-status.json");
/** The last run's status, or undefined when absent or unreadable. */
export function readMacroStatus(root: string): MacroStatus | undefined {
  try {
    const s = JSON.parse(readFileSync(macroStatusFile(root), "utf8"));
    return s && typeof s.series === "object" && s.series && !Array.isArray(s.series) ? s as MacroStatus : undefined;
  } catch { return undefined; }
}

export type MergeResult = { added: number; changed: number; lastDate?: string };
/** Merge new rows into a series. A stored date is never removed, so a shorter reply shrinks
 *  nothing; a changed value replaces the stored one and is counted. Any bad row refuses the
 *  whole reply before anything is written. */
export function mergeMacroSeries(root: string, spec: MacroSeriesSpec, rows: MacroRow[], fetchedAt: string): MergeResult {
  if (spec.source === "fred" || macroSeriesSpec(spec.key)?.source === "fred") throw new MacroStoreError("FRED observations cannot be stored.");
  const fetchDay = fetchedAt.slice(0, 10);
  if (!isoDate(fetchDay) || !Number.isFinite(Date.parse(fetchedAt))) throw new MacroStoreError("Invalid fetch time.");
  const incoming = new Map<string, number>();
  for (const row of rows) {
    if (!isoDate(row?.date)) throw new MacroStoreError(`${spec.key}: a row has an invalid date.`);
    if (typeof row.value !== "number" || !Number.isFinite(row.value)) throw new MacroStoreError(`${spec.key}: the row for ${row.date} has no finite value.`);
    if (row.date > fetchDay) throw new MacroStoreError(`${spec.key}: the row for ${row.date} is dated after the fetch day.`);
    if (incoming.has(row.date)) throw new MacroStoreError(`${spec.key}: ${row.date} appears twice in one reply.`);
    incoming.set(row.date, row.value);
  }
  const existing = readMacroSeries(root, spec.key);
  const merged = new Map((existing?.rows ?? []).map(r => [r.date, r.value]));
  let added = 0, changed = 0;
  for (const [date, value] of incoming) {
    const before = merged.get(date);
    if (before === undefined) added++;
    else if (before !== value) changed++;
    merged.set(date, value);
  }
  const out: MacroSeriesFile = { key: spec.key, name: spec.name, unit: spec.unit, source: spec.source, link: spec.link, fetchedAt: new Date(fetchedAt).toISOString(),
    rows: [...merged].sort(([a], [b]) => a.localeCompare(b)).map(([date, value]) => ({ date, value })) };
  const directory = join(root, "macro-series");
  mkdirSync(directory, { recursive: true, mode: 0o700 }); chmodSync(directory, 0o700);
  const file = macroSeriesFile(root, spec.key), temp = `${file}.${randomUUID()}.tmp`;
  writeFileSync(temp, JSON.stringify(out), { mode: 0o600, flag: "wx" }); renameSync(temp, file); chmodSync(file, 0o600);
  return { added, changed, ...(out.rows.length ? { lastDate: out.rows.at(-1)!.date } : {}) };
}
