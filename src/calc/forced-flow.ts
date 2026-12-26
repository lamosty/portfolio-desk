// Forced-flow calendar: dated buying and selling that someone must do whatever they think of the business. Index
// funds on an addition or removal, quarterly rebalances, option expiries and lock-up expiries. Pure date rules and
// the prospectus unlock-table parser live here; src/data/forced-flow.ts adds the SEC reads, the notice store and
// coverage. It exists because a buy view can miss index entry dates that were in the press for days, and that
// flow moves the price whatever the business does.

// NYSE and Nasdaq full-day closures as published at https://www.nyse.com/markets/hours-calendars (checked
// 2026-11-30). Later years are weekdays only until added: views say so instead of inventing trading days.
export const US_MARKET_HOLIDAYS_SOURCE = "https://www.nyse.com/markets/hours-calendars";
export const US_MARKET_HOLIDAYS = new Set([
  "2026-01-01", "2026-01-19", "2026-02-16", "2026-04-03", "2026-05-25", "2026-06-19", "2026-07-03", "2026-09-07", "2026-11-26", "2026-12-25",
  "2027-01-01", "2027-01-18", "2027-02-15", "2027-03-26", "2027-05-31", "2027-06-18", "2027-07-05", "2027-09-06", "2027-11-25", "2027-12-24",
]);
export const HOLIDAYS_THROUGH = "2027-12-31";

// Nasdaq-100 fast entry, in force from May 1 2026: a new listing is ranked on its 7th trading day, announced on the
// 10th and added after the close of its 15th when its full market value would rank in the top 40 of the index; it
// removes no one. Nasdaq's methodology PDF refuses automated reads, so the rule is from Nasdaq's newsroom page and
// press quotes of its FAQ; SpaceX's July 7 2026 entry after its June 12 listing matches it. A fast entry landing in
// December rides the annual reconstitution instead, as reported for Anthropic (listed Nov 19, entry Dec 21); the
// exact cut-off is not in a primary source we could read.
export const FAST_ENTRY_SOURCE = "https://www.nasdaq.com/newsroom/nasdaq100-index-methodology-update-why-now";
export const FAST_ENTRY_RULE = "Nasdaq-100 fast entry: ranked on the 7th trading day, announced on the 10th, added after the 15th trading day's close if its full market value ranks in the top 40 of the index; no company is removed for it.";

/** Company-made events: new or freed shares the company or its holders put in the market (src/calc/company-events.ts). */
export type CompanyKind = "merger_shares" | "share_sale" | "convertible" | "share_refinance" | "spin_off" | "holder_sale";
export type FlowKind = "options_expiry" | "index_rebalance" | "index_reconstitution" | "index_add" | "index_remove" | "fast_entry" | "lockup_expiry" | CompanyKind;
export type FlowStatus = "rule" | "estimated" | "reported" | "confirmed" | "prospectus" | "filing" | "issuer feed";
export type FlowEvent = {
  id: string; kind: FlowKind; symbol?: string; company?: string; index?: string;
  /** The day the forced trading happens: funds trade at this close, shares become sellable this day, options expire. */
  date: string;
  announce?: string; effective?: string; rank?: string;
  status: FlowStatus; label: string; who: string; source: string; note?: string;
  /** Millions of shares a lock-up row frees, when the prospectus gives it. */
  sharesMillions?: number;
  /** Company-made events: false when `date` is only the filing or release day because no close date was stated. */
  dateStated?: boolean; filed?: string; direction?: string;
  /** The share count or dollar amount the filing states, as written ("$500 million", "12,000,000 shares"). */
  amount?: string;
};
export const isCompanyEvent = (e: Pick<FlowEvent, "dateStated">) => e.dateStated !== undefined;
/** An event dated only by its filing stays in view this many calendar days after the filing. */
export const UNDATED_SHOW_DAYS = 14;
/** ...and raises a lead notice while the filing is at most this many trading days old. */
export const UNDATED_NOTICE_DAYS = 3;

