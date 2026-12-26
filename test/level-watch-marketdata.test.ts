import { config } from "../src/config";
import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agreementLevelId, emptyAgreementsStore, initAgreements, writeAgreements } from "../src/agreements";
import { datePreviousClose, newLevelState, readLevelState, runLevelPoll, saveLevelJson, usLevelSymbol, yahooDailyCloses } from "../src/level-watch";

const at = Date.parse("2026-10-22T15:00:00Z"), signal = () => new AbortController().signal;
async function fixture(work: (root: string) => unknown, symbols = ["FICX"]) {
  const root = mkdtempSync(join(tmpdir(), "desk-paid-levels-"));
  initAgreements(root, {
    ...emptyAgreementsStore("2026-10-22T12:00:00Z"),
    levels: symbols.map((symbol, i) => ({ id: `lvl-${i}-${symbol}`, tag: "owner" as const, kind: "alert" as const, symbol, op: "below" as const, level: 100, basis: "touch" as const, note: "Test line" })),
  }, { actor: "test", source: "test", ownerWords: "Init test levels", now: "2026-10-22T12:00:00Z" });
  try { await work(root); } finally { rmSync(root, { recursive: true, force: true }); }
}
const send = async () => "accepted" as const;

test("US symbol form distinguishes shares/classes from foreign listings, futures, crypto, indexes and options", () => {
  for (const s of ["FICTA", "FICTB", "FICY", "FICTC", "FICTD", "FICX", "FICTE", "QQQ", "FICTF", "FICTG", "FICZ.B", "FICZ-B"]) expect(usLevelSymbol(s)).toBe(true);
  for (const s of ["NQ=F", "BTC-USD", "ZZZB.DE", "FICTH.L", "FICTJ.PA", "^VIX", "FICX261120C00100000"]) expect(usLevelSymbol(s)).toBe(false);
});

test("one injected batch prices US shares; Yahoo still handles futures, crypto and foreign listings", () => fixture(async (root) => {
  const paid: string[][] = [], yahoo: string[] = [];
  const status = await runLevelPoll({ root, now: at, clock: () => at, signal: signal(), budget: () => ({ usedLast24h: 0, budget: 9000 }),
    marketDataPrices: async symbols => { paid.push(symbols); return { FICX: { price: 110, at: at - 12000, previous: 108 }, QQQ: { price: 120, at: at - 23000 } }; },
    quote: async symbol => { yahoo.push(symbol); return { price: 110, at: at - 30000 }; }, send });
  expect(paid).toEqual([["FICX", "QQQ"]]); expect(yahoo).toEqual(["NQ=F", "BTC-USD", "ZZZB.DE"]);
  expect(status.coverage.find(c => c.symbol === "FICX")).toMatchObject({ source: "marketdata", at: new Date(at - 12000).toISOString(), ageMs: 12000, state: "current" });
  expect(readLevelState(root).observations!.FICX).toEqual({ price: 110, at: at - 12000, source: "marketdata", previousClose: 108, previousCloseDate: "2026-10-21" });
  expect(readLevelState(root).observations!["BTC-USD"]!.source).toBe("yahoo");
}, ["FICX", "QQQ", "NQ=F", "BTC-USD", "ZZZB.DE"]));

for (const now of ["2026-10-22T13:29:59Z", "2026-10-22T20:00:00Z", "2026-10-24T15:00:00Z", "2026-11-26T15:00:00Z", "2026-11-27T18:00:00Z", "2026-11-02T14:29:59Z"]) {
  test(`Yahoo routing outside the regular trading session at ${now}`, () => fixture(async (root) => {
    let paid = 0, yahoo = 0; const clock = () => Date.parse(now);
    await runLevelPoll({ root, now: clock(), clock, signal: signal(),
      marketDataPrices: async () => { paid++; return {}; }, quote: async () => { yahoo++; return { price: 110, at: clock() }; }, send });
    expect(paid).toBe(0); expect(yahoo).toBe(1);
  }));
}
for (const now of ["2026-10-22T13:30:00Z", "2026-10-26T13:30:00Z", "2026-11-02T14:30:00Z", "2026-11-27T17:59:59Z"]) {
  test(`paid routing follows session open, DST and early close at ${now}`, () => fixture(async (root) => {
    let paid = 0; const clock = () => Date.parse(now);
    await runLevelPoll({ root, now: clock(), clock, signal: signal(), budget: () => ({ usedLast24h: 0, budget: 9000 }),
      marketDataPrices: async () => { paid++; return { FICX: { price: 110, at: clock() } }; }, quote: async () => { throw new Error("Unexpected Yahoo"); }, send });
    expect(paid).toBe(1);
  }));
}

