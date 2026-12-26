import { requireProviderAccess } from "./access";
import { fredObservations } from "./fred";
import type { MacroRow, MacroSeriesSpec } from "./macro-series";
import { politeFetch, PoliteRefusal, type PolitePolicy } from "./polite-http";
import { venueDay, yahooChart, yahooDailyCloses } from "./yahoo-chart";

// One reader per public source. Each takes the series' list row, the first date to ask for
// (undefined asks for the source's whole history) and an abort signal, and returns dated values.
// Errors are short reasons written here, never a request address: the FRED address carries a key.

export class MacroSourceError extends Error {
  constructor(message: string) { super(message); this.name = "MacroSourceError"; }
}
/** `now` is the run's clock for request bounds and the venue's day. It is kept apart from
 *  `policy.now`, because a pacing clock switches on the real host intervals. */
export type MacroReadOptions = { policy?: PolitePolicy; now?: number };
export type MacroSourceReader = (spec: MacroSeriesSpec, start: string | undefined, signal: AbortSignal, options?: MacroReadOptions) => Promise<MacroRow[]>;

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const TEXT_LIMITS = { timeoutMs: 90_000, maxBytes: 8 * 1024 * 1024 };
/** A whole Yahoo daily history is up to about 0.7 MB; the short-read defaults stop at 1 MB and 10 seconds. */
const YAHOO_HISTORY = { timeoutMs: 90_000, maxBytes: 4 * 1024 * 1024 };

/** RFC 4180 rows: quoted fields may hold commas, doubled quotes and line breaks. */
export function csvRows(text: string): string[][] {
  const rows: string[][] = []; let row: string[] = [], field = "", quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (quoted) {
      if (c !== "\"") field += c;
      else if (text[i + 1] === "\"") { field += "\""; i++; }
      else quoted = false;
    } else if (c === "\"") quoted = true;
    else if (c === ",") { row.push(field); field = ""; }
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(field); rows.push(row); row = []; field = "";
    } else field += c;
  }
  if (quoted) throw new MacroSourceError("CSV ends inside a quoted field.");
  if (field || row.length) { row.push(field); rows.push(row); }
  return rows.filter(r => r.length > 1 || r[0] !== "");
}
const stripBom = (text: string) => text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
const numberOf = (raw: string, where: string) => {
  const value = Number(raw);
  if (!raw.trim() || !Number.isFinite(value)) throw new MacroSourceError(`${where}: a value is not a number.`);
  return value;
};

/** The ECB data API's csvdata reply, oldest first; columns are found by header name. */
export function parseEcbCsv(text: string, seriesKey: string): MacroRow[] {
  const [header, ...rows] = csvRows(stripBom(text));
  const at = (name: string) => header?.indexOf(name) ?? -1;
  const key = at("KEY"), date = at("TIME_PERIOD"), value = at("OBS_VALUE");
  if (key < 0 || date < 0 || value < 0) throw new MacroSourceError("ECB reply lacks the KEY, TIME_PERIOD or OBS_VALUE column.");
  return rows.flatMap(r => {
    if (r[key] !== seriesKey) throw new MacroSourceError("ECB reply names another series.");
    if (!DATE.test(r[date] ?? "")) throw new MacroSourceError("ECB reply has a row without a daily date.");
    // A listed day without a value is a missing observation, not zero.
    return r[value] === "" || r[value] === undefined ? [] : [{ date: r[date]!, value: numberOf(r[value]!, "ECB") }];
  });
}

/** The Bundesbank time-series CSV: a title line naming the series, description lines of
 *  varying number, then one line per calendar day with "." for a day without a value. */
export function parseBundesbankCsv(text: string, seriesId: string): MacroRow[] {
  const rows = csvRows(stripBom(text));
  if (!rows[0]?.includes(seriesId)) throw new MacroSourceError("Bundesbank reply names another series.");
  return rows.flatMap(r => !DATE.test(r[0] ?? "") || r[1] === "." ? [] : [{ date: r[0]!, value: numberOf(r[1] ?? "", "Bundesbank") }]);
}

