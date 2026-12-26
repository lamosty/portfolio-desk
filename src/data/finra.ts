import { politeFetch, politeResponseRefusal, PoliteRefusal } from "./polite-http";
import { cachedDataOnly, requireProviderAccess } from "./access";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { config } from "../config";
import { localTime } from "./news";

const PARTITIONS = "https://api.finra.org/partitions/group/otcMarket/name/consolidatedShortInterest";
const QUERY = "https://api.finra.org/data/group/otcMarket/name/consolidatedShortInterest";
const CATALOG = "https://www.finra.org/finra-data/browse-catalog/equity-short-interest";
const CACHE_MS = 12 * 3600_000;
const validDate = (s: unknown): s is string => typeof s === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s) &&
  Number.isFinite(Date.parse(`${s}T00:00:00Z`)) && new Date(`${s}T00:00:00Z`).toISOString().slice(0, 10) === s;
export type ShortRow = { symbol: string; name: string; market: string; shortShares: number; averageDailyVolume?: number;
  daysToCover?: number; reportedDaysToCover?: number; daysToCoverNote?: string; priorCycleRevised: boolean; stockSplit: boolean };

/** Every published settlement date, oldest first; never a guessed calendar date. */
export function settlementDates(data: any) {
  const dates = data?.availablePartitions?.map((p: any) => p?.partitions?.[0]);
  if (data?.partitionFields?.length !== 1 || data.partitionFields[0] !== "settlementDate" || !Array.isArray(dates) || !dates.length ||
      dates.some((d: unknown) => !validDate(d) || d > new Date().toISOString().slice(0, 10))) throw new Error("Invalid FINRA published settlement partitions");
  return [...new Set(dates as string[])].sort();
}
/** Published partitions determine the latest cycle; never guess a calendar date or backfill one symbol. */
export const latestSettlement = (data: any) => settlementDates(data).at(-1)!;

/** Request one more row than the symbol count: a full page cannot establish complete coverage. */
export function parseShortInterest(data: unknown, settlementDate: string, symbols: string[]): ShortRow[] {
  if (!validDate(settlementDate) || !Array.isArray(data)) throw new Error("Invalid FINRA short-interest response");
  if (data.length >= symbols.length + 1) throw new Error("FINRA short-interest response filled its page; coverage may be truncated");
  const requested = new Set(symbols), seen = new Set<string>();
  return data.map((r) => {
    const required = ["symbolCode", "issueName", "marketClassCode", "currentShortPositionQuantity", "averageDailyVolumeQuantity", "daysToCoverQuantity", "settlementDate", "revisionFlag", "stockSplitFlag"];
    const quantity = (n: unknown) => typeof n === "number" && Number.isFinite(n) && n >= 0;
    if (!r || typeof r !== "object" || required.some(k => !Object.hasOwn(r, k)) || !requested.has(r.symbolCode) ||
        typeof r.issueName !== "string" || !r.issueName.trim() || typeof r.marketClassCode !== "string" || !r.marketClassCode.trim() ||
        r.settlementDate !== settlementDate || !Number.isSafeInteger(r.currentShortPositionQuantity) || r.currentShortPositionQuantity < 0 ||
        r.averageDailyVolumeQuantity !== null && (!quantity(r.averageDailyVolumeQuantity) || !Number.isSafeInteger(r.averageDailyVolumeQuantity)) ||
        r.daysToCoverQuantity !== null && !quantity(r.daysToCoverQuantity) ||
        ![null, "", "R"].includes(r.revisionFlag) || ![null, "", "S"].includes(r.stockSplitFlag)) throw new Error("Invalid FINRA short-interest record, symbol or settlement date");
    if (seen.has(r.symbolCode)) throw new Error("Duplicate FINRA short-interest rows for one symbol");
    seen.add(r.symbolCode);
    const adv: number | undefined = r.averageDailyVolumeQuantity ?? undefined, dtc: number | undefined = r.daysToCoverQuantity ?? undefined;
    // FINRA floors ratios <=1 to 1. Its zero-volume records may contain 0 or 999.99; neither is a usable DTC.
    const daysToCover = adv !== undefined && adv > 0 && dtc !== undefined && dtc > 0 ? dtc : undefined;
    return { symbol: r.symbolCode, name: r.issueName, market: r.marketClassCode, shortShares: r.currentShortPositionQuantity,
      averageDailyVolume: adv, daysToCover, reportedDaysToCover: dtc,
      ...(daysToCover === undefined ? { daysToCoverNote: "Unavailable: no usable reported ratio and average volume" }
        : daysToCover === 1 ? { daysToCoverNote: "FINRA displays 1.00 for ratios equal to or less than one" } : {}),
      priorCycleRevised: r.revisionFlag === "R", stockSplit: r.stockSplitFlag === "S" };
  });
}

