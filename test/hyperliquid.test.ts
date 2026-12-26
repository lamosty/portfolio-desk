import "./fixtures/scoring-config";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { config, type DeskConfig } from "../src/config";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createHyperliquid, lastCompletedUsClose } from "../src/data/hyperliquid";
import { withCachedData } from "../src/data/access";

const WEEKEND = "2026-10-31T22:00:00Z";
const CLOSE = "2026-10-30T20:00:00.000Z";
const names = ["XYZ100", "SP500", "CL", "BRENTOIL", "GOLD", "FICX"];
const metadata = () => [{ universe: names.map(n => ({ name: `xyz:${n}` })) }, names.map(() => ({ markPx: "110", prevDayPx: "55" }))];
type RequestBody = { type: string; dex?: string; req?: { coin: string; interval: string; startTime: number; endTime: number } };

async function fixture(work: (f: { client: ReturnType<typeof createHyperliquid>; calls: RequestBody[]; setNow: (at: string) => void }) => Promise<void>,
  options: { response?: (body: RequestBody) => unknown; underlyingClose?: (symbol: string, date: string) => { date: string; price: number } | undefined; at?: string } = {}) {
  const stateDir = mkdtempSync(join(tmpdir(), "hyperliquid-test-"));
  let clock = Date.parse(options.at ?? WEEKEND), paceClock = Date.now();
  const calls: RequestBody[] = [];
  const client = createHyperliquid({ now: () => clock, httpPolicy: { stateDir, now: () => paceClock, sleep: async ms => { paceClock += ms; } },
    underlyingClose: options.underlyingClose ?? (() => undefined), fetch: (async (url, init) => {
    expect(String(url)).toBe("https://api.hyperliquid.xyz/info");
    expect(init?.method).toBe("POST");
    expect(init?.redirect).toBe("manual");
    expect(init?.signal).toBeInstanceOf(AbortSignal);
    expect(new Headers(init?.headers).has("Authorization")).toBe(false);
    const body = JSON.parse(String(init?.body)) as RequestBody;
    calls.push(body);
    if (options.response) return Response.json(options.response(body));
    if (body.type === "metaAndAssetCtxs") return Response.json(metadata());
    const req = body.req!;
    return Response.json([
      { s: req.coin, i: "5m", t: req.startTime, T: req.endTime - 1, c: "100" },
      { s: req.coin, i: "5m", t: req.endTime, T: req.endTime + 299999, c: "200" },
    ]);
  }) as typeof fetch });
  try {
    await work({ client, calls, setNow: at => { clock = Date.parse(at); } });
  } finally { rmSync(stateDir, { recursive: true, force: true }); }
}

test("last completed close handles weekends, overnight, holidays, early closes and DST", () => {
  for (const [at, expected] of [
    [WEEKEND, CLOSE],
    ["2026-11-02T08:00:00Z", CLOSE],
    ["2026-11-02T21:01:00Z", "2026-11-02T21:00:00.000Z"],
    ["2026-11-26T20:00:00Z", "2026-11-25T21:00:00.000Z"],
    ["2026-11-27T17:59:59Z", "2026-11-25T21:00:00.000Z"],
    ["2026-11-27T18:00:00Z", "2026-11-27T18:00:00.000Z"],
    ["2026-11-28T12:00:00Z", "2026-11-27T18:00:00.000Z"],
    ["2026-07-03T19:00:00Z", "2026-07-02T20:00:00.000Z"],
  ]) expect(lastCompletedUsClose(at!)?.at).toBe(expected);
  expect(lastCompletedUsClose("2029-01-01T12:00:00Z")).toBeUndefined();
  expect(lastCompletedUsClose("bad date")).toBeUndefined();
});

test("uses the perp candle ending at the US close, not the next candle or prevDayPx", async () => {
  await fixture(async ({ client, calls }) => {
    const quotes = await client.quotes(["FICX"]), row = quotes!.FICX!;
    expect(row).toMatchObject({ coin: "xyz:FICX", price: 110, at: new Date(WEEKEND).toISOString(), changeSinceUsClosePct: 10, usCloseAt: CLOSE,
      label: "Hyperliquid perpetual-contract price, not an exchange quote", basis: "Perpetual candle close at the last US regular-session close." });
    expect(row).not.toHaveProperty("prevDayPx");
    expect(calls).toEqual([{ type: "metaAndAssetCtxs", dex: "xyz" }, { type: "candleSnapshot", req: {
      coin: "xyz:FICX", interval: "5m", startTime: Date.parse(CLOSE) - 300000, endTime: Date.parse(CLOSE) } }]);
  });
});

