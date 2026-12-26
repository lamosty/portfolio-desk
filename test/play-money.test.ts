import { useTimeZone } from "./fixtures/time-zone";
useTimeZone("Europe/Berlin");
import { expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BookLabel } from "../src/agreement-types";
import { emptyAgreementsStore, initAgreements, writeAgreements, readAgreements } from "../src/agreements";
import { playMoney, playMoneyText } from "../src/play-money";
import { playBuyFills, readPlayMoneyState, runPlayMoneyPoll, type PlayPollOptions } from "../src/play-money-watch";
import type { LivePosition, LiveSnapshot } from "../src/data/ibkr";
import { composeWatchers, type WatchContext, type WatchSources } from "../src/web/watchers";
// @ts-expect-error No-build renderer.
const { watchingView } = await import("../web/js/site-view.js");
// @ts-expect-error No-build renderer.
const { renderFirstPage } = await import("../web/js/first.js");

const date = "2026-10-23T15:00:00.000Z", now = Date.parse(date), signal = new AbortController().signal;
const labels: BookLabel[] = [{ symbol: "AAA", label: "trade", call: "Trade." }, { symbol: "BBB", label: "core", call: "Hold." }];
const pots = [{ pot: "play" as const, capPct: 12, moveAbovePct: 20 }];
const position = (symbol: string, marketValue: number, extra: Partial<LivePosition> = {}): LivePosition => ({ symbol, secType: "STK", currency: "EUR", quantity: 10, marketPrice: marketValue / 10, marketValue, avgCost: 1, unrealizedPnl: 0, ...extra });
const option = (underlying: string, right: string, quantity: number, value: number) => position(`${underlying} 261218${right}00010000`, value,
  { secType: "OPT", quantity, option: { underlying, right, strike: 10, multiplier: 100, expiry: "20261218" } });
const snapshot = (value: number, at = date, extra: Partial<LiveSnapshot> = {}): LiveSnapshot => ({ fetchedAt: at, accounts: 1, baseCurrency: "EUR", netLiquidation: 10000,
  totalCash: 5000, fx: { USD: 0.5 }, positions: [position("AAA", value)], fills: [], ...extra });
function seedPlay(root: string, opts: { labels?: BookLabel[]; pots?: typeof pots; corrupt?: boolean } = {}) {
  const lbls = opts.labels ?? labels, ps = opts.pots ?? pots;
  const cur = readAgreements(root);
  if (cur.ok) {
    writeAgreements(root, s => ({
      ...s,
      labels: lbls.map(l => ({ ...l, tag: "owner" as const })),
      pots: ps.map(p => ({ ...p, tag: "owner" as const })),
    }), { expectedRevision: cur.data.revision, actor: "test", op: "replace", id: "play-seed", ownerWords: "Synthetic play update.", source: "synthetic", now: date });
  } else {
    initAgreements(root, {
      ...emptyAgreementsStore(date),
      labels: lbls.map(l => ({ ...l, tag: "owner" as const })),
      pots: ps.map(p => ({ ...p, tag: "owner" as const })),
    }, { actor: "test", source: "synthetic", ownerWords: "Synthetic play init.", now: date });
  }
  if (opts.corrupt) writeFileSync(join(root, "agreements.json"), "{not json");
}
async function fixture(fn: (root: string) => Promise<void> | void) { const root = mkdtempSync(join(tmpdir(), "desk-play-")); try { seedPlay(root); await fn(root); } finally { rmSync(root, { recursive: true, force: true }); } }
const poll = (root: string, s: LiveSnapshot, send: PlayPollOptions["send"], extra: Partial<PlayPollOptions> = {}) => runPlayMoneyPoll({ root, now: Date.parse(s.fetchedAt), signal, snapshot: s, send, ...extra });
const gauge = (s: LiveSnapshot) => playMoney(s, { labels }, { pots });

