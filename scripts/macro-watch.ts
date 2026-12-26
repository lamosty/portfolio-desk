// Macro watch: seven macro lines (src/morning-warning.ts: four dollar-squeeze lines, three liquidity lines) checked twice a weekday from the
// released copy. Silent until a line crosses; then one notice to the triage conversation (the lead when none is set) per crossing.
// A source failing three runs in a row, or a line without current data four runs in a row, sends one
// job-problem notice there. Nothing reaches the owner's phone, Telegram or the watcher page.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { config, ownTerms } from "../src/config";
import { fredObservations } from "../src/data/fred";
import { politeFetch } from "../src/data/polite-http";
import { requireProviderAccess } from "../src/data/access";
import { CDS_OFF, cdsWatch, refreshCds } from "../src/data/dtcc-cds";
import { cdsLineId, creditSwapLine, type CdsView, type CdsWatch } from "../src/calc/cds";
import { saveLevelJson } from "../src/level-watch";
import { notifyJobLead, notifyMacroLead, watchTriageLink } from "../src/level-notify";
import { macroWatchLines, macroWatchStep, type MacroLine, type MacroLineId, type MacroPoint, type MacroWatchInputs, type MacroWatchState, type SwapOperation } from "../src/morning-warning";

type Delivery = "accepted" | "accepted_without_reply_link" | "failed" | "uncertain";
export type MacroSource = "dollar-index" | "euro" | "yen" | "swap-operations" | "swap-lines" | "net-liquidity" | "bank-reserves" | "repo-rates"
  | "foreign-treasuries" | "japan-30y" | "dtcc-credit-swaps";
export type MacroFetchers = {
  fred: (id: string, start: string, signal: AbortSignal) => Promise<MacroPoint[]>;
  yahoo: (symbol: string, signal: AbortSignal) => Promise<MacroPoint>;
  swapOperations: (start: string, end: string, signal: AbortSignal) => Promise<SwapOperation[]>;
  /** history: the finance ministry's full file instead of the current month's. */
  japan30y: (history: boolean, signal: AbortSignal) => Promise<MacroPoint[]>;
  creditSwaps: (root: string, now: string, signal: AbortSignal, watch: CdsWatch) => Promise<CdsView>;
};
export type MacroWatchFile = MacroWatchState & { sourceFailures: Partial<Record<MacroSource, number>>; lineGaps: Partial<Record<MacroLineId, number>>;
  problemsTold: string[]; japan30y: MacroPoint[]; lastRun?: string };
// credit: the credit-swap watch settings (the command line reads config `creditSwaps`); absent or with no names, the credit line is left out.
export type MacroWatchOptions = { root: string; now: string; signal: AbortSignal; dryRun?: boolean; yahooEnabled?: boolean; fetch: MacroFetchers; credit?: CdsWatch;
  send: (text: string, signal: AbortSignal) => Promise<Delivery>; failure: (text: string, signal: AbortSignal) => Promise<Delivery> };

const STATE = "macro-watch-state.json", SOURCE_FAILURE_RUNS = 3, LINE_GAP_RUNS = 4;
const minusDays = (day: string, days: number) => new Date(Date.parse(`${day}T00:00:00Z`) - days * 86_400_000).toISOString().slice(0, 10);

function readState(root: string): MacroWatchFile {
  const empty: MacroWatchFile = { version: 1, lines: {}, sourceFailures: {}, lineGaps: {}, problemsTold: [], japan30y: [] };
  const path = join(root, STATE);
  if (!existsSync(path)) return empty;
  const s = JSON.parse(readFileSync(path, "utf8"));
  if (s?.version !== 1 || typeof s.lines !== "object") throw new Error("Macro watch state is unreadable.");
  return { ...empty, ...s };
}

