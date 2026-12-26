import { useTimeZone } from "./fixtures/time-zone";
useTimeZone("Europe/Berlin");
import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { bookLevelKey, type SourcedLevel } from "../src/agreement-types";
import {
  AGREEMENTS_ACTIVATE_JOURNAL,
  AGREEMENTS_ROLLBACK_JOURNAL,
  LEVEL_WATCH_LOCK_FILE,
  LevelWatchBusyError,
  evaluateBookLevels,
  hasPendingAgreementsTransition,
  hasPendingCloseObligation,
  legacyBookRevision,
  levelSession,
  localClock,
  newLevelState,
  readLevelState,
  runLevelPoll,
  saveLevelJson,
  translateStateForLegacyBook,
  verifyAlarmCutover,
  withLevelWatchLock,
  type LevelNotice,
  type LevelQuote,
  type LevelState,
} from "../src/level-watch";
import { runLevelWatches } from "../scripts/level-watch";
import { emptyAgreementsStore, initAgreements } from "../src/agreements";
import { canonicalLevelRevision } from "../src/level-watch";
import { sweepHealth } from "../src/health-sweep";
import { usRegularCloseMinute } from "../src/data/volume";

// Dates inside the published NYSE calendar (2026-2028) using synthetic 2028 sessions and invented tickers.
const time = (s = "2028-06-15T15:00:00Z") => Date.parse(s);

async function fixture(fn: (root: string) => unknown) {
  const root = mkdtempSync(join(tmpdir(), "desk-cutover-"));
  const prevData = process.env.DESK_DATA_DIR;
  const prevOml = process.env.OML_DIR;
  process.env.DESK_DATA_DIR = root;
  process.env.OML_DIR = join(root, "source");
  try { await fn(root); } finally {
    if (prevData === undefined) delete process.env.DESK_DATA_DIR; else process.env.DESK_DATA_DIR = prevData;
    if (prevOml === undefined) delete process.env.OML_DIR; else process.env.OML_DIR = prevOml;
    rmSync(root, { recursive: true, force: true });
  }
}

/** Self-contained verbatim copy of the evaluator as it was before the cutover: NEVER calls patched evaluateBookLevels!
 * Uses strict `memory.revision !== legacyBookRevision(l)` with zero canonical-revision tolerance,
 * reproducing the unmodified pre-cutover binary's exact touch, close, and generation logic after rollback. */
function runStandalonePreCutoverEval(levels: SourcedLevel[], quotes: Record<string, LevelQuote | undefined>, state: LevelState, now: number): LevelNotice[] {
  const day = localClock(now).day, s = levelSession(now);
  for (const memory of Object.values(state.levels)) memory.active = false;
  const generated: LevelNotice[] = [];
  const downward = (l: SourcedLevel) => l.op === "below" || l.op === "dropPct";
  const crossed = (l: SourcedLevel, price: number, target: number) => downward(l) ? price < target : price > target;
  for (const l of levels) {
    const key = bookLevelKey(l), rev = legacyBookRevision(l), prior = state.levels[key];
    let memory = prior;
    if (!memory || memory.revision !== rev || memory.generation === "removed") {
      const carry = !!prior && prior.generation !== "removed" && !state.notices.some(n =>
        n.generation === prior.generation && n.kind === "touch"
        && n.channels.lead === "pending" && (n.channels.telegram === "pending" || n.channels.telegram === "suppressed"));
      memory = state.levels[key] = {
        revision: rev, generation: crypto.randomUUID(), active: true,
        armed: carry ? prior!.armed : true,
        ...(carry && prior!.lastTouchDay ? { lastTouchDay: prior!.lastTouchDay } : {}),
        warnings: [], closes: [],
      };
    }
    memory.active = true;
    const withinDate = !l.until || day <= l.until;
    if (l.basis === "close") {
      memory.closeChecks ??= {};
      for (const date of memory.warnings) if (!memory.closes.includes(date)) memory.closeChecks[date] ??= {};
      if (withinDate && s.end !== undefined && s.minute >= s.end && !memory.closes.includes(s.date)) memory.closeChecks[s.date] ??= {};
    }
    const q = quotes[l.symbol]; if (!q) continue;
    const target = l.op === "below" || l.op === "above" ? l.level : q.previous ? q.previous * (1 + (l.op === "dropPct" ? -1 : 1) * l.level / 100) : undefined;
    const emit = (kind: LevelNotice["kind"], price: number, at: number, noticeDay = s.date) => {
      const id = JSON.stringify([key, memory!.generation, kind, noticeDay]);
      if (state.notices.some(n => n.id === id)) return;
      const notice: LevelNotice = {
        id, generation: memory!.generation, text: `${l.note}: ${l.symbol} ${kind} ${price}`,
        symbol: l.symbol, levelKey: key, day: noticeDay, kind, at: new Date(at).toISOString(),
        channels: { telegram: l.phone === false ? "suppressed" : "pending", lead: "pending" },
      };
      state.notices.push(notice); generated.push(notice);
    };
    if (l.basis === "close") {
      for (const [date] of Object.entries(memory.closeChecks!)) {
        const minute = usRegularCloseMinute(date);
        if (minute === undefined) continue;
        const close = [q.close, ...(q.closes ?? [])].find(c => c?.day === date);
        if (!close || !target) continue;
        const hit = crossed(l, close.price, target);
        if (hit || memory.warnings.includes(date)) emit(hit ? "confirmed" : "held", close.price, close.at, date);
        memory.closes.push(date); delete memory.closeChecks![date];
      }
      if (s.end !== undefined && s.minute >= s.end) continue;
    }
    if (!withinDate || !target) continue;
    if (l.basis === "touch") {
      if (downward(l) ? q.price >= target * 1.01 : q.price <= target * 0.99) memory.armed = true;
      if (memory.armed && crossed(l, q.price, target)) {
        if (memory.lastTouchDay !== s.date) { emit("touch", q.price, q.at, s.date); memory.lastTouchDay = s.date; }
        memory.armed = false;
      }
    }
  }
  for (const memory of Object.values(state.levels)) if (!memory.active) memory.generation = "removed";
  return generated;
}

