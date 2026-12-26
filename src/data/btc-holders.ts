import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { politeFetch, type PolitePolicy } from "./polite-http";

const DAY = 86_400_000, HOUR = 3_600_000;
export const BTC_HOLDERS_URL = "https://api.bitcoin-data.com";
export const BTC_HOLDER_SERIES = {
  longTerm: { path: "/v1/long-term-hodler-supply-btc", field: "longTermHodlerSupplyBtc" },
  big1kTo10k: { path: "/v1/coins-addr-10K-1K-BTC", field: "coinsAddr10Kto1Kbtc" },
  over10k: { path: "/v1/coins-addr-10K-BTC", field: "coinsAddr10Kbtc" },
} as const;
export type HolderSeries = keyof typeof BTC_HOLDER_SERIES;
const keys = Object.keys(BTC_HOLDER_SERIES) as HolderSeries[];
const day = (at: number) => new Date(at).toISOString().slice(0, 10);
const pointSchema = z.tuple([z.iso.date(), z.number().nonnegative()]);
export type HolderPoint = z.infer<typeof pointSchema>;
const historySchema = z.array(pointSchema).refine(rows => rows.every((r, i) => i === 0 || r[0] > rows[i - 1]![0]));
const stateSchema = z.object({ version: z.literal(1), lastAttemptAt: z.number().int().nonnegative().nullable(),
  series: z.object({ longTerm: historySchema, big1kTo10k: historySchema, over10k: historySchema }) });
export type BtcHoldersState = z.infer<typeof stateSchema>;
const seriesViewSchema = z.object({ available: z.boolean(), date: z.iso.date().nullable(), value: z.number().nonnegative().nullable(), change30d: z.number().nullable() });
export const holdersViewSchema = z.object({ source: z.literal("BGeometrics"),
  series: z.object({ longTerm: seriesViewSchema, big1kTo10k: seriesViewSchema, over10k: seriesViewSchema }) });
export type HoldersView = z.infer<typeof holdersViewSchema>;
export function emptyBtcHolders(): BtcHoldersState {
  return { version: 1, lastAttemptAt: null, series: { longTerm: [], big1kTo10k: [], over10k: [] } };
}

export function mergeHolderSeries(stored: HolderPoint[], fresh: HolderPoint[]): HolderPoint[] {
  return [...new Map([...stored, ...fresh]).entries()].sort(([a], [b]) => a.localeCompare(b));
}
export function parseHolderSeries(body: unknown, key: HolderSeries): HolderPoint[] {
  const field = BTC_HOLDER_SERIES[key].field;
  const rows = z.array(z.object({ d: z.iso.date(), [field]: z.unknown() })).min(1).parse(body);
  const points: HolderPoint[] = rows.flatMap(r => {
    const raw = r[field];
    // A null marks a gap in the source series, not a zero observation.
    if (raw === null) return [];
    // Decimal numeric strings only; booleans, blanks and Number's hex coercion are not observations.
    if (typeof raw !== "number" && (typeof raw !== "string" || !/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(raw.trim())))
      throw new Error("Invalid bitcoin holder value.");
    return [pointSchema.parse([r.d, Number(raw)])];
  });
  if (!points.length) throw new Error("Bitcoin holders source returned no readings.");
  return mergeHolderSeries([], points);
}
export function readBtcHolders(root: string): BtcHoldersState {
  const file = join(root, "btc-holders.json");
  if (!existsSync(file)) return emptyBtcHolders();
  try { return stateSchema.parse(JSON.parse(readFileSync(file, "utf8"))); }
  catch { throw new Error("Invalid saved bitcoin holders state; retained file was not reset."); }
}
export function writeBtcHolders(root: string, state: BtcHoldersState): void {
  const file = join(root, "btc-holders.json"), temp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(temp, JSON.stringify(state), { mode: 0o600 }); renameSync(temp, file);
}
export function btcHoldersView(state: BtcHoldersState, now: number): HoldersView {
  const view = (key: HolderSeries): HoldersView["series"][HolderSeries] => {
    const rows = state.series[key], latest = rows.at(-1);
    if (!latest) return { available: false, date: null, value: null, change30d: null };
    const at = Date.parse(latest[0]), target = at - 30 * DAY;
    const base = rows.findLast(([d]) => Date.parse(d) <= target && Date.parse(d) >= target - 3 * DAY);
    const age = Date.parse(day(now)) - at;
    return { available: age >= 0 && age <= 3 * DAY, date: latest[0], value: latest[1], change30d: base ? latest[1] - base[1] : null };
  };
  return { source: "BGeometrics", series: { longTerm: view("longTerm"), big1kTo10k: view("big1kTo10k"), over10k: view("over10k") } };
}
export const emptyHoldersView = (): HoldersView => btcHoldersView(emptyBtcHolders(), 0);
export function savedBtcHolders(root: string, now: number): HoldersView {
  try { return btcHoldersView(readBtcHolders(root), now); }
  catch { return emptyHoldersView(); }
}
const missingYesterday = (state: BtcHoldersState, key: HolderSeries, now: number) =>
  !state.series[key].some(([d]) => d === day(Date.parse(day(now)) - DAY));
