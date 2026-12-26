import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { AGREEMENTS_AUTHORITY_FILES, readAgreements, type AgreementsStore } from "./agreements";
import {
  BOOK_STATE_FILE,
  computeSourceDigest,
  readBookState,
  readWithConsistentSources,
  reconcileBookState,
  statSourceGenerations,
  withBookStateLock,
  type BookState,
  type BookStateInputs,
  type CashCurrencyRow,
  type RawAssignment,
  type RawClosedLot,
  type RawFill,
  type RawRestingOrder,
  type RawSplit,
  type SourceGeneration,
} from "./book-state";
import { config } from "./config";
import { lastAccountReading, readingFillInstant, readingNewerThanStatement } from "./data/account-readings";
import { readBtcBandRuleView } from "./data/btc-band-view";
import { flexBookDetails, flexTradeAssignments, flexTrades } from "./data/flex";
import { earningsFetchedAt, savedEarnings } from "./data/marketdata";
import { settledUSSessionDate } from "./data/volume";
import { DESK_VIEW_FILE, readDeskView, writeOwnedJsonAtomic } from "./desk-view";
import { ownedText, safeRoot } from "./idea-journal";
import { hasPendingCloseObligation, readLevelState } from "./level-watch";
import {
  PROJECTION_FILE,
  PROJECTION_MAX_BYTES,
  ProjectionFloorOverflowError,
  SERIOUS_SEC_FORMS,
  buildProjection,
  isProjectionFresh,
  isProjectionPaired,
  readProjection,
  type AlarmRuntimeEntry,
  type ProjectionV2,
  type RecentFilingInput,
  type StandingPlanStatus,
} from "./projection";
import { readResultsWatchState } from "./results-watch";
import { standingPlans } from "./standing-plans";
import { isCoreActivated } from "./store-readers";
import { readWealthPoints } from "./wealth";

export type RebuildResult =
  | { ok: true; status: "rebuilt" | "fresh"; bookState: BookState; projection: ProjectionV2; bytes: number }
  | { ok: false; status: "no-agreements" | "error"; error: string };

export type RebuildOptions = {
  now?: string;
  trigger?: string;
  force?: boolean;
  /** Internal test seam: throw right after writing book-state.json (before writing projection.json) to prove partial-publication recovery. */
  crashAfterBookWrite?: boolean;
};

function listFilesRecursive(root: string, predicate: (name: string) => boolean): string[] {
  if (!existsSync(root)) return [];
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, ent.name);
      if (ent.isDirectory()) walk(full);
      else if (ent.isFile() && predicate(ent.name)) out.push(full);
    }
  };
  walk(root);
  return out.sort();
}

/** Dynamically discovers every file on disk consumed by the rebuild inside the selected root (never ambient config).
 * The one file left out is old-coin-watch.json: its watch saves it after every lookup, so a busy block could change it
 * during each of the consistent read's tries and fail the rebuild. Its 30-minute limit renews the row instead. */
export function discoverRebuildSourcePaths(dir: string): string[] {
  const fixed = [
    // Every file that decides the agreements' authority, from the same list the readers keep, so an interrupted
    // write (store behind its history, a pending write, a journal) never leaves a fresh-looking cached projection.
    ...AGREEMENTS_AUTHORITY_FILES.map(name => join(dir, name)),
    join(dir, DESK_VIEW_FILE),
    join(dir, "desk.config.json"),
    join(dir, "flex", "latest.xml"),
    join(dir, "flex", "trades-latest.xml"),
    join(dir, "flex", "predecessors.json"),
    join(dir, "level-watch-state.json"),
    join(dir, "level-watch-status.json"),
    join(dir, "standing-plans.json"),
    join(dir, "logs", "btc-band-rule-status.json"),
    join(dir, "btc-band-rule", "fit.json"),
    join(dir, "btc-band-rule", "current.json"),
    join(dir, "btc-band-rule", "ledger.json"),
    join(dir, "results-watch", "state.json"),
    join(dir, "logs", "results-dates-status.json"),
  ];
  const dynamic = [
    ...listFilesRecursive(join(dir, "flex", "history"), n => n.endsWith(".xml")),
    ...listFilesRecursive(join(dir, "account-readings"), n => n.endsWith(".json")),
    ...listFilesRecursive(join(dir, "market-history"), n => n.endsWith(".json")),
    ...listFilesRecursive(join(dir, "btc-band-rule"), n => n.endsWith(".json")),
    ...listFilesRecursive(join(dir, "wealth"), n => /^\d{4}-\d{2}-\d{2}\.json$/.test(n)),
    ...listFilesRecursive(join(dir, "notes"), n => n.endsWith(".md")),
    ...listFilesRecursive(join(dir, "cache", "earnings"), n => n.endsWith(".json")),
    ...listFilesRecursive(join(dir, "earnings-confirmations"), n => n.endsWith(".json")),
  ];
  return [...new Set([...fixed, ...dynamic])].filter(p => existsSync(p)).sort();
}

function sameGenerations(a: SourceGeneration[], b: SourceGeneration[]): boolean {
  return a.length === b.length
    && a.every((x, i) => x.path === b[i]!.path && x.mtimeMs === b[i]!.mtimeMs && x.size === b[i]!.size && x.sha256Prefix === b[i]!.sha256Prefix);
}

function readJsonStrict<T>(file: string): { present: false } | { present: true; ok: true; data: T } | { present: true; ok: false; error: string } {
  if (!existsSync(file)) return { present: false };
  try {
    return { present: true, ok: true, data: JSON.parse(ownedText(file)) as T };
  } catch (e) {
    return { present: true, ok: false, error: e instanceof Error ? e.message : "unreadable JSON" };
  }
}

