import { politeFetch, politeResponseRefusal, PoliteRefusal } from "./polite-http";
import { cachedDataOnly, requireProviderAccess } from "./access";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { config, secret } from "../config";

// Official macro series from FRED (St. Louis Fed), plus official BoE balance sheets; the Chinese page is disabled.
// FRED results live only in the calling request. BoE is a separate direct source.
// Errors never include the request URL, because it carries the key.

export type Obs = { date: string; value: number };
export type Series = { id: string; title: string; units: string; frequency: string; obs: Obs[]; source?: string; savedAt?: string };

export type MacroFredSpec = { id: string; staleAfterDays: number; label?: string; kind?: "level" | "monthly" | "yoy" | "change"; group?: "liquidity" | "plumbing" | "global" | "fed" | "release" | "extra" };
// Lags count calendar days from the observation label, not from its release date.
export const MACRO_FRED_SERIES: readonly MacroFredSpec[] = [
  // Daily market closes allow a long weekend; these are not live quotes.
  { id: "DFF", label: "Fed funds rate (effective)", kind: "level", staleAfterDays: 4 },
  { id: "DGS2", label: "2-year Treasury yield", kind: "level", staleAfterDays: 4 },
  { id: "DGS10", label: "10-year Treasury yield", kind: "level", staleAfterDays: 4 },
  { id: "T10Y2Y", label: "10-year minus 2-year", kind: "level", staleAfterDays: 4 },
  { id: "T10YIE", label: "10-year breakeven inflation", kind: "level", staleAfterDays: 4 },
  { id: "BAMLH0A0HYM2", label: "High-yield bond spread", kind: "level", staleAfterDays: 4 },
  { id: "VIXCLS", label: "VIX", kind: "level", staleAfterDays: 4 },
  // The Fed's H.10 publishes the previous week's dollar and FX observations on Monday.
  { id: "DTWEXBGS", label: "Broad dollar index", kind: "level", staleAfterDays: 10 },
  // EIA spot observations arrive in weekly batches, allowing holidays.
  { id: "DGASNYH", label: "Petrol, New York spot", kind: "level", staleAfterDays: 12 },
  { id: "DHOILNYH", label: "Heating oil, New York spot", kind: "level", staleAfterDays: 12 },
  { id: "DCOILWTICO", label: "WTI crude, spot", kind: "level", staleAfterDays: 12 },
  { id: "DCOILBRENTEU", label: "Brent crude, spot", kind: "level", staleAfterDays: 12 },
  // Monthly labels are the first of the reference month, including the wait for the next report.
  { id: "UNRATE", label: "Unemployment rate", kind: "monthly", staleAfterDays: 75 },
  { id: "PAYEMS", label: "Payrolls, monthly change (thousands)", kind: "change", staleAfterDays: 75 },
  { id: "CPIAUCSL", label: "CPI inflation", kind: "yoy", staleAfterDays: 75 },
  { id: "PCEPILFE", label: "Core PCE inflation", kind: "yoy", staleAfterDays: 90 }, // Published near the following month's end.
  { id: "WALCL", group: "liquidity", staleAfterDays: 10 }, // Weekly H.4.1, Wednesday label and Thursday publication.
  { id: "WTREGEN", group: "liquidity", staleAfterDays: 10 }, // Same weekly H.4.1 schedule.
  { id: "RRPONTSYD", group: "liquidity", staleAfterDays: 4 }, // Daily business-day operations.
  { id: "ECBASSETSW", group: "global", staleAfterDays: 14 }, // Weekly statement, published the next week.
  { id: "JPNASSETS", group: "global", staleAfterDays: 90 }, // Monthly, first-of-month label.
  { id: "DEXUSEU", group: "global", staleAfterDays: 10 },
  { id: "DEXJPUS", group: "global", staleAfterDays: 10 },
  { id: "DEXUSUK", group: "global", staleAfterDays: 10 },
  { id: "DEXCHUS", group: "global", staleAfterDays: 10 },
  { id: "DFEDTARL", group: "fed", staleAfterDays: 4 }, // Daily target and effective rate series.
  { id: "DFEDTARU", group: "fed", staleAfterDays: 4 },
  { id: "EFFR", group: "fed", staleAfterDays: 4 },
  { id: "GDP", group: "release", staleAfterDays: 215 }, // Quarter-start labels, next quarter's advance release about a month after its end.
  { id: "GDPC1", group: "release", staleAfterDays: 215 },
  { id: "A191RL1Q225SBEA", group: "release", staleAfterDays: 215 },
  { id: "JTSJOL", group: "release", staleAfterDays: 100 }, // Monthly JOLTS is roughly two months behind.
  { id: "JTSJOR", group: "release", staleAfterDays: 100 },
  { id: "RSAFS", group: "release", staleAfterDays: 75 }, // Monthly advance retail sales, mid-following-month release.
  { id: "RSXFS", group: "release", staleAfterDays: 75 },
  { id: "IC4WSA", group: "extra", staleAfterDays: 10 }, // Weekly claims, following Thursday.
  { id: "SAHMREALTIME", group: "extra", staleAfterDays: 75 }, // Monthly, with the jobs report.
  // Financial-conditions indexes, read through `extra`; listed for publishing lags.
  { id: "NFCI", group: "extra", staleAfterDays: 13 }, // Week ending Friday, published the next Wednesday; up to 12 days old before the next one.
  { id: "STLFSI4", group: "extra", staleAfterDays: 14 }, // Week ending Friday, published the next Thursday; up to 13 days old before the next one.
  // The liquidity line's other parts (src/calc/liquidity.ts); a separate group so MACRO_LIQUIDITY keeps its three ids in order.
  { id: "WRESBAL", group: "plumbing", staleAfterDays: 10 }, // Bank reserves, weekly H.4.1 like WALCL.
  { id: "SWPT", group: "plumbing", staleAfterDays: 10 }, // Central bank liquidity swaps, weekly H.4.1.
  { id: "SOFR", group: "plumbing", staleAfterDays: 5 }, // Published 08:00 New York the next business day; a long weekend leaves it four or five days old.
  { id: "IORB", group: "plumbing", staleAfterDays: 4 }, // Daily, and FRED carries the current rate a few days ahead of today.
];
export const MACRO_ROWS = MACRO_FRED_SERIES.filter(s => s.kind);
export const MACRO_LIQUIDITY = MACRO_FRED_SERIES.filter(s => s.group === "liquidity").map(s => s.id);
/** Calendar-day lag after which a listed series' latest reading is no longer current. */
export const fredStaleAfterDays = (id: string) => MACRO_FRED_SERIES.find(s => s.id === id)?.staleAfterDays;
export const GLOBAL_LIQUIDITY_FRED = ["WALCL", ...MACRO_FRED_SERIES.filter(s => s.group === "global").map(s => s.id)];
export const FED_PATH_SERIES = MACRO_FRED_SERIES.filter(s => s.group === "fed").map(s => s.id);

