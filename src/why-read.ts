import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readLeadersSessions, type LeadersDirection, type LeadersFlag, type LeadersRow, type LeadersView, type LeadersWhyRead } from "./leaders";
import { readNotes } from "./store";
import { readJournal } from "./idea-journal";
import { deskTimeZone } from "./config";

export type WhyReadItem = LeadersWhyRead & { status: "done" | "not-read"; row?: WhyReadRow };
type WhyReadState = { version: 1; items: Record<string, WhyReadItem> };
export type WhyReadRow = Omit<LeadersFlag, "id" | "flag" | "sessionDate" | "isNew" | "since" | "whyRead"> & {
  flags: Pick<LeadersFlag, "id" | "flag" | "sessionDate" | "since" | "metrics">[];
};
export type WhyReadContext = { date: string | null; disclaimer: string; rows: WhyReadRow[]; readAt?: string };
const statePath = (dataDir: string) => join(dataDir, "leaders", "why-read-state.json");

export function readWhyReadState(dataDir: string): WhyReadState {
  const file = statePath(dataDir);
  if (!existsSync(file)) return { version: 1, items: {} };
  const state = JSON.parse(readFileSync(file, "utf8"));
  if (state?.version !== 1 || !state.items || Array.isArray(state.items) || typeof state.items !== "object"
    || Object.values(state.items).some((item: any) => !item || !["done", "not-read"].includes(item.status)
      || item.notePaths !== undefined && (!Array.isArray(item.notePaths) || item.notePaths.some((p: unknown) => typeof p !== "string"))
      || item.reason !== undefined && typeof item.reason !== "string")) throw new Error("Invalid why-read state; retained without starting a model.");
  return state;
}
export function saveWhyReadState(dataDir: string, state: WhyReadState) {
  mkdirSync(join(dataDir, "leaders"), { recursive: true, mode: 0o700 });
  const file = statePath(dataDir), temporary = `${file}.${crypto.randomUUID()}.tmp`;
  writeFileSync(temporary, JSON.stringify(state) + "\n", { mode: 0o600, flag: "wx" });
  renameSync(temporary, file);
}

const priority = (row: WhyReadRow) => row.held ? row.direction === "sell" ? 0 : 1
  : row.watchlist ? 2 : row.kind === "group" ? 3 : row.kind === "index" || row.kind === "cross-asset" ? 4 : 5;
const strength = (row: WhyReadRow) => row.direction === "buy" ? row.metrics.percentile60d ?? 0 : 100 - (row.metrics.percentile60d ?? 100);

/** A name with several new flags gets one read per direction; no flag loses its occurrence id. */
export function selectWhyReads(view: LeadersView, watching: WhyReadRow[] = [], now = new Date().toISOString()): WhyReadContext {
  const rows = new Map<string, WhyReadRow>();
  for (const f of [...view.flags].sort((a, b) => b.sessionDate.localeCompare(a.sessionDate))) {
    if (!f.isNew || f.whyRead.status !== "pending") continue;
    const key = `${f.kind}:${f.key}:${f.direction}`;
    const { id, flag, sessionDate, isNew, since, whyRead, ...identity } = f;
    const row = rows.get(key) ?? { ...identity, flags: [] };
    if (!row.flags.some(old => old.id === id)) row.flags.push({ id, flag, sessionDate, since, metrics: f.metrics });
    rows.set(key, row);
  }
  for (const watched of watching) {
    const key = `${watched.kind}:${watched.key}:${watched.direction}`, current = rows.get(key);
    if (current) for (const flag of watched.flags) { if (!current.flags.some(f => f.id === flag.id)) current.flags.push(flag); }
    else rows.set(key, watched);
  }
  return { date: view.asOf, disclaimer: view.disclaimer, readAt: now, rows: [...rows.values()]
    .sort((a, b) => priority(a) - priority(b) || strength(b) - strength(a) || a.key.localeCompare(b.key) || a.direction.localeCompare(b.direction)).slice(0, 8) };
}

/** Expiry is in stored trading sessions, including holidays and missing collector nights correctly. */
export function expireWhyReads(dataDir: string, view: LeadersView) {
  const state = readWhyReadState(dataDir);
  let changed = false;
  for (const f of view.flags) if (!state.items[f.id] && view.sessions.filter(s => s > f.since).length >= 3) {
    state.items[f.id] = { status: "not-read", reason: "Not read within three stored sessions." };
    changed = true;
  }
  if (changed) saveWhyReadState(dataDir, state);
}