export async function runMacroWatch(o: MacroWatchOptions) {
  const asOf = o.now.slice(0, 10), state = readState(o.root), errors: string[] = [], inputs: MacroWatchInputs = {};
  const attempt = async <T>(source: MacroSource, work: () => Promise<T>): Promise<T | undefined> => {
    try { const value = await work(); state.sourceFailures[source] = 0; return value; }
    catch (e) {
      state.sourceFailures[source] = (state.sourceFailures[source] ?? 0) + 1;
      errors.push(`${source}: ${e instanceof Error ? e.message : "failed"}`); return undefined;
    }
  };
  inputs.dollarIndex = await attempt("dollar-index", () => o.fetch.fred("DTWEXBGS", minusDays(asOf, 45), o.signal));
  if (o.yahooEnabled === false) {
    // Only the explicit installation policy removes these inputs. A failed
    // request or missing FRED key still prevents the dollar line passing as quiet.
    inputs.disabled = ["euro", "yen"];
    state.sourceFailures.euro = state.sourceFailures.yen = 0;
  } else {
    inputs.euro = await attempt("euro", () => o.fetch.yahoo("EURUSD=X", o.signal));
    inputs.yen = await attempt("yen", () => o.fetch.yahoo("JPY=X", o.signal));
  }
  // 100 days covers the longest (84-day) operations still outstanding on the day.
  inputs.swapOperations = await attempt("swap-operations", () => o.fetch.swapOperations(minusDays(asOf, 100), asOf, o.signal));
  const seriesStart = minusDays(asOf, 800);
  inputs.swapLines = await attempt("swap-lines", () => o.fetch.fred("SWPT", seriesStart, o.signal));
  const net = await attempt("net-liquidity", async () => ({ balanceSheet: await o.fetch.fred("WALCL", seriesStart, o.signal),
    treasuryAccount: await o.fetch.fred("WTREGEN", seriesStart, o.signal), reverseRepo: await o.fetch.fred("RRPONTSYD", seriesStart, o.signal) }));
  Object.assign(inputs, net);
  inputs.reserves = await attempt("bank-reserves", () => o.fetch.fred("WRESBAL", seriesStart, o.signal));
  const repo = await attempt("repo-rates", async () => ({ sofr: await o.fetch.fred("SOFR", seriesStart, o.signal), iorb: await o.fetch.fred("IORB", seriesStart, o.signal) }));
  Object.assign(inputs, repo);
  inputs.foreignTreasuries = await attempt("foreign-treasuries", () => o.fetch.fred("WMTSECL1", minusDays(asOf, 70), o.signal));
  // The current-month file starts afresh each month; saved rows bridge the turn, and the full
  // history file (about 1.2 MB) is read only when fewer than six rows from the last 14 days are known.
  const month = await attempt("japan-30y", async () => {
    const rows = await o.fetch.japan30y(false, o.signal), known = merge(state.japan30y, rows);
    return known.filter(p => p.date >= minusDays(asOf, 14)).length >= 6 ? rows : merge(rows, await o.fetch.japan30y(true, o.signal));
  });
  if (month) state.japan30y = merge(state.japan30y, month).slice(-40);
  inputs.japan30y = state.japan30y;

  // An installation with no credit-swap names gets no credit line and no DTCC request; the result says so.
  const watch: CdsWatch = o.credit ?? { names: [], label: "", about: "", alertAboveBp: 400 }, creditId = cdsLineId(watch);
  // An excluded source cannot have a current failure streak. Keep prior crossing
  // receipts because a change of coverage does not demonstrate a quiet market.
  if (!creditId) state.sourceFailures["dtcc-credit-swaps"] = 0;
  for (const id of Object.keys(state.lineGaps) as MacroLineId[]) {
    if (id.endsWith("-cds") && id !== creditId) state.lineGaps[id] = 0;
  }
  const credit = creditId ? await attempt("dtcc-credit-swaps", () => o.fetch.creditSwaps(o.root, o.now, o.signal, watch)) : undefined;
  const creditLine = creditSwapLine(credit ?? { unavailable: "DTCC refresh failed" }, asOf, state, watch);
  const lines = [...macroWatchLines(inputs, asOf), ...(creditLine ? [creditLine] : [])];
  const { tell, next } = macroWatchStep(lines, state, o.now);
  state.lines = next.lines;
  for (const l of lines) state.lineGaps[l.id] = l.state === "unavailable" ? (state.lineGaps[l.id] ?? 0) + 1 : 0;
  const deliveries: Record<string, Delivery> = {};
  const dollarTell = tell.filter(l => l.id !== creditId), dollarLines = lines.filter(l => l.id !== creditId);
  if (dollarTell.length && !o.dryRun) {
    const result = await o.send(crossingText(dollarTell, dollarLines), o.signal).catch((): Delivery => "uncertain");
    deliveries.crossing = result;
    // An uncertain delivery is never retried; a refused one is tried again on the next run.
    if (result !== "failed") for (const l of dollarTell) state.lines[l.id] = { ...state.lines[l.id]!, told: o.now };
  }
  const creditTell = tell.find(l => l.id === creditId);
  if (creditTell && creditId && !o.dryRun) {
    const result = await o.send(creditTell.text, o.signal).catch((): Delivery => "uncertain");
    deliveries[creditId] = result;
    if (result !== "failed") state.lines[creditId] = { ...state.lines[creditId]!, told: o.now };
  }
  const problems = [
    ...Object.entries(state.sourceFailures).filter(([, n]) => (n ?? 0) >= SOURCE_FAILURE_RUNS).map(([s]) => `source:${s}`),
    ...Object.entries(state.lineGaps).filter(([, n]) => (n ?? 0) >= LINE_GAP_RUNS).map(([l]) => `line:${l}`),
  ];
  const fresh = problems.filter(p => !state.problemsTold.includes(p));
  state.problemsTold = state.problemsTold.filter(p => problems.includes(p));
  if (fresh.length && !o.dryRun) {
    const result = await o.failure(`Macro watch: ${fresh.map(p => p.startsWith("source:") ? `the ${p.slice(7)} source failed on ${SOURCE_FAILURE_RUNS} runs in a row`
      : `the ${p.slice(5)} line had no current data on ${LINE_GAP_RUNS} runs in a row`).join("; ")}. Latest errors: ${errors.join(" | ") || "none"}.`, o.signal).catch((): Delivery => "uncertain");
    deliveries.problem = result;
    if (result !== "failed") state.problemsTold.push(...fresh);
  }
  state.lastRun = o.now;
  if (!o.dryRun) saveLevelJson(o.root, STATE, state);
  return { asOf, lines: lines.map(l => ({ id: l.id, state: l.state, text: l.text })), told: tell.map(l => l.id), errors, deliveries,
    ...(creditId ? {} : { creditSwaps: CDS_OFF }) };
}