const BASE = "https://api.stlouisfed.org/fred";

type FredFailure = "HTTP" | "request failed" | "request timed out" | "invalid response" | "API key missing";
/** Repository-owned errors only: the URL and transport messages may contain the key. */
export class FredError extends Error {
  /** paused: the polite gate refused because the provider asked us to back off. */
  constructor(readonly diagnosis: FredFailure, readonly status?: number, readonly paused = false) {
    super(`FRED ${diagnosis === "HTTP" ? `HTTP ${Number.isInteger(status) && status! >= 100 && status! <= 599 ? status : "failure"}` : diagnosis}`);
    this.name = "FredError";
  }
}

function centralBankFile(id: "BOE-RPQB75A" | "PBOC_ASSETS"): string {
  const dir = join(config().dataDir, "cache", "fred");
  if (!cachedDataOnly()) mkdirSync(dir, { recursive: true });
  return join(dir, `${id.replace(/[^A-Z0-9_]/gi, "")}.json`);
}

async function fredGet(path: string, params: Record<string, string>, signal?: AbortSignal, until?: number): Promise<Record<string, unknown>> {
  requireProviderAccess("FRED");
  const key = secret("FRED_API_KEY");
  if (!key) throw new FredError("API key missing");
  // Shared host pacing can queue concurrent requests. Start the 15-second
  // response limit at dispatch so a request never times out while still queued;
  // a 150-second cap bounds the whole wait.
  const controller = new AbortController(), cap = setTimeout(() => controller.abort(), 150_000);
  const requestSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
  let timer: ReturnType<typeof setTimeout> | undefined, res: Response;
  try {
    try {
      res = await politeFetch(`${BASE}${path}?${new URLSearchParams({ ...params, api_key: key, file_type: "json" })}`, { signal: requestSignal }, {
        deadline: until,
        beforeRequest: async () => { timer = setTimeout(() => controller.abort(), 15_000); },
      });
    } catch (error) {
      if (error instanceof PoliteRefusal) throw new FredError("HTTP", error.status, true);
      const outOfTime = error instanceof Error && /pacing exceeds request deadline|request cancelled or expired/.test(error.message);
      throw new FredError(requestSignal.aborted || outOfTime ? "request timed out" : "request failed");
    }
    const expired = () => requestSignal.aborted || until !== undefined && Date.now() >= until;
    if (expired()) { void res.body?.cancel().catch(() => {}); throw new FredError("request timed out"); }
    if (!res.ok) throw new FredError("HTTP", res.status, !!politeResponseRefusal(res));
    try {
      const body: unknown = await res.json();
      if (expired()) throw new FredError("request timed out");
      if (!body || typeof body !== "object" || Array.isArray(body)) throw new FredError("invalid response");
      return body as Record<string, unknown>;
    } catch { throw new FredError(expired() ? "request timed out" : "invalid response"); }
  } finally { clearTimeout(timer); clearTimeout(cap); }
}