/** Use raw stored sessions: the five-session display deliberately cannot age a weekly watch. */
export function dueWhyReadWatches(dataDir: string, through: string, now = new Date().toISOString()) {
  const state = readWhyReadState(dataDir), sessions = readLeadersSessions(dataDir, through, 11), latest = sessions.at(-1);
  const due = new Map<string, WhyReadRow>(); let changed = false;
  for (const item of Object.values(state.items)) {
    if (item.status !== "done" || item.verdict?.reason !== "none" || !item.row) continue;
    const row = item.row;
    const carriesFlag = (s: typeof latest) => s?.rows.some(r => r.kind === row.kind && r.key === row.key && r.flags.some(f => f.direction === row.direction));
    const last = sessions.findLast(carriesFlag)?.asOf ?? item.lastFlagSession;
    if (last && last !== item.lastFlagSession) { item.lastFlagSession = last; changed = true; }
    const dropped = !!last && sessions.filter(s => s.asOf > last).length >= 10;
    if (item.watchStatus !== (dropped ? "dropped" : "watching")) { item.watchStatus = dropped ? "dropped" : "watching"; changed = true; }
    if (!dropped && carriesFlag(latest) && item.nextReadAt && item.nextReadAt <= now) {
      const key = `${row.kind}:${row.key}:${row.direction}`;
      const merged = due.get(key) ?? { ...row, flags: [] };
      for (const flag of row.flags) if (!merged.flags.some(f => f.id === flag.id)) merged.flags.push(flag);
      const current = latest!.rows.find(r => r.kind === row.kind && r.key === row.key)!;
      Object.assign(merged, { metrics: current.metrics, held: current.held, watchlist: current.watchlist, universe: current.universe }); due.set(key, merged);
    }
  }
  if (changed) saveWhyReadState(dataDir, state);
  return [...due.values()];
}

export function nextMorning(now: string) {
  const zone = deskTimeZone(), day = new Intl.DateTimeFormat("en-CA", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(now));
  const morning = (date: string) => {
    const noon = new Date(`${date}T12:00:00Z`);
    const hour = Number(new Intl.DateTimeFormat("en-GB", { timeZone: zone, hour: "2-digit", hourCycle: "h23" }).format(noon));
    return new Date(Date.parse(`${date}T07:00:00Z`) - (hour - 12) * 3600000).toISOString();
  };
  return morning(day) > now ? morning(day) : morning(new Date(Date.parse(`${day}T12:00:00Z`) + 86400000).toISOString().slice(0, 10));
}

/** Forecast the capped Tuesday–Saturday queue; eight reads must not promise eight calls tonight. */
function dateDueChecks(state: WhyReadState, now: string) {
  const rows = new Map<string, WhyReadItem[]>();
  for (const item of Object.values(state.items)) if (item.row && item.check && item.check.status !== "done") {
    const key = `${item.row.kind}:${item.row.key}:${item.row.direction}`;
    rows.set(key, [...rows.get(key) ?? [], item]);
  }
  const ordered = [...rows.values()].sort((a, b) => Number(b[0]!.row!.held) - Number(a[0]!.row!.held)
    || Number(b[0]!.row!.watchlist) - Number(a[0]!.row!.watchlist)
    || (a[0]!.lastReadAt ?? "").localeCompare(b[0]!.lastReadAt ?? "") || a[0]!.row!.key.localeCompare(b[0]!.row!.key));
  let morning = nextMorning(now);
  const advance = () => { morning = nextMorning(new Date(Date.parse(morning) + 3600000).toISOString()); };
  const tradingMorning = () => { while (![2, 3, 4, 5, 6].includes(new Date(morning).getUTCDay())) advance(); };
  tradingMorning();
  ordered.forEach((items, index) => {
    if (index && index % 3 === 0) { advance(); tradingMorning(); }
    for (const item of items) if (item.check!.status === "due" && (!item.check!.dueAt || item.check!.dueAt > now)) item.check!.dueAt = morning;
  });
}

export const whyReadTitle = (row: WhyReadRow, date: string | null) => `Why-read: ${row.name} ${row.direction === "buy" ? "leading" : "weakening"}, ${date}`;