test("within 1500 credits of cap, restart reuses native observations at five minutes and fetches at ten", () => fixture(async (root) => {
  let now = at, used = 7499, paid = 0, yahoo = 0;
  const poll = () => runLevelPoll({ root, now, clock: () => now, signal: signal(), budget: () => ({ usedLast24h: used, budget: 9000 }),
    marketDataPrices: async () => { paid++; return { FICX: { price: 110, at: now - 2000, previous: 108 } }; },
    quote: async () => { yahoo++; return undefined; }, send });
  await poll(); now += 300000; await poll(); expect(paid).toBe(2);
  used = 7500; now += 300000; const reused = await poll();
  expect(paid).toBe(2); expect(yahoo).toBe(0);
  expect(reused.coverage[0]).toMatchObject({ source: "marketdata", reused: true, ageMs: 302000, state: "missing_coverage" });
  expect(readLevelState(root).observations!.FICX!.at).toBe(at + 300000 - 2000);
  now += 300000; const refreshed = await poll(); expect(paid).toBe(3); expect(refreshed.coverage[0]!.state).toBe("current");
  used = 7499; now += 300000; await poll(); expect(paid).toBe(4);
}));

test("failed/refused or partial paid batches fall back to Yahoo per missing symbol", () => fixture(async (root) => {
  for (const failure of [true, false]) {
    const yahoo: string[] = [];
    const status = await runLevelPoll({ root, now: at, signal: signal(), budget: () => ({ usedLast24h: 0, budget: 9000 }),
      marketDataPrices: async () => { if (failure) throw new Error("Refused"); return { FICX: { price: 110, at } }; },
      quote: async symbol => { yahoo.push(symbol); return { price: 120, at }; }, send });
    expect(yahoo).toEqual(failure ? ["FICX", "QQQ"] : ["QQQ"]);
    expect(status.coverage.find(c => c.symbol === "QQQ")!.source).toBe("yahoo");
  }
}, ["FICX", "QQQ"]));

test("delayed paid observations retain their age and cannot trigger or claim current coverage", () => fixture(async (root) => {
  let sent = 0;
  const status = await runLevelPoll({ root, now: at, signal: signal(), budget: () => ({ usedLast24h: 0, budget: 9000 }),
    marketDataPrices: async () => ({ FICX: { price: 90, at: at - 900000 } }), quote: async () => { throw new Error("Unexpected Yahoo"); },
    send: async () => { sent++; return "accepted"; } });
  expect(status.coverage[0]).toMatchObject({ source: "marketdata", ageMs: 900000, state: "missing_coverage", reason: "fresh_observation_unavailable" });
  expect(readLevelState(root).observations!.FICX!.at).toBe(at - 900000); expect(sent).toBe(0);
}));

test("dry run fetches and evaluates but neither changes existing state/status nor dispatches notices", () => fixture(async (root) => {
  saveLevelJson(root, "level-watch-state.json", newLevelState());
  const before = readFileSync(join(root, "level-watch-state.json"), "utf8"); let sent = 0;
  const status = await runLevelPoll({ root, now: at, signal: signal(), dryRun: true, budget: () => ({ usedLast24h: 0, budget: 9000 }),
    marketDataPrices: async () => ({ FICX: { price: 90, at } }), quote: async () => undefined, send: async () => { sent++; return "accepted"; } });
  expect(status.coverage[0]!.source).toBe("marketdata"); expect(sent).toBe(0);
  expect(readFileSync(join(root, "level-watch-state.json"), "utf8")).toBe(before); expect(existsSync(join(root, "level-watch-status.json"))).toBe(false);
}));

