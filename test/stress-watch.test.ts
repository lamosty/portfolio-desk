import { tmpdir } from "node:os";
import "./fixtures/scoring-config";
import { expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { initialStressState, newStressEpisode, parseStressState, readStressState, writeStressState, runStressWatch,
  applyStressMinute, parseStressMeta, parseStressCandles, stressMedianHour, RENEW_STRESS_COMMAND,
  readOldCoinProgress, readKeyRecoveryTalk, newStressSubject, stressDailyDeviation, stressThresholds, stressAutoMove, stressCalm, type Candle, type StressOptions, type StressState, type StressEpisode } from "../src/stress-watch";
import { stressFlags } from "../scripts/stress-watch";
import { notifyStressLead, STRESS_HEADER } from "../src/level-notify";
import { hyperliquidMainInfo, hyperliquidStressInfo, stressIndexCoin, type StressInfoRequest } from "../src/data/hyperliquid";
import { settledUSSessionDate } from "../src/data/volume";
import { withCachedData } from "../src/data/access";
import { emptyHoldersView, btcHoldersView, emptyBtcHolders } from "../src/data/btc-holders";
import { useFictionalCoplora } from "./fixtures/coplora-settings";
import { newEquityMemory } from "../src/stress-equity";
import { keyRecoveryArming } from "../src/key-recovery-watch";
import type { BookStress } from "../src/agreement-types";
useFictionalCoplora();
const M = 60_000, H = 60 * M, START = Date.parse("2026-12-03T10:00:00Z"), signal = () => new AbortController().signal;
const scratch = join(tmpdir(), "desk-stress2");
mkdirSync(scratch, { recursive: true });
const recorded = JSON.parse(readFileSync(join(import.meta.dir, "fixtures/stress-hyperliquid.json"), "utf8"));
const noFlow = { available: false, lastDate: null, day: null };
function candles(now: number, interval: number = M, count = 62, price = 100, volume = 1): Candle[] {
  const end = Math.floor(now / interval) * interval;
  return Array.from({ length: count }, (_, i) => { const at = end - (count - 1 - i) * interval;
    return { at, end: at + interval, open: price, close: price, high: price, low: price, volume }; });
}
function raw(rows: Candle[], interval: "1m" | "1h" | "1d", coin = "BTC") { return rows.map(c => ({ t: c.at, T: c.end - 1, s: coin, i: interval, o: String(c.open), c: String(c.close), h: String(c.high), l: String(c.low), v: String(c.volume), n: 1 })); }
function meta(price = 100, oi = 100, funding = 0.00001, coins = ["BTC"]) { return [{ universe: coins.map(name => ({ name })) }, coins.map(() => ({ markPx: String(price), openInterest: String(oi), funding: String(funding) }))]; }
function dailyBars(now: number) {
  const end = Date.parse(settledUSSessionDate(new Date(now).toISOString()) + "T12:00:00Z");
  return Array.from({ length: 61 }, (_, i) => ({ date: new Date(end - (60 - i) * 24 * H).toISOString().slice(0, 10), close: 100 * Math.exp((i % 2 ? 1 : -1) * 0.02) }));
}
function harness(initial: StressState = initialStressState(START)) {
  let state = structuredClone(initial), now = START, price = 100, oi = 100, funding = 0.00001, fail = false, calls: StressInfoRequest[] = [], sent: string[] = [], saves = 0;
  for (const subject of Object.values(state.subjects)) {
    subject.daily ??= { at: START, sigma: 2 }; subject.dailyAttemptAt ??= START;
  }
  const coinPrices = new Map<string, number>();
  const options: StressOptions = { root: "/tmp/desk-stress2/fictional", now: () => now, signal: signal(), load: () => state,
    book: () => ({ stress: [], errors: [] }), vix: () => ({ unavailable: "Synthetic missing curve" }),
    history: () => dailyBars(now),
    stockBars: async () => undefined, monthBars: async () => undefined, spark: async () => undefined, fundQuote: async () => undefined,
    halts: async () => [], company: async () => undefined, filings: async () => [], breadth: () => ({ status: null, episodes: [] }),
    save: s => { state = parseStressState(JSON.stringify(s)); saves++; }, oldCoins: () => ({ lastHeight: 123, lastSuccessAt: START - M }), flow: async () => noFlow, holders: async () => emptyHoldersView(),
    info: async body => { calls.push(body); if (fail) throw new Error("Synthetic outage");
      if (body.type === "metaAndAssetCtxs") {
        const coins = "dex" in body ? ["xyz:XYZ100", "xyz:SP500"] : [...new Set(["BTC", ...Object.values(state.subjects).filter(s => s.class === "crypto").map(s => s.symbols[0]!)])];
        return [{ universe: coins.map(name => ({ name })) }, coins.map(coin => ({ markPx: String(coinPrices.get(coin) ?? (coin === "BTC" ? price : 100)), openInterest: String(oi), funding: String(funding) }))];
      }
      const duration = body.req.interval === "1m" ? M : body.req.interval === "1h" ? H : 24 * H;
      const rows = candles(now, duration, body.req.interval === "1m" ? 62 : body.req.interval === "1h" ? 721 : 62);
      if (body.req.interval === "1d") rows.forEach((c, i) => { c.open = c.close = 100 * Math.exp((i % 2 ? 1 : -1) * 0.02); c.high = c.low = c.close; });
      return raw(rows, body.req.interval, body.req.coin); },
    lead: async text => { sent.push(text); return "accepted"; } };
  return { options, run: () => runStressWatch(options), state: () => state, calls: () => calls, sent: () => sent, saves: () => saves,
    at: (t: number) => { now = t; }, quote: (p: number, o = oi, f = funding) => { price = p; oi = o; funding = f; }, quoteCoin: (coin: string, value: number) => { coinPrices.set(coin, value); }, fail: (v: boolean) => { fail = v; } };
}
function minute(e: StressEpisode, offset: number, price: number, oi = 100, funding = 0.00001, volume = 1, low?: number) {
  const now = START + offset * M, rows = candles(now, M, 62, 100, volume);
  if (low !== undefined) rows.at(-2)!.low = low;
  return applyStressMinute(e, { at: now, price, openInterest: oi, funding }, rows, 60);
}

test("holders are daily context only, refresh while unarmed, and old snapshots still parse", async () => {
  const s = initialStressState(START); s.subjects.BTC!.episode = null; const h = harness(s);
  const stored = emptyBtcHolders(); stored.series.longTerm = [["2026-11-02", 900], ["2026-12-02", 1000]];
  stored.series.big1kTo10k = [["2026-11-02", 500], ["2026-12-02", 450]];
  stored.series.over10k = [["2026-11-02", 700], ["2026-12-02", 750]];
  let holders = 0, flows = 0;
  h.options.holders = async () => { holders++; return btcHoldersView(stored, START); };
  h.options.flow = async () => { flows++; return noFlow; };
  const result = await h.run();
  expect(holders).toBe(1); expect(flows).toBe(1); expect(h.calls()).toHaveLength(2);
  expect(result.lines).toEqual([]); expect(h.sent()).toEqual([]); expect(result.errors).toEqual([]);
  const line = "Holders (BGeometrics, 2 Dec): long-term holders 1,000 BTC, 30 days +100; addresses holding 1,000 to 10,000 BTC 450, 30 days -50; over 10,000 BTC 750, 30 days +50. Exchange and fund custodian wallets sit inside the big bands, so coins moving into fresh custodian wallets can look like buying.";
  expect(result.snapshot.text).toContain(`${line}\nExchange flow:`);
  expect(result.snapshot.holders.series.longTerm.value).toBe(1000);
  const { holders: _holders, ...legacySnapshot } = result.snapshot;
  expect(parseStressState(JSON.stringify({ ...h.state(), subjects: { ...h.state().subjects, BTC: { ...h.state().subjects.BTC!, snapshot: legacySnapshot } } })).subjects.BTC!.snapshot?.holders).toEqual(emptyHoldersView());
  h.options.holders = async () => { throw new Error("Synthetic corrupt saved state"); };
  const failed = await h.run(); expect(failed.snapshot.holders).toEqual(emptyHoldersView());
  expect(failed.errors).toContain("Saved holders state could not be read; retained file was not reset."); expect(h.sent()).toEqual([]);
});

test("daily holder and flow refreshes settle independently alongside the market minute", async () => {
  const h = harness(), started: string[] = [];
  let release!: () => void; const barrier = new Promise<void>(r => { release = r; });
  h.options.holders = async () => { started.push("holders"); await barrier; return emptyHoldersView(); };
  h.options.flow = async () => { started.push("flow"); await barrier; throw new Error("Synthetic invalid flow state"); };
  const pending = h.run(); await Promise.resolve();
  expect(started.sort()).toEqual(["flow", "holders"]); expect(h.calls().length).toBeGreaterThan(0);
  release(); const result = await pending;
  expect(result.snapshot.price).toBe(100); expect(result.snapshot.holders).toEqual(emptyHoldersView()); expect(result.wouldSend).toEqual([]);
});

test("snapshots read recent quiet key-recovery talk each run without changing its file or waking", async () => {
  const root = mkdtempSync(join(scratch, "quiet-talk-")), file = join(root, "key-recovery-watch.json"), h = harness();
  h.options.root = root;
  expect(readKeyRecoveryTalk(root, START)).toEqual({ count: 0, newest: null });
  expect((await h.run()).snapshot.text).toContain("Key-recovery talk, last 24 hours (lead not woken): none");
  const entry = { key: "fictional", time: START, source: "IACR ePrint", title: "Threshold ECDSA with Fictional Shares", term: "ECDSA", link: "https://paper.example/quiet" };
  const raw = JSON.stringify({ version: 1, quiet: [entry, { ...entry, key: "old", time: START - 24 * H - 1 }, { ...entry, key: "future", time: START + M }] });
  writeFileSync(file, raw); const before = statSync(file).mtimeMs;
  const next = await h.run();
  expect(next.snapshot.keyRecoveryTalk).toMatchObject({ count: 1, newest: { title: entry.title } });
  expect(next.snapshot.text).toContain(`Key-recovery talk, last 24 hours (lead not woken): 1 items; newest: IACR ePrint: ${entry.title} (ECDSA) ${entry.link}`);
  expect(next.wouldSend).toEqual([]);
  expect(readFileSync(file, "utf8")).toBe(raw); expect(statSync(file).mtimeMs).toBe(before);
  h.quote(96); const wake = await h.run(); expect(wake.wouldSend[0]).toContain(entry.link);
  const { keyRecoveryTalk: _talk, ...oldSnapshot } = h.state().subjects.BTC!.snapshot!;
  expect(parseStressState(JSON.stringify({ ...h.state(), subjects: { ...h.state().subjects, BTC: { ...h.state().subjects.BTC!, snapshot: oldSnapshot } } })).subjects.BTC!.snapshot?.keyRecoveryTalk).toEqual({ count: 0, newest: null });
  writeFileSync(file, JSON.stringify({ version: 1 }));
  expect((await h.run()).snapshot.keyRecoveryTalk).toEqual({ count: 0, newest: null });
  writeFileSync(file, "broken JSON"); expect(readKeyRecoveryTalk(root, START)).toEqual({ count: 0, newest: null });
  expect(readFileSync(file, "utf8")).toBe("broken JSON");
});

test("provider-shaped main-dex fields and inclusive candle times are parsed and invalid values fail", () => {
  expect(parseStressMeta(recorded.meta, START)).toEqual({ at: START, price: 50000, openInterest: 40000.5, funding: -0.00001 });
  expect(parseStressCandles(recorded.minutes, "1m", START)[0]).toMatchObject({ close: 50100, volume: 300.5, end: START });
  expect(parseStressCandles(recorded.hours, "1h", START)[0]?.volume).toBe(200.25);
  for (const bad of [null, "", "NaN", -1, 0]) expect(() => parseStressMeta(meta(bad as number), START)).toThrow();
  expect(() => parseStressMeta([{ universe: [{ name: "ETH" }] }, [{}]], START)).toThrow();
  expect(() => parseStressCandles([{ ...recorded.minutes[0], v: "-1" }], "1m", START)).toThrow();
  expect(() => parseStressCandles([{ ...recorded.minutes[0], h: "1" }], "1m", START)).toThrow();
  expect(() => parseStressCandles([recorded.minutes[0], recorded.minutes[0]], "1m", START)).toThrow();
});

test("median uses complete hourly candles only, rejecting missing or stale history", () => {
  const rows = candles(START, H, 721, 100, 60); rows.at(-1)!.volume = 99999;
  expect(stressMedianHour(rows, START)).toBe(60);
  expect(() => stressMedianHour(rows.slice(-20), START)).toThrow();
  expect(() => stressMedianHour(rows, START + 2 * H)).toThrow();
});

test("first run retains 72-hour bitcoin arming, reads both price lists and refreshes hourly candles", async () => {
  const h = harness(); await h.run();
  expect(h.state().subjects.BTC!.episode).toMatchObject({ startedAt: START, until: START + 72 * H, switchPrice: 100 });
  expect(h.calls()).toHaveLength(4); expect(h.calls()[0]).toEqual({ type: "metaAndAssetCtxs" });
  h.at(START + M); await h.run(); expect(h.calls()).toHaveLength(7);
  h.at(START + H); await h.run(); expect(h.calls()).toHaveLength(11);
  expect(h.sent()).toHaveLength(0);
});

test("unarmed reads both Hyperliquid price lists and still refreshes exchange flow", async () => {
  const s = initialStressState(START); s.subjects.BTC!.episode = null; const h = harness(s); let flows = 0;
  h.options.flow = async () => { flows++; return noFlow; };
  await h.run(); expect(h.calls()).toHaveLength(2); expect(flows).toBe(1); expect(h.state().subjects.BTC!.snapshot?.armed).toBe(false);
});

test("renewal retains a live episode, expiry closes once, and later arming starts a new episode", async () => {
  const h = harness(); await h.run(); h.at(START + H); h.options.arm = "BTC"; await h.run(); delete h.options.arm;
  expect(h.state().subjects.BTC!.episode?.until).toBe(START + 73 * H); expect(h.state().subjects.BTC!.episode?.startedAt).toBe(START);
  h.at(START + 73 * H); await h.run(); const calls = h.calls().length;
  expect(h.sent().at(-1)).toContain(`Renew with ${RENEW_STRESS_COMMAND}.`); expect(h.sent().at(-1)).toContain("episode high $100, low $100");
  await h.run(); expect(h.calls()).toHaveLength(calls + 2); expect(h.sent()).toHaveLength(1);
  h.at(START + 74 * H); h.options.arm = "BTC"; h.quote(80); await h.run();
  expect(h.state().subjects.BTC!.episode).toMatchObject({ startedAt: START + 74 * H, switchPrice: 80, lowestReported: 80, until: START + 146 * H });
});

test("one price step covers several levels and wobble cannot repeat it", () => {
  let e = minute(newStressEpisode(START), 0, 100).episode;
  let r = minute(e, 1, 90); expect(r.lines).toHaveLength(1); expect(r.episode.lowestReported).toBe(90); e = r.episode;
  for (const p of [91, 89.9, 90, 88]) { r = minute(e, 2, p); expect(r.lines).toHaveLength(0); e = r.episode; }
  r = minute(e, 3, 87.3); expect(r.lines).toHaveLength(1);
});

test("a bounce goes only to the quiet lines, once after a step, uses candle low and rearms only on the next step", () => {
  let e = minute(newStressEpisode(START), 0, 100).episode;
  e = minute(e, 1, 96).episode;
  let r = minute(e, 2, 95, 100, 0.00001, 1, 90); expect(r.lines).toEqual([]); expect(r.quiet[0]).toContain("bounced"); e = r.episode;
  r = minute(e, 3, 96); expect(r.lines).toHaveLength(0); expect(r.quiet).toEqual([]); e = r.episode;
  e = minute(e, 4, 92).episode;
  r = minute(e, 5, 95); expect(r.lines).toEqual([]); expect(r.quiet[0]).toContain("bounced");
});

test("flush waits for all three conditions, cooldown is an hour and reclaim fires once per flush", () => {
  let e = minute(newStressEpisode(START), 0, 100).episode;
  let r = minute(e, 30, 100, 94, 0.00001, 8); expect(r.lines).toHaveLength(0);
  r = minute(e, 30, 100, 94, -0.00001, 7.99); expect(r.lines).toHaveLength(0);
  r = minute(e, 30, 100, 94, -0.00001, 8); expect(r.lines).toHaveLength(1); expect(r.episode.flush?.high).toBe(100); e = r.episode;
  r = minute(e, 31, 101, 94, -0.00001, 8); expect(r.lines[0]).toContain("back above"); e = r.episode;
  r = minute(e, 32, 99); expect(r.lines).toHaveLength(0); e = r.episode;
  r = minute(e, 33, 101); expect(r.lines).toHaveLength(0); e = r.episode;
  e = minute(e, 60, 100, 100, -0.00001, 8).episode;
  r = minute(e, 90, 100, 94, -0.00001, 8); expect(r.lines).toHaveLength(1); expect(r.episode.flush?.reclaimed).toBe(false);
});

test("speed, open interest and held funding sign are snapshot-only; funding wobble does not confirm", () => {
  let e = minute(newStressEpisode(START), 0, 100).episode;
  let r = minute(e, 30, 102, 106, -0.00001); expect(r.lines).toHaveLength(0); expect(r.episode.alsoSeen.speed).toBeDefined(); expect(r.episode.alsoSeen.positioning).toBeDefined(); expect(r.episode.alsoSeen.funding).toBeUndefined(); e = r.episode;
  e = minute(e, 31, 102, 106, 0.00001).episode;
  e = minute(e, 32, 102, 106, -0.00001).episode;
  r = minute(e, 33, 102, 106, -0.00001); expect(r.lines).toHaveLength(0); expect(r.episode.alsoSeen.funding).toContain("negative for two readings");
  expect(minute(r.episode, 34, 102, 106, -0.00001).episode.fired.filter(x => x === "funding sign change")).toHaveLength(1);
});

test("queued lines combine at ten minutes, cap at three an hour, and snapshot is last", async () => {
  const h = harness(); await h.run();
  h.at(START + M); h.quote(96); await h.run(); expect(h.sent()).toHaveLength(1);
  h.at(START + 2 * M); h.quote(92); await h.run(); h.at(START + 3 * M); h.quote(88); await h.run();
  expect(h.sent()).toHaveLength(1); h.at(START + 11 * M); await h.run();
  expect(h.sent()).toHaveLength(2); expect(h.sent()[1]!.match(/lowest price already reported/g)).toHaveLength(2);
  expect(h.sent()[1]).toContain("Also seen:"); expect(h.sent()[1]!.endsWith(h.state().subjects.BTC!.snapshot!.text)).toBe(true);
  h.at(START + 21 * M); h.quote(84); await h.run(); expect(h.sent()).toHaveLength(3);
  h.at(START + 31 * M); h.quote(80); await h.run(); expect(h.sent()).toHaveLength(3);
  h.at(START + 61 * M); await h.run(); expect(h.sent()).toHaveLength(4);
});

test("blind after twenty minutes is once per spell; malformed minute keeps previous reading", async () => {
  const h = harness(); await h.run(); h.fail(true);
  h.at(START + 19 * M); await h.run(); expect(h.sent()).toHaveLength(0);
  h.at(START + 20 * M); await h.run(); expect(h.sent()[0]).toContain("blind since");
  h.at(START + 40 * M); await h.run(); expect(h.sent()).toHaveLength(1);
  h.fail(false); h.at(START + 41 * M); await h.run(); expect(h.sent()).toHaveLength(1);
  const reading = h.state().subjects.BTC!.episode?.readings.at(-1); h.options.info = async () => ({ invalid: true });
  h.at(START + 61 * M); await h.run(); expect(h.sent()).toHaveLength(2); expect(h.state().subjects.BTC!.episode?.readings.at(-1)).toEqual(reading);
});

test("definite delivery failure restores queued lines; uncertain delivery counts; aborted run keeps queue", async () => {
  const h = harness(); await h.run(); h.options.lead = async () => "failed"; h.quote(96); h.at(START + M); await h.run();
  expect(h.state().limiter.BTC?.sent).toHaveLength(0); expect(h.state().limiter.BTC?.queued).toHaveLength(1);
  h.options.lead = async () => "uncertain"; h.at(START + 2 * M); await h.run(); expect(h.state().limiter.BTC?.sent).toHaveLength(1); expect(h.state().limiter.BTC?.queued).toHaveLength(0);
  h.options.signal = AbortSignal.abort(); h.quote(90); h.at(START + 20 * M); await h.run();
  expect(h.state().limiter.BTC?.queued).toHaveLength(1); expect(h.state().limiter.BTC?.sent).toHaveLength(1);
});

test("dry run sends and saves nothing, but prints whole snapshot and planned message", async () => {
  const h = harness(); await h.run(); h.options.dryRun = true; const before = JSON.stringify(h.state()), saves = h.saves();
  h.quote(90); h.at(START + M); const r = await h.run();
  expect(r.wouldSend).toHaveLength(1); expect(r.snapshot.text).toContain("last block 123"); expect(r.snapshot.text).toContain("Exchange flow: unavailable");
  expect(h.sent()).toHaveLength(0); expect(h.saves()).toBe(saves); expect(JSON.stringify(h.state())).toBe(before);
});

test("state writes atomically with private permissions; corrupt state is never reset", () => {
  const dir = mkdtempSync(join(scratch, "stress-state-")), file = join(dir, "stress-watch.json");
  expect(readStressState(dir, START).subjects.BTC!.episode?.startedAt).toBe(START);
  writeStressState(dir, initialStressState(START)); expect(statSync(file).mode & 0o777).toBe(0o600);
  writeFileSync(file, "{broken"); expect(() => readStressState(dir, START)).toThrow("not reset"); expect(readFileSync(file, "utf8")).toBe("{broken");
  expect(() => parseStressState('{"version":1}')).toThrow();
});

test("old-coin progress reads its ISO timestamp and never changes the source file", () => {
  const dir = mkdtempSync(join(scratch, "stress-old-progress-")), file = join(dir, "old-coin-watch.json");
  const text = JSON.stringify({ lastHeight: 123, lastSuccessAt: new Date(START).toISOString() }); writeFileSync(file, text);
  expect(readOldCoinProgress(dir)).toEqual({ lastHeight: 123, lastSuccessAt: START }); expect(readFileSync(file, "utf8")).toBe(text);
  writeFileSync(file, "corrupt"); expect(readOldCoinProgress(dir)).toEqual({ lastHeight: null, lastSuccessAt: null });
});

test("initial outage preserves switch-on time, reports blindness, and labels delayed first price", async () => {
  const h = harness(); h.fail(true); await h.run(); expect(h.state().subjects.BTC!.episode?.switchPrice).toBeNull();
  h.at(START + 20 * M); await h.run(); expect(h.sent()).toHaveLength(1);
  h.at(START + 21 * M); h.fail(false); await h.run();
  expect(h.state().subjects.BTC!.episode).toMatchObject({ startedAt: START, until: START + 72 * H, priceAt: START + 21 * M, switchPrice: 100 });
  expect(h.state().subjects.BTC!.snapshot?.text).toContain("first price available");
});

test("expiry closing line waits behind the cap and sends once while unarmed", async () => {
  const s = initialStressState(START); s.subjects.BTC!.episode!.until = START; s.limiter.BTC = { sent: [START - M, START - 11 * M, START - 21 * M], queued: [], dropped: 0 };
  const h = harness(s); await h.run(); expect(h.sent()).toHaveLength(0); expect(h.state().limiter.BTC?.queued).toHaveLength(1);
  h.at(START + 40 * M); await h.run(); expect(h.sent()).toHaveLength(1); expect(h.calls()).toHaveLength(4);
  h.at(START + H); await h.run(); expect(h.sent()).toHaveLength(1);
});

test("expiry closing line is saved before network waits, including immediate renewal", async () => {
  const s = initialStressState(START); s.subjects.BTC!.episode!.until = START; s.subjects.BTC!.episode!.alsoSeen.speed = "Earlier speed reading.";
  const h = harness(s); h.options.arm = "BTC";
  h.options.flow = async () => {
    expect(h.state().limiter.BTC?.queued).toHaveLength(1);
    expect(h.state().subjects.BTC!.episode?.alsoSeen.speed).toBe("Earlier speed reading.");
    return noFlow;
  };
  await h.run(); expect(h.sent()[0]).toContain("Earlier speed reading.");
});

test("snapshot-only signals do not call the lead; their context rides with the next step", async () => {
  const h = harness(); await h.run(); h.at(START + 30 * M); h.quote(102, 106, -0.00001); await h.run();
  h.at(START + 31 * M); await h.run(); expect(h.sent()).toHaveLength(0);
  expect(h.state().subjects.BTC!.snapshot?.alsoSeen).toHaveLength(3);
  h.at(START + 32 * M); h.quote(96, 106, -0.00001); await h.run();
  expect(h.sent()).toHaveLength(1); expect(h.sent()[0]).toContain("Also seen:"); expect(h.sent()[0]).toContain("Funding changed to negative");
});

test("renewal after an outage does not reuse the previous episode's price changes", async () => {
  const h = harness(); await h.run(); h.at(START + M); h.quote(102); await h.run();
  h.at(START + 73 * H); h.fail(true); h.options.arm = "BTC"; const r = await h.run();
  expect(r.snapshot.price).toBeNull(); expect(r.snapshot.change15m).toBeNull(); expect(r.snapshot.change1h).toBeNull();
});

test("CLI only accepts BTC; notifier uses installed native send, now, and results-notice acceptance", async () => {
  expect(stressFlags(["--dry-run", "--arm", "BTC"])).toEqual({ dryRun: true, arm: "BTC", locked: false });
  for (const args of [["--arm", "ETH"], ["--arm"], ["--unknown"]]) expect(() => stressFlags(args)).toThrow();
  const link = "https://board.example.org/hosts/example-host/claude/11111111-1111-1111-1111-111111111111";
  for (const [response, expected] of [[{ ok: true }, "accepted"], [{ waiting: true, clientId: "fictional" }, "accepted"], [{ ok: false, waiting: false }, "failed"], [{ ok: false }, "uncertain"]] as const) {
    expect(await notifyStressLead(link, "Synthetic finding.", signal(), async (name, args) => {
      expect(name).toBe("send"); expect(args.now).toBe(true); expect(args.text).toBe(`${STRESS_HEADER}\n\nSynthetic finding.`); return response;
    })).toBe(expected);
  }
  expect(await notifyStressLead(link, "Synthetic finding.", signal(), async () => { throw new Error(); })).toBe("uncertain");
});

test("main info helper uses public polite path and cannot fetch in cached-data scope", async () => {
  const dir = mkdtempSync(join(scratch, "stress-http-")); let calls = 0, clock = Date.now();
  const options = { httpPolicy: { stateDir: dir, now: () => clock, sleep: async (ms: number) => { clock += ms; } }, fetch: (async (_url, init) => {
    calls++; expect(JSON.parse(String(init?.body))).toEqual({ type: "metaAndAssetCtxs" }); expect(new Headers(init?.headers).get("User-Agent")).toContain("oml-desk");
    expect(new Headers(init?.headers).has("Authorization")).toBe(false); return Response.json(recorded.meta);
  }) as typeof fetch };
  expect(await hyperliquidMainInfo({ type: "metaAndAssetCtxs" }, signal(), options)).toEqual(recorded.meta);
  await expect(withCachedData(() => hyperliquidMainInfo({ type: "metaAndAssetCtxs" }, signal(), options))).rejects.toThrow(); expect(calls).toBe(1);
});

test("version-one disk state migrates its live bitcoin episode, baseline, queue and snapshot with a one-time backup", async () => {
  const h = harness(); await h.run();
  const bitcoin = h.state().subjects.BTC!;
  const { lastSignalAt: _last, origin: _origin, fenceKeys: _keys, ...episode } = bitcoin.episode!;
  const legacy = { version: 1, episode, hourly: bitcoin.hourly, limiter: { BTC: { sent: [START], queued: ["Earlier finding."], dropped: 0 } }, snapshot: bitcoin.snapshot };
  const root = mkdtempSync(join(scratch, "migration-")), file = join(root, "stress-watch.json"), backup = join(root, "stress-watch.v1.json");
  const text = JSON.stringify(legacy); writeFileSync(file, text, { mode: 0o600 });
  const migrated = readStressState(root, START + M);
  expect(migrated.version).toBe(2); expect(migrated.subjects.BTC!.episode).toMatchObject(episode);
  expect(migrated.subjects.BTC!.hourly).toEqual(legacy.hourly); expect(migrated.subjects.BTC!.snapshot).toEqual(legacy.snapshot);
  expect(migrated.limiter).toEqual(legacy.limiter); expect(readFileSync(file, "utf8")).toBe(text);
  writeStressState(root, migrated); expect(readFileSync(backup, "utf8")).toBe(text);
  migrated.subjects.BTC!.episode!.until += H; writeStressState(root, migrated);
  expect(readFileSync(backup, "utf8")).toBe(text); expect(readStressState(root, START).subjects.BTC!.episode!.until).toBe(episode.until + H);
});

test("fictional crypto scales its signals and never uses tighter thresholds than bitcoin", () => {
  expect(stressThresholds("crypto", 0.1)).toEqual({ step: 3, bounce: 5, speed: 2 });
  expect(stressThresholds("crypto", 4)).toEqual({ step: 6, bounce: 10, speed: 4 });
  expect(stressThresholds("index", 0.4).step).toBeCloseTo(0.6);
  expect(stressThresholds("index", 0.4).bounce).toBe(1); expect(stressThresholds("index", 0.4).speed).toBe(0.4);
  expect(stressThresholds("crypto", 9, true)).toEqual({ step: 3, bounce: 5, speed: 2 });
  const subject = { subject: "Example coin", class: "crypto" as const, sigma: 4 };
  const apply = (e: StressEpisode, at: number, price: number) => applyStressMinute(e,
    { at, price, openInterest: 100, funding: 0.00001 }, candles(at), 60, subject);
  let e = apply(newStressEpisode(START), START, 100).episode;
  expect(apply(e, START + M, 95).lines).toEqual([]);
  const step = apply(e, START + 2 * M, 94); expect(step.lines[0]).toContain("Example coin fell 6.0%"); e = step.episode;
  const bounce = apply(e, START + 3 * M, 104); expect(bounce.quiet[0]).toContain("bounced 10.0%"); expect(bounce.lines.join("\n")).not.toContain("bounced");
  expect(bounce.episode.alsoSeen.speed).toBeDefined();
  expect(parseStressMeta(meta(100, 100, -0.00001, ["EXCOIN"]), START, "EXCOIN").funding).toBe(-0.00001);
  expect(parseStressCandles(raw(candles(START), "1m", "EXCOIN"), "1m", START, "EXCOIN")).toHaveLength(62);
});

test("index uses its first symbol for signals, shows its second only in the snapshot, and has no crypto signals", async () => {
  const state = initialStressState(START), index = newStressSubject("Example index", "index", ["SPY", "QQQ"]);
  index.episode = newStressEpisode(START); index.daily = { at: START, sigma: 0.5 }; state.subjects.index = index;
  const h = harness(state); await h.run();
  h.at(START + M); h.quoteCoin("xyz:SP500", 99); h.quoteCoin("xyz:XYZ100", 70);
  const result = await h.run();
  expect(result.lines.some(l => l.includes("Example index fell 1.0%"))).toBe(true);
  expect(result.snapshots.index!.text).toContain("QQQ proxy $70"); expect(result.snapshots.index!.text).toContain("perpetual price");
  expect(result.snapshots.index!.openInterest30m).toBeNull(); expect(result.snapshots.index!.fundingHourlyPct).toBeNull();
  expect(result.snapshots.index!.text).not.toContain("funding");
  h.at(START + 2 * M); h.quoteCoin("xyz:XYZ100", 60); expect((await h.run()).lines).toEqual([]);
  const e = { ...newStressEpisode(START), readings: [{ at: START, price: 100, openInterest: 100, funding: 1 }] };
  const applied = applyStressMinute(e, { at: START + 30 * M, price: 100, openInterest: 90, funding: -1 }, candles(START + 30 * M, M, 62, 100, 20), 60,
    { subject: "Example index", class: "index", sigma: 1 });
  expect(applied.lines).toEqual([]); expect(applied.episode.alsoSeen).toEqual({}); expect(applied.episode.flush).toBeNull();
});

test("automatic arming needs an hour of marks and the full three-deviation move", async () => {
  const marks = Array.from({ length: 13 }, (_, i) => ({ at: START - H + i * 5 * M, price: 100 }));
  expect(stressAutoMove(marks, START, 106, 2)).toBeCloseTo(6);
  expect(stressAutoMove(marks, START, 105.999, 2)).toBeNull();
  expect(stressAutoMove(marks.slice(1), START, 106, 2)).toBeNull();
  expect(stressAutoMove(marks.slice(0, 1), START, 106, 2)).toBeNull();
  expect(stressAutoMove(marks.map(m => ({ ...m, at: m.at - 5 * H })), START, 106, 2)).toBeNull();
  for (const [price, shouldArm] of [[105.999, false], [106, true]] as const) {
    const state = initialStressState(START); state.subjects.BTC!.episode = null; state.marks.BTC = marks;
    const h = harness(state); h.quote(price); const result = await h.run();
    expect(!!h.state().subjects.BTC!.episode).toBe(shouldArm);
    if (shouldArm) { expect(result.wouldSend[0]).toContain("3-deviation line of 6.00%"); expect(h.state().subjects.BTC!.episode!.until).toBe(START + 72 * H); }
    else expect(result.wouldSend).toEqual([]);
  }
});

test("marks saved without a range load, gain one, and keep a dip between two marks from the minute readings", async () => {
  const s = initialStressState(START); s.subjects.BTC!.episode = null; s.marks.BTC = [{ at: START - 2 * M, price: 100 }];
  const h = harness(parseStressState(JSON.stringify(s)));
  h.quote(97); await h.run();
  expect(h.state().marks.BTC).toEqual([{ at: START - 2 * M, price: 100, low: 97, high: 100 }]);
  for (const [offset, price] of [[3, 100], [4, 92], [5, 103], [6, 101], [8, 100]] as const) { h.at(START + offset * M); h.quote(price); await h.run(); }
  expect(h.state().marks.BTC).toEqual([{ at: START - 2 * M, price: 100, low: 97, high: 100 },
    { at: START + 3 * M, price: 100, low: 92, high: 103 }, { at: START + 8 * M, price: 100, low: 100, high: 100 }]);
  expect(h.state().subjects.BTC!.episode).toBeNull();
});

test("with a live episode a minute candle's low reaches only the marks whose intervals it overlaps", async () => {
  const s = initialStressState(START);
  s.marks.BTC = [-19.5, -9.5, -4.5].map(offset => ({ at: START + offset * M, price: 100 }));
  const h = harness(s), base = h.options.info!;
  // The candle [START - 5 minutes, START - 4 minutes) straddles the marks at -9.5 and -4.5 minutes.
  h.options.info = async (body, signal) => {
    const rows = await base(body, signal) as { t: number; s: string; i: string; l: string }[];
    if (body.type === "candleSnapshot" && body.req.interval === "1m") for (const row of rows) if (row.t === START - 5 * M) row.l = "90";
    return rows;
  };
  h.at(START + 30_000); await h.run();
  expect(h.state().marks.BTC).toEqual([{ at: START - 19.5 * M, price: 100, low: 100, high: 100 },
    { at: START - 9.5 * M, price: 100, low: 90, high: 100 }, { at: START - 4.5 * M, price: 100, low: 90, high: 100 },
    { at: START + 30_000, price: 100, low: 100, high: 100 }]);
});

test("an index renewal keeps its live primary and reports a reordered entry once", async () => {
  const state = initialStressState(START), index = state.subjects.index!;
  index.episode = { ...newStressEpisode(START), until: START + H };
  const h = harness(state); let until = START + 100 * H;
  h.options.book = () => ({ stress: [{ subject: "Example index", class: "index", symbols: ["SPY", "QQQ"],
    note: "Synthetic renewal", until: new Date(until).toISOString(), sources: ["synthetic.md"] }], errors: [] });
  const first = await h.run(); expect(first.wouldSend[0]).toContain("still judges QQQ");
  expect(h.state().subjects.index!.symbols).toEqual(["QQQ", "SPY"]);
  expect(h.state().subjects.index!.episode!.until).toBe(START + 72 * H);
  h.at(START + 11 * M); expect((await h.run()).wouldSend).toEqual([]);
  h.at(START + 72 * H); await h.run(); expect(h.state().subjects.index!.symbols).toEqual(["SPY", "QQQ"]);
  until = START + 200 * H; h.at(START + 72 * H + M); await h.run();
  expect(h.state().subjects.index!.episode!.closed).toBe(false);
  expect(h.state().subjects.index!.symbols[0]).toBe("SPY");
});

test("saved VIX inversion arms the index once and a new inversion wakes an existing episode", async () => {
  const h = harness(); let inverted = true;
  h.options.vix = () => ({ date: "2028-04-04", vix: 24, vix3m: inverted ? 22 : 26, ratio: inverted ? 24 / 22 : 24 / 26,
    state: inverted ? "inverted" : "normal", since: "2028-04-04", sessions: 1, calmBefore: 5, flip: inverted, line: "Synthetic curve context." });
  const first = await h.run(); expect(first.wouldSend[0]).toContain("saved VIX curve turned inverted");
  expect(h.state().subjects.index!.episode!.origin).toBe("auto");
  h.state().subjects.index!.episode!.until = START + M;
  h.at(START + M); await h.run(); expect(h.state().subjects.index!.episode!.closed).toBe(true);
  h.at(START + 2 * M); await h.run(); expect(h.state().subjects.index!.episode!.closed).toBe(true);
  inverted = false; h.at(START + 3 * M); await h.run();
  inverted = true; h.at(START + 11 * M); await h.run(); expect(h.state().subjects.index!.episode!.closed).toBe(false);
  inverted = false; h.at(START + 12 * M); await h.run();
  inverted = true; h.at(START + 21 * M); const live = await h.run(); expect(live.lines.some(l => l.includes("Synthetic curve context."))).toBe(true);
});

function quietHours(now: number): Candle[] {
  const rows = candles(now, H, 721);
  rows.forEach(c => { c.high = 102; c.low = 98; });
  rows.filter(c => c.end <= now).slice(-12).forEach(c => { c.high = 100.2; c.low = 99.8; });
  return rows;
}
test("a calm end requires twelve quiet complete hours and carries the closing details", async () => {
  const e = newStressEpisode(START), at = START + 12 * H;
  expect(stressCalm(e, quietHours(at), at)).toBe(true);
  expect(stressCalm({ ...e, lastSignalAt: at - H }, quietHours(at), at)).toBe(false);
  const bad = quietHours(at); bad.filter(c => c.end <= at).at(-3)!.high = 110;
  expect(stressCalm(e, bad, at)).toBe(false);
  const h = harness(); h.at(at); const original = h.options.info!;
  h.options.info = async (body, signal) => body.type === "candleSnapshot" && body.req.interval === "1h"
    ? raw(quietHours(at), "1h", body.req.coin) : original(body, signal);
  const result = await h.run();
  expect(h.state().subjects.BTC!.episode!.closed).toBe(true);
  expect(result.wouldSend[0]).toContain("after 12 calm hours"); expect(result.wouldSend[0]).toContain("episode high");
  expect(result.wouldSend[0]).toContain("no signals"); expect(result.wouldSend[0]).toContain(RENEW_STRESS_COMMAND);
  expect(result.wouldSend[0]).toContain("comes back by itself");
});

const fictionalEntry = (until = START + 96 * H) => ({ subject: "Example coin", class: "crypto" as const, symbols: ["EXCOIN"], note: "Synthetic move", until: new Date(until).toISOString(), sources: ["synthetic.md"] });
test("a fence is cut to seventy-two hours on first reading, never shortens, and renews only with a changed until", async () => {
  const h = harness(); let entry = fictionalEntry(); h.options.book = () => ({ stress: [entry], errors: [] });
  await h.run(); expect(h.state().subjects.EXCOIN!.episode!.until).toBe(START + 72 * H);
  h.at(START + H); await h.run(); expect(h.state().subjects.EXCOIN!.episode!.until).toBe(START + 72 * H);
  entry = fictionalEntry(START + 100 * H); await h.run(); expect(h.state().subjects.EXCOIN!.episode!.until).toBe(START + 73 * H);
  entry = fictionalEntry(START + 2 * H); await h.run(); expect(h.state().subjects.EXCOIN!.episode!.until).toBe(START + 73 * H);
  h.at(START + 73 * H); entry = fictionalEntry(START + 100 * H); await h.run();
  expect(h.state().subjects.EXCOIN!.episode!.closed).toBe(true);
  expect(h.sent().at(-1)).toContain("Edit the stress entry's until to renew.");
});

test("invalid or unreadable Book ends nothing; removing an entry closes once and readding it does not reopen", async () => {
  const h = harness(), entry = fictionalEntry(); h.options.book = () => ({ stress: [entry], errors: [] });
  await h.run(); h.at(START + M); h.options.book = () => ({ stress: [], errors: [{ path: "synthetic.md", block: 1, message: "Invalid stress block." }] });
  await h.run(); expect(h.state().subjects.EXCOIN!.episode!.closed).toBe(false);
  h.options.book = () => { throw new Error("Synthetic unreadable Book"); }; h.at(START + 2 * M);
  await h.run(); expect(h.state().subjects.EXCOIN!.episode!.closed).toBe(false);
  h.options.book = () => ({ stress: [], errors: [] }); h.at(START + 3 * M);
  const removed = await h.run(); expect(removed.lines.some(l => l.includes("entry was removed"))).toBe(true);
  expect(h.state().subjects.EXCOIN!.episode!.closed).toBe(true);
  h.at(START + 11 * M); await h.run(); h.options.book = () => ({ stress: [entry], errors: [] }); h.at(START + 12 * M);
  await h.run(); expect(h.state().subjects.EXCOIN?.episode?.closed ?? true).toBe(true);
});

test("an unchanged fence cannot reopen an episode that ended calm", async () => {
  const h = harness(), entry = fictionalEntry(), original = h.options.info!; let now = START;
  h.options.book = () => ({ stress: [entry], errors: [] });
  h.options.info = async (body, signal) => body.type === "candleSnapshot" && body.req.interval === "1h"
    ? raw(quietHours(now), "1h", body.req.coin) : original(body, signal);
  await h.run(); now = START + 12 * H; h.at(now); const closed = await h.run();
  expect(h.state().subjects.EXCOIN!.episode!.closed).toBe(true);
  expect(closed.lines.some(l => l.includes("Example coin stress watch ended") && l.includes("12 calm hours"))).toBe(true);
  now += M; h.at(now); await h.run(); expect(h.state().subjects.EXCOIN?.episode?.closed ?? true).toBe(true);
});

test("an unreadable agreements store fails closed immediately without episode changes, fetches, or queued delivery", async () => {
  const s = initialStressState(START);
  s.subjects.BTC!.episode!.until = START - M;
  s.limiter.BTC = { sent: [], queued: ["Retained queued notice."], dropped: 0 };
  const h = harness(s);
  let unreadable = true;
  h.options.book = () => { if (unreadable) throw new Error("Synthetic store outage"); return { stress: [], errors: [] }; };
  const beforeState = JSON.stringify(h.state());
  const first = await h.run();
  expect(first.errors.some(e => e.includes("Synthetic store outage"))).toBe(true);
  expect(first.wouldSend).toEqual([]);
  expect(h.sent()).toEqual([]);
  expect(h.calls()).toEqual([]);
  expect(h.saves()).toBe(0);
  expect(JSON.stringify(h.state())).toBe(beforeState);
  // Even 20+ minutes later, an unreadable store still fails closed and sends nothing.
  h.at(START + 25 * M);
  const later = await h.run();
  expect(later.errors.length).toBeGreaterThan(0);
  expect(later.wouldSend).toEqual([]);
  expect(h.sent()).toEqual([]);
  expect(h.calls()).toEqual([]);
  expect(h.saves()).toBe(0);
  expect(JSON.stringify(h.state())).toBe(beforeState);
  // Once readable again, normal expiry and queued delivery resume.
  unreadable = false;
  h.at(START + 30 * M);
  const recovered = await h.run();
  expect(recovered.errors).toEqual([]);
  expect(h.state().subjects.BTC!.episode!.closed).toBe(true);
  expect(h.sent()).toHaveLength(1);
});

test("a delayed seventh subject keeps the seventy-two-hour cut from its first refused reading", async () => {
  const state = initialStressState(START); state.subjects.BTC!.episode = null; const h = harness(state);
  let entries = Array.from({ length: 7 }, (_, i) => ({ ...fictionalEntry(), subject: "Example " + i, symbols: ["EX" + i] }));
  h.options.book = () => ({ stress: entries, errors: [] }); await h.run();
  entries = entries.slice(1); h.at(START + H); await h.run();
  // The removed subject frees its slot in this run; the previously refused entry opens next run.
  h.at(START + H + M); await h.run();
  expect(h.state().subjects.EX6!.episode!.until).toBe(START + 72 * H);
});

test("a seventh fence subject is refused once and six subjects reuse only two price lists", async () => {
  const state = initialStressState(START); state.subjects.BTC!.episode = null; const h = harness(state);
  const entries = Array.from({ length: 7 }, (_, i) => ({ ...fictionalEntry(), subject: "Example " + i, symbols: ["EX" + i] }));
  h.options.book = () => ({ stress: entries, errors: [] }); const first = await h.run();
  expect(Object.values(h.state().subjects).filter(s => s.episode && !s.episode.closed)).toHaveLength(6);
  expect(first.errors.some(e => e.includes("six subjects"))).toBe(true);
  const calls = h.calls().length; h.at(START + M); const next = await h.run();
  expect(h.calls().length - calls).toBe(8); expect(next.wouldSend).toEqual([]);
  expect(h.state().faults.filter(f => f.startsWith("capacity:"))).toHaveLength(1);
});

test("two subjects share one send and a refusal restores both queues and wake budgets", async () => {
  const state = initialStressState(START), coin = newStressSubject("Example coin", "crypto", ["EXCOIN"]);
  coin.episode = newStressEpisode(START); state.subjects.EXCOIN = coin;
  const h = harness(state); await h.run(); h.quote(96); h.quoteCoin("EXCOIN", 96); h.at(START + M);
  let names: string[] | undefined, calls = 0;
  h.options.lead = async (_text, _signal, subjects) => { calls++; names = subjects; return "failed"; };
  const result = await h.run(); expect(calls).toBe(1); expect(result.wouldSend).toHaveLength(1);
  expect(names).toEqual(["Bitcoin", "Example coin"]); expect(result.wouldSend[0]).toContain("Example coin fell");
  for (const key of ["BTC", "EXCOIN"]) { expect(h.state().limiter[key]!.queued).toHaveLength(1); expect(h.state().limiter[key]!.sent).toEqual([]); }
  h.options.lead = async () => "uncertain"; h.at(START + 2 * M); await h.run();
  for (const key of ["BTC", "EXCOIN"]) { expect(h.state().limiter[key]!.queued).toEqual([]); expect(h.state().limiter[key]!.sent).toHaveLength(1); }
});

test("a minute with only a bounce sends nothing and writes the line to the quiet log; a dry run writes no file", async () => {
  for (const dryRun of [false, true]) {
    const h = harness(); h.options.root = mkdtempSync(join(scratch, "quiet-bounce-"));
    await h.run(); h.at(START + M); h.quote(96); await h.run(); expect(h.sent()).toHaveLength(1);
    h.at(START + 11 * M); h.quote(101); h.options.dryRun = dryRun;
    const result = await h.run();
    expect(result.wouldSend).toEqual([]); expect(h.sent()).toHaveLength(1);
    expect(result.quiet).toHaveLength(1); expect(result.quiet[0]).toContain("Bitcoin bounced 5%");
    const file = join(h.options.root, "watch-quiet", "2026-12-03.jsonl");
    if (dryRun) { expect(existsSync(file)).toBe(false); continue; }
    const rows = readFileSync(file, "utf8").trim().split("\n").map(line => JSON.parse(line));
    expect(rows).toEqual([{ at: new Date(START + 11 * M).toISOString(), watch: "stress", text: result.quiet[0] }]);
  }
});

test("a bounce beside another subject's step sends only the step", async () => {
  const state = initialStressState(START), coin = newStressSubject("Example coin", "crypto", ["EXCOIN"]);
  coin.episode = newStressEpisode(START); state.subjects.EXCOIN = coin;
  const h = harness(state); h.options.root = mkdtempSync(join(scratch, "quiet-mixed-"));
  await h.run(); h.at(START + M); h.quote(96); await h.run(); expect(h.sent()).toHaveLength(1);
  h.at(START + 11 * M); h.quote(101); h.quoteCoin("EXCOIN", 96);
  const result = await h.run();
  expect(result.quiet[0]).toContain("Bitcoin bounced"); expect(h.sent()).toHaveLength(2);
  expect(h.sent()[1]).toContain("Example coin fell"); expect(h.sent()[1]).not.toContain("bounced");
});

test("missing volatility faults wake once while they stand and again after recovery", async () => {
  const state = initialStressState(START); state.subjects.BTC!.episode = null; const h = harness(state);
  h.state().subjects.BTC!.daily = null;
  const first = await h.run(); expect(first.wouldSend[0]).toContain("not watched");
  h.at(START + 11 * M); expect((await h.run()).wouldSend).toEqual([]);
  h.state().subjects.BTC!.daily = { at: START, sigma: 2 }; await h.run();
  h.state().subjects.BTC!.daily = null; h.at(START + 21 * M); expect((await h.run()).wouldSend[0]).toContain("not watched");
});

test("one subject's passing read failure is quiet and a sustained failure uses its own blind clock", async () => {
  const state = initialStressState(START), coin = newStressSubject("Example coin", "crypto", ["EXCOIN"]);
  coin.episode = newStressEpisode(START); state.subjects.EXCOIN = coin;
  const h = harness(state), info = h.options.info!; let failed = false;
  h.options.info = async (body, signal) => {
    if (failed && body.type === "candleSnapshot" && body.req.coin === "EXCOIN") throw new Error("Synthetic coin outage");
    return info(body, signal);
  };
  await h.run(); failed = true; h.at(START + M); expect((await h.run()).wouldSend).toEqual([]);
  failed = false; h.at(START + 2 * M); expect((await h.run()).wouldSend).toEqual([]);
  failed = true; h.at(START + 21 * M); expect((await h.run()).wouldSend).toEqual([]);
  h.at(START + 22 * M); const blind = await h.run();
  expect(blind.wouldSend[0]).toContain("Example coin stress watch blind since");
  expect(blind.wouldSend[0]).not.toContain("Bitcoin stress watch blind");
  expect(h.state().subjects.BTC!.episode!.lastSuccessAt).toBe(START + 22 * M);
  h.at(START + 42 * M); expect((await h.run()).wouldSend).toEqual([]);
});

test("daily deviation uses sixty complete log returns and a failed refresh retains a saved figure for seven days", async () => {
  const closes = Array.from({ length: 61 }, (_, i) => Math.exp(i % 2 ? 0.02 : 0));
  expect(stressDailyDeviation(closes)).toBeCloseTo(Math.sqrt(60 / 59) * 2);
  expect(() => stressDailyDeviation(closes.slice(1))).toThrow(); expect(() => stressDailyDeviation(Array(61).fill(100))).toThrow();
  const h = harness(), info = h.options.info!;
  h.options.info = async (body, signal) => {
    if (body.type === "candleSnapshot" && body.req.interval === "1d") throw new Error("Synthetic daily outage");
    return info(body, signal);
  };
  h.at(START + 6 * 24 * H); h.options.arm = "BTC"; await h.run();
  expect(h.state().subjects.BTC!.episode!.switchPrice).toBe(100); expect(h.state().subjects.BTC!.daily!.at).toBe(START);
  h.at(START + 8 * 24 * H); const stale = await h.run(); expect(stale.errors.some(e => e.includes("not watched"))).toBe(true);
});

test("generic notifier names all subjects and xyz requests stay separate from the main dex", async () => {
  const link = "https://board.example.org/hosts/example-host/claude/11111111-1111-1111-1111-111111111111";
  expect(await notifyStressLead(link, "Synthetic finding.", signal(), async (_name, args) => {
    expect(args.now).toBe(true); expect(args.text).toContain("Stress watch, bitcoin, Example coin."); return { ok: true };
  }, ["Bitcoin", "Example coin"])).toBe("accepted");
  const root = mkdtempSync(join(scratch, "generic-http-")), bodies: unknown[] = []; let clock = Date.now();
  const options = { httpPolicy: { stateDir: root, now: () => clock, sleep: async (ms: number) => { clock += ms; } }, fetch: (async (_url, init) => {
    bodies.push(JSON.parse(String(init?.body))); expect(new Headers(init?.headers).has("Authorization")).toBe(false);
    return Response.json(meta(100, 100, 0, ["EXCOIN"]));
  }) as typeof fetch };
  const daily: StressInfoRequest = { type: "candleSnapshot", req: { coin: "EXCOIN", interval: "1d", startTime: START - 61 * 24 * H, endTime: START } };
  await hyperliquidStressInfo(daily, signal(), options); await hyperliquidStressInfo({ type: "metaAndAssetCtxs", dex: "xyz" }, signal(), options);
  expect(bodies).toEqual([daily, { type: "metaAndAssetCtxs", dex: "xyz" }]);
  expect(stressIndexCoin("QQQ")).toBe("xyz:XYZ100"); expect(stressIndexCoin("SPY")).toBe("xyz:SP500");
});

const EQUITY_NOW = Date.parse("2027-06-07T15:00:00Z");
const equityEntry = (assetClass: "stock" | "theme" = "stock", symbols = assetClass === "stock" ? ["FICX", "FICQ"] : ["FICX", "FICY", "FICQ"]): BookStress & { sources: string[] } =>
  ({ subject: assetClass === "stock" ? "Fictional company" : "Fictional group", class: assetClass, symbols, note: "Synthetic watch", until: new Date(EQUITY_NOW + 72 * H).toISOString(), sources: ["fictional.md"] });
function equityHarness() {
  const h = harness(initialStressState(EQUITY_NOW)); h.at(EQUITY_NOW);
  h.options.root = mkdtempSync(scratch + "/equities-");
  return h;
}
function stockBars(symbol: string, now: number, price = 100) {
  return { symbol, previousClose: 100, bars: [{ at: now - 5 * M, end: now, open: price, high: price, low: price, close: price, volume: 100 }] };
}
test("released version-two state still parses and equity classes keep bitcoin recovery arming readable", () => {
  const released = initialStressState(EQUITY_NOW);
  const raw = JSON.parse(JSON.stringify(released));
  for (const s of Object.values(raw.subjects) as any[]) delete s.equity;
  const parsed = parseStressState(JSON.stringify(raw)); expect(parsed.subjects.BTC!.episode).toEqual(released.subjects.BTC!.episode);
  for (const [key, cls, symbols] of [["stock:FICX", "stock", ["FICX"]], ["theme:Fictional group", "theme", ["FICX", "FICY", "FICQ"]]] as const) {
    const s = newStressSubject(cls === "theme" ? "Fictional group" : "Fictional company", cls, [...symbols]); s.episode = newStressEpisode(EQUITY_NOW); s.equity = newEquityMemory(); parsed.subjects[key] = s;
  }
  const coin = newStressSubject("Fictional coin", "crypto", ["FICX"]); coin.episode = newStressEpisode(EQUITY_NOW); parsed.subjects.FICX = coin;
  expect(parseStressState(JSON.stringify(parsed)).subjects["stock:FICX"]!.class).toBe("stock");
  const root = mkdtempSync(scratch + "/equity-recovery-"); writeStressState(root, parsed);
  expect(keyRecoveryArming(root, EQUITY_NOW)).toEqual({ startedAt: EQUITY_NOW, until: EQUITY_NOW + 72 * H });
});
test("stock prices rest while closed without blindness and become blind only after twenty due minutes", async () => {
  const h = equityHarness(), entry = equityEntry(); h.options.book = () => ({ stress: [entry], errors: [] });
  let stock = 0, halt = 0;
  h.options.stockBars = async () => { stock++; return undefined; }; h.options.halts = async () => { halt++; return []; };
  const closed = Date.parse("2027-06-07T07:00:00Z"); h.at(closed); const first = await h.run();
  expect(stock).toBe(0); expect(halt).toBe(0); expect(first.snapshots["stock:FICX"]!.text).toContain("Resting; reading resumes");
  h.at(closed + 30 * M); expect((await h.run()).lines.some(l => l.includes("Fictional company stress watch blind"))).toBe(false);
  h.at(EQUITY_NOW); await h.run(); h.at(EQUITY_NOW + 19 * M);
  expect((await h.run()).lines.some(l => l.includes("Fictional company stress watch blind"))).toBe(false);
  h.at(EQUITY_NOW + 20 * M); expect((await h.run()).lines.filter(l => l.includes("Fictional company stress watch blind"))).toHaveLength(1);
  h.at(EQUITY_NOW + 40 * M); expect((await h.run()).lines.some(l => l.includes("Fictional company stress watch blind"))).toBe(false);
});
test("equity cadence is four minutes and minute halt/filing reads are separate", async () => {
  const h = equityHarness(), entry = equityEntry(); let now = EQUITY_NOW, prices = 0, halts = 0, filings = 0;
  h.options.book = () => ({ stress: [entry], errors: [] });
  h.options.stockBars = async symbol => { prices++; return stockBars(symbol, now); };
  h.options.company = async () => ({ cik: "0000000001", name: "Fictional company" });
  h.options.halts = async () => { halts++; return []; }; h.options.filings = async () => { filings++; return []; };
  await h.run(); expect(prices).toBe(1); await h.run(); expect(halts).toBe(1); expect(filings).toBe(1);
  now += M; h.at(now); await h.run(); expect(prices).toBe(1); expect(halts).toBe(2); expect(filings).toBe(2);
  now += 3 * M; h.at(now); await h.run(); expect(prices).toBe(2);
});
test("a hanging equity reader is cut off independently and leaves the bitcoin minute unchanged", async () => {
  const control = equityHarness(); const expected = await control.run();
  const h = equityHarness(); h.options.book = () => ({ stress: [equityEntry()], errors: [] });
  h.options.stockBars = () => new Promise(() => {});
  const realTimer = globalThis.setTimeout;
  const timer = spyOn(globalThis, "setTimeout").mockImplementation(((fn: TimerHandler, delay?: number, ...args: unknown[]) =>
    realTimer(fn, delay !== undefined && delay >= 34_000 && delay <= 35_000 ? 1 : delay, ...args)) as typeof setTimeout);
  try {
    const actual = await h.run(); expect(actual.snapshot).toEqual(expected.snapshot);
    expect(h.state().subjects.BTC!.episode).toEqual(control.state().subjects.BTC!.episode);
    expect(h.calls()).toEqual(control.calls());
  } finally { timer.mockRestore(); }
});
test("at most three Yahoo reads run oldest first, and later subjects get their turn", async () => {
  const h = equityHarness(), entries = ["FICX", "FICY", "FICZ"].map((s, i) => ({ ...equityEntry("stock", [s, "FICQ"]), subject: "Fictional " + i }));
  h.state().subjects.BTC!.episode = null;
  for (const [i, entry] of entries.entries()) {
    const s = newStressSubject(entry.subject, "stock", entry.symbols); s.episode = { ...newStressEpisode(EQUITY_NOW - (3 - i) * 10 * M), origin: "manual" };
    s.daily = { at: EQUITY_NOW, sigma: 2 }; s.dailyAttemptAt = EQUITY_NOW; s.equity = newEquityMemory();
    s.equity.monthAt = EQUITY_NOW; s.equity.fund = { symbol: "FICQ", quote: { price: 100, previous: 100, at: EQUITY_NOW, readAt: EQUITY_NOW } };
    h.state().subjects["stock:" + entry.symbols[0]] = s;
  }
  const requests: string[] = []; h.options.stockBars = async symbol => { requests.push(symbol); return stockBars(symbol, EQUITY_NOW); };
  h.options.monthBars = async symbol => { requests.push("month:" + symbol); return undefined; }; h.options.fundQuote = async symbol => { requests.push("fund:" + symbol); return undefined; };
  await h.run(); expect(requests).toEqual(["FICX", "FICY", "FICZ"]);
  h.at(EQUITY_NOW + M); await h.run(); expect(requests).toHaveLength(3);
});
test("pooled theme symbols and index additions share requests of twenty without starving an unfinished basket", async () => {
  const h = equityHarness(), requests: string[][] = [], index = h.state().subjects.index!;
  h.state().subjects.BTC!.episode = null; index.episode = newStressEpisode(EQUITY_NOW);
  const themes = [0, 1, 2, 3].map(n => Array.from({ length: 20 }, (_, i) => "F" + String.fromCharCode(65 + n) + String.fromCharCode(65 + i)));
  h.options.book = () => ({ stress: themes.map((symbols, i) => ({ ...equityEntry("theme", symbols), subject: "Fictional group " + i })), errors: [] });
  let now = EQUITY_NOW;
  h.options.spark = async symbols => { requests.push(symbols); return Object.fromEntries(symbols.map(symbol => [symbol, { symbol, previousClose: 100, points: [{ at: now - 5 * M, end: now, close: 100 }] }])); };
  await h.run(); expect(requests).toHaveLength(3); expect(requests.every(r => r.length <= 20)).toBe(true);
  expect(requests.flat().filter(s => s === "QQQ")).toHaveLength(1);
  now += M; h.at(now); await h.run();
  expect(h.state().subjects["theme:Fictional group 3"]!.episode!.lastSuccessAt).toBe(now);
  expect(requests.flat()).toContain("^VIX"); expect(requests.flat()).toContain("LQD");
});
test("insufficient basket members are excluded once, and fewer than three cannot be watched", async () => {
  const h = equityHarness(); h.options.book = () => ({ stress: [equityEntry("theme")], errors: [] });
  h.options.history = symbol => symbol === "FICX" ? [] : dailyBars(EQUITY_NOW);
  let requests = 0; h.options.spark = async () => { requests++; return undefined; };
  const result = await h.run(); expect(requests).toBe(0); expect(result.errors.some(e => e.includes("FICX") && e.includes("left out"))).toBe(true);
  expect(h.state().subjects["theme:Fictional group"]!.episode!.lastSuccessAt).toBeNull();
  h.at(EQUITY_NOW + 11 * M); expect((await h.run()).lines.some(l => l.includes("left out"))).toBe(false);
});
test("changing equity symbols closes and rearms with fresh state; order alone and a later until retain it", async () => {
  const h = equityHarness(); let entry = equityEntry("theme");
  h.options.book = () => ({ stress: [entry], errors: [] });
  h.options.spark = async symbols => Object.fromEntries(symbols.map(symbol => [symbol, { symbol, previousClose: 100, points: [{ at: EQUITY_NOW, end: EQUITY_NOW + 5 * M, close: 100 }] }]));
  await h.run(); const first = h.state().subjects["theme:Fictional group"]!.episode!.startedAt;
  entry = { ...entry, symbols: [...entry.symbols].reverse(), until: new Date(EQUITY_NOW + 73 * H).toISOString() };
  h.at(EQUITY_NOW + M); await h.run(); expect(h.state().subjects["theme:Fictional group"]!.episode!.startedAt).toBe(first);
  entry = { ...entry, symbols: ["FICX", "FICY", "FICZ"] }; h.at(EQUITY_NOW + 2 * M);
  const result = await h.run(); expect(result.lines.some(l => l.includes("because its stress symbols changed"))).toBe(true);
  expect(h.state().subjects["theme:Fictional group"]!.episode!.startedAt).toBe(EQUITY_NOW + 2 * M);
  expect(h.state().subjects["theme:Fictional group"]!.equity!.seenAccessions).toEqual([]);
});
test("a stock comparison edit starts a new episode and clears its filing baseline and session marks", async () => {
  const h = equityHarness(); let entry = equityEntry(); h.options.book = () => ({ stress: [entry], errors: [] });
  h.options.stockBars = async symbol => stockBars(symbol, EQUITY_NOW);
  await h.run(); const subject = h.state().subjects["stock:FICX"]!;
  subject.equity!.seenAccessions = ["0000000001-27-000001"]; subject.equity!.filingsInitialized = true;
  subject.equity!.seenHalts = [{ id: "synthetic", resumed: true }]; subject.equity!.volumeDay = "2027-06-07";
  subject.episode!.lowestReported = 80; subject.episode!.fired = ["price steps"];
  entry = { ...entry, symbols: ["FICX", "FICY"] }; h.at(EQUITY_NOW + M); await h.run();
  const fresh = h.state().subjects["stock:FICX"]!;
  expect(fresh.episode!.startedAt).toBe(EQUITY_NOW + M); expect(fresh.episode!.lowestReported).toBe(100);
  expect(fresh.episode!.fired).toEqual([]); expect(fresh.equity!.seenAccessions).toEqual([]);
  expect(fresh.equity!.filingsInitialized).toBe(false); expect(fresh.equity!.seenHalts).toEqual([]); expect(fresh.equity!.volumeDay).toBeNull();
});
test("an unsuccessful extended-hours read breaks the two-bar confirmation", async () => {
  const h = equityHarness(), at = Date.parse("2027-06-07T12:00:00Z"); let now = at, price = 100, fail = false;
  h.at(now); h.options.book = () => ({ stress: [equityEntry()], errors: [] });
  h.options.stockBars = async symbol => fail ? stockBars(symbol, at) : stockBars(symbol, now, price);
  await h.run(); price = 90; now += 5 * M; h.at(now); await h.run();
  expect(h.state().subjects["stock:FICX"]!.equity!.pending?.kind).toBe("step");
  fail = true; now += 10 * M; h.at(now); await h.run(); expect(h.state().subjects["stock:FICX"]!.equity!.pending).toBeNull();
  fail = false; now += 5 * M; h.at(now);
  expect((await h.run()).lines.some(l => l.includes("below the lowest price"))).toBe(false);
});
