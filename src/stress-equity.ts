import { z } from "zod";
import { levelSession } from "./level-watch";
import { sessionClock } from "./data/volume";
import type { YahooBar, YahooBars, YahooSpark } from "./data/yahoo-bars";
import type { FilingRef } from "./data/sec";
import type { StressEpisode } from "./stress-watch";

const MINUTE = 60_000;
const time = z.number().int().nonnegative(), positive = z.number().positive();
const quoteSchema = z.object({ price: positive, previous: positive, at: time.nullable(), readAt: time });
export const equityMemorySchema = z.object({
  members: z.array(z.object({ symbol: z.string(), sigma: positive, reference: positive.nullable(), quote: quoteSchema.nullable() })).max(20),
  excluded: z.array(z.string()).max(20),
  readings: z.array(z.object({ at: time, price: positive })).max(20),
  pending: z.object({ kind: z.enum(["step", "bounce"]), barAt: time }).nullable(),
  fund: z.object({ symbol: z.string(), quote: quoteSchema }).nullable(), monthAt: time.nullable(),
  volumeDay: z.string().nullable(), breadthDay: z.string().nullable(), breadthFired: z.array(z.number()).max(2),
  seenHalts: z.array(z.object({ id: z.string(), resumed: z.boolean() })).max(20), haltAttemptAt: time.nullable(), halt: z.string().nullable(),
  filer: z.object({ cik: z.string().nullable() }).nullable(), filingAttemptAt: time.nullable(), filingsInitialized: z.boolean(),
  seenAccessions: z.array(z.string()).max(50), newestFiling: z.object({ day: z.string(), text: z.string() }).nullable(),
  reading: z.object({ at: time, price: positive, today: z.number(), change30m: z.number().nullable(), volumeMultiple: z.number().nonnegative().nullable(),
    down: z.number().int().nonnegative(), total: z.number().int().nonnegative(), weakest: z.string().nullable(), strongest: z.string().nullable() }).nullable(),
  extras: z.array(z.object({ symbol: z.string(), quote: quoteSchema })).max(4), extraReadAt: time.nullable(),
  vixReadings: z.number().int().min(0).max(2), vixReadAt: time.nullable(), vixReported: z.boolean(), breadth: z.string().nullable(),
  dueSince: time.nullable(),
});
export type EquityMemory = z.infer<typeof equityMemorySchema>;
export type EquityQuote = z.infer<typeof quoteSchema>;
export type EquityHalt = { id: string; symbol: string; day: string; time: string; code: string; resumption: string | null; market: string };