function readWealthHighFromDir(dir: string, account: string | undefined, baseCcy: string, warnings: string[]): BookStateInputs["wealthHigh"] {
  const wealthDir = join(dir, "wealth");
  if (!existsSync(wealthDir)) return null;
  try {
    const all = readWealthPoints(dir);
    const expectedKey = account ? createHash("sha256").update(account).digest("hex") : undefined;
    const matched = all.filter(p =>
      typeof p.nav === "number" && Number.isFinite(p.nav) && p.nav > 0
      && p.currency === baseCcy
      && (!expectedKey || p.accountKey === expectedKey),
    );
    if (!matched.length) return null;
    let best = matched[0]!;
    for (const p of matched) if (p.nav > best.nav) best = p;
    const latest = matched.at(-1)!;
    return { highNavBase: best.nav, highDate: best.date, latestAsOf: latest.observedAt || latest.date };
  } catch (e) {
    warnings.push(`Wealth history unreadable: ${e instanceof Error ? e.message : "invalid wealth JSON"}.`);
    return null;
  }
}

export function readAlarmRuntimeFromDir(dir: string, warnings: string[]): { pollAsOf?: string; unavailableReason?: string; levels: Record<string, AlarmRuntimeEntry> } {
  const statusRes = readJsonStrict<{ asOf?: string; noLongerHeld?: string[]; delivery?: Array<{ id?: string }> }>(join(dir, "level-watch-status.json"));
  const statusData = statusRes.present && statusRes.ok ? statusRes.data : undefined;
  if (statusRes.present && !statusRes.ok) warnings.push(`level-watch-status.json unreadable: ${statusRes.error}`);

  const statePath = join(dir, "level-watch-state.json");
  if (!existsSync(statePath)) {
    return { pollAsOf: statusData?.asOf, levels: {} };
  }
  try {
    const state = readLevelState(dir);
    const failedKeys = new Set<string>();
    for (const n of state.notices) {
      if (Object.values(n.channels).some(c => c === "failed" || c === "uncertain")) failedKeys.add(n.levelKey);
    }
    const noLongerHeld = new Set(statusData?.noLongerHeld ?? []);
    const levels: Record<string, AlarmRuntimeEntry> = {};
    for (const [key, mem] of Object.entries(state.levels)) {
      if (mem.generation === "removed") continue;
      let sym: string | undefined;
      try { sym = JSON.parse(key)?.[0]; } catch { /* ignore */ }
      levels[key] = {
        armed: mem.armed,
        ...(mem.lastTouchDay ? { lastTouchDay: mem.lastTouchDay } : {}),
        ...(hasPendingCloseObligation(mem) ? { pendingClose: true } : {}),
        ...(failedKeys.has(key) ? { deliveryFailed: true } : {}),
        ...(sym && noLongerHeld.has(sym) ? { noLongerHeld: true } : {}),
      };
    }
    return { pollAsOf: statusData?.asOf, levels };
  } catch (e) {
    const reason = e instanceof Error ? e.message : "level-watch-state.json is corrupt";
    return { pollAsOf: statusData?.asOf, unavailableReason: reason, levels: {} };
  }
}

/** Notes whose headline names a serious SEC form become filing rows. Other notes no longer reach the projection:
 * whats_new.notes carries the last 25 hours of them whole.
 * A job that revises a note writes a new immutable file under the same run, so revisions are folded to the latest
 * first, as readNotes does: a background, non-interactive note with a run id is keyed by run, job and title, and the
 * highest revision wins (ties go to the later createdAt, then the later file). Without this, each revision of one
 * note was its own row. The legacy run-log link and metadata-update files
 * that readNotes also honours are left out: they concern old notes, outside the projection's one-day window. */
function readFilingNotesFromDir(dir: string, warnings: string[]): RecentFilingInput[] {
  const notesDir = join(dir, "notes");
  if (!existsSync(notesDir)) return [];
  type Parsed = { file: string; at: string; headline: string; symbol?: string; revision: number };
  const latest = new Map<string, Parsed>();
  const newer = (a: Parsed, b: Parsed) => a.revision !== b.revision ? a.revision > b.revision
    : Date.parse(a.at) !== Date.parse(b.at) ? Date.parse(a.at) > Date.parse(b.at) : a.file > b.file;
  for (const file of listFilesRecursive(notesDir, n => n.endsWith(".md"))) {
    try {
      const text = ownedText(file);
      const fm = text.match(/^---\r?\n([\s\S]*?)\r?\n---/);
      if (!fm) continue;
      const meta = Bun.YAML.parse(fm[1]!) as Record<string, unknown> | null;
      if (!meta || typeof meta !== "object") continue;
      const at = typeof meta.createdAt === "string" ? meta.createdAt : new Date(statSync(file).mtimeMs).toISOString();
      const headline = typeof meta.headline === "string" && meta.headline.trim()
        ? meta.headline.trim()
        : (typeof meta.title === "string" ? meta.title.trim() : "");
      if (!headline) continue;
      const symbols = Array.isArray(meta.symbols) ? meta.symbols.filter((s): s is string => typeof s === "string") : [];
      const symbol = symbols[0];
      const job = typeof meta.job === "string" ? meta.job.trim() : "";
      const runId = typeof meta.runId === "string" ? meta.runId : "";
      const title = typeof meta.title === "string" ? meta.title : "";
      const revision = typeof meta.revision === "number" && Number.isSafeInteger(meta.revision) && meta.revision > 0 ? meta.revision : 0;
      const key = meta.source === "background" && job && job !== "interactive" && runId && Number.isFinite(Date.parse(at))
        ? JSON.stringify([runId, job, title]) : undefined;
      const parsed: Parsed = { file, at, headline, ...(symbol ? { symbol } : {}), revision };
      const slot = key ?? `file:${file}`, prev = latest.get(slot);
      if (!prev || newer(parsed, prev)) latest.set(slot, parsed);
    } catch {
      warnings.push(`Unreadable note skipped during rebuild: ${file.slice(dir.length + 1)}`);
    }
  }
  const filingNotes: RecentFilingInput[] = [];
  for (const n of latest.values()) {
    // Non-results serious SEC filings recorded in notes (e.g. NT 10-Q, NT 10-K, SC 13D, 8-K, 6-K). Only the latest
    // revision counts, so a revision that drops the form also drops the row.
    const formMatch = n.headline.match(/\b(NT 10-[QK]|SC 13D|8-K|6-K|10-[QK])\b/);
    if (formMatch && SERIOUS_SEC_FORMS.has(formMatch[1]!)) {
      filingNotes.push({ at: n.at, ...(n.symbol ? { symbol: n.symbol } : {}), form: formMatch[1]!, summary: n.headline });
    }
  }
  return filingNotes;
}

