import { existsSync } from "node:fs";
import { join } from "node:path";
import { config, ownTerms } from "./config";
import { readAgreementsHistory, type AgreementsHistoryEntry } from "./agreements";
import { readWeeklyPage } from "./weekly-page";
import { ownedText, readJournal } from "./idea-journal";
import { readPriceDeliveryProjection } from "./price-delivery";
import { readNotes, type Note } from "./store";
import { readingFillInstant } from "./data/account-readings";
import { sessionInstant } from "./price-watch-model";
import { usRegularCloseMinute } from "./data/volume";
import type { Bar } from "./data/bars";
import type { VerdictTag } from "./note-fields";
import { localClock } from "./level-watch";
import { readBetCardArchive, requireChoiceCard, type ArchivedBetCard } from "./bet-card-archive";
import type { BetCardChoice } from "./note-fields";

export type ChangeRow = { id: string; at: string; kind: "note" | "book" | "plan" | "alarm" | "close" | "fill";
  verdict?: VerdictTag; headline: string; symbol?: string; reference: string };
export type SiteFill = { execId?: string; time: string; symbol: string; side: string; quantity: number; price: number; currency: string; secType?: string };
type AccountClose = { date: string; price: number; verifiedRegularClose: boolean; currency?: string | null };
export type SiteAccountChanges = {
  asOf?: string; fetchedAt?: string; fills?: SiteFill[]; fillsToday?: SiteFill[];
  readingFills?: SiteFill[]; recentTradesLastLive?: { asOf?: string; trades: SiteFill[] };
  holdings?: { symbol: string; dailyHistory?: { closingPrice: AccountClose | null; calendarVerified?: boolean } }[];
};
export type SinceLastLookArgs = { since: string; dataDir?: string; bookRoot?: string; account?: SiteAccountChanges;
  closes?: { symbol: string; bar: Bar }[]; now?: number };