/** Synthetic 11-level active book (9 portfolio + 2 market) plus 2 expired lines, all invented tickers and 2028 dates. */
function syntheticBookLevels(): { portfolio: SourcedLevel[]; market: SourcedLevel[]; expired: SourcedLevel[] } {
  const portfolio: SourcedLevel[] = [
    { symbol: "FICX", op: "below", level: 140, basis: "touch", note: "Fictex watch below 140", until: "2028-12-31", sources: ["portfolio.md"] },
    { symbol: "FICY", op: "below", level: 35, basis: "touch", note: "Ficbank watch below 35", until: "2028-12-31", sources: ["portfolio.md"] },
    { symbol: "FICZ", op: "below", level: 64, basis: "close", note: "Ficchip close watch below 64", until: "2028-12-31", sources: ["portfolio.md"] },
    { symbol: "FICS", op: "below", level: 28, basis: "close", note: "Sell line: sell all Ficgarden shares on a close below 28", until: "2028-12-31", sources: ["portfolio.md"] },
    { symbol: "FICQ", op: "above", level: 315, basis: "touch", note: "Ficcloud quiet watch above 315", until: "2028-12-31", phone: false, sources: ["portfolio.md"] },
    { symbol: "FICA", op: "below", level: 215, basis: "close", note: "Ficalpha watch below 215", until: "2028-12-31", sources: ["portfolio.md"] },
    { symbol: "FICB", op: "above", level: 55, basis: "close", note: "Ficbeta rebound above 55", until: "2028-10-31", sources: ["portfolio.md"] },
    { symbol: "FICM-USD", op: "above", level: 1500, basis: "touch", note: "Ficcoin watch above 1500", until: "2028-09-29", sources: ["portfolio.md"] },
    { symbol: "FICU-USD", op: "below", level: 2.5, basis: "touch", note: "Ficpair watch below 2.5", until: "2028-12-31", sources: ["portfolio.md"] },
  ];
  const market: SourcedLevel[] = [
    { symbol: "FICN=F", op: "dropPct", level: 6, basis: "touch", note: "Ficindex futures down 6% on the day", until: "2028-12-31", sources: ["market.md"] },
    { symbol: "FICO=F", op: "above", level: 640, basis: "touch", note: "Ficwheat above 640", until: "2028-12-31", sources: ["market.md"] },
  ];
  const expired: SourcedLevel[] = [
    { symbol: "FICE", op: "below", level: 12, basis: "touch", note: "Expired Ficecho line", until: "2028-05-01", sources: ["portfolio.md"] },
    { symbol: "FICR", op: "above", level: 46, basis: "close", note: "Expired Ficray line", until: "2028-05-15", sources: ["portfolio.md"] },
  ];
  return { portfolio, market, expired };
}

function safeQuotes(now: number): Record<string, LevelQuote> {
  return {
    FICX: { price: 154, at: now, previous: 152 },
    FICY: { price: 33, at: now, previous: 37 }, // already touched today & disarmed
    FICZ: { price: 71, at: now, previous: 70 },
    FICS: { price: 31, at: now, previous: 30 },
    FICQ: { price: 280, at: now, previous: 284 },
    FICA: { price: 230, at: now, previous: 229 },
    FICB: { price: 48, at: now, previous: 49 },
    "FICM-USD": { price: 1400, at: now, previous: 1390 },
    "FICU-USD": { price: 3, at: now, previous: 3 },
    "FICN=F": { price: 100, at: now, previous: 100 },
    "FICO=F": { price: 590, at: now, previous: 588 },
  };
}