/** Only direct central-bank sources may fall back to their own saved observations. */
export function savedCentralBankSeries(id: string): { savedAt: string; data: Series } | undefined {
  if (id !== "BOE-RPQB75A" && id !== "PBOC_ASSETS") return;
  try {
    const c = JSON.parse(readFileSync(centralBankFile(id), "utf8")) as { at: number; data: Series };
    const savedAt = new Date(c.at).toISOString();
    return Number.isFinite(c.at) && Array.isArray(c.data?.obs) ? { savedAt, data: { ...c.data, savedAt } } : undefined;
  } catch { return undefined; }
}

/** Settles work by an absolute Date.now() deadline without cancelling it; late work keeps running. */
export function beforeDeadline<T>(work: Promise<T>, until: number): Promise<{ value: T } | { error: unknown } | { late: true }> {
  return new Promise((resolve) => {
    // setTimeout treats Infinity as 1 ms, so an unbounded read sets no timer.
    const timer = until === Infinity ? undefined : setTimeout(() => resolve({ late: true }), Math.max(0, until - Date.now()));
    work.then((value) => resolve({ value }), (error) => resolve({ error })).finally(() => clearTimeout(timer));
  });
}

/** Observations with their "." (no value) days dropped; throws on any malformed row. */
function observationsOf(data: Record<string, unknown>): Obs[] {
  if (!Array.isArray(data.observations)
    || data.observations.some(o => !o || typeof o.date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(o.date)
      || typeof o.value !== "string" || o.value !== "." && (!o.value.trim() || !Number.isFinite(Number(o.value))))) throw new FredError("invalid response");
  return (data.observations as { date: string; value: string }[]).filter((o) => o.value !== ".").map((o) => ({ date: o.date, value: Number(o.value) }));
}

export async function fredObservations(id: string, start: string, signal?: AbortSignal): Promise<Obs[]> {
  return observationsOf(await fredGet("/series/observations", { series_id: id, observation_start: start }, signal));
}

// The FRED licence prohibits retaining responses, including metadata and release dates.
// Even a warm file from an older release must never answer a request.
export async function fredSeries(id: string, start: string, signal?: AbortSignal, until?: number): Promise<Series> {
  const meta = await fredGet("/series", { series_id: id }, signal, until);
  if (!Array.isArray(meta.seriess) || !meta.seriess[0]) throw new FredError("invalid response");
  const data = await fredGet("/series/observations", { series_id: id, observation_start: start }, signal, until);
  const obs = observationsOf(data);
  if (!obs.length) throw new FredError("invalid response");
  const s = (meta.seriess as { title?: string; units?: string; frequency?: string }[] | undefined)?.[0];
  const out: Series = { id, title: s?.title ?? id, units: s?.units ?? "", frequency: s?.frequency ?? "", obs, savedAt: new Date().toISOString() };
  return out;
}

const round = (x: number, d = 2) => Math.round(x * 10 ** d) / 10 ** d;
const back = (date: string, days: number) => new Date(Date.parse(`${date}T00:00:00Z`) - days * 864e5).toISOString().slice(0, 10);

/** The last observation on or before a date. */
export function valueAt(obs: Obs[], date: string): Obs | undefined {
  for (let i = obs.length - 1; i >= 0; i--) if (obs[i]!.date <= date) return obs[i];
  return undefined;
}

/** Latest value with its change over about a week, a month and three months (in the series' units). */
export function levelView(obs: Obs[]) {
  const last = obs.at(-1);
  if (!last) return undefined;
  const chg = (days: number) => {
    const then = valueAt(obs, back(last.date, days));
    return then ? round(last.value - then.value) : undefined;
  };
  return { date: last.date, value: round(last.value), chg1w: chg(7), chg1m: chg(30), chg3m: chg(91) };
}

/** Year-over-year % change of an index series (CPI, PCE), latest and the reading before it. */
export function yoyView(obs: Obs[]) {
  // The comparison reading must be within about three weeks of exactly a year earlier.
  const yoy = (i: number) => {
    const o = obs[i];
    const then = o ? valueAt(obs, back(o.date, 345)) : undefined;
    const gap = o && then ? (Date.parse(o.date) - Date.parse(then.date)) / 864e5 : 0;
    return o && then && gap >= 345 && gap <= 386 ? round((o.value / then.value - 1) * 100) : undefined;
  };
  const last = obs.at(-1);
  return last ? { date: last.date, yoyPct: yoy(obs.length - 1), previousYoyPct: yoy(obs.length - 2) } : undefined;
}

/** A monthly reading (unemployment rate) with the one before it; weekly-style changes mean nothing there. */
export function monthlyView(obs: Obs[]) {
  const n = obs.length;
  if (n < 2) return undefined;
  return { date: obs[n - 1]!.date, value: round(obs[n - 1]!.value), previous: round(obs[n - 2]!.value) };
}