const instant = (s: unknown): s is string => typeof s === "string" && Number.isFinite(Date.parse(s));
const symbol = (s: unknown): s is string => typeof s === "string" && /^[A-Z0-9^][A-Z0-9.^=\-]{0,31}$/.test(s);
const positive = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n) && n > 0;
const isMissing = (e: unknown) => (e as NodeJS.ErrnoException).code === "ENOENT";
function dayStart(day: string) {
  let at = Date.parse(`${day}T12:00:00Z`);
  for (let n = 0; n < 3; n++) {
    const c = localClock(at);
    at += Date.parse(day) - Date.parse(c.day) - c.minute * 60000;
  }
  return at;
}
// A change row speaks to the owner: the note's headline without the analyst/review label a session gives its
// own work; a title unless it is a job's dated stamp; otherwise the note's opening call or sentence.
export function noteLine(note: Pick<Note, "headline" | "title" | "body">): string {
  const withoutAnalyst = (text: string) => text.replace(/^analyst(?:\s+[a-z]+){0,2}\s*:\s*/i, "");
  const headline = withoutAnalyst(note.headline?.trim() ?? "").replace(/^[^:]{0,40}\breview\b[^:]{0,40}:\s*/i, "").trim();
  if (headline) return headline[0]!.toUpperCase() + headline.slice(1);
  if (!note.title.trim()) return "";
  if (!/\d{4}-\d{2}-\d{2}/.test(note.title)) return withoutAnalyst(note.title.replace(/\s+/g, " ").trim());
  const lead = note.body.split(/\n\s*\n/).map(p => p.trim()).find(p => p && !/^(#|\[|!\[|\||>)/.test(p)) ?? "";
  const bold = /\*\*([^*]{12,})\*\*/.exec(lead)?.[1], text = withoutAnalyst((bold ?? lead).replace(/\*\*|__|`/g, "").replace(/\s+/g, " ").trim());
  return /^.{12,}?[.!?](?=\s|$)/.exec(text)?.[0] ?? text;
}
const rowTime = (at: string) => /^\d{4}-\d{2}-\d{2}$/.test(at) ? dayStart(at) : Date.parse(at);

function agreementEntrySymbol(entry: AgreementsHistoryEntry): string | undefined {
  const syms = new Set<string>();
  const scan = (bag: Record<string, unknown> | undefined) => {
    if (!bag || typeof bag !== "object") return;
    for (const val of Object.values(bag)) {
      if (Array.isArray(val)) {
        for (const item of val) {
          const s = item && typeof item === "object" ? (item as { symbol?: unknown }).symbol : undefined;
          if (symbol(s)) syms.add(s);
        }
      } else if (val && typeof val === "object" && symbol((val as { symbol?: unknown }).symbol)) {
        syms.add((val as { symbol: string }).symbol);
      }
    }
  };
  scan(entry.after);
  scan(entry.before);
  return syms.size === 1 ? [...syms][0] : undefined;
}

function asArray(bag: Record<string, unknown> | undefined, key: string): Record<string, unknown>[] {
  if (!bag || typeof bag !== "object") return [];
  const out: Record<string, unknown>[] = [];
  for (const [k, val] of Object.entries(bag)) {
    if (k === key) {
      if (Array.isArray(val)) out.push(...val.filter((x): x is Record<string, unknown> => Boolean(x && typeof x === "object")));
      else if (val && typeof val === "object") out.push(val as Record<string, unknown>);
    } else if (k.startsWith(`${key}:`) && val && typeof val === "object") {
      out.push(val as Record<string, unknown>);
    }
  }
  return out;
}

function firstObj(bag: Record<string, unknown> | undefined, key: string): Record<string, unknown> | undefined {
  return asArray(bag, key)[0];
}

function findChangedItem<T extends Record<string, unknown>>(beforeArr: T[], afterArr: T[], idKey: string): { kind: "added" | "removed" | "updated"; item: T } | null {
  const beforeMap = new Map(beforeArr.map(x => [String(x[idKey] ?? ""), x]));
  const afterMap = new Map(afterArr.map(x => [String(x[idKey] ?? ""), x]));
  for (const [k, item] of afterMap) {
    const prev = beforeMap.get(k);
    if (!prev) return { kind: "added", item };
    if (JSON.stringify(prev) !== JSON.stringify(item)) return { kind: "updated", item };
  }
  for (const [k, item] of beforeMap) {
    if (!afterMap.has(k)) return { kind: "removed", item };
  }
  return null;
}

/** Plain human-readable description of an agreement change, with NO IDs, revisions or actors. */
export function describeAgreementHistoryEntry(entry: AgreementsHistoryEntry): { title: string; detail: string; symbol?: string } {
  const sym = agreementEntrySymbol(entry);
  const before = entry.before, after = entry.after;

  const planChange = findChangedItem(asArray(before, "plan"), asArray(after, "plan"), "id")
    ?? (firstObj(after, "plan") ? { kind: "updated" as const, item: firstObj(after, "plan")! }
      : firstObj(before, "plan") ? { kind: "removed" as const, item: firstObj(before, "plan")! } : null);
  if (planChange && typeof planChange.item.title === "string") {
    const titleText = planChange.item.title.trim();
    const cond = typeof planChange.item.condition === "string" && planChange.item.condition.trim() ? planChange.item.condition.trim() : "";
    const title = planChange.kind === "removed" ? `Plan step removed: ${titleText}` : `Plan changed: ${titleText}`;
    const detail = cond ? `${title} — ${cond}` : title;
    const stepSym = symbol(planChange.item.symbol) ? planChange.item.symbol : sym;
    return { title, detail, ...(stepSym ? { symbol: stepSym } : {}) };
  }

  const lvlChange = findChangedItem(asArray(before, "levels"), asArray(after, "levels"), "id")
    ?? (firstObj(after, "levels") ? { kind: "updated" as const, item: firstObj(after, "levels")! }
      : firstObj(before, "levels") ? { kind: "removed" as const, item: firstObj(before, "levels")! } : null);
  if (lvlChange && typeof lvlChange.item.symbol === "string") {
    const s = lvlChange.item.symbol;
    const op = typeof lvlChange.item.op === "string" ? lvlChange.item.op : "";
    const lv = typeof lvlChange.item.level === "number" ? String(lvlChange.item.level) : "";
    const terms = [op, lv].filter(Boolean).join(" ");
    const title = lvlChange.kind === "removed" ? `Alarm removed: ${s}${terms ? ` ${terms}` : ""}` : `Alarm changed: ${s}${terms ? ` ${terms}` : ""}`;
    const note = typeof lvlChange.item.note === "string" ? lvlChange.item.note.trim() : "";
    return { title, detail: note ? `${title} — ${note}` : title, symbol: s };
  }

  const ruleChange = findChangedItem(asArray(before, "rules"), asArray(after, "rules"), "id")
    ?? (firstObj(after, "rules") ? { kind: "updated" as const, item: firstObj(after, "rules")! }
      : firstObj(before, "rules") ? { kind: "removed" as const, item: firstObj(before, "rules")! } : null);
  if (ruleChange && typeof ruleChange.item.summary === "string") {
    const sum = ruleChange.item.summary.trim();
    const title = ruleChange.kind === "removed" ? `Rule removed: ${sum}` : `Rule agreed: ${sum}`;
    return { title, detail: title, ...(sym ? { symbol: sym } : {}) };
  }

  const lblChange = findChangedItem(asArray(before, "labels"), asArray(after, "labels"), "symbol")
    ?? (firstObj(after, "labels") ? { kind: "updated" as const, item: firstObj(after, "labels")! } : null);
  if (lblChange && typeof lblChange.item.symbol === "string") {
    const s = lblChange.item.symbol;
    const bucket = typeof lblChange.item.label === "string" ? lblChange.item.label : "updated";
    const call = typeof lblChange.item.call === "string" ? lblChange.item.call.trim() : "";
    const title = `${s} bucket set to ${bucket}`;
    return { title, detail: call ? `${title}: ${call}` : title, symbol: s };
  }

  const potChange = findChangedItem(asArray(before, "pots"), asArray(after, "pots"), "pot")
    ?? (firstObj(after, "pots") ? { kind: "updated" as const, item: firstObj(after, "pots")! } : null);
  if (potChange && typeof potChange.item.capPct === "number") {
    const title = `Play pot limit updated to ${potChange.item.capPct}%`;
    return { title, detail: title };
  }

  const betChange = findChangedItem(asArray(before, "bets"), asArray(after, "bets"), "id")
    ?? (firstObj(after, "bets") ? { kind: "updated" as const, item: firstObj(after, "bets")! } : null);
  if (betChange && typeof betChange.item.name === "string") {
    const title = `Bet cap updated: ${betChange.item.name.trim()}`;
    return { title, detail: title };
  }

  const evtChange = findChangedItem(asArray(before, "events"), asArray(after, "events"), "id")
    ?? (firstObj(after, "events") ? { kind: "updated" as const, item: firstObj(after, "events")! } : null);
  if (evtChange && typeof evtChange.item.note === "string") {
    const title = evtChange.kind === "removed" ? `Event watch removed: ${evtChange.item.note.trim()}` : `Event watch updated: ${evtChange.item.note.trim()}`;
    return { title, detail: title };
  }

  const stressChange = findChangedItem(asArray(before, "stress"), asArray(after, "stress"), "subject")
    ?? (firstObj(after, "stress") ? { kind: "updated" as const, item: firstObj(after, "stress")! } : null);
  if (stressChange && typeof stressChange.item.subject === "string") {
    const title = `Stress watch updated: ${stressChange.item.subject.trim()}`;
    return { title, detail: title };
  }

  const spChange = findChangedItem(asArray(before, "standingPlanOverrides"), asArray(after, "standingPlanOverrides"), "planId")
    ?? (firstObj(after, "standingPlanOverrides") ? { kind: "updated" as const, item: firstObj(after, "standingPlanOverrides")! } : null);
  if (spChange && typeof spChange.item.words === "string") {
    const title = `Standing plan ${String(spChange.item.status ?? "updated")}: ${spChange.item.words.trim()}`;
    return { title, detail: title };
  }

  if (entry.ownerWords?.trim()) {
    const title = `Plan changed: ${entry.ownerWords.trim()}`;
    return { title, detail: title, ...(sym ? { symbol: sym } : {}) };
  }
  const title = sym ? `Plan changed for ${sym}` : "Plan changed";
  return { title, detail: title, ...(sym ? { symbol: sym } : {}) };
}

function latestWeeklyDecision(decided: string): { date: string; text: string } | null {
  let latest: { date: string; text: string } | null = null;
  for (const raw of decided.split(/\r?\n/)) {
    const m = raw.trim().match(/^[-*]\s+(\d{4}-\d{2}-\d{2})\s*[:—–-]\s*(.+)$/);
    if (!m) continue;
    const date = m[1]!, text = m[2]!.trim();
    if (!text) continue;
    if (!latest || date >= latest.date) latest = { date, text };
  }
  return latest;
}

/** Pure read-time projection: never acknowledges notes or alarms, polls a broker,
 * refreshes a price, writes a baseline, or claims that an alarm was an execution. */
export function readSinceLastLook(args: SinceLastLookArgs): { rows: ChangeRow[]; warnings: string[] } {
  const root = args.dataDir ?? config().dataDir, now = args.now ?? Date.now(), since = Date.parse(args.since);
  if (!Number.isFinite(since) || !Number.isFinite(now)) return { rows: [], warnings: ["Invalid change window; provide a dated since time."] };
  const rows = new Map<string, ChangeRow>(), warnings: string[] = [];
  const add = (row: ChangeRow) => {
    if (!row.headline.trim()) return;
    if (/^\d{4}-\d{2}-\d{2}$/.test(row.at) && instant(row.at)) {
      // A civil chapter/event date has no intraday ordering. Include overlapping
      // days and disclose that uncertainty instead of inventing a UTC edit time.
      const nextDay = new Date(Date.parse(row.at) + 864e5).toISOString().slice(0, 10);
      if (dayStart(nextDay) > since && dayStart(row.at) <= now) {
        rows.set(row.id, row);
        warnings.push("Some changes have only a local date; their order within that day is unknown.");
      }
      return;
    }
    const at = Date.parse(row.at);
    if (Number.isFinite(at) && at > since && at <= now) rows.set(row.id, row);
  };
  try {
    // A note proposes or explains; "Plan changed" comes only from agreements-history.jsonl (below).
    // Tool requests are addressed to the builders (AGENTS.md), not to the owner.
    for (const note of readNotes(root)) if (!/^Tool request\b/i.test(note.title)) add({ id: `note:${note.file}`, at: note.metadataUpdatedAt ?? note.createdAt, kind: "note",
      ...(note.bookImpact === "needs-you" ? { verdict: "needs-you" as const } : note.bookImpact === "none" ? { verdict: "changes-nothing" as const } : {}),
      headline: noteLine(note), ...(note.symbols.length === 1 ? { symbol: note.symbols[0] } : {}), reference: `notes/${note.file}` });
  } catch { warnings.push("Notes unavailable; their changes could not be read."); }
  try {
    for (const entry of readAgreementsHistory(root)) {
      if (entry.op === "init" || entry.op === "migrate" || entry.op === "activate") continue;
      const desc = describeAgreementHistoryEntry(entry);
      add({ id: `agreement:${entry.revision}:${entry.txId}`, at: entry.at, kind: "plan", verdict: "plan-changed",
        headline: desc.title, ...(desc.symbol ? { symbol: desc.symbol } : {}), reference: "agreements.json" });
    }
  } catch { warnings.push("Agreement history unavailable; plan changes could not be read."); }
  try {
    const weekly = readWeeklyPage(root);
    if (weekly && "unavailable" in weekly) warnings.push("Weekly page unavailable; its date could not be read.");
    else if (weekly) {
      const dec = latestWeeklyDecision(weekly.decided);
      add({ id: `weekly:${dec?.date ?? weekly.date}`, at: dec?.date ?? weekly.date, kind: "book",
        headline: dec ? `${weekly.title}: ${dec.text}` : `${weekly.title}: weekly page updated.`, reference: weekly.path });
    }
  } catch { warnings.push("Weekly page unavailable; its date could not be read."); }
  try {
    const journal = readJournal(root), delivery = readPriceDeliveryProjection(journal, now);
    if (journal.integrity.length || delivery.invalidRecords.length) warnings.push("Alarm journal has incomplete or invalid records; available deliveries are shown.");
    for (const row of delivery.rows) if (row.state === "accepted" && row.terminal) add({
      id: `alarm:${row.packet.key}`, at: row.terminal.at, kind: "alarm", verdict: "needs-you",
      headline: `${row.packet.decision.symbol} reached its agreed alarm.`, symbol: row.packet.decision.symbol, reference: row.terminal.id,
    });
  } catch { warnings.push("Alarm journal unavailable; accepted deliveries could not be read."); }
  // Older Book watchers retain only the event day, not a delivery timestamp.
  // Keep that precision rather than pretending that today's read delivered it.
  for (const file of ["level-watch-state.json", "event-watch-state.json"]) {
    try {
      const path = join(root, file); if (!existsSync(path)) continue;
      const state = JSON.parse(ownedText(path));
      if (state.version !== 1 || !Array.isArray(state.notices)) throw new Error();
      for (const n of state.notices) {
        if (!n || typeof n.id !== "string" || typeof n.text !== "string" || !n.channels) { warnings.push(`${file}: invalid notice omitted.`); continue; }
        if (!["accepted", "accepted_without_reply_link"].includes(n.channels.telegram)) continue;
        if (!instant(n.day)) { warnings.push(`${file}: delivered notice has no event time; omitted.`); continue; }
        // Level notices now save when the price crossed; older ones keep their day.
        add({ id: `${file}:${n.id}`, at: typeof n.at === "string" && instant(n.at) ? n.at : n.day, kind: n.kind === "held" || n.kind === "confirmed" ? "close" : "alarm",
          headline: n.text,
          ...(symbol(n.symbol) ? { symbol: n.symbol } : {}), reference: file });
      }
    } catch { warnings.push(`${file} unavailable; Book alarm history could not be read.`); }
  }
  const account = args.account;
  if (account) {
    const readingAt = account.fetchedAt ?? account.asOf;
    // An undated bag of fills cannot establish an account observation. Individual
    // execution instants still decide the window, never the reading's fetch time.
    if (!instant(readingAt) || Date.parse(readingAt) > now) warnings.push("Account reading has no valid observation date; fills omitted.");
    else {
      const fills = [...(account.fills ?? []), ...(account.fillsToday ?? []), ...(account.readingFills ?? []), ...(account.recentTradesLastLive?.trades ?? [])];
      for (const fill of fills) {
        const at = readingFillInstant(fill);
        if (!at) { warnings.push("Account fill has no unambiguous execution time; omitted."); continue; }
        if (!symbol(fill.symbol) || !positive(fill.quantity) || !Number.isFinite(fill.price) || fill.price < 0 || typeof fill.side !== "string" || typeof fill.currency !== "string") {
          warnings.push("Invalid account fill omitted."); continue;
        }
        const key = fill.execId || JSON.stringify([at, fill.symbol, fill.side, fill.quantity, fill.price, fill.currency, fill.secType ?? null]);
        add({ id: `fill:${key}`, at, kind: "fill", verdict: "you-did", headline: `${fill.symbol}: ${fill.side.toLowerCase()} ${fill.quantity} at ${fill.price} ${fill.currency}.`,
          symbol: fill.symbol, reference: "account" });
      }
    }
  }
  const closes: { symbol: string; bar: Bar }[] = [...(args.closes ?? []), ...(account?.holdings ?? []).flatMap(h => {
    const c = h.dailyHistory?.closingPrice;
    return c?.verifiedRegularClose && c.currency === "USD" && h.dailyHistory?.calendarVerified !== false ? [{ symbol: h.symbol, bar: { date: c.date, close: c.price, complete: true,
      provenance: { source: "account-daily-history", session: "regular", currency: "USD", adjustment: "verified" } } satisfies Bar }] : [];
  })];
  for (const { symbol: sym, bar } of closes) {
    const minute = usRegularCloseMinute(bar.date), p = bar.provenance;
    if (!symbol(sym) || !positive(bar.close) || bar.complete !== true || p?.session !== "regular" || p.currency !== "USD"
      || p.calendar === "venue_unverified" || !p.source || p.source === "local-history-unknown" || !p.adjustment || p.adjustment === "unknown" || minute === undefined) continue;
    const at = sessionInstant(bar.date, minute);
    if (!Number.isFinite(at) || at > now) continue;
    add({ id: `close:${sym}:${bar.date}`, at: new Date(at).toISOString(), kind: "close",
      headline: `${sym} closed at ${bar.close}.`, symbol: sym, reference: `market-history/${sym}/${bar.date}` });
  }
  return { rows: [...rows.values()].sort((a, b) => rowTime(b.at) - rowTime(a.at) || a.id.localeCompare(b.id)), warnings: [...new Set(warnings)] };
}

export function readLevelObservations(dataDir = config().dataDir) {
  // at is the quote's own time (Unix ms). source and the dated previous close are optional additions.
  const observations: Record<string, { price: number; at: number; source?: "marketdata" | "yahoo"; previousClose?: number; previousCloseDate?: string }> = {}, warnings: string[] = [];
  try {
    const state = JSON.parse(ownedText(join(dataDir, "level-watch-state.json")));
    if (state.version !== 1 || state.observations !== undefined && (!state.observations || typeof state.observations !== "object" || Array.isArray(state.observations))) throw new Error();
    for (const [sym, value] of Object.entries(state.observations ?? {})) {
      const p = value as { price?: unknown; at?: unknown; source?: unknown; previousClose?: unknown; previousCloseDate?: unknown } | null;
      if (!symbol(sym) || !p || !positive(p.price) || !positive(p.at) || p.at > Date.now()) { warnings.push(`Invalid level observation omitted: ${sym}.`); continue; }
      if (p.source !== "marketdata" && !ownTerms("yahoo")) continue;
      observations[sym] = { price: p.price, at: p.at,
        ...(p.source === "marketdata" || p.source === "yahoo" ? { source: p.source } : {}),
        ...(positive(p.previousClose) && typeof p.previousCloseDate === "string" && /^\d{4}-\d{2}-\d{2}$/.test(p.previousCloseDate) ? { previousClose: p.previousClose, previousCloseDate: p.previousCloseDate } : {}) };
    }
  } catch (e) { if (!isMissing(e)) warnings.push("Level observations unavailable; watcher state could not be read."); }
  return { observations, warnings };
}

export type RecordedBetCardChoice = BetCardChoice & { basis: "owner-stated"; noteFile: string; recordedAt: string };
export function readBetCards(dataDir = config().dataDir, limit = 20) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new Error("Bet card limit must be 1 to 100.");
  const archive = readBetCardArchive(dataDir), warnings = [...archive.warnings];
  const history = new Map<ArchivedBetCard, RecordedBetCardChoice[]>();
  try {
    for (const note of archive.cards.length ? readNotes(dataDir) : []) {
      if (!note.betCardChoice || note.source !== "interactive") continue;
      try {
        if (!note.body.trim() || !instant(note.createdAt)) throw new Error("Bet card choice: note words or recorded time unavailable.");
        const card = requireChoiceCard(note.betCardChoice, archive), rows = history.get(card) ?? [];
        rows.push({ ...note.betCardChoice, basis: "owner-stated", noteFile: note.file, recordedAt: note.createdAt });
        history.set(card, rows);
      } catch (e) { warnings.push((e as Error).message); }
    }
  } catch (e) { if (!isMissing(e)) warnings.push("Bet card choices unavailable; notes could not be read."); }
  const cards = [...archive.cards].sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp)).slice(0, limit).map(card => {
    // Only interactive note records supply choices. Old/imported archive fields,
    // the desk lean and market probabilities cannot lend owner authority.
    const { ownerChoice: _, ownerChoiceHistory: __, ...plain } = card;
    const rows = history.get(card); if (!rows?.length) return plain;
    rows.sort((a, b) => Date.parse(b.choiceAt) - Date.parse(a.choiceAt) || Date.parse(b.recordedAt) - Date.parse(a.recordedAt) || a.noteFile.localeCompare(b.noteFile));
    const latest = rows[0]!;
    const conflict = rows.some(r => r.choice !== latest.choice && Date.parse(r.choiceAt) === Date.parse(latest.choiceAt) && Date.parse(r.recordedAt) === Date.parse(latest.recordedAt));
    if (conflict) warnings.push("Bet card choice: conflicting choices share the same time; no latest choice shown.");
    return { ...plain, ...(!conflict ? { ownerChoice: latest } : {}), ownerChoiceHistory: rows };
  });
  return { cards, warnings };
}