test("trade shares, all long options and only trade sold-put commitments count with account FX", () => {
  const s = snapshot(0, date, { positions: [position("AAA", 900), position("BBB", 4000), option("BBB", "C", 1, 100), option("BBB", "P", 1, 100),
    option("AAA", "P", -1, -20), option("BBB", "P", -1, -20), option("CCC", "P", -1, -20), option("AAA", "C", -1, -20), position("DDD", 200), position("DUST", 0),
    position("AAA", 200, { currency: "USD" })] });
  const p = gauge(s);
  expect(p.usedPct).toBe(22); // 900 + 100 + 100 + 1000 commitment + 100 converted.
  expect(p.status).toBe("past move line"); expect(p.roomPct).toBe(-10);
  expect(p.counted.map(x => x.reason)).toEqual(["trade market value", "long option market value", "long option market value", "sold put cash commitment", "trade market value"]);
  expect(p.notCounted.find(x => x.underlying === "CCC")?.reason).toBe("unlabelled, not counted");
  expect(p.notCounted.some(x => x.reason === "not counted: AAA call")).toBe(true);
  expect(p.unlabelled.map(x => x.symbol)).toEqual(["DDD"]);
  expect(JSON.stringify(p)).not.toContain("DUST");
});

test("labels and cap are required, bad fences or missing FX cannot silently undercount", () => {
  expect(playMoney(snapshot(500), { labels: [] }, { pots }).reason).toBe("no labels in the Book");
  expect(playMoney(snapshot(500), { labels }, { pots: [] }).reason).toBe("no play-money cap in the Book");
  expect(playMoney(snapshot(500), { labels, errors: ["broken"] }, { pots }).usedPct).toBeNull();
  expect(gauge(snapshot(500, date, { fx: {}, positions: [position("AAA", 500, { currency: "USD" })] })).usedPct).toBeNull();
  expect(gauge(snapshot(500, date, { netLiquidationAvailable: false })).usedPct).toBeNull();
  expect(gauge(snapshot(1000)).status).toBe("within"); expect(gauge(snapshot(1500)).status).toBe("over cap");
  expect(playMoneyText(gauge(snapshot(520)))).toBe("Play money: 5.2% of 12%; 6.8 percentage points room; 20% line; within.");
});

test("resting orders warn once by accepted content key, changed orders warn again", () => fixture(async root => {
  const sends: string[] = [];
  const send: PlayPollOptions["send"] = async (_c, n) => {
    expect(JSON.parse(readFileSync(join(root, "play-money-watch-state.json"), "utf8")).attempts.at(-1).outcome).toBe("sending");
    sends.push(n.text); return "accepted";
  };
  const orders = (limit = 10) => ({ coverage: "complete" as const, asOf: date, orders: [{ symbol: "AAA", secType: "STK", currency: "EUR", exchange: "SMART", side: "BUY", quantity: 20,
    orderType: "LMT", limit, stop: null, timeInForce: "GTC", goodTill: null, status: "Submitted", filledQuantity: 0 }] });
  await poll(root, snapshot(1110, date, { restingOrders: orders() }), send);
  await poll(root, snapshot(1110, "2026-10-23T15:05:00.000Z", { restingOrders: orders() }), send);
  expect(sends).toEqual(["Play money would be 13.1% of your 12% after the AAA order (now 11.1%)."]);
  await poll(root, snapshot(1110, "2026-10-23T15:10:00.000Z", { restingOrders: orders(11) }), send);
  expect(sends).toHaveLength(2); expect(lstatSync(join(root, "play-money-watch-state.json")).mode & 0o777).toBe(0o600);
}));

test("opening fills above the cap warn once per execution and short-option covers do not count", () => fixture(async root => {
  let sends = 0;
  const send: PlayPollOptions["send"] = async (_c, n) => { expect(n.text).toContain("after today's AAA buy"); sends++; return "accepted"; };
  const fill = { execId: "fake-exec-1", time: "20261023-14:59:00", symbol: "AAA", underlying: "AAA", secType: "STK", side: "BOT", quantity: 2, price: 100, currency: "EUR" };
  const s = snapshot(1300, date, { fills: [fill] });
  await poll(root, s, send); await poll(root, { ...s, fetchedAt: "2026-10-23T15:05:00.000Z" }, send);
  expect(sends).toBe(1);
  const short = option("AAA", "P", -1, -20);
  expect(playBuyFills(snapshot(0, date, { positions: [short], fills: [{ ...fill, symbol: short.symbol, secType: "OPT", quantity: 1 }] }), readBookLabelsForTest(), "2026-10-23")).toEqual([]);
}));