/** Month-over-month change of a level series (payrolls), latest and the one before. */
export function changeView(obs: Obs[]) {
  const n = obs.length;
  if (n < 3) return undefined;
  return { date: obs[n - 1]!.date, change: round(obs[n - 1]!.value - obs[n - 2]!.value), previousChange: round(obs[n - 2]!.value - obs[n - 3]!.value) };
}

export type ReleaseDate = { release_id: number; date: string };
export const MAJOR_RELEASES = [
  { id: 10, name: "CPI", time: "08:30", series: ["CPIAUCSL"] },
  { id: 54, name: "PCE / Personal Income and Outlays", time: "08:30", series: ["PCEPILFE"] },
  { id: 50, name: "Jobs report / Employment Situation", time: "08:30", series: ["UNRATE", "PAYEMS"] },
  { id: 53, name: "GDP", time: "08:30", series: ["GDP", "GDPC1", "A191RL1Q225SBEA"] },
  { id: 192, name: "JOLTS", time: "10:00", series: ["JTSJOL", "JTSJOR"] },
  { id: 9, name: "Retail sales", time: "08:30", series: ["RSAFS", "RSXFS"] },
];

/** These releases occur after the DST transition hour; noon's New York offset is unambiguous. */
export function fredReleaseTime(date: string, time: string): number {
  const noon = new Date(`${date}T12:00:00Z`);
  const localHour = Number(new Intl.DateTimeFormat("en-GB", { timeZone: "America/New_York", hour: "2-digit", hourCycle: "h23" }).format(noon));
  const [hour, minute] = time.split(":").map(Number);
  return Date.parse(`${date}T00:00:00Z`) + ((hour! + 12 - localHour) * 60 + minute!) * 60_000;
}

function expectedReleaseObservation(releaseId: number, date: string) {
  const year = Number(date.slice(0, 4)), month = Number(date.slice(5, 7)) - 1;
  // Monthly releases report the prior month; JOLTS normally reports two months back.
  // GDP reports the last completed quarter, whose FRED label is its first day.
  const labelMonth = releaseId === 53 ? Math.floor(month / 3) * 3 - 3 : month - (releaseId === 192 ? 2 : 1);
  return new Date(Date.UTC(year, labelMonth, 1)).toISOString().slice(0, 10);
}

export function fredFreshness(series: Series, dates: ReleaseDate[] = [], now = Date.now()) {
  const released = dates.filter(d => MAJOR_RELEASES.some(r => r.id === d.release_id && r.series.includes(series.id)))
    .map(d => ({ ...d, release: MAJOR_RELEASES.find(r => r.id === d.release_id)! }))
    .filter(d => fredReleaseTime(d.date, d.release.time) <= now)
    .sort((a, b) => b.date.localeCompare(a.date))[0];
  const saved = Date.parse(series.savedAt ?? "");
  const last = series.obs.at(-1);
  const known = MACRO_FRED_SERIES.find(s => s.id === series.id)?.staleAfterDays;
  // Extra ids have no bespoke lag; use their publishing frequency conservatively.
  const lag = known ?? (/daily/i.test(series.frequency) ? 4 : /weekly/i.test(series.frequency) ? 14 : /monthly/i.test(series.frequency) ? 100 : /quarterly/i.test(series.frequency) ? 215 : 730);
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(now));
  const age = last ? Math.floor((Date.parse(`${today}T00:00:00Z`) - Date.parse(`${last.date}T00:00:00Z`)) / 864e5) : Infinity;
  const stale = released && (!Number.isFinite(saved) || saved < fredReleaseTime(released.date, released.release.time)
    || !last || last.date < expectedReleaseObservation(released.release_id, released.date))
    ? `${released.release.name} released at ${released.release.time} New York time on ${released.date}, not in this read yet`
    : !last ? "No observations in this response"
    : age > lag ? `Latest observation is from ${last.date}, ${age} days old (normal publishing lag up to ${lag} days)` : undefined;
  return { ...(series.savedAt ? { savedAt: series.savedAt } : {}), ...(stale ? { stale } : {}) };
}

export async function fredReleaseDates(id: number, from: string, through: string, signal?: AbortSignal, until?: number): Promise<ReleaseDate[]> {
  const data = await fredGet("/release/dates", { release_id: String(id), realtime_start: from, realtime_end: through,
    include_release_dates_with_no_data: "true", sort_order: "asc", limit: "10000" }, signal, until);
  if (!Array.isArray(data.release_dates) || (typeof data.count === "number" && data.count > data.release_dates.length)) throw new Error(`FRED incomplete release dates for release ${id}`);
  const dates = data.release_dates as ReleaseDate[];
  if (dates.some((d) => d.release_id !== id || !/^\d{4}-\d{2}-\d{2}$/.test(d.date) || !Number.isFinite(Date.parse(`${d.date}T00:00:00Z`)) || new Date(`${d.date}T00:00:00Z`).toISOString().slice(0, 10) !== d.date)) throw new Error(`FRED invalid release dates for release ${id}`);
  return dates;
}

