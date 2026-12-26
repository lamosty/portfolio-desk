import { constants, copyFileSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { hyperliquidStressInfo, stressIndexCoin, type StressInfoRequest } from "./data/hyperliquid";
import { bookStressKey, type BookStress } from "./agreement-types";
import { loadStressForWatch } from "./store-readers";
import { historyBars } from "./data/bars";
import { settledUSSessionDate } from "./data/volume";
import { vixCurveWatchView } from "./data/vix-curve";
import { exchangeFlowDaySchema, median, refreshExchangeFlow, type ExchangeFlowView } from "./data/btc-exchange-flow";
import { emptyHoldersView, formatBtcHolders, holdersViewSchema, refreshBtcHolders, type HoldersView } from "./data/btc-holders";
import { queueStressWake, takeStressWake, validStressWake, type StressWakeState } from "./stress-wake";
import { notifyStressLead } from "./level-notify";
import { logQuietWatch } from "./watch-quiet-log";
import { panicViewSchema, readPanicViews, formatPanic } from "./key-recovery-panic";
import { readBigHolderSnapshot } from "./data/big-holder-snapshot";
import { fetchYahooLevel, levelSession } from "./level-watch";
import { fetchYahooBars, fetchYahooMonth, fetchYahooSpark, yahooSymbolBatches, readYahooVolumeMonth, writeYahooVolumeMonth, type YahooBars } from "./data/yahoo-bars";
import { fetchEquityHalts } from "./data/halts";
import { companyFor, companyFilings } from "./data/sec";
import { readBreadthWatch } from "./breadth-watch";
import { deskTimeZone, deskZoneName } from "./config";
import { equityMemorySchema, newEquityMemory, applyStockRead, applyThemeRead, applyEquityHalts, applyEquityFilings,
  applyIndexExtras, indexExtrasText, equityResting, equitySnapshotText, sparkQuote, sameTimeVolume } from "./stress-equity";

const MINUTE = 60_000, HOUR = 60 * MINUTE, DAY = 24 * HOUR;
export const RENEW_STRESS_COMMAND = "bun scripts/stress-watch.ts --arm BTC";
const time = z.number().int().nonnegative(), positive = z.number().positive();
const readingSchema = z.object({ at: time, price: positive, openInterest: positive, funding: z.number() });
const candleSchema = z.object({ at: time, end: time, open: positive, close: positive, high: positive, low: positive, volume: z.number().nonnegative() });
export type Candle = z.infer<typeof candleSchema>;
export type Reading = z.infer<typeof readingSchema>;
// A mark's low and high cover every price seen from its own time until the next mark, so a dip that
// recovers inside one interval still leaves a trace. Marks saved before these fields existed stay valid.
const markSchema = z.object({ at: time, price: positive, low: positive.optional(), high: positive.optional() });
type Mark = z.infer<typeof markSchema>;
/** Widens each mark by the candles overlapping its interval [at, next mark's at); the newest mark takes
 * every candle that ends after it. A candle covers [at, end), and one that straddles two marks counts for both. */
export function widenStressMarks(marks: Mark[], candles: Candle[]): void {
  marks.forEach((m, i) => {
    const next = marks[i + 1]?.at ?? Infinity;
    for (const c of candles) if (c.end > m.at && c.at < next) {
      m.low = Math.min(m.low ?? m.price, c.low);
      m.high = Math.max(m.high ?? m.price, c.high);
    }
  });
}
const episodeSchema = z.object({ startedAt: time, until: time, switchPrice: positive.nullable(), priceAt: time.nullable(),
  high: positive.nullable(), low: positive.nullable(), lowestReported: positive.nullable(), bounceArmed: z.boolean(),
  flush: z.object({ at: time, high: positive, reclaimed: z.boolean() }).nullable(), fired: z.array(z.string()).max(20), closed: z.boolean(),
  fundingSign: z.number().int().min(-1).max(1).nullable(), pendingSign: z.number().int().min(-1).max(1).nullable(), signReadings: z.number().int().min(0).max(2),
  readings: z.array(readingSchema).max(65), alsoSeen: z.record(z.string(), z.string()).refine(v => Object.keys(v).length <= 3),
  lastSuccessAt: time.nullable(), blindQueued: z.boolean(), lastSignalAt: time.nullable().default(null),
  origin: z.enum(["manual", "auto", "fence"]).default("manual"), fenceKeys: z.array(z.string().max(200)).max(100).default([]) });
export type StressEpisode = z.infer<typeof episodeSchema>;
const quietTalkSchema = z.object({ time, source: z.string(), title: z.string(), link: z.string(), term: z.string() });
const keyRecoveryTalkSchema = z.object({ count: z.number().int().min(0).max(50), newest: quietTalkSchema.nullable() });
const snapshotSchema = z.object({ at: time, readingAt: time.nullable(), price: positive.nullable(), change15m: z.number().nullable(),
  change1h: z.number().nullable(), changeSinceStart: z.number().nullable(), startedAt: time.nullable(), switchPrice: positive.nullable(), switchPriceAt: time.nullable(),
  openInterest30m: z.number().nullable(), fundingHourlyPct: z.number().nullable(), volumeMultiple: z.number().nonnegative().nullable(),
  episodeLow: positive.nullable(), episodeHigh: positive.nullable(), armedUntil: time.nullable(), armed: z.boolean(),
  oldCoins: z.object({ lastHeight: z.number().int().nonnegative().nullable(), lastSuccessAt: time.nullable() }),
  keyRecoveryTalk: keyRecoveryTalkSchema.default({ count: 0, newest: null }),
  crowdPanic: z.array(panicViewSchema).default([]),
  bigHolders: z.array(z.string()).default([]),
  holders: holdersViewSchema.default(emptyHoldersView),
  exchangeFlow: z.object({ available: z.boolean(), lastDate: z.string().nullable(), day: exchangeFlowDaySchema.nullable() }),
  alsoSeen: z.array(z.string()), text: z.string() });
export type StressSnapshot = z.infer<typeof snapshotSchema>;
const hourlySchema = z.object({ at: time, candles: z.array(candleSchema).max(800) });
const legacyStateSchema = z.object({ version: z.literal(1), episode: episodeSchema.nullable(),
  hourly: hourlySchema.nullable(),
  limiter: z.custom<StressWakeState>(validStressWake), snapshot: snapshotSchema.nullable() });
const subjectSchema = z.object({ subject: z.string().min(1).max(40), class: z.enum(["crypto", "index", "stock", "theme"]), symbols: z.array(z.string()).min(1).max(20),
  episode: episodeSchema.nullable(), hourly: hourlySchema.nullable(), daily: z.object({ at: time, sigma: positive }).nullable(),
  dailyAttemptAt: time.nullable(), snapshot: snapshotSchema.nullable(),
  secondary: z.array(z.object({ symbol: z.string(), price: positive, at: time })).max(1).default([]),
  nextSymbols: z.array(z.string()).min(1).max(2).refine(symbols => new Set(symbols).size === symbols.length
    && symbols.every(symbol => symbol === "QQQ" || symbol === "SPY")).nullable().default(null),
  equity: equityMemorySchema.nullable().default(null) });
export type StressSubject = z.infer<typeof subjectSchema>;
const stateSchema = z.object({ version: z.literal(2), subjects: z.record(z.string(), subjectSchema).refine(rows => Object.keys(rows).length <= 602
    && Object.entries(rows).every(([key, row]) => key === (row.class === "index" ? "index" : row.class === "stock" ? `stock:${row.symbols[0]}`
      : row.class === "theme" ? `theme:${row.subject}` : row.symbols[0]) && !["constructor", "prototype", "__proto__"].includes(key))),
  limiter: z.custom<StressWakeState>(validStressWake),
  marks: z.object({ BTC: z.array(markSchema).max(49), index: z.array(markSchema).max(49) }),
  entries: z.array(z.object({ key: z.string().max(200), firstReadAt: time, expiresAt: time, opened: z.boolean() })).max(600),
  vixInverted: z.boolean(), faults: z.array(z.string().max(600)).max(256),
  bookRead: z.object({ failedSince: time.nullable(), woken: z.boolean() }).default({ failedSince: null, woken: false }) });
export type StressState = z.infer<typeof stateSchema>;

export function newStressEpisode(now: number): StressEpisode {
  return { startedAt: now, until: now + 72 * HOUR, switchPrice: null, priceAt: null, high: null, low: null, lowestReported: null,
    bounceArmed: false, flush: null, fired: [], closed: false, fundingSign: null, pendingSign: null, signReadings: 0,
    readings: [], alsoSeen: {}, lastSuccessAt: null, blindQueued: false, lastSignalAt: null, origin: "manual", fenceKeys: [] };
}
export function newStressSubject(subject: string, assetClass: BookStress["class"], symbols: string[]): StressSubject {
  return { subject, class: assetClass, symbols, episode: null, hourly: null, daily: null, dailyAttemptAt: null, snapshot: null, secondary: [], nextSymbols: null, equity: null };
}
export function initialStressState(now: number): StressState {
  const bitcoin = newStressSubject("Bitcoin", "crypto", ["BTC"]); bitcoin.episode = newStressEpisode(now);
  return { version: 2, subjects: { BTC: bitcoin, index: newStressSubject("Index", "index", ["QQQ", "SPY"]) }, limiter: {},
    marks: { BTC: [], index: [] }, entries: [], vixInverted: false, faults: [], bookRead: { failedSince: null, woken: false } };
}
export function parseStressState(text: string): StressState {
  try {
    const raw = JSON.parse(text);
    if (raw?.version !== 1) return stateSchema.parse(raw);
    const old = legacyStateSchema.parse(raw), state = initialStressState(old.episode?.startedAt ?? 0);
    if (old.episode) old.episode.lastSignalAt ??= old.episode.lastSuccessAt ?? old.episode.startedAt;
    Object.assign(state.subjects.BTC!, { episode: old.episode, hourly: old.hourly, snapshot: old.snapshot }); state.limiter = old.limiter;
    return state;
  }
  catch { throw new Error("Invalid saved stress-watch state; retained file was not reset."); }
}
export function readStressState(root: string, now: number): StressState {
  const file = join(root, "stress-watch.json");
  return existsSync(file) ? parseStressState(readFileSync(file, "utf8")) : initialStressState(now);
}
export function writeStressState(root: string, state: StressState): void {
  const file = join(root, "stress-watch.json"), temp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  if (existsSync(file) && JSON.parse(readFileSync(file, "utf8"))?.version === 1) {
    try { copyFileSync(file, join(root, "stress-watch.v1.json"), constants.COPYFILE_EXCL); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  }
  writeFileSync(temp, JSON.stringify(state), { mode: 0o600 }); renameSync(temp, file);
}

const numeric = (v: unknown) => {
  if ((typeof v !== "string" && typeof v !== "number") || typeof v === "string" && !v.trim() || !Number.isFinite(Number(v))) throw new Error("Invalid Hyperliquid number.");
  return Number(v);
};
export function parseStressMeta(body: unknown, now: number, coin = "BTC"): Reading {
  const data = z.tuple([z.object({ universe: z.array(z.object({ name: z.string() })) }), z.array(z.unknown())]).parse(body);
  const indexes = data[0].universe.flatMap((r, i) => r.name === coin ? [i] : []);
  if (indexes.length !== 1 || data[0].universe.length !== data[1].length) throw new Error(`Hyperliquid ${coin} context is missing or ambiguous.`);
  const row = z.object({ markPx: z.unknown(), openInterest: z.unknown(), funding: z.unknown() }).parse(data[1][indexes[0]!]);
  // The main-dex funding field is the hourly fraction; conversion to percent is multiplication by 100.
  return readingSchema.parse({ at: now, price: numeric(row.markPx), openInterest: numeric(row.openInterest), funding: numeric(row.funding) });
}
export function parseStressCandles(body: unknown, interval: "1m" | "1h" | "1d", now: number, coin = "BTC"): Candle[] {
  const duration = interval === "1m" ? MINUTE : interval === "1h" ? HOUR : DAY;
  const rows = z.array(z.object({ s: z.literal(coin), i: z.literal(interval), t: time, T: time,
    o: z.unknown(), c: z.unknown(), h: z.unknown(), l: z.unknown(), v: z.unknown(), n: z.number().int().nonnegative() })).max(interval === "1m" ? 100 : 800).parse(body);
  const candles = rows.map(r => candleSchema.parse({ at: r.t, end: r.T + 1, open: numeric(r.o), close: numeric(r.c), high: numeric(r.h), low: numeric(r.l), volume: numeric(r.v) })).sort((a, b) => a.at - b.at);
  for (let i = 0; i < candles.length; i++) {
    const c = candles[i]!;
    if (c.at % duration || c.end !== c.at + duration || c.at > now || c.low > Math.min(c.open, c.close) || c.high < Math.max(c.open, c.close)
      || i > 0 && c.at - candles[i - 1]!.at !== duration) throw new Error("Invalid or missing Hyperliquid candle.");
  }
  return candles;
}
export function stressMedianHour(candles: Candle[], now: number): number {
  const hours = candles.filter(c => c.end <= now && c.at >= now - 30 * DAY);
  if (hours.length < 719 || hours.at(-1)!.end !== Math.floor(now / HOUR) * HOUR) throw new Error("Thirty days of complete hourly candles are unavailable.");
  const volume = median(hours.map(c => c.volume));
  if (volume === null || volume <= 0) throw new Error("Median hourly volume is unavailable.");
  return volume;
}
export function stressDailyDeviation(closes: number[]): number {
  if (closes.length < 61 || closes.some(p => !Number.isFinite(p) || p <= 0)) throw new Error("Sixty complete daily returns are unavailable.");
  const prices = closes.slice(-61), returns = prices.slice(1).map((price, i) => Math.log(price / prices[i]!));
  const mean = returns.reduce((a, b) => a + b, 0) / returns.length;
  const sigma = Math.sqrt(returns.reduce((sum, r) => sum + (r - mean) ** 2, 0) / (returns.length - 1)) * 100;
  if (!Number.isFinite(sigma) || sigma <= 0) throw new Error("Daily standard deviation is unavailable.");
  return sigma;
}
export function stressThresholds(assetClass: "crypto" | "index", sigma: number, bitcoin = false) {
  return bitcoin ? { step: 3, bounce: 5, speed: 2 } : { step: Math.max(assetClass === "crypto" ? 3 : 0, 1.5 * sigma),
    bounce: Math.max(assetClass === "crypto" ? 5 : 0, 2.5 * sigma), speed: Math.max(assetClass === "crypto" ? 2 : 0, sigma) };
}
export function stressCalm(episode: StressEpisode, candles: Candle[], now: number): boolean {
  if (now - (episode.lastSignalAt ?? episode.startedAt) < 12 * HOUR) return false;
  const hours = candles.filter(c => c.end <= now && c.at >= now - 30 * DAY), recent = hours.slice(-12);
  if (hours.length < 719 || recent.length !== 12 || recent.at(-1)!.end !== Math.floor(now / HOUR) * HOUR
    || recent.some((c, i) => i > 0 && c.at - recent[i - 1]!.at !== HOUR)) return false;
  // Compare percentage ranges, so the baseline remains comparable after a large price move.
  const range = (c: Candle) => (c.high - c.low) / c.open, baseline = median(hours.map(range));
  return baseline !== null && baseline > 0 && recent.every(c => range(c) < 1.5 * baseline);
}
export function stressAutoMove(marks: { at: number; price: number }[], now: number, price: number, sigma: number): number | null {
  const recent = marks.filter(m => m.at <= now && m.at >= now - 4 * HOUR);
  if (recent.length < 12 || now - recent[0]!.at < HOUR) return null;
  const largest = recent.map(m => (price / m.price - 1) * 100).sort((a, b) => Math.abs(b) - Math.abs(a))[0]!;
  return Math.abs(largest) + 1e-10 >= 3 * sigma ? largest : null;
}
const change = (a: number, b: number) => (a / b - 1) * 100;
const pct = (n: number | null) => n === null ? "unavailable" : `${n >= 0 ? "+" : ""}${n.toFixed(1)}%`;
const dollars = (n: number | null) => n === null ? "unavailable" : `$${Math.round(n).toLocaleString("en-US")}`;
const assetPrice = (n: number | null) => n === null ? "unavailable" : "$" + n.toLocaleString("en-US", { maximumSignificantDigits: 6 });
export const stressClock = (at: number) => `${new Date(at).toLocaleString("en-GB", { timeZone: deskTimeZone(), day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", hour12: false })} ${deskZoneName(at)}`;

export function applyStressMinute(episode: StressEpisode, reading: Reading, candles: Candle[], medianHour: number,
  subject: { subject: string; class: "crypto" | "index"; sigma: number; bitcoin?: boolean } = { subject: "Bitcoin", class: "crypto", sigma: 2, bitcoin: true }): { episode: StressEpisode; lines: string[]; quiet: string[]; metrics: { change15m: number; change1h: number; openInterest30m: number | null; volumeMultiple: number } } {
  const e = structuredClone(episode), now = reading.at, lines: string[] = [], quiet: string[] = [];
  const name = subject.bitcoin ? "Bitcoin" : subject.subject, crypto = subject.class === "crypto", thresholds = stressThresholds(subject.class, subject.sigma, subject.bitcoin);
  const priceText = subject.bitcoin ? dollars : assetPrice;
  const complete = candles.filter(c => c.end <= now), hour = complete.slice(-60);
  const baseline = (minutes: number) => complete.findLast(c => c.end <= now - minutes * MINUTE && now - minutes * MINUTE - c.end < MINUTE)?.close;
  const p15 = baseline(15), p60 = baseline(60);
  if (hour.length !== 60 || complete.at(-1)!.end !== Math.floor(now / MINUTE) * MINUTE || p15 === undefined || p60 === undefined) throw new Error("A complete minute-candle hour is unavailable.");
  const oiBase = e.readings.findLast(r => r.at <= now - 30 * MINUTE && now - 30 * MINUTE - r.at < MINUTE);
  const metrics = { change15m: change(reading.price, p15), change1h: change(reading.price, p60),
    openInterest30m: oiBase ? change(reading.openInterest, oiBase.openInterest) : null, volumeMultiple: hour.reduce((sum, c) => sum + c.volume, 0) / medianHour };
  if (Object.values(metrics).some(n => n !== null && !Number.isFinite(n)) || !Number.isFinite(reading.funding * 100)
    || e.switchPrice !== null && !Number.isFinite(change(reading.price, e.switchPrice))) throw new Error("Invalid computed Hyperliquid reading.");
  if (e.switchPrice === null) {
    // An outage at switch-on cannot supply a price. Keep the arming time and label the first successful price separately.
    e.switchPrice = reading.price; e.priceAt = now; e.lowestReported = reading.price;
  }
  const sinceStart = candles.filter(c => c.at >= e.startedAt);
  e.high = Math.max(e.high ?? reading.price, reading.price, ...sinceStart.map(c => c.high));
  e.low = Math.min(e.low ?? reading.price, reading.price, ...sinceStart.map(c => c.low));
  const fired = (kind: string) => { if (!e.fired.includes(kind)) e.fired.push(kind); e.lastSignalAt = now; };
  if (reading.price <= e.lowestReported! * (1 - thresholds.step / 100)) {
    lines.push(`${name} fell ${Math.abs(change(reading.price, e.lowestReported!)).toFixed(1)}% below the lowest price already reported, to ${priceText(reading.price)}.`);
    e.lowestReported = reading.price; e.bounceArmed = true; fired("price steps");
  } else if (e.bounceArmed && reading.price >= e.low * (1 + thresholds.bounce / 100)) {
    // A bounce calls for no decision: it still counts as a signal, but its line goes only to the quiet log.
    quiet.push(`${name} bounced ${subject.bitcoin ? "5" : thresholds.bounce.toFixed(1)}% from the episode low of ${priceText(e.low)}, to ${priceText(reading.price)}.`);
    e.bounceArmed = false; fired("bounce");
  }
  if (crypto && metrics.volumeMultiple >= 8 && metrics.openInterest30m !== null && metrics.openInterest30m <= -5 && reading.funding < 0 && (!e.flush || now - e.flush.at >= HOUR)) {
    e.flush = { at: now, high: Math.max(...hour.map(c => c.high)), reclaimed: false };
    lines.push(`${name}'s last hour traded ${metrics.volumeMultiple.toFixed(1)} times the median hour, with open interest down ${Math.abs(metrics.openInterest30m).toFixed(1)}% in 30 minutes and negative funding. That hour's high was ${priceText(e.flush.high)}.`);
    fired("heavy selling and falling open interest");
  }
  if (crypto && e.flush && !e.flush.reclaimed && reading.price > e.flush.high) {
    lines.push(`${name} is back above the heavy-selling hour's high of ${priceText(e.flush.high)}, at ${priceText(reading.price)}.`);
    e.flush.reclaimed = true; fired("reclaim");
  }
  if (Math.abs(metrics.change15m) >= thresholds.speed) { e.alsoSeen.speed = `${name} moved ${pct(metrics.change15m)} in 15 minutes (${stressClock(now)}).`; fired("15-minute speed"); }
  if (crypto && metrics.openInterest30m !== null && Math.abs(metrics.openInterest30m) >= 5) { e.alsoSeen.positioning = `Open interest moved ${pct(metrics.openInterest30m)} in 30 minutes (${stressClock(now)}).`; fired("open interest change"); }
  const sign = Math.sign(reading.funding), previous = e.readings.at(-1);
  if (crypto && e.fundingSign === null && sign !== 0) e.fundingSign = sign;
  if (crypto && sign !== 0 && sign !== e.fundingSign) {
    // Two distinct consecutive minute readings, never two retries of the same minute.
    if (!previous || Math.floor(previous.at / MINUTE) !== Math.floor(now / MINUTE)) {
      e.signReadings = e.pendingSign === sign && previous && now - previous.at < 2 * MINUTE ? Math.min(2, e.signReadings + 1) : 1;
      e.pendingSign = sign;
      if (e.signReadings === 2) { e.alsoSeen.funding = `Funding changed to ${sign < 0 ? "negative" : "positive"} for two readings (${stressClock(now)}).`; e.fundingSign = sign; fired("funding sign change"); }
    }
  } else { e.pendingSign = null; e.signReadings = 0; }
  e.readings = [...e.readings.filter(r => r.at >= now - 61 * MINUTE && Math.floor(r.at / MINUTE) !== Math.floor(now / MINUTE)), reading].slice(-65);
  e.lastSuccessAt = now; e.blindQueued = false;
  // Lines can wait in the limiter for up to an hour, so each carries the minute it was seen.
  return { episode: e, lines: lines.map(line => `${stressClock(now)}: ${line}`), quiet: quiet.map(line => `${stressClock(now)}: ${line}`), metrics };
}

export function readOldCoinProgress(root: string): StressSnapshot["oldCoins"] {
  try {
    const s = z.object({ lastHeight: z.number().int().nonnegative().nullable(), lastSuccessAt: z.iso.datetime().nullable() }).parse(JSON.parse(readFileSync(join(root, "old-coin-watch.json"), "utf8")));
    return { lastHeight: s.lastHeight, lastSuccessAt: s.lastSuccessAt === null ? null : Date.parse(s.lastSuccessAt) };
  } catch { return { lastHeight: null, lastSuccessAt: null }; }
}
export function readKeyRecoveryTalk(root: string, now: number): StressSnapshot["keyRecoveryTalk"] {
  try {
    // Read only the saved projection; importing the collector here would create a cycle through stressClock.
    const saved = z.object({ version: z.literal(1), quiet: z.array(quietTalkSchema).max(50).default([]) })
      .parse(JSON.parse(readFileSync(join(root, "key-recovery-watch.json"), "utf8")));
    const recent = saved.quiet.filter(e => e.time >= now - DAY && e.time <= now).sort((a, b) => a.time - b.time);
    return { count: recent.length, newest: recent.at(-1) ?? null };
  } catch { return { count: 0, newest: null }; }
}
export function formatStressSnapshot(s: Omit<StressSnapshot, "text">): string {
  const flow = s.exchangeFlow, d = flow.day;
  const flowText = flow.available && d ? `${d.date}: net ${Math.round(Math.abs(d.net)).toLocaleString("en-US")} BTC ${d.net >= 0 ? "onto" : "off"} exchanges; ${d.netMultiple === null ? "multiple unavailable" : `${Math.abs(d.netMultiple).toFixed(1)} times the previous 60-day median absolute net day`}; reserve ${Math.round(d.reserve).toLocaleString("en-US")} BTC (${d.source}).`
    : `unavailable${flow.lastDate ? `; last date ${flow.lastDate}` : ""}.`;
  return [`Snapshot at ${stressClock(s.at)}${s.readingAt !== s.at ? `; market reading ${s.readingAt === null ? "unavailable" : stressClock(s.readingAt)}` : ""}.`,
    `Bitcoin ${dollars(s.price)}; 15 minutes ${pct(s.change15m)}; 1 hour ${pct(s.change1h)}; since switch-on ${pct(s.changeSinceStart)} (${s.startedAt === null ? "unavailable" : stressClock(s.startedAt)}, ${dollars(s.switchPrice)}${s.switchPriceAt !== null && s.switchPriceAt !== s.startedAt ? `; first price available ${stressClock(s.switchPriceAt)}` : ""}).`,
    `Open interest over 30 minutes ${pct(s.openInterest30m)}; funding ${s.fundingHourlyPct === null ? "unavailable" : `${s.fundingHourlyPct.toFixed(4)}% an hour`}; last hour's volume ${s.volumeMultiple === null ? "unavailable" : `${s.volumeMultiple.toFixed(1)} times the median hour`}; episode low ${dollars(s.episodeLow)}.`,
    `Old-coin watch: last block ${s.oldCoins.lastHeight ?? "unavailable"}; scanned through its tip at ${s.oldCoins.lastSuccessAt === null ? "unavailable" : stressClock(s.oldCoins.lastSuccessAt)}.`,
    `Key-recovery talk, last 24 hours (lead not woken): ${s.keyRecoveryTalk.newest ? `${s.keyRecoveryTalk.count} items; newest: ${s.keyRecoveryTalk.newest.source}: ${s.keyRecoveryTalk.newest.title} (${s.keyRecoveryTalk.newest.term}) ${s.keyRecoveryTalk.newest.link}` : "none"}`,
    ...s.crowdPanic.map(p => formatPanic(p, s.at)),
    formatBtcHolders(s.holders), `Exchange flow: ${flowText}`, ...s.bigHolders, `Armed until ${s.armedUntil === null ? "unavailable" : stressClock(s.armedUntil)}${s.armed ? "." : " (inactive)."}`].join("\n");
}

export type StressOptions = { root: string; now: () => number; signal: AbortSignal; dryRun?: boolean; arm?: "BTC"; bookRoot?: string;
  load?: () => StressState; save?: (s: StressState) => void; info?: (body: StressInfoRequest, signal: AbortSignal) => Promise<unknown>;
  book?: () => ReturnType<typeof loadStressForWatch>; history?: typeof historyBars; vix?: () => ReturnType<typeof vixCurveWatchView>;
  flow?: () => Promise<ExchangeFlowView>; holders?: () => Promise<HoldersView>;
  stockBars?: typeof fetchYahooBars; monthBars?: typeof fetchYahooMonth; spark?: typeof fetchYahooSpark; fundQuote?: typeof fetchYahooLevel;
  halts?: typeof fetchEquityHalts; company?: typeof companyFor; filings?: typeof companyFilings; breadth?: typeof readBreadthWatch;
  oldCoins?: () => StressSnapshot["oldCoins"]; keyRecoveryTalk?: () => StressSnapshot["keyRecoveryTalk"];
  lead?: (text: string, signal: AbortSignal, subjects?: string[]) => Promise<"accepted" | "failed" | "uncertain"> };
type Metrics = ReturnType<typeof applyStressMinute>["metrics"];
const live = (e: StressEpisode | null, now: number): e is StressEpisode => !!e && !e.closed && now < e.until;
const usableDaily = (daily: StressSubject["daily"], now: number): daily is NonNullable<StressSubject["daily"]> =>
  daily !== null && daily.at <= now && now - daily.at <= 7 * DAY;
const entryKey = (entry: BookStress) => JSON.stringify([bookStressKey(entry), entry.until]);
function endStress(subject: StressSubject, key: string, why: string, now: number): string {
  const e = subject.episode!;
  e.closed = true;
  const priceText = key === "BTC" ? dollars : assetPrice;
  const renewal = key === "BTC" ? "Renew with " + RENEW_STRESS_COMMAND + "."
    : e.origin === "fence" ? "Edit the stress entry's until to renew." : "";
  const automatic = key === "BTC" || key === "index" ? " It also comes back by itself on a move of at least 3 daily standard deviations within 4 hours."
    + (key === "index" ? " A new saved VIX inversion can also switch it on." : "") : "";
  return subject.subject + " stress watch ended: episode high " + priceText(e.high) + ", low " + priceText(e.low)
    + "; seen: " + (e.fired.length ? e.fired.join(", ") : "no signals") + ". "
    + "Ended " + why + " at " + stressClock(now) + ". " + renewal + automatic;
}
function stressPrice(body: unknown, now: number, coin: string, crypto: boolean): Reading {
  if (crypto) return parseStressMeta(body, now, coin);
  const data = z.tuple([z.object({ universe: z.array(z.object({ name: z.string() })) }), z.array(z.unknown())]).parse(body);
  const indexes = data[0].universe.flatMap((row, i) => row.name === coin ? [i] : []);
  if (indexes.length !== 1 || data[0].universe.length !== data[1].length) throw new Error("Missing index context.");
  const row = z.object({ markPx: z.unknown() }).parse(data[1][indexes[0]!]);
  return readingSchema.parse({ at: now, price: numeric(row.markPx), openInterest: 1, funding: 0 });
}
function genericStressSnapshot(subject: StressSubject, s: Omit<StressSnapshot, "text">): string {
  const secondary = subject.secondary.map(r => r.symbol + " proxy " + assetPrice(r.price) + " at " + stressClock(r.at)).join("; ");
  return ["Snapshot at " + stressClock(s.at) + "; market reading " + (s.readingAt === null ? "unavailable" : stressClock(s.readingAt)) + ".",
    subject.subject + " " + assetPrice(s.price) + " (Hyperliquid perpetual price, not an exchange quote); 15 minutes " + pct(s.change15m)
      + "; 1 hour " + pct(s.change1h) + "; since switch-on " + pct(s.changeSinceStart) + ".",
    "Episode high " + assetPrice(s.episodeHigh) + ", low " + assetPrice(s.episodeLow) + ".",
    ...(subject.class === "crypto" ? ["Open interest over 30 minutes " + pct(s.openInterest30m) + "; funding "
      + (s.fundingHourlyPct === null ? "unavailable" : s.fundingHourlyPct.toFixed(4) + "% an hour") + "; last hour's volume "
      + (s.volumeMultiple === null ? "unavailable" : s.volumeMultiple.toFixed(1) + " times the median hour") + "."] : []),
    ...(secondary ? [secondary + "; snapshot only."] : []),
    "Armed until " + (s.armedUntil === null ? "unavailable" : stressClock(s.armedUntil)) + (s.armed ? "." : " (inactive).")].join("\n");
}
function sampleDeviation(returns: number[]): number {
  if (returns.length !== 60) throw new Error("Sixty aligned daily returns are unavailable.");
  const mean = returns.reduce((a, b) => a + b, 0) / returns.length;
  const sigma = Math.sqrt(returns.reduce((sum, r) => sum + (r - mean) ** 2, 0) / 59) * 100;
  if (!Number.isFinite(sigma) || sigma <= 0) throw new Error("Daily deviation is unavailable.");
  return sigma;
}
function equityDaily(subject: StressSubject, options: StressOptions, now: number) {
  const memory = subject.equity!, through = settledUSSessionDate(new Date(now).toISOString());
  if (subject.dailyAttemptAt !== null && Math.floor(subject.dailyAttemptAt / DAY) === Math.floor(now / DAY)) return;
  subject.dailyAttemptAt = now;
  try {
    const series: { symbol: string; sigma: number; rows: ReturnType<typeof historyBars> }[] = [];
    const excluded: string[] = [];
    for (const symbol of subject.class === "stock" ? subject.symbols.slice(0, 1) : subject.symbols) {
      try {
        const rows = (options.history ?? historyBars)(symbol).filter(b => b.complete !== false && b.date <= through).slice(-61);
        if (rows.at(-1)?.date !== through) throw new Error("Stale bars.");
        series.push({ symbol, sigma: stressDailyDeviation(rows.map(b => b.close)), rows });
      } catch { excluded.push(symbol); }
    }
    memory.excluded = excluded;
    if (series.length < (subject.class === "stock" ? 1 : 3)) { memory.members = []; subject.daily = null; return; }
    const dates = series[0]!.rows.map(b => b.date);
    if (series.some(s => s.rows.length !== 61 || s.rows.some((r, i) => r.date !== dates[i]))) throw new Error("Daily returns do not align.");
    const returns = Array.from({ length: 60 }, (_, i) => series.reduce((sum, s) => sum + Math.log(s.rows[i + 1]!.close / s.rows[i]!.close), 0) / series.length);
    subject.daily = { at: now, sigma: subject.class === "stock" ? series[0]!.sigma : sampleDeviation(returns) };
    memory.members = series.map(s => ({ symbol: s.symbol, sigma: s.sigma, reference: memory.members.find(m => m.symbol === s.symbol)?.reference ?? null,
      quote: memory.members.find(m => m.symbol === s.symbol)?.quote ?? null }));
  } catch { /* A saved deviation has the same seven-day limit as the minute subjects. */ }
}

/** Equity work owns copies and an absolute run deadline. Late readers cannot touch the minute state. */
async function readStressEquities(state: StressState, options: StressOptions, now: number, runStartedAt: number) {
  const subjects = structuredClone(Object.fromEntries(Object.entries(state.subjects).filter(([, s]) =>
    live(s.episode, now) && (s.class === "stock" || s.class === "theme" || s.class === "index"))));
  const stop = new AbortController(), signal = AbortSignal.any([options.signal, stop.signal]);
  const timer = setTimeout(() => stop.abort(), Math.max(0, runStartedAt + 35_000 - Date.now()));
  const lines: { key: string; lines: string[]; quiet?: string[] }[] = [], errors: string[] = [], faults: { id: string; message: string }[] = [];
  const bounded = async <T>(work: () => Promise<T>): Promise<T> => {
    signal.throwIfAborted();
    let abort!: () => void;
    const cancelled = new Promise<never>((_, reject) => { abort = () => reject(new Error("Equity read deadline.")); signal.addEventListener("abort", abort, { once: true }); });
    try { const result = await Promise.race([Promise.resolve().then(work), cancelled]); signal.throwIfAborted(); return result; }
    finally { signal.removeEventListener("abort", abort); }
  };
  const policy = { deadline: runStartedAt + 35_000 };
  const month = new Map<string, YahooBars>(), stock = new Map<string, YahooBars>();
  type Job = { at: number; run: () => Promise<void> };
  const jobs: Job[] = [], pooled = new Map<string, number>(), funds = new Map<string, { at: number; subjects: StressSubject[] }>();
  const due = (at: number | null) => at === null || now - at >= 4 * MINUTE;
  const activeStocks: [string, StressSubject][] = [];
  for (const [key, s] of Object.entries(subjects)) {
    s.equity ??= newEquityMemory(); const m = s.equity;
    if (s.class === "index") {
      if (levelSession(now).phase !== "regular") { m.vixReadings = 0; m.vixReadAt = null; continue; }
      if (!due(m.extraReadAt)) continue;
      for (const symbol of ["^VIX", "^VIX3M", "HYG", "LQD"]) {
        const old = m.extras.find(q => q.symbol === symbol)?.quote;
        if (due(old?.readAt ?? null)) pooled.set(symbol, Math.min(pooled.get(symbol) ?? Infinity, old?.readAt ?? s.episode!.startedAt));
      }
      continue;
    }
    equityDaily(s, options, now);
    for (const symbol of m.excluded) faults.push({ id: `member:${key}:${symbol}`, message: `${s.subject}: ${symbol} has no usable 60-day deviation and is left out.` });
    if (!usableDaily(s.daily, now) || s.class === "theme" && m.members.length < 3) {
      m.dueSince = null; m.pending = null;
      faults.push({ id: `sigma:${key}`, message: `${s.subject}: no usable daily deviation; this subject is not watched.` }); continue;
    }
    if (equityResting(s.class as "stock" | "theme", now)) { m.dueSince = null; continue; }
    m.dueSince ??= now;
    if (s.class === "stock") {
      activeStocks.push([key, s]);
      const savedMonth = readYahooVolumeMonth(options.root, s.symbols[0]!);
      if (savedMonth) month.set(key, savedMonth);
      if (due(s.episode!.lastSuccessAt)) jobs.push({ at: s.episode!.lastSuccessAt ?? s.episode!.startedAt, run: async () => {
        let received = false;
        try {
          const bars = await bounded(() => (options.stockBars ?? fetchYahooBars)(s.symbols[0]!, signal, policy));
          if (bars) { stock.set(key, bars); received = true; }
        } finally { if (!received) s.equity!.pending = null; }
      } });
      const fund = s.symbols[1] ?? "QQQ";
      if (due(m.fund?.quote.readAt ?? null)) {
        const group = funds.get(fund) ?? { at: m.fund?.quote.readAt ?? s.episode!.startedAt, subjects: [] };
        group.at = Math.min(group.at, m.fund?.quote.readAt ?? s.episode!.startedAt); group.subjects.push(s); funds.set(fund, group);
      }
      if (m.monthAt === null || levelSession(m.monthAt).date !== levelSession(now).date) jobs.push({ at: m.monthAt ?? s.episode!.startedAt, run: async () => {
        const bars = await bounded(() => (options.monthBars ?? fetchYahooMonth)(s.symbols[0]!, signal, policy));
        if (bars) { month.set(key, bars); if (!options.dryRun) writeYahooVolumeMonth(options.root, bars); s.equity!.monthAt = now; }
      } });
    } else if (due(s.episode!.lastSuccessAt)) {
      for (const member of m.members) if (due(member.quote?.readAt ?? null)) pooled.set(member.symbol,
        Math.min(pooled.get(member.symbol) ?? Infinity, member.quote?.readAt ?? s.episode!.startedAt));
      if (due(m.fund?.quote.readAt ?? null)) pooled.set("QQQ", Math.min(pooled.get("QQQ") ?? Infinity, m.fund?.quote.readAt ?? s.episode!.startedAt));
    }
  }
  for (const [symbol, group] of funds) jobs.push({ at: group.at, run: async () => {
    const quote = await bounded(() => (options.fundQuote ?? fetchYahooLevel)(symbol, now, signal, () => now, undefined, policy));
    if (quote?.previous) for (const s of group.subjects) s.equity!.fund = { symbol, quote: { price: quote.price, previous: quote.previous, at: quote.at, readAt: now } };
  } });
  const orderedSymbols = [...pooled].sort((a, b) => a[1] - b[1]).map(([symbol]) => symbol);
  for (const symbols of yahooSymbolBatches(orderedSymbols)) jobs.push({ at: Math.min(...symbols.map(s => pooled.get(s)!)), run: async () => {
    const result = await bounded(() => (options.spark ?? fetchYahooSpark)(symbols, signal, policy));
    if (!result) return;
    for (const s of Object.values(subjects)) {
      const m = s.equity!;
      if (s.class === "theme") {
        for (const member of m.members) if (result[member.symbol]) member.quote = sparkQuote(result[member.symbol]!, now);
        if (result.QQQ) m.fund = { symbol: "QQQ", quote: sparkQuote(result.QQQ, now) };
      } else if (s.class === "index") for (const symbol of symbols.filter(s => ["^VIX", "^VIX3M", "HYG", "LQD"].includes(s))) {
        const row = { symbol, quote: sparkQuote(result[symbol]!, now) };
        m.extras = [...m.extras.filter(r => r.symbol !== symbol), row].slice(-4);
      }
    }
  } });
  const yahoo = async () => {
    for (const job of jobs.sort((a, b) => a.at - b.at).slice(0, 3)) {
      if (signal.aborted) break;
      try { await job.run(); } catch { errors.push("An equity price or volume read failed; the previous reading was retained."); }
    }
    for (const [key, s] of Object.entries(subjects)) {
      const m = s.equity!;
      if (s.class === "index") {
        if (levelSession(now).phase === "regular" && m.extras.length === 4 && m.extras.every(r => !due(r.quote.readAt))) m.extraReadAt = now;
        continue;
      }
      if (equityResting(s.class as "stock" | "theme", now) || !usableDaily(s.daily, now) || !due(s.episode!.lastSuccessAt)) continue;
      try {
        const bars = stock.get(key);
        const result = s.class === "stock" ? bars && applyStockRead(s.episode!, m, s.subject, s.symbols[0]!, s.symbols[1] ?? "QQQ", bars, s.daily.sigma, now,
          month.has(key) ? sameTimeVolume(bars.bars, month.get(key)!.bars, now) : null)
          : applyThemeRead(s.episode!, m, s.subject, s.daily.sigma, now);
        if (result) { s.episode = result.episode; s.equity = result.memory; s.equity.dueSince = now; lines.push({ key, lines: result.lines, quiet: result.quiet }); }
      } catch { if (s.class === "stock") s.equity!.pending = null; errors.push(s.subject + ": no current equity reading; the previous reading was retained."); }
    }
  };
  const halts = async () => {
    const dueStocks = activeStocks.filter(([, s]) => s.equity!.haltAttemptAt === null || now - s.equity!.haltAttemptAt! >= MINUTE);
    if (!dueStocks.length) return;
    for (const [, s] of dueStocks) s.equity!.haltAttemptAt = now;
    try {
      const result = await bounded(() => (options.halts ?? fetchEquityHalts)(signal, policy));
      for (const [key, s] of dueStocks) { const applied = applyEquityHalts(s.episode!, s.equity!, s.symbols[0]!, result, now);
        s.episode = applied.episode; s.equity = applied.memory; lines.push({ key, lines: applied.lines }); }
    } catch { errors.push("The trading-halt feed could not be read."); }
  };
  const filings = async () => {
    const session = levelSession(now), weekday = new Date(`${session.date}T12:00:00Z`).getUTCDay();
    if (!weekday || weekday === 6 || session.minute < 360 || session.minute >= 1320) return;
    await Promise.all(Object.entries(subjects).filter(([, s]) => s.class === "stock").map(async ([key, s]) => {
      const m = s.equity!;
      if (m.filer?.cik === null || m.filingAttemptAt !== null && now - m.filingAttemptAt < MINUTE) return;
      m.filingAttemptAt = now;
      try {
        if (!m.filer) {
          const company = await bounded(() => (options.company ?? companyFor)(s.symbols[0]!));
          s.equity!.filer = { cik: company?.cik ?? null };
        }
        const cik = s.equity!.filer?.cik;
        if (!cik) return;
        const rows = await bounded(() => (options.filings ?? companyFilings)(cik, session.date, ["8-K", "6-K"], true, { signal, deadline: runStartedAt + 35_000, publicIdentityOnly: true }));
        const applied = applyEquityFilings(s.episode!, s.equity!, s.symbols[0]!, rows, now);
        s.episode = applied.episode; s.equity = applied.memory; lines.push({ key, lines: applied.lines });
      } catch { errors.push(s.subject + ": new filings could not be read."); }
    }));
  };
  try { await Promise.allSettled([yahoo(), halts(), filings()]); }
  finally { clearTimeout(timer); }
  return { subjects, lines, errors, faults };
}
export async function runStressWatch(options: StressOptions): Promise<{ snapshot: StressSnapshot; snapshots: Record<string, StressSnapshot>; lines: string[]; quiet: string[]; wouldSend: string[]; errors: string[]; delivery?: string }> {
  const runStartedAt = Date.now(), now = options.now(), state = structuredClone((options.load ?? (() => readStressState(options.root, now)))());
  state.subjects.BTC ??= newStressSubject("Bitcoin", "crypto", ["BTC"]);
  state.subjects.index ??= newStressSubject("Index", "index", ["QQQ", "SPY"]);
  const save = () => { if (!options.dryRun) (options.save ?? (s => writeStressState(options.root, s)))(state); };
  const lines: string[] = [], quiet: string[] = [], errors: string[] = [], info = options.info ?? hyperliquidStressInfo;
  // Validate the agreements source before any episode change, auto-arming, fetch or delivery.
  let book: ReturnType<typeof loadStressForWatch>;
  try { book = (options.book ?? (() => loadStressForWatch(undefined, options.root)))(); }
  catch (err) {
    book = { stress: [], errors: [{ path: ".", block: 0, message: err instanceof Error && err.message ? err.message : "Agreements store unavailable." }] };
  }
  const storeErrors = book.errors.filter(error => error.block === 0);
  if (storeErrors.length > 0) {
    const failErrors = [...new Set(storeErrors.map(error => `Stress agreements ${error.path}: ${error.message}`))];
    const retainedSnapshots: Record<string, StressSnapshot> = {};
    for (const [key, subject] of Object.entries(state.subjects)) {
      if (subject.snapshot) retainedSnapshots[key] = subject.snapshot;
    }
    const btc = state.subjects.BTC!;
    const snapshot: StressSnapshot = retainedSnapshots.BTC ?? {
      at: now, readingAt: null, price: null, change15m: null, change1h: null, changeSinceStart: null,
      startedAt: btc.episode?.startedAt ?? null, switchPrice: btc.episode?.switchPrice ?? null, switchPriceAt: btc.episode?.priceAt ?? null,
      openInterest30m: null, fundingHourlyPct: null, volumeMultiple: null,
      episodeLow: btc.episode?.low ?? null, episodeHigh: btc.episode?.high ?? null,
      armedUntil: btc.episode?.until ?? null, armed: live(btc.episode, now),
      oldCoins: { lastHeight: null, lastSuccessAt: null },
      keyRecoveryTalk: { count: 0, newest: null },
      crowdPanic: [], bigHolders: [], holders: emptyHoldersView(),
      exchangeFlow: { available: false, lastDate: null, day: null },
      alsoSeen: Object.values(btc.episode?.alsoSeen ?? {}),
      text: failErrors[0]!,
    };
    return { snapshot, snapshots: retainedSnapshots, lines: [], quiet: [], wouldSend: [], errors: failErrors };
  }
  const standingFaults = new Set<string>();
  const queue = (key: string, fresh: string[]) => { lines.push(...fresh); state.limiter = queueStressWake(state.limiter, key, fresh); };
  const fault = (id: string, message: string) => {
    id = id.slice(0, 600);
    errors.push(message);
    standingFaults.add(id);
    if (!state.faults.includes(id)) {
      state.faults = [...state.faults, id.slice(0, 600)].slice(-256);
      queue("watcher", [stressClock(now) + ": " + message]);
    }
  };
  const close = (key: string, subject: StressSubject, why: string) => queue(key, [endStress(subject, key, why, now)]);
  for (const [key, subject] of Object.entries(state.subjects)) {
    if (subject.episode && !subject.episode.closed && now >= subject.episode.until) close(key, subject, "at its until time");
  }
  if (options.arm) {
    const btc = state.subjects.BTC!, old = btc.episode, alsoSeen = old?.alsoSeen ?? {};
    if (!live(old, now)) { btc.episode = newStressEpisode(now); btc.episode.alsoSeen = alsoSeen; }
    else old.until = now + 72 * HOUR;
  }
  for (const error of book.errors) {
    const message = "Stress agreements " + error.path + ": " + error.message;
    fault("book:" + error.path + ":" + error.block + ":" + error.message, message);
  }
  state.bookRead = { failedSince: null, woken: false };
  state.entries = state.entries.filter(entry => entry.expiresAt > now);
  const currentEntries = new Set(book.stress.map(entryKey));
  const capacity = () => Object.values(state.subjects).filter(s => live(s.episode, now)).length < 6;
  for (const entry of book.stress) {
    const key = bookStressKey(entry), id = entryKey(entry), expiresAt = Date.parse(entry.until);
    if (expiresAt <= now) continue;
    const current = state.subjects[key];
    if (key === "index" && current && live(current.episode, now) && current.symbols[0] !== entry.symbols[0])
      fault("index-order:" + current.symbols[0] + ":" + entry.symbols[0], "The live index episode still judges " + current.symbols[0]
        + "; the Book's new symbol order, starting with " + entry.symbols[0] + ", applies from the next episode.");
    const changedEquity = current && live(current.episode, now) && (entry.class === "stock" || entry.class === "theme")
      && (current.symbols.length !== entry.symbols.length || current.symbols.some(symbol => !entry.symbols.includes(symbol)));
    if (changedEquity) close(key, current, "because its stress symbols changed");
    let receipt = state.entries.find(e => e.key === id);
    if (!receipt) {
      if (state.entries.length >= 600) { fault("entry-capacity", "Stress entries refused: the saved entry limit is full."); continue; }
      receipt = { key: id, firstReadAt: now, expiresAt, opened: false }; state.entries.push(receipt);
    }
    if (changedEquity) { receipt.firstReadAt = now; receipt.opened = false; }
    if (receipt.opened && !changedEquity) continue;
    const until = Math.min(expiresAt, receipt.firstReadAt + 72 * HOUR);
    if (until <= now) { receipt.opened = true; continue; }
    if (!live(state.subjects[key]?.episode ?? null, now) && !capacity()) { fault("capacity:" + id, "Stress entry " + entry.subject + " refused: six subjects are already active."); continue; }
    const subject = state.subjects[key] ??= newStressSubject(entry.subject, entry.class, entry.symbols);
    if (live(subject.episode, now)) {
      subject.episode.until = Math.max(subject.episode.until, until);
      if (key === "index") subject.nextSymbols = entry.symbols[0] === subject.symbols[0] ? null : entry.symbols;
      if (subject.episode.origin === "fence") subject.episode.fenceKeys = [...subject.episode.fenceKeys.filter(k => currentEntries.has(k)), id].slice(-100);
    } else {
      const primaryChanged = subject.class !== entry.class || subject.symbols[0] !== entry.symbols[0];
      subject.subject = key === "BTC" ? "Bitcoin" : entry.subject; subject.class = entry.class; subject.symbols = entry.symbols;
      subject.episode = { ...newStressEpisode(now), until, origin: "fence", fenceKeys: [id] };
      if (entry.class === "stock" || entry.class === "theme") { subject.equity = newEquityMemory(); subject.daily = null; subject.dailyAttemptAt = null; }
      if (entry.class === "index") subject.equity = null;
      queue(key, [stressClock(now) + ": " + subject.subject + " stress watch armed until " + stressClock(until) + ". " + entry.note]);
      // A changed primary index uses that fund's daily returns, never the previous primary's baseline.
      if (primaryChanged) {
        subject.daily = null; subject.dailyAttemptAt = null; subject.hourly = null;
        if (key === "index") state.marks.index = [];
      }
      subject.secondary = [];
      subject.nextSymbols = null;
    }
    receipt.opened = true;
  }
  if (!book.errors.length) for (const [key, subject] of Object.entries(state.subjects)) {
    if (live(subject.episode, now) && subject.episode.origin === "fence" && !subject.episode.fenceKeys.some(k => currentEntries.has(k)))
      close(key, subject, "because its stress entry was removed");
  }
  const index = state.subjects.index!;
  if (!live(index.episode, now) && index.nextSymbols) {
    // The old closing line is already queued. Start collecting the next primary without mixing contracts.
    index.symbols = index.nextSymbols; index.nextSymbols = null; index.episode = null; index.snapshot = null;
    index.daily = null; index.dailyAttemptAt = null; index.hourly = null; index.secondary = []; state.marks.index = [];
  }
  // Retain closed subjects only while they have a queued closing message. The entry receipts prevent reopening.
  for (const [key, subject] of Object.entries(state.subjects)) if (key !== "BTC" && key !== "index" && !live(subject.episode, now)
    && !state.limiter[key]?.queued.length) delete state.subjects[key];
  for (const [key, budget] of Object.entries(state.limiter)) if (!state.subjects[key] && key !== "watcher" && !budget.queued.length
    && budget.sent.every(at => at <= now - HOUR)) delete state.limiter[key];
  save();
  const flowPromise = (options.flow ?? (() => refreshExchangeFlow({ root: options.root, now, signal: options.signal, dryRun: options.dryRun })))();
  const holdersPromise = (options.holders ?? (() => refreshBtcHolders({ root: options.root, now, signal: options.signal, dryRun: options.dryRun })))();
  const listsPromise = Promise.allSettled([info({ type: "metaAndAssetCtxs" }, options.signal), info({ type: "metaAndAssetCtxs", dex: "xyz" }, options.signal)]);
  let vix: ReturnType<typeof vixCurveWatchView> = { unavailable: "Saved VIX curve unavailable." };
  try { vix = (options.vix ?? vixCurveWatchView)(); } catch { /* Missing saved curve is not a network request. */ }
  const inversion = !("unavailable" in vix) && vix.state === "inverted", newInversion = inversion && !state.vixInverted;
  if (!("unavailable" in vix)) state.vixInverted = inversion;
  const equityWork = readStressEquities(state, options, now, runStartedAt).catch(() => ({ subjects: {} as Record<string, StressSubject>, lines: [], faults: [],
    errors: ["Equity reads failed; the minute subjects were retained."] }));
  const lists = await listsPromise, readings = new Map<string, Reading>(), metrics = new Map<string, Metrics>();
  const coinFor = (subject: StressSubject) => subject.class === "crypto" ? subject.symbols[0]! : stressIndexCoin(subject.symbols[0]!);
  const readPrice = (subject: StressSubject, symbol = subject.symbols[0]!) => {
    const list = lists[subject.class === "crypto" ? 0 : 1]!;
    if (list.status === "rejected") throw new Error("Hyperliquid price list failed.");
    return stressPrice(list.value, now, subject.class === "crypto" ? symbol : stressIndexCoin(symbol), subject.class === "crypto");
  };
  await Promise.all(Object.entries(state.subjects).map(async ([key, subject]) => {
    if (subject.class === "stock" || subject.class === "theme") return;
    if (key !== "BTC" && key !== "index" && !live(subject.episode, now)) return;
    try {
      const reading = readPrice(subject); readings.set(key, reading);
      subject.secondary = subject.symbols.slice(1).flatMap(symbol => {
        try { const r = readPrice(subject, symbol); return [{ symbol, price: r.price, at: r.at }]; }
        catch { errors.push(subject.subject + ": the secondary Hyperliquid price is unavailable."); return []; }
      });
    } catch { errors.push(subject.subject + ": the Hyperliquid price cannot be read."); }
    if (subject.dailyAttemptAt === null || Math.floor(subject.dailyAttemptAt / DAY) !== Math.floor(now / DAY)) {
      subject.dailyAttemptAt = now;
      try {
        let closes: number[];
        if (subject.class === "crypto") {
          const coin = coinFor(subject), rows = parseStressCandles(await info({ type: "candleSnapshot",
            req: { coin, interval: "1d", startTime: Math.floor(now / DAY) * DAY - 61 * DAY, endTime: now } }, options.signal), "1d", now, coin).filter(c => c.end <= now);
          if (rows.at(-1)?.end !== Math.floor(now / DAY) * DAY) throw new Error("Stale daily candles.");
          closes = rows.map(c => c.close);
        } else {
          const through = settledUSSessionDate(new Date(now).toISOString());
          const rows = (options.history ?? historyBars)(subject.symbols[0]!).filter(b => b.complete !== false && b.date <= through);
          if (rows.at(-1)?.date !== through) throw new Error("Stale saved index bars.");
          closes = rows.map(b => b.close);
        }
        subject.daily = { at: now, sigma: stressDailyDeviation(closes) };
      } catch { /* The saved daily value is usable for at most seven days. */ }
    }
    if (!usableDaily(subject.daily, now))
      fault("sigma:" + key, subject.subject + ": no daily standard deviation from the last seven days; this subject is not watched.");
    if ((key === "BTC" || key === "index") && readings.has(key)) {
      const price = readings.get(key)!.price;
      const marks = state.marks[key].filter(m => m.at >= now - 4 * HOUR && m.at <= now);
      const move = usableDaily(subject.daily, now) ? stressAutoMove(marks, now, price, subject.daily.sigma) : null;
      if (!live(subject.episode, now) && usableDaily(subject.daily, now) && (move !== null || key === "index" && newInversion)) {
        if (capacity()) {
          subject.episode = { ...newStressEpisode(now), origin: "auto" };
          if (key === "index") subject.equity = null;
          const reason = move === null ? "The saved VIX curve turned inverted. " + (!("unavailable" in vix) ? vix.line : "")
            + " The price's 3-deviation line is " + (3 * subject.daily.sigma).toFixed(2) + "%" : subject.subject + " moved " + pct(move)
            + " within 4 hours, against its 3-deviation line of " + (3 * subject.daily.sigma).toFixed(2) + "%";
          queue(key, [stressClock(now) + ": " + reason + "; " + subject.subject + " stress watch armed until " + stressClock(subject.episode.until) + "."]);
          if (key === "index" && newInversion) { subject.episode.fired.push("VIX curve inversion"); subject.episode.lastSignalAt = now; }
        } else fault("auto-capacity:" + key, subject.subject + ": automatic arming refused because six subjects are already active.");
      } else if (key === "index" && newInversion && live(subject.episode, now)) {
        queue(key, [stressClock(now) + ": " + subject.subject + ": the saved VIX curve turned inverted. " + (!("unavailable" in vix) ? vix.line : "")]);
        if (!subject.episode.fired.includes("VIX curve inversion")) subject.episode.fired.push("VIX curve inversion");
        subject.episode.lastSignalAt = now;
      }
      const last = marks.at(-1);
      if (!last || now - last.at >= 5 * MINUTE) marks.push({ at: now, price, low: price, high: price });
      else { last.low = Math.min(last.low ?? last.price, price); last.high = Math.max(last.high ?? last.price, price); }
      state.marks[key] = marks.slice(-49);
    }
  }));
  // Arming clocks and daily-refresh attempts survive an interrupted minute.
  save();
  await Promise.all(Object.entries(state.subjects).map(async ([key, subject]) => {
    if (subject.class === "stock" || subject.class === "theme") return;
    if (!live(subject.episode, now)) return;
    let e = subject.episode;
    try {
      const reading = readings.get(key);
      if (!reading || !usableDaily(subject.daily, now)) throw new Error("No usable market baseline.");
      const coin = coinFor(subject), needHours = !subject.hourly || Math.floor(subject.hourly.at / HOUR) !== Math.floor(now / HOUR);
      const results = await Promise.allSettled([info({ type: "candleSnapshot", req: { coin, interval: "1m",
        startTime: Math.floor(now / MINUTE) * MINUTE - 61 * MINUTE, endTime: now } }, options.signal),
        needHours ? info({ type: "candleSnapshot", req: { coin, interval: "1h", startTime: now - 30 * DAY, endTime: now } }, options.signal) : Promise.resolve(null)]);
      if (results.some(r => r.status === "rejected")) throw new Error("Hyperliquid candles failed.");
      const values = results.map(r => (r as PromiseFulfilledResult<unknown>).value);
      const minutes = parseStressCandles(values[0], "1m", now, coin), hours = needHours ? parseStressCandles(values[1], "1h", now, coin) : subject.hourly!.candles;
      const medianHour = subject.class === "crypto" ? stressMedianHour(hours, needHours ? now : subject.hourly!.at) : 1;
      const applied = applyStressMinute(e, reading, minutes, medianHour, { subject: subject.subject, class: subject.class, sigma: subject.daily.sigma, bitcoin: key === "BTC" });
      subject.episode = e = applied.episode; metrics.set(key, applied.metrics); queue(key, applied.lines); quiet.push(...applied.quiet);
      if (key === "BTC" || key === "index") widenStressMarks(state.marks[key], minutes);
      if (needHours) subject.hourly = { at: now, candles: hours };
      if (stressCalm(e, hours, now)) close(key, subject, "after 12 calm hours");
    } catch {
      errors.push(subject.subject + ": Hyperliquid minute failed; the previous market reading was retained.");
      e.pendingSign = null; e.signReadings = 0;
      const since = e.lastSuccessAt ?? e.startedAt;
      if (!e.blindQueued && now - since >= 20 * MINUTE) {
        queue(key, [subject.subject + " stress watch blind since " + stressClock(since) + ": Hyperliquid is failing."]); e.blindQueued = true;
      }
    }
  }));
  const equities = await equityWork;
  errors.push(...equities.errors);
  for (const f of equities.faults) fault(f.id, f.message);
  for (const item of equities.lines) { queue(item.key, item.lines); quiet.push(...item.quiet ?? []); }
  for (const [key, updated] of Object.entries(equities.subjects)) {
    const subject = state.subjects[key]!;
    if (subject.class === "index") {
      subject.equity = updated.equity;
      if (live(subject.episode, now) && subject.equity && levelSession(now).phase === "regular") {
        const applied = applyIndexExtras(subject.episode, subject.equity, now);
        subject.episode = applied.episode; subject.equity = applied.memory; queue(key, applied.lines);
        try {
          const breadth = (options.breadth ?? readBreadthWatch)(options.root).status;
          subject.equity.breadth = breadth ? `Saved breadth: ${breadth.status}; ${breadth.reading === null ? "reading unavailable" : breadth.reading.toFixed(1) + "%"}${breadth.day ? ` at the ${breadth.day} close` : ""}${breadth.checkedAt ? `, checked ${breadth.checkedAt}` : ""}.` : "Saved breadth status unavailable.";
        } catch { errors.push("Saved breadth status could not be read."); }
      }
    } else {
      Object.assign(subject, { episode: updated.episode, equity: updated.equity, daily: updated.daily, dailyAttemptAt: updated.dailyAttemptAt });
      if (live(subject.episode, now) && subject.equity && usableDaily(subject.daily, now) && !equityResting(subject.class as "stock" | "theme", now)) {
        const since = Math.max(subject.episode.lastSuccessAt ?? subject.episode.startedAt, subject.equity.dueSince ?? now);
        if (!subject.episode.blindQueued && now - since >= 20 * MINUTE) {
          queue(key, [`${subject.subject} stress watch blind since ${stressClock(since)}: Yahoo equity readings are failing.`]); subject.episode.blindQueued = true;
        }
      }
    }
  }
  const [flowResult, holdersResult] = await Promise.allSettled([flowPromise, holdersPromise]);
  const flow = flowResult.status === "fulfilled" ? flowResult.value : { available: false, lastDate: null, day: null };
  if (flowResult.status === "rejected") errors.push("Saved exchange-flow state could not be read; retained file was not reset.");
  const holders = holdersResult.status === "fulfilled" ? holdersResult.value : emptyHoldersView();
  if (holdersResult.status === "rejected") errors.push("Saved holders state could not be read; retained file was not reset.");
  const snapshots: Record<string, StressSnapshot> = {};
  for (const [key, subject] of Object.entries(state.subjects)) {
    const e = subject.episode, equity = subject.class === "stock" || subject.class === "theme", equityReading = subject.equity?.reading;
    const latest = equity && equityReading ? { at: equityReading.at, price: equityReading.price, funding: 0 }
      : e?.readings.at(-1) ?? (!e ? readings.get(key) : undefined), m = metrics.get(key);
    const previous = subject.snapshot?.startedAt === e?.startedAt ? subject.snapshot : null, bitcoin = key === "BTC";
    const base: Omit<StressSnapshot, "text"> = { at: now, readingAt: latest?.at ?? null, price: latest?.price ?? null,
      change15m: m?.change15m ?? previous?.change15m ?? null, change1h: m?.change1h ?? previous?.change1h ?? null,
      changeSinceStart: latest && e?.switchPrice ? change(latest.price, e.switchPrice) : null, startedAt: e?.startedAt ?? null, switchPrice: e?.switchPrice ?? null, switchPriceAt: e?.priceAt ?? null,
      openInterest30m: subject.class === "crypto" ? m ? m.openInterest30m : previous?.openInterest30m ?? null : null,
      fundingHourlyPct: subject.class === "crypto" && latest ? latest.funding * 100 : null,
      volumeMultiple: equity ? equityReading?.volumeMultiple ?? null : subject.class === "crypto" ? m?.volumeMultiple ?? previous?.volumeMultiple ?? null : null, episodeLow: e?.low ?? null, episodeHigh: e?.high ?? null,
      armedUntil: e?.until ?? null, armed: live(e, now), oldCoins: bitcoin ? (options.oldCoins ?? (() => readOldCoinProgress(options.root)))() : { lastHeight: null, lastSuccessAt: null },
      keyRecoveryTalk: bitcoin ? (options.keyRecoveryTalk ?? (() => readKeyRecoveryTalk(options.root, now)))() : { count: 0, newest: null },
      crowdPanic: bitcoin ? readPanicViews(options.root, now) : [], bigHolders: bitcoin ? readBigHolderSnapshot(options.root, now) : [], holders: bitcoin ? holders : emptyHoldersView(),
      exchangeFlow: bitcoin ? flow : { available: false, lastDate: null, day: null }, alsoSeen: Object.values(e?.alsoSeen ?? {}) };
    snapshots[key] = subject.snapshot = { ...base, text: equity ? equitySnapshotText(subject.subject, subject.class as "stock" | "theme", subject.symbols, e, subject.equity ?? newEquityMemory(), now)
      : bitcoin ? formatStressSnapshot(base) : genericStressSnapshot(subject, base) + (subject.class === "index" && subject.equity ? "\n" + indexExtrasText(subject.equity, now).join("\n") : "") };
  }
  state.faults = state.faults.filter(id => standingFaults.has(id));
  const queued = structuredClone(state.limiter), sections: string[] = [], names: string[] = [], dispatched: string[] = [];
  if (!options.signal.aborted) for (const key of Object.keys(state.limiter)) {
    const taken = takeStressWake(state.limiter, key, now); state.limiter = taken.state;
    if (!taken.message) continue;
    dispatched.push(key);
    const subject = state.subjects[key], snapshot = snapshots[key], also = snapshot?.alsoSeen ?? [];
    const name = subject?.subject ?? "Watcher faults"; names.push(name);
    sections.push(name + "\n" + taken.message + (also.length ? "\nAlso seen:\n" + also.join("\n") : "") + (snapshot ? "\n\n" + snapshot.text : ""));
  }
  const message = sections.length ? sections.join("\n\n") : undefined;
  if (!options.dryRun) logQuietWatch(options.root, "stress", quiet, now);
  save();
  let delivery: string | undefined;
  if (message && !options.dryRun) {
    try { delivery = options.lead ? await options.lead(message, options.signal, names) : "failed"; } catch { delivery = "uncertain"; }
    if (delivery === "failed") state.limiter = queued;
    else for (const key of dispatched) if (state.subjects[key]?.episode) state.subjects[key]!.episode!.alsoSeen = {};
    save();
  }
  return { snapshot: snapshots.BTC!, snapshots, lines, quiet, wouldSend: message ? [message] : [], errors: [...new Set(errors)], ...(delivery ? { delivery } : {}) };
}

export const stressLeadTransport = (link: string) => (text: string, signal: AbortSignal, subjects?: string[]) => notifyStressLead(link, text, signal, undefined, subjects);
