import { closeSync, existsSync, fstatSync, openSync, readFileSync, readSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { join, isAbsolute } from "node:path";
import { checkAgreementsReleaseGate, readAgreementsActivationError } from "./agreements";
import { readDeskView } from "./desk-view";
import { readBookState } from "./book-state";
import { isProjectionPaired, readProjection } from "./projection";
import { isCoreActivated } from "./store-readers";
import { settledUSSessionDate } from "./data/volume";
import { watchlistSchema } from "./data/watchlist";

export type StoreRule = {
  id: string; path: string; cadence: "session" | "day" | "week" | "archive";
  date: string; folder?: boolean; format?: "jsonl" | "xml";
  reason?: string; pausedUntil?: string; today?: boolean;
  /** Days the source itself publishes behind, added to the day or week the cadence allows. */
  lag?: number;
};
/** Dates are successful observations, never a collector's attempt or file mtime.
 * Private installation paths and deliberate pauses belong in health-sweep-config.json.
 * A dotted date path may cross arrays; their oldest latest observation is checked.
 */
export const HEALTH_STORES: StoreRule[] = [
  { id: "theme-strength", path: "theme-strength/observations", cadence: "session", folder: true, date: "snapshot.asOfDate" },
  // The band rule runs once a week; its status file records every run, waiting ones included.
  { id: "bitcoin-band-rule", path: "logs/btc-band-rule-status.json", cadence: "week", date: "checkedAt" },
  // The recurring whole-universe collector includes Favorites; --watchlist was a one-off backfill.
  { id: "watchlist-bars", path: "logs/collect-bars-status.json", cadence: "session", date: "through" },
  // Deep daily and weekly history is fetched once; current daily bars are spliced in thereafter,
  // so an old fetch date is not a stopped collector.
  { id: "long-bars", path: "long-bars", cadence: "archive", folder: true, date: "fetchedAt" },
  { id: "weekly-history", path: "weekly-history", cadence: "archive", folder: true, date: "fetchedAt" },
  { id: "report-dates", path: "report-dates/collections", cadence: "week", folder: true, date: "at" },
  // The daily results-dates refresh writes its status on every run, provider refusals included.
  { id: "results-dates", path: "logs/results-dates-status.json", cadence: "day", date: "finishedAt" },
  // Failed attempts overwrite the status file, but do not erase successful retained readings.
  { id: "account-refresh", path: "account-readings", cadence: "session", folder: true, date: "fetchedAt" },
  { id: "bitcoin-reading", path: "btc-reading.json", cadence: "day", date: "asOf" },
  { id: "bitcoin-model", path: "btc-model/readings", cadence: "week", folder: true, date: "dataThrough" },
  // The holder series end a day behind the other daily feeds when the sweep runs.
  { id: "bitcoin-holders", path: "btc-holders.json", cadence: "day", date: "series.*.*.0", lag: 1 },
  { id: "flex", path: "flex/latest.xml", cadence: "session", format: "xml", date: "toDate" },
  { id: "flow", path: "flow", cadence: "session", folder: true, format: "jsonl", date: "date" },
  { id: "positioning", path: "logs/positioning-status.json", cadence: "session", date: "session" },
  // Voices finish late in the UTC evening, so the sweep expects yesterday's run, not today's.
  { id: "voices", path: "voices/status.json", cadence: "day", date: "finishedAt" },
  { id: "old-coin-watch", path: "old-coin-watch.json", cadence: "day", date: "lastSuccessAt", today: true },
  { id: "costly-key-watch", path: "costly-key-watch.json", cadence: "day", date: "lastSuccessAt", today: true },
  { id: "key-news-watch", path: "key-news-watch.json", cadence: "day", date: "lastSuccessAt", today: true },
  { id: "exchange-flow", path: "btc-exchange-flow.json", cadence: "day", date: "day.date" },
  { id: "leaders", path: "leaders", cadence: "session", folder: true, date: "asOf" },
];
export type HealthRow = { id: string; lastDate: string | null; expected: string; state: "current" | "stopped" | "empty" | "invalid" | "paused"; reason?: string };
export type SummaryHealthInput = { projection: { overTarget: boolean; cut: { p0: number; p1: number; p2: number; p3: number } } } | { error: unknown };
export function summaryHealthLine(summary: SummaryHealthInput): string | undefined {
  if ("error" in summary) return `Session summary could not be built: ${summary.error instanceof Error ? summary.error.message : String(summary.error)}`;
  const cut = summary.projection.cut.p2 + summary.projection.cut.p3;
  if (summary.projection.overTarget || cut > 0) return `Session summary: ${cut} higher-priority rows cut; protected parts have outgrown the allowance`;
}
type Pause = { reason: string; pausedUntil?: string };
type SweepConfig = { pauses?: Record<string, Pause>; stores?: StoreRule[] };
const day = (value: unknown): string | undefined => {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) value = new Date(value).toISOString();
  if (typeof value !== "string") return;
  const s = value.replace(/^(\d{4})(\d{2})(\d{2})$/, "$1-$2-$3").slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(s) && Number.isFinite(Date.parse(s)) && new Date(s).toISOString().slice(0, 10) === s ? s : undefined;
};
function values(value: any, path: string[]): unknown[] {
  if (!path.length) return [value];
  const [key, ...rest] = path;
  if (key === "*") return value && typeof value === "object" ? Object.values(value).flatMap(v => values(v, rest)) : [];
  return values(value?.[key!], rest);
}
function dates(value: unknown, path: string): string[] {
  for (const alternative of path.split("|")) {
    const result = values(value, alternative.split(".")).flatMap(v => day(v) ? [day(v)!] : []);
    if (result.length) return result;
  }
  return [];
}
const json = (file: string) => JSON.parse(readFileSync(file, "utf8"));
const NO_PRICE_HISTORY = "no-price-history:";
function reportCollectionComplete(status: any): boolean {
  if (!status || !Array.isArray(status.errors)) return false;
  const unmapped = status.unmapped ?? status.errors.filter((e: any) => e.reason?.startsWith("No SEC ticker mapping")).length;
  return status.complete !== false && !status.networkStopped && status.saved > 0
    && status.saved + unmapped === status.symbols && (status.failed ?? status.errors.length - unmapped) === 0;
}
export function expectedStoreDate(cadence: StoreRule["cadence"], now: string, lag = 0): string {
  if (cadence === "archive") return "retained history";
  if (cadence === "session") return settledUSSessionDate(now);
  // Daily free feeds can settle yesterday's UTC observation later today.
  return new Date(Date.parse(now.slice(0, 10)) - ((cadence === "week" ? 7 : 1) + lag) * 864e5).toISOString().slice(0, 10);
}
function storeDate(root: string, rule: StoreRule): string | null {
  const file = isAbsolute(rule.path) ? rule.path : join(root, rule.path);
  if (!existsSync(file)) return null;
  const files = rule.folder ? readdirSync(file).filter(f => rule.format === "jsonl" ? /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(f)
    : rule.id === "x-feed" ? /^\d{10}\.json$/.test(f) : rule.id === "leaders" || rule.id === "theme-strength" ? /^\d{4}-\d{2}-\d{2}\.json$/.test(f) : f.endsWith(".json")).sort().map(f => join(file, f)) : [file];
  if (rule.id === "x-feed") files.splice(0, Math.max(0, files.length - 200));
  if (rule.id === "account-refresh") {
    // Archive names are chronological. A health check needs only the newest successful
    // observation, not thousands of historical account snapshots or their holdings.
    const newest = files.filter(f => /^\d{4}-\d{2}-\d{2}T.*Z\.json$/.test(f.slice(file.length + 1))).at(-1);
    files.splice(0, files.length, ...(newest ? [newest] : []));
  }
  const perFile = files.map(f => {
    const text = readFileSync(f, "utf8");
    if (rule.format === "xml") return day(text.match(/<FlexStatement\b[^>]*\btoDate="(\d{8})"/)?.[1]) ?? null;
    let rows = rule.format === "jsonl" ? text.split("\n").filter(Boolean).map(l => JSON.parse(l)) : [JSON.parse(text)];
    if (rule.id === "x-feed") rows = rows.filter(r => ["response", "primary-author-response"].includes(r.event?.type) && r.event.timeline);
    if (rule.id === "key-news-watch") rows = [rows[0], rows[0]?.search, rows[0]?.core].filter(Boolean);
    if (rule.id === "bitcoin-holders") {
      const series = Object.values(rows[0]?.series ?? {}) as unknown[][];
      const latest = series.map(s => dates({ series: s }, "series.*.0").sort().at(-1));
      return latest.length < 3 || latest.some(d => !d) ? null : latest.sort()[0]!;
    }
    if (rule.id === "account-refresh" && f !== join(file, `${rows[0]?.fetchedAt?.replaceAll(":", "-")}.json`)) throw new Error("Account archive date does not match its filename");
    if (rule.id === "report-dates" && !reportCollectionComplete(rows[0])) return null;
    if (rule.id === "watchlist-bars" && (rows[0]?.dryRun || !Array.isArray(rows[0]?.completeSymbols) || !rows[0].completeSymbols.length)) return null;
    return rows.flatMap(r => dates(r, rule.date)).sort().at(-1) ?? null;
  });
  // An archive is whole only when every retained file has a readable date.
  if (rule.cadence === "archive" && perFile.some(d => !d)) return null;
  return perFile.filter((d): d is string => !!d).sort().at(-1) ?? null;
}
export function sweepHealth(root: string, now = new Date().toISOString(), rules = HEALTH_STORES, settings?: SweepConfig, summary?: SummaryHealthInput): HealthRow[] {
  const cfg: SweepConfig = settings ?? (existsSync(join(root, "health-sweep-config.json")) ? json(join(root, "health-sweep-config.json")) : {});
  const rows = [...rules, ...(cfg.stores ?? [])].map((rule): HealthRow => {
    const expected = rule.today ? now.slice(0, 10) : expectedStoreDate(rule.cadence, now, rule.lag), pause = cfg.pauses?.[rule.id] ?? (rule.reason ? { reason: rule.reason, pausedUntil: rule.pausedUntil } : undefined);
    if (pause?.reason && (!pause.pausedUntil || pause.pausedUntil >= now.slice(0, 10))) return { id: rule.id, lastDate: null, expected, state: "paused", reason: pause.reason };
    try {
      const lastDate = storeDate(root, rule);
      const path = isAbsolute(rule.path) ? rule.path : join(root, rule.path);
      const statusFile = rule.id === "report-dates" && rule.folder && existsSync(path)
        ? readdirSync(path).filter(f => f.endsWith(".json")).sort().map(f => join(path, f)).at(-1)
        : !rule.folder && rule.format !== "xml" && rule.format !== "jsonl" && existsSync(path) ? path : undefined;
      const status = statusFile ? json(statusFile) : undefined;
      let missing = 0;
      if (rule.id === "watchlist-bars") {
        const membership = join(root, "owner-watchlist.json");
        if (!existsSync(membership)) return { id: rule.id, lastDate, expected, state: "empty", reason: "Favorites membership unavailable" };
        const symbols = watchlistSchema.parse(json(membership)).entries.flatMap(r => r.status === "supported" ? [r.symbol!] : []);
        const complete = new Set(status?.dryRun ? [] : status?.completeSymbols ?? []);
        missing = symbols.filter(s => !complete.has(s)).length;
      }
      const failed = rule.id === "voices" && status?.status !== "complete" || rule.id === "report-dates" && !!status && !reportCollectionComplete(status)
        || rule.id === "positioning" && status?.failureStop === true || missing > 0;
      // Account health measures retained observations. An intermittent broker failure
      // does not make a recent successful reading disappear or stop its timer.
      return { id: rule.id, lastDate, expected, state: failed ? "stopped" : !lastDate ? "empty" : lastDate > now.slice(0, 10) ? "invalid" : rule.cadence !== "archive" && lastDate < expected ? "stopped" : "current", ...(failed ? { reason: missing > 0 ? `${missing} Favorites symbols still have unresolved daily-bar coverage` : "collector has not completed successfully" } : {}) };
    } catch { return { id: rule.id, lastDate: null, expected, state: "invalid" }; }
  });
  const statusFile = join(root, "logs/btc-band-rule-status.json");
  if (existsSync(statusFile)) {
    try {
      const status = json(statusFile), row = rows.find(r => r.id === "bitcoin-band-rule");
      // The rule runs weekly, so one waiting run is a whole week without it. An older
      // status file has no count; it is one run.
      if (row && row.state !== "paused" && (status.status === "error" || status.status === "waiting")) {
        const runs = typeof status.waitingRuns === "number" && Number.isFinite(status.waitingRuns) ? status.waitingRuns : 1;
        row.state = "stopped"; row.reason = status.status === "error" ? "run failed" : `waiting on ${runs} consecutive run${runs === 1 ? "" : "s"}`;
      }
    } catch { /* The registry already reports a malformed status. */ }
  }
  const hasAgreements = isCoreActivated(root);
  if (!hasAgreements) rows.push({ id: "agreements-gate", lastDate: null, expected: now.slice(0, 10), state: "empty", reason: "Agreements store is missing or unavailable." });
  // An abandoned activation publishes nothing, so this record is its only trace until a clean activation clears it.
  const abandoned = readAgreementsActivationError(root);
  if (abandoned) rows.push({ id: "agreements-activation", lastDate: null, expected: now.slice(0, 10), state: "stopped", reason: abandoned });
  if (hasAgreements) {
    const gate = checkAgreementsReleaseGate(root);
    if (!gate.ok) rows.push({ id: "agreements-gate", lastDate: null, expected: now.slice(0, 10), state: "stopped", reason: gate.errors[0] ?? "agreements release gate failed" });
    const dv = readDeskView(root);
    if (!dv.ok) rows.push({ id: "desk-view", lastDate: null, expected: now.slice(0, 10), state: "invalid", reason: dv.error });
    const book = readBookState(root);
    const proj = readProjection(root, Date.parse(now));
    if (!book.ok) rows.push({ id: "book-state", lastDate: null, expected: now.slice(0, 10), state: "invalid", reason: book.error });
    if (!proj.ok) rows.push({ id: "projection", lastDate: null, expected: now.slice(0, 10), state: "invalid", reason: proj.error });
    else {
      if (book.ok && !isProjectionPaired(proj.data, book.data)) {
        rows.push({ id: "projection-pair", lastDate: day(proj.data.meta.builtAt) ?? null, expected: now.slice(0, 10), state: "invalid", reason: "projection buildId/sourceDigest does not match book-state.json" });
      }
      if (proj.data.meta.overflow) rows.push({ id: "projection-overflow", lastDate: day(proj.data.meta.builtAt) ?? null, expected: now.slice(0, 10), state: "stopped", reason: `projection overflow (${proj.data.meta.omitted.positions ?? 0} positions omitted${proj.data.meta.omitted.recent ? `, ${proj.data.meta.omitted.recent} recent rows omitted` : ""})` });
      if (!proj.fresh) rows.push({ id: "projection-freshness", lastDate: day(proj.data.meta.builtAt) ?? null, expected: now.slice(0, 10), state: "stopped", reason: `projection past validUntil (${proj.data.meta.validUntilReason})` });
    }
  }
  const levels = join(root, "level-watch-status.json");
  if (existsSync(levels)) {
    try {
      const s = json(levels);
      for (const symbol of s.noLongerHeld ?? []) rows.push({ id: `sell-line:${symbol}`, lastDate: day(s.asOf) ?? null, expected: now.slice(0, 10), state: "stopped", reason: "alarm withheld: fresh account shows no holding" });
      // A pending or failed agreements transition stops every alarm until recovery succeeds.
      if (typeof s.agreementsTransition === "string") rows.push({ id: "agreements-transition", lastDate: day(s.asOf) ?? null, expected: now.slice(0, 10), state: "stopped", reason: s.agreementsTransition });
    }
    catch { rows.push({ id: "sell-line-reconciliation", lastDate: null, expected: now.slice(0, 10), state: "invalid" }); }
  }
  // The collector names held, comparison and plan histories that have stopped; older status files lack the list.
  const barsRule = [...rules, ...(cfg.stores ?? [])].find(r => r.id === "watchlist-bars");
  const barsFile = barsRule && isAbsolute(barsRule.path) ? barsRule.path : join(root, barsRule?.path ?? "logs/collect-bars-status.json");
  if (existsSync(barsFile)) {
    try {
      const s = json(barsFile);
      // A name that never had a bar (often an escrow or rights line with no price source) has
      // not stopped; it never started. It gets its own empty row, reported once, so the
      // stalled rows keep meaning a history that did stop.
      for (const h of Array.isArray(s.stalledHistories) ? s.stalledHistories : []) rows.push(typeof h.lastBar === "string"
        ? { id: `stalled-history:${h.symbol}`, lastDate: h.lastBar, expected: s.through, state: "stopped", reason: "price history has had no new bar for more than 7 days" }
        : { id: `${NO_PRICE_HISTORY}${h.symbol}`, lastDate: null, expected: s.through, state: "empty", reason: "no price bar has ever been saved; it may have no price source" });
    } catch { /* The watchlist-bars rule already reports an unreadable status file. */ }
  }
  const providerRow = providerErrorRow(root, now); if (providerRow) rows.push(providerRow);
  const summaryLine = summary && summaryHealthLine(summary);
  if (summaryLine) rows.push({ id: "session-summary", lastDate: now.slice(0, 10), expected: now.slice(0, 10), state: "stopped", reason: summaryLine });
  return rows;
}
export function healthFindings(rows: HealthRow[], previous: Record<string, string> = {}) {
  const active = rows.filter(r => !["current", "paused"].includes(r.state));
  const signatures = Object.fromEntries(active.map(r => {
    const waiting = r.id === "bitcoin-band-rule" && r.reason?.startsWith("waiting on ");
    return [r.id, JSON.stringify([r.state, waiting ? null : r.lastDate, waiting ? "waiting" : r.reason])];
  }));
  return { signatures, lines: active.filter(r => previous[r.id] !== signatures[r.id]).map(r => `${r.id}: ${r.state}; last date ${r.lastDate ?? "none"}; expected ${r.expected}${r.reason ? `; ${r.reason}` : ""}.`) };
}
export function saveHealthSweep(root: string, now = new Date().toISOString(), summary?: SummaryHealthInput) {
  const file = join(root, "health-sweep-status.json");
  let prior: Record<string, string> = {};
  try { if (existsSync(file)) prior = json(file).signatures ?? {}; } catch { /* Regenerate deduplication state; never lose current findings. */ }
  const rows = sweepHealth(root, now, HEALTH_STORES, undefined, summary), findings = healthFindings(rows, prior);
  // The collector lists only the names its own run looked at, so a manual batch or a skipped
  // name drops a no-history row for a day; keeping its signature means it is not reported again
  // when it comes back unchanged. Saved bars are never removed, so a name that gets one cannot
  // fall back to no history; the kept signature is then inert, one short entry per such name.
  for (const [id, signature] of Object.entries(prior)) if (id.startsWith(NO_PRICE_HISTORY) && !(id in findings.signatures)) findings.signatures[id] = signature;
  const temp = `${file}.${crypto.randomUUID()}.tmp`;
  writeFileSync(temp, JSON.stringify({ checkedAt: now, rows, signatures: findings.signatures }) + "\n", { mode: 0o600, flag: "wx" });
  renameSync(temp, file);
  return findings.lines;
}