function merge(a: MacroPoint[], b: MacroPoint[]) {
  const byDate = new Map(a.map(p => [p.date, p])); for (const p of b) byDate.set(p.date, p);
  return [...byDate.values()].sort((x, y) => x.date.localeCompare(y.date));
}

export function crossingText(tell: MacroLine[], lines: MacroLine[]) {
  const others = lines.filter(l => !tell.some(t => t.id === l.id));
  const sources = new Set(lines.flatMap(l => {
    if (l.id === "dollar" || l.id === "swap-lines") return l.sources ?? [];
    if (l.state === "unavailable") return [];
    return [l.id === "japan-30y" ? "Japan's finance ministry" : "FRED"];
  }));
  return [`Macro watch: ${tell.length === 1 ? "one line" : `${tell.length} lines`} crossed. Judge it against the Book's macro view before telling the owner.`,
    ...tell.map(l => `- ${l.text}`), ...(others.length ? ["", "The other lines now:", ...others.map(l => `- ${l.text}`)] : []),
    ...(sources.size ? ["", `Sources: ${[...sources].join(", ")}.`] : [])].join("\n");
}

/** Finance ministry yield CSV (current month or full history): Date,1Y,...,30Y,40Y; dates as YYYY/M/D. */
export function parseJapanYields(text: string): MacroPoint[] {
  const lines = text.split(/\r?\n/), header = lines.findIndex(l => l.startsWith("Date,"));
  const column = header < 0 ? -1 : lines[header]!.split(",").indexOf("30Y");
  if (column < 0) throw new Error("finance ministry CSV has no 30-year column");
  const out: MacroPoint[] = [];
  for (const line of lines.slice(header + 1)) {
    const cells = line.split(","), m = cells[0]?.match(/^(\d{4})\/(\d{1,2})\/(\d{1,2})$/), value = Number(cells[column]);
    if (!m || cells[column] === "-" || cells[column] === "" || !Number.isFinite(value)) continue;
    out.push({ date: `${m[1]}-${m[2]!.padStart(2, "0")}-${m[3]!.padStart(2, "0")}`, value });
  }
  if (!out.length) throw new Error("finance ministry CSV has no 30-year rows");
  return out;
}