function readRecentFilingsFromDir(dir: string, warnings: string[]): RecentFilingInput[] {
  const rwDir = join(dir, "results-watch");
  const rwStateFile = join(rwDir, "state.json");
  if (!existsSync(rwStateFile)) return [];
  try {
    const state = readResultsWatchState(rwDir);
    const out: RecentFilingInput[] = [];
    for (const f of Object.values(state.filings)) {
      const filingExt = f.filing as { publishedAt?: string; filedAt?: string };
      const foundExt = f as { observedAt?: string };
      const at = filingExt.publishedAt ?? filingExt.filedAt ?? foundExt.observedAt;
      if (!at || !Number.isFinite(Date.parse(at))) continue;
      const form = f.filing.form || "8-K";
      out.push({
        at,
        symbol: f.name.symbol,
        form,
        summary: f.filing.headline || `${f.name.symbol} ${form}`,
      });
    }
    return out;
  } catch (e) {
    warnings.push(`results-watch/state.json unreadable: ${e instanceof Error ? e.message : "invalid state"}.`);
    return [];
  }
}

function readBtcBandFromDir(
  dir: string,
  btcPlanId: string | undefined,
  valuation: { baseCurrency: string; navBase: number | null; readingAt: string | null },
  warnings: string[],
): { asOf?: string; status?: "ok" | "waiting" | "error" | "unavailable"; summary?: string } {
  const statusFile = join(dir, "logs", "btc-band-rule-status.json");
  const statusRes = readJsonStrict<{ status?: string; message?: string; checkedAt?: string }>(statusFile);
  if (statusRes.present && !statusRes.ok) {
    warnings.push(`btc-band status unreadable: ${statusRes.error}`);
    return { status: "error", summary: `btc-band status unreadable: ${statusRes.error}` };
  }
  const st = statusRes.present && statusRes.ok ? statusRes.data : undefined;
  let viewSummary: string | undefined;
  let viewAsOf: string | undefined;
  if (btcPlanId) {
    try {
      const view = readBtcBandRuleView(btcPlanId, valuation, dir);
      if (view) {
        viewAsOf = view.fittedAt;
        viewSummary = view.latestAction?.text ?? `Fit ${view.fitSunday}`;
      }
    } catch (e) {
      warnings.push(e instanceof Error ? e.message : "btc-band view unreadable");
      return { asOf: st?.checkedAt, status: "error", summary: e instanceof Error ? e.message : "btc-band view unreadable" };
    }
  }
  if (st?.status === "error") {
    return { asOf: st.checkedAt ?? viewAsOf, status: "error", summary: st.message || "btc-band error" };
  }
  if (st?.status === "waiting") {
    return { asOf: st.checkedAt ?? viewAsOf, status: "waiting", summary: viewSummary ?? st.message ?? "waiting" };
  }
  if (st?.status === "ok" || viewSummary) {
    return { asOf: st?.checkedAt ?? viewAsOf, status: "ok", summary: viewSummary ?? st?.message ?? "ok" };
  }
  return {};
}

function readOldCoinFromDir(dir: string, warnings: string[]): { asOf?: string; error?: string; summary?: string } {
  const res = readJsonStrict<{ lastSuccessAt?: string | null; lastHeight?: number | null }>(join(dir, "old-coin-watch.json"));
  if (!res.present) return {};
  if (!res.ok) {
    warnings.push(`old-coin-watch.json unreadable: ${res.error}`);
    return { error: res.error };
  }
  return {
    asOf: res.data.lastSuccessAt ?? undefined,
    summary: typeof res.data.lastHeight === "number" ? `height ${res.data.lastHeight}` : "no block read yet",
  };
}

function readResultsDatesAsOf(dir: string, warnings: string[]): string | undefined {
  const res = readJsonStrict<{ finishedAt?: string }>(join(dir, "logs", "results-dates-status.json"));
  if (res.present && !res.ok) { warnings.push(`results-dates-status.json unreadable: ${res.error}`); return undefined; }
  return res.present && res.ok ? res.data.finishedAt : undefined;
}

function inferTechSymbols(agreements: AgreementsStore): string[] | undefined {
  const techBets = agreements.bets.filter(b => /tech|ai|builder|semi|cloud/i.test(`${b.id} ${b.name}`));
  if (!techBets.length) return undefined;
  return [...new Set(techBets.flatMap(b => b.symbols))];
}