test("exact stock matching and explicit index/commodity proxies retain the contract's own units", async () => {
  await fixture(async ({ client, calls }) => {
    const q = (await client.quotes(["qqq", "ZZZB", "SPY", "ZZZA", "USO", "BNO", "GLD", "IAU", "FICX", "FICY", "QQQM"]))!;
    for (const s of ["QQQ", "SPY"]) expect(q[s]).toMatchObject({ price: 110, proxy: "index perpetual, not this fund's price" });
    for (const s of ["USO", "BNO", "GLD", "IAU"]) expect(q[s]).toMatchObject({ price: 110, proxy: "commodity perpetual, not this fund's price" });
    expect(q.FICX).not.toHaveProperty("proxy");
    expect(q.FICY).toBeUndefined(); expect(q.QQQM).toBeUndefined();
    expect(q.ZZZA).toBeUndefined(); expect(q.ZZZB).toBeUndefined();
    expect(calls).toHaveLength(7); // One snapshot and one close per distinct contract.
    const market = await client.market();
    expect(market!.rows?.map(r => r.name)).toEqual(["Nasdaq 100", "S&P 500", "WTI", "Brent", "Gold"]);
    expect(calls).toHaveLength(7);
  });
});

test("configured fund proxies reproduce generic index mappings without changing USD instruments", async () => {
  config().hyperliquid = { proxies: { ZZZA: "SP500", ZZZB: "XYZ100" } };
  await fixture(async ({ client, calls }) => {
    const quotes = (await client.quotes(["ZZZA", "ZZZB", "SPY", "QQQ"]))!;
    expect(quotes.ZZZA).toEqual(quotes.SPY!);
    expect(quotes.ZZZB).toEqual(quotes.QQQ!);
    expect(quotes.ZZZA).toMatchObject({ coin: "xyz:SP500", price: 110, changeSinceUsClosePct: 10, proxy: "index perpetual, not this fund's price" });
    expect(calls).toHaveLength(3);
  });
});

test("configured stock proxies have a neutral label", async () => {
  config().hyperliquid = { proxies: { ZZZC: "FICX" } };
  await fixture(async ({ client }) => {
    const quotes = (await client.quotes(["ZZZC", "FICX"]))!;
    expect(quotes.ZZZC).toEqual({ ...quotes.FICX!, proxy: "perpetual proxy" });
    expect(quotes.ZZZC).toMatchObject({ coin: "xyz:FICX", price: 110, changeSinceUsClosePct: 10 });
  });
});

test("fallback compares the same session's underlying close and names the contract gap", async () => {
  const seen: string[] = [];
  await fixture(async ({ client }) => {
    const q = (await client.quotes(["QQQ", "FICX"]))!;
    expect(q.QQQ).toMatchObject({ changeSinceUsClosePct: 25, usCloseAt: CLOSE });
    expect((q.QQQ as any).basis).toContain("^NDX, 2026-10-30");
    expect((q.QQQ as any).basis).toContain("contract/underlying gap");
    expect(q.FICX).toMatchObject({ changeSinceUsClosePct: null });
    expect(seen).toEqual(["^NDX", "FICX"]);
  }, { response: b => b.type === "metaAndAssetCtxs" ? metadata() : [], underlyingClose: (symbol, date) => {
    seen.push(symbol); return { date: symbol === "FICX" ? "2026-10-29" : date, price: 88 };
  } });
});

