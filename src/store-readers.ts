import { existsSync } from "node:fs";
import { join } from "node:path";
import { AGREEMENTS_FILE, readAgreements, type AgreementsStore } from "./agreements";
import {
  bookLevelKey,
  type BookFenceError, type BookLabel, type BookOutside, type BookPlanStep, type BookPot, type BookSign,
  type BookSourced, type BookStress, type BookSwitchRow, type SourcedEvent, type SourcedLevel,
} from "./agreement-types";
import { readBookDetail, readBookState, type BookExecution, type BookOption, type BookPosition, type RawRestingOrder } from "./book-state";
import { config } from "./config";
import { readOnlyData } from "./data/access";
import { DESK_VIEW_FILE, readDeskView, testDateMark } from "./desk-view";
import { alarmDay, expiredLevelHidden } from "./projection";
import { readAlarmRuntimeFromDir, rebuildStateFromDisk } from "./state-rebuild";

/** Whether `agreements.json` is present in `dataDir` (used by write helpers to decide whether to trigger a state rebuild). */
export function isCoreActivated(dataDir = config().dataDir): boolean {
  return existsSync(join(dataDir, AGREEMENTS_FILE));
}

/** Resolves the data directory unconditionally: Book fallback is retired, so all reads fail closed against the stores. */
function resolveStoreDir(rootOrIgnored?: string, dataDir?: string): string {
  return dataDir ?? rootOrIgnored ?? config().dataDir;
}

const fenceErr = (path: string, message: string): BookFenceError[] => [{ path, block: 0, message }];

export function loadPlanSteps(rootOrIgnored?: string, dataDir?: string): { plan: BookSourced<BookPlanStep>[]; errors: BookFenceError[]; revision?: number } {
  const dir = resolveStoreDir(rootOrIgnored, dataDir);
  const res = readAgreements(dir);
  if (!res.ok) return { plan: [], errors: fenceErr(AGREEMENTS_FILE, res.error) };
  return { plan: res.data.plan.map(({ tag: _, ...step }) => ({ ...step, sources: [AGREEMENTS_FILE] })), errors: [], revision: res.data.revision };
}

export function loadLevelsForRead(rootOrIgnored?: string, dataDir?: string): { levels: SourcedLevel[]; errors: BookFenceError[]; revision?: number } {
  const dir = resolveStoreDir(rootOrIgnored, dataDir);
  const res = readAgreements(dir);
  if (!res.ok) return { levels: [], errors: fenceErr(AGREEMENTS_FILE, res.error) };
  return {
    levels: res.data.levels.map(l => ({
      symbol: l.symbol, op: l.op, level: l.level, basis: l.basis, note: l.note,
      ...(l.until ? { until: l.until } : {}), ...(l.phone === false ? { phone: false as const } : {}),
      sources: [AGREEMENTS_FILE],
    })),
    errors: [],
    revision: res.data.revision,
  };
}

export function loadLabelsForRead(rootOrIgnored?: string, dataDir?: string): { labels: BookSourced<BookLabel>[]; errors: BookFenceError[]; revision?: number } {
  const dir = resolveStoreDir(rootOrIgnored, dataDir);
  const res = readAgreements(dir);
  if (!res.ok) return { labels: [], errors: fenceErr(AGREEMENTS_FILE, res.error) };
  return { labels: res.data.labels.map(({ tag: _, ...l }) => ({ ...l, sources: [AGREEMENTS_FILE] })), errors: [], revision: res.data.revision };
}

export function loadPotsForRead(rootOrIgnored?: string, dataDir?: string): { pots: BookSourced<BookPot>[]; errors: BookFenceError[] } {
  const dir = resolveStoreDir(rootOrIgnored, dataDir);
  const res = readAgreements(dir);
  if (!res.ok) return { pots: [], errors: fenceErr(AGREEMENTS_FILE, res.error) };
  return { pots: res.data.pots.map(({ tag: _, ...p }) => ({ ...p, sources: [AGREEMENTS_FILE] })), errors: [] };
}

export function loadEventsForWatch(rootOrIgnored?: string, dataDir?: string): { events: SourcedEvent[]; errors: BookFenceError[] } {
  const dir = resolveStoreDir(rootOrIgnored, dataDir);
  const res = readAgreements(dir);
  if (!res.ok) return { events: [], errors: fenceErr(AGREEMENTS_FILE, res.error) };
  return { events: res.data.events.map(({ tag: _, ...e }) => ({ ...e, sources: [AGREEMENTS_FILE] })), errors: [] };
}