export function btcHoldersDue(state: BtcHoldersState, now: number): boolean {
  return now >= Date.parse(day(now)) + 4 * HOUR && keys.some(key => missingYesterday(state, key, now))
    // Space retries to leave room in the host's shared daily quota,
    // even when all three series lag a day.
    && (state.lastAttemptAt === null || now - state.lastAttemptAt >= 6 * HOUR);
}

// BGeometrics permits personal use with no redistribution: fetched data stays in the private data dir,
// never in the repository or tests. Tests supply fictional observations, not recorded responses.
export async function fetchHolderSeries(key: HolderSeries, latestDate: string | null, now: number, signal: AbortSignal,
  options: { fetch?: typeof fetch; httpPolicy?: PolitePolicy } = {}): Promise<HolderPoint[]> {
  const url = new URL(BTC_HOLDERS_URL + BTC_HOLDER_SERIES[key].path);
  if (latestDate !== null) {
    url.searchParams.set("startday", day(Date.parse(latestDate) - 7 * DAY));
    url.searchParams.set("endday", day(Date.parse(day(now)) - DAY));
  }
  const bounded = AbortSignal.any([signal, AbortSignal.timeout(20_000)]);
  const response = await politeFetch(url, { headers: { Accept: "application/json" }, signal: bounded },
    { ...options.httpPolicy, fetch: options.fetch, deadline: (options.httpPolicy?.now ?? Date.now)() + 20_000 });
  if (!response.ok) { void response.body?.cancel().catch(() => {}); throw new Error(`Bitcoin holders source HTTP ${response.status}`); }
  const points = parseHolderSeries(await response.json(), key);
  bounded.throwIfAborted();
  if (points.at(-1)![0] > day(now)) throw new Error("Bitcoin holders source returned a future date.");
  return points;
}
export async function refreshBtcHolders(options: { root: string; now: number; signal: AbortSignal; dryRun?: boolean;
  load?: () => BtcHoldersState; save?: (s: BtcHoldersState) => void; fetchSeries?: typeof fetchHolderSeries }): Promise<HoldersView> {
  const state = structuredClone((options.load ?? (() => readBtcHolders(options.root)))());
  const save = () => { if (!options.dryRun) (options.save ?? (s => writeBtcHolders(options.root, s)))(state); };
  if (btcHoldersDue(state, options.now)) {
    state.lastAttemptAt = options.now; save();
    // The tiny shared IP allowance makes requests sequential: one failure ends the whole attempt, with no retry here.
    for (const key of keys.filter(k => missingYesterday(state, k, options.now))) {
      if (options.signal.aborted) break;
      try {
        const fresh = await (options.fetchSeries ?? fetchHolderSeries)(key, state.series[key].at(-1)?.[0] ?? null, options.now, options.signal);
        state.series[key] = mergeHolderSeries(state.series[key], fresh);
      } catch { break; }
      // Retain each successful series even if a later request fails or the run's deadline expires.
      save();
    }
  }
  return btcHoldersView(state, options.now);
}

export function formatBtcHolders(view: HoldersView): string {
  const dates = Object.values(view.series).flatMap(s => s.date ? [s.date] : []).sort(), lastDate = dates.at(-1);
  if (!Object.values(view.series).some(s => s.available)) return `Holders: unavailable; last date ${lastDate ?? "unavailable"}.`;
  const date = (d: string) => new Date(`${d}T00:00:00Z`).toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });
  const number = (n: number) => n.toLocaleString("en-US", { maximumFractionDigits: 0 });
  const reading = (key: HolderSeries, btc = false) => {
    const s = view.series[key];
    if (!s.available || s.value === null) return "unavailable";
    const change = s.change30d === null ? "unavailable" : `${Math.round(s.change30d) >= 0 ? "+" : ""}${number(s.change30d)}`;
    // Usually all three dates agree. Label a lagging series rather than implying it shares the header's date.
    return `${number(s.value)}${btc ? " BTC" : ""}, 30 days ${change}${s.date !== lastDate && s.date ? ` (${date(s.date)})` : ""}`;
  };
  return `Holders (BGeometrics, ${date(lastDate!)}): long-term holders ${reading("longTerm", true)}; addresses holding 1,000 to 10,000 BTC ${reading("big1kTo10k")}; over 10,000 BTC ${reading("over10k")}. Exchange and fund custodian wallets sit inside the big bands, so coins moving into fresh custodian wallets can look like buying.`;
}