/** Only this successful run's published row notes complete flags; missing rows remain pending. */
export function completeWhyReads(dataDir: string, context: WhyReadContext, publishedPaths: string[], terminal = "") {
  const state = readWhyReadState(dataDir), published = new Set(publishedPaths);
  // Only JSON from the terminal protocol is read. Note prose never decides a stage.
  if (!terminal.startsWith("WHY_READ_VERDICTS: ")) return 0;
  let verdicts: unknown;
  try { verdicts = JSON.parse(terminal.slice("WHY_READ_VERDICTS: ".length)); } catch { return 0; }
  if (!Array.isArray(verdicts)) return 0;
  const notes = readNotes(dataDir).filter(n => published.has(`notes/${n.file}`) && n.job === "why-read"
    && n.source === "background" && n.bookImpact === "none" && n.headline?.trim());
  let completed = 0;
  for (const row of context.rows) {
    const entries = verdicts.filter(v => v?.key === row.key && v?.kind === row.kind && v?.direction === row.direction);
    if (entries.length !== 1) continue;
    const v = entries[0];
    if (!['found', 'none'].includes(v.reason) || (v.reason === 'found' ? !['holds', 'fails', 'unclear'].includes(v.business) : v.business !== undefined)) continue;
    const matched = notes.filter(n => n.title === whyReadTitle(row, context.date)
      && (!row.symbol || n.symbols.includes(row.symbol)));
    if (!matched.length) continue;
    const ids = new Set(row.flags.map(f => f.id));
    // A new occurrence can explain an older weekly watch on the same directional row.
    // Update that watch too, so it cannot launch a duplicate pair a week later.
    for (const [id, item] of Object.entries(state.items)) if (item.status === "done" && item.row?.kind === row.kind
      && item.row.key === row.key && item.row.direction === row.direction) ids.add(id);
    for (const id of ids) {
      const flag = row.flags.find(f => f.id === id) ?? row.flags[0]!;
      const old = state.items[id];
      if (old?.notePaths?.some(p => matched.some(n => p === `notes/${n.file}`))) continue;
      const readAt = context.readAt ?? new Date().toISOString();
      state.items[id] = { status: "done", row, notePaths: matched.map(n => `notes/${n.file}`), reason: matched.at(-1)!.headline!,
        verdict: { reason: v.reason, ...(v.business ? { business: v.business } : {}) }, lastReadAt: readAt,
        lastFlagSession: flag.sessionDate, ...(v.reason === "none" ? { watchStatus: "watching", nextReadAt: new Date(Date.parse(readAt) + 7 * 86400000).toISOString() } : {}),
        ...(v.reason === "found" && v.business === "holds" ? { check: { status: "due", dueAt: nextMorning(readAt) } } : {}) };
      completed++;
    }
  }
  if (completed) { dateDueChecks(state, context.readAt ?? new Date().toISOString()); saveWhyReadState(dataDir, state); }
  return completed;
}

/** `verdict.business` judges the flag's own directional case (jobs/why-read.md): on a weakening row "fails" means
 * the business re-check found no deterioration, so the words name whose case failed, never "the business failed". */
export function whyReadStage(read: LeadersWhyRead, direction?: LeadersDirection) {
  if (read.status !== "done") return read.status === "not-read" ? "not-read" : "why-read pending";
  if (read.verdict?.reason === "none") return read.watchStatus === "dropped" ? "no reason yet (watch ended after ten sessions without a flag)" : `no reason yet (re-read on ${read.nextReadAt?.slice(0, 10) ?? "date unavailable"})`;
  if (read.check?.status === "done") return read.check.verdict === "agree" ? "reviewed call (see linked idea)" : "reviewed: proposed call rejected; standing call holds";
  if (read.check) return `checking (call by ${read.check.dueAt ?? "date unavailable"})${read.check.lastFailure
    ? `; the ${read.check.lastFailure.job === "why-review" ? "review" : "check"} run of ${read.check.lastFailure.at.slice(0, 10)} failed: ${read.check.lastFailure.reason}` : ""}`;
  const fails = read.verdict?.business === "fails";
  if (direction === "sell") return fails ? "case for selling failed: the business re-check found no deterioration; no trade" : "case for selling unclear; no trade";
  if (direction === "buy") return fails ? "case for buying failed: the business does not back the move; no trade" : "case for buying unclear; no trade";
  return fails ? "the flag's case failed; no trade" : "the flag's case unclear; no trade";
}