function seedLegacyState(root: string) {
  const { portfolio, market, expired } = syntheticBookLevels();
  const active = [...portfolio, ...market];
  writeFileSync(join(root, "ideas.jsonl"), JSON.stringify({
    id: "fics-exit-1", createdAt: "2028-06-01T15:00:00Z", source: "interactive", origin: "owner",
    action: "hold", direction: "long", symbol: "FICS", horizonDays: 180, exitPrice: 28, exitBasis: "close", exitUntil: "2028-12-31",
  }) + "\n");

  const state: LevelState = newLevelState();
  const generations: Record<string, string> = {};
  for (const [idx, l] of [...active, ...expired].entries()) {
    const key = bookLevelKey(l), gen = `00000000-0000-4000-8000-${String(idx + 1).padStart(12, "0")}`;
    generations[key] = gen;
    state.levels[key] = {
      revision: legacyBookRevision(l),
      generation: gen,
      active: true,
      armed: l.symbol === "FICY" ? false : true,
      ...(l.symbol === "FICY" ? { lastTouchDay: "2028-06-15" } : {}),
      warnings: l.symbol === "FICZ" ? ["2028-06-14"] : [],
      closes: [],
      ...(l.symbol === "FICZ" ? { closeChecks: { "2028-06-14": { previous: 70 } } } : {}),
    };
  }
  const ficyKey = bookLevelKey(portfolio[1]!);
  const ficzKey = bookLevelKey(portfolio[2]!);
  state.notices.push(
    {
      id: JSON.stringify([ficyKey, generations[ficyKey], "touch", "2028-06-15"]),
      generation: generations[ficyKey]!,
      text: "Ficbank watch below 35: FICY at 34, below the 35 line (16:00 Berlin).",
      symbol: "FICY", levelKey: ficyKey, day: "2028-06-15", kind: "touch",
      at: "2028-06-15T14:00:00.000Z", channels: { telegram: "accepted", lead: "accepted" },
    },
    {
      id: JSON.stringify([ficzKey, generations[ficzKey], "warning", "2028-06-14"]),
      generation: generations[ficzKey]!,
      text: "Ficchip close watch below 64: FICZ at 62, below the 64 line (17:00 Berlin).",
      symbol: "FICZ", levelKey: ficzKey, day: "2028-06-14", kind: "warning",
      at: "2028-06-14T15:00:00.000Z", channels: { telegram: "accepted", lead: "accepted" },
    },
  );
  saveLevelJson(root, "level-watch-state.json", state);
  const migrated: SourcedLevel[] = active.map(l => ({ ...l, sources: ["agreements.json"] }));
  return { active, expired, migrated, generations };
}

