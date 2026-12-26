import { tmpdir } from "node:os";
import "./fixtures/scoring-config";
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { config } from "../src/config";
import { cryptoMarket } from "../src/data/crypto";
import { withCachedData } from "../src/data/access";
import { BTC_HOLDERS_URL, BTC_HOLDER_SERIES, btcHoldersDue, btcHoldersView, emptyBtcHolders, emptyHoldersView,
  fetchHolderSeries, formatBtcHolders, mergeHolderSeries, parseHolderSeries, readBtcHolders, refreshBtcHolders,
  savedBtcHolders, writeBtcHolders, type BtcHoldersState, type HolderPoint, type HolderSeries } from "../src/data/btc-holders";

const scratch = join(tmpdir(), "desk-holders"), HOUR = 3_600_000, DAY = 24 * HOUR, NOW = Date.parse("2026-12-03T10:00:00Z");
mkdirSync(scratch, { recursive: true });
const temp = () => mkdtempSync(join(scratch, "holders-")), signal = () => new AbortController().signal;
const date = (at: number) => new Date(at).toISOString().slice(0, 10);
const keys = Object.keys(BTC_HOLDER_SERIES) as HolderSeries[];
// Every observation below is fictional. No provider data is recorded or redistributed.
const row = (key: HolderSeries, d: string, value: unknown) => ({ d, unixTs: Date.parse(d) / 1000, [BTC_HOLDER_SERIES[key].field]: value });
function populated(): BtcHoldersState {
  const state = emptyBtcHolders();
  for (const key of keys) state.series[key] = [["2026-11-02", 900], ["2026-12-02", 1000]];
  return state;
}
function harness(initial = emptyBtcHolders()) {
  let state = structuredClone(initial), saves: BtcHoldersState[] = [];
  const calls: { key: HolderSeries; latest: string | null }[] = [];
  let fail: HolderSeries | undefined;
  const run = (now = NOW, dryRun = false) => refreshBtcHolders({ root: scratch, now, dryRun, signal: signal(),
    load: () => state, save: s => { state = structuredClone(s); saves.push(state); },
    fetchSeries: async (key, latest) => {
      expect(saves.length > 0 || dryRun).toBe(true);
      calls.push({ key, latest }); if (key === fail) throw new Error("Synthetic refusal");
      return [["2026-12-02", 1000]];
    } });
  return { run, state: () => state, saves: () => saves, calls, fail: (key: HolderSeries | undefined) => { fail = key; } };
}

test("API arrays accept finite numbers or decimal strings and reject bad dates or values", () => {
  for (const key of keys) {
    expect(parseHolderSeries([row(key, "2026-12-02", "1000.5"), row(key, "2026-12-01", 900)], key))
      .toEqual([["2026-12-01", 900], ["2026-12-02", 1000.5]]);
    // The live history has scattered null days; they are gaps, while a reply holding only nulls is no reading.
    expect(parseHolderSeries([row(key, "2026-11-30", 800), row(key, "2026-12-01", null), row(key, "2026-12-02", 1000)], key))
      .toEqual([["2026-11-30", 800], ["2026-12-02", 1000]]);
    for (const value of ["", " ", "nonsense", "NaN", "Infinity", "0x10", -1, Infinity, NaN, true, null, {}, []])
      expect(() => parseHolderSeries([row(key, "2026-12-02", value)], key)).toThrow();
    for (const d of ["2026-02-30", "2026-13-01", "02-12-2026", "2026-12-02T00:00:00Z"])
      expect(() => parseHolderSeries([row(key, d, 1000)], key)).toThrow();
    expect(() => parseHolderSeries({ data: [row(key, "2026-12-02", 1000)] }, key)).toThrow();
    expect(() => parseHolderSeries([], key)).toThrow();
    expect(() => parseHolderSeries([{ d: "2026-12-02" }], key)).toThrow();
  }
});