export function loadStressForWatch(rootOrIgnored?: string, dataDir?: string): { stress: BookSourced<BookStress>[]; errors: BookFenceError[] } {
  const dir = resolveStoreDir(rootOrIgnored, dataDir);
  const res = readAgreements(dir);
  if (!res.ok) return { stress: [], errors: fenceErr(AGREEMENTS_FILE, res.error) };
  return { stress: res.data.stress.map(({ tag: _, ...s }) => ({ ...s, sources: [AGREEMENTS_FILE] })), errors: [] };
}

/** Adapts agreement rules of kind `switch_action` into the market switch rows rendered on Market and Today. */
export function loadSwitchesForRead(rootOrIgnored?: string, dataDir?: string): { switch: BookSourced<BookSwitchRow>[]; errors: BookFenceError[]; revision?: number } {
  const dir = resolveStoreDir(rootOrIgnored, dataDir);
  const res = readAgreements(dir);
  if (!res.ok) return { switch: [], errors: fenceErr(AGREEMENTS_FILE, res.error) };
  const rows: BookSourced<BookSwitchRow>[] = res.data.rules
    .filter(r => r.kind === "switch_action")
    .map(r => {
      let text = r.summary.trim();
      let state: BookSwitchRow["state"] = "clear";
      const stateMatch = text.match(/^\[(red|watch|clear)\]\s*/i);
      if (stateMatch) {
        state = stateMatch[1]!.toLowerCase() as BookSwitchRow["state"];
        text = text.slice(stateMatch[0].length).trim();
      }
      let redLine = r.until ? `Active through ${r.until}` : "Agreed switch rule";
      const redMatch = text.match(/(?:\s+[—–-]\s+|\s*·\s*|\s*\|\s*)red\s+line\s*:\s*(.+)$/i);
      if (redMatch) {
        redLine = redMatch[1]!.trim();
        text = text.slice(0, redMatch.index).trim();
      }
      let reading = `Agreed ${r.date}`;
      const readMatch = text.match(/(?:\s+[—–-]\s+|\s*·\s*|\s*\|\s*)reading\s*:\s*(.+)$/i);
      if (readMatch) {
        reading = readMatch[1]!.trim();
        text = text.slice(0, readMatch.index).trim();
      }
      return {
        id: r.id,
        rule: text || r.summary,
        reading,
        redLine,
        state,
        sources: [AGREEMENTS_FILE],
      };
    });
  return { switch: rows, errors: [], revision: res.data.revision };
}

export function loadStandingPlanOverrides(dataDir = config().dataDir):
  { present: true; ok: true; overrides: AgreementsStore["standingPlanOverrides"] } | { present: true; ok: false; error: string } {
  const res = readAgreements(dataDir);
  return res.ok ? { present: true, ok: true, overrides: res.data.standingPlanOverrides } : { present: true, ok: false, error: res.error };
}

/** Reads warning signs unconditionally from desk-view.json (fail-closed if missing or invalid). */
export function loadSignsForRead(rootOrIgnored?: string, dataDir?: string): { signs: BookSourced<BookSign>[]; errors: BookFenceError[] } {
  const dir = resolveStoreDir(rootOrIgnored, dataDir);
  const res = readDeskView(dir);
  if (!res.ok) return { signs: [], errors: fenceErr(DESK_VIEW_FILE, res.error) };
  return {
    signs: res.data.signs.map(s => ({
      id: s.id, name: s.name ?? s.summary, state: s.on ? "on" : "off", since: s.since ?? s.updatedAt,
      ...(!s.on ? { ended: s.updatedAt } : {}),
      symbols: s.symbols, tripped: s.tripped ?? s.summary, clears: s.clears ?? "Updated in desk-view.json",
      source: s.source ?? DESK_VIEW_FILE, sources: [DESK_VIEW_FILE],
    })),
    errors: [],
  };
}

/** Reads outside-calendar rows unconditionally from desk-view.json (fail-closed if missing or invalid). */
export function loadOutsideForRead(rootOrIgnored?: string, dataDir?: string): { outside: BookSourced<BookOutside>[]; errors: BookFenceError[] } {
  const dir = resolveStoreDir(rootOrIgnored, dataDir);
  const res = readDeskView(dir);
  if (!res.ok) return { outside: [], errors: fenceErr(DESK_VIEW_FILE, res.error) };
  const outside: BookSourced<BookOutside>[] = res.data.outside.map(o => o.kind === "results"
    ? {
        id: o.id, kind: "results",
        symbols: o.symbols ?? (o.symbol ? [o.symbol] : []),
        ...(o.bears ? { bears: o.bears } : {}), ...(o.bet ? { bet: o.bet } : {}),
        sources: [DESK_VIEW_FILE],
      }
    : o.date
      ? {
          id: o.id, kind: "date",
          date: o.date, status: o.status === "confirmed" ? "confirmed" : "expected",
          who: o.who ?? o.title, what: o.what ?? o.title,
          ...(o.bears ? { bears: o.bears } : {}), ...(o.bet ? { bet: o.bet } : {}),
          source: o.source, read: o.read, sources: [DESK_VIEW_FILE],
        }
      : {
          id: o.id, kind: "date",
          from: o.from!, to: o.to!,
          who: o.who ?? o.title, what: o.what ?? o.title,
          ...(o.bears ? { bears: o.bears } : {}), ...(o.bet ? { bet: o.bet } : {}),
          source: o.source, read: o.read, sources: [DESK_VIEW_FILE],
        });
  return { outside, errors: [] };
}