/** State also holds a frozen row for weekly reads; never duplicate that row in tool displays. */
export function whyReadSummary({ status, notePaths, reason, verdict, nextReadAt, lastReadAt, lastFlagSession, watchStatus, check }: LeadersWhyRead): LeadersWhyRead {
  return { status, notePaths, reason, verdict, nextReadAt, lastReadAt, lastFlagSession, watchStatus, check };
}

/** sectors' stored-only digest. A replay week held about 160 flags, 85 KB in the per-flag form. So: one row per
 * name and direction with a few numbers, its stage, notes and any reviewed call's trade lines (about 22 KB).
 * Favorites and universe rows that are neither new nor under an open watch or check stay out; holdings and groups
 * always show. Full measures stay in the Angles pack (leaders.md); a call's reasoning stays in its idea and notes. */
export function compactLeaders(view: LeadersView, dataDir?: string) {
  const calls = dataDir ? readJournal(dataDir).ideas : [];
  const r1 = (n: number | undefined) => n === undefined ? undefined : Math.round(n * 10) / 10;
  const open = (w: LeadersWhyRead) => w.watchStatus === "watching" || !!w.check && w.check.status !== "done";
  const rows = new Map<string, LeadersFlag[]>();
  for (const f of view.flags) {
    if (f.kind === "stock" && !f.held && !f.isNew && !open(f.whyRead)) continue;
    const key = `${f.kind}:${f.key}:${f.direction}`;
    rows.set(key, [...rows.get(key) ?? [], f]);
  }
  const metrics = ({ metrics: m }: LeadersRow) => ({ return20d: r1(m.return20d), return60d: r1(m.return60d), excessQqq60d: r1(m.excessQqq60d), above200d: m.above200d });
  return { asOf: view.asOf, sessions: view.sessions, disclaimer: view.disclaimer,
    fields: "One row per name and direction. pct60 is the stock's 60-session percentile across the universe (pctChange5 its five-session change); rank60 is a group's 60-session rank (rankChange5: positive means it rose); an index or other asset carries return20d and pct20dHistory, where that return sits among its own 20-session returns of up to five years; xsQqq60 is the 60-session excess over the Nasdaq 100 fund in percentage points. Full measures: the Angles pack's leaders.md.",
    groups: view.groups.map(r => ({ key: r.key, name: r.name, ...(r.held ? { held: true } : {}), rank60: r.metrics.rank60d,
      rankChange5: r.metrics.rank60dChange5, rankChange20: r.metrics.rank60dChange20, xsQqq60: r1(r.metrics.excessQqq60d) })),
    flags: [...rows.values()].map(fs => {
      const newest = fs.reduce((a, b) => b.since > a.since || b.since === a.since && b.sessionDate > a.sessionDate ? b : a), m = newest.metrics;
      const group = newest.kind === "group", asset = newest.kind === "index" || newest.kind === "cross-asset";
      const reads = fs.map(f => f.whyRead);
      const ideaIds = new Set(reads.flatMap(w => w.check?.status === "done" ? w.check.ideaIds ?? [] : []));
      const notes = [...new Set(reads.flatMap(w => [...w.notePaths ?? [], ...[w.check?.checkNote, w.check?.reviewNote].filter((p): p is string => !!p)]))];
      const reason = reads.map(w => w.reason).filter(Boolean).at(-1);
      return { key: newest.key, kind: newest.kind, name: newest.name, ...(newest.symbol && newest.symbol !== newest.key ? { symbol: newest.symbol } : {}),
        ...(newest.held ? { held: true } : {}), ...(newest.watchlist ? { watchlist: true } : {}), direction: newest.direction,
        flags: [...new Set(fs.map(f => f.flag))], since: fs.map(f => f.since).sort()[0], lastSeen: fs.map(f => f.sessionDate).sort().at(-1), isNew: fs.some(f => f.isNew),
        // Groups carry a rank, stocks a percentile and indexes or other assets their 20-session return against their
        // own history; the absent pairs stay undefined and drop out of JSON.
        rank60: group ? m.rank60d : undefined, rankChange5: group ? m.rank60dChange5 : undefined,
        pct60: group || asset ? undefined : r1(m.percentile60d), pctChange5: group || asset ? undefined : r1(m.percentileChange5),
        return20d: asset ? r1(m.return20d) : undefined, pct20dHistory: asset ? r1(m.return20dPercentile5y) : undefined,
        xsQqq60: r1(m.excessQqq60d), stage: whyReadStage(newest.whyRead, newest.direction), ...(reason ? { reason } : {}), ...(notes.length ? { notes } : {}),
        ...(ideaIds.size ? { call: calls.filter(i => ideaIds.has(i.id)).map(i => ({ id: i.id, symbol: i.symbol, action: i.action, sizePctNav: i.sizePctNav,
          entryMin: i.entryMin, entryMax: i.entryMax, exitPrice: i.exitPrice, horizonDays: i.horizonDays, verdict: i.verdict })) } : {}) };
    }),
    indexes: view.indexes.map(r => ({ key: r.key, symbol: r.symbol, name: r.name, ...metrics(r), ...(r.unavailable ? { unavailable: r.unavailable } : {}) })),
    crossAssets: view.crossAssets.map(r => ({ key: r.key, symbol: r.symbol, name: r.name, ...metrics(r), ...(r.unavailable ? { unavailable: r.unavailable } : {}) })),
  };
}