test("merge retains complete history in date order with new corrections winning once per date", () => {
  const old: HolderPoint[] = [["2022-12-03", 500], ["2026-11-30", 800], ["2026-12-01", 900]];
  const fresh: HolderPoint[] = [["2026-12-02", 1000], ["2026-11-30", 850], ["2026-11-30", 875]];
  expect(mergeHolderSeries(old, fresh)).toEqual([["2022-12-03", 500], ["2026-11-30", 875], ["2026-12-01", 900], ["2026-12-02", 1000]]);
  expect(old[1]?.[1]).toBe(800);
  expect(parseHolderSeries(fresh.map(([d, v]) => row("longTerm", d, v)), "longTerm")).toHaveLength(2);
});

test("refresh waits until 04:00 UTC, lacks yesterday, and spaces attempts by six hours", async () => {
  const h = harness(), four = Date.parse("2026-12-03T04:00:00Z"); h.fail("longTerm");
  await h.run(four - 1); expect(h.calls).toEqual([]); expect(h.saves()).toEqual([]);
  await h.run(four); expect(h.calls).toHaveLength(1); expect(h.state().lastAttemptAt).toBe(four);
  await h.run(four + 6 * HOUR - 1); expect(h.calls).toHaveLength(1);
  h.fail(undefined); await h.run(four + 6 * HOUR); expect(h.calls).toHaveLength(4);
  expect(btcHoldersDue(h.state(), NOW)).toBe(false);
  const current = populated(); current.series.longTerm.push(["2026-12-03", 1100]);
  expect(btcHoldersDue(current, NOW)).toBe(false);
  current.series.longTerm = [["2026-12-03", 1100]];
  expect(btcHoldersDue(current, NOW)).toBe(true); // A later point does not fill the missing UTC day.
});

test("only missing series are fetched; attempt is saved first and partial success survives a failure", async () => {
  const state = populated(); state.series.longTerm = [["2022-12-03", 500], ["2026-12-01", 900]]; state.series.over10k = [];
  const h = harness(state); h.fail("over10k");
  const view = await h.run();
  expect(h.calls).toEqual([{ key: "longTerm", latest: "2026-12-01" }, { key: "over10k", latest: null }]);
  expect(h.saves()[0]?.series.longTerm.at(-1)?.[0]).toBe("2026-12-01");
  expect(h.saves()[0]?.lastAttemptAt).toBe(NOW);
  expect(h.state().series.longTerm).toEqual([["2022-12-03", 500], ["2026-12-01", 900], ["2026-12-02", 1000]]);
  expect(h.state().series.big1kTo10k).toEqual(state.series.big1kTo10k); expect(view.series.over10k.available).toBe(false);
});

test("a dry run fetches and previews without changing even the injected saved state", async () => {
  const h = harness(), before = structuredClone(h.state());
  expect((await h.run(NOW, true)).series.longTerm).toMatchObject({ date: "2026-12-02", value: 1000 });
  expect(h.calls).toHaveLength(3); expect(h.saves()).toEqual([]); expect(h.state()).toEqual(before);
});

test("view finds the exact thirty-day base or nearest earlier point within three days", () => {
  const state = populated();
  expect(btcHoldersView(state, NOW).series.longTerm).toEqual({ available: true, date: "2026-12-02", value: 1000, change30d: 100 });
  state.series.longTerm = [["2026-10-30", 850], ["2026-11-01", 900], ["2026-11-03", 950], ["2026-12-02", 1000]];
  expect(btcHoldersView(state, NOW).series.longTerm.change30d).toBe(100);
  state.series.longTerm.splice(1, 1); expect(btcHoldersView(state, NOW).series.longTerm.change30d).toBe(150);
  state.series.longTerm[0] = ["2026-10-29", 800]; expect(btcHoldersView(state, NOW).series.longTerm.change30d).toBeNull();
  expect(btcHoldersView(state, NOW + 2 * DAY).series.longTerm.available).toBe(true);
  expect(btcHoldersView(state, NOW + 3 * DAY).series.longTerm).toMatchObject({ available: false, date: "2026-12-02" });
  expect(btcHoldersView(state, NOW - 2 * DAY).series.longTerm.available).toBe(false);
});