export function newEquityMemory(): EquityMemory {
  return { members: [], excluded: [], readings: [], pending: null, fund: null, monthAt: null, volumeDay: null, breadthDay: null, breadthFired: [],
    seenHalts: [], haltAttemptAt: null, halt: null, filer: null, filingAttemptAt: null, filingsInitialized: false, seenAccessions: [], newestFiling: null,
    reading: null, extras: [], extraReadAt: null, vixReadings: 0, vixReadAt: null, vixReported: false, breadth: null, dueSince: null };
}
export const equityPct = (n: number | null) => n === null ? "unavailable" : `${n >= 0 ? "+" : ""}${n.toFixed(1)}%`;
const change = (a: number, b: number) => (a / b - 1) * 100;
const priceText = (n: number | null) => n === null ? "unavailable" : n.toLocaleString("en-US", { maximumSignificantDigits: 6 });
export const equityTime = (at: number) => `${new Date(at).toLocaleString("en-GB", { timeZone: "America/New_York", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false })} New York`;
export function equityToday(symbol: string, today: number, memory: EquityMemory, fund: string, at: number, label = "Today") {
  const quote = memory.fund?.quote, day = levelSession(at).date;
  const fundMove = quote && memory.fund?.symbol === fund && levelSession(quote.at ?? quote.readAt).date === day ? change(quote.price, quote.previous) : null;
  return `${label}: ${symbol} ${equityPct(today)}, ${fund} ${equityPct(fundMove)}.`;
}
function fired(e: StressEpisode, kind: string, now: number) {
  if (!e.fired.includes(kind)) e.fired = [...e.fired, kind].slice(-20);
  e.lastSignalAt = now;
}
function priceSignals(episode: StressEpisode, memory: EquityMemory, name: string, price: number, at: number, now: number, sigma: number,
  extended: boolean, high: number, low: number, today: string): { lines: string[]; quiet: string[] } {
  const e = episode, lines: string[] = [], quiet: string[] = [];
  if (e.switchPrice === null) { e.switchPrice = price; e.priceAt = at; e.lowestReported = price; }
  e.high = Math.max(e.high ?? high, high, price); e.low = Math.min(e.low ?? low, low, price);
  const step = price <= e.lowestReported! * (1 - 1.5 * sigma / 100) + 1e-10;
  const bounce = !step && e.bounceArmed && price >= e.low * (1 + 2.5 * sigma / 100) - 1e-10;
  const kind = step ? "step" : bounce ? "bounce" : null;
  if (!kind) memory.pending = null;
  else if (!extended || memory.pending?.kind === kind && memory.pending.barAt !== at) {
    if (kind === "step") {
      lines.push(`${name} fell ${Math.abs(change(price, e.lowestReported!)).toFixed(1)}% below the lowest price already reported, to ${priceText(price)}. ${today}`);
      e.lowestReported = price; e.bounceArmed = true; fired(e, "price steps", now);
    } else {
      // A bounce calls for no decision: it still counts as a signal, but its line goes only to the quiet log.
      quiet.push(`${name} bounced ${(2.5 * sigma).toFixed(1)}% from the episode low of ${priceText(e.low)}, to ${priceText(price)}. ${today}`);
      e.bounceArmed = false; fired(e, "bounce", now);
    }
    memory.pending = null;
  } else if (memory.pending?.kind !== kind) memory.pending = { kind, barAt: at };
  return { lines, quiet };
}

export function sameTimeVolume(bars: YahooBar[], month: YahooBar[], now: number): number | null {
  const day = levelSession(now).date, latest = bars.filter(b => b.at <= now && levelSession(b.at).phase === "regular" && levelSession(b.at).date === day).at(-1);
  if (!latest || levelSession(now).phase !== "regular") return null;
  const minute = levelSession(latest.at).minute, sessions = new Map<string, YahooBar[]>();
  for (const b of month) {
    const c = levelSession(b.at);
    if (c.date < day && c.phase === "regular" && c.minute <= minute) sessions.set(c.date, [...(sessions.get(c.date) ?? []), b]);
  }
  const totals = [...sessions.values()].filter(rows => levelSession(rows[0]!.at).minute === 570 && levelSession(rows.at(-1)!.at).minute >= minute)
    .map(rows => rows.reduce((sum, b) => sum + b.volume, 0)).sort((a, b) => a - b);
  if (totals.length < 10) return null;
  const mid = Math.floor(totals.length / 2), median = totals.length % 2 ? totals[mid]! : (totals[mid - 1]! + totals[mid]!) / 2;
  return median > 0 ? bars.filter(b => levelSession(b.at).date === day && levelSession(b.at).phase === "regular" && b.at <= latest.at)
    .reduce((sum, b) => sum + b.volume, 0) / median : null;
}

export function applyStockRead(episode: StressEpisode, memory: EquityMemory, name: string, symbol: string, fund: string,
  data: YahooBars, sigma: number, now: number, volumeMultiple: number | null = null) {
  const e = structuredClone(episode), m = structuredClone(memory), session = levelSession(now);
  const bars = data.bars.filter(b => b.at <= now), latest = bars.at(-1);
  if (session.phase === "closed" || !latest || now - latest.at > 10 * MINUTE || levelSession(latest.at).date !== session.date
    || levelSession(latest.at).phase !== session.phase) throw new Error("No current stock bar.");
  const today = change(latest.close, data.previousClose), base = bars.findLast(b => b.at <= latest.at - 30 * MINUTE && b.at >= latest.at - 35 * MINUTE);
  const change30m = base ? change(latest.close, base.close) : null;
  const since = bars.filter(b => b.at >= e.startedAt);
  const { lines, quiet } = priceSignals(e, m, name, latest.close, latest.at, now, sigma, session.phase === "extended",
    Math.max(latest.close, ...since.map(b => b.high)), Math.min(latest.close, ...since.map(b => b.low)), equityToday(symbol, today, m, fund, latest.at));
  if (change30m !== null && Math.abs(change30m) + 1e-10 >= 1.5 * sigma) {
    e.alsoSeen.speed = `${name} moved ${equityPct(change30m)} in 30 minutes (${equityTime(latest.at)}).`; fired(e, "30-minute speed", now);
  }
  if (volumeMultiple !== null && volumeMultiple >= 5 && m.volumeDay !== session.date) {
    e.alsoSeen.volume = `${name}'s regular-session volume so far is ${volumeMultiple.toFixed(1)} times the same-time median (${equityTime(latest.at)}).`;
    m.volumeDay = session.date; fired(e, "same-time volume", now);
  }
  m.reading = { at: latest.at, price: latest.close, today, change30m, volumeMultiple, down: 0, total: 1, weakest: null, strongest: null };
  e.lastSuccessAt = now; e.blindQueued = false;
  return { episode: e, memory: m, lines, quiet };
}