test("a resting buy through a short put releases commitment before adding the long premium", () => fixture(async root => {
  const put = option("AAA", "P", -1, -20); put.option!.strike = 5;
  const order = { symbol: put.symbol, secType: "OPT", currency: "EUR", exchange: "SMART", side: "BUY", quantity: 2,
    orderType: "LMT", limit: 1, stop: null, timeInForce: "GTC", goodTill: null, status: "Submitted", filledQuantity: 0, option: { ...put.option! } };
  const orders = { coverage: "complete" as const, asOf: date, orders: [order] };
  const s = snapshot(0, date, { positions: [position("AAA", 450), put], restingOrders: orders });
  expect(gauge(s).usedPct).toBe(9.5);
  let sends = 0, send: PlayPollOptions["send"] = async () => { sends++; return "accepted"; };
  await poll(root, s, send); expect(sends).toBe(0); // 450 shares + 100 long premium = 5.5%.
  await poll(root, { ...s, fetchedAt: "2026-10-23T15:05:00.000Z", restingOrders: { ...orders, orders: [{ ...order, quantity: 1 }] } }, send);
  expect(sends).toBe(0); // Close only, no opening buy.
  const texts: string[] = [];
  await poll(root, { ...s, fetchedAt: "2026-10-23T15:10:00.000Z", restingOrders: { ...orders, orders: [{ ...order, quantity: 9 }] } }, async (_c, n) => { texts.push(n.text); return "accepted"; });
  expect(texts).toEqual(["Play money would be 12.5% of your 12% after the AAA order (now 9.5%)."]);
}));
function readBookLabelsForTest() { return labels.map(l => ({ ...l, sources: ["portfolio.md"] })); }

test("gains alert once per episode, remains disarmed at the cap, rearms strictly below it", () => fixture(async root => {
  const sends: string[] = [], send: PlayPollOptions["send"] = async (_c, n) => { sends.push(n.text); return "accepted"; };
  for (const [minute, value] of [[0, 2080], [5, 2120], [10, 1200], [15, 2080], [20, 1190], [25, 2080]] as const) await poll(root, snapshot(value, new Date(now + minute * 60000).toISOString()), send);
  expect(sends).toHaveLength(2); expect(sends[0]).toBe("Play money is 20.8% of your 12% after gains: the part above 12% moves to the funds at Sunday's review.");
}));

test("a new opening buy behind a high reading never gets a gains message", () => fixture(async root => {
  const texts: string[] = [], send: PlayPollOptions["send"] = async (_c, n) => { texts.push(n.text); return "accepted"; };
  const s = snapshot(2120, date, { fills: [{ execId: "new-buy", symbol: "AAA", underlying: "AAA", secType: "STK", time: "20261023-14:59:00", side: "BOT", quantity: 2, price: 100, currency: "EUR" }] });
  await poll(root, s, send); await poll(root, { ...s, fetchedAt: "2026-10-23T15:05:00.000Z", fills: [] }, send);
  expect(texts).toHaveLength(1); expect(texts[0]).toContain("buy");
}));

test("a new sold trade put or unclassifiable relevant fill cannot be called gains", () => fixture(async root => {
  let sends = 0, send: PlayPollOptions["send"] = async () => { sends++; return "accepted"; };
  const put = option("AAA", "P", -3, -60);
  await poll(root, snapshot(0, date, { positions: [put], fills: [{ execId: "put-open", symbol: put.symbol, underlying: "AAA", secType: "OPT", time: "20261023-14:59:00", side: "SLD", quantity: 3, price: 1, currency: "EUR" }] }), send);
  expect(sends).toBe(0); expect(readPlayMoneyState(root).episodes).toHaveLength(1);
  await poll(root, snapshot(900, "2026-10-23T15:05:00.000Z"), send);
  await poll(root, snapshot(2080, "2026-10-23T15:10:00.000Z", { fills: [{ execId: "unknown-contract", symbol: "UNRESOLVED", underlying: "AAA", secType: "OPT", time: "20261023-15:09:00", side: "BOT", quantity: 1, price: 1, currency: "EUR" }] }), send);
  expect(sends).toBe(0);
}));

test("a below-cap buy already observed does not hide a later gains crossing", () => fixture(async root => {
  const texts: string[] = [], send: PlayPollOptions["send"] = async (_c, n) => { texts.push(n.text); return "accepted"; };
  const fill = { execId: "earlier-buy", symbol: "AAA", underlying: "AAA", secType: "STK", time: "20261023-14:59:00", side: "BOT", quantity: 1, price: 50, currency: "EUR" };
  await poll(root, snapshot(900, date, { fills: [fill] }), send);
  await poll(root, snapshot(2080, "2026-10-23T15:05:00.000Z", { fills: [fill] }), send);
  expect(texts).toHaveLength(1); expect(texts[0]).toContain("after gains");
}));