test("snapshot formatting labels missing series, dates, and unavailable changes without inventing zeros", () => {
  const state = populated(); state.series.over10k = [];
  const text = formatBtcHolders(btcHoldersView(state, NOW));
  expect(text).toContain("Holders (BGeometrics, 2 Dec): long-term holders 1,000 BTC, 30 days +100");
  expect(text).toContain("over 10,000 BTC unavailable."); expect(text).toContain("fresh custodian wallets can look like buying");
  state.series.big1kTo10k = [["2026-12-01", 800]];
  expect(formatBtcHolders(btcHoldersView(state, NOW))).toContain("800, 30 days unavailable (1 Dec)");
  expect(formatBtcHolders(btcHoldersView(state, NOW + 4 * DAY))).toBe("Holders: unavailable; last date 2026-12-02.");
  expect(formatBtcHolders(emptyHoldersView())).toBe("Holders: unavailable; last date unavailable.");
});

test("state writes atomically with private permissions; corrupt, duplicate and unsorted files are retained", async () => {
  const root = temp(), file = join(root, "btc-holders.json"), state = populated();
  expect(readBtcHolders(root)).toEqual(emptyBtcHolders());
  writeBtcHolders(root, state); expect(readBtcHolders(root)).toEqual(state); expect(statSync(file).mode & 0o777).toBe(0o600);
  expect(readdirSync(root)).toEqual(["btc-holders.json"]);
  const many = emptyBtcHolders(); many.series.longTerm = Array.from({ length: 1600 }, (_, i) => [date(NOW - (1601 - i) * DAY), i]);
  writeBtcHolders(root, many); expect(readBtcHolders(root).series.longTerm).toHaveLength(1600);
  for (const raw of ["bad JSON", "{}", JSON.stringify({ ...state, series: { ...state.series, longTerm: [...state.series.longTerm].reverse() } }),
    JSON.stringify({ ...state, series: { ...state.series, longTerm: [state.series.longTerm[0], state.series.longTerm[0]] } })]) {
    writeFileSync(file, raw); expect(() => readBtcHolders(root)).toThrow("not reset"); let calls = 0;
    await expect(refreshBtcHolders({ root, now: NOW, signal: signal(), fetchSeries: async () => { calls++; return []; } })).rejects.toThrow("not reset");
    expect(calls).toBe(0); expect(readFileSync(file, "utf8")).toBe(raw); expect(savedBtcHolders(root, NOW)).toEqual(emptyHoldersView());
  }
});

test("polite GET fetches full history first and seven-day overlap thereafter with a bounded public request", async () => {
  const root = temp(), urls: URL[] = []; let clock = Date.now();
  const options = { httpPolicy: { stateDir: root, now: () => clock, sleep: async (ms: number) => { clock += ms; } }, fetch: (async (input, init) => {
    const url = new URL(String(input)); urls.push(url); expect(init?.signal).toBeDefined();
    expect(new Headers(init?.headers).get("User-Agent")).toContain("oml-desk");
    expect(new Headers(init?.headers).get("Accept")).toBe("application/json");
    expect(new Headers(init?.headers).has("Authorization")).toBe(false);
    const key = keys.find(k => BTC_HOLDER_SERIES[k].path === url.pathname)!;
    return Response.json([row(key, "2022-12-03", 500), row(key, "2026-12-02", "1000")]);
  }) as typeof fetch };
  for (const key of keys) {
    expect(await fetchHolderSeries(key, null, NOW, signal(), options)).toHaveLength(2);
    expect(urls.at(-1)?.origin + urls.at(-1)!.pathname).toBe(BTC_HOLDERS_URL + BTC_HOLDER_SERIES[key].path);
    expect(urls.at(-1)?.search).toBe("");
  }
  await fetchHolderSeries("longTerm", "2026-12-01", NOW, signal(), options);
  expect(urls.at(-1)?.searchParams.get("startday")).toBe("2026-11-24"); expect(urls.at(-1)?.searchParams.get("endday")).toBe("2026-12-02");
});