test("cutover from Book sources to agreements.json preserves all 11 generations, hysteresis, pending closes and receipts", () => fixture(async (root) => {
  const { active, migrated, generations } = seedLegacyState(root);
  const beforeDisk = readFileSync(join(root, "level-watch-state.json"), "utf8");
  const now = time("2028-06-15T15:00:00Z");

  const quietQuotes = safeQuotes(now);
  const quiet = await verifyAlarmCutover({
    root, bookRoot: join(root, "absent-book"), now, clock: () => now, signal: new AbortController().signal,
    loadLevels: () => ({ ok: true, levels: migrated }),
    loadPlan: () => ({ ok: true, plan: [] }),
    heldSymbols: () => new Set(["FICS"]),
    quote: async (sym, _now, _sig, _clk, closeDay) =>
      closeDay ? undefined : quietQuotes[sym],
    daily: async () => undefined,
    send: async () => { throw new Error("dry-run must never dispatch"); },
  });

  expect(quiet.ok).toBe(true);
  expect(quiet.evaluated).toBe(true);
  expect(quiet.errors).toEqual([]);
  expect(quiet.resetGenerations).toEqual([]);
  expect(quiet.unexpectedRemovals).toEqual([]);
  expect(quiet.lostReceipts).toEqual([]);
  expect(quiet.hysteresisDrifts).toEqual([]);
  expect(quiet.preservedGenerations).toHaveLength(11);
  expect(quiet.retiredExpired).toHaveLength(2);
  expect(quiet.newNotices).toHaveLength(0);
  expect(readFileSync(join(root, "level-watch-state.json"), "utf8")).toBe(beforeDisk);

  for (const l of active) {
    const key = bookLevelKey(l);
    expect(quiet.evaluatedState.levels[key]!.generation).toBe(generations[key]!);
  }
  const ficyKey = bookLevelKey(active[1]!);
  expect(quiet.evaluatedState.levels[ficyKey]!.armed).toBe(false);
  expect(quiet.evaluatedState.levels[ficyKey]!.lastTouchDay).toBe("2028-06-15");
  const ficzKey = bookLevelKey(active[2]!);
  expect(quiet.evaluatedState.levels[ficzKey]!.closeChecks).toEqual({ "2028-06-14": { previous: 70 } });

  // Observable dry run with a new crossing (FICX), already-delivered crossing (FICY), and pending close verdict (FICZ).
  const action = await verifyAlarmCutover({
    root, bookRoot: join(root, "absent-book"), now, clock: () => now, signal: new AbortController().signal,
    loadLevels: () => ({ ok: true, levels: migrated }),
    loadPlan: () => ({ ok: true, plan: [] }),
    heldSymbols: () => new Set(["FICS"]),
    quote: async (sym, _now, _sig, _clk, closeDay) => {
      if (sym === "FICZ" && closeDay === "2028-06-14") {
        return { price: 61, at: -1, close: { price: 61, at: time("2028-06-14T20:00:00Z"), day: "2028-06-14", previous: 70 } };
      }
      if (closeDay) return undefined;
      if (sym === "FICX") return { price: 137, at: now, previous: 152 };
      return quietQuotes[sym];
    },
    daily: async () => undefined,
    send: async () => { throw new Error("dry-run must never dispatch"); },
  });

  expect(action.ok).toBe(true);
  expect(action.evaluated).toBe(true);
  expect(action.resetGenerations).toEqual([]);
  expect(action.lostReceipts).toEqual([]);
  expect(action.hysteresisDrifts).toEqual([]);
  expect(readFileSync(join(root, "level-watch-state.json"), "utf8")).toBe(beforeDisk);
  const ficxKey = bookLevelKey(active[0]!);
  expect(action.newNotices).toHaveLength(2); // FICX new touch + FICZ confirmed close; 0 duplicate on FICY
  expect(action.evaluatedState.levels[ficxKey]!.generation).toBe(generations[ficxKey]!);
  expect(action.evaluatedState.levels[ficxKey]!.armed).toBe(false);
  expect(action.evaluatedState.levels[ficzKey]!.generation).toBe(generations[ficzKey]!);
  expect(action.evaluatedState.levels[ficzKey]!.closes).toContain("2028-06-14");
  expect(action.evaluatedState.levels[ficzKey]!.closeChecks).toEqual({});
  expect(action.evaluatedState.notices.filter(n => n.symbol === "FICY")).toHaveLength(1);
}));

// Outside 07:00-23:00 Berlin (02:00 CEST = 00:00Z in June), an empty candidate MUST fail ok:false.
test("verifyAlarmCutover rejects unevaluated polls outside the active Berlin window (02:00)", () => fixture(async (root) => {
  seedLegacyState(root);
  const atTwoAmBerlin = time("2028-06-15T00:00:00Z"); // 02:00 CEST in Europe/Berlin
  const res = await verifyAlarmCutover({
    root, bookRoot: join(root, "absent-book"), now: atTwoAmBerlin, clock: () => atTwoAmBerlin,
    signal: new AbortController().signal,
    loadLevels: () => ({ ok: true, levels: [] }), // empty candidate that would wipe every alarm!
    loadPlan: () => ({ ok: true, plan: [] }),
    quote: async () => undefined,
    daily: async () => undefined,
    send: async () => { throw new Error("dry-run must never dispatch"); },
  });
  expect(res.evaluated).toBe(false);
  expect(res.ok).toBe(false);
  expect(res.errors.length).toBeGreaterThan(0);
  expect(res.preservedGenerations).toEqual([]);
}));