test("fill readings include intervening sells and detect a late-arriving execution once", () => fixture(async root => {
  const texts: string[] = [], send: PlayPollOptions["send"] = async (_c, n) => { texts.push(n.text); return "accepted"; };
  await poll(root, snapshot(900), send);
  const buy = { execId: "late-buy", symbol: "AAA", underlying: "AAA", secType: "STK", time: "20261023-14:59:00", side: "BOT", quantity: 4, price: 100, currency: "EUR" };
  const sale = { ...buy, execId: "later-sale", time: "20261023-15:02:00", side: "SLD", quantity: 2 };
  const s = snapshot(1100, "2026-10-23T15:05:00.000Z", { positions: [position("AAA", 1100, { quantity: 11 })], fills: [buy, sale] });
  await poll(root, s, send); await poll(root, { ...s, fetchedAt: "2026-10-23T15:10:00.000Z" }, send);
  expect(texts).toEqual(["Play money is 13% of your 12% after today's AAA buy."]);
}));

test("retained gains evidence cannot rearm without an actual below-cap observation", () => fixture(async root => {
  let sends = 0, send: PlayPollOptions["send"] = async () => { sends++; return "accepted"; };
  await poll(root, snapshot(2080), send);
  const file = join(root, "play-money-watch-state.json"), valid = readPlayMoneyState(root);
  for (const corrupt of [{ ...valid, episodes: [] }, { ...valid, episodes: [{ ...valid.episodes[0]!, rearmed: { at: "2026-10-23T15:01:00.000Z", usedPct: 14, capPct: 12 } }], asOf: "2026-10-23T15:01:00.000Z", usedPct: 14 }, { ...valid, gainsArmed: true, highEpisode: null }]) {
    const body = JSON.stringify(corrupt); writeFileSync(file, body);
    expect((await poll(root, snapshot(2080, "2026-10-23T15:05:00.000Z"), send)).error).toContain("retained state");
    expect(readFileSync(file, "utf8")).toBe(body);
  }
  expect(sends).toBe(1);
}));

test("uncertain and interrupted sends never replay; corrupt and dangling state never sends", () => fixture(async root => {
  let sends = 0, send: PlayPollOptions["send"] = async () => { sends++; throw new Error("Unknown receipt"); };
  await poll(root, snapshot(2080), send);
  const file = join(root, "play-money-watch-state.json"), s = readPlayMoneyState(root); s.attempts[0]!.outcome = "sending"; writeFileSync(file, JSON.stringify(s));
  expect((await poll(root, snapshot(2080, "2026-10-23T15:05:00.000Z"), send)).error).toContain("not be retried");
  expect(readPlayMoneyState(root).attempts[0]!.outcome).toBe("uncertain"); expect(sends).toBe(1);
  for (const body of ["{ broken", JSON.stringify({ ...s, gainsArmed: true })]) {
    writeFileSync(file, body); expect((await poll(root, snapshot(2080), send)).error).toContain("retained state"); expect(readFileSync(file, "utf8")).toBe(body);
  }
  rmSync(file); symlinkSync(join(root, "missing"), file);
  expect((await poll(root, snapshot(2080), send)).error).toContain("retained state"); expect(sends).toBe(1);
}));

test("unknown readings, dry runs, stale readings and quiet mode never send", () => fixture(async root => {
  let sends = 0, send: PlayPollOptions["send"] = async () => { sends++; return "accepted"; };
  await poll(root, snapshot(2080), send, { dryRun: true }); expect(existsSync(join(root, "play-money-watch-state.json"))).toBe(false);
  await poll(root, snapshot(2080), send, { now: now + 3600000 }); expect(existsSync(join(root, "play-money-watch-state.json"))).toBe(false);
  await poll(root, snapshot(2080), send, { mode: "quiet" });
  expect(readPlayMoneyState(root).attempts[0]!.outcome).toBe("suppressed");
  const file = join(root, "play-money-watch-state.json"), before = readFileSync(file, "utf8"); seedPlay(root, { labels: [], pots });
  expect((await poll(root, snapshot(900, "2026-10-23T15:05:00.000Z"), send)).reading.reason).toBe("no labels in the Book");
  expect(readFileSync(file, "utf8")).toBe(before); expect(sends).toBe(0);
}));