const parse = (d: string) => new Date(`${d}T00:00:00Z`);
const iso = (t: Date) => t.toISOString().slice(0, 10);
export const addCalendarDays = (d: string, n: number) => { const t = parse(d); t.setUTCDate(t.getUTCDate() + n); return iso(t); };
export const isTradingDay = (d: string) => { const w = parse(d).getUTCDay(); return w !== 0 && w !== 6 && !US_MARKET_HOLIDAYS.has(d); };
export function nextTradingDay(d: string) { let x = addCalendarDays(d, 1); while (!isTradingDay(x)) x = addCalendarDays(x, 1); return x; }
export function previousTradingDay(d: string) { let x = addCalendarDays(d, -1); while (!isTradingDay(x)) x = addCalendarDays(x, -1); return x; }
/** The listing day is trading day 1 (the next trading day when it is not one). */
export function nthTradingDay(first: string, n: number) { let x = isTradingDay(first) ? first : nextTradingDay(first); for (let i = 1; i < n; i++) x = nextTradingDay(x); return x; }
/** Trading days after `from` through `to`: 0 on the same day, negative when `to` is earlier. */
export function tradingDaysBetween(from: string, to: string) {
  if (to === from) return 0;
  const [a, b, sign] = to > from ? [from, to, 1] : [to, from, -1];
  let n = 0;
  for (let x = addCalendarDays(a, 1); x <= b; x = addCalendarDays(x, 1)) if (isTradingDay(x)) n++;
  return sign * n;
}
const nthWeekday = (y: number, m: number, weekday: number, n: number) => {
  const first = parse(`${y}-${String(m).padStart(2, "0")}-01`).getUTCDay();
  return addCalendarDays(`${y}-${String(m).padStart(2, "0")}-01`, ((weekday - first + 7) % 7) + 7 * (n - 1));
};
/** Standard monthly options expire on the third Friday, or the trading day before when it is a holiday. */
export function expiryDay(y: number, m: number) { const f = nthWeekday(y, m, 5, 3); return isTradingDay(f) ? f : previousTradingDay(f); }

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
export function proseDate(text: string): string | undefined {
  const m = text.match(/^([A-Z][a-z]+) (\d{1,2}), (\d{4})$/);
  const month = m ? MONTHS.indexOf(m[1]!) + 1 : 0;
  return m && month ? `${m[3]}-${String(month).padStart(2, "0")}-${m[2]!.padStart(2, "0")}` : undefined;
}

export function fastEntryDates(listed: string) {
  const rank = nthTradingDay(listed, 7), announce = nthTradingDay(listed, 10), last = nthTradingDay(listed, 15);
  const effective = nextTradingDay(last), y = Number(last.slice(0, 4));
  const recon = expiryDay(y, 12), reconEffective = nextTradingDay(recon), december = nthTradingDay(`${y}-12-01`, 1);
  if (effective >= december && effective <= reconEffective)
    return { rank, announce: nthWeekday(y, 12, 5, 2), date: recon, effective: reconEffective, folded: true };
  return { rank, announce, date: last, effective, folded: false };
}

/** Market-wide dates by published rule between two dates, inclusive. */
export function ruleEvents(from: string, through: string): FlowEvent[] {
  const out: FlowEvent[] = [];
  for (let y = Number(from.slice(0, 4)); y <= Number(through.slice(0, 4)); y++) for (let m = 1; m <= 12; m++) {
    const date = expiryDay(y, m);
    if (date < addCalendarDays(from, -40) || date > through) continue;
    const quarter = m % 3 === 0, effective = nextTradingDay(date);
    out.push(quarter
      ? { id: `options_expiry:${date}`, kind: "options_expiry", date, status: "rule", label: "Quarterly option and index futures expiry", source: "https://www.cboe.com/about/hours/",
        who: "Stock options, index options and index futures all expire, and index funds rebalance at the same close: dealers unwind hedges, so prices can pin near big strikes and move more afterwards." }
      : { id: `options_expiry:${date}`, kind: "options_expiry", date, status: "rule", label: "Monthly option expiry", source: "https://www.cboe.com/about/hours/",
        who: "The month's standard options expire: dealers unwind their hedges, so prices can pin near big strikes and move more afterwards." });
    if (!quarter) continue;
    out.push({ id: `index_rebalance:S&P 500:${date}`, kind: "index_rebalance", index: "S&P 500", date, effective, announce: nthWeekday(y, m, 5, 1), status: "rule",
      label: "S&P 500 quarterly rebalance", source: "https://www.spglobal.com/spdji/en/methodology/article/sp-us-indices-methodology/",
      who: "Index funds trade to new share counts and buy or sell any added or removed company at this close. S&P usually announces changes after the close on the first Friday of the month; that date is an estimate." });
    out.push(m === 12
      ? { id: `index_reconstitution:Nasdaq-100:${date}`, kind: "index_reconstitution", index: "Nasdaq-100", date, effective, announce: nthWeekday(y, 12, 5, 2), status: "rule",
        label: "Nasdaq-100 annual reconstitution", source: FAST_ENTRY_SOURCE,
        who: "Funds tracking the Nasdaq-100 buy the additions and sell the removals at this close. Nasdaq announces the list after the close on the second Friday of December; that date is an estimate." }
      : { id: `index_rebalance:Nasdaq-100:${date}`, kind: "index_rebalance", index: "Nasdaq-100", date, effective, status: "rule",
        label: "Nasdaq-100 quarterly review", source: FAST_ENTRY_SOURCE,
        who: "Funds trade to the new weights at this close; under the 2026 rules the review can also add and remove companies by rank." });
  }
  return out.filter(e => e.date >= from && e.date <= through || (e.announce !== undefined && e.announce >= from && e.announce <= through));
}