// Expired close-basis alarm with unclosed warning (empty/absent closeChecks) is a pending close obligation.
test("verifyAlarmCutover rejects removing an expired alarm that still has an unclosed warning day", () => fixture(async (root) => {
  const { expired, migrated } = seedLegacyState(root);
  const state = readLevelState(root);
  const ficr = expired[1]!; // basis: "close", until: "2028-05-15"
  const ficrKey = bookLevelKey(ficr);
  // Warning present for 2028-05-15, closes empty, closeChecks absent (the representation v1 missed!).
  state.levels[ficrKey]!.warnings = ["2028-05-15"];
  state.levels[ficrKey]!.closes = [];
  delete state.levels[ficrKey]!.closeChecks;
  saveLevelJson(root, "level-watch-state.json", state);
  expect(hasPendingCloseObligation(state.levels[ficrKey])).toBe(true);

  const now = time("2028-06-15T15:00:00Z");
  const q = safeQuotes(now);
  // Candidate omitting FICR MUST fail cutover (listed in unexpectedRemovals, NOT retiredExpired).
  const dropped = await verifyAlarmCutover({
    root, bookRoot: join(root, "absent-book"), now, clock: () => now, signal: new AbortController().signal,
    loadLevels: () => ({ ok: true, levels: migrated }),
    loadPlan: () => ({ ok: true, plan: [] }),
    heldSymbols: () => new Set(["FICS"]),
    quote: async (sym, _n, _s, _c, closeDay) => closeDay ? undefined : q[sym],
    daily: async () => undefined,
    send: async () => { throw new Error("dry-run must never dispatch"); },
  });
  expect(dropped.evaluated).toBe(true);
  expect(dropped.ok).toBe(false);
  expect(dropped.unexpectedRemovals).toContain(ficrKey);
  expect(dropped.retiredExpired).not.toContain(ficrKey);

  // Keeping FICR in candidate preserves the unclosed warning & restores its closeCheck cleanly -> ok: true.
  const kept = await verifyAlarmCutover({
    root, bookRoot: join(root, "absent-book"), now, clock: () => now, signal: new AbortController().signal,
    loadLevels: () => ({ ok: true, levels: [...migrated, { ...ficr, sources: ["agreements.json"] }] }),
    loadPlan: () => ({ ok: true, plan: [] }),
    heldSymbols: () => new Set(["FICS"]),
    quote: async (sym, _n, _s, _c, closeDay) => closeDay ? undefined : q[sym],
    daily: async () => undefined,
    send: async () => { throw new Error("dry-run must never dispatch"); },
  });
  expect(kept.ok).toBe(true);
  expect(kept.preservedGenerations).toContain(ficrKey);
  expect(kept.evaluatedState.levels[ficrKey]!.closeChecks?.["2028-05-15"]).toBeDefined();
}));

// Full lifecycle (add + edit + renew + cancel + delivered close) -> translateStateForLegacyBook under strict pre-cutover evaluator!
test("translateStateForLegacyBook preserves add/edit/renew/cancel and delivered closes under strict pre-cutover evaluator", () => fixture(async (root) => {
  const { active, expired, migrated } = seedLegacyState(root);
  const now = time("2028-06-15T20:05:00Z"); // after NY close on 2028-06-15

  const cancelled = active[0]!; // FICX
  const added: SourcedLevel = { symbol: "FICW", op: "below", level: 60, basis: "close", note: "New post-cutover close watch", until: "2028-12-31", sources: ["agreements.json"] };
  const edited: SourcedLevel = { ...active[5]!, note: "Ficalpha watch below 215 (edited note)", sources: ["agreements.json"] };
  const renewed: SourcedLevel = { ...active[6]!, until: "2028-12-31", sources: ["agreements.json"] };
  const postCutoverLevels: SourcedLevel[] = [
    ...migrated.filter(l => l.symbol !== "FICX" && l.symbol !== "FICA" && l.symbol !== "FICB"),
    edited,
    renewed,
    added,
  ];

  const sent: string[] = [];
  const q = safeQuotes(now);
  await runLevelPoll({
    root, now, clock: () => now, signal: new AbortController().signal,
    loadLevels: () => ({ ok: true, levels: postCutoverLevels }),
    loadPlan: () => ({ ok: true, plan: [] }),
    heldSymbols: () => new Set(["FICS"]),
    quote: async (sym, _n, _s, _c, closeDay) => {
      if (sym === "FICW" && !closeDay) {
        return { price: 55, at: now, close: { price: 55, at: time("2028-06-15T20:00:00Z"), day: "2028-06-15", previous: 62 } };
      }
      return closeDay ? undefined : q[sym];
    },
    daily: async () => undefined,
    send: async (ch, n) => { sent.push(`${ch}:${n.symbol}:${n.kind}`); return "accepted"; },
  });
  expect(sent.sort()).toEqual(["lead:FICW:confirmed", "telegram:FICW:confirmed"]);

  const stateAfterRestart = readLevelState(root);
  const ficwKey = bookLevelKey(added);
  const ficxKey = bookLevelKey(cancelled);
  const ficaKey = bookLevelKey(edited);
  const ficbKey = bookLevelKey(renewed);
  expect(stateAfterRestart.levels[ficxKey]!.generation).toBe("removed");
  expect(stateAfterRestart.levels[ficwKey]!.closes).toContain("2028-06-15");
  const ficwGen = stateAfterRestart.levels[ficwKey]!.generation;
  const ficaGen = stateAfterRestart.levels[ficaKey]!.generation;
  const ficbGen = stateAfterRestart.levels[ficbKey]!.generation;

  const naiveState = structuredClone(stateAfterRestart);
  const untouchedBookLevels = [...active, ...expired];
  const naiveRepeat = runStandalonePreCutoverEval(untouchedBookLevels, {
    ...q,
    FICX: { price: 126, at: now + 60_000, previous: 152 },
    FICW: { price: 55, at: now + 60_000, close: { price: 55, at: time("2028-06-15T20:00:00Z"), day: "2028-06-15", previous: 62 } },
  }, naiveState, now + 60_000);
  expect(naiveRepeat.some(n => n.symbol === "FICX")).toBe(true);
  expect(naiveState.levels[ficwKey]!.generation).toBe("removed");

  const exportedLevels: SourcedLevel[] = postCutoverLevels.map(l => ({ ...l, sources: ["rollback.md"] }));
  const untranslatedState = structuredClone(stateAfterRestart);
  const repeatedClose = runStandalonePreCutoverEval(exportedLevels, {
    ...q,
    FICW: { price: 55, at: now + 60_000, close: { price: 55, at: time("2028-06-15T20:00:00Z"), day: "2028-06-15", previous: 62 } },
  }, untranslatedState, now + 60_000);
  expect(repeatedClose.some(n => n.symbol === "FICW" && n.kind === "confirmed")).toBe(true);
  expect(untranslatedState.levels[ficwKey]!.generation).not.toBe(ficwGen);

  const translated = translateStateForLegacyBook(stateAfterRestart, exportedLevels);
  saveLevelJson(root, "level-watch-state.json", translated);
  const reloadedAfterRollback = readLevelState(root);
  const rollbackNotices = runStandalonePreCutoverEval(exportedLevels, {
    ...q,
    FICX: { price: 126, at: now + 60_000, previous: 152 },
    FICW: { price: 55, at: now + 60_000, close: { price: 55, at: time("2028-06-15T20:00:00Z"), day: "2028-06-15", previous: 62 } },
  }, reloadedAfterRollback, now + 60_000);

  expect(rollbackNotices).toEqual([]);
  expect(reloadedAfterRollback.levels[ficxKey]!.generation).toBe("removed");
  expect(reloadedAfterRollback.levels[ficwKey]!.generation).toBe(ficwGen);
  expect(reloadedAfterRollback.levels[ficwKey]!.closes).toContain("2028-06-15");
  expect(reloadedAfterRollback.levels[ficaKey]!.generation).toBe(ficaGen);
  expect(reloadedAfterRollback.levels[ficbKey]!.generation).toBe(ficbGen);
  expect(reloadedAfterRollback.notices.filter(n => n.symbol === "FICW" && n.kind === "confirmed")).toHaveLength(1);
}));

