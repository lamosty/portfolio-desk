import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { politeFetch, PoliteRefusal, type PolitePolicy } from "./polite-http";

// Daily bitcoin flow series kept under <data>/btc-flows/<key>.json, one row per UTC day (or per weekly
// report day). Rows merge field by field, so funding and open interest read from different
// endpoints with different history depths can share a day without erasing each other.

export const DAY = 86_400_000;
export const HOUR = 3_600_000;
export const isoDay = (at: number) => new Date(at).toISOString().slice(0, 10);
export const dayStart = (date: string) => Date.parse(`${date}T00:00:00Z`);

export class BtcSeriesError extends Error {
  constructor(message: string) { super(message); this.name = "BtcSeriesError"; }
}

const dateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(d => Number.isFinite(dayStart(d)) && isoDay(dayStart(d)) === d, "invalid date");
const rowSchema = z.object({ date: dateSchema }).catchall(z.union([z.number().finite(), z.string(), z.null()]));
export type SeriesRow = z.infer<typeof rowSchema>;
const fileSchema = z.object({ key: z.string(), source: z.string(), link: z.string(), fetchedAt: z.string(), rows: z.array(rowSchema) })
  .refine(f => f.rows.every((r, i) => i === 0 || f.rows[i - 1]!.date < r.date), "rows must ascend by date, one per date");
export type SeriesFile = z.infer<typeof fileSchema>;
export type SeriesSpec = { key: string; source: string; link: string };

const keyPattern = /^[a-z0-9][a-z0-9-]{0,40}$/;
export function seriesFile(root: string, key: string) {
  if (!keyPattern.test(key)) throw new BtcSeriesError("Invalid bitcoin series key.");
  return join(root, "btc-flows", `${key}.json`);
}

/** The stored series, or null when none was saved; a file that does not parse is an error, never an empty series. */
export function readSeries(root: string, key: string): SeriesFile | null {
  const file = seriesFile(root, key);
  if (!existsSync(file)) return null;
  try { return fileSchema.parse(JSON.parse(readFileSync(file, "utf8"))); }
  catch { throw new BtcSeriesError(`Stored bitcoin series ${key} does not parse.`); }
}

export type MergeResult = { added: number; changed: number; lastDate?: string };
/** A stored day is never removed. Incoming fields replace stored ones; fields the reply lacks stay.
 *  Any bad row refuses the whole reply before anything is written. Written atomically, private. */
export function mergeSeries(root: string, spec: SeriesSpec, rows: SeriesRow[], fetchedAt: number): MergeResult {
  const today = isoDay(fetchedAt), incoming = new Map<string, SeriesRow>();
  for (const row of rows) {
    const parsed = rowSchema.safeParse(row);
    if (!parsed.success) throw new BtcSeriesError(`${spec.key}: a row is invalid.`);
    if (parsed.data.date > today) throw new BtcSeriesError(`${spec.key}: a row is dated after the fetch day.`);
    if (incoming.has(parsed.data.date)) throw new BtcSeriesError(`${spec.key}: ${parsed.data.date} appears twice in one reply.`);
    incoming.set(parsed.data.date, parsed.data);
  }
  const merged = new Map((readSeries(root, spec.key)?.rows ?? []).map(r => [r.date, r]));
  let added = 0, changed = 0;
  for (const [date, row] of incoming) {
    const before = merged.get(date), next = { ...before, ...row };
    if (!before) added++;
    else if (JSON.stringify(before) !== JSON.stringify(next)) changed++;
    merged.set(date, next);
  }
  const out: SeriesFile = { ...spec, fetchedAt: new Date(fetchedAt).toISOString(), rows: [...merged.values()].sort((a, b) => a.date.localeCompare(b.date)) };
  const directory = join(root, "btc-flows");
  mkdirSync(directory, { recursive: true, mode: 0o700 }); chmodSync(directory, 0o700);
  const file = seriesFile(root, spec.key), temp = `${file}.${randomUUID()}.tmp`;
  writeFileSync(temp, JSON.stringify(out), { mode: 0o600, flag: "wx" }); renameSync(temp, file); chmodSync(file, 0o600);
  return { added, changed, ...(out.rows.length ? { lastDate: out.rows.at(-1)!.date } : {}) };
}

/** Mean of a numeric field over the stored days within `days` calendar days ending at the latest day. */
export function trailingMean(rows: SeriesRow[], field: string, latest: string, days: number) {
  const from = isoDay(dayStart(latest) - (days - 1) * DAY);
  const values = rows.filter(r => r.date >= from && r.date <= latest).map(r => r[field]).filter((v): v is number => typeof v === "number");
  return values.length ? { mean: values.reduce((a, b) => a + b, 0) / values.length, count: values.length } : null;
}

export type FetchOptions = { signal?: AbortSignal; policy?: PolitePolicy };
/** One paced public JSON read. Error texts are the desk's own, never the transport's (they can carry an address). */
export async function publicJson(url: string, label: string, options: FetchOptions = {}): Promise<unknown> {
  const timeout = AbortSignal.timeout(30_000), signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  let response: Response;
  try { response = await politeFetch(url, { headers: { Accept: "application/json" }, signal }, options.policy); }
  catch (error) { throw error instanceof PoliteRefusal ? error : new BtcSeriesError(`${label}: request failed.`); }
  if (!response.ok) { void response.body?.cancel().catch(() => {}); throw new BtcSeriesError(`${label}: HTTP ${response.status}.`); }
  try { return await response.json(); } catch { throw new BtcSeriesError(`${label}: reply was not JSON.`); }
}

/** A failure as the desk's own words only: a transport or runtime message may carry an address. */
export const failureText = (error: unknown) => error instanceof BtcSeriesError ? error.message
  : error instanceof PoliteRefusal ? "the host refused automated reading; requests to it are paused." : "unexpected failure.";

export const positiveNumber =(v: unknown): number | undefined => {
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() ? Number(v) : NaN;
  return Number.isFinite(n) && n > 0 ? n : undefined;
};
export const finiteNumber = (v: unknown): number | undefined => {
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() ? Number(v) : NaN;
  return Number.isFinite(n) ? n : undefined;
};
export const round = (v: number, places: number) => Math.round(v * 10 ** places) / 10 ** places;