export type ReleaseLastValue = { id: string; date?: string; savedAt?: string; obs?: Obs[]; [key: string]: unknown };
export function fredReleaseWindow(today = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date())) {
  return { from: back(today, 7), through: back(today, -14) };
}

type PublishedReleaseValue = { id: string; date: string; savedAt?: string; label: string; value: number; units: string; momPct?: number; change?: number; annualisedPct?: number; previous?: number };
function publishedReleaseValues(releaseId: number, date: string, releasedAt: number, values: ReleaseLastValue[]): PublishedReleaseValue[] {
  return values.flatMap<PublishedReleaseValue>(v => {
    const last = v.obs?.at(-1), previous = v.obs?.at(-2);
    if (!last || !Number.isFinite(Date.parse(v.savedAt ?? "")) || Date.parse(v.savedAt!) < releasedAt
      || last.date < expectedReleaseObservation(releaseId, date) || last.date > date) return [];
    const base = { id: v.id, date: last.date, savedAt: v.savedAt, label: "Published", value: last.value };
    if (["CPIAUCSL", "PCEPILFE", "RSAFS", "RSXFS"].includes(v.id)) {
      if (!previous || previous.value === 0) return [];
      return [{ ...base, units: v.id === "PCEPILFE" ? "Core PCE index" : v.id === "CPIAUCSL" ? "CPI index" : "Millions of dollars", momPct: round((last.value / previous.value - 1) * 100) }];
    }
    if (v.id === "PAYEMS") return previous ? [{ ...base, units: "Thousands of jobs", change: round(last.value - previous.value) }] : [];
    if (v.id === "A191RL1Q225SBEA") return [{ ...base, units: "% annualised", annualisedPct: last.value }];
    if (["UNRATE", "JTSJOL", "JTSJOR"].includes(v.id)) return previous ? [{ ...base, units: v.id === "JTSJOL" ? "Thousands of job openings" : "Percent", previous: previous.value }] : [];
    return [];
  });
}

/** Release dates are civil New York dates; observations remain separately dated.
 * Only a reading obtained after release, containing its reference period, can supply a result. */
export function releaseCalendarView(dates: ReleaseDate[], from: string, through: string, lastValues: ReleaseLastValue[] = [], now = Date.now()) {
  const recentFrom = fredReleaseWindow(from).from;
  const releases = new Map(MAJOR_RELEASES.map((r) => [r.id, r]));
  const seen = new Set<string>();
  const events = dates.flatMap((d) => {
    const r = releases.get(d.release_id), key = `${d.release_id}/${d.date}`;
    if (!r || d.date < recentFrom || d.date > through || seen.has(key)) return [];
    seen.add(key);
    const values = lastValues.filter(v => r.series.includes(v.id));
    const releasedAt = fredReleaseTime(d.date, r.time), released = releasedAt <= now;
    const publishedValues = released ? publishedReleaseValues(r.id, d.date, releasedAt, values) : [];
    const required = r.id === 53 ? ["A191RL1Q225SBEA"] : r.id === 192 ? ["JTSJOL"] : r.id === 9 ? ["RSAFS"] : r.series;
    const published = released && required.every(id => publishedValues.some(v => v.id === id));
    return [{ releaseId: r.id, release: r.name, date: d.date,
      weekday: new Intl.DateTimeFormat("en-US", { weekday: "long", timeZone: "UTC" }).format(new Date(`${d.date}T12:00:00Z`)),
      releaseTime: r.time, releaseTimeZone: "America/New_York", releasedAt: new Date(releasedAt).toISOString(),
      status: !released ? "upcoming" as const : published ? "published" as const : "not-in-copy" as const,
      ...(released ? { publishedValues } : {}),
      ...(released && !published ? { stale: `released at ${r.time} New York time, not in this read yet` } : {}),
      lastValues: values.filter(v => v.date !== undefined && v.date <= from).map(({ obs, ...v }) => v),
      source: `https://fred.stlouisfed.org/releases/calendar?rid=${r.id}&vs=${recentFrom}&ve=${through}` }];
  }).sort((a, b) => a.date.localeCompare(b.date) || a.releaseId - b.releaseId);
  return { from: recentFrom, through, events,
    fomc: { meetingCalendarAvailable: false, source: "https://fred.stlouisfed.org/release?rid=101",
      note: "FRED's FOMC Press Release (101) contains daily target-rate series updates, not an identifiable FOMC meeting calendar. Meeting dates are unavailable from this feed; its daily release dates are not meetings." },
    note: "FRED release dates cover the last seven days and next two weeks. Major US releases are scheduled at 08:30 New York time, except JOLTS at 10:00. Published values require a reading fetched after release and containing its reference period; a stale event has no complete result in our copy yet and must not be read as current. CPI, core PCE and retail sales show month-on-month percent changes; jobs shows the change in thousands and unemployment; GDP is annualised; JOLTS shows the level and previous. These are the latest published readings, including revisions, not a reconstruction of the first release or a consensus forecast. Release dates come from this request. observedAt is the tool read time. Empty coverage means no dates reported in the window; no recurring dates are inferred." };
}