/** Counts consecutive weekly runs that ended waiting; a rerun on the same day is not a new run. */
export function bandRunStatus(previous: { checkedAt?: string; status?: string; waitingRuns?: number } | undefined, now: string, status: "waiting" | "error" | "ok", message?: string) {
  const sameDay = previous?.checkedAt?.slice(0, 10) === now.slice(0, 10);
  const waitingRuns = status !== "waiting" ? 0 : previous?.status === "waiting" ? Math.max(1, previous.waitingRuns ?? 1) + (sameDay ? 0 : 1) : 1;
  return { checkedAt: now, status, waitingRuns, ...(message ? { message } : {}) };
}

/** The rows of a JSON-lines log stamped at or after `since`, read backwards from the end in chunks, never the whole file. */
export function readLogTail(file: string, since: number, chunk = 256 * 1024): { rows: any[]; bytesRead: number } {
  const fd = openSync(file, "r");
  try {
    let end = fstatSync(fd).size, text = "", bytesRead = 0;
    while (end > 0) {
      const start = Math.max(0, end - chunk), buf = Buffer.alloc(end - start);
      readSync(fd, buf, 0, buf.length, start);
      bytesRead += buf.length; end = start;
      text = buf.toString("utf8") + text;
      // Stop once the oldest complete line in hand is older than the window.
      // A chunk usually starts mid-line, so its first partial line is dropped before the check.
      const whole = start > 0 ? text.slice(text.indexOf("\n") + 1) : text;
      try { if (Date.parse(JSON.parse(whole.split("\n", 1)[0]!).at) < since) break; } catch { /* keep reading */ }
    }
    const rows = text.split("\n").flatMap(line => { try { const r = JSON.parse(line); return Date.parse(r.at) >= since ? [r] : []; } catch { return []; } });
    return { rows, bytesRead };
  } finally { closeSync(fd); }
}