test("corrupt or unreadable level source fails closed at startup, evaluation reread and dispatch reread without removing alarms", () => fixture(async (root) => {
  const { active, migrated, generations } = seedLegacyState(root);
  const now = time("2028-06-15T15:00:00Z");
  const q = safeQuotes(now);
  const corrupt = { ok: false as const, errors: [{ path: "agreements.json", block: 0, message: "agreements.json is corrupt" }] };

  // (a) Startup failure: fetches 0 quotes, evaluated: false, preserves all 11 generations on disk.
  let quotesCalled = 0, sends = 0;
  const r1 = await runLevelPoll({
    root, now, clock: () => now, signal: new AbortController().signal,
    loadLevels: () => corrupt,
    quote: async (sym) => { quotesCalled++; return q[sym]; },
    daily: async () => undefined,
    send: async () => { sends++; return "accepted"; },
  } as Parameters<typeof runLevelPoll>[0]);
  expect(quotesCalled).toBe(0);
  expect(sends).toBe(0);
  expect(r1.evaluated).toBe(false);
  expect(r1.errors).toHaveLength(1);
  for (const l of active) expect(readLevelState(root).levels[bookLevelKey(l)]!.generation).toBe(generations[bookLevelKey(l)]!);

  // (b) Evaluation reread failure (call 1 ok, call 2 corrupt): 0 dispatches, evaluated: false, all 11 generations intact.
  let call = 0;
  const r2 = await runLevelPoll({
    root, now, clock: () => now, signal: new AbortController().signal,
    loadLevels: () => (++call === 1 ? { ok: true, levels: migrated } : corrupt),
    heldSymbols: () => new Set(["FICS"]),
    quote: async (sym, _now, _sig, _clk, closeDay) =>
      closeDay ? undefined : sym === "FICX" ? { price: 126, at: now, previous: 152 } : q[sym],
    daily: async () => undefined,
    send: async () => { sends++; return "accepted"; },
  } as Parameters<typeof runLevelPoll>[0]);
  expect(sends).toBe(0);
  expect(r2.evaluated).toBe(false);
  expect(r2.errors.length).toBeGreaterThan(0);
  for (const l of active) {
    const mem = readLevelState(root).levels[bookLevelKey(l)]!;
    expect(mem.generation).toBe(generations[bookLevelKey(l)]!);
    expect(mem.active).toBe(true);
  }

  // (c) Pre-dispatch stillCurrent() reread failure (calls 1 & 2 ok, call 3+ corrupt): 0 dispatches, generations intact.
  call = 0;
  const r3 = await runLevelPoll({
    root, now, clock: () => now, signal: new AbortController().signal,
    loadLevels: () => (++call <= 2 ? { ok: true, levels: migrated } : corrupt),
    heldSymbols: () => new Set(["FICS"]),
    quote: async (sym, _now, _sig, _clk, closeDay) =>
      closeDay ? undefined : sym === "FICX" ? { price: 126, at: now, previous: 152 } : q[sym],
    daily: async () => undefined,
    send: async () => { sends++; return "accepted"; },
  } as Parameters<typeof runLevelPoll>[0]);
  expect(sends).toBe(0);
  expect(r3.errors.length).toBeGreaterThan(0);
  for (const l of active) expect(readLevelState(root).levels[bookLevelKey(l)]!.generation).toBe(generations[bookLevelKey(l)]!);
}));

