import { afterAll, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Isolate config().dataDir before importing modules that call config()!
const SHARED_ROOT = mkdtempSync(join(tmpdir(), "oml-p4-"));
const BOOK_DIR = join(SHARED_ROOT, "book");
const ABSENT_BOOK = join(SHARED_ROOT, "deleted-book");
const prevDeskData = process.env.DESK_DATA_DIR;
const prevOmlDir = process.env.OML_DIR;
process.env.DESK_DATA_DIR = SHARED_ROOT;
process.env.OML_DIR = SHARED_ROOT;

import { AGREEMENTS_FILE, emptyAgreementsStore, initAgreements, writeAgreements, type AgreementsStore } from "../src/agreements";
import { runBreadthPoll } from "../src/breadth-watch";
import { DESK_VIEW_FILE, writeDeskView, type DeskView } from "../src/desk-view";
import { pollRegistration } from "./fixtures/registration";
import { linkedResultsSymbols, outsideDates } from "../src/outside-dates";
import { readPlayMoney } from "../src/play-money";
import { runPlayMoneyPoll } from "../src/play-money-watch";
import { resultsConfirmationGaps } from "../src/results-watch";
import { signsCovering, warningSigns } from "../src/signs";
import { standingPlans } from "../src/standing-plans";
import { standingPlanIdentity } from "../src/calc/standing-plan-evidence";
import { rebuildStateFromDisk } from "../src/state-rebuild";
import { isCoreActivated, loadLevelsForRead, loadPlanSteps } from "../src/store-readers";
import { newStressEpisode, newStressSubject, runStressWatch, type StressState } from "../src/stress-watch";
import { emptyHoldersView } from "../src/data/btc-holders";
import type { LiveSnapshot } from "../src/data/ibkr";

const page = (body: string) => `---\ntitle: Test\nupdated: 2028-06-15\nstatus: current\nsources: []\n---\n## Now\n${body}\n## Decided\n\n## Replaced\n`;

beforeEach(() => {
  process.env.DESK_DATA_DIR = SHARED_ROOT;
  process.env.OML_DIR = SHARED_ROOT;
  for (const name of [
    "agreements.json", "agreements.json.rolled-back", "agreements.json.pending", "agreements-history.jsonl",
    "agreements.lock", "desk-view.json", "standing-plans.json", "event-watch-state.json", "event-watch-status.json",
    "breadth-watch-state.json", "breadth-watch-status.json", "play-money-watch-state.json", "play-money-watch-status.json",
    "book",
  ]) {
    rmSync(join(SHARED_ROOT, name), { recursive: true, force: true });
  }
  mkdirSync(BOOK_DIR, { recursive: true });
});

afterAll(() => {
  if (prevDeskData === undefined) delete process.env.DESK_DATA_DIR; else process.env.DESK_DATA_DIR = prevDeskData;
  if (prevOmlDir === undefined) delete process.env.OML_DIR; else process.env.OML_DIR = prevOmlDir;
  rmSync(SHARED_ROOT, { recursive: true, force: true });
});

function mkEnv(): { root: string; book: string; absentBook: string } {
  return { root: SHARED_ROOT, book: BOOK_DIR, absentBook: ABSENT_BOOK };
}

function seedBook(book: string) {
  writeFileSync(join(book, "portfolio.md"), page([
    "```signs\n" + JSON.stringify([{
      id: "book-sign", name: "Book Warning", state: "on", since: "2028-06-01",
      symbols: ["FICX"], tripped: "Book trip", clears: "Book clear", source: "https://example.invalid/book-sign",
    }]) + "\n```",
    "```outside\n" + JSON.stringify([
      { id: "book-out", kind: "date", date: "2028-06-20", status: "confirmed", who: "Book Co", what: "Book Event", bears: ["FICX"], source: "https://example.invalid/book", read: "2028-06-10" },
      { id: "book-res", kind: "results", symbols: ["BOOKSYM"], bears: ["FICX"] },
    ]) + "\n```",
    "```plan\n" + JSON.stringify([{
      id: "book-step", title: "Book step", date: "2028-06-01", condition: "Book washout condition", state: "waiting", symbol: "FICX",
    }]) + "\n```",
  ].join("\n")));
}

function seedAgreements(root: string, now = "2028-06-15T14:00:00Z"): AgreementsStore {
  const initial: AgreementsStore = {
    ...emptyAgreementsStore(now),
    pots: [{ pot: "play", tag: "owner", capPct: 12, moveAbovePct: 20 }],
    labels: [
      { symbol: "FICX", tag: "owner", label: "core", call: "Hold core" },
      { symbol: "FICZ", tag: "owner", label: "new-money", call: "Add on pullbacks" },
      { symbol: "FICS", tag: "owner", label: "trade", call: "Play-money trade" },
    ],
    levels: [
      { id: "FICX|below|100|touch", tag: "owner", kind: "alert", symbol: "FICX", op: "below", level: 100, basis: "touch", note: "Watch FICX below 100", until: "2028-12-31" },
    ],
    events: [
      { id: "fic-filing", tag: "desk", type: "sec_registration", company: "Fictional Labs", note: "Review filing", until: "2028-12-31" },
    ],
    plan: [
      { id: "plan-only-ficp", tag: "owner", title: "Buy Ficparts on washout", date: "2028-07-10", condition: "Breadth <= 30% washout", state: "waiting", symbol: "FICP", sizePctNav: 2 },
    ],
    stress: [
      { subject: "Bitcoin", tag: "desk", class: "crypto", symbols: ["BTC"], note: "Renewed stress watch", until: "2028-06-20T22:00:00+02:00" },
    ],
    standingPlanOverrides: [
      { planId: "fic-weekly", tag: "owner", status: "paused", since: "2028-06-03", words: "Hold the synthetic fund top-ups until further notice", source: "chat:2028-06-03" },
    ],
  };
  return initAgreements(root, initial, { actor: "test", source: "test-init", ownerWords: "Initialize watcher cutover test", now });
}

function seedDeskView(root: string): DeskView {
  const dv: DeskView = {
    version: 1,
    updatedAt: "2028-06-14T18:00:00Z",
    view: { asOf: "2028-06-14", risk: "Full equity, no leverage", fact: "Spreads calm", nextEuro: "Add FICX" },
    holdings: [{ symbol: "FICX", stance: "hold", test: "Grow > 20% YoY", testDate: "2028-06-14" }],
    signs: [
      {
        id: "lab-funding", on: true, name: "Lab funding slowdown", since: "2028-06-04",
        summary: "Private lab rounds slowed", tripped: "Q2 funding down 30%", clears: "Two quarters above prior pace",
        source: "https://example.invalid/lab", symbols: ["FICX", "FICZ"], updatedAt: "2028-06-14",
      },
      { id: "credit-off", on: false, summary: "Credit calm", symbols: ["FICX"], updatedAt: "2028-06-14" },
    ],
    outside: [
      { id: "sup-q2", kind: "date", date: "2028-06-20", title: "Ficsupplier Q2 update", who: "Ficsupplier", what: "Q2 update", status: "confirmed", bears: ["FICX"], source: "https://example.invalid/sup", read: "2028-06-14" },
      { id: "peer-res", kind: "results", title: "Peer results", symbols: ["FICY", "FICQ"], bears: ["FICX"], bet: "builders", source: "https://example.invalid/peers", read: "2028-06-14" },
    ],
  };
  return writeDeskView(root, dv);
}

// Signs, outside dates, and plan steps read unconditionally from desk-view.json and agreements.json (fail-closed, no Book fallback).
test("R1: signs and outside read from desk-view.json and plan from agreements.json; missing or corrupt stores fail closed", async () => {
  const { root, absentBook } = mkEnv();
  seedDeskView(root);
  seedAgreements(root);

  expect(isCoreActivated(root)).toBe(true);
  const ws = warningSigns(absentBook, root);
  expect(ws.errors).toBeUndefined();
  expect(ws.on.map(s => s.id)).toEqual(["lab-funding"]);
  expect(signsCovering("FICX", absentBook, root)?.on.map(s => s.id)).toEqual(["lab-funding"]);
  expect(signsCovering("FICS", absentBook, root)).toBeUndefined();
  expect(linkedResultsSymbols(absentBook, root)).toEqual(["FICQ", "FICY"]);
  const actOut = await outsideDates("2028-06-15", absentBook, async (sym) => sym === "FICY"
    ? [{ reportDate: "2028-06-22", reportTime: "after close", fetchedAt: "2028-06-14T12:00:00Z" }] as never
    : [], root);
  expect(actOut.errors).toBeUndefined();
  expect(actOut.rows.map(r => r.id)).toEqual(["sup-q2", "peer-res:FICY"]);
  expect(actOut.uncovered).toEqual(["FICQ"]);
  expect(loadPlanSteps(absentBook, root).plan.map(p => p.id)).toEqual(["plan-only-ficp"]);

  // Corrupt desk-view.json fails closed instead of silently returning empty!
  writeFileSync(join(root, DESK_VIEW_FILE), "{corrupt");
  expect(warningSigns(absentBook, root).errors?.length).toBeGreaterThan(0);
  const corruptOut = await outsideDates("2028-06-15", absentBook, async () => [], root);
  expect(corruptOut.errors?.length).toBeGreaterThan(0);

  // Moving agreements.json aside fails closed on plan reads instead of falling back to Book!
  renameSync(join(root, AGREEMENTS_FILE), join(root, `${AGREEMENTS_FILE}.rolled-back`));
  expect(isCoreActivated(root)).toBe(false);
  expect(loadPlanSteps(absentBook, root).errors.length).toBeGreaterThan(0);
});

test("breadth-watch without agreements preserves alarms and reports unavailable sources", async () => {
  const { root, book } = mkEnv();
  seedBook(book);
  const dates = Array.from({ length: 65 }, (_, i) => new Date(Date.parse("2028-03-01T12:00:00Z") + i * 86_400_000).toISOString().slice(0, 10));
  const bars = dates.map((date, i) => ({ date, close: i === dates.length - 1 ? 50 : 100 }));
  const members = ["M1", "M2", "M3", "M4", "M5"];
  const sent: string[] = [];
  const res = await runBreadthPoll({
    root,
    now: Date.parse("2028-06-15T14:00:00Z"),
    signal: new AbortController().signal,
    source: () => ({ dates, members, readHistories: () => new Map(members.map(m => [m, bars])) }),
    send: async (ch, notice) => { sent.push(`${ch}:${notice.text}`); return "accepted"; },
  });
  expect(res.error).toContain("Agreements unavailable");
  expect(sent).toEqual([]);
});

test("resultsConfirmationGaps plan-only scope, runEventPoll, runBreadthPoll and play-money watchers work from agreements.json with book/ deleted", async () => {
  const { root, absentBook } = mkEnv();
  seedAgreements(root);

  // 1. Plan-only resultsScope via resultsConfirmationGaps picks up FICP from agreements.plan with zero holdings & book/ absent!
  // Run in an isolated child process so cached config().dataDir from earlier test files in the same Bun process never leaks!
  mkdirSync(join(root, "results-watch"), { recursive: true });
  const gapRun = Bun.spawnSync(
    [process.execPath, "-e", `import { resultsConfirmationGaps } from "./src/results-watch"; const g = await resultsConfirmationGaps(${JSON.stringify(join(root, "results-watch"))}, "2028-06-15", 30, new AbortController().signal, { calendar: () => [] }); console.log(JSON.stringify(g));`],
    { cwd: join(import.meta.dir, ".."), env: { ...process.env, DESK_DATA_DIR: root, OML_DIR: root }, stdout: "pipe", stderr: "pipe" },
  );
  expect(gapRun.exitCode).toBe(0);
  const gaps = JSON.parse(gapRun.stdout.toString()) as { missing: Array<{ symbol: string; why: string[] }> };
  expect(gaps.missing.some(m => m.symbol === "FICP" && m.why.includes("plan"))).toBe(true);

  // 2. runEventPoll reads agreements.events and fires the filing watch without book/.
  const sentEvents: string[] = [];
  const evStatus = await pollRegistration({
    root, bookRoot: absentBook, now: Date.parse("2028-06-15T14:00:00Z"), signal: new AbortController().signal,
    send: async (ch, notice) => { sentEvents.push(`${ch}:${notice.triggerId}`); return "accepted"; },
  }, "Fictional Labs");
  expect(evStatus.errors).toEqual([]);
  expect(evStatus.events).toBe(1);
  expect(sentEvents).toEqual(["lead:fic-filing"]);

  // 3. runBreadthPoll reads agreements.plan washout steps with book/ absent!
  const dates = Array.from({ length: 65 }, (_, i) => new Date(Date.parse("2028-03-01T12:00:00Z") + i * 86_400_000).toISOString().slice(0, 10));
  const bars = dates.map((date, i) => ({ date, close: i === dates.length - 1 ? 50 : 100 }));
  const members = ["M1", "M2", "M3", "M4", "M5"];
  const breadthSent: string[] = [];
  const brStatus = await runBreadthPoll({
    root, bookRoot: absentBook, now: Date.parse("2028-06-15T14:00:00Z"), signal: new AbortController().signal,
    source: () => ({ dates, members, readHistories: () => new Map(members.map(m => [m, bars])) }),
    send: async (ch, notice) => { breadthSent.push(`${ch}:${notice.text}`); return "accepted"; },
  });
  expect(brStatus.error).toBeUndefined();
  expect(breadthSent.some(s => s.startsWith("lead:") && s.includes("Buy Ficparts on washout"))).toBe(true);

  // 4. play-money + play-money-watch read agreements.labels and agreements.pots with book/ absent!
  const snap: LiveSnapshot = {
    account: "synthetic-account", accounts: 1, baseCurrency: "EUR", fetchedAt: "2028-06-15T13:55:00Z", netLiquidation: 100_000, totalCash: 5_000,
    fx: { USD: 1 },
    positions: [
      { symbol: "FICX", secType: "STK", currency: "EUR", quantity: 100, avgCost: 400, marketPrice: 500, marketValue: 50_000, unrealizedPnl: 10_000 },
      { symbol: "FICZ", secType: "STK", currency: "EUR", quantity: 100, avgCost: 200, marketPrice: 250, marketValue: 25_000, unrealizedPnl: 5_000 },
      { symbol: "FICS", secType: "STK", currency: "EUR", quantity: 100, avgCost: 100, marketPrice: 140, marketValue: 14_000, unrealizedPnl: 4_000 },
    ],
    fills: [],
  };
  const pm = readPlayMoney(absentBook, snap, "reading", root);
  expect(pm.status).toBe("over cap");
  expect(pm.usedPct).toBeCloseTo(14, 1);
  expect(pm.unlabelled).toEqual([]);
  const pmWatch = await runPlayMoneyPoll({
    root, bookRoot: absentBook, now: Date.parse("2028-06-15T14:00:00Z"), signal: new AbortController().signal,
    snapshot: snap, dryRun: true,
    send: async () => "accepted",
  });
  expect(pmWatch.reading.status).toBe("over cap");

  // Corrupt agreements.json fails closed for play-money (including the in-window watch error found before publication) and chart levels!
  expect(loadLevelsForRead(root).levels).toHaveLength(1);
  writeFileSync(join(root, AGREEMENTS_FILE), "{broken");
  expect(readPlayMoney(absentBook, snap, "reading", root).status).toBe("not known");
  const pmCorruptWatch = await runPlayMoneyPoll({
    root, bookRoot: absentBook, now: Date.parse("2028-06-15T14:00:00Z"), signal: new AbortController().signal,
    snapshot: snap, dryRun: true,
    send: async () => "accepted",
  });
  expect(pmCorruptWatch.error).toMatch(/Play-money warnings are off/i);
  expect(loadLevelsForRead(root).errors.length).toBeGreaterThan(0);
});

// standingPlans suppresses unverified buy status (status="unverified", scheduled=null) on corrupt agreements.json!
test("standingPlans honors pause overrides and suppresses unverified buy status when agreements.json is corrupt", () => {
  const { root } = mkEnv();
  seedAgreements(root);

  writeFileSync(join(root, "standing-plans.json"), JSON.stringify([{
    planId: "fic-weekly",
    name: "Weekly Ficcoin Plan",
    confirmedOn: "2028-01-01",
    firstWeek: "2028-05-01",
    instruments: [{ symbol: "FICM", currency: "EUR" }],
    scoreSymbol: "FICM",
    averageBars: 5,
    rankBars: 30,
    weekStartDay: 1,
    timeZone: "Europe/Berlin",
    weeklyBaseAmount: 350,
    currency: "EUR",
    table: [{ min: 0, max: 100.0000001, multiplier: 1 }],
    doneBand: [80, 120],
  }]));
  mkdirSync(join(root, "market-history"), { recursive: true });
  const barRows = Array.from({ length: 45 }, (_, i) => ({
    date: new Date(Date.parse("2028-04-20T12:00:00Z") + i * 86_400_000).toISOString().slice(0, 10),
    open: 100 + i, high: 102 + i, low: 99 + i, close: 101 + i, volume: 1000,
  }));
  writeFileSync(join(root, "market-history/ficm.json"), JSON.stringify({ series: { TRADES: barRows } }));

  const notes: string[] = [];
  const plans = standingPlans(notes, "2028-06-15T14:00:00Z", { dataDir: root });
  expect(plans).toHaveLength(1);
  const plan = plans[0]! as Record<string, unknown> & { paused?: { since: string; words: string }; thisWeek?: { status: string } };
  expect(plan.paused?.since).toBe("2028-06-03");
  expect(plan.thisWeek?.status).toBe("paused");

  // Corrupt agreements.json: MUST set pauseUnverified AND suppress unverified buy status/scheduled amount!
  writeFileSync(join(root, AGREEMENTS_FILE), "{corrupt");
  const badNotes: string[] = [];
  const badPlans = standingPlans(badNotes, "2028-06-15T14:00:00Z", { dataDir: root });
  expect(badNotes.some(n => n.includes("agreements store is unavailable"))).toBe(true);
  expect(badPlans).toHaveLength(1);
  const badPlan = badPlans[0]! as Record<string, unknown> & { pauseUnverified?: boolean; thisWeek?: { status: string; scheduled: number | null } };
  expect(badPlan.pauseUnverified).toBe(true);
  expect(badPlan.thisWeek?.status).toBe("unverified");
  expect(badPlan.thisWeek?.scheduled).toBeNull();
});

test("a pause override keyed by a plan's name or derived id pauses it in standingPlans and the projection inputs; an unknown name or a configured plan's name changes nothing", () => {
  const { root } = mkEnv();
  const plan = (name: string, planId?: string) => ({ ...(planId ? { planId } : {}), name, confirmedOn: "2028-01-01", firstWeek: "2028-05-01",
    instruments: [{ symbol: "FICM", currency: "EUR" }], scoreSymbol: "FICM", averageBars: 5, rankBars: 30, weekStartDay: 1,
    timeZone: "Europe/Berlin", weeklyBaseAmount: 640, currency: "EUR", table: [{ min: 0, max: 100.0000001, multiplier: 1 }], doneBand: [80, 120] as [number, number] });
  const plans = [plan("Fic Named Plan"), plan("Fic Derived Plan"), plan("Fic Configured Plan", "fic-configured"), plan("Fic Quiet Plan")];
  writeFileSync(join(root, "standing-plans.json"), JSON.stringify(plans));
  mkdirSync(join(root, "market-history"), { recursive: true });
  writeFileSync(join(root, "market-history/ficm.json"), JSON.stringify({ series: { TRADES: Array.from({ length: 45 }, (_, i) => ({
    date: new Date(Date.parse("2028-04-20T12:00:00Z") + i * 86_400_000).toISOString().slice(0, 10), open: 100 + i, high: 102 + i, low: 99 + i, close: 101 + i, volume: 1000 })) } }));
  const derived = standingPlanIdentity(plans[1]!).planId;
  const paused = (planId: string) => ({ planId, tag: "owner" as const, status: "paused" as const, since: "2028-06-03", words: "Pause the fictional plan", source: "chat:2028-06-03" });
  initAgreements(root, { ...emptyAgreementsStore("2028-06-15T14:00:00Z"),
    standingPlanOverrides: [paused("Fic Named Plan"), paused(derived), paused("Fic Configured Plan"), paused("Fic Unknown Plan")] },
    { actor: "test", source: "test-init", ownerWords: "Initialize plan override test", now: "2028-06-15T14:00:00Z" });
  const rows = standingPlans([], "2028-06-15T14:00:00Z", { dataDir: root }) as (Record<string, unknown> & { name: string; paused?: { since: string }; thisWeek?: { status: string } })[];
  const status = (name: string) => rows.find(r => r.name === name)?.thisWeek?.status;
  expect(rows.find(r => r.name === "Fic Named Plan")?.paused?.since).toBe("2028-06-03");
  expect(status("Fic Named Plan")).toBe("paused");
  expect(status("Fic Derived Plan")).toBe("paused");
  expect(status("Fic Configured Plan")).not.toBe("paused");
  expect(status("Fic Quiet Plan")).not.toBe("paused");
  // The rebuilt projection reads the same overrides and pauses the same plans.
  const rebuilt = rebuildStateFromDisk(root, { now: "2028-06-15T14:00:00Z", force: true });
  if (!rebuilt.ok) throw new Error(rebuilt.error);
  const projected = (name: string) => rebuilt.projection.plans.find(p => p.id === (rows.find(r => r.name === name)?.planId as string))?.status;
  expect([projected("Fic Named Plan"), projected("Fic Derived Plan")]).toEqual(["paused", "paused"]);
  expect(projected("Fic Configured Plan")).not.toBe("paused");
  expect(projected("Fic Quiet Plan")).not.toBe("paused");
});

test("stress-watch retains existing BTC episode on missing Book, and reads renewals cleanly from agreements.json with book/ deleted", async () => {
  const { root, absentBook } = mkEnv();
  const now1 = Date.parse("2028-06-15T14:00:00Z");
  const initialUntil = Date.parse("2028-06-17T20:00:00Z");
  const btcSubject = newStressSubject("Bitcoin", "crypto", ["BTC"]);
  btcSubject.episode = { ...newStressEpisode(now1 - 3600_000), until: initialUntil, origin: "fence", fenceKeys: ["old-key"] };
  const baseState: StressState = {
    version: 2,
    subjects: { BTC: btcSubject, index: newStressSubject("Index", "index", ["QQQ", "SPY"]) },
    marks: { BTC: [], index: [] },
    limiter: {},
    entries: [],
    vixInverted: false,
    faults: [],
    bookRead: { failedSince: null, woken: false },
  };
  const stubDeps = {
    root, bookRoot: absentBook, now: () => now1, signal: new AbortController().signal, dryRun: true,
    info: async () => [{ universe: [] }, []],
    flow: async () => ({ available: false, lastDate: null, day: null }),
    holders: async () => emptyHoldersView(),
    vix: () => ({ unavailable: "Synthetic missing curve" }),
    history: () => [],
    stockBars: async () => undefined,
    monthBars: async () => undefined,
    spark: async () => undefined,
    fundQuote: async () => undefined,
    breadth: () => ({ status: null, episodes: [] }),
    oldCoins: () => ({ lastHeight: 123, lastSuccessAt: now1 - 60_000 }),
    halts: async () => [],
    company: async () => undefined,
    filings: async () => [],
    lead: async () => "accepted" as const,
  };

  let savedNoAg: StressState | undefined;
  const noAg = await runStressWatch({ ...stubDeps, load: () => structuredClone(baseState), save: s => { savedNoAg = s; } });
  expect(noAg.errors.some(e => e.includes("agreements.json"))).toBe(true);
  expect(baseState.subjects.BTC!.episode!.until).toBe(initialUntil);
  expect(savedNoAg).toBeUndefined();

  seedAgreements(root);
  let renewedState: StressState | undefined;
  const renewed = await runStressWatch({
    ...stubDeps, dryRun: false,
    load: () => structuredClone(baseState),
    save: s => { renewedState = s; },
  });
  expect(renewed.errors.filter(e => e.includes("Stress fence"))).toEqual([]);
  expect(renewedState!.subjects.BTC!.episode!.closed).toBe(false);
  expect(renewedState!.subjects.BTC!.episode!.until).toBeGreaterThan(initialUntil);

  const now2 = Date.parse("2028-06-17T14:00:00Z");
  writeAgreements(root, s => ({
    ...s,
    stress: [{ subject: "Bitcoin", tag: "desk", class: "crypto", symbols: ["BTC"], note: "Second renewal", until: "2028-06-22T22:00:00+02:00" }],
  }), { expectedRevision: 1, actor: "test", op: "renew", id: "Bitcoin", source: "chat:2028-06-17" });
  let secondState: StressState | undefined;
  const second = await runStressWatch({
    ...stubDeps, now: () => now2, dryRun: false,
    load: () => structuredClone(renewedState!),
    save: s => { secondState = s; },
  });
  expect(second.errors.filter(e => e.includes("Stress fence"))).toEqual([]);
  expect(secondState!.subjects.BTC!.episode!.until).toBeGreaterThan(renewedState!.subjects.BTC!.episode!.until);
});

// standingPlans(..., { dataDir: targetRoot }) must NEVER read Flex, account readings, or bars from ambient DESK_DATA_DIR!
test("R2 v3: standingPlans with explicit dataDir isolates Flex, readings, and market-history bars from ambient DESK_DATA_DIR", () => {
  const targetRoot = mkdtempSync(join(tmpdir(), "oml-p4-r2-"));
  const makeBars = (prices: number[]) => {
    const start = Date.parse("2028-04-01T12:00:00Z");
    const rows = prices.map((close, idx) => ({
      date: new Date(start + idx * 86_400_000).toISOString().slice(0, 10),
      open: close, high: close, low: close, close, volume: 1000, complete: true,
      provenance: { source: "test", fetchedAt: "2028-06-14T22:00:00.000Z", adjustment: "split", currency: "EUR", session: "regular" },
    }));
    return JSON.stringify({ meta: { source: "test" }, series: { TRADES: rows } });
  };
  const makeLatestXml = (acct: string, nav: number) => `<?xml version="1.0" encoding="UTF-8"?>
<FlexQueryResponse queryName="Account" type="AF">
  <FlexStatements count="1">
    <FlexStatement accountId="${acct}" fromDate="20280614" toDate="20280614" whenGenerated="20280614;230000" currency="EUR">
      <AccountInformation accountId="${acct}" currency="EUR" />
      <EquitySummaryInBase><EquitySummaryByReportDateInBase reportDate="20280614" total="${nav}" cash="1000" /></EquitySummaryInBase>
      <OpenPositions><OpenPosition accountId="${acct}" levelOfDetail="SUMMARY" symbol="FICETF" assetCategory="STK" currency="EUR" position="100" markPrice="100" positionValue="10000" fxRateToBase="1" conid="77001" /></OpenPositions>
    </FlexStatement>
  </FlexStatements>
</FlexQueryResponse>`;
  const makeTradesXml = (acct: string, tradeRow: string) => `<?xml version="1.0" encoding="UTF-8"?>
<FlexQueryResponse queryName="Trades" type="AF">
  <FlexStatements count="1">
    <FlexStatement accountId="${acct}" fromDate="20280601" toDate="20280615" whenGenerated="20280615;140000" currency="EUR">
      <AccountInformation accountId="${acct}" currency="EUR" />
      <Trades>${tradeRow}</Trades>
    </FlexStatement>
  </FlexStatements>
</FlexQueryResponse>`;
  const makeReading = (acct: string, nav: number) => JSON.stringify({
    account: acct, fetchedAt: "2028-06-15T14:00:00.000Z", accounts: 1, baseCurrency: "EUR",
    netLiquidation: nav, totalCash: 1000, fx: { EUR: 1 },
    positions: [{ symbol: "FICETF", conId: 77001, secType: "STK", currency: "EUR", quantity: 100, marketPrice: 100, marketValue: 10000, avgCost: 90, unrealizedPnl: 1000 }],
    fills: [],
  });
  const planConfig = JSON.stringify([{
    name: "Fic weekly", planId: "fic-weekly", confirmedOn: "2028-05-01",
    currency: "EUR", timeZone: "Europe/Berlin", weekStartDay: 1, firstWeek: "2028-06-12",
    weeklyBaseAmount: 350, doneBand: [85, 115], averageBars: 20, rankBars: 40,
    scoreSymbol: "FICETF", instruments: [{ symbol: "FICETF", currency: "EUR", conId: 77001 }],
    table: [
      { min: 0, max: 50, multiplier: 2 },
      { min: 50, max: 100.0000001, multiplier: 0.5 },
    ],
  }]);

  try {
    // Seed AMBIENT SHARED_ROOT with conflicting decoy trade (bought 1000 EUR!), decoy NAV (999,999), and rising decoy bars (high score > 50 -> 0.5x = 175 EUR)!
    mkdirSync(join(SHARED_ROOT, "flex"), { recursive: true });
    mkdirSync(join(SHARED_ROOT, "account-readings"), { recursive: true });
    mkdirSync(join(SHARED_ROOT, "market-history"), { recursive: true });
    writeFileSync(join(SHARED_ROOT, "standing-plans.json"), planConfig);
    writeFileSync(join(SHARED_ROOT, "flex", "latest.xml"), makeLatestXml("ACCT-DECOY", 999_999));
    writeFileSync(join(SHARED_ROOT, "flex", "trades-latest.xml"), makeTradesXml("ACCT-DECOY",
      `<Trade accountId="ACCT-DECOY" levelOfDetail="EXECUTION" symbol="FICETF" assetCategory="STK" currency="EUR" buySell="BUY" quantity="10" tradePrice="100" tradeMoney="1000" netCash="-1000" fxRateToBase="1" tradeDate="20280613" ibExecID="DECOY-EX-1" conid="77001" />`));
    writeFileSync(join(SHARED_ROOT, "account-readings", "2028-06-15T14-00-00.000Z.json"), makeReading("ACCT-DECOY", 999_999));
    writeFileSync(join(SHARED_ROOT, "market-history", "ficetf.json"), makeBars(Array.from({ length: 75 }, (_, i) => 100 + i * 2)));

    initAgreements(targetRoot, emptyAgreementsStore(), { actor: "test", source: "invented fixture" });
    // Seed TARGET_ROOT with NO purchases this week, target NAV (50,000), and falling target bars (low score < 50 -> 2x = 700 EUR)!
    mkdirSync(join(targetRoot, "flex"), { recursive: true });
    mkdirSync(join(targetRoot, "account-readings"), { recursive: true });
    mkdirSync(join(targetRoot, "market-history"), { recursive: true });
    writeFileSync(join(targetRoot, "standing-plans.json"), planConfig);
    writeFileSync(join(targetRoot, "flex", "latest.xml"), makeLatestXml("ACCT-TARGET", 50_000));
    writeFileSync(join(targetRoot, "flex", "trades-latest.xml"), makeTradesXml("ACCT-TARGET", ""));
    writeFileSync(join(targetRoot, "account-readings", "2028-06-15T14-00-00.000Z.json"), makeReading("ACCT-TARGET", 50_000));
    writeFileSync(join(targetRoot, "market-history", "ficetf.json"), makeBars(Array.from({ length: 75 }, (_, i) => 300 - i * 2)));

    const notes: string[] = [];
    const plans = standingPlans(notes, "2028-06-15T15:00:00.000Z", { dataDir: targetRoot });
    expect(plans).toHaveLength(1);
    const p = plans[0]!;
    // Target bars fell -> score < 50 -> 2x multiplier -> 700 EUR scheduled (NOT decoy 175 EUR)!
    expect(p.currentScore).not.toBeNull();
    expect(p.currentScore!.score).toBeLessThan(50);
    expect(p.thisWeek?.scheduled).toBe(700);
    // Target has 0 bought -> "not bought" (NOT decoy "bought"!)
    expect(p.thisWeek?.status).toBe("not bought");
    expect(p.thisWeek?.bought).toBe(0);
    // Target NAV 50,000 -> 700 / 50000 = 1.4% of portfolio (NOT decoy 0.02%!)
    expect(p.thisWeek?.scheduledPctPortfolio).toBe(1.4);
  } finally {
    rmSync(targetRoot, { recursive: true, force: true });
    for (const dirName of ["flex", "account-readings", "market-history"]) {
      rmSync(join(SHARED_ROOT, dirName), { recursive: true, force: true });
    }
  }
});
