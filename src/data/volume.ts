import type { IntradayCandle, Quote } from "./marketdata";

const ny = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
const clocks = new Map<string, { date: string; minute: number }>();

/** Exchange-local date/minute: UTC offsets change with US DST, not the owner's timezone. */
export function sessionClock(time: string) {
  const hit = clocks.get(time);
  if (hit) return { ...hit };
  const parts = Object.fromEntries(ny.formatToParts(new Date(time)).map((p) => [p.type, p.value]));
  const clock = { date: `${parts.year}-${parts.month}-${parts.day}`, minute: Number(parts.hour) * 60 + Number(parts.minute) };
  // Exact timestamps preserve the offset on DST transition days. Bound live quote
  // traffic, and return copies so callers cannot change a later bar's clock.
  if (clocks.size >= 32768) clocks.delete(clocks.keys().next().value!);
  clocks.set(time, clock);
  return { ...clock };
}

// Published NYSE calendar: https://www.nyse.com/trade/hours-calendars (2026–2028).
/** First and last day the published closures below cover; update with the holiday list. */
export const PUBLISHED_CALENDAR = { first: "2026-01-01", last: "2028-12-31" } as const;
export const US_SESSION_HOLIDAYS = new Set([
  "2026-01-01", "2026-01-19", "2026-02-16", "2026-04-03", "2026-05-25", "2026-06-19", "2026-07-03", "2026-09-07", "2026-11-26", "2026-12-25",
  "2027-01-01", "2027-01-18", "2027-02-15", "2027-03-26", "2027-05-31", "2027-06-18", "2027-07-05", "2027-09-06", "2027-11-25", "2027-12-24",
  "2028-01-17", "2028-02-21", "2028-04-14", "2028-05-29", "2028-06-19", "2028-07-04", "2028-09-04", "2028-11-23", "2028-12-25",
]);
/** Conservative publication boundary for delayed daily candles, in exchange-local time. */
export function settledUSSessionDate(now = new Date().toISOString()) {
  const clock = sessionClock(now);
  const previous = (date: string) => new Date(Date.parse(`${date}T12:00:00Z`) - 864e5).toISOString().slice(0, 10);
  let day = clock.minute >= 17 * 60 ? clock.date : previous(clock.date);
  while ([0, 6].includes(new Date(`${day}T12:00:00Z`).getUTCDay()) || US_SESSION_HOLIDAYS.has(day)) day = previous(day);
  return day;
}

/** Expected US sessions are independent of which prices happened to arrive.
 * Published closures cover 2026–2028; earlier dates need observed calendar evidence. */
export function expectedHistorySessions(observed: string[], through = settledUSSessionDate(), from = observed[0] ?? through): string[] {
  const dates = new Set(observed.filter(date => date <= through &&
    (date < PUBLISHED_CALENDAR.first || date > PUBLISHED_CALENDAR.last || usRegularCloseMinute(date) !== undefined)));
  for (let day = from < PUBLISHED_CALENDAR.first ? PUBLISHED_CALENDAR.first : from; day <= through && day <= PUBLISHED_CALENDAR.last;
    day = new Date(Date.parse(`${day}T12:00:00Z`) + 864e5).toISOString().slice(0, 10)) {
    if (usRegularCloseMinute(day) !== undefined) dates.add(day);
  }
  return [...dates].sort();
}

const EARLY_CLOSES = new Set(["2026-11-27", "2026-12-24", "2027-11-26", "2028-07-03", "2028-11-24"]);

/** Published US regular-session end, in New York minutes; unknown calendars stay unknown. */
export function usRegularCloseMinute(date: string): number | undefined {
  if (date < "2026-01-01" || date > "2028-12-31") return undefined;
  const weekday = new Date(`${date}T12:00:00Z`).getUTCDay();
  if (!weekday || weekday === 6 || US_SESSION_HOLIDAYS.has(date)) return undefined;
  return EARLY_CLOSES.has(date) ? 780 : 960;
}

/** Time classification, not proof of which venue/session supplied a price. */
export function quoteSession(time?: string) {
  if (!time || !Number.isFinite(Date.parse(time))) return "unknown";
  const { date, minute } = sessionClock(time);
  if (date < "2026-01-01" || date > "2028-12-31") return "unknown";
  const weekday = new Date(`${date}T12:00:00Z`).getUTCDay();
  if (!weekday || weekday === 6 || US_SESSION_HOLIDAYS.has(date)) return "closed";
  if (minute < 240 || minute >= (EARLY_CLOSES.has(date) ? 1020 : 1200)) return "outside_extended_hours";
  if (minute < 570) return "premarket";
  const end = EARLY_CLOSES.has(date) ? 780 : 960, timestamp = new Date(time);
  return minute < end || (minute === end && timestamp.getUTCSeconds() === 0 && timestamp.getUTCMilliseconds() === 0) ? "regular" : "after_hours";
}

/** A fresh snapshot cannot make an old last trade fresh. Bid/ask tick times are receipt
 * times, not exchange book times; MarketData updated is a snapshot time, not a trade time. */