export function sparkQuote(data: YahooSpark, now: number): EquityQuote {
  const day = levelSession(now).date, latest = data.points.filter(p => p.end <= now && levelSession(p.at).date === day).at(-1);
  return { price: latest?.close ?? data.previousClose, previous: data.previousClose, at: latest?.at ?? null, readAt: now };
}
export function applyThemeRead(episode: StressEpisode, memory: EquityMemory, name: string, sigma: number, now: number) {
  const e = structuredClone(episode), m = structuredClone(memory), session = levelSession(now);
  if (session.phase !== "regular" || m.members.length < 3 || m.members.some(r => !r.quote || now - r.quote.readAt >= 4 * MINUTE)
    || !m.members.some(r => r.quote!.at !== null && now - (r.quote!.at! + 5 * MINUTE) <= 10 * MINUTE)) throw new Error("No current basket reading.");
  for (const member of m.members) member.reference ??= member.quote!.previous;
  const price = 100 * m.members.reduce((sum, r) => sum + r.quote!.price / r.reference!, 0) / m.members.length;
  const moves = m.members.map(r => ({ symbol: r.symbol, move: change(r.quote!.price, r.quote!.previous), sigma: r.sigma })).sort((a, b) => a.move - b.move);
  const today = moves.reduce((sum, r) => sum + r.move, 0) / moves.length, down = moves.filter(r => r.move < -r.sigma).length;
  const { lines, quiet } = priceSignals(e, m, name, price, now, now, sigma, false, price, price, equityToday(name, today, m, "QQQ", now));
  if (m.breadthDay !== session.date) { m.breadthDay = session.date; m.breadthFired = []; }
  for (const threshold of [0.5, 0.75]) if (down / moves.length >= threshold && !m.breadthFired.includes(threshold)) {
    lines.push(`${name}: ${down} of ${moves.length} members are down today by more than one daily deviation, reaching ${threshold === 0.5 ? "one half" : "three quarters"}.`);
    m.breadthFired.push(threshold); fired(e, "basket breadth", now);
  }
  const base = m.readings.findLast(r => now - r.at >= 25 * MINUTE && now - r.at <= 35 * MINUTE), change30m = base ? change(price, base.price) : null;
  if (change30m !== null && Math.abs(change30m) + 1e-10 >= 1.5 * sigma) {
    e.alsoSeen.speed = `${name} moved ${equityPct(change30m)} in about 30 minutes (${equityTime(now)}).`; fired(e, "30-minute speed", now);
  }
  m.readings = [...m.readings.filter(r => r.at < now), { at: now, price }].slice(-20);
  m.reading = { at: now, price, today, change30m, volumeMultiple: null, down, total: moves.length,
    weakest: `${moves[0]!.symbol} ${equityPct(moves[0]!.move)}`, strongest: `${moves.at(-1)!.symbol} ${equityPct(moves.at(-1)!.move)}` };
  e.lastSuccessAt = now; e.blindQueued = false;
  return { episode: e, memory: m, lines, quiet };
}