/** New York Fed dollar liquidity swap search response; amounts are in dollars. */
export function parseSwapOperations(payload: any): SwapOperation[] {
  const ops = payload?.fxSwaps?.operations;
  if (!Array.isArray(ops)) throw new Error("New York Fed swap response invalid");
  const day = /^\d{4}-\d{2}-\d{2}$/;
  return ops.map((op: any) => {
    const amount = Number(op?.amount);
    if (!day.test(op?.settlementDate) || !day.test(op?.maturityDate) || !Number.isFinite(amount) || typeof op?.counterparty !== "string")
      throw new Error("New York Fed swap operation invalid");
    return { counterparty: op.counterparty, settlementDate: op.settlementDate, maturityDate: op.maturityDate, amount };
  });
}

export function parseWatchFx(symbol: string, raw: unknown, now: number): MacroPoint {
  const m = raw as { symbol?: unknown; currency?: unknown; regularMarketPrice?: unknown; regularMarketTime?: unknown } | null;
  const yen = symbol === "JPY=X", price = m?.regularMarketPrice, seconds = m?.regularMarketTime;
  if (!m || (!yen && symbol !== "EURUSD=X")
    || (m.symbol !== symbol && !(yen && m.symbol === "USDJPY=X")) || m.currency !== (yen ? "JPY" : "USD")
    || typeof price !== "number" || !Number.isFinite(price) || price <= 0
    || typeof seconds !== "number" || !Number.isSafeInteger(seconds) || seconds <= 0
    || !Number.isFinite(now) || seconds * 1000 > now) throw new Error(`Yahoo ${symbol} response invalid`);
  return { date: new Date(seconds * 1000).toISOString().slice(0, 10), value: price };
}

export function liveFetchers(): MacroFetchers {
  const get = async (url: string, signal: AbortSignal, what: string) => {
    let r: Response;
    try { r = await politeFetch(url, { signal: AbortSignal.any([signal, AbortSignal.timeout(90_000)]) }); }
    catch { throw new Error(`${what} request failed`); }
    if (!r.ok) throw new Error(`${what} answered ${r.status}`);
    return r;
  };
  return {
    creditSwaps: refreshCds,
    fred: fredObservations,
    yahoo: async (symbol, signal) => {
      requireProviderAccess("Yahoo");
      const payload = await (await get(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?interval=1d&range=5d`, signal, `Yahoo ${symbol}`)).json();
      const m = payload?.chart?.result?.[0]?.meta;
      return parseWatchFx(symbol, m, Date.now());
    },
    swapOperations: async (start, end, signal) => parseSwapOperations(await (await get(
      `https://markets.newyorkfed.org/api/fxs/usdollar/search.json?startDate=${start}&endDate=${end}`, signal, "New York Fed swaps")).json()),
    japan30y: async (history, signal) => parseJapanYields(await (await get(history
      ? "https://www.mof.go.jp/english/policy/jgbs/reference/interest_rate/historical/jgbcme_all.csv"
      : "https://www.mof.go.jp/english/policy/jgbs/reference/interest_rate/jgbcme.csv", signal, "Finance ministry yields")).text()),
  };
}

export function scheduledCredit(read = cdsWatch): { credit: CdsWatch; issue?: string } {
  try { return { credit: read() }; }
  catch {
    return { credit: { names: [], label: "", about: "", alertAboveBp: 400 },
      issue: "DTCC credit data unavailable. Check the names, keys, patterns and threshold in creditSwaps." };
  }
}

if (import.meta.main) {
  const cfg = config(), dryRun = process.argv.includes("--dry-run");
  const selection = scheduledCredit();
  const result = await runMacroWatch({ root: cfg.dataDir, now: new Date().toISOString(), signal: AbortSignal.timeout(10 * 60_000), dryRun, yahooEnabled: ownTerms("yahoo"), fetch: liveFetchers(), credit: selection.credit,
    send: (text, signal) => notifyMacroLead(watchTriageLink(cfg), text, signal), failure: (text, signal) => notifyJobLead(watchTriageLink(cfg), text, signal) });
  if (selection.issue) {
    // The failed opt-in only affects the credit input. Preserve the independent
    // decisions and show that the credit reading was unavailable.
    result.errors.push(selection.issue);
    process.exitCode = 1;
  }
  // Scheduler logs need coverage and decisions, without a second copy of the readings.
  console.log(JSON.stringify({ ...result, ...(selection.issue ? { creditSwaps: selection.issue } : {}), lines: result.lines.map(({ id, state }) => ({ id, state })) }));
}
