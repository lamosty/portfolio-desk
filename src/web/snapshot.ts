import { deskTimeZone, config } from "../config";
import { bars } from "../data/bars";
import { readAgreements, readAgreementsHistory, type AgreementsHistoryEntry } from "../agreements";
import { listArchivedChapters, readArchivedChapter, readArchivedCompanyChapter } from "../archive-read";
import { readDeskView, testDateMark } from "../desk-view";
import { readWeeklyPage } from "../weekly-page";
import { loadLabelsForRead, loadLevelsForRead, loadPlanSteps, loadSwitchesForRead } from "../store-readers";
import { pageCompanyName } from "../data/daily-page";
import { readNotes } from "../store";
import { portfolioPerformance } from "./returns";
import { companyFor } from "../data/sec";
import { readWatchlist } from "../data/watchlist";
import { sessionInstant } from "../price-watch-model";
import { sessionClock, usRegularCloseMinute, quoteSession } from "../data/volume";
import { readBetCards, readLevelObservations, readSinceLastLook } from "../site-data";
import { mergeCalendar } from "./calendar";
import { siteResults } from "./pages-data";
import type * as Desk from "../tools";

type Tools = typeof Desk;
const isoDay = (s: string) => s.replace(/^(\d{4})(\d{2})(\d{2})$/, "$1-$2-$3");
export async function safely<T>(read: () => T | Promise<T>): Promise<T | { unavailable: true; reason: string }> {
  try { return await read(); } catch { return { unavailable: true, reason: "Saved evidence could not be read." }; }
}
export function marketClock(now = new Date().toISOString()) {
  const clock = sessionClock(now), close = usRegularCloseMinute(clock.date);
  let nextOpen: string | undefined;
  for(let i=0;i<8;i++) {
    const day=new Date(Date.parse(`${clock.date}T12:00:00Z`)+i*864e5).toISOString().slice(0,10);
    if(usRegularCloseMinute(day)!==undefined) { const open=sessionInstant(day,570); if(open>Date.parse(now)) {nextOpen=new Date(open).toISOString();break;} }
  }
  const state = close === undefined ? "US closed" : clock.minute >= 570 && clock.minute < close ? "US open" : "US closed";
  return { at: now, state, phase: quoteSession(now), date: clock.date,
    sessionOpen: close === undefined ? null : new Date(sessionInstant(clock.date, 570)).toISOString(),
    sessionClose: close === undefined ? null : new Date(sessionInstant(clock.date, close)).toISOString(),
    nextOpen, timeZone: deskTimeZone() };
}
export async function nowSnapshot(tools: Tools, since?: string) {
  const at = new Date().toISOString();
  const account = await safely(() => tools.account({ absolute: true }));
  const labels = loadLabelsForRead(), book = bookSnapshot(), plan = loadPlanSteps(), switches = loadSwitchesForRead(undefined, config().dataDir);
  const notes = readNotes().reverse();
  const named = new Map<string, string>();
  try { for (const row of readWatchlist()?.entries ?? []) if (row.status === "supported" && row.symbol) named.set(row.symbol, row.label); } catch { /* Missing identity stays explicit. */ }
  const holdings = "unavailable" in account ? [] : await Promise.all(account.holdings.map(async h => {
    const symbol = "option" in h ? h.option.underlying : h.symbol;
    const issuer = h.currency === "USD" ? await safely(() => companyFor(symbol)) : undefined;
    const label = labels.labels.find(l => l.symbol === symbol);
    const history = "option" in h ? [] : bars(symbol).slice(-90).map(({ date, close }) => ({ date, close }));
    const configured = config().dailyPage?.instruments?.[symbol];
    const sourceName = h.currency === "USD" ? named.get(symbol) ?? (issuer && "name" in issuer ? issuer.name : undefined) : undefined;
    let name: string; try { name = pageCompanyName(symbol, configured?.currency === h.currency ? configured.name : undefined, sourceName); } catch { name = "Holding"; }
    return { ...h, name, label: label?.label ?? null,
      call: label?.call ?? null, markAsOf: isoDay(h.markAsOf ?? account.markAsOf), bars: history };
  }));
  const tradingRecord = await safely(() => tools.ownerTradingRecord());
  if (!("unavailable" in tradingRecord)) {
    // Statement descriptions identify sold names too; no issuer lookup or paid price fetch.
    for (const row of [...tradingRecord.sales, ...tradingRecord.realizedBySymbol]) row.name ||= holdings.find(h => h.symbol === row.symbol)?.name ?? named.get(row.symbol);
  }
  const observations = readLevelObservations(), levels = loadLevelsForRead();
  // A line past its until date is retired: the watcher, the first page and the chart picture skip it,
  // so the watch list and the company chart do too.
  const deskToday = new Intl.DateTimeFormat("en-CA", { timeZone: deskTimeZone(), year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(at));
  const watches = levels.levels.filter(level => !level.until || deskToday <= level.until).map(level => {
    const observed = observations.observations[level.symbol];
    const distancePct = observed && ["below", "above"].includes(level.op) ? (level.level / observed.price - 1) * 100 : null;
    return { ...level, ...(config().dailyPage?.instruments?.[level.symbol]?.kind === "crypto" && ["BTC", "ETH"].includes(level.symbol) ? { priceSymbol: `${level.symbol}-USD` } : {}), observation: observed ? { price: observed.price, at: new Date(observed.at).toISOString() } : null, distancePct };
  }).sort((a, b) => Math.abs(a.distancePct ?? Infinity) - Math.abs(b.distancePct ?? Infinity));
  const changes = readSinceLastLook({ since: since ?? new Date(Date.now() - 864e5).toISOString(), account: "unavailable" in account ? undefined : account });
  const byFile = new Map(notes.map(n=>[`notes/${n.file}`,n]));
  const readableJobs: Record<string,string> = { morning:"Morning read", premarket:"Before the open", postclose:"After the close", newswatch:"Holding news", xread:"Your X accounts, judged" };
  changes.rows = changes.rows.filter(r=> {
    if(r.kind !== "note") return r.kind !== "book";
    const n=byFile.get(r.reference); if(!n) return false;
    return !/tool request|health|receipt|setup|status|budget/i.test(n.title) && (!!n.bookImpact || !!readableJobs[n.job ?? ""] || /morning|pre.?market|post.?close|alert|x read/i.test(n.title));
  }).map(r=> {
    const n=byFile.get(r.reference); if(!n) return r;
    const title=n.title.replace(/\b\d{4}-\d{2}-\d{2}\b.*$/," ").replace(/[:·\s-]+$/g,"").trim();
    return { ...r, headline:n.headline ?? readableJobs[n.job ?? ""] ?? title, verdict:n.bookImpact ? r.verdict : undefined };
  });
  const cards = readBetCards();
  const dv = readDeskView(config().dataDir);
  const agreements = readAgreements(config().dataDir);
  const chapter = dv.ok && agreements.ok
    ? { title: "The house view", path: "market", updated: dv.data.view.asOf, now: `**${dv.data.view.risk}** ${dv.data.view.fact} Next euro: ${dv.data.view.nextEuro}` }
    : { unavailable: true as const, reason: "The current view is unavailable because a required store could not be read." };
  const modeNote = notes.find(n => /^Owner mode: (normal|quiet|active) until \d{4}-\d{2}-\d{2}$/.test(n.title));
  const modeMatch = modeNote?.title.match(/^Owner mode: (normal|quiet|active) until (\d{4}-\d{2}-\d{2})$/);
  const today = new Intl.DateTimeFormat("sv-SE", { timeZone: deskTimeZone() }).format(new Date());
  return { at, clock: marketClock(at),
    // The account value is shown to the signed-in owner; agents' prose rules on money amounts are separate.
    account: "unavailable" in account ? account : { ...account, asOf: isoDay(account.asOf), holdings: undefined },
    holdings, tradingRecord, labels, plan, switches, book, call: chapter ?? null, performance: await safely(() => portfolioPerformance()),
    changes, watches, watchWarnings: [...levels.errors, ...observations.warnings], cards,
    xItems: notes.flatMap(n => (n.xItems ?? []).map(x => ({ ...x, at: n.createdAt }))),
    ownerMode: { mode: modeMatch && modeMatch[2]! >= today ? modeMatch[1] : "normal", until: modeMatch?.[2] ?? null },
    calendar: mergeCalendar(plan.plan, (await siteResults(tools, holdings.filter(h=>!("option" in h)&&h.currency==="USD").map(h=>h.symbol))).map(e=>({...e,name:holdings.find(h=>h.symbol===e.symbol)?.name}))),
    cash: { behindPutsPct: null, freePct: null, note: "Cash reserved for puts needs verified currency and collateral coverage." } };
}
/**
 * The day the company block's text was last written. Migrated text keeps its Book chapter's
 * date; a later agreement change to this name's label or to a level the block shows moves it forward. The bootstrap
 * rows (init, migrate, activate) only copied the Book, and the desk view's asOf is the day the
 * whole view was saved, so neither dates this text. With neither source the date is left out.
 */
function companyTextDate(dir: string, sym: string, shownLevels: string[], archived?: string): string | undefined {
  let latest = archived;
  let history: AgreementsHistoryEntry[] = [];
  try { history = readAgreementsHistory(dir); } catch { /* an unreadable history leaves the archive date */ }
  const keys = new Set([`labels:${sym}`, ...shownLevels.map(id => `levels:${id}`)]);
  for (const e of history) {
    if (e.op === "init" || e.op === "migrate" || e.op === "activate") continue;
    const touches = [...Object.keys(e.before), ...Object.keys(e.after)].some(k => keys.has(k));
    const day = new Intl.DateTimeFormat("sv-SE", { timeZone: deskTimeZone() }).format(new Date(e.at));
    if (touches && (!latest || day > latest)) latest = day;
  }
  return latest;
}
export function companyViewFromStores(symbol: string) {
  const sym = symbol.toUpperCase(), dir = config().dataDir;
  const ag = readAgreements(dir), dv = readDeskView(dir);
  const unavailable = !ag.ok || !dv.ok;
  const reason = !ag.ok && !dv.ok ? "Agreements and the current desk view are unavailable." : !ag.ok ? "Agreements are unavailable; price lines cannot be verified." : "The current desk view is unavailable.";
  const lbl = ag.ok ? ag.data.labels.find(l => l.symbol === sym) : undefined;
  const dvh = dv.ok ? dv.data.holdings.find(h => h.symbol === sym) : undefined;
  const allLvls = ag.ok ? ag.data.levels.filter(l => l.symbol === sym) : [];
  // Ended and retired levels are already listed under Watched levels; the call names only
  // the lines in effect today, in the desk's zone, the same test the level watcher uses.
  const today = new Intl.DateTimeFormat("sv-SE", { timeZone: deskTimeZone() }).format(new Date());
  const lvls = allLvls.filter(l => !l.until || today <= l.until);
  const arch = readArchivedCompanyChapter(dir, sym);
  if (!unavailable && !lbl && !dvh && !allLvls.length && !arch) return null;
  const structured: string[] = [];
  if (unavailable) structured.push(reason);
  // The label (trade, core, ...) already shows as the holding's chip; the block opens with the call itself.
  if (lbl) structured.push(lbl.call);
  if (dvh) structured.push(`Stance: ${dvh.stance}.${dvh.test ? ` Test: ${dvh.test}` : ""}${dvh.testDate ? ` (by ${dvh.testDate}, ${testDateMark(dvh)})` : ""}`);
  if (!unavailable && !lvls.length && (lbl || dvh || allLvls.length)) structured.push("No price line.");
  if (lvls.length) structured.push(lvls.map(l => `- ${l.kind === "sell-line" ? "Sell line" : "Alarm"}: ${l.op} ${l.level} (${l.basis}) — ${l.note}`).join("\n"));
  const parts: string[] = [];
  if (structured.length) parts.push(structured.join("\n\n"));
  if (arch) parts.push(`${structured.length ? "---\n\n" : ""}${arch.notice}\n\n${arch.now}`);
  const updated = companyTextDate(dir, sym, lvls.map(l => l.id), arch?.updated);
  return {
    title: sym,
    path: `desk-view/${sym}`,
    ...(updated ? { updated } : {}),
    now: parts.join("\n\n"),
    ...(unavailable ? { unavailable: true as const, reason } : {}),
    ...(arch ? { archivedOn: arch.archivedOn, archiveNotice: arch.notice } : {}),
  };
}
export async function companySnapshot(tools: Tools, symbol: string) {
  const now = await nowSnapshot(tools);
  const book = companyViewFromStores(symbol);
  const holding = now.holdings.find(h => h.symbol === symbol && !("option" in h));
  const issuer = holding?.currency && holding.currency !== "USD" ? undefined : await safely(() => companyFor(symbol));
  const earnings = await safely(() => tools.earningsTool({ symbol }));
  let name = holding?.name;
  if(!name) try { name = pageCompanyName(symbol, config().dailyPage?.instruments?.[symbol]?.name, issuer && "name" in issuer ? issuer.name : undefined); } catch { name = symbol; }
  return { symbol, name, at: now.at,
    holding: holding ?? null, book: book ?? null, bars: bars(symbol).slice(-90),
    watches: now.watches.filter(w => w.symbol === symbol),
    puts: now.holdings.filter(h => "option" in h && h.option.underlying === symbol), earnings,
    xItems: now.xItems.filter(x => x.symbol === symbol), cards: { ...now.cards, cards: now.cards.cards.filter(c => c.symbol === symbol) } };
}
export function bookSnapshot(path?: string) {
  const dir = config().dataDir;
  const w = readWeeklyPage(dir);
  if (path) {
    if (w && !("unavailable" in w) && (path === w.path || path === "weekly/latest.md" || path === "weekly.md")) {
      return { title: w.title, updated: w.date, path: w.path, now: w.now, body: w.text, archived: false };
    }
    const arch = readArchivedChapter(dir, path);
    if (arch.ok) {
      return {
        title: arch.chapter.title,
        updated: arch.chapter.updated,
        path: `archive/${arch.chapter.path}`,
        now: arch.chapter.now,
        body: arch.chapter.body,
        archived: true,
        archivedOn: arch.chapter.archivedOn,
        archiveNotice: arch.chapter.notice,
      };
    }
    return { unavailable: true, error: arch.error };
  }
  const arch = listArchivedChapters(dir);
  const first = w && !("unavailable" in w) ? [{ title: w.title, path: w.path, updated: w.date, now: w.now }] : [];
  const chapters: Array<{ title: string; path: string; updated: string; archived?: boolean; archivedOn?: string; archiveNotice?: string }> = [];
  if (w && !("unavailable" in w)) {
    chapters.push({ title: w.title, path: w.path, updated: w.date, archived: false });
  }
  if (arch) {
    for (const c of arch.chapters) {
      chapters.push({
        title: c.title,
        path: `archive/${c.path}`,
        updated: c.updated,
        archived: true,
        archivedOn: c.archivedOn,
        archiveNotice: c.notice,
      });
    }
  }
  return { archived: true, ...(arch ? { archivedOn: arch.archivedOn } : {}), first, chapters, ...(chapters.length ? {} : { empty: true }) };
}

/** Same cache-only loader and pure composer as the agreement check. */
export async function firstSnapshot(tools: Tools, now = new Date().toISOString(), prices: import("./prices").SitePrice[] = []) {
  const { loadFirstPageInputs, composeFirstPage } = await import("./first-page");
  return composeFirstPage(await loadFirstPageInputs(tools, now, prices), now);
}