export function fastEntryEvent(symbol: string, company: string, listed: string, source: string): FlowEvent {
  const d = fastEntryDates(listed);
  return { id: `fast_entry:Nasdaq-100:${symbol}`, kind: "fast_entry", symbol, company, index: "Nasdaq-100", date: d.date, effective: d.effective, announce: d.announce, rank: d.rank,
    status: "estimated", label: `Nasdaq-100 fast entry${d.folded ? " with the December reconstitution" : ""}`, source,
    who: "Funds tracking the Nasdaq-100 must buy at this close if Nasdaq confirms the addition: it needs a full market value in the top 40 of the index.",
    note: `Dates follow Nasdaq's rule from the ${listed} listing day; Nasdaq confirms only on the announcement day. ${FAST_ENTRY_RULE}` };
}

// ---- Prospectus lock-up schedule ----

/** Plain text of a filing page: tags and entities removed, page-break furniture dropped, spaces collapsed. */
export function prospectusText(html: string) {
  return html.replace(/<[^>]*>/g, " ")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n))).replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCharCode(parseInt(n, 16)))
    .replace(/&nbsp;/gi, " ").replace(/&amp;/gi, "&").replace(/&lt;/gi, "<").replace(/&gt;/gi, ">").replace(/&quot;/gi, "\"")
    .replace(/[   ]/g, " ").replace(/[‘’]/g, "'").replace(/[“”]/g, "\"").replace(/[–—]/g, "-")
    .replace(/\s+/g, " ").replace(/\b\d{1,4} Table of Contents\b/g, " ").replace(/\s+/g, " ");
}