test("a reading unknown because of unreadable agreements says why the warnings are off, without saving anything", () => fixture(async root => {
  let sends = 0; const send: PlayPollOptions["send"] = async () => { sends++; return "accepted"; };
  const state = join(root, "play-money-watch-state.json"), status = join(root, "play-money-watch-status.json");
  seedPlay(root, { corrupt: true });
  const unread = await poll(root, snapshot(2080), send);
  expect(unread.reading.usedPct).toBeNull();
  expect(unread.error).toBe("Play-money warnings are off: Book labels could not be read completely.");
  rmSync(join(root, "agreements.json"), { force: true }); rmSync(join(root, "agreements-history.jsonl"), { force: true });
  seedPlay(root, { labels, pots: [] });
  expect((await poll(root, snapshot(2080), send)).error).toBe("Play-money warnings are off: No play-money cap in the Book.");
  expect(existsSync(state)).toBe(false); expect(existsSync(status)).toBe(false); expect(sends).toBe(0);
}));

test("readable agreements without a known net liquidation, or outside the window, stay quiet as before", () => fixture(async root => {
  let sends = 0; const send: PlayPollOptions["send"] = async () => { sends++; return "accepted"; };
  const unknown = await poll(root, snapshot(2080, date, { netLiquidation: 0 }), send);
  expect(unknown.reading.reason).toBe("net liquidation not known");
  expect(unknown.error).toBeUndefined();
  seedPlay(root, { labels: [], pots });
  // 23:00 UTC is 01:00 in Berlin, outside the 07:00 to 23:00 window.
  expect((await poll(root, snapshot(2080), send, { now: now + 8 * 3600000 })).error).toBeUndefined();
  expect(existsSync(join(root, "play-money-watch-state.json"))).toBe(false); expect(sends).toBe(0);
}));

test("saved owner mode is inclusive through the Berlin day and expires to normal", async () => {
  for (const [mode, until, expected] of [["quiet", "2026-10-23", 0], ["quiet", "2026-10-22", 1], ["active", "2026-10-23", 1]] as const) await fixture(async root => {
    mkdirSync(join(root, "notes"));
    writeFileSync(join(root, "notes", "mode.md"), `---\ntitle: "Owner mode: ${mode} until ${until}"\ncreatedAt: 2026-10-23T14:00:00.000Z\nsource: interactive\n---\nSynthetic owner words.\n`);
    let sends = 0;
    await poll(root, snapshot(2080), async () => { sends++; return "accepted"; });
    expect(sends).toBe(expected);
  });
});

test("the watching box adds a dated pot row while existing rows remain unchanged", () => {
  const context: WatchContext = { levelStatus: { asOf: date, coverage: [] }, levelState: { notices: [] }, refresh: null, check: null, bitcoin: null, readingAt: null, temperature: null };
  const sources: WatchSources = { schedule: [{ key: "price-lines", label: "Price lines", cadence: "every 5 minutes", timing: { kind: "interval", timeZone: "Europe/Berlin", days: [1, 2, 3, 4, 5, 6, 7], start: "07:00", end: "23:01", everyMinutes: 5 } }],
    blackSwan: null, bandStatus: null, xFeed: null, broker: [], builders: null, switch2022: null, notes: [] };
  const before = composeWatchers(sources, context, now);
  const watching = composeWatchers({ ...sources, playMoney: { reading: gauge(snapshot(520)), checkedAt: date, attempts: [], error: undefined } }, context, now);
  expect(watching.rows[0]).toEqual(before.rows[0]);
  expect(String(watchingView(watching))).toContain("5.2% of 12%"); expect(watching.rows[1]!.result).toContain("Reading");
  const firstPage = String(renderFirstPage({ at: date, date: "2026-10-23", watching }, { now }));
  expect(firstPage).toContain('data-row-id="watch:play-money"'); expect(firstPage).toContain("5.2% of 12%");
  expect(watching.rows[1]).toMatchObject({ label: "Play money", state: "ok", lastAt: date });
  expect(watching.rows[1]!.result).toContain("5.2% of 12%; 6.8 percentage points room; 20% line; within.");
  const unknown = composeWatchers({ ...sources, playMoney: { reading: playMoney(snapshot(520), { labels: [] }, { pots }), checkedAt: date, attempts: [], error: undefined } }, context, now);
  expect(unknown.rows[1]).toMatchObject({ state: "unknown", reason: "no labels in the Book" });
});