// The provider's refusals (4xx) as a share of its completed answers over 24 hours. The
// file stores can all read current while many of the day's answers are refusals of the same few
// symbols. Only candle 404s are left out: the bar collectors ask for every
// name they track and the provider answers 404 "no data" for names it has no bars for, which is
// a normal answer (most of a quiet day's 4xx). Every other candle answer counts, so a lapsed
// plan or a rate limit (401, 402, 403, 429) on candles still flags. Network failures (status 0)
// are not answers. The reason is a fixed sentence: findings are deduplicated on it, and live
// counts in it would send the lead the same alarm on every sweep of a flood.
// 10% with at least 20 refusals flags a flood; a handful of refused names asked once a
// week, as the refusal memory allows, stays well under both.
export const PROVIDER_REFUSAL_SHARE = 0.10, PROVIDER_REFUSAL_MIN = 20;
export function providerErrorRow(root: string, now: string, file = join(root, "logs/marketdata.jsonl")): HealthRow | undefined {
  if (!existsSync(file)) return;
  const today = now.slice(0, 10);
  try {
    const answers = readLogTail(file, Date.parse(now) - 864e5).rows
      .filter(r => Date.parse(r.at) <= Date.parse(now) && typeof r.status === "number" && r.status > 0 && typeof r.path === "string"
        && !(r.status === 404 && (r.path.includes("/candles/") || r.path.includes("/bulkcandles/"))));
    const refused = answers.filter(r => r.status >= 400 && r.status < 500).length;
    const stopped = refused >= PROVIDER_REFUSAL_MIN && refused / answers.length > PROVIDER_REFUSAL_SHARE;
    return { id: "marketdata-errors", lastDate: today, expected: today, state: stopped ? "stopped" : "current",
      ...(stopped ? { reason: `More than ${PROVIDER_REFUSAL_SHARE * 100}% of market-data answers in the last 24 hours were refusals.` } : {}) };
  } catch { return { id: "marketdata-errors", lastDate: null, expected: today, state: "invalid" }; }
}