export function shortInterestView(rows: ShortRow[], symbols: string[], settlementDate: string) {
  const source = QUERY, bySymbol = new Map<string, ShortRow[]>();
  for (const row of rows) bySymbol.set(row.symbol, [...(bySymbol.get(row.symbol) ?? []), row]);
  return [...new Set(symbols.map((s) => s.trim().toUpperCase()))].map((symbol) => {
    const matches = bySymbol.get(symbol) ?? [];
    if (!matches.length) return { symbol, status: "not_covered" as const, settlementDate, source, note: "No exact symbol in FINRA's latest published cycle; absence is not zero short interest. No older cycle substituted." };
    if (matches.length !== 1) return { symbol, status: "unavailable" as const, settlementDate, source, note: "Multiple FINRA rows for this symbol; not summed or selected." };
    return { ...matches[0]!, status: "reported" as const, settlementDate, source };
  });
}

function readCache(file: string): { at: number; data: unknown } | undefined {
  try {
    const c = JSON.parse(readFileSync(file, "utf8"));
    if (Number.isFinite(c.at) && c.at <= Date.now() && (cachedDataOnly() || Date.now() - c.at < CACHE_MS) && Object.hasOwn(c, "data")) return c;
  } catch { /* Missing or damaged cache. */ }
}

function refusalMessage(e: PoliteRefusal) {
  const happened = e.reason === "block page" ? "FINRA blocked the request with an access-check page"
    : `FINRA refused ${e.reason === "refused earlier in this run" ? "an earlier request" : "the request"}${e.status ? ` (HTTP ${e.status})` : ""}`;
  return `${happened}${Number.isFinite(e.refusedAt) ? ` at ${localTime(e.refusedAt!)}` : ""}; ${Number.isFinite(e.retryAt)
    ? `the desk retries after ${localTime(e.retryAt!)} (source cooldown).` : "the desk is waiting for the source cooldown before retrying."}`;
}

async function fetchPublic(url: string, init: RequestInit = {}) {
  requireProviderAccess("FINRA");
  let r: Response;
  try { r = await politeFetch(url, { ...init, signal: AbortSignal.timeout(20_000) }); }
  catch (e) {
    if (e instanceof PoliteRefusal) throw new Error(refusalMessage(e));
    throw new Error("FINRA could not be reached; the request timed out, failed in transit, or could not pass the shared request gate.");
  }
  if (!r.ok) {
    const refusal = politeResponseRefusal(r);
    throw new Error(refusal ? refusalMessage(refusal) : `FINRA returned HTTP ${r.status}; short interest is unavailable.`);
  }
  return r;
}

const cacheDir = () => {
  const dir = join(config().dataDir, "cache", "finra");
  if (!cachedDataOnly()) mkdirSync(dir, { recursive: true });
  return dir;
};

/** The published partitions, from the 12-hour cache when it is valid. */
async function loadPartitions(dir: string) {
  const partitionsFile = join(dir, "partitions.json");
  let partitions = readCache(partitionsFile);
  try { if (partitions) settlementDates(partitions.data); } catch { partitions = undefined; }
  if (partitions) return { ...partitions, fetched: false };
  const data = await (await fetchPublic(PARTITIONS)).json();
  settlementDates(data);
  const fresh = { at: Date.now(), data };
  writeFileSync(partitionsFile, JSON.stringify(fresh));
  return { ...fresh, fetched: true };
}