test("journal-based sell-line guard stays enforced for migrated levels with no ideaId", () => fixture(async (root) => {
  const { migrated } = seedLegacyState(root);
  const now = time("2028-06-15T20:05:00Z"); // just after NY regular close
  const sent: string[] = [];

  await runLevelPoll({
    root, bookRoot: join(root, "absent-book"), now, clock: () => now, signal: new AbortController().signal,
    loadLevels: () => ({ ok: true, levels: migrated }),
    loadPlan: () => ({ ok: true, plan: [] }),
    heldSymbols: () => new Set(["FICS"]),
    quote: async (sym, _now, _sig, _clk, closeDay) =>
      sym === "FICS" && !closeDay
        ? { price: 26, at: now, close: { price: 26, at: time("2028-06-15T20:00:00Z"), day: "2028-06-15", previous: 30 } }
        : undefined,
    daily: async () => undefined,
    send: async (ch, n) => { sent.push(`${ch}:${n.symbol}:${n.kind}`); return "accepted"; },
  });
  expect(sent.sort()).toEqual(["lead:FICS:confirmed", "telegram:FICS:confirmed"]);

  writeFileSync(join(root, "ideas.jsonl"), [
    { id: "fics-exit-1", createdAt: "2028-06-01T15:00:00Z", source: "interactive", origin: "owner", action: "hold", direction: "long", symbol: "FICS", horizonDays: 180, exitPrice: 28, exitBasis: "close", exitUntil: "2028-12-31" },
    { id: "fics-exit-2", amends: "fics-exit-1", createdAt: "2028-06-16T10:00:00Z", source: "interactive", origin: "owner", action: "hold", direction: "long", symbol: "FICS", horizonDays: 180, exitPrice: 30, exitBasis: "close", exitUntil: "2028-12-31" },
  ].map(r => JSON.stringify(r)).join("\n") + "\n");
  const nextClose = time("2028-06-16T20:05:00Z");
  await runLevelPoll({
    root, bookRoot: join(root, "absent-book"), now: nextClose, clock: () => nextClose, signal: new AbortController().signal,
    loadLevels: () => ({ ok: true, levels: migrated }),
    loadPlan: () => ({ ok: true, plan: [] }),
    heldSymbols: () => new Set(["FICS"]),
    quote: async (sym, _now, _sig, _clk, closeDay) =>
      sym === "FICS" && !closeDay
        ? { price: 26, at: nextClose, close: { price: 26, at: time("2028-06-16T20:00:00Z"), day: "2028-06-16", previous: 30 } }
        : undefined,
    daily: async () => undefined,
    send: async (ch, n) => { sent.push(`later:${ch}:${n.symbol}:${n.kind}`); return "accepted"; },
  });
  expect(sent).toHaveLength(2);
}));

test("evaluateBookLevels preserves legacy revision string when only sources change, and resets on note or phone edit", () => {
  const oldRow: SourcedLevel = { symbol: "FICX", op: "below", level: 100, basis: "touch", note: "Fictex watch", sources: ["portfolio.md"] };
  const key = bookLevelKey(oldRow);
  const state = newLevelState();
  state.levels[key] = { revision: legacyBookRevision(oldRow), generation: "keep-gen-1", active: true, armed: false, lastTouchDay: "2028-06-14", warnings: [], closes: [] };

  const migratedRow: SourcedLevel = { ...oldRow, sources: ["agreements.json"] };
  evaluateBookLevels([migratedRow], { FICX: { price: 99, at: time() } }, state, time());
  expect(state.levels[key]!.generation).toBe("keep-gen-1");
  expect(state.levels[key]!.armed).toBe(false);
  expect(state.levels[key]!.revision).toBe(legacyBookRevision(oldRow));

  evaluateBookLevels([{ ...migratedRow, phone: false }], { FICX: { price: 99, at: time() + 60_000 } }, state, time() + 60_000);
  expect(state.levels[key]!.generation).not.toBe("keep-gen-1");
});

