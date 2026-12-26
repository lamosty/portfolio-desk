import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { z } from "zod";
import { config, ownTerms } from "../config";
import type { Bar } from "./bars";
import { requireProviderAccess } from "./access";
import { sessionClock, settledUSSessionDate } from "./volume";

/** The US-listed funds whose dividend-adjusted close is the headline benchmark for each index.
 * Configured comparator funds keep their own names; their marks no longer set the benchmark number. */
export const INDEX_FUNDS = { primary: { symbol: "SPY", index: "S&P 500" }, nasdaq: { symbol: "QQQ", index: "Nasdaq 100" } } as const;
export type IndexKey = keyof typeof INDEX_FUNDS;

/** One plain footnote, shown once wherever the headline benchmark appears. The gap is not modelled. */
export const WITHHOLDING_FOOTNOTE = "An Irish fund receives US dividends after 15% withholding, so the adjusted US figure runs about 0.2% a year ahead of an Irish fund tracking the same index.";

const symbolSchema = z.string().regex(/^[A-Z0-9][A-Z0-9.-]{0,31}$/);
const storedSchema = z.object({ version: z.literal(1), symbol: symbolSchema, source: z.literal("Yahoo"), fetchedAt: z.iso.datetime(),
  /** Last settled US session the fetch could see: distributions after it are not known yet. */
  through: z.iso.date(),
  distributions: z.array(z.object({ exDate: z.iso.date(), amount: z.number().positive() })) });
export type FundDistributions = z.infer<typeof storedSchema>;
const fileFor = (symbol: string, dataDir = config().dataDir) => join(dataDir, "fund-distributions", `${symbolSchema.parse(symbol)}.json`);

/** Cash distributions per share from the public chart's dividend events, dated by their New York ex-date.
 * Amounts are on the same split basis as the stored closes (split-adjusted, dividends unadjusted). */
export function parseDistributions(payload: unknown, symbol: string) {
  const body = z.object({ chart: z.object({ result: z.array(z.object({
    meta: z.object({ symbol: z.string(), currency: z.string() }),
    events: z.object({ dividends: z.record(z.string(), z.object({ amount: z.number(), date: z.number() })).optional() }).optional(),
  })).min(1) }) }).parse(payload).chart.result[0]!;
  if (body.meta.symbol !== symbol) throw new Error("Distribution source symbol does not match.");
  if (body.meta.currency !== "USD") throw new Error("Distribution source is not in US dollars.");
  const byDate = new Map<string, number>();
  for (const event of Object.values(body.events?.dividends ?? {})) {
    if (!Number.isFinite(event.amount) || event.amount <= 0 || !Number.isFinite(event.date)) continue;
    const exDate = sessionClock(new Date(event.date * 1000).toISOString()).date;
    const seen = byDate.get(exDate);
    if (seen !== undefined && Math.abs(seen - event.amount) > 1e-9) throw new Error("Distribution source lists two amounts on one ex-date.");
    byDate.set(exDate, event.amount);
  }
  return [...byDate].map(([exDate, amount]) => ({ exDate, amount })).sort((a, b) => a.exDate.localeCompare(b.exDate));
}

export async function fetchFundDistributions(symbol: string, signal: AbortSignal, dataDir = config().dataDir): Promise<FundDistributions> {
  symbolSchema.parse(symbol);
  requireProviderAccess("Yahoo");
  const fetchedAt = new Date().toISOString();
  // Weekly rows from inception keep the reply small (the reader caps it at 1 MB); the dividend
  // events cover the whole requested range whatever the row interval.
  // Loaded only when fetching: the wealth readers import this module and must not pull in the level watch.
  const { yahooChart } = await import("../level-watch");
  const payload = await yahooChart(symbol, `interval=1wk&period1=0&period2=${Math.floor(Date.parse(fetchedAt) / 1000)}&events=div`, 0, signal, {});
  if (!payload) throw new Error("Distribution source did not answer.");
  const distributions = parseDistributions(payload, symbol);
  if (!distributions.length) throw new Error("Distribution source returned no distributions; the saved record is kept.");
  const saved = storedSchema.parse({ version: 1, symbol, source: "Yahoo", fetchedAt, through: settledUSSessionDate(fetchedAt), distributions });
  const directory = join(dataDir, "fund-distributions");
  mkdirSync(directory, { recursive: true, mode: 0o700 }); chmodSync(directory, 0o700);
  const file = fileFor(symbol, dataDir), temp = `${file}.${randomUUID()}.tmp`;
  writeFileSync(temp, JSON.stringify(saved), { mode: 0o600, flag: "wx" }); renameSync(temp, file); chmodSync(file, 0o600);
  return saved;
}

/** The saved record, or undefined when it is missing or unreadable (callers then say the figure is price only). */
export function readFundDistributions(symbol: string, dataDir = config().dataDir): FundDistributions | undefined {
  const file = fileFor(symbol, dataDir);
  if (!ownTerms("yahoo")) return undefined;
  if (!existsSync(file)) return undefined;
  try { const saved = storedSchema.parse(JSON.parse(readFileSync(file, "utf8"))); return saved.symbol === symbol ? saved : undefined; }
  catch { return undefined; }
}

export type AdjustedCloses = {
  closes: { date: string; close: number }[];
  basis: "dividend_adjusted" | "price";
  /** Distributions are added through this date; a later window end is partly price only. */
  distributionsThrough?: string;
  reason?: string;
};

/** A total-return level for each stored close: the close times the product of (1 + distribution / close)
 * over every ex-date up to that day, reinvesting at the ex-date close (the usual total-return convention).
 * Only ratios of two levels mean anything, so ex-dates before the first stored close are ignored.
 * An ex-date without its own close (a gap in the stored bars) reinvests at the last earlier close. */
export function adjustedCloses(bars: Pick<Bar, "date" | "close">[], record: FundDistributions | undefined): AdjustedCloses {
  const rows = bars.filter(b => Number.isFinite(b.close) && b.close > 0).map(b => ({ date: b.date, close: b.close })).sort((a, b) => a.date.localeCompare(b.date));
  if (!record) return { closes: rows, basis: "price", reason: "The distributions record is missing, so dividends are not added." };
  const events = record.distributions.filter(d => d.exDate <= record.through && (!rows[0] || d.exDate >= rows[0].date));
  let factor = 1, next = 0, previous: number | undefined;
  const closes = rows.map(row => {
    while (next < events.length && events[next]!.exDate <= row.date) {
      const event = events[next++]!, reinvestAt = event.exDate === row.date ? row.close : previous ?? row.close;
      factor *= 1 + event.amount / reinvestAt;
    }
    previous = row.close;
    return { date: row.date, close: row.close * factor };
  });
  return { closes, basis: "dividend_adjusted", distributionsThrough: record.through };
}

/** The headline benchmark wording beside a figure: what it is and, when dividends are missing, why. */
export function benchmarkBasisLine(index: string, symbol: string, adjusted: Pick<AdjustedCloses, "basis" | "distributionsThrough" | "reason">, currency: string, through?: string) {
  const money = currency === "USD" ? "in dollars" : `in ${currency === "EUR" ? "euros" : currency} at the statement's rate`;
  if (adjusted.basis === "price") return `${index}: ${symbol} at the US close ${money}, price only. ${adjusted.reason ?? "Dividends are not added."}`;
  const late = through && adjusted.distributionsThrough && adjusted.distributionsThrough < through
    ? ` Distributions are known through ${adjusted.distributionsThrough}; a later one is not added yet.` : "";
  return `${index}: ${symbol} at the US close with dividends reinvested, ${money}.${late}`;
}