const haltWords: Record<string, string> = { LUDP: "volatility pause", T1: "news pending", T2: "news released", T5: "single-stock pause",
  T12: "information requested by the exchange", H10: "SEC suspension", MWC1: "market-wide breaker", MWC2: "market-wide breaker", MWC3: "market-wide breaker" };
export function applyEquityHalts(episode: StressEpisode, memory: EquityMemory, symbol: string, halts: EquityHalt[], now: number) {
  const e = structuredClone(episode), m = structuredClone(memory), lines: string[] = [], day = levelSession(now).date;
  for (const halt of halts.filter(h => h.symbol === symbol && h.day === day).slice(-20)) {
    let seen = m.seenHalts.find(h => h.id === halt.id);
    const text = `${symbol} halted at ${halt.time} New York: ${halt.code}${haltWords[halt.code] ? ` (${haltWords[halt.code]})` : ""}.`;
    if (!seen) { lines.push(text); seen = { id: halt.id, resumed: false }; m.seenHalts = [...m.seenHalts, seen].slice(-20); fired(e, "trading halt", now); }
    m.halt = text;
    if (halt.resumption) {
      m.halt += ` Trading resumes at ${halt.resumption} New York.`;
      if (!seen.resumed) { lines.push(`${symbol}: trading resumes at ${halt.resumption} New York after the ${halt.time} halt.`); seen.resumed = true; fired(e, "halt resumption", now); }
    }
  }
  return { episode: e, memory: m, lines };
}

export function applyEquityFilings(episode: StressEpisode, memory: EquityMemory, symbol: string, filings: FilingRef[], now: number) {
  const e = structuredClone(episode), m = structuredClone(memory), lines: string[] = [], cik = m.filer?.cik;
  const rows = filings.filter(f => (f.form === "8-K" || f.form === "6-K") && /^\d{10}-\d{2}-\d{6}$/.test(f.accession)
    && /^\d{4}-\d{2}-\d{2}$/.test(f.filed) && f.doc && !/[\r\n]/.test(f.doc)).sort((a, b) => a.accession.localeCompare(b.accession)).slice(-50);
  if (!cik) return { episode: e, memory: m, lines };
  for (const f of rows) {
    const link = `https://www.sec.gov/Archives/edgar/data/${Number(cik)}/${f.accession.replaceAll("-", "")}/${f.doc}`;
    const text = `${symbol}: new ${f.form}${f.items?.length ? `, items ${f.items.join(", ")}` : ""}: ${link}`;
    if (m.filingsInitialized && !m.seenAccessions.includes(f.accession)) { lines.push(text); fired(e, "new filing", now); }
    m.newestFiling = { day: f.filed, text };
  }
  m.seenAccessions = [...new Set([...m.seenAccessions, ...rows.map(f => f.accession)])].slice(-50); m.filingsInitialized = true;
  return { episode: e, memory: m, lines };
}

export function applyIndexExtras(episode: StressEpisode, memory: EquityMemory, now: number) {
  const e = structuredClone(episode), m = structuredClone(memory), lines: string[] = [];
  const vix = m.extras.find(r => r.symbol === "^VIX")?.quote, three = m.extras.find(r => r.symbol === "^VIX3M")?.quote;
  if (vix?.at !== null && three?.at !== null && vix && three && now - vix.readAt < 4 * MINUTE && now - three.readAt < 4 * MINUTE
    && now - vix.at! <= 15 * MINUTE && now - three.at! <= 15 * MINUTE) {
    const at = Math.min(vix.readAt, three.readAt);
    if (at !== m.vixReadAt) {
      m.vixReadings = vix.price >= three.price ? Math.min(2, m.vixReadings + 1) : 0; m.vixReadAt = at;
      if (m.vixReadings === 2 && !m.vixReported && !e.fired.includes("VIX curve inversion")) {
        lines.push(`The VIX is at or above its three-month index for two readings: ${vix.price.toFixed(2)} and ${three.price.toFixed(2)}.`);
        m.vixReported = true; fired(e, "VIX curve inversion", now);
      }
    }
  } else m.vixReadings = 0;
  return { episode: e, memory: m, lines };
}