/** Collect dates once. Values may still be in flight when the calendar starts. */
export async function fredCalendarDates(from: string, until = Infinity, signal?: AbortSignal) {
  const window = fredReleaseWindow(from), through = window.through;
  const dates: ReleaseDate[] = [];
  const coverage: { releaseId: number; release: string; status: "reported" | "unavailable"; dates: number; error?: string }[] = [];
  // No extra series pulls for the calendar’s last values.
  let expired: boolean = false;
  for (const r of MAJOR_RELEASES) {
    const read: { late: true } | { error: unknown } | { value: ReleaseDate[] } = expired || signal?.aborted || Date.now() >= until ? { late: true } :
      await beforeDeadline(fredReleaseDates(r.id, window.from, through, signal, Number.isFinite(until) ? until : undefined), until);
    expired = "late" in read || "error" in read && read.error instanceof FredError && read.error.diagnosis === "request timed out";
    if ("value" in read) {
      const rows = read.value.filter((d) => d.date >= window.from && d.date <= through);
      dates.push(...rows);
      coverage.push({ releaseId: r.id, release: r.name, status: "reported", dates: new Set(rows.map((d) => d.date)).size });
    } else coverage.push({ releaseId: r.id, release: r.name, status: "unavailable", dates: 0, error: "late" in read ? "timed out" : (read.error as Error).message });
  }
  return { dates, through, expired, observedAt: new Date().toISOString(), coverage: coverage.sort((a, b) => a.releaseId - b.releaseId) };
}

export async function fredReleaseCalendar(lastValues: ReleaseLastValue[] | Promise<ReleaseLastValue[]> = [], from = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date()), until = Infinity, signal?: AbortSignal) {
  const { dates, through, observedAt, coverage } = await fredCalendarDates(from, until, signal);
  return { observedAt, ...releaseCalendarView(dates, from, through, await lastValues), coverage };
}

const BOE_SOURCE = "https://www.bankofengland.co.uk/weekly-report/balance-sheet-and-weekly-report";
const PBOC_SOURCE = "https://www.pbc.gov.cn/diaochatongjisi/116219/116319/index.html";

/** Full quarterly assets, not the BoE weekly report (which omits part of the balance sheet). */
export async function boeAssets(start: string): Promise<Series> {
  const file = centralBankFile("BOE-RPQB75A");
  if (existsSync(file)) {
    const c = JSON.parse(readFileSync(file, "utf8"));
    if ((cachedDataOnly() || Date.now() - c.at < 12 * 3600_000) && c.start <= start) return c.data;
  }
  requireProviderAccess("BoE");
  const dateFrom = new Intl.DateTimeFormat("en-GB", { day: "2-digit", month: "short", year: "numeric", timeZone: "UTC" }).format(new Date(`${start}T00:00:00Z`)).replaceAll(" ", "/");
  const params = new URLSearchParams({ "csv.x": "yes", Datefrom: dateFrom, Dateto: "now", SeriesCodes: "RPQB75A", CSVF: "TN", UsingCodes: "Y", VPD: "Y", VFD: "N" });
  let text: string;
  try {
    const r = await politeFetch(`https://www.bankofengland.co.uk/boeapps/database/_iadb-fromshowcolumns.asp?${params}`, { signal: AbortSignal.timeout(15_000) });
    if (!r.ok) throw new Error();
    text = await r.text();
  } catch { throw new Error("BoE total assets request failed"); }
  const lines = text.trim().split(/\r?\n/);
  if (lines.shift() !== "DATE,RPQB75A") throw new Error("BoE total assets invalid CSV");
  const obs = lines.map((line) => {
    const m = line.match(/^(\d{2} [A-Z][a-z]{2} \d{4}),(\d+(?:\.\d+)?)$/);
    const time = m ? Date.parse(`${m[1]} 00:00:00 GMT`) : NaN;
    if (!m || !Number.isFinite(time)) throw new Error("BoE total assets invalid observation");
    const date = new Date(time).toISOString().slice(0, 10);
    if (!/-(03-31|06-30|09-30|12-31)$/.test(date)) throw new Error("BoE total assets invalid quarter end");
    return { date, value: Number(m[2]) };
  });
  if (!obs.length) throw new Error("BoE total assets no observations");
  if (obs.some((o, i) => i > 0 && o.date <= obs[i - 1]!.date)) throw new Error("BoE total assets unordered observations");
  const out: Series = { id: "RPQB75A", title: "Bank of England total assets/liabilities", units: "Millions of Pounds", frequency: "Quarterly", source: BOE_SOURCE, obs };
  writeFileSync(file, JSON.stringify({ at: Date.now(), start, data: out }));
  return out;
}