function parseOptionContractInfo(symbol: string): { putCall?: "C" | "P"; strike?: number; expiry?: string } {
  const human = symbol.trim().match(/\b(\d{4})-?(\d{2})-?(\d{2})\s+([CP])(\d+(?:\.\d+)?)\b/i);
  if (human) {
    return {
      expiry: `${human[1]}-${human[2]}-${human[3]}`,
      putCall: human[4]!.toUpperCase() as "C" | "P",
      strike: Number(human[5]),
    };
  }
  const occ = symbol.trim().match(/\s+(\d{2})(\d{2})(\d{2})([CP])(\d{8})$/i);
  if (occ) {
    return {
      expiry: `20${occ[1]}-${occ[2]}-${occ[3]}`,
      putCall: occ[4]!.toUpperCase() as "C" | "P",
      strike: Number(occ[5]) / 1000,
    };
  }
  return {};
}

function evidenceStampMs(v: string): number {
  return /^\d{4}-\d{2}-\d{2}$/.test(v) ? Date.parse(`${v}T00:00:00Z`) : Date.parse(v);
}

function olderStamp(a: string | undefined, b: string | undefined): string | undefined {
  if (!a) return b;
  if (!b) return a;
  const am = evidenceStampMs(a), bm = evidenceStampMs(b);
  if (!Number.isFinite(am)) return b;
  if (!Number.isFinite(bm)) return a;
  return am <= bm ? a : b;
}