test("bulk client uses one live midpoint request, reserves every symbol and preserves budget and reserve floor", () => {
  const root = mkdtempSync(join(tmpdir(), "desk-level-client-"));
  try {
    const child = Bun.spawnSync([process.execPath, "test/fixtures/level-watch-marketdata-probe.ts"], { cwd: join(import.meta.dir, ".."),
      env: { TMPDIR: process.env.TMPDIR!, DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!, PATH: process.env.PATH!, HOME: root, DESK_DATA_DIR: join(root, "desk"), OML_DIR: join(root, "legacy"), DESK_ENV_FILE: join(root, "absent.env"), MARKETDATA_API_TOKEN: "synthetic-test-credential" }, stdout: "pipe", stderr: "pipe" });
    expect(child.stderr.toString()).toBe(""); expect(child.exitCode).toBe(0); expect(child.stdout.toString().trim()).toBe("bulk client checks passed");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("paid crossings keep touch/percentage rules and regular-close confirmation on Yahoo", async () => {
  for (const basis of ["touch", "close"] as const) await fixture(async (root) => {
    writeAgreements(root, s => ({
      ...s,
      levels: s.levels.map(l => {
        const next = { ...l, op: "dropPct" as const, level: 3, basis };
        return { ...next, id: agreementLevelId(next) };
      }),
    }), { expectedRevision: 1, actor: "test", op: "replace", id: "levels", ownerWords: "Switch to dropPct", source: "test", now: "2026-10-22T12:01:00Z" });
    let now = at, paid = 0; const sent: string[] = [];
    const poll = () => runLevelPoll({ root, now, clock: () => now, signal: signal(), budget: () => ({ usedLast24h: 0, budget: 9000 }),
      marketDataPrices: async () => { paid++; return { FICX: { price: 96, at: now, previous: 100 } }; },
      quote: async () => ({ price: 96, at: -1, previous: 100, close: { price: 96, at: Date.parse("2026-10-22T20:00:00Z"), day: "2026-10-22", previous: 100 } }),
      send: async (_channel, notice) => { sent.push(notice.kind); return "accepted"; } });
    expect((await poll()).coverage[0]!.state).toBe("current"); await poll();
    expect(sent).toEqual(basis === "touch" ? ["touch", "touch"] : ["warning", "warning"]);
    if (basis === "close") {
      now = Date.parse("2026-10-22T20:05:00Z"); await poll(); await poll();
      expect(sent).toEqual(["warning", "warning", "confirmed"]); expect(paid).toBe(2);
      expect(readLevelState(root).observations!.FICX!.source).toBe("yahoo");
    }
  });
});

test("a Yahoo previous close one session behind the saved closes gives way to the newest saved close", async () => {
  const child = Bun.spawn([process.execPath, "run", "test/fixtures/level-previous-close-probe.ts"], { stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  expect(stderr).toBe(""); expect(code).toBe(0);
  const out = JSON.parse(stdout);
  expect(out.observation).toMatchObject({ price: 623, source: "yahoo", previousClose: 638, previousCloseDate: "2026-11-24" });
});

test("observed symbols without a Book level are quoted and saved but never alarm or count as coverage", () => fixture(async (root) => {
  const paid: string[][] = [], yahoo: string[] = [];
  let sent = 0;
  const status = await runLevelPoll({ root, now: at, clock: () => at, signal: signal(), budget: () => ({ usedLast24h: 0, budget: 9000 }),
    observed: ["ZZIX", "ZZC-USD"],
    marketDataPrices: async symbols => { paid.push(symbols); return { FICX: { price: 110, at: at - 12000 }, ZZIX: { price: 50, at: at - 9000, previous: 49 } }; },
    quote: async symbol => { yahoo.push(symbol); return { price: 90, at: at - 30000, previous: 100 }; }, send: async () => { sent++; return "accepted"; } });
  expect(paid).toEqual([["FICX", "ZZIX"]]); expect(yahoo).toEqual(["ZZC-USD"]);
  expect(status.coverage.map(c => c.symbol)).toEqual(["FICX"]); expect(status.levels).toBe(1);
  const saved = readLevelState(root).observations!;
  expect(saved.ZZIX).toMatchObject({ price: 50, source: "marketdata", previousClose: 49 });
  expect(saved["ZZC-USD"]).toMatchObject({ price: 90, source: "yahoo", previousClose: 100 });
  expect(sent).toBe(0); expect(Object.keys(readLevelState(root).levels)).toHaveLength(1);
}));

const dailyCloses = [{ date: "2026-10-20", close: 98 }, { date: "2026-10-21", close: 100.03 }, { date: "2026-10-22", close: 91 }];
test("an around-the-clock previous close is dated only by the venue's newest daily close before the quote's own day", () => {
  const morning = Date.parse("2026-10-22T02:00:00Z");
  expect(datePreviousClose(100, morning, { timeZone: "UTC", closes: dailyCloses })).toBe("2026-10-21");
  // Still the 21st in New York: the 20th is the newest close before it, and 100 does not match it.
  expect(datePreviousClose(100, morning, { timeZone: "America/New_York", closes: dailyCloses })).toBeUndefined();
  expect(datePreviousClose(98, morning, { timeZone: "America/New_York", closes: dailyCloses })).toBe("2026-10-20");
  // An older close that matches is not the newest one: no date rather than a guessed session.
  expect(datePreviousClose(98, morning, { timeZone: "UTC", closes: dailyCloses })).toBeUndefined();
  expect(datePreviousClose(100, morning, { timeZone: "Not/AZone", closes: dailyCloses })).toBeUndefined();
  const payload = (symbol: string, timeZone: unknown) => ({ chart: { result: [{ meta: { symbol, exchangeTimezoneName: timeZone },
    timestamp: [Date.parse("2026-10-21T04:00:00Z") / 1000, Date.parse("2026-10-22T04:00:00Z") / 1000, Date.parse("2026-10-20T04:00:00Z") / 1000],
    indicators: { quote: [{ close: [100.03, null, 98] }] } }] } });
  expect(yahooDailyCloses(payload("ZZF=F", "America/New_York"), "ZZF=F")).toEqual({ timeZone: "America/New_York", closes: dailyCloses.slice(0, 2) });
  for (const [p, s] of [[payload("ZZF=F", "America/New_York"), "ZZG=F"], [payload("ZZF=F", undefined), "ZZF=F"], [payload("ZZF=F", "Not/AZone"), "ZZF=F"]] as const)
    expect(yahooDailyCloses(p, s)).toBeUndefined();
});

test("the poll saves a previous close date for around-the-clock symbols only when their daily closes confirm it", () => fixture(async (root) => {
  const asked: string[] = [];
  await runLevelPoll({ root, now: at, clock: () => at, signal: signal(), budget: () => ({ usedLast24h: 0, budget: 9000 }), observed: ["ZZC-USD", "ZZF=F"],
    marketDataPrices: async () => ({ FICX: { price: 110, at: at - 12000, previous: 108 } }),
    quote: async symbol => ({ price: 90, at: at - 30000, previous: symbol === "ZZC-USD" ? 100 : 98 }),
    daily: async symbol => { asked.push(symbol); return { timeZone: symbol === "ZZC-USD" ? "UTC" : "America/New_York", closes: dailyCloses }; }, send });
  const saved = readLevelState(root).observations!;
  expect(asked).toEqual(["ZZC-USD", "ZZF=F"]);
  expect(saved["ZZC-USD"]).toMatchObject({ previousClose: 100, previousCloseDate: "2026-10-21" });
  expect(saved["ZZF=F"]!.previousClose).toBe(98); expect(saved["ZZF=F"]!.previousCloseDate).toBeUndefined();
  expect(saved.FICX).toMatchObject({ previousClose: 108, previousCloseDate: "2026-10-21" });
}));

test("a paid polling pause never revives a disabled or unidentified fallback price", () => fixture(async root => {
  const cfg = config(), old = cfg.ownTermsSources;
  const state = newLevelState();
  state.marketDataPollAt = at - 120000;
  const recent = { price: 90, at: at - 120000 };
  state.observations = { FICX: { ...recent, source: "yahoo" }, FICY: recent, FICZ: { ...recent, source: "marketdata" } };
  saveLevelJson(root, "level-watch-state.json", state);
  const original = readFileSync(join(root, "level-watch-state.json"), "utf8");
  let paid = 0, yahoo = 0, sent = 0;
  const run = () => runLevelPoll({ root, now: at, clock: () => at, signal: signal(), dryRun: true,
    budget: () => ({ usedLast24h: 7500, budget: 9000 }),
    marketDataPrices: async () => { paid++; return {}; }, quote: async () => { yahoo++; return undefined; },
    send: async () => { sent++; return "accepted"; } });
  try {
    cfg.ownTermsSources = [];
    const off = await run();
    expect(off.coverage.filter(c => c.state === "current").map(c => c.symbol)).toEqual(["FICZ"]);
    expect(off.coverage.filter(c => c.state === "missing_coverage").map(c => c.symbol).sort()).toEqual(["FICX", "FICY"]);
    expect(off.evaluatedState?.notices.some(n => n.symbol === "FICX" || n.symbol === "FICY")).toBe(false);
    cfg.ownTermsSources = ["yahoo"];
    const on = await run();
    expect(on.coverage.filter(c => c.state === "current")).toHaveLength(3);
    expect([paid, yahoo, sent]).toEqual([0, 0, 0]);
    expect(readFileSync(join(root, "level-watch-state.json"), "utf8")).toBe(original);
  } finally { cfg.ownTermsSources = old; }
}, ["FICX", "FICY", "FICZ"]));