export function indexExtrasText(memory: EquityMemory, now: number): string[] {
  const quote = (symbol: string) => memory.extras.find(r => r.symbol === symbol)?.quote;
  const vix = quote("^VIX"), three = quote("^VIX3M"), hyg = quote("HYG"), lqd = quote("LQD");
  return [vix && three ? `VIX ${vix.price.toFixed(2)}; three-month VIX ${three.price.toFixed(2)} (${equityTime(Math.min(vix.at ?? vix.readAt, three.at ?? three.readAt))}).` : "Live VIX figures unavailable.",
    hyg && lqd ? `${[hyg, lqd].every(q => levelSession(q.at ?? q.readAt).date === levelSession(now).date) ? "Today" : "At the last reading"}: HYG ${equityPct(change(hyg.price, hyg.previous))}, LQD ${equityPct(change(lqd.price, lqd.previous))}; difference ${(change(hyg.price, hyg.previous) - change(lqd.price, lqd.previous)).toFixed(1)} percentage points (${equityTime(Math.min(hyg.at ?? hyg.readAt, lqd.at ?? lqd.readAt))}).` : "Today's HYG and LQD moves unavailable.",
    memory.breadth ?? "Saved breadth status unavailable.",
    ...(levelSession(now).phase !== "regular" ? [`Index additions are resting; reading resumes ${equityResume("theme", now)}.`] : [])];
}

export function equityResting(assetClass: "stock" | "theme", now: number) {
  const session = levelSession(now);
  return assetClass === "theme" ? session.phase !== "regular" : session.phase === "closed";
}
export function equityResume(assetClass: "stock" | "theme", now: number): string {
  let at = Math.floor(now / MINUTE) * MINUTE;
  for (let i = 0; i < 10 * 24 * 60; i++, at += MINUTE) if (!equityResting(assetClass, at)) return equityTime(at);
  return "the next published US session";
}
export function equitySnapshotText(name: string, assetClass: "stock" | "theme", symbols: string[], episode: StressEpisode | null, memory: EquityMemory, now: number): string {
  const r = memory.reading, day = levelSession(now).date, phase = r ? levelSession(r.at) : null;
  const session = phase?.phase === "regular" ? "regular session" : phase && phase.minute < 570 ? "pre-market" : "after hours";
  return [`Snapshot at ${equityTime(now)}.`,
    ...(equityResting(assetClass, now) && episode && !episode.closed ? [`Resting; reading resumes ${equityResume(assetClass, now)}.`] : []),
    assetClass === "stock" ? `${name} ${r ? priceText(r.price) : "price unavailable"}${r ? ` at ${equityTime(r.at)}, ${session}` : ""}.`
      : `${name} level ${r ? priceText(r.price) : "unavailable"}; 100 is the close before the watch began${r ? ` (${equityTime(r.at)})` : ""}.`,
    r ? equityToday(assetClass === "stock" ? symbols[0]! : name, r.today, memory, assetClass === "stock" ? symbols[1] ?? "QQQ" : "QQQ", r.at,
      phase?.date === day ? "Today" : "At the last reading") : "Today's moves unavailable.",
    `30-minute change ${equityPct(r?.change30m ?? null)}.`,
    ...(assetClass === "stock" ? [`Regular-session volume ${r?.volumeMultiple === null || r?.volumeMultiple === undefined ? "unavailable" : `${r.volumeMultiple.toFixed(1)} times the same-time median`}.`,
      memory.halt ?? "No halt reported in this episode.", memory.newestFiling?.day === day ? memory.newestFiling.text : "No new filing read today.",
      ...(memory.filer?.cik === null ? ["No SEC filer found; filings are not polled."] : [])] : r ? [`Breadth: ${r.down} of ${r.total} down by more than one daily deviation. Weakest: ${r.weakest}; strongest: ${r.strongest}.`] : []),
    ...(memory.excluded.length ? [`Members without daily deviation, left out: ${memory.excluded.join(", ")}.`] : []),
    `Episode high ${priceText(episode?.high ?? null)}, low ${priceText(episode?.low ?? null)}, lowest reported price ${priceText(episode?.lowestReported ?? null)}.`,
    "Yahoo five-minute bars, up to five minutes old.",
    `Armed until ${episode ? equityTime(episode.until) : "unavailable"}${episode?.closed ? " (inactive)" : ""}.`].join("\n");
}