// withLevelWatchLock shares the exact OS flock (`level-watch.lock`) used by `scripts/level-watch.ts`.
test("withLevelWatchLock blocks while an external flock CLI process holds level-watch.lock and acquires after release", () => fixture(async (root) => {
  const lockFile = join(root, LEVEL_WATCH_LOCK_FILE);
  const child = Bun.spawn(["flock", lockFile, "sh", "-c", "echo LOCKED; read _dummy"], { stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  const chunk = await child.stdout.getReader().read();
  expect(new TextDecoder().decode(chunk.value)).toContain("LOCKED");
  expect(() => withLevelWatchLock(root, () => "nope", 60)).toThrow(LevelWatchBusyError);
  child.stdin.write("\n");
  child.stdin.end();
  await child.exited;
  expect(withLevelWatchLock(root, () => "acquired", 200)).toBe("acquired");
}));

// Leftover legacy rollback or activation journal fails closed in runLevelPoll, runLevelWatches and sweepHealth.
test("A1 v4: leftover rollback or activation journal fails closed in runLevelPoll, runLevelWatches and health sweep without touching state or sending notices", () => fixture(async (root) => {
  const ficx = { symbol: "FICX", op: "below", level: 100, basis: "touch", note: "Watch 100", until: "2028-12-31" } as const;
  initAgreements(root, { ...emptyAgreementsStore("2028-06-15T10:00:00.000Z"), levels: [{ id: "lvl-ficx", tag: "owner", kind: "alert", ...ficx }] },
    { actor: "test", source: "bootstrap", ownerWords: "Confirmed", now: "2028-06-15T10:00:00.000Z" });
  const initialState = newLevelState();
  const key = bookLevelKey(ficx);
  initialState.levels[key] = { revision: canonicalLevelRevision(ficx), generation: "gen-keep", active: true, armed: true, warnings: [], closes: [] };
  saveLevelJson(root, "level-watch-state.json", initialState);
  const stateBefore = readFileSync(join(root, "level-watch-state.json"), "utf8");

  for (const [journalFile, expectedKind] of [
    [AGREEMENTS_ROLLBACK_JOURNAL, "rollback"],
    [AGREEMENTS_ACTIVATE_JOURNAL, "activate"],
  ] as const) {
    writeFileSync(join(root, journalFile), JSON.stringify({ phase: "deactivated" }));
    const tr = hasPendingAgreementsTransition(root);
    expect(tr.pending).toBe(true);
    if (tr.pending) expect(tr.kind).toBe(expectedKind);

    const sent: string[] = [];
    const poll = await runLevelPoll({
      root, now: time(), clock: () => time(), signal: new AbortController().signal,
      quote: async () => ({ price: 90, at: time() }),
      daily: async () => undefined,
      send: async (ch, n) => { sent.push(`${ch}:${n.symbol}`); return "accepted"; },
    });
    expect(poll.evaluated).toBe(false);
    expect(poll.errors.some(e => e.message.includes(expectedKind))).toBe(true);
    expect(sent).toEqual([]);
    expect(readFileSync(join(root, "level-watch-state.json"), "utf8")).toBe(stateBefore);

    const watches = await runLevelWatches({
      root, now: time(), clock: () => time(), signal: new AbortController().signal,
      quote: async () => ({ price: 90, at: time() }),
      daily: async () => undefined,
      lead: "test-lead", adapter: "/nonexistent-adapter",
    }, () => { throw new Error("processCall must not run during pending transition"); });
    expect(watches.status.evaluated).toBe(false);
    expect(watches.breadth.error).toContain(expectedKind);
    expect(watches.playMoney.error).toContain(expectedKind);
    expect(readFileSync(join(root, "level-watch-state.json"), "utf8")).toBe(stateBefore);
    const saved = JSON.parse(readFileSync(join(root, "level-watch-status.json"), "utf8"));
    expect(saved.agreementsTransition).toContain(expectedKind);
    const rows = sweepHealth(root, new Date(time()).toISOString(), []);
    expect(rows.some(r => r.id === "agreements-transition" && r.state === "stopped")).toBe(true);

    rmSync(join(root, journalFile));
  }
  expect(hasPendingAgreementsTransition(root).pending).toBe(false);
}));