/** whats_new's price-first headline. The page allows 50,000 bytes beyond the owner file, the Book's first page and
 * the now page, and every list shares them, so it carries one short line per flagged holding or held group (`held`),
 * then index and other-asset flags, other groups, new Favorites flags and the three strongest new universe names
 * each way (`other`, most important first; the page trims from the end). */
export function leadersHeadline(view: LeadersView) {
  if (!view.asOf) return { unavailable: "No stored leaders list yet." };
  const rows = compactLeaders(view).flags;
  type Row = (typeof rows)[number];
  const signed = (n: number) => `${n >= 0 ? "+" : ""}${n}`;
  const change = (n: number | undefined) => n === undefined ? "" : ` (${signed(n)} in 5 sessions)`;
  const line = (r: Row) => {
    const who = r.kind === "stock" ? r.name && r.name !== r.key ? `${r.name} (${r.key})` : r.key : r.kind === "group" ? `${r.name} group` : r.name;
    const strength = r.kind === "group" ? r.rank60 === undefined ? undefined : `rank ${r.rank60}${change(r.rankChange5)}`
      : r.kind === "stock" ? r.pct60 === undefined ? undefined : `percentile ${r.pct60}${change(r.pctChange5)}`
      : r.return20d === undefined ? undefined : `${signed(r.return20d)}% in 20 sessions${r.pct20dHistory === undefined ? "" : `, percentile ${r.pct20dHistory} of its own history`}`;
    return [`${who}${r.held ? ", held" : r.watchlist ? ", Favorite" : ""}: ${r.direction} (${r.flags.join(", ")}) since ${r.since}`, strength,
      r.xsQqq60 === undefined ? undefined : `${signed(r.xsQqq60)} pp vs Nasdaq 100 (60 sessions)`,
      r.stage + (r.call?.length ? `, idea ${r.call.map(c => c.id).join(", ")}` : "")].filter(Boolean).join("; ");
  };
  const universe = (d: LeadersDirection) => rows.filter(r => r.kind === "stock" && !r.watchlist && !r.held && r.isNew && r.direction === d).slice(0, 3);
  const order = (r: Row) => r.kind === "index" || r.kind === "cross-asset" ? 0 : r.kind === "group" ? 1 : 2;
  const sellFirst = (r: Row) => r.direction === "sell" ? 0 : 1;
  return { asOf: view.asOf, note: `${view.disclaimer} Every group's rank and the numbers: sectors.`,
    // Weakening holdings first, names before their groups.
    held: rows.filter(r => r.held).sort((a, b) => sellFirst(a) - sellFirst(b) || (a.kind === "stock" ? 0 : 1) - (b.kind === "stock" ? 0 : 1)).map(line),
    other: [...rows.filter(r => !r.held && r.kind !== "stock").sort((a, b) => order(a) - order(b)), ...rows.filter(r => r.watchlist && !r.held && r.isNew),
      ...universe("buy"), ...universe("sell")].map(line) };
}
