import { useTimeZone } from "./fixtures/time-zone";
useTimeZone("Europe/Berlin");
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { emptyAgreementsStore, initAgreements, AGREEMENTS_FILE } from "../src/agreements";
import { readDeskView, writeDeskViewLocked, type DeskView } from "../src/desk-view";
import { installWeeklyPage } from "../src/angles";
import { readLevelState, runLevelPoll, saveLevelJson } from "../src/level-watch";
import { runLevelWatches } from "../scripts/level-watch";
import { pollRegistration } from "./fixtures/registration";
import { readPlayMoney } from "../src/play-money";
import { warningSigns } from "../src/signs";
import { outsideDates } from "../src/outside-dates";
import { bookLevelKey } from "../src/agreement-types";
import { initialStressState, runStressWatch, writeStressState } from "../src/stress-watch";
import { emptyHoldersView } from "../src/data/btc-holders";

const REPO = join(import.meta.dir, "..");
const signal = new AbortController().signal;
const dirs: string[] = [];
function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), "desk-no-book-rt-"));
  dirs.push(dir);
  return dir;
}
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

function seedStore(root: string, now = "2027-04-05T15:00:00Z") {
  const store = emptyAgreementsStore(now);
  store.pots = [{ pot: "play", capPct: 12, moveAbovePct: 20, tag: "owner" }];
  store.labels = [{ symbol: "FICX", label: "trade", call: "Synthetic trade holding", tag: "owner" }];
  store.levels = [{
    id: "lvl-ficx",
    symbol: "FICX",
    op: "below",
    level: 50,
    basis: "touch",
    note: "Synthetic FICX sell line",
    until: "2027-12-31",
    kind: "sell-line",
    tag: "owner",
  }];
  store.events = [{
    id: "evt-1",
    type: "sec_registration",
    company: "Synthetic Labs",
    note: "Review filing",
    until: "2027-12-31",
    tag: "desk",
  }];
  initAgreements(root, store, { actor: "test", source: "synthetic-test", ownerWords: "Synthetic owner consent", now });

  const dv: DeskView = {
    version: 1,
    updatedAt: now,
    view: {
      asOf: "2027-04-05",
      risk: "Measured synthetic risk.",
      fact: "Two weak earnings prints shift this view.",
      nextEuro: "Add to FICX on pullback.",
    },
    holdings: [{ symbol: "FICX", stance: "hold", test: "Gross margin stays above 55%." }],
    signs: [{
      id: "dv-sign",
      on: true,
      name: "Synthetic sign",
      summary: "Synthetic sign: active in desk-view",
      symbols: ["FICX"],
      updatedAt: "2027-04-05",
      since: "2027-04-05",
      tripped: "Active in desk-view",
      clears: "Clears on recovery",
      source: "https://example.org/dv-sign",
    }],
    outside: [{
      id: "dv-out",
      kind: "date",
      date: "2027-04-10",
      status: "confirmed",
      title: "PeerCo: Guidance call",
      who: "PeerCo",
      what: "Guidance call",
      bears: ["FICX"],
      source: "https://example.org/dv-out",
      read: "2027-04-05",
    }],
  };
  const current = readDeskView(root);
  writeDeskViewLocked(root, dv, 3000, current.ok ? current.generation : undefined);
}

function writePoisonedBook(root: string) {
  const book = join(root, "book");
  mkdirSync(book, { recursive: true });
  writeFileSync(join(book, "portfolio.md"), [
    "---", "title: Poisoned", "updated: 2027-04-05", "status: current", "first: true", "sources: []", "---",
    "## Now",
    "```levels",
    JSON.stringify([{ symbol: "POISON", op: "below", level: 9999, basis: "touch", note: "Poisoned alarm", until: "2027-12-31" }]),
    "```",
    "```signs",
    JSON.stringify([{ id: "poison-sign", name: "Poison", state: "on", since: "2027-04-05", symbols: ["POISON"], tripped: "t", clears: "c", source: "https://example.org/p" }]),
    "```",
    "## Decided", "## Replaced",
  ].join("\n"), "utf8");
}

