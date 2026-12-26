import { tmpdir } from "node:os";
import "./fixtures/scoring-config";
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { config } from "../src/config";
import { cryptoMarket } from "../src/data/crypto";
import { withCachedData } from "../src/data/access";
import { EXCHANGE_FLOW_SOURCE, EXCHANGE_FLOW_URL, parseExchangeFlow, median, exchangeFlowDue, exchangeFlowView,
  refreshExchangeFlow, fetchExchangeFlow, readExchangeFlow, writeExchangeFlow, savedExchangeFlow, type ExchangeFlowState } from "../src/data/btc-exchange-flow";

const scratch = join(tmpdir(), "desk-stress"), DAY = 86_400_000, NOW = Date.parse("2026-12-03T10:00:00Z");
mkdirSync(scratch, { recursive: true });
const recorded = JSON.parse(readFileSync(join(import.meta.dir, "fixtures/btc-exchange-flow.json"), "utf8"));
function fixture(n = 61) {
  return { data: Array.from({ length: n }, (_, i) => ({ asset: "btc", time: new Date(NOW - (n - i) * DAY).toISOString().slice(0, 10) + "T00:00:00.000000000Z",
    FlowInExNtv: String(i === n - 1 ? 110 : i % 2 ? 10 : 30), FlowOutExNtv: "20", SplyExNtv: "1000" })) };
}
const blank = (): ExchangeFlowState => ({ version: 1, lastAttemptAt: null, day: null });

test("provider-shaped flow preserves the API UTC date, net direction, reserve and source", () => {
  const day = parseExchangeFlow(recorded);
  expect(day.date).toBe("2026-12-02"); expect(day.net).toBeCloseTo(5000.5, 7); expect(day.reserve).toBe(2710000.25);
  expect(day.source).toBe(EXCHANGE_FLOW_SOURCE); expect(day.netMultiple).toBeNull(); expect(day.sampleDays).toBe(2);
});

test("median is absolute net of the previous sixty days, excluding the current day", () => {
  expect(median([3, 1, 2])).toBe(2); expect(median([4, 1, 3, 2])).toBe(2.5); expect(median([])).toBeNull();
  const body = fixture(), day = parseExchangeFlow(body);
  expect(day.medianAbsNet).toBe(10); expect(day.netMultiple).toBe(9); expect(day.sampleDays).toBe(60);
  body.data.at(-1)!.FlowInExNtv = "10"; expect(parseExchangeFlow(body).netMultiple).toBe(-1);
  for (const r of body.data) r.FlowInExNtv = "20";
  expect(parseExchangeFlow(body).netMultiple).toBeNull();
});

test("invalid values, missing days, duplicate days and truncated pagination are rejected", () => {
  for (const value of ["", " ", "NaN", "-1", null]) {
    const body = fixture(); (body.data[0] as any).FlowInExNtv = value; expect(() => parseExchangeFlow(body)).toThrow();
  }
  const body = fixture(); body.data.splice(4, 1); expect(() => parseExchangeFlow(body)).toThrow();
  expect(() => parseExchangeFlow({ data: [recorded.data[0], recorded.data[0]] })).toThrow();
  expect(() => parseExchangeFlow({ ...recorded, next_page_url: "https://example.org/next" })).toThrow();
});

test("refresh is after 02:00 UTC, only when behind yesterday, with a thirty-minute attempt limit", async () => {
  let state = blank(), calls = 0, saves = 0;
  const run = (now: number, fail = false, dryRun = false) => refreshExchangeFlow({ root: scratch, now, signal: new AbortController().signal, dryRun,
    load: () => structuredClone(state), save: s => { state = structuredClone(s); saves++; }, fetchDay: async () => { calls++; if (fail) throw new Error("Synthetic outage"); return parseExchangeFlow(fixture()); } });
  const midnight = Date.parse("2026-12-03T00:00:00Z");
  await run(midnight + 2 * 3_600_000 - 1); expect(calls).toBe(0);
  await run(midnight + 2 * 3_600_000, true); expect(calls).toBe(1); expect(state.lastAttemptAt).toBe(midnight + 2 * 3_600_000);
  await run(midnight + 2.49 * 3_600_000); expect(calls).toBe(1);
  await run(midnight + 2.5 * 3_600_000); expect(calls).toBe(2); expect(state.day?.date).toBe("2026-12-02");
  expect(exchangeFlowDue(state, NOW)).toBe(false); const before = saves;
  state.day = null; await run(NOW, false, true); expect(saves).toBe(before); expect(state.day).toBeNull();
});