/** One query page for one cycle; one more row than the symbols, so a full page cannot pass for complete coverage. */
async function queryCycle(settlementDate: string, chunk: string[]) {
  const data: unknown = await (await fetchPublic(QUERY, { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({ compareFilters: [{ compareType: "EQUAL", fieldName: "settlementDate", fieldValue: settlementDate }],
      domainFilters: [{ fieldName: "symbolCode", values: chunk }], limit: chunk.length + 1 }) })).json();
  return { data, parsed: parseShortInterest(data, settlementDate, chunk) };
}

/** Every published settlement date, oldest first. Throws when FINRA cannot be read. */
export async function publishedSettlements() { return settlementDates((await loadPartitions(cacheDir())).data); }

/** One named cycle for many symbols, 200 per page; a symbol missing from a validated page is not covered that cycle. */
export async function shortInterestCycle(settlementDate: string, symbols: string[]) {
  if (!validDate(settlementDate)) throw new Error("Invalid FINRA settlement date");
  const out = new Map<string, ShortRow | undefined>();
  for (let i = 0; i < symbols.length; i += 200) {
    const chunk = symbols.slice(i, i + 200), { parsed } = await queryCycle(settlementDate, chunk);
    for (const symbol of chunk) out.set(symbol, parsed.find(r => r.symbol === symbol));
  }
  return out;
}

export async function shortInterest(symbols: string[]) {
  const requested = [...new Set(symbols.map((s) => s.trim().toUpperCase()))];
  const dir = cacheDir();
  let cached = true;
  try {
    const partitions = await loadPartitions(dir);
    if (partitions.fetched) cached = false;
    const settlementDate = latestSettlement(partitions.data), rows: ShortRow[] = [], times: number[] = [];
    const uncached: string[] = [];
    // Keep exact per-cycle, per-symbol coverage, including explicit empty results.
    // Do not reuse the legacy full-file cache, whose provenance is the now-refused CDN.
    for (const symbol of requested) {
      const file = join(dir, `${settlementDate}-${encodeURIComponent(symbol)}.json`);
      const entry = readCache(file);
      if (entry) {
        try { rows.push(...parseShortInterest(entry.data, settlementDate, [symbol])); times.push(entry.at); continue; }
        catch { /* Re-query damaged coverage, never turn it into an absent symbol. */ }
      }
      uncached.push(symbol);
    }
    // Holdings and theme universes can contain hundreds of names. Batch missing coverage
    // under the existing host pace instead of spending one public request per symbol.
    for (let i = 0; i < uncached.length; i += 200) {
      const chunk = uncached.slice(i, i + 200);
      const { data, parsed } = await queryCycle(settlementDate, chunk);
      // Validate the entire page before writing any symbol, including its empty entries.
      const bySymbol = new Map((data as { symbolCode: string }[]).map(r => [r.symbolCode, r]));
      const at = Date.now();
      for (const symbol of chunk) {
        const r = bySymbol.get(symbol);
        writeFileSync(join(dir, `${settlementDate}-${encodeURIComponent(symbol)}.json`), JSON.stringify({ at, data: r ? [r] : [] }));
      }
      rows.push(...parsed); times.push(at); cached = false;
    }
    return { observedAt: new Date().toISOString(), fetchedAt: new Date(Math.min(partitions.at, ...times)).toISOString(), cached,
      settlementDate, rows: shortInterestView(rows, requested, settlementDate), source: CATALOG,
      note: "FINRA twice-monthly equity short interest, not daily short-sale volume. US listed and OTC symbols matched exactly. Settlement date is when positions were measured, not publication/read time. Published with a lag (normally seven business days), cached 12h per cycle and symbol. Days to cover is FINRA's reported ratio with its <=1 floor; missing/zero average volume makes it unavailable. revisionFlag concerns the prior cycle. No float percentage inferred." };
  } catch (e) {
    return { observedAt: new Date().toISOString(), source: CATALOG, unavailable: true as const, error: (e as Error).message,
      rows: requested.map((symbol) => ({ symbol, status: "unavailable" as const, source: CATALOG, note: "Latest FINRA query could not be read; coverage and short interest unknown." })) };
  }
}