test("HTTP 429 and malformed responses stop later series calls and retain the saved history", async () => {
  for (const failure of ["429", "bad date", "bad value", "future", "network"]) {
    const root = temp(), state = emptyBtcHolders(); let clock = Date.now(), calls = 0;
    state.series.longTerm = [["2022-12-03", 500]];
    const fetchSeries: typeof fetchHolderSeries = (key, latest, now, s) => fetchHolderSeries(key, latest, now, s, {
      httpPolicy: { stateDir: root, now: () => clock, sleep: async ms => { clock += ms; } }, fetch: (async () => {
        calls++;
        if (failure === "network") throw new Error("Synthetic network failure");
        if (failure === "429") return new Response("Synthetic quota refusal", { status: 429 });
        return Response.json([row(key, failure === "bad date" ? "not-a-date" : failure === "future" ? "2026-12-04" : "2026-12-02", failure === "bad value" ? null : 1000)]);
      }) as unknown as typeof fetch,
    });
    const view = await refreshBtcHolders({ root, now: NOW, signal: signal(), load: () => state, save: s => writeBtcHolders(root, s), fetchSeries });
    expect(calls).toBe(1); expect(view.series.longTerm.date).toBe("2022-12-03");
    expect(readBtcHolders(root)).toEqual({ ...state, lastAttemptAt: NOW }); expect(state.lastAttemptAt).toBeNull();
  }
});

test("an already aborted attempt spends no requests", async () => {
  const h = harness(); let calls = 0;
  await refreshBtcHolders({ root: scratch, now: NOW, signal: AbortSignal.abort(), load: h.state, save: () => {},
    fetchSeries: async () => { calls++; return []; } });
  expect(calls).toBe(0);
});

test("crypto rereads saved holders on every cache hit, attaches only to BTC, and never fetches them", async () => {
  const cfg = config(), previous = cfg.dataDir, root = temp(); cfg.dataDir = root;
  try {
    mkdirSync(join(root, "cache/crypto"), { recursive: true });
    writeFileSync(join(root, "cache/crypto/market.json"), JSON.stringify({ at: Date.now(), data: { assets: [{ symbol: "BTC" }, { symbol: "ETH" }] } }));
    const state = populated(); writeBtcHolders(root, state);
    const first = await withCachedData(() => cryptoMarket());
    expect(first.cached).toBe(true); expect(first.assets[0]).toMatchObject({ symbol: "BTC", holders: { source: "BGeometrics", series: { longTerm: { value: 1000, change30d: 100 } } } });
    state.series.longTerm.at(-1)![1] = 1100; writeBtcHolders(root, state);
    const second = await withCachedData(() => cryptoMarket()); expect(second.assets[0]).toMatchObject({ holders: { series: { longTerm: { value: 1100, change30d: 200 } } } });
    expect(second.assets[1]).not.toHaveProperty("holders");
    expect(await cryptoMarket()).toMatchObject({ cached: true, assets: [{ symbol: "BTC", holders: { series: { longTerm: { value: 1100 } } } }, { symbol: "ETH" }] });
    const file = join(root, "btc-holders.json"); writeFileSync(file, "bad JSON");
    const broken = await withCachedData(() => cryptoMarket()); expect(broken.assets[0]).toMatchObject({ holders: emptyHoldersView() });
    expect(readFileSync(file, "utf8")).toBe("bad JSON");
  } finally { cfg.dataDir = previous; }
});