test("staleness keeps last date; atomic state is private and a corrupt file is not reset", () => {
  const state = { ...blank(), day: parseExchangeFlow(fixture()) }, dir = mkdtempSync(join(scratch, "flow-state-")), file = join(dir, "btc-exchange-flow.json");
  expect(exchangeFlowView(state, NOW + DAY).available).toBe(true);
  expect(exchangeFlowView(state, NOW + 2 * DAY)).toMatchObject({ available: false, lastDate: "2026-12-02" });
  writeExchangeFlow(dir, state); expect(readExchangeFlow(dir)).toEqual(state); expect(statSync(file).mode & 0o777).toBe(0o600);
  expect(savedExchangeFlow(dir, NOW + 2 * DAY).lastDate).toBe("2026-12-02");
  writeFileSync(file, "bad"); expect(() => readExchangeFlow(dir)).toThrow("not reset"); expect(readFileSync(file, "utf8")).toBe("bad");
});

test("free source request uses the chosen metrics and last seventy days through polite HTTP", async () => {
  const dir = mkdtempSync(join(scratch, "flow-http-")); let clock = Date.now(), calls = 0;
  const day = await fetchExchangeFlow(NOW, new AbortController().signal, { httpPolicy: { stateDir: dir, now: () => clock, sleep: async ms => { clock += ms; } }, fetch: (async (input, init) => {
    calls++; const url = new URL(String(input)); expect(url.origin + url.pathname).toBe(EXCHANGE_FLOW_URL);
    expect(url.searchParams.get("metrics")).toBe("FlowInExNtv,FlowOutExNtv,SplyExNtv"); expect(url.searchParams.get("assets")).toBe("btc");
    expect(url.searchParams.get("frequency")).toBe("1d"); expect(url.searchParams.get("end_time")).toBe("2026-12-02");
    expect(Date.parse(url.searchParams.get("end_time")!) - Date.parse(url.searchParams.get("start_time")!)).toBe(69 * DAY);
    expect(new Headers(init?.headers).get("User-Agent")).toContain("oml-desk"); return Response.json(fixture());
  }) as typeof fetch });
  expect(calls).toBe(1); expect(day.netMultiple).toBe(9);
});

test("cryptoMarket rereads flow on every cached call without fetching it", async () => {
  const cfg = config(), previous = cfg.dataDir, dir = mkdtempSync(join(scratch, "flow-crypto-")); cfg.dataDir = dir;
  try {
    mkdirSync(join(dir, "cache/crypto"), { recursive: true });
    writeFileSync(join(dir, "cache/crypto/market.json"), JSON.stringify({ at: Date.now(), data: { assets: [{ symbol: "BTC" }, { symbol: "ETH" }] } }));
    writeExchangeFlow(dir, { ...blank(), day: parseExchangeFlow(fixture()) });
    const first = await withCachedData(() => cryptoMarket());
    expect(first.cached).toBe(true); expect(first.assets[0]).toMatchObject({ symbol: "BTC", exchangeFlow: { lastDate: "2026-12-02", day: { net: 90 } } });
    const next = parseExchangeFlow(fixture()); next.net = -10; next.netMultiple = -1; writeExchangeFlow(dir, { ...blank(), day: next });
    const second = await withCachedData(() => cryptoMarket()); expect(second.assets[0]).toMatchObject({ exchangeFlow: { day: { net: -10 } } });
    expect(second.assets[1]).not.toHaveProperty("exchangeFlow");
  } finally { cfg.dataDir = previous; }
});
