import type { Bar } from "../data/bars";
import { calendarDays, correlation, type ExtendedRow, type FundRow, type OptionsMeasures, type OptionsRow } from "./positioning-record";

export const POSITIONING_RECORD_LABEL = "Positioning record: context, no tested edge.";

export type ShortRecordRow = { settlementDate: string; fetchedAt: string } & ({ notCovered: true }
  | { notCovered?: undefined; shortShares: number; averageDailyVolume?: number; daysToCover?: number; priorCycleRevised: boolean });

/** The newest value against the values before it. Ranks count within the newest 60, today included. */
export type Standing = { value: number; earlier: number; vs20?: number; vs60?: number; rank: number; low: number; of: number };

const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b), m = s.length >> 1;
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
};

export function standing(series: number[]): Standing | undefined {
  if (!series.length) return;
  const value = series.at(-1)!, earlier = series.slice(0, -1), window = series.slice(-60);
  const ratio = (n: number) => {
    if (earlier.length < n) return;
    const m = median(earlier.slice(-n));
    return m > 0 ? value / m : undefined;
  };
  return { value, earlier: earlier.length, vs20: ratio(20), vs60: ratio(60),
    rank: 1 + window.filter(x => x > value).length, low: 1 + window.filter(x => x < value).length, of: window.length };
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
export const dayWords = (date: string) => `${MONTHS[Number(date.slice(5, 7)) - 1]} ${Number(date.slice(8, 10))}`;
const ordinal = (n: number) => n === 1 ? "" : `${n}${n % 100 >= 11 && n % 100 <= 13 ? "th" : ["th", "st", "nd", "rd"][n % 10] ?? "th"} `;
const times = (x: number) => `${x >= 10 ? Math.round(x) : x.toFixed(1)} times`;
export const amount = (n: number) => {
  const a = Math.abs(n);
  return a >= 1e9 ? `${(n / 1e9).toFixed(1)}bn` : a >= 1e6 ? `${(n / 1e6).toFixed(1)}m` : a >= 1e3 ? `${Math.round(n / 1e3)}k` : String(Math.round(n));
};
const money = (n: number) => `$${amount(n)}`;
const move = (x: number) => `${x >= 0 ? "up" : "down"} ${Math.abs(x * 100).toFixed(1)}%`;
const clock = (minute: number) => `${Math.floor(minute / 60)}:${String(minute % 60).padStart(2, "0")}`;

/** "the 3rd highest of 60 sessions", or the lowest side when the value sits in the lower half. */
export function place(s: Standing, unit: string) {
  return s.rank <= Math.ceil(s.of / 2) ? `the ${ordinal(s.rank)}highest of ${s.of} ${unit}` : `the ${ordinal(s.low)}lowest of ${s.of} ${unit}`;
}

/** Ratios to the 20- and 60-session medians and the place, or how few sessions it rests on. */
export function standingWords(s: Standing, same = "") {
  if (s.earlier < 20) return s.earlier ? `only ${s.earlier} earlier session${s.earlier === 1 ? "" : "s"} stored to compare with` : "the first session stored";
  const ratios = [s.vs20 !== undefined ? `${times(s.vs20)} its 20-session median` : "", s.vs60 !== undefined ? `${times(s.vs60)} its 60-session median` : ""].filter(Boolean);
  return `${ratios.length ? `${ratios.join(" and ")}${same}, ` : ""}${place(s, "sessions")}`;
}

const withVolume = (bars: Bar[]) => bars.filter(b => typeof b.volume === "number" && b.volume >= 0) as (Bar & { volume: number })[];

/** Regular-session volume from the stored daily bars against the 20- and 50-session averages before it. */
export function volumeRead(bars: Bar[]) {
  const rows = withVolume(bars), last = rows.at(-1);
  if (!last) return;
  const earlier = rows.slice(0, -1).map(b => b.volume);
  const average = (n: number) => earlier.length >= n ? earlier.slice(-n).reduce((a, b) => a + b, 0) / n : undefined;
  const ratio = (a: number | undefined) => a !== undefined && a > 0 ? last.volume / a : undefined;
  const at = new Map(bars.map((b, i) => [b.date, i]));
  const heaviest = rows.slice(-60).map(b => {
    const before = bars[at.get(b.date)! - 1];
    return { date: b.date, volume: b.volume, ...(before && before.close > 0 ? { move: b.close / before.close - 1 } : {}) };
  }).sort((a, b) => b.volume - a.volume || b.date.localeCompare(a.date)).slice(0, 5);
  return { date: last.date, volume: last.volume, earlier: earlier.length, vs20: ratio(average(20)), vs50: ratio(average(50)), heaviest };
}

function volumeLine(v: NonNullable<ReturnType<typeof volumeRead>>) {
  const against = v.earlier < 20 ? `only ${v.earlier} earlier session${v.earlier === 1 ? "" : "s"} stored to compare with`
    : [v.vs20 !== undefined ? `${times(v.vs20)} the 20-session average` : "", v.vs50 !== undefined ? `${times(v.vs50)} the 50-session average` : ""].filter(Boolean).join(" and ");
  return `${dayWords(v.date)}: ${amount(v.volume)} shares traded in the regular session${against ? `, ${against}` : ""}.`;
}

type Measured = OptionsRow & OptionsMeasures;
/** The last row for a session wins; sessions whose chain was empty carry no measures. */
export function measuredSessions(rows: OptionsRow[]): Measured[] {
  const bySession = new Map<string, OptionsRow>();
  for (const r of rows) bySession.set(r.session, r);
  return [...bySession.values()].filter((r): r is Measured => !r.empty).sort((a, b) => a.session.localeCompare(b.session));
}
/** The newest row's value against every earlier row that has the same measure. */
function seriesStanding(rows: Measured[], value: (r: Measured) => number | undefined) {
  const last = rows.at(-1);
  if (!last || value(last) === undefined) return;
  return standing(rows.flatMap(r => { const v = value(r); return v === undefined ? [] : [v]; }));
}
/** The put-against-call ratio changes with the time left, so its history holds only sessions measured within this many
 * calendar days of the newest session's distance to its expiry. */
const SIMILAR_DISTANCE_DAYS = 7;
const putCallDays = (r: Measured) => r.putCall ? calendarDays(r.session, r.putCall.expiry) : undefined;
function ratioStanding(rows: Measured[]) {
  const target = rows.length ? putCallDays(rows.at(-1)!) : undefined;
  if (target === undefined) return;
  return seriesStanding(rows.filter(r => { const d = putCallDays(r); return d !== undefined && Math.abs(d - target) <= SIMILAR_DISTANCE_DAYS; }), r => r.putCall?.midRatio);
}
/** The nearest priced move per square root of calendar days left, so sessions with different time left compare. */
const scaledMove = (r: Measured) => {
  const m = r.pricedMoves[0], days = m ? calendarDays(r.session, m.expiry) : 0;
  return m && days > 0 ? m.movePct / Math.sqrt(days) : undefined;
};

function optionsLines(rows: Measured[]) {
  const last = rows.at(-1);
  if (!last) return [];
  const date = dayWords(last.session), lines: string[] = [];
  const calls = seriesStanding(rows, r => r.callVolume)!, puts = seriesStanding(rows, r => r.putVolume)!;
  lines.push(`${date}: ${amount(last.callVolume)} call and ${amount(last.putVolume)} put contracts traded; calls ${standingWords(calls)}; puts ${standingWords(puts)}.`);
  const m = last.pricedMoves[0], scaled = seriesStanding(rows, scaledMove);
  if (m) lines.push(`${date}: options price a move of about ${m.movePct.toFixed(1)}% either way by ${dayWords(m.expiry)}${scaled ? `, ${standingWords(scaled, " for the same time left")}` : ""}.`);
  const pc = last.putCall, ratio = ratioStanding(rows);
  if (pc && ratio) lines.push(`${date}: puts cost ${pc.midRatio.toFixed(1)} times calls at the same distance on the ${dayWords(pc.expiry)} expiry, their implied volatility ${Math.abs(pc.ivDifference * 100).toFixed(1)} points ${pc.ivDifference >= 0 ? "higher" : "lower"}; ${standingWords(ratio)}.`);
  return lines;
}

/** The evening against the same session's close; the pre-market so far against the close before, up to the same half hour. */
export function extendedRead(rows: ExtendedRow[], bars: Bar[]) {
  const bySession = new Map<string, ExtendedRow>();
  for (const r of rows) bySession.set(r.session, r);
  const sessions = [...bySession.values()].sort((a, b) => a.session.localeCompare(b.session));
  const closeOf = new Map(bars.map(b => [b.date, b.close]));
  const sum = (bs: { volume: number }[]) => bs.reduce((n, b) => n + b.volume, 0);
  const lines: string[] = [];

  const complete = sessions.filter(r => r.eveningComplete), evening = complete.at(-1);
  if (evening) {
    const s = standing(complete.map(r => sum(r.post))), last = evening.post.at(-1), close = closeOf.get(evening.session) ?? evening.regularClose;
    lines.push(`${dayWords(evening.session)} evening: ${amount(s!.value)} shares traded after the close, ${standingWords(s!)}${last && close ? `; the last trade was ${move(last.close / close - 1)} from the close` : ""}.`);
  }

  const today = sessions.at(-1);
  if (today && !today.eveningComplete && today.pre.length) {
    const until = today.pre.at(-1)!.minute, upTo = (r: ExtendedRow) => sum(r.pre.filter(b => b.minute <= until));
    const s = standing([...sessions.slice(0, -1).map(upTo), upTo(today)])!;
    const before = bars.filter(b => b.date < today.session).at(-1), earlierRow = sessions.at(-2);
    const close = before?.close ?? earlierRow?.regularClose, closeDate = before?.date ?? earlierRow?.session;
    lines.push(`${dayWords(today.session)} pre-market to ${clock(until + 30)} New York time: ${amount(s.value)} shares, ${standingWords(s, " up to the same half hour")}${close && closeDate ? `; the last trade was ${move(today.pre.at(-1)!.close / close - 1)} from the ${dayWords(closeDate)} close` : ""}.`);
  }
  return lines;
}

/** The newest settlement date, the change from the one before, days to cover, and its place among the stored dates. */
export function shortRead(rows: ShortRecordRow[]) {
  const byDate = new Map<string, ShortRecordRow>();
  for (const r of rows) byDate.set(r.settlementDate, r);
  const covered = [...byDate.values()].filter((r): r is Extract<ShortRecordRow, { shortShares: number }> => !r.notCovered)
    .sort((a, b) => a.settlementDate.localeCompare(b.settlementDate));
  const last = covered.at(-1), before = covered.at(-2);
  if (!last) return;
  const s = standing(covered.map(r => r.shortShares))!;
  const change = before && before.shortShares > 0 ? `, ${move(last.shortShares / before.shortShares - 1)} from ${dayWords(before.settlementDate)}` : "";
  const where = covered.length === 1 ? "the only settlement date stored so far" : place(s, "stored settlement dates");
  return `${dayWords(last.settlementDate)} short interest: ${amount(last.shortShares)} shares sold short${change}${last.daysToCover !== undefined ? `, ${last.daysToCover.toFixed(1)} days to cover` : ""}; ${where}.`;
}

const dailyReturns = (bars: Bar[]) => {
  const out = new Map<string, number>();
  for (let i = 1; i < bars.length; i++) if (bars[i - 1]!.close > 0) out.set(bars[i]!.date, bars[i]!.close / bars[i - 1]!.close - 1);
  return out;
};

/** A fund is shown only when, over the last 60 common sessions, its daily returns correlate at least 0.9 in absolute value
 * with the underlying's and their slope is within a quarter of the stated leverage. Fewer common sessions: not shown. */
export function fundCheck(fundBars: Bar[], underlyingBars: Bar[], leverage: number) {
  const under = dailyReturns(underlyingBars), common = [...dailyReturns(fundBars)].filter(([date]) => under.has(date)).slice(-60);
  if (common.length < 60) return;
  const xs = common.map(([date]) => under.get(date)!), ys = common.map(([, r]) => r);
  const mx = xs.reduce((a, b) => a + b, 0) / xs.length, my = ys.reduce((a, b) => a + b, 0) / ys.length;
  let sxy = 0, sxx = 0;
  xs.forEach((x, i) => { sxy += (x - mx) * (ys[i]! - my); sxx += (x - mx) ** 2; });
  const r = correlation(xs, ys), slope = sxx > 0 ? sxy / sxx : NaN;
  return { correlation: r, slope, passes: Math.abs(r) >= 0.9 && Math.abs(slope - leverage) <= Math.abs(leverage) / 4 };
}

const leverageWords = (l: number) => `${Math.abs(l) === 1 ? "" : Math.abs(l) === 2 ? "twice " : `${Math.abs(l)} times `}${l < 0 ? "inverse " : ""}`;

/** A leveraged fund's share and dollar volume against its own history and against the underlying's dollar volume. */
export function fundLine(fund: FundRow, fundBars: Bar[], underlyingBars: Bar[]) {
  const rows = withVolume(fundBars), last = rows.at(-1);
  if (!last) return;
  const shares = standing(rows.map(b => b.volume))!, dollars = standing(rows.map(b => b.close * b.volume))!;
  const underDollars = new Map(withVolume(underlyingBars).map(b => [b.date, b.close * b.volume]));
  const shared = rows.filter(b => (underDollars.get(b.date) ?? 0) > 0);
  const share = shared.at(-1)?.date === last.date ? standing(shared.map(b => b.close * b.volume / underDollars.get(b.date)!)) : undefined;
  const shareRatio = shares.earlier >= 20 && shares.vs20 !== undefined ? ` (${times(shares.vs20)} its 20-session median)` : "";
  return `${dayWords(last.date)}: ${fund.fund}, ${leverageWords(fund.leverage)}${fund.underlying}: ${amount(last.volume)} shares${shareRatio} and ${money(dollars.value)} traded, dollar volume ${standingWords(dollars)}${share ? `; ${(share.value * 100).toFixed(1)}% of ${fund.underlying}'s own dollar volume, ${standingWords(share)}` : ""}.`;
}

type Peer = { symbol: string; bars: Bar[]; options: OptionsRow[]; short: ShortRecordRow[] };
/** How many peers show heavier volume, dearer puts and rising short interest, each counted among the peers with that data. */
function peersLine(date: string, peers: Peer[], optionDate?: string, shortDate?: string) {
  const counts = (current: (p: Peer) => boolean, test: (p: Peer) => boolean | undefined) => {
    const available = peers.filter(current), known = available.map(test).filter(x => x !== undefined);
    return { yes: known.filter(Boolean).length, of: known.length, notCurrent: peers.length - available.length };
  };
  const volumeAt = (p: Peer) => p.bars.filter(b => b.date <= date);
  const optionsAt = (p: Peer) => measuredSessions(p.options).filter(r => optionDate && r.session <= optionDate);
  const shortAt = (p: Peer) => [...new Map(p.short.map(r => [r.settlementDate, r])).values()]
    .filter((r): r is Extract<ShortRecordRow, { shortShares: number }> => !r.notCovered && !!shortDate && r.settlementDate <= shortDate)
      .sort((a, b) => a.settlementDate.localeCompare(b.settlementDate));
  const heavier = counts(p => volumeRead(volumeAt(p))?.date === date,
    p => { const v = volumeRead(volumeAt(p)); return v && v.earlier >= 20 && v.vs20 !== undefined ? v.vs20 > 1 : undefined; });
  const dearer = optionDate ? counts(p => optionsAt(p).at(-1)?.session === optionDate,
    p => { const s = ratioStanding(optionsAt(p)); return s && s.earlier >= 20 && s.vs20 !== undefined ? s.vs20 > 1 : undefined; }) : undefined;
  const rising = shortDate ? counts(p => shortAt(p).at(-1)?.settlementDate === shortDate, p => {
    const covered = shortAt(p);
    return covered.length >= 2 ? covered.at(-1)!.shortShares > covered.at(-2)!.shortShares : undefined;
  }) : undefined;
  const parts = [
    heavier.of ? `${heavier.yes} of ${heavier.of} traded more than their 20-session average` : "",
    heavier.notCurrent ? `${heavier.notCurrent} peers not current for volume on ${dayWords(date)}` : "",
    dearer?.of ? `${dearer.yes} of ${dearer.of} with enough option history have dearer puts than their 20-session median on ${dayWords(optionDate!)}` : "",
    dearer?.notCurrent ? `${dearer.notCurrent} peers not current for options on ${dayWords(optionDate!)}` : "",
    rising?.of ? `${rising.yes} of ${rising.of} with two settlement dates show short interest rising as of ${dayWords(shortDate!)}` : "",
    rising?.notCurrent ? `${rising.notCurrent} peers not current for short interest on ${dayWords(shortDate!)}` : "",
  ].filter(Boolean);
  return `${dayWords(date)}: of ${peers.length} peers (${peers.map(p => p.symbol).join(", ")}), ${parts.length ? parts.join("; ") : "none has enough stored history yet"}.`;
}

export type RecordInput = { bars: Bar[]; options: OptionsRow[]; extended: ExtendedRow[]; short: ShortRecordRow[]; detail?: boolean;
  funds?: { row: FundRow; bars: Bar[] }[]; peers?: Peer[] };

/** The block `symbol` returns: plain dated lines, each against its own history. A holding adds its checked funds and its peers. */
export function recordBlock(input: RecordInput) {
  const volume = volumeRead(input.bars), measured = measuredSessions(input.options), last = measured.at(-1);
  const lines = [
    ...(volume ? [volumeLine(volume)] : []),
    ...optionsLines(measured),
    ...extendedRead(input.extended, input.bars),
    ...[shortRead(input.short)].filter((l): l is string => !!l),
    ...(input.funds ?? []).flatMap(f => fundCheck(f.bars, input.bars, f.row.leverage)?.passes ? [fundLine(f.row, f.bars, input.bars)].filter((l): l is string => !!l) : []),
    ...(input.peers?.length && (volume || last) ? [peersLine(volume?.date ?? last!.session, input.peers, last?.session,
      input.short.filter(r => !r.notCovered).map(r => r.settlementDate).sort().at(-1))] : []),
  ];
  if (!input.detail) return { label: POSITIONING_RECORD_LABEL, lines };
  return { label: POSITIONING_RECORD_LABEL, lines, detail: {
    heaviestDays: (volume?.heaviest ?? []).map(h => `${dayWords(h.date)}: ${amount(h.volume)} shares${h.move !== undefined ? `, ${move(h.move)} on the day` : ""}.`),
    ...(last ? {
      openInterest: `${dayWords(last.session)}: open interest ${amount(last.callOpenInterest)} calls, ${standingWords(seriesStanding(measured, r => r.callOpenInterest)!)}; ${amount(last.putOpenInterest)} puts, ${standingWords(seriesStanding(measured, r => r.putOpenInterest)!)}.`,
      expiries: { session: dayWords(last.session), columns: ["Expiry", "Call volume", "Put volume", "Call open interest", "Put open interest"],
        rows: last.expiries.map(e => [dayWords(e.expiry), e.callVolume, e.putVolume, e.callOpenInterest, e.putOpenInterest]) },
      busiestContracts: last.busiest.map(b => `${dayWords(last.session)}: the ${dayWords(b.expiry)} ${b.strike} ${b.side}, ${amount(b.volume)} contracts${b.openInterest !== undefined ? ` against ${amount(b.openInterest)} open` : ""}, about ${money(b.premium)} in premium.`),
    } : {}),
  } };
}