export type LockupRow = { date?: string; trigger: string; sharesMillions?: number; conditional: boolean };
const ROW_START = /(?:[A-Z][a-z]+ \d{1,2}, \d{4} \(\d+ ?(?:st|nd|rd|th) day after|\b\d+ ?(?:st|nd|rd|th) day after the|\b(?:The|the) (?:first|second|third) (?:full )?trading day|\bThe earlier of|\bImmediately (?:prior to|after|following))/;
const AMOUNT = /\bup to (?:\(i+\) )?(\d[\d,]*(?:\.\d+)?) (million|billion) (?:additional )?shares/gi;

/** Rows of the "Shares Eligible for Future Sale" unlock table: when shares become sellable and how many (the largest
 * amount in the row, which is the total when the prospectus splits it by class). Rows tied to results stay undated. */
export function parseLockupTable(text: string): LockupRow[] {
  const start = text.search(/available for sale in the public market as follows/i);
  if (start < 0) return [];
  const section = text.slice(start, start + 25_000), rows: LockupRow[] = [];
  let end = 0;
  for (const m of section.matchAll(AMOUNT)) {
    const gap = section.slice(end, m.index), at = gap.search(ROW_START);
    if (rows.length && gap.length > 1500) break;
    const millions = Number(m[1]!.replace(/,/g, "")) * (m[2]!.toLowerCase() === "billion" ? 1000 : 1);
    if (at >= 0 || !rows.length) {
      if (at < 0) break;
      const trigger = gap.slice(at).trim();
      const date = trigger.match(/^([A-Z][a-z]+ \d{1,2}, \d{4}) \(\d+ ?(?:st|nd|rd|th) day after the date of this prospectus\)/)?.[1]
        ?? trigger.match(/^\d+ ?(?:st|nd|rd|th) day after the date of this prospectus \(([A-Z][a-z]+ \d{1,2}, \d{4})\)/)?.[1]
        ?? trigger.match(/^The first trading day following the date of this prospectus \(([A-Z][a-z]+ \d{1,2}, \d{4})\)/)?.[1];
      rows.push({ ...(date && proseDate(date) ? { date: proseDate(date) } : {}), trigger: trigger.slice(0, 300), sharesMillions: millions, conditional: /\bif\b/i.test(gap) });
    } else {
      const row = rows.at(-1)!;
      row.sharesMillions = Math.max(row.sharesMillions ?? 0, millions);
    }
    end = m.index! + m[0].length;
  }
  return rows;
}

/** The exchange named on the cover ("approved to list our Class A common stock on the Nasdaq Global Select Market");
 * only Nasdaq listings can enter the Nasdaq-100. */
export function listingExchange(text: string): "Nasdaq" | "NYSE" | undefined {
  const m = text.slice(0, 8000).match(/\blist(?:ed)? (?:our |its |the )?[^.]{0,120}? on (?:the |The )?(Nasdaq|New York Stock Exchange|NYSE)/i);
  return !m ? undefined : /nasdaq/i.test(m[1]!) ? "Nasdaq" : "NYSE";
}

/** A plain lock-up with no table: the days after the prospectus date that its lock-up paragraph names. */
export function simpleLockupDays(text: string): number | undefined {
  for (const m of text.matchAll(/lock-up[^.]{0,600}?(\d{2,3}) days after the date of this prospectus/gi)) {
    const days = Number(m[1]);
    if (days >= 30 && days <= 400) return days;
  }
  return undefined;
}

export function lockupEvents(symbol: string, company: string, rows: LockupRow[], source: string): FlowEvent[] {
  // Separate rows on one date (staff and a founder, say) are separate holders, so their amounts add up.
  const byDate = new Map<string, LockupRow>();
  for (const r of rows.filter(r => r.date)) {
    const key = `${r.date}${r.conditional ? ":if" : ""}`, seen = byDate.get(key);
    byDate.set(key, seen ? { ...seen, sharesMillions: (seen.sharesMillions ?? 0) + (r.sharesMillions ?? 0) || undefined } : r);
  }
  return [...byDate.values()].map(r => ({
    id: `lockup_expiry:${symbol}:${r.date}${r.conditional ? ":if" : ""}`, kind: "lockup_expiry" as const, symbol, company, date: r.date!, status: "prospectus" as const,
    label: "Lock-up release", source, ...(r.sharesMillions ? { sharesMillions: r.sharesMillions } : {}),
    who: `Insiders, staff and early holders may sell${r.sharesMillions ? ` up to ${millionsText(r.sharesMillions)} shares` : ""} from this day${r.conditional ? ", if the prospectus condition is met" : ""}.`,
  }));
}
export const millionsText = (m: number) => m >= 1000 ? `${+(m / 1000).toFixed(2)} billion` : `${+m.toFixed(1)} million`;

// ---- Calendar view and lead notices ----

export type Role = "holding" | "favorite" | "idea" | "big" | "notice";
const ROLE_WORDS: Record<Role, string> = { holding: "a holding", favorite: "on the Favorites list", idea: "a name with a desk idea in the last 60 days", big: "worth over $100 billion", notice: "a recorded index notice" };
const short = (d: string) => `${MONTHS[Number(d.slice(5, 7)) - 1]!.slice(0, 3)} ${Number(d.slice(8, 10))}`;

export function eventLine(e: FlowEvent, today: string) {
  const name = e.symbol ? `${e.company ?? e.symbol} (${e.symbol})` : e.index ?? "Market";
  const out = (n: number) => n === 0 ? "today" : `${n} trading day${n === 1 ? "" : "s"} out`;
  if (isCompanyEvent(e)) {
    const n = tradingDaysBetween(today, e.date), ago = n < 0 ? `${-n} trading day${n === -1 ? "" : "s"} ago` : out(n);
    const when = e.dateStated ? `expected ${short(e.date)} (${ago}; date stated in the ${e.status === "filing" ? "filing" : "release"})`
      : `${e.status === "filing" ? "filed" : "released"} ${short(e.date)} (${ago}; no date stated, this is the ${e.status === "filing" ? "filing" : "release"} day)`;
    return `${name}: ${e.label}${e.amount ? `, ${e.amount}` : ""}, ${when}. ${e.who} Direction: ${e.direction ?? "likely selling pressure"}.`;
  }
  const key = keyDate(e, today), timing = key === e.date ? out(tradingDaysBetween(today, e.date)) : `announcement ${out(tradingDaysBetween(today, key))}, funds trade ${out(tradingDaysBetween(today, e.date))}`;
  const parts = [
    e.rank && e.rank >= today ? `ranked ${short(e.rank)}` : "",
    e.announce ? `announced ${short(e.announce)} after the close` : "",
    e.kind === "lockup_expiry" ? `sellable from ${short(e.date)}` : e.kind === "options_expiry" ? `expires ${short(e.date)}` : `funds trade at the ${short(e.date)} close`,
    e.effective && e.kind !== "options_expiry" ? `in effect ${short(e.effective)}` : "",
  ].filter(Boolean).join(", ");
  return `${name}: ${e.label}, ${parts} (${timing}; ${e.status === "rule" ? "by published rule" : e.status === "prospectus" ? "from the prospectus" : e.status}). ${e.who}`;
}

/** The nearest date of an event still ahead: its announcement while that is to come, else its trading date. */
export const keyDate = (e: FlowEvent, today: string) => e.announce && e.announce >= today && e.announce < e.date ? e.announce : e.date;

export function flowCalendar(events: FlowEvent[], today: string, days: number, roles: Map<string, Role[]>) {
  const through = addCalendarDays(today, days);
  // A company event dated only by its filing is news for two weeks; its filing day is already past.
  const recent = addCalendarDays(today, -UNDATED_SHOW_DAYS);
  const rows = events.filter(e => (e.date >= today && e.date <= through) || (e.announce !== undefined && e.announce >= today && e.announce <= through)
      || (e.dateStated === false && e.date >= recent && e.date <= through))
    .filter(e => !e.symbol || roles.has(e.symbol))
    .sort((a, b) => keyDate(a, today).localeCompare(keyDate(b, today)) || a.id.localeCompare(b.id))
    .map(e => ({ ...e, tradingDaysOut: tradingDaysBetween(today, keyDate(e, today)), ...(e.symbol ? { covered: roles.get(e.symbol) } : {}), line: eventLine(e, today) }));
  return { today, through, events: rows, ...(through > HOLIDAYS_THROUGH ? { holidayNote: `US market holidays are saved through ${HOLIDAYS_THROUGH}; later dates count weekdays only.` } : {}) };
}

export const NOTICE_DAYS = 10;
const NOTICE_ROLES: Role[] = ["holding", "favorite", "idea"];
/** Dated events for a holding, a Favorite or a name with a recent desk idea that are 10 trading days out or less and
 * not yet told. Market-wide dates never raise a notice; they sit in the morning read. */
/** What a lead was told about an event: a moved date is news again, a status change alone is not. */
export const noticeKey = (e: FlowEvent) => `${e.date}|${e.announce ?? ""}`;
export function dueNotices(events: FlowEvent[], today: string, roles: Map<string, Role[]>, told: Record<string, string>) {
  return events.filter(e => e.symbol && (roles.get(e.symbol) ?? []).some(r => NOTICE_ROLES.includes(r)) && told[e.id] !== noticeKey(e))
    .filter(e => { const n = tradingDaysBetween(today, keyDate(e, today)); return n >= (e.dateStated === false ? -UNDATED_NOTICE_DAYS : 0) && n <= NOTICE_DAYS; })
    .sort((a, b) => keyDate(a, today).localeCompare(keyDate(b, today)));
}
export function noticeText(due: FlowEvent[], today: string, roles: Map<string, Role[]>, limit = 2800) {
  const lines: string[] = [];
  for (const e of due) {
    const why = (roles.get(e.symbol!) ?? []).filter(r => NOTICE_ROLES.includes(r)).map(r => ROLE_WORDS[r]).join(", ");
    const line = `- ${eventLine(e, today)} Covered as ${why}. Source: ${e.source}${e.note ? ` Note: ${e.note}` : ""}`;
    if ([...lines, line].join("\n").length > limit) { lines.push(`- ${due.length - lines.length} more in forced_flow.`); break; }
    lines.push(line);
  }
  return `Forced-flow calendar: ${due.length} dated event${due.length === 1 ? "" : "s"} for names the desk holds or watches ${due.length === 1 ? "is" : "are"} ${NOTICE_DAYS} trading days out or less. Say in the check and the next read who must buy or sell, and whether it changes a call.\n${lines.join("\n")}`;
}