export type SymbolBookContext = {
  source: "projection";
  buildId?: string;
  builtAt?: string;
  label?: { label: string; call: string };
  stance?: "hold" | "add" | "trim";
  test?: string;
  testDate?: string;
  testDateStatus?: "confirmed" | "estimated";
  levels: Array<{ cond: string; kind: string; note: string; until?: string }>;
  position: BookPosition | null;
  options: BookOption[];
  executions: BookExecution[];
  restingOrders: RawRestingOrder[];
  error?: string;
  errors?: string[];
};

/** Symbol context from fresh, paired Layer 1 book-state + agreements + desk-view (no Book fallback). */
export function loadSymbolBookContext(symbol: string, dataDir?: string, _ignoredBookRoot?: string, now?: string): SymbolBookContext {
  const sym = symbol.toUpperCase();
  const dir = dataDir ?? config().dataDir;

  const ag = readAgreements(dir);
  if (!ag.ok) {
    return { source: "projection", levels: [], position: null, options: [], executions: [], restingOrders: [], error: ag.error, errors: [ag.error] };
  }

  let buildId: string | undefined, builtAt: string | undefined;
  if (readOnlyData()) {
    const bs = readBookState(dir);
    if (bs.ok) { buildId = bs.data.buildId; builtAt = bs.data.builtAt; }
  } else {
    const rb = rebuildStateFromDisk(dir, { trigger: "symbol", ...(now ? { now } : {}) });
    if (!rb.ok) {
      return { source: "projection", levels: [], position: null, options: [], executions: [], restingOrders: [], error: rb.error, errors: [rb.error] };
    }
    buildId = rb.bookState.buildId;
    builtAt = rb.bookState.builtAt;
  }

  const errors: string[] = [];
  const dv = readDeskView(dir);
  if (!dv.ok) errors.push(`desk-view.json unavailable: ${dv.error}`);

  const detail = readBookDetail(dir, sym);
  const notFound = !detail.ok && detail.error.includes("not found in book-state.json");
  if (!detail.ok && !notFound) {
    errors.push(detail.error);
    return { source: "projection", levels: [], position: null, options: [], executions: [], restingOrders: [], error: detail.error, errors };
  }

  const lbl = ag.data.labels.find(l => l.symbol === sym);
  const dvh = dv.ok ? dv.data.holdings.find(h => h.symbol === sym) : undefined;
  // Stage keeps expired lines as records; like the projection's alarms, show one only while a close check is pending.
  // An unreadable watcher state counts as no pending close, as in the projection.
  const runtime = readAlarmRuntimeFromDir(dir, []).levels;
  const today = alarmDay(now ? Date.parse(now) : Date.now());
  const levels = ag.data.levels.filter(l => l.symbol === sym
    && !expiredLevelHidden(l.until, runtime[bookLevelKey(l)] ?? runtime[l.id], today)).map(l => ({
    cond: `${l.op} ${l.level} (${l.basis})`, kind: l.kind, note: l.note, ...(l.until ? { until: l.until } : {}),
  }));

  return {
    source: "projection",
    ...(buildId ? { buildId } : {}),
    ...(builtAt ? { builtAt } : {}),
    ...(lbl ? { label: { label: lbl.label, call: lbl.call } } : {}),
    ...(dvh ? { stance: dvh.stance, ...(dvh.test ? { test: dvh.test } : {}), ...(dvh.testDate ? { testDate: dvh.testDate, testDateStatus: testDateMark(dvh) } : {}) } : {}),
    levels,
    position: detail.ok ? detail.position : null,
    options: detail.ok ? detail.options : [],
    executions: detail.ok ? detail.executions : [],
    restingOrders: detail.ok ? detail.restingOrders : [],
    ...(errors.length ? { error: errors[0], errors } : {}),
  };
}