/** Parse the official monetary-authority table only; blank future months are not zero assets. */
export function pbocAssetsTable(html: string): Obs[] {
  const rows = [...html.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)].map((r) =>
    [...r[1]!.matchAll(/<t[dh]\b[^>]*>([\s\S]*?)<\/t[dh]>/gi)].map((c) => c[1]!.replace(/<[^>]*>/g, "").replace(/&nbsp;|&#160;/g, " ").trim()));
  const dates = rows.find((r) => r.some((c) => /^\d{4}\.01$/.test(c)));
  const totals = rows.filter((r) => /Total\s+Assets/i.test(r[0] ?? ""));
  if (!/Unit:\s*100\s+Million\s+Yuan/i.test(html.replace(/<[^>]*>/g, "").replace(/&nbsp;/g, " ")) || !dates || totals.length !== 1) throw new Error("PBOC total assets invalid table/units");
  const total = totals[0]!;
  const obs: Obs[] = [];
  for (let i = 1; i <= 12; i++) {
    const m = dates[i]?.match(/^(\d{4})\.(\d{2})$/), value = total[i];
    if (!m || Number(m[2]) !== i) throw new Error("PBOC total assets invalid month columns");
    if (!value || /^[\s　]+$/.test(value)) continue;
    if (!/^\d+(\.\d+)?$/.test(value)) throw new Error("PBOC total assets invalid value");
    const date = new Date(Date.UTC(Number(m[1]), i, 0)).toISOString().slice(0, 10);
    obs.push({ date, value: Number(value) });
  }
  if (!obs.length) throw new Error("PBOC total assets no observations");
  return obs;
}

export const PBOC_GAP = "Chinese central-bank balance-sheet collection is off because its page forbids automated access.";
export async function pbocAssets(_year = new Date().getUTCFullYear()): Promise<Series> {
  // Preserve saved tables, but do not serve them as continuing source coverage.
  throw new Error(PBOC_GAP);
}

const CENTRAL_BANKS = [
  { id: "WALCL", bank: "Federal Reserve", currency: "USD", units: "Millions of U.S. Dollars", billions: 0.001, frequency: "Weekly", source: "https://fred.stlouisfed.org/series/WALCL" },
  { id: "ECBASSETSW", bank: "Eurosystem (ECB and national central banks)", currency: "EUR", units: "Millions of Euros", billions: 0.001, frequency: "Weekly", fx: "DEXUSEU", invert: false, source: "https://fred.stlouisfed.org/series/ECBASSETSW" },
  { id: "JPNASSETS", bank: "Bank of Japan", currency: "JPY", units: "100 Million Yen", billions: 0.1, frequency: "Monthly", fx: "DEXJPUS", invert: true, source: "https://fred.stlouisfed.org/series/JPNASSETS" },
  { id: "RPQB75A", bank: "Bank of England", currency: "GBP", units: "Millions of Pounds", billions: 0.001, frequency: "Quarterly", fx: "DEXUSUK", invert: false, source: BOE_SOURCE },
  { id: "PBOC_ASSETS", bank: "People's Bank of China", currency: "CNY", units: "100 Million Yuan", billions: 0.1, frequency: "Monthly", fx: "DEXCHUS", invert: true, source: PBOC_SOURCE },
];

/** Dates are balance-sheet period ends. FRED labels BOJ monthly end-of-period data by month start. */
export function globalLiquidityView(series: Map<string, Series>) {
  const monthEnd = (date: string, months = 0) => new Date(Date.UTC(Number(date.slice(0, 4)), Number(date.slice(5, 7)) + months, 0)).toISOString().slice(0, 10);
  const convertedUsd = new Map<string, number>();
  const rows = CENTRAL_BANKS.map((b) => {
    const s = series.get(b.id);
    const base = { id: b.id, bank: b.bank, currency: b.currency, source: s?.source ?? b.source };
    if (!s?.obs.length) return { ...base, date: null, billionsUsd: null, unavailable: b.id === "PBOC_ASSETS" ? PBOC_GAP : "No balance-sheet observations" };
    if (s.units !== b.units || !s.frequency.startsWith(b.frequency) || s.obs.some((o) => !Number.isFinite(o.value) || o.value <= 0)) return { ...base, date: null, billionsUsd: null, unavailable: "Unexpected balance-sheet units, frequency or value" };
    const obs = s.obs.map((o) => ({ ...o, date: b.id === "JPNASSETS" ? monthEnd(o.date) : o.date }));
    const last = obs.at(-1)!;
    const change = (months: number, days?: number) => {
      if ((days && b.frequency !== "Weekly") || (months === 1 && b.frequency === "Quarterly")) return null;
      const end = monthEnd(last.date, -months);
      const target = days ? back(last.date, days) : b.frequency === "Weekly"
        ? `${end.slice(0, 8)}${String(Math.min(Number(last.date.slice(8)), Number(end.slice(8)))).padStart(2, "0")}` : end;
      const then = valueAt(obs, target);
      if (!then || (b.frequency === "Weekly" ? Date.parse(target) - Date.parse(then.date) >= 7 * 864e5 : then.date !== target)) return null;
      return { fromDate: then.date, toDate: last.date, pct: round((last.value / then.value - 1) * 100), billionsLocal: round((last.value - then.value) * b.billions) };
    };
    const fxSeries = b.fx ? series.get(b.fx) : undefined;
    const rate = fxSeries?.obs.at(-1);
    const expectedFxUnits = b.invert ? `${b.currency === "JPY" ? "Japanese Yen" : "Chinese Yuan Renminbi"} to One U.S. Dollar` : `U.S. Dollars to One ${b.currency === "EUR" ? "Euro" : "U.K. Pound Sterling"}`;
    const validFx = rate && rate.value > 0 && Number.isFinite(rate.value) && fxSeries?.units === expectedFxUnits;
    const usdPerUnit = b.currency === "USD" ? 1 : validFx ? (b.invert ? 1 / rate.value : rate.value) : undefined;
    const usd = usdPerUnit !== undefined ? last.value * b.billions * usdPerUnit : undefined;
    if (usd !== undefined) convertedUsd.set(b.id, usd);
    return { ...base, observationDate: s.obs.at(-1)!.date, date: last.date, units: s.units, frequency: s.frequency, value: last.value,
      billionsLocal: round(last.value * b.billions), change1w: change(0, 7), change1m: change(1), change3m: change(3),
      fx: b.fx ? validFx ? { id: b.fx, date: rate.date, value: rate.value, units: fxSeries!.units, source: `https://fred.stlouisfed.org/series/${b.fx}` } : { id: b.fx, unavailable: "Missing or invalid USD exchange rate" } : null,
      billionsUsd: usd !== undefined ? round(usd) : null };
  });
  const newestDate = rows.map((r) => r.date).filter((d): d is string => d !== null).sort().at(-1);
  // Allow normal monthly/quarterly reporting lag, but never mix much older assets into this total.
  const excluded = rows.filter((r) => r.date !== null && newestDate && r.date < back(newestDate, 120));
  const excludedIds = new Set(excluded.map((r) => r.id));
  const current = rows.filter((r) => !excludedIds.has(r.id));
  const complete = current.length > 0 && current.every((r) => r.billionsUsd != null);
  return { centralBanks: rows,
    combined: { billionsUsd: complete ? round(current.reduce((sum, r) => sum + convertedUsd.get(r.id)!, 0)) : null,
      included: current.filter((r) => r.billionsUsd != null).map((r) => r.id),
      coveredBanks: current.filter((r) => r.billionsUsd != null).map((r) => r.bank),
      missing: current.filter((r) => r.billionsUsd == null).map((r) => r.id),
      excluded: excluded.map((r) => ({ id: r.id, bank: r.bank, date: r.date, reason: "Balance-sheet date more than 120 days older than the newest bank observation" })),
      newestBalanceSheetDate: newestDate ?? null,
      balanceSheetDates: current.map((r) => ({ id: r.id, date: r.date ?? null })),
      basis: "Sum of the named covered banks' latest reported total assets, excluding balance sheets more than 120 days older than the newest bank observation. Excluded banks remain separately dated in centralBanks and excluded. Converted at each currency's latest available FRED FX rate; mixed dates, not a synchronized historical total. Total unavailable if a non-excluded bank or FX rate is missing." },
    note: "Balance-sheet assets are stocks, not a measure of money injected, bank lending, broad money or flows into investments. Asset changes include transactions and valuation effects; USD conversion also reflects FX. Changes are in local currency, from the dated comparison observations: weekly only for weekly series, monthly only for weekly/monthly series, three calendar months for all. BoE full assets are quarterly and published with a lag; the incomplete weekly report is not substituted. BOJ observationDate is FRED's month label; date is month end. The Chinese central-bank page is no longer collected because automated access is forbidden; its absence is a declared coverage gap. This covers these five banks, not the world's entire banking system." };
}

/** EIA product prices are dollars/gallon, crude dollars/barrel. Never mix dates. */
export function refiningMargin(crude:Obs[],petrol:Obs[],heating:Obs[]) {
 const p=new Map(petrol.map(o=>[o.date,o.value])),h=new Map(heating.map(o=>[o.date,o.value]));
 const obs=crude.filter(o=>p.has(o.date)&&h.has(o.date)).map(o=>({date:o.date,value:(2*p.get(o.date)!*42+h.get(o.date)!*42-3*o.value)/3}));
 return {id:'REFINING_MARGIN',label:'Oil refining margin',units:'dollars per barrel',...levelView(obs),...(obs.length?{}:{missing:true}),definition:'(2 × petrol × 42 + heating oil × 42 − 3 × US crude) / 3, newest shared EIA spot date'};
}