/** Settled daily closes from a Yahoo chart reply: the venue's current day may still be trading. */
export function yahooMacroRows(payload: unknown, spec: MacroSeriesSpec, now: number): MacroRow[] {
  const meta = (payload as { chart?: { result?: { meta?: { symbol?: unknown; currency?: unknown } }[] } } | undefined)?.chart?.result?.[0]?.meta;
  if (!meta) throw new MacroSourceError("Yahoo reply has no chart.");
  if (meta.symbol !== spec.id) throw new MacroSourceError("Yahoo reply names another symbol.");
  if (meta.currency !== spec.currency) throw new MacroSourceError("Yahoo reply is in another currency.");
  const daily = yahooDailyCloses(payload, spec.id);
  if (!daily) throw new MacroSourceError("Yahoo reply does not parse.");
  const today = venueDay(now, daily.timeZone);
  const rows = daily.closes.filter(c => c.date < today).map(c => ({ date: c.date, value: c.close }));
  // Two bars on one venue day would make the store's one-row-per-date rule ambiguous.
  if (rows.some((r, i) => i > 0 && rows[i - 1]!.date === r.date)) throw new MacroSourceError("Yahoo reply has two closes on one day.");
  return rows;
}

async function readText(provider: string, url: string, signal: AbortSignal, policy: PolitePolicy): Promise<string> {
  requireProviderAccess(provider);
  const stop = new AbortController(); let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    let response: Response;
    try {
      response = await politeFetch(url, { redirect: "error", signal: AbortSignal.any([signal, stop.signal]) }, { ...policy, beforeRequest: async () => {
        await policy.beforeRequest?.();
        timer = setTimeout(() => stop.abort(), TEXT_LIMITS.timeoutMs);
      } });
    } catch (error) {
      if (error instanceof PoliteRefusal) throw new MacroSourceError(`${provider} paused the desk (HTTP ${error.status}).`);
      throw new MacroSourceError(stop.signal.aborted ? `${provider} request timed out.` : `${provider} request failed.`);
    }
    if (!response.ok || !response.body) throw new MacroSourceError(`${provider} HTTP ${response.status}.`);
    const reader = response.body.getReader(), chunks: Uint8Array[] = []; let size = 0;
    try {
      for (;;) {
        const r = await reader.read(); if (r.done) break;
        size += r.value.length;
        if (size > TEXT_LIMITS.maxBytes) throw new MacroSourceError(`${provider} reply is too large.`);
        chunks.push(r.value);
      }
    } catch (error) {
      if (error instanceof MacroSourceError) throw error;
      throw new MacroSourceError(stop.signal.aborted ? `${provider} request timed out.` : `${provider} reply was cut off.`);
    } finally { await reader.cancel().catch(() => {}); }
    return new TextDecoder().decode(Buffer.concat(chunks));
  } finally { clearTimeout(timer); }
}

export const readEcb: MacroSourceReader = async (spec, start, signal, options = {}) => {
  const [flow, key] = spec.id.split("/") as [string, string];
  const query = new URLSearchParams({ format: "csvdata", startPeriod: start ?? "1999-01-01" });
  return parseEcbCsv(await readText("ECB", `https://data-api.ecb.europa.eu/service/data/${flow}/${key}?${query}`, signal, options.policy ?? {}), `${flow}.${key}`);
};

/** Always the whole series: no start parameter has been tried against this API. */
export const readBundesbank: MacroSourceReader = async (spec, _start, signal, options = {}) => {
  const [flow, key] = spec.id.split("/") as [string, string];
  return parseBundesbankCsv(await readText("Bundesbank", `https://api.statistiken.bundesbank.de/rest/data/${flow}/${key}?format=csv&lang=en`, signal, options.policy ?? {}), `${flow}.${key}`);
};

/** FRED goes through its own module, which holds the key and keeps it out of every error. */
export const readFred: MacroSourceReader = async (spec, start, signal) => fredObservations(spec.id, start ?? "1900-01-01", signal);

export const readYahoo: MacroSourceReader = async (spec, start, signal, options = {}) => {
  requireProviderAccess("Yahoo");
  const now = options.now ?? Date.now();
  const period1 = start ? Math.floor(Date.parse(`${start}T00:00:00Z`) / 1000) : 0;
  const payload = await yahooChart(spec.id, `interval=1d&period1=${period1}&period2=${Math.floor(now / 1000)}`, 0, signal, options.policy ?? {}, YAHOO_HISTORY);
  // yahooChart answers undefined for every transport or parse failure.
  if (payload === undefined) throw new MacroSourceError("Yahoo request failed or its reply did not parse.");
  return yahooMacroRows(payload, spec, now);
};

export const MACRO_READERS: Record<MacroSeriesSpec["source"], MacroSourceReader> = { ecb: readEcb, bundesbank: readBundesbank, fred: readFred, yahoo: readYahoo };