export function quoteTiming(q: Quote) {
  const valid = (time?: string) => time && Number.isFinite(Date.parse(time)) ? time : null;
  const side = (field: "bid" | "ask") => {
    const at = q.source === "ibkr" ? valid(q.fieldTimes?.[field]) : null;
    return { at, timeBasis: at ? "local_receipt" : "unknown", session: "unknown", observedSession: quoteSession(at ?? undefined) };
  };
  const trade = q.last !== undefined ? valid(q.lastTradeAt) : null;
  return { timezone: "America/New_York", lastTrade: { at: trade, timeBasis: trade ? "exchange_trade" : "unknown", session: quoteSession(trade ?? undefined) },
    bid: side("bid"), ask: side("ask"), snapshotUpdatedAt: valid(q.updated), receivedAt: valid(q.receivedAt),
    sessionBasis: "US equity time windows and scheduled NYSE closures, 2026–2028; venue not inferred. Bid/ask exchange time and session are unavailable; observedSession classifies local receipt only." };
}

const finiteVolume = (v: number | undefined): v is number => v !== undefined && Number.isFinite(v) && v >= 0;

/** Compare only complete, contiguous minute prefixes. Missing bars are not zero-volume bars.
 * A shortened session (including an early close) is usable before its last minute, not afterwards. */
export function relativeSessionVolume(current: IntradayCandle[], history: { date: string; candles: IntradayCandle[] }[], now = new Date().toISOString()) {
  const clock = sessionClock(now);
  const byMinute = (rows: IntradayCandle[], date: string) => {
    const m = new Map<number, IntradayCandle>();
    for (const row of rows) {
      if (!Number.isFinite(Date.parse(row.time))) continue;
      const t = sessionClock(row.time);
      if (t.date === date && Date.parse(row.time) + 60_000 <= Date.parse(now)) m.set(t.minute, row);
    }
    return m;
  };
  const today = byMinute(current, clock.date);
  const regular = [...today.keys()].filter((m) => m >= 570 && m < 960).sort((a, b) => a - b);
  const last = regular.at(-1);
  const cutoff = last === undefined ? 0 : last - 570 + 1;
  const cumulative = (m: Map<number, IntradayCandle>) => {
    let sum = 0;
    for (let i = 570; i < 570 + cutoff; i++) {
      const v = m.get(i)?.volume;
      if (!finiteVolume(v)) return undefined;
      sum += v;
    }
    return sum;
  };
  const observed = cutoff ? cumulative(today) : undefined;
  const baseline: { date: string; volume: number }[] = [];
  const excluded: { date: string; reason: string }[] = [];
  for (const h of history) {
    if (h.date >= clock.date) { excluded.push({ date: h.date, reason: "Not a prior session." }); continue; }
    const m = byMinute(h.candles, h.date);
    const volume = cutoff ? cumulative(m) : undefined;
    if (volume !== undefined) baseline.push({ date: h.date, volume });
    else excluded.push({ date: h.date, reason: "Missing minute coverage through the cutoff (short session/early close, missing session or provider gap)." });
  }
  // One observation per session, even if the caller supplied the same session twice.
  const unique = [...new Map(baseline.map((b) => [b.date, b])).values()];
  const typical = unique.length ? unique.reduce((s, b) => s + b.volume, 0) / unique.length : undefined;
  const premarket = [...today].filter(([m, b]) => m >= 240 && m < 570 && finiteVolume(b.volume));
  return {
    session: clock.date, sessionTimezone: "America/New_York", phase: clock.minute < 570 ? "premarket" : clock.minute < 960 ? "regular" : "after_close",
    asOf: last === undefined ? null : new Date(Date.parse(today.get(last)!.time) + 60_000).toISOString(),
    completedSessionMinutes: cutoff, sessionClockMinutes: Math.max(0, Math.min(390, clock.minute - 570)),
    cumulativeVolume: observed ?? null, typicalCumulativeVolume: typical ?? null,
    relativeVolume: observed !== undefined && typical !== undefined && typical > 0 ? Math.round(observed / typical * 1000) / 1000 : null,
    baselineSessions: unique, excludedSessions: excluded,
    premarket: { observedVolume: premarket.reduce((s, [, b]) => s + b.volume!, 0), observedMinutes: premarket.length, relativeVolume: null },
    method: "Counts the regular session only, as the sum of complete one-minute bars from the open through the last completed minute. Compares it with the mean of the same sum, through the same minute, on the prior sessions. Pre-market volume is shown separately, and after-hours volume is not counted. A sum of minute bars can be lower than the day's reported volume, so it is compared only with the same count on earlier sessions. The 20-day relative volume under technicals is a different count: the last daily bar's full-day volume against the 20 daily bars before it. Numerator and baseline use the same candle source, named in the tool result. Shortened sessions need complete coverage through that minute; no missing minute is assumed zero. The MarketData reader omits today's newest returned bar because delayed bars may still be partial; IBKR bars must have completed their minute. Candle timestamps are bar starts; asOf is the last included bar end, not a live quote.",
  };
}