function loadDiskInputs(dir: string, now: string, agreements: AgreementsStore): {
  bookInputs: BookStateInputs;
  deskView: ReturnType<typeof readDeskView>;
  alarmRuntime: ReturnType<typeof readAlarmRuntimeFromDir>;
  earnings: { asOf?: string; resultsDatesAsOf?: string; nextBySymbol: Record<string, string> };
  watchers: {
    standingPlansAsOf?: string; standingPlansError?: string; standingPlans: StandingPlanStatus[];
    btcBandAsOf?: string; btcBandStatus?: "ok" | "waiting" | "error" | "unavailable"; btcBandSummary?: string;
    oldCoinAsOf?: string; oldCoinError?: string; oldCoinSummary?: string;
  };
  recentFilings: RecentFilingInput[];
} {
  const warnings: string[] = [];
  const nowMs = Date.parse(now);
  const flexRaw = flexBookDetails(dir);
  const flex = flexRaw?.valid ? flexRaw : undefined;
  if (flexRaw && !flexRaw.valid) warnings.push(...flexRaw.warnings);
  if (flex) warnings.push(...flex.warnings);

  const reading = lastAccountReading(flex?.account, warnings, { dataDir: dir, warnOnCorrupt: true, nowMs });
  const useReading = Boolean(reading && reading.netLiquidationAvailable !== false && reading.netLiquidation > 0
    && (!flex || readingNewerThanStatement(reading, flex.asOf)));

  const baseCcy = (useReading ? reading!.baseCurrency : flex?.baseCurrency) ?? "EUR";
  const accountId = (useReading ? reading!.account : flex?.account) ?? flex?.account;
  const navBase = useReading ? reading!.netLiquidation : (flex?.navBase ?? null);
  const hasValidAccount = (useReading || Boolean(flex && flex.navBase !== null && flex.navBase > 0)) && navBase !== null && navBase > 0;

  let cashByCurrency: CashCurrencyRow[] = [];
  if (useReading && reading) {
    if (reading.cashByCurrency && Object.keys(reading.cashByCurrency).length > 0) {
      cashByCurrency = Object.entries(reading.cashByCurrency).map(([currency, endingCash]) => ({
        currency,
        endingCash,
        // Live readings do not report settledCash — NEVER fabricate min(ending, oldSettled)!
        settledCash: null,
        fxToBase: currency === baseCcy ? 1 : (reading.fx[currency] && reading.fx[currency]! > 0 ? reading.fx[currency]! : null),
        fxDate: reading.fetchedAt.slice(0, 10),
      }));
    } else if (Number.isFinite(reading.totalCash)) {
      cashByCurrency = [{ currency: baseCcy, endingCash: reading.totalCash, settledCash: null, fxToBase: 1, fxDate: reading.fetchedAt.slice(0, 10) }];
    }
  } else if (flex) {
    cashByCurrency = flex.cashByCurrency;
  }

  const positions = useReading && reading
    ? reading.positions.filter(p => !["OPT", "FOP"].includes(p.secType)).map(p => {
        const fx = p.currency === baseCcy ? 1 : (reading.fx[p.currency] && reading.fx[p.currency]! > 0 ? reading.fx[p.currency]! : null);
        // Never turn missing foreign FX or missing mark on a nonzero holding into valueBase 0!
        const markPrice = Number.isFinite(p.marketPrice) && (p.marketPrice > 0 || p.quantity === 0) ? p.marketPrice : null;
        const valueBase = fx !== null && Number.isFinite(p.marketValue) ? p.marketValue * fx : null;
        if (p.quantity !== 0 && (markPrice === null || valueBase === null)) {
          warnings.push(`Reading position ${p.symbol} (${p.currency}) missing ${valueBase === null ? "FX/base valuation" : "mark price"}; valuation unavailable.`);
        }
        return {
          symbol: p.symbol,
          assetCategory: (p.secType === "CASH" ? "CASH" : p.secType === "STK" ? "STK" : "OTHER") as "STK" | "ETF" | "OPT" | "FOP" | "CASH" | "OTHER",
          currency: p.currency,
          qty: p.quantity,
          markPrice,
          valueBase,
          fxToBase: fx,
        };
      })
    : (flex?.positions ?? []);

  const options = useReading && reading
    ? reading.positions.filter(p => ["OPT", "FOP"].includes(p.secType) && p.option).map(p => {
        const opt = p.option!;
        const fx = p.currency === baseCcy ? 1 : (reading.fx[p.currency] && reading.fx[p.currency]! > 0 ? reading.fx[p.currency]! : null);
        const underlyingPos = reading.positions.find(u => u.symbol === opt.underlying && !["OPT", "FOP"].includes(u.secType));
        return {
          symbol: opt.underlying,
          contract: p.symbol,
          putCall: (opt.right === "C" ? "C" : "P") as "C" | "P",
          strike: opt.strike,
          expiry: opt.expiry.replace(/^(\d{4})(\d{2})(\d{2})$/, "$1-$2-$3"),
          qty: p.quantity,
          multiplier: opt.multiplier || 100,
          currency: p.currency,
          fxToBase: fx,
          valueBase: fx !== null && Number.isFinite(p.marketValue) ? p.marketValue * fx : null,
          ...(underlyingPos ? { underlyingPrice: underlyingPos.marketPrice, underlyingAsOf: reading.fetchedAt } : {}),
        };
      })
    : (flex?.options ?? []).map(o => ({ ...o, ...(flex ? { underlyingAsOf: flex.asOf } : {}) }));

  // Preserve native broker orderId/permId when present; otherwise use a deterministic content key (never array index!).
  const restingOrders: RawRestingOrder[] = (useReading && reading?.restingOrders?.orders ? reading.restingOrders.orders : []).map(ord => {
    const rawId = (ord as { orderId?: unknown; permId?: unknown }).orderId ?? (ord as { permId?: unknown }).permId;
    const contentKey = createHash("sha256").update(JSON.stringify([
      ord.symbol, ord.option ?? null, ord.side, ord.quantity, ord.orderType, ord.limit, ord.stop, ord.timeInForce, ord.goodTill,
    ])).digest("hex").slice(0, 16);
    return {
      orderId: rawId !== undefined ? String(rawId) : `ord:${contentKey}`,
      ...((ord as { permId?: unknown }).permId !== undefined ? { permId: String((ord as { permId?: unknown }).permId) } : {}),
      symbol: ord.option?.underlying ?? ord.symbol,
      side: /^B/i.test(ord.side) ? "BUY" : "SELL",
      qty: ord.quantity ?? 0,
      ...(ord.limit !== null && ord.limit !== undefined ? { limitPrice: ord.limit } : {}),
      placedAt: reading!.restingOrders!.asOf ?? reading!.fetchedAt,
    };
  });

  // Preserve ALL reading fills with full security identity, multiplier, and cancel/correct lifecycle.
  const fills: RawFill[] = [];
  if (reading) {
    for (const f of reading.fills) {
      const iso = readingFillInstant(f);
      if (!iso) continue;
      const fx = f.currency === baseCcy ? 1 : (reading.fx[f.currency] && reading.fx[f.currency]! > 0 ? reading.fx[f.currency]! : null);
      const isOpt = f.secType === "OPT" || f.secType === "FOP";
      const matchedOptPos = isOpt
        ? reading.positions.find(p => (f.conId !== undefined && p.conId === f.conId) || p.symbol === f.symbol)
        : undefined;
      const parsedOpt = isOpt ? parseOptionContractInfo(f.symbol) : {};
      const ext = f as {
        multiplier?: number; putCall?: "C" | "P"; strike?: number; expiry?: string;
        action?: "trade" | "bust" | "correction"; cancelsExecId?: string; assignmentLeg?: boolean;
      };
      const putCall = ext.putCall ?? (matchedOptPos?.option?.right === "C" || matchedOptPos?.option?.right === "P" ? matchedOptPos.option.right : parsedOpt.putCall);
      const strike = ext.strike ?? matchedOptPos?.option?.strike ?? parsedOpt.strike;
      const expiry = ext.expiry ?? matchedOptPos?.option?.expiry?.replace(/^(\d{4})(\d{2})(\d{2})$/, "$1-$2-$3") ?? parsedOpt.expiry;
      const multiplier = ext.multiplier ?? matchedOptPos?.option?.multiplier ?? (isOpt ? 100 : undefined);
      fills.push({
        execId: f.execId ?? `reading:${f.symbol}:${iso}:${f.quantity}:${f.price}`,
        symbol: f.underlying || f.symbol,
        ...(isOpt ? { contract: f.symbol } : {}),
        ...(putCall ? { putCall } : {}),
        ...(strike !== undefined ? { strike } : {}),
        ...(expiry ? { expiry } : {}),
        side: /^B/i.test(f.side) ? "BUY" : "SELL",
        qty: Math.abs(f.quantity),
        price: f.price,
        currency: f.currency,
        fxToBase: fx,
        executedAt: iso,
        action: ext.action ?? "trade",
        ...(ext.cancelsExecId ? { cancelsExecId: ext.cancelsExecId } : {}),
        ...(reading.account ? { account: reading.account } : {}),
        secType: f.secType,
        ...(multiplier !== undefined ? { multiplier } : {}),
        ...(f.conId !== undefined ? { conId: String(f.conId) } : {}),
        ...(ext.assignmentLeg ? { assignmentLeg: true } : {}),
      });
    }
  }

  const fxByCcy = new Map<string, number>([[baseCcy, 1]]);
  for (const c of cashByCurrency) if (c.fxToBase !== null && c.fxToBase > 0 && !fxByCcy.has(c.currency)) fxByCcy.set(c.currency, c.fxToBase);
  for (const p of positions) if (p.fxToBase !== null && p.fxToBase > 0 && !fxByCcy.has(p.currency)) fxByCcy.set(p.currency, p.fxToBase);
  const markBySymbol = new Map<string, number>();
  for (const p of positions) if (p.markPrice !== null && p.markPrice > 0) markBySymbol.set(p.symbol, p.markPrice);
  for (const o of options) if (o.underlyingPrice !== undefined && o.underlyingPrice > 0 && !markBySymbol.has(o.symbol)) markBySymbol.set(o.symbol, o.underlyingPrice);

  // Scoped YTD closed-lot history, post-statement fills, splits, and assignments from flex/trades-latest.xml.
  const ytdStart = `${now.slice(0, 4)}-01-01`;
  const claimEndDate = flex?.asOf ?? settledUSSessionDate(now);
  let closedLotsYtd: RawClosedLot[] | null = null;
  const splits: RawSplit[] = [...(flex?.splits ?? [])];
  const assignments: RawAssignment[] = [...(flex?.assignments ?? [])];

  try {
    const tr = flexTrades(ytdStart, undefined, dir);
    if (tr && (!accountId || !tr.account || tr.account === accountId)) {
      // Prove BOTH full YTD start (<= Jan 1) AND endpoint (>= book claim date), no gaps/mergeError,
      // AND reconcile every YTD closing execution against complete CLOSED_LOT detail (`lotDetailAvailable === true`)!
      const coverageProven = Boolean(
        tr.coveredFrom && tr.coveredFrom <= ytdStart
        && tr.coveredUntil && tr.coveredUntil >= claimEndDate
        && !tr.mergeError
        && !(tr.coverageGaps && tr.coverageGaps.length > 0),
      );
      if (!coverageProven) {
        const why = tr.mergeError
          ? `merge error (${tr.mergeError})`
          : tr.coverageGaps?.length
            ? `coverage gaps (${tr.coverageGaps.map(g => `${g.from}..${g.to}`).join(", ")})`
            : !tr.coveredFrom || tr.coveredFrom > ytdStart
              ? `coverage ${tr.coveredFrom || "?"}..${tr.coveredUntil || "?"} does not start by ${ytdStart}`
              : `coverage ${tr.coveredFrom}..${tr.coveredUntil || "?"} does not reach book date ${claimEndDate}`;
        warnings.push(`Flex trade history does not prove full YTD coverage (${why}); YTD taxable realized gain unproven.`);
        closedLotsYtd = null;
      } else {
        const mapped: RawClosedLot[] = [];
        let lotIncomplete = false;
        const ytdClosingTrades = tr.trades.filter(t =>
          t.date >= ytdStart
          && (t.openClose === "C" || Boolean(t.openClose?.split(/[;,\s]+/).includes("C")))
          && t.assetClass !== "CASH"
          && t.action !== "bust",
        );
        const missingClosingDetail = ytdClosingTrades.filter(t => t.lotDetailAvailable !== true);
        if (missingClosingDetail.length > 0) {
          lotIncomplete = true;
          warnings.push(`YTD closing execution(s) (${missingClosingDetail.map(t => `${t.symbol} ${t.date}`).slice(0, 5).join(", ")}) lack complete CLOSED_LOT detail; YTD taxable realized gain unproven.`);
        }
        for (const cl of tr.closedLots) {
          if (!cl.opened || !/^\d{4}-\d{2}-\d{2}$/.test(cl.opened) || cl.realizedBase === undefined || !Number.isFinite(cl.realizedBase)) {
            lotIncomplete = true;
            warnings.push(`Closed lot for ${cl.symbol} on ${cl.date} missing open date or base-currency realized P&L; YTD taxable gain unproven.`);
            continue;
          }
          mapped.push({ symbol: cl.symbol, openedDate: cl.opened, closedDate: cl.date, realizedBase: cl.realizedBase });
        }
        closedLotsYtd = lotIncomplete ? null : mapped;
      }

      // Pull post-statement corporate actions (splits) and normalized assignments from trades-latest.xml too!
      const splitKeys = new Set(splits.map(s => `${s.symbol}|${s.date}|${s.ratio}`));
      for (const ca of tr.corporateActions ?? []) {
        if (!ca.symbol || !ca.date || ca.ratio === undefined || ca.ratio <= 0) continue;
        const k = `${ca.symbol}|${ca.date}|${ca.ratio}`;
        if (!splitKeys.has(k)) {
          splitKeys.add(k);
          splits.push({ symbol: ca.symbol, date: ca.date, ratio: ca.ratio });
        }
      }
      const tradeAssignments = flexTradeAssignments(dir, baseCcy, fxByCcy, markBySymbol);
      assignments.push(...tradeAssignments);

      const assignedOptContracts = new Set(assignments.map(a => `${a.date}|${a.contract}`));

      // Preserve option contract identity, multiplier, assignmentLeg, and cancel/bust/correction lineage!
      for (const t of tr.trades) {
        const execId = t.execId ?? t.transactionID;
        if (!execId) continue;
        const isOpt = t.assetClass === "OPT" || t.assetClass === "FOP";
        // Option-leg code="A" executions are already represented in `assignments` (avoid double-reducing the contract!).
        if (isOpt && t.assignmentLeg && assignedOptContracts.has(`${t.date}|${t.symbol}`)) continue;
        const executedAt = t.time ?? (t.date ? `${t.date}T20:00:00Z` : undefined);
        if (!executedAt) continue;
        const fx = t.currency === baseCcy ? 1 : (t.fxRateToBase ?? fxByCcy.get(t.currency) ?? null);
        const parsedOpt = isOpt ? parseOptionContractInfo(t.symbol) : {};
        const putCall = t.putCall ?? parsedOpt.putCall;
        const strike = t.strike ?? parsedOpt.strike;
        const expiry = t.expiry ?? parsedOpt.expiry;
        fills.push({
          execId,
          symbol: t.underlying || t.symbol,
          ...(isOpt ? { contract: t.symbol } : {}),
          ...(putCall ? { putCall } : {}),
          ...(strike !== undefined ? { strike } : {}),
          ...(expiry ? { expiry } : {}),
          side: t.side === "BUY" ? "BUY" : "SELL",
          qty: Math.abs(t.quantity),
          price: t.price,
          currency: t.currency,
          fxToBase: fx,
          executedAt,
          action: t.action ?? "trade",
          ...(t.cancelsExecId ? { cancelsExecId: t.cancelsExecId } : {}),
          ...(t.account ? { account: t.account } : {}),
          secType: t.assetClass,
          ...(t.multiplier !== undefined ? { multiplier: t.multiplier } : {}),
          ...(t.conId !== undefined ? { conId: String(t.conId) } : {}),
          ...(t.assignmentLeg ? { assignmentLeg: true } : {}),
        });
      }
    }
  } catch (e) {
    warnings.push(`Flex trades unreadable: ${e instanceof Error ? e.message : "parse error"}.`);
    closedLotsYtd = null;
  }

  const wealthHigh = readWealthHighFromDir(dir, accountId, baseCcy, warnings);
  const deskView = readDeskView(dir);

  // Collect earnings dates strictly from dir (for held stocks + linked outside results symbols).
  const earnSyms = new Set<string>(positions.filter(p => p.assetCategory === "STK").map(p => p.symbol));
  if (deskView.ok) {
    for (const o of deskView.data.outside) {
      if (o.kind === "results") {
        for (const s of o.symbols ?? (o.symbol ? [o.symbol] : [])) earnSyms.add(s);
      }
    }
  }
  const todayYmd = now.slice(0, 10);
  const nextBySymbol: Record<string, string> = {};
  let latestEarnFetch: string | undefined;
  for (const sym of earnSyms) {
    const rows = savedEarnings(sym, dir);
    const upcoming = rows.filter(r => r.reportDate >= todayYmd).sort((a, b) => a.reportDate.localeCompare(b.reportDate))[0];
    if (upcoming) nextBySymbol[sym] = upcoming.reportDate;
    const fetched = earningsFetchedAt(sym, dir);
    if (fetched && (!latestEarnFetch || fetched > latestEarnFetch)) latestEarnFetch = fetched;
  }
  const resultsDatesAsOf = readResultsDatesAsOf(dir, warnings);

  // Standing plans via the REAL standingPlans() engine: real statuses, real plan evidence clock, explicit errors!
  const plansConfigured = existsSync(join(dir, "standing-plans.json"));
  const spNotes: string[] = [];
  const spRows = standingPlans(spNotes, now, { dataDir: dir });
  warnings.push(...spNotes);
  let standingPlansAsOf: string | undefined;
  let standingPlansMissingEvidence = false;
  let standingPlansError: string | undefined = plansConfigured && spRows.length === 0 && spNotes.length > 0
    ? spNotes.join("; ")
    : undefined;
  let btcPlanId: string | undefined;
  const standingPlanStatuses: StandingPlanStatus[] = spRows.map(sp => {
    // A plan without a configured id, whose name no other plan shares and no plan has as its id,
    // carries its name so the projection matches a name-keyed override by the same rule as standingPlans().
    const nameIsKey = sp.planIdentity.origin !== "configured" && spRows.filter(r => r.name === sp.name).length === 1 && !spRows.some(r => r.planId === sp.name);
    const base = { id: sp.planId ?? sp.name, ...(nameIsKey ? { name: sp.name } : {}) }, id = base.id;
    if (/bitcoin|\bBTC/i.test(`${sp.name} ${sp.scoreSymbol}`)) btcPlanId = id;
    const tw = sp.thisWeek as {
      status?: string; scheduled?: number | null; pauseVerificationError?: string;
      evidence?: { complete?: boolean; statementThrough?: string | null; through?: string; fillsAsOf?: string };
    } | null;
    const isPaused = Boolean((sp as { paused?: unknown }).paused) || tw?.status === "paused";
    const isUnverified = Boolean((sp as { pauseUnverified?: boolean }).pauseUnverified) || tw?.status === "unverified";

    // Derive plan evidence age strictly from score bar date + ledger coverage/fills evidence (NEVER goalProgress.asOf!).
    const scoreDate = sp.currentScore?.date;
    const ev = tw?.evidence;
    const ledgerDate = ev?.complete
      ? (ev.fillsAsOf ?? ev.statementThrough ?? ev.through)
      : (ev?.statementThrough ?? undefined);
    const planEvidenceAsOf = scoreDate && ledgerDate ? olderStamp(scoreDate, ledgerDate) : undefined;
    if (!isPaused && !isUnverified) {
      if (!planEvidenceAsOf) standingPlansMissingEvidence = true;
      else standingPlansAsOf = olderStamp(standingPlansAsOf, planEvidenceAsOf);
    }

    if (isUnverified) {
      const errMsg = tw?.pauseVerificationError ?? "pause status unverified";
      if (!standingPlansError) standingPlansError = errMsg;
      return { ...base, status: "unavailable", error: errMsg };
    }
    if (isPaused) {
      const pauseWords = (sp as { paused?: { words?: string } }).paused?.words;
      return { ...base, status: "paused", paused: true, ...(pauseWords ? { note: `paused: ${pauseWords}` } : { note: "paused" }) };
    }
    const rawStatus = tw?.status;
    const status: StandingPlanStatus["status"] =
      rawStatus === "bought" || rawStatus === "partly bought" || rawStatus === "not bought" || rawStatus === "unknown"
        ? rawStatus
        : "unavailable";
    const bought = status === "bought";
    const scheduled = tw?.scheduled !== null && tw?.scheduled !== undefined ? `${tw.scheduled} ${sp.currency}` : undefined;
    return {
      ...base,
      status,
      ...(scheduled ? { scheduled } : {}),
      bought,
      note: `${status}${scheduled ? ` (${scheduled})` : ""}`,
    };
  });
  if (standingPlansMissingEvidence) standingPlansAsOf = undefined;

  const btcBand = readBtcBandFromDir(dir, btcPlanId, { baseCurrency: baseCcy, navBase, readingAt: useReading ? reading!.fetchedAt : (flex?.asOf ?? null) }, warnings);
  const oldCoin = readOldCoinFromDir(dir, warnings);
  const alarmRuntime = readAlarmRuntimeFromDir(dir, warnings);
  const recentFilings = [...readRecentFilingsFromDir(dir, warnings), ...readFilingNotesFromDir(dir, warnings)];

  const bookInputs: BookStateInputs = {
    now,
    dataDir: dir,
    account: hasValidAccount
      ? {
          status: "ok",
          src: useReading ? "reading" : "statement",
          asOf: useReading ? reading!.fetchedAt : flex!.asOf,
          ...(flex ? { stmtAsOf: flex.asOf } : {}),
          base: baseCcy,
          navBase: navBase!,
          excessLiquidityBase: useReading ? (reading!.excessLiquidity ?? null) : null,
        }
      : {
          status: "unavailable",
          src: "unavailable",
          asOf: null,
          base: baseCcy,
          navBase: null,
          excessLiquidityBase: null,
        },
    cashByCurrency,
    positions,
    lots: flex?.lots ?? [],
    closedLotsYtd,
    options,
    fills,
    restingOrders,
    splits,
    assignments,
    wealthHigh,
    fundMap: agreements.fundMap,
    techSymbols: inferTechSymbols(agreements),
    sourceWarnings: warnings,
  };

  return {
    bookInputs,
    deskView,
    alarmRuntime,
    earnings: { asOf: latestEarnFetch ?? resultsDatesAsOf, resultsDatesAsOf, nextBySymbol },
    watchers: {
      standingPlansAsOf,
      ...(standingPlansError ? { standingPlansError } : {}),
      standingPlans: standingPlanStatuses,
      btcBandAsOf: btcBand.asOf,
      btcBandStatus: btcBand.status,
      btcBandSummary: btcBand.summary,
      oldCoinAsOf: oldCoin.asOf,
      oldCoinError: oldCoin.error,
      oldCoinSummary: oldCoin.summary,
    },
    recentFilings,
  };
}