test("wrong-coin, wrong-end, duplicate and non-finite candle closes never become the baseline", async () => {
  for (const variant of ["coin", "end", "duplicate", "price"]) await fixture(async ({ client }) => {
    expect((await client.quotes(["FICX"]))!.FICX).toMatchObject({ changeSinceUsClosePct: null });
  }, { response: b => {
    if (b.type === "metaAndAssetCtxs") return metadata();
    const r = b.req!, c = { s: variant === "coin" ? "xyz:OTHER" : r.coin, i: "5m", t: r.startTime,
      T: variant === "end" ? r.endTime : r.endTime - 1, c: variant === "price" ? "Infinity" : "100" };
    return variant === "duplicate" ? [c, c] : [c];
  } });
});

test("unavailable API and malformed metadata give a clean cached reason without leaked error text", async () => {
  for (const mode of ["throw", "length", "price"]) await fixture(async ({ client, calls }) => {
    const q = (await client.quotes(["FICX"]))!.FICX!;
    expect(q).toMatchObject({ unavailable: "Hyperliquid public prices unavailable (request failed or invalid response)." });
    expect(await client.market()).toHaveProperty("unavailable");
    expect(calls).toHaveLength(1);
  }, { response: () => {
    if (mode === "throw") throw Error("private provider response details");
    if (mode === "length") return [{ universe: [{ name: "xyz:FICX" }] }, []];
    return [{ universe: [{ name: "xyz:FICX" }] }, [{ markPx: "NaN" }]];
  } });
});

test("one-minute snapshot cache keeps receipt time; close cache survives refresh but changes per session", async () => {
  await fixture(async ({ client, calls, setNow }) => {
    const first = (await client.quotes(["FICX"]))!.FICX;
    setNow("2026-10-31T22:00:59Z");
    expect((await client.quotes(["FICX"]))!.FICX).toEqual(first); expect(calls).toHaveLength(2);
    setNow("2026-10-31T22:01:00Z");
    expect((await client.quotes(["FICX"]))!.FICX).toHaveProperty("at", "2026-10-31T22:01:00.000Z");
    expect(calls).toHaveLength(3);
    setNow("2026-11-02T22:00:00Z");
    expect((await client.quotes(["FICX"]))!.FICX).toHaveProperty("usCloseAt", "2026-11-02T21:00:00.000Z");
    expect(calls).toHaveLength(5);
  });
});

test("concurrent reads share both metadata and candle requests", async () => {
  await fixture(async ({ client, calls }) => {
    await Promise.all([client.quotes(["QQQ"]), client.quotes(["QQQ"])]);
    expect(calls).toHaveLength(2);
  });
});

test("closed-session blocks appear overnight, on holidays and after early close, never in regular hours", async () => {
  await fixture(async ({ client, calls, setNow }) => {
    for (const at of ["2026-11-02T14:30:00Z", "2026-11-02T20:59:59Z", "2026-11-27T17:59:59Z"]) {
      setNow(at); expect(await client.quotes(["FICX"])).toBeUndefined(); expect(await client.market()).toBeUndefined();
    }
    expect(calls).toHaveLength(0);
    for (const at of ["2026-11-02T08:00:00Z", "2026-11-26T17:00:00Z", "2026-11-27T18:00:00Z"]) {
      setNow(at); expect(await client.market()).toHaveProperty("rows");
    }
  });
});

test("stored-only reads never fetch or poison a later live read", async () => {
  await fixture(async ({ client, calls }) => {
    expect(await withCachedData(() => client.market())).toHaveProperty("unavailable");
    expect(calls).toHaveLength(0);
    await client.market(); expect(calls).toHaveLength(6);
    await withCachedData(() => client.market()); expect(calls).toHaveLength(6);
    expect((await withCachedData(() => client.quotes(["FICX"])))!.FICX).toMatchObject({ changeSinceUsClosePct: null });
    expect(calls).toHaveLength(6);
  });
});

test("quotes and market expose the supplemental blocks only outside regular hours", async () => {
  const child = Bun.spawn([process.execPath, "run", "test/fixtures/hyperliquid-tools-probe.ts"], { stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  expect(err).toBe(""); expect(code).toBe(0);
  expect(out.trim()).toBe("Tool integration passed with synthetic data and no external requests.");
});

let previousHyperliquid: DeskConfig["hyperliquid"];
beforeEach(() => { previousHyperliquid = config().hyperliquid; config().hyperliquid = undefined; });
afterEach(() => { config().hyperliquid = previousHyperliquid; });