test("default level-watch, event-watch, signs, outside and play-money run without book/ and ignore poisoned book/", async () => {
  const root = tempDir();
  seedStore(root);
  writePoisonedBook(root);

  const now = Date.parse("2027-04-05T15:00:00Z");
  const seenSymbols: string[] = [];
  const sent: Array<{ channel: string; text: string }> = [];

  // Default loaders (no loadLevels, no loadPlan, no bookRoot) read agreements.json only.
  const status = await runLevelPoll({
    root, now, signal,
    heldSymbols: () => new Set(["FICX"]),
    quote: async sym => { seenSymbols.push(sym); return { price: 60, at: now }; },
    send: async (channel, notice) => { sent.push({ channel, text: notice.text }); return "accepted"; },
  });
  expect(status.errors).toEqual([]);
  expect(seenSymbols).toEqual(["FICX"]);
  expect(seenSymbols).not.toContain("POISON");
  expect(sent).toEqual([]);

  // Corrupt agreements.json fails closed and leaves level-watch-state.json generations untouched.
  const key = bookLevelKey({ symbol: "FICX", op: "below", level: 50, basis: "touch", note: "Synthetic FICX sell line", until: "2027-12-31" });
  const beforeState = readLevelState(root);
  expect(beforeState.levels[key]?.generation).toBeTruthy();
  const beforeRaw = readFileSync(join(root, "level-watch-state.json"), "utf8");

  writeFileSync(join(root, AGREEMENTS_FILE), "{corrupt", "utf8");
  const corruptStatus = await runLevelPoll({
    root, now: now + 60_000, signal,
    heldSymbols: () => new Set(["FICX"]),
    quote: async () => ({ price: 1, at: now + 60_000 }),
    send: async (channel, notice) => { sent.push({ channel, text: notice.text }); return "accepted"; },
  });
  expect(corruptStatus.errors.length).toBeGreaterThan(0);
  expect(sent).toEqual([]);
  expect(readFileSync(join(root, "level-watch-state.json"), "utf8")).toBe(beforeRaw);

  // Restore valid store and delete book/ completely for remaining watcher checks.
  rmSync(join(root, AGREEMENTS_FILE));
  rmSync(join(root, "agreements-history.jsonl"), { force: true });
  rmSync(join(root, "book"), { recursive: true, force: true });
  seedStore(root);

  const watches = await runLevelWatches({
    root, now: now + 120_000, signal, lead: "lead", adapter: "adapter",
    heldSymbols: () => new Set(["FICX"]),
    quote: async () => ({ price: 60, at: now + 120_000 }),
  }, async () => ({ code: 0, text: "" }));
  expect(watches.status.errors).toEqual([]);
  expect("agreementFencesChanged" in watches.status).toBe(false);

  const evStatus = await pollRegistration({
    root, now: now + 120_000, signal, send: async () => "accepted",
  }, "Synthetic Labs");
  expect(evStatus.errors).toEqual([]);
  expect(evStatus.events).toBe(1);

  const play = readPlayMoney(root, {
    fetchedAt: "2027-04-05T15:00:00Z", account: "SYNTHETIC", accounts: 1, baseCurrency: "USD",
    netLiquidation: 100_000, totalCash: 20_000, excessLiquidity: 50_000,
    positions: [{ symbol: "FICX", secType: "STK", currency: "USD", quantity: 100, marketPrice: 60, marketValue: 6_000, avgCost: 50, unrealizedPnl: 1_000 }],
    fills: [], fx: { USD: 1 },
  }, "reading", root);
  expect(play.usedPct).toBeCloseTo(6, 5);
  expect(play.capPct).toBe(12);

  const signs = warningSigns(undefined, root);
  expect(signs.on.map(s => s.id)).toEqual(["dv-sign"]);
  const out = await outsideDates("2027-04-05", undefined, async () => [], root);
  expect(out.rows.map(r => r.id)).toEqual(["dv-out"]);
});

test("R1: stress-watch fails closed on missing or corrupt agreements.json without closing episodes, fetching, or draining queued notices", async () => {
  for (const mode of ["missing", "corrupt"] as const) {
    const root = tempDir();
    if (mode === "corrupt") writeFileSync(join(root, AGREEMENTS_FILE), "{corrupt", "utf8");

    const startedAt = Date.parse("2027-04-01T10:00:00Z");
    const now = Date.parse("2027-04-05T15:00:00Z");
    const state = initialStressState(startedAt);
    // Expiring episode (until <= now) and an already-queued notice on disk.
    state.subjects.BTC!.episode!.until = now - 60_000;
    state.subjects.BTC!.episode!.closed = false;
    state.limiter.BTC = { sent: [], queued: ["Earlier queued stress notice."], dropped: 0 };
    writeStressState(root, state);
    const beforeRaw = readFileSync(join(root, "stress-watch.json"), "utf8");

    let fetched = 0;
    let sent = 0;
    const res = await runStressWatch({
      root,
      now: () => now,
      signal,
      arm: "BTC",
      info: async () => { fetched++; return [{ universe: [] }, []]; },
      flow: async () => { fetched++; return { available: false, lastDate: null, day: null }; },
      holders: async () => { fetched++; return emptyHoldersView(); },
      vix: () => { fetched++; return { unavailable: "Synthetic" }; },
      history: () => { fetched++; return []; },
      stockBars: async () => { fetched++; return undefined; },
      monthBars: async () => { fetched++; return undefined; },
      spark: async () => { fetched++; return undefined; },
      fundQuote: async () => { fetched++; return undefined; },
      halts: async () => { fetched++; return []; },
      company: async () => { fetched++; return undefined; },
      filings: async () => { fetched++; return []; },
      breadth: () => { fetched++; return { status: null, episodes: [] }; },
      oldCoins: () => { fetched++; return { lastHeight: null, lastSuccessAt: null }; },
      keyRecoveryTalk: () => { fetched++; return { count: 0, newest: null }; },
      lead: async () => { sent++; return "accepted"; },
    });

    expect(res.errors.length).toBeGreaterThan(0);
    expect(res.errors.some(e => e.includes(AGREEMENTS_FILE))).toBe(true);
    expect(res.wouldSend).toEqual([]);
    expect(res.lines).toEqual([]);
    expect(res.quiet).toEqual([]);
    expect(res.delivery).toBeUndefined();
    expect(fetched).toBe(0);
    expect(sent).toBe(0);
    // On-disk state, expiring episode and undelivered queue remain completely untouched.
    expect(readFileSync(join(root, "stress-watch.json"), "utf8")).toBe(beforeRaw);
  }
});