/** Rebuilds Layer 1 (`book-state.json`) and Layer 2 (`projection.json`) from disk inside `book-state.lock`
 * with dynamic source consistency verification and paired buildId/sourceDigest validation. */
export function rebuildStateFromDisk(root = config().dataDir, opts: RebuildOptions = {}): RebuildResult {
  const dir = safeRoot(root);
  if (!isCoreActivated(dir)) {
    return { ok: false, status: "no-agreements", error: "agreements.json is not present; core state rebuild is inactive." };
  }
  const now = opts.now ?? new Date().toISOString();
  const nowMs = Date.parse(now);
  const trigger = opts.trigger ?? "manual";

  try {
    return withBookStateLock(dir, () => {
      // Fast-path cache check: requires BOTH files valid, PAIRED (matching buildId + sourceDigest),
      // matching ALL discovered source generations, AND fresh at nowMs!
      if (!opts.force) {
        const curBook = readBookState(dir);
        const curProj = readProjection(dir, nowMs);
        if (curBook.ok && curProj.ok && isProjectionPaired(curProj.data, curBook.data) && curProj.fresh) {
          const currentGens = statSourceGenerations(discoverRebuildSourcePaths(dir));
          if (sameGenerations(curBook.data.sourceGenerations, currentGens)) {
            const bytes = Buffer.byteLength(ownedText(join(dir, PROJECTION_FILE)), "utf8");
            return { ok: true, status: "fresh", bookState: curBook.data, projection: curProj.data, bytes };
          }
        }
      }

      const { value, sourceGenerations } = readWithConsistentSources(
        () => discoverRebuildSourcePaths(dir),
        () => {
          const agRes = readAgreements(dir);
          if (!agRes.ok) throw new Error(`agreements.json invalid: ${agRes.error}`);
          const loaded = loadDiskInputs(dir, now, agRes.data);
          return { agreements: agRes.data, loaded };
        },
      );

      const sourceDigest = computeSourceDigest(sourceGenerations);
      const bookState: BookState = {
        ...reconcileBookState(value.loaded.bookInputs, sourceGenerations),
        sourceGenerations,
        sourceDigest,
      };
      const projection = buildProjection({
        now,
        dataDir: dir,
        trigger,
        bookState,
        agreements: value.agreements,
        deskView: value.loaded.deskView,
        alarmRuntime: value.loaded.alarmRuntime,
        earnings: value.loaded.earnings,
        watchers: value.loaded.watchers,
        recentFilings: value.loaded.recentFilings,
      });

      const projPayload = JSON.stringify(projection) + "\n";
      const bytes = Buffer.byteLength(projPayload, "utf8");
      if (bytes > PROJECTION_MAX_BYTES) throw new ProjectionFloorOverflowError(bytes);

      writeOwnedJsonAtomic(dir, BOOK_STATE_FILE, JSON.stringify(bookState) + "\n");
      if (opts.crashAfterBookWrite) throw new Error("Simulated crash after book-state.json write (partial publication).");
      writeOwnedJsonAtomic(dir, PROJECTION_FILE, projPayload);

      return { ok: true, status: "rebuilt", bookState, projection, bytes };
    });
  } catch (e) {
    return { ok: false, status: "error", error: e instanceof Error ? e.message : String(e) };
  }
}

/** Ensures Layer 1/Layer 2 exist, are paired, and are fresh; returns null when core is not activated. */
export function maybeRebuildState(root = config().dataDir, opts: RebuildOptions = {}): RebuildResult | null {
  if (!isCoreActivated(root)) return null;
  return rebuildStateFromDisk(root, opts);
}