test("whats_new returns full weekly page text (even under compaction), stateProjection, and no legacy book/now keys", async () => {
  const root = tempDir();
  seedStore(root);
  writePoisonedBook(root);
  const finalPath = join(root, "final.md");
  const weeklyBody = [
    "### Result", "Synthetic weekly return +2.1%.",
    "### Stance", "Hold selective exposure.",
    "### Big bets", "FICX core holding.",
    "### Swaps", "No swaps this week.",
    "### Decisions for you", "1. Confirm quarterly cap? Yes.",
  ].join("\n");
  writeFileSync(finalPath, `---\ntitle: "Angles 2027-04-05T06-00"\n---\n${weeklyBody}\n`, "utf8");
  expect(installWeeklyPage(root, { runId: "2027-04-05T06-00", date: "2027-04-05", final: finalPath })).toEqual({ path: join(root, "weekly", "latest.md") });

  // Seed enough notes to make compaction work hard while weekly text stays intact.
  mkdirSync(join(root, "notes"), { recursive: true });
  for (let i = 0; i < 15; i++) {
    writeFileSync(join(root, "notes", `2027-03-${String(10 + i).padStart(2, "0")}-10-00--bg-${i}.md`),
      `---\ntitle: "Background note ${i}"\ncreatedAt: 2027-03-${String(10 + i).padStart(2, "0")}T10:00:00Z\nsource: background\njob: research\nbookImpact: none\n---\n${"Filler research text. ".repeat(120)}\n`, "utf8");
  }
  writeFileSync(join(root, "owner.md"), "Synthetic owner context.\n", "utf8");

  const proc = Bun.spawnSync([process.execPath, "-e", `
    process.env.DESK_DATA_DIR = ${JSON.stringify(root)};
    process.env.DESK_ENV_FILE = ${JSON.stringify(join(root, "absent.env"))};
    const { withCachedData } = await import("./src/data/access");
    const { whatsNew } = await import("./src/tools/whats-new");
    const compact = await withCachedData(() => whatsNew({ peek: true }));
    const full = await withCachedData(() => whatsNew({ peek: true, detail: true }));
    console.log(JSON.stringify({
      hasBook: "book" in compact || "book" in full,
      hasNow: "now" in compact || "now" in full,
      compactWeekly: compact.weekly,
      fullWeekly: full.weekly,
      hasProjection: Boolean(compact.stateProjection),
    }));
  `], { cwd: REPO });
  expect(proc.exitCode).toBe(0);
  const out = JSON.parse(proc.stdout.toString());
  expect(out.hasBook).toBe(false);
  expect(out.hasNow).toBe(false);
  expect(out.hasProjection).toBe(true);
  expect(out.compactWeekly?.date).toBe("2027-04-05");
  expect(out.compactWeekly?.text).toContain("Synthetic weekly return +2.1%.");
  expect(out.compactWeekly?.text).toContain("Confirm quarterly cap? Yes.");
  expect(out.fullWeekly?.text).toBe(out.compactWeekly?.text);
});

test("watchers and core tools no longer import src/book or src/now-page", () => {
  const files = [
    "src/store-readers.ts",
    "src/level-watch.ts",
    "scripts/level-watch.ts",
    "src/event-watch.ts",
    "scripts/event-watch.ts",
    "src/stress-watch.ts",
    "src/play-money.ts",
    "src/play-money-watch.ts",
    "src/tools/account.ts",
    "src/tools/symbol.ts",
    "src/tools/whats-new.ts",
  ];
  for (const rel of files) {
    const src = readFileSync(join(REPO, rel), "utf8");
    expect(src, `${rel} should not import src/book`).not.toMatch(/['"](\.\.?\/)+(src\/)?book['"]/);
    expect(src, `${rel} should not import src/now-page`).not.toMatch(/['"](\.\.?\/)+(src\/)?now-page['"]/);
  }
});
