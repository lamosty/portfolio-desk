import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { OptionRow } from "../src/data/marketdata";
import { buildPositioningSet, endOfWeekExpiry, extendedRow, freshChain, monthlyWeek, optionsMeasures, pickPeers, type OptionsRow } from "../src/calc/positioning-record";
import { extendedRead, fundCheck, recordBlock, shortRead, type ShortRecordRow } from "../src/calc/positioning-read";
import type { Bar } from "../src/data/bars";
import { HEALTH_STORES, sweepHealth } from "../src/health-sweep";

const unix = (iso: string) => Date.parse(iso) / 1000;

test("the set is holdings, their peers and the funds on either, in priority order; no watchlist, theme members or group funds", () => {
  const dates = Array.from({ length: 130 }, (_, i) => `D${String(i).padStart(3, "0")}`);
  const base = new Map(dates.map((d, i) => [d, i % 2 ? 0.01 : -0.01]));
  // Each peer flips the sign on a growing, nested set of falling days, so its correlation drops in order.
  const flipped = (k: number, from = 10) => new Map(dates.slice(from).map((d, i) => [d, i % 2 === 0 && i / 2 < k ? 0.01 : base.get(d)!]));
  const returns: Record<string, Map<string, number>> = { FICX: base, FICH: new Map(dates.slice(40).map(d => [d, base.get(d)!])) };
  ["FICA", "FICB", "FICC", "FICD", "FICE", "FICF", "FICG"].forEach((s, i) => { returns[s] = flipped(i * 3); });
  const returnsOf = (s: string) => returns[s] ?? new Map<string, number>();
  expect(pickPeers("FICX", ["FICX", "FICG", "FICA", "FICH", "FICB", "FICC", "FICD", "FICE", "FICF", "FICZ"], returnsOf))
    .toEqual(["FICA", "FICB", "FICC", "FICD", "FICE", "FICF"]);

  const set = buildPositioningSet({ builtAt: "2026-12-04T21:30:00.000Z", holdings: ["FICY", "FICX", "ficx"], skippedHoldings: 1,
    themes: { big: ["FICX", "FICA", "FICB", "FICC", "FICD", "FICE", "FICF", "FICG", "FICH", "FIC.X"], tiny: ["FICY", "FICZ", "FICS"], other: ["FICT"] },
    // FICK is on a peer of FICX, FICM on the configured peer FICZ, FICN on a holding that is also a peer; FICO on nobody in the set.
    funds: [{ fund: "FICL", underlying: "FICX", leverage: 2 }, { fund: "FICK", underlying: "fica", leverage: -1 }, { fund: "FICM", underlying: "FICZ", leverage: 2 },
      { fund: "FICN", underlying: "FICY", leverage: 2 }, { fund: "FICO", underlying: "FICT", leverage: 2 }, { fund: "FICL", underlying: "FICX", leverage: 2 }],
    peers: { FICY: ["FICZ", "FICY", "FICX"] }, returnsOf });
  // Holdings first; then per holding its own funds, its peers and the funds on those peers; a name keeps its first place.
  expect(set.names).toEqual(["FICX", "FICY", "FICL", "FICA", "FICB", "FICC", "FICD", "FICE", "FICF", "FICK", "FICN", "FICZ", "FICM"]);
  for (const outside of ["FICG", "FICH", "FICS", "FICT", "FICO"]) expect(set.names).not.toContain(outside);
  expect(set).not.toHaveProperty("groups");
  // The block names only a holding's own funds; the configured peers replace the correlation pick.
  expect(set.holdings.FICX).toEqual({ peers: ["FICA", "FICB", "FICC", "FICD", "FICE", "FICF"], peerSource: "correlation", funds: ["FICL"] });
  expect(set.holdings.FICY).toEqual({ peers: ["FICZ", "FICX"], peerSource: "config", funds: ["FICN"] });
  expect(set.skippedHoldings).toBe(1);
});

test("a set file written before the narrowing still loads, as its group A", () => {
  const { dir, live } = folder();
  try {
    mkdirSync(join(live, "positioning"), { recursive: true });
    const file = join(live, "positioning", "set.json");
    writeFileSync(file, JSON.stringify({ builtAt: "2026-12-04T21:30:00.000Z", session: "2026-12-04", skippedHoldings: 0,
      groups: { A: ["FICX", "FICL", "FICQ"], B: ["FICR"], C: ["FICS"] }, holdings: { FICX: { peers: [], peerSource: "config", funds: ["FICL"], groupFunds: ["FICQ"] } } }));
    const read = (): { names: string[]; groups?: unknown } => {
      const r = Bun.spawnSync({ cmd: [process.execPath, "-e", "import {readPositioningSet} from './src/data/positioning-record';console.log(JSON.stringify(readPositioningSet()))"],
        cwd: join(import.meta.dir, ".."), env: { TMPDIR: process.env.TMPDIR!, PATH: process.env.PATH!, HOME: dir, DESK_DATA_DIR: live, OML_DIR: join(dir, "absent"), DESK_ENV_FILE: join(dir, "absent.env") } });
      if (r.exitCode !== 0) throw new Error(r.stderr.toString());
      return JSON.parse(r.stdout.toString().trim().split("\n").at(-1)!);
    };
    const old = read();
    expect(old.names).toEqual(["FICX", "FICL", "FICQ"]);
    expect(old).not.toHaveProperty("groups");
    writeFileSync(file, JSON.stringify({ builtAt: "2026-12-05T21:30:00.000Z", session: "2026-12-05", skippedHoldings: 0, names: ["FICX", "FICL"],
      holdings: { FICX: { peers: [], peerSource: "config", funds: ["FICL"] } } }));
    expect(read().names).toEqual(["FICX", "FICL"]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a chain counts for the session only from its regular close, including early closes", () => {
  expect(freshChain("2026-12-04T21:00:00.000Z", "2026-12-04")).toBe(true);
  expect(freshChain("2026-12-04T20:59:00.000Z", "2026-12-04")).toBe(false);
  expect(freshChain("2026-11-27T18:00:00.000Z", "2026-11-27")).toBe(true);
  expect(freshChain("2026-11-27T17:59:00.000Z", "2026-11-27")).toBe(false);
  expect(freshChain(undefined, "2026-12-04")).toBe(false);
  expect(freshChain("2026-12-05T21:00:00.000Z", "2026-12-05")).toBe(false);
});

test("week-end and monthly expiries follow the trading calendar", () => {
  expect(endOfWeekExpiry("2026-12-04")).toBe(true);
  expect(endOfWeekExpiry("2026-12-03")).toBe(false);
  expect(endOfWeekExpiry("2027-03-25")).toBe(true);
  expect(endOfWeekExpiry("2027-03-26")).toBe(false);
  expect(endOfWeekExpiry("2026-12-05")).toBe(false);
  expect(monthlyWeek("2026-12-18")).toBe(true);
  expect(monthlyWeek("2026-12-14")).toBe(true);
  expect(monthlyWeek("2026-12-11")).toBe(false);
  expect(monthlyWeek("2027-01-15")).toBe(true);
});

const row = (expiration: string, side: "call" | "put", strike: number, bid: number, ask: number, volume: number, openInterest: number,
  extra: Partial<OptionRow> = {}) => ({ optionSymbol: `FICX-${expiration}-${side}-${strike}`, expiration, dte: 0, side, strike, bid, ask, volume, openInterest,
  underlyingPrice: 100, multiplier: 100, multiplierSource: "standard_contract_filter", ...extra }) as unknown as OptionRow;

test("the stored measures: totals, priced moves, the put-call price and the busiest contracts", () => {
  const rows = [
    row("2026-12-04", "call", 100, 0.9, 1.1, 200, 300, { updated: "2026-12-04T20:00:00.000Z", underlyingPrice: 99 }),
    row("2026-12-04", "put", 100, 0.9, 1.1, 100, 200),
    row("2026-12-11", "call", 100, 1.9, 2.1, 80, 400, { updated: "2026-12-04T21:00:00.000Z" }),
    row("2026-12-11", "put", 100, 1.9, 2.1, 160, 300),
    row("2026-12-11", "call", 95, 5.9, 6.1, 0, 50),
    row("2026-12-18", "call", 100, 2.9, 3.1, 50, 200),
    row("2026-12-18", "put", 100, 2.4, 2.6, 40, 100),
    row("2027-01-15", "call", 100, 4.4, 4.6, 20, 300, { delta: 0.52, iv: 0.32 }),
    row("2027-01-15", "put", 100, 3.9, 4.1, 10, 200, { delta: -0.48, iv: 0.35 }),
    row("2027-01-15", "put", 90, 1.5, 1.7, 100, 500, { delta: -0.24, iv: 0.4 }),
    row("2027-01-15", "call", 110, 1.0, 1.2, 130, 360, { delta: 0.26, iv: 0.3 }),
    row("2027-01-15", "put", 85, 0.8, 1.0, 60, 200, { delta: -0.15, iv: 0.45 }),
  ];
  const m = optionsMeasures(rows, "2026-12-04");
  expect(m.newestQuoteAt).toBe("2026-12-04T21:00:00.000Z");
  expect(m.price).toBe(100);
  expect([m.callVolume, m.putVolume, m.callOpenInterest, m.putOpenInterest]).toEqual([480, 470, 1610, 1500]);
  expect(m.expiries.map(e => e.expiry)).toEqual(["2026-12-04", "2026-12-11", "2026-12-18", "2027-01-15"]);
  expect(m.expiries[1]).toEqual({ expiry: "2026-12-11", callVolume: 80, putVolume: 160, callOpenInterest: 450, putOpenInterest: 300 });
  expect(m.pricedMoves).toEqual([
    { expiry: "2026-12-11", kind: "weekly", strike: 100, movePct: 4 },
    { expiry: "2026-12-18", kind: "weekly", strike: 100, movePct: 5.5 },
    { expiry: "2027-01-15", kind: "monthly", strike: 100, movePct: 8.5 },
  ]);
  expect(m.putCall).toEqual({ expiry: "2027-01-15", put: { strike: 90, delta: -0.24, iv: 0.4, mid: 1.6 }, call: { strike: 110, delta: 0.26, iv: 0.3, mid: 1.1 },
    ivDifference: 0.1, midRatio: 1.455 });
  expect(m.busiest.map(b => [b.expiry, b.side, b.strike, b.premium])).toEqual([
    ["2026-12-11", "put", 100, 32000], ["2026-12-04", "call", 100, 20000], ["2026-12-11", "call", 100, 16000],
    ["2027-01-15", "put", 90, 16000], ["2026-12-18", "call", 100, 15000],
  ]);
  expect(m.busiest[0]).toMatchObject({ volume: 160, openInterest: 300 });
});

test("a chain with only monthly week-ends has no weekly moves", () => {
  const m = optionsMeasures([row("2026-12-18", "call", 100, 2.9, 3.1, 1, 1), row("2026-12-18", "put", 100, 2.4, 2.6, 1, 1)], "2026-12-04");
  expect(m.pricedMoves).toEqual([{ expiry: "2026-12-18", kind: "monthly", strike: 100, movePct: 5.5 }]);
});

const bars = (() => {
  const at = ["2026-12-03T23:00:00Z", "2026-12-04T09:00:00Z", "2026-12-04T14:00:00Z", "2026-12-04T14:30:00Z", "2026-12-04T20:30:00Z", "2026-12-04T21:00:00Z", "2026-12-05T00:30:00Z"];
  return { s: "ok", t: at.map(unix), o: [9, 10, 11, 12, 13, 14, 15], c: [9.5, 10.5, 11.5, 12.5, 13.5, 14.5, 15.5], v: [5, 100, 200, 300, 400, 500, 600] };
})();

test("extended hours split into before and after the session; unfinished bars wait", () => {
  const done = extendedRow(bars, "2026-12-04", "evening", "2026-12-05T01:00:00.000Z");
  expect(done.pre).toEqual([{ minute: 240, open: 10, close: 10.5, volume: 100 }, { minute: 540, open: 11, close: 11.5, volume: 200 }]);
  expect(done.post).toEqual([{ minute: 960, open: 14, close: 14.5, volume: 500 }, { minute: 1170, open: 15, close: 15.5, volume: 600 }]);
  expect([done.regularOpen, done.regularClose, done.eveningComplete]).toEqual([12, 13.5, true]);
  const early = extendedRow(bars, "2026-12-04", "evening", "2026-12-05T00:45:00.000Z");
  expect(early.post.map(b => b.minute)).toEqual([960]);
  expect(early.eveningComplete).toBe(false);
});

// The collector runs in a child process with a fixed clock, a fake provider and its own data folder.
const chain = (updated: string) => {
  const legs = [["call", 1.9, 2.1, 80, 400], ["put", 1.9, 2.1, 160, 300]] as const;
  return { s: "ok", optionSymbol: legs.map(([side]) => `FICX261211${side === "call" ? "C" : "P"}00100000`), expiration: legs.map(() => unix("2026-12-11T21:00:00Z")),
    dte: legs.map(() => 7), side: legs.map(l => l[0]), strike: legs.map(() => 100), iv: legs.map(() => 0.3), delta: legs.map(l => l[0] === "call" ? 0.5 : -0.5),
    openInterest: legs.map(l => l[4]), volume: legs.map(l => l[3]), underlyingPrice: legs.map(() => 100), updated: legs.map(() => unix(updated)),
    bid: legs.map(l => l[1]), ask: legs.map(l => l[2]) };
};
const fresh = { body: chain("2026-12-04T21:00:00Z") }, stale = { body: chain("2026-12-04T20:59:00Z") };
type Reply = { status?: number; body: unknown; headers?: Record<string, string> };
const finraPartitions = { partitionFields: ["settlementDate"], availablePartitions: [{ partitions: ["2026-11-14"] }, { partitions: ["2026-11-28"] }] };
const finraRow = (symbolCode: string, settlementDate: string, shares: number, adv: number, dtc: number, revisionFlag: string | null = null) => ({ symbolCode,
  issueName: `Fictex ${symbolCode}`, marketClassCode: "NNM", currentShortPositionQuantity: shares, averageDailyVolumeQuantity: adv, daysToCoverQuantity: dtc,
  settlementDate, revisionFlag, stockSplitFlag: null });
const finraRows = [finraRow("FICX", "2026-11-28", 1_200_000, 500_000, 2.4), finraRow("FICX", "2026-11-14", 1_000_000, 500_000, 2),
  finraRow("FICY", "2026-11-28", 50_000, 100_000, 1, "R")];

function folder() {
  const dir = mkdtempSync(join(tmpdir(), "desk-positioning-")), live = join(dir, "live");
  mkdirSync(join(live, "logs"), { recursive: true });
  writeFileSync(join(live, "desk.config.json"), JSON.stringify({ marketdata: { dailyBudget: 9000, reserveFloor: 1500 } }));
  return { dir, live };
}
test("the set's holdings are the US-dollar shares in the saved account book; a missing book warns and collects no holdings", () => {
  const { dir, live } = folder();
  try {
    const pos = (symbol: string, secType: string, currency = "USD", quantity = 10, option?: unknown) =>
      ({ symbol, secType, currency, quantity, marketPrice: 1, marketValue: 10, avgCost: 1, unrealizedPnl: 0, ...(option ? { option } : {}) });
    const book = { kind: "statement", stamp: "2026-12-04", account: { account: "SYNTHETIC", fetchedAt: "2026-12-04", accounts: 1, baseCurrency: "USD",
      netLiquidation: 100, netLiquidationAvailable: true, totalCash: 0, fx: {}, fills: [], positions: [
        pos("FICY", "STK"), pos("ficx", "STK"), pos("FICZ", "STK", "EUR"), pos("FICT01", "STK", "USD", 0),
        pos("FICT02 C", "OPT", "USD", 1, { underlying: "FICT02" }), pos("FICX", "STK")] } };
    const run = (withBook: boolean) => {
      const r = Bun.spawnSync({ cmd: [process.execPath, "-e", `import {positioningSetFromStore} from './src/data/positioning-record';
        const warnings=[],set=positioningSetFromStore('2026-12-04T21:30:00.000Z',warnings${withBook ? `,${JSON.stringify(book)}` : ""});
        console.log(JSON.stringify({holdings:Object.keys(set.holdings),names:set.names.slice(0,2),skipped:set.skippedHoldings,warnings}))`],
        cwd: join(import.meta.dir, ".."), env: { TMPDIR: process.env.TMPDIR!, PATH: process.env.PATH!, HOME: dir, DESK_DATA_DIR: live, OML_DIR: join(dir, "absent"), DESK_ENV_FILE: join(dir, "absent.env") } });
      if (r.exitCode !== 0) throw new Error(r.stderr.toString());
      return JSON.parse(r.stdout.toString().trim().split("\n").at(-1)!) as { holdings: string[]; names: string[]; skipped: number; warnings: string[] };
    };
    // A closed position is not a holding; a euro listing and an option's underlying are counted as skipped.
    expect(run(true)).toEqual({ holdings: ["FICX", "FICY"], names: ["FICX", "FICY"], skipped: 2, warnings: [] });
    const none = run(false);
    expect(none).toMatchObject({ holdings: [], names: [], skipped: 0 });
    expect(none.warnings).toContain("No saved account reading or end-of-day statement: holding coverage is unavailable.");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

function child(dir: string, now: string, replies: Record<string, Reply>, runs: Record<string, unknown>[]) {
  const script = `import {collectPositioning} from './scripts/collect-positioning';import {withPoliteHttp} from './src/data/polite-http';
    const NativeDate=Date,now=NativeDate.parse(${JSON.stringify(now)});
    globalThis.Date=new Proxy(NativeDate,{construct:(t,a)=>Reflect.construct(t,a.length?a:[now]),get:(t,k)=>k==='now'?()=>now:Reflect.get(t,k)});
    let clock=now;performance.now=()=>clock;const replies=${JSON.stringify(replies)},calls=[];
    globalThis.fetch=async(u,init)=>{const url=new URL(u),parts=url.pathname.split('/').filter(Boolean);
      if(url.hostname==='api.finra.org'){
        if(parts[0]==='partitions'){calls.push({kind:'finra',symbol:'partitions',params:{}});const r=replies['finra:partitions'];return r?Response.json(r.body):new Response('',{status:404});}
        const q=JSON.parse(init.body),date=q.compareFilters[0].fieldValue,wanted=q.domainFilters[0].values;
        calls.push({kind:'finra',symbol:date,params:{symbols:wanted.join(',')}});
        const r=replies['finra:'+date];if(!r)return new Response('',{status:404});
        return Response.json(r.body.filter(x=>x.settlementDate===date&&wanted.includes(x.symbolCode)));}
      const kind=parts[2]==='chain'?'chain':'candles',symbol=parts.at(-1);
      calls.push({kind,symbol,params:Object.fromEntries(url.searchParams)});
      const r=replies[kind+':'+symbol]??{status:404,body:{s:'error',errmsg:'Unknown symbol'}};
      return Response.json(r.body,{status:r.status??200,headers:r.headers??{}});};
    const results=[];
    for(const a of ${JSON.stringify(runs)})results.push(await withPoliteHttp({stateDir:${JSON.stringify(join(dir, "http"))},now:()=>clock,sleep:async ms=>{clock+=ms;}},
      ()=>collectPositioning({...a,...(a.at?{now:()=>NativeDate.parse(a.at)}:{}),pause:async()=>{}})));
    console.log(JSON.stringify({results,calls}));`;
  const r = Bun.spawnSync({ cmd: [process.execPath, "-e", script], cwd: join(import.meta.dir, ".."), env: { TMPDIR: process.env.TMPDIR!, PATH: process.env.PATH!, HOME: dir,
    DESK_DATA_DIR: join(dir, "live"), OML_DIR: join(dir, "absent"), DESK_ENV_FILE: join(dir, "absent.env"), MARKETDATA_API_TOKEN: "synthetic-test-token" } });
  if (r.exitCode !== 0) throw new Error(r.stderr.toString());
  return JSON.parse(r.stdout.toString().trim().split("\n").at(-1)!) as { results: Record<string, unknown>[]; calls: { kind: string; symbol: string; params: Record<string, string> }[] };
}
const jsonl = (file: string) => existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).map(l => JSON.parse(l)) : [];
const refused: Reply = { status: 400, body: { s: "error", errmsg: "Invalid symbol" } };
/** An option row from an earlier run, so the provider has answered for the name before. */
function storedChain(live: string, symbol: string, session: string) {
  const options = join(live, "positioning", "options");
  mkdirSync(options, { recursive: true });
  writeFileSync(join(options, `${symbol}.jsonl`), JSON.stringify({ session, pass: "close", fetchedAt: `${session}T21:30:00.000Z`, source: "live", empty: true }) + "\n");
}

test("the close pass stores fresh chains and empty ones, skips stale ones, and a rerun asks only for what is missing", () => {
  const { dir, live } = folder();
  try {
    const symbols = ["FICX", "FICY", "FICZ", "FIC.X"];
    const first = child(dir, "2026-12-04T21:30:00Z", { "chain:FICX": fresh, "chain:FICY": { status: 404, body: { s: "no_data" } }, "chain:FICZ": stale }, [{ pass: "close", symbols }]);
    expect(first.results[0]).toMatchObject({ ran: true, session: "2026-12-04", names: 3, stored: 1, empty: 1, notFresh: 1, skipped: 0, failed: 0, credits: 3 });
    expect(first.results[0]).not.toHaveProperty("stopReason");
    expect(first.calls.map(c => c.symbol)).toEqual(["FICX", "FICY", "FICZ"]);
    expect(first.calls[0]!.params).toMatchObject({ expiration: "all", from: "2026-12-04", to: "2027-02-12", mode: "cached", nonstandard: "false" });
    expect(first.calls[0]!.params.columns!.split(",")).toEqual(expect.arrayContaining(["bid", "ask", "updated", "underlyingPrice"]));
    const options = join(live, "positioning", "options");
    const stored = jsonl(join(options, "FICX.jsonl"));
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({ session: "2026-12-04", pass: "close", source: "live", newestQuoteAt: "2026-12-04T21:00:00.000Z", price: 100,
      callVolume: 80, putVolume: 160, pricedMoves: [{ expiry: "2026-12-11", kind: "weekly", strike: 100, movePct: 4 }] });
    expect(jsonl(join(options, "FICY.jsonl"))).toEqual([expect.objectContaining({ session: "2026-12-04", empty: true })]);
    expect(existsSync(join(options, "FICZ.jsonl"))).toBe(false);
    expect(statSync(join(options, "FICX.jsonl")).mode & 0o777).toBe(0o600);
    expect(statSync(options).mode & 0o777).toBe(0o700);
    expect(readdirSync(join(live, "cache", "md"))).toEqual([]);
    expect(existsSync(join(live, "positioning", "set.json"))).toBe(false);
    expect(jsonl(join(live, "logs", "marketdata.jsonl")).filter(r => !r.reserved).map(r => r.attribution?.job)).toEqual(Array(3).fill("collect-positioning"));

    const again = child(dir, "2026-12-04T21:40:00Z", { "chain:FICZ": stale }, [{ pass: "close", symbols }]);
    expect(again.results[0]).toMatchObject({ skipped: 2, notFresh: 1, stored: 0, credits: 1 });
    expect(again.calls.map(c => c.symbol)).toEqual(["FICZ"]);

    const evening = child(dir, "2026-12-05T01:30:00Z", { "candles:FICX": { body: bars }, "candles:FICY": { body: bars }, "candles:FICZ": { body: bars }, "chain:FICZ": fresh,
      "finra:partitions": { body: finraPartitions }, "finra:2026-11-28": { body: finraRows }, "finra:2026-11-14": { body: finraRows } }, [{ pass: "evening", symbols }]);
    expect(evening.results[0]).toMatchObject({ session: "2026-12-04", stored: 4, skipped: 2, credits: 4, shortDates: 2, failed: 0 });
    expect(evening.results[0]).not.toHaveProperty("stopReason");
    expect(evening.calls.filter(c => c.kind !== "finra").map(c => `${c.kind}:${c.symbol}`)).toEqual(["candles:FICX", "candles:FICY", "candles:FICZ", "chain:FICZ"]);
    expect(evening.calls.filter(c => c.kind === "finra").map(c => c.symbol)).toEqual(["partitions", "2026-11-28", "2026-11-14"]);
    const short = join(live, "positioning", "short");
    expect(jsonl(join(short, "FICX.jsonl")).map(r => [r.settlementDate, r.shortShares, r.daysToCover])).toEqual([["2026-11-28", 1_200_000, 2.4], ["2026-11-14", 1_000_000, 2]]);
    expect(jsonl(join(short, "FICY.jsonl"))).toEqual([expect.objectContaining({ settlementDate: "2026-11-28", shortShares: 50_000, priorCycleRevised: true }),
      expect.objectContaining({ settlementDate: "2026-11-14", notCovered: true })]);
    expect(jsonl(join(short, "FICZ.jsonl")).every(r => r.notCovered)).toBe(true);
    expect(evening.calls[0]!.params).toEqual({ from: "2026-12-04", to: "2026-12-04", extended: "true", adjustsplits: "true", adjustdividends: "false" });
    expect(jsonl(join(live, "positioning", "extended", "FICX.jsonl"))[0]).toMatchObject({ session: "2026-12-04", pass: "evening", eveningComplete: true, regularClose: 13.5 });
    expect(jsonl(join(options, "FICZ.jsonl"))).toEqual([expect.objectContaining({ pass: "evening", newestQuoteAt: "2026-12-04T21:00:00.000Z" })]);

    const runs = jsonl(join(live, "positioning", "runs.jsonl"));
    expect(runs.map(r => r.pass)).toEqual(["close", "close", "evening"]);
    const status = readFileSync(join(live, "logs", "positioning-status.json"), "utf8");
    expect(JSON.parse(status)).toMatchObject({ pass: "evening", session: "2026-12-04" });
    expect(status + JSON.stringify(runs)).not.toContain("FIC");
    const rule = HEALTH_STORES.filter(r => r.id === "positioning");
    expect(sweepHealth(live, "2026-12-05T08:00:00Z", rule, {})[0]).toMatchObject({ lastDate: "2026-12-04", state: "current" });
    expect(sweepHealth(live, "2026-12-07T23:00:00Z", rule, {})[0]?.state).toBe("stopped");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("each guard stops the run before the request that would cross it", () => {
  const three = { "chain:FICX": fresh, "chain:FICY": fresh, "chain:FICZ": fresh }, symbols = ["FICX", "FICY", "FICZ"];
  const cases: { name: string; replies: Record<string, Reply>; ledger?: unknown; known?: string[]; args?: Record<string, unknown>; calls: number; stopReason: string }[] = [
    { name: "cap", replies: three, args: { creditCap: 2 }, calls: 2, stopReason: "Run credit cap reached." },
    { name: "day", replies: three, ledger: { at: "2026-12-04T20:30:00.000Z", path: "/v1/fictional/", consumed: 6499 }, calls: 1, stopReason: "Day ceiling reached." },
    { name: "provider", replies: Object.fromEntries(Object.entries(three).map(([k, v]) => [k, { ...v, headers: {
      "x-api-ratelimit-remaining": "2500", "x-api-ratelimit-consumed": "1", "x-api-ratelimit-reset": String(unix("2026-12-05T14:30:00Z")) } }])),
      calls: 1, stopReason: "Provider reserve reached." },
    { name: "symbol failures", replies: Object.fromEntries(["FICA", "FICB", "FICC", "FICD"].map(s => [`chain:${s}`, refused])),
      known: ["FICA", "FICB", "FICC", "FICD"], args: { symbols: ["FICA", "FICB", "FICC", "FICD"] }, calls: 3, stopReason: "Stopped after three consecutive symbol failures." },
    { name: "server", replies: { "chain:FICX": { status: 500, body: { s: "error", errmsg: "Fictional outage" } }, "chain:FICY": fresh }, calls: 1,
      stopReason: "Provider work stopped after a request failure." },
  ];
  for (const c of cases) {
    const { dir, live } = folder();
    try {
      if (c.ledger) writeFileSync(join(live, "logs", "marketdata.jsonl"), JSON.stringify(c.ledger) + "\n");
      for (const s of c.known ?? []) storedChain(live, s, "2026-12-03");
      const out = child(dir, "2026-12-04T21:30:00Z", c.replies, [{ pass: "close", symbols, ...c.args }]);
      expect([c.name, out.calls.length, out.results[0]!.stopReason, out.results[0]!.failureStop])
        .toEqual([c.name, c.calls, c.stopReason, ["symbol failures", "server"].includes(c.name) ? true : undefined]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }
});

test("a 400 counts toward the three in a row only for a name stored before, and a stored name between resets the count", () => {
  const failing = ["FICA", "FICB", "FICC"], replies = { ...Object.fromEntries(failing.map(s => [`chain:${s}`, refused])), "chain:FICD": fresh };
  const run = (known: string[], symbols: string[]) => {
    const { dir, live } = folder();
    try {
      for (const s of known) storedChain(live, s, "2026-12-03");
      storedChain(live, "FICS", "2026-12-04");
      const out = child(dir, "2026-12-04T21:30:00Z", replies, [{ pass: "close", symbols }]);
      return { result: out.results[0]!, calls: out.calls.map(c => c.symbol), stored: jsonl(join(live, "positioning", "options", "FICD.jsonl")).length };
    } finally { rmSync(dir, { recursive: true, force: true }); }
  };
  const never = run([], [...failing, "FICD"]);
  expect(never.result).toMatchObject({ failed: 3, stored: 1 });
  expect(never.result).not.toHaveProperty("stopReason");
  expect([never.calls, never.stored]).toEqual([[...failing, "FICD"], 1]);

  const known = run(failing, [...failing, "FICD"]);
  expect(known.result).toMatchObject({ failed: 3, stored: 0, stopReason: "Stopped after three consecutive symbol failures.", failureStop: true });
  expect([known.calls, known.stored]).toEqual([failing, 0]);

  const between = run(failing, ["FICA", "FICB", "FICS", "FICC", "FICD"]);
  expect(between.result).toMatchObject({ failed: 3, stored: 1, skipped: 1 });
  expect(between.result).not.toHaveProperty("stopReason");
  expect([between.calls, between.stored]).toEqual([[...failing, "FICD"], 1]);
});

test("a failure stop on the settled session reads as stopped in the health sweep", () => {
  const { dir, live } = folder();
  try {
    const rule = HEALTH_STORES.filter(r => r.id === "positioning"), status = join(live, "logs", "positioning-status.json");
    const run = { pass: "close", session: "2026-12-04", startedAt: "2026-12-04T21:30:00.000Z", finishedAt: "2026-12-04T21:31:00.000Z", names: 3,
      stored: 0, skipped: 0, empty: 0, notFresh: 0, failed: 1, credits: 0, shortDates: 0 };
    writeFileSync(status, JSON.stringify({ ...run, stopReason: "Run credit cap reached." }));
    expect(sweepHealth(live, "2026-12-05T08:00:00Z", rule, {})[0]).toMatchObject({ lastDate: "2026-12-04", state: "current" });
    writeFileSync(status, JSON.stringify({ ...run, stopReason: "Provider work stopped after a request failure.", failureStop: true }));
    expect(sweepHealth(live, "2026-12-05T08:00:00Z", rule, {})[0]).toMatchObject({ lastDate: "2026-12-04", state: "stopped", reason: "collector has not completed successfully" });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("an unknown symbol is skipped and the walk goes on; no run outside its window", () => {
  const { dir, live } = folder();
  try {
    const out = child(dir, "2026-12-04T21:30:00Z", { "chain:FICY": fresh }, [
      { pass: "close", symbols: ["FICX", "FICY"] },
      { pass: "close", symbols: ["FICX"], at: "2026-12-05T21:30:00Z" },
      { pass: "close", symbols: ["FICX"], at: "2026-12-04T20:59:00Z" },
      { pass: "evening", symbols: ["FICX"], at: "2026-12-04T20:59:00Z" },
      { pass: "preopen", symbols: ["FICX"], at: "2026-12-04T21:00:00Z" },
    ]);
    expect(out.results[0]).toMatchObject({ failed: 1, stored: 1 });
    expect(out.results[0]).not.toHaveProperty("stopReason");
    expect(out.results.slice(1)).toEqual([
      { pass: "close", session: "2026-12-05", ran: false }, { pass: "close", session: "2026-12-04", ran: false },
      { pass: "evening", session: "2026-12-04", ran: false }, { pass: "preopen", session: "2026-12-04", ran: false },
    ]);
    expect(out.calls).toHaveLength(2);
    expect(jsonl(join(live, "positioning", "runs.jsonl"))).toHaveLength(1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("an unreadable FINRA leaves the evening's stored work in place and names the stop", () => {
  const { dir, live } = folder();
  try {
    const out = child(dir, "2026-12-05T01:30:00Z", { "candles:FICX": { body: bars }, "chain:FICX": fresh }, [{ pass: "evening", symbols: ["FICX"] }]);
    expect(out.results[0]).toMatchObject({ stored: 2, failed: 1, shortDates: 0, stopReason: "FINRA short interest unavailable." });
    expect(out.results[0]).not.toHaveProperty("failureStop");
    expect(out.calls.map(c => `${c.kind}:${c.symbol}`)).toEqual(["candles:FICX", "chain:FICX", "finra:partitions"]);
    expect(existsSync(join(live, "positioning", "short"))).toBe(false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("the backfill splits one candle request into sessions, then asks dated chains newest first and resumes where it stopped", () => {
  const { dir, live } = folder();
  try {
    const symbols = ["FICX", "FICY", "FICZ"], replies = { "candles:FICX": { body: bars }, "candles:FICZ": { body: bars }, "chain:FICX": fresh,
      "chain:FICZ": { status: 404, body: { s: "no_data" } } };
    const first = child(dir, "2026-12-05T08:00:00Z", replies, [{ pass: "backfill", symbols, creditCap: 36 }]);
    // Candles reserve 2 credits and dated chains 10, so a cap of 36 stops before the third chain.
    expect(first.results[0]).toMatchObject({ ran: true, pass: "backfill", session: "2026-12-04", stored: 6, empty: 1, failed: 1, credits: 36,
      stopReason: "Run credit cap reached." });
    // The pass's own session is left to the close and evening passes.
    expect(first.calls.map(c => `${c.kind}:${c.symbol}:${c.params.date ?? ""}`)).toEqual(["candles:FICX:", "candles:FICY:", "candles:FICZ:",
      "chain:FICX:2026-12-03", "chain:FICZ:2026-12-03", "chain:FICX:2026-12-02"]);
    expect(first.calls[0]!.params).toEqual({ from: "2026-09-08", to: "2026-12-04", extended: "true", adjustsplits: "true", adjustdividends: "false" });
    expect(first.calls[3]!.params).toMatchObject({ date: "2026-12-03", expiration: "all", from: "2026-12-03", to: "2027-02-11", nonstandard: "false" });
    expect(first.calls[3]!.params).not.toHaveProperty("mode");
    expect(jsonl(join(live, "positioning", "extended", "FICX.jsonl")).map(r => [r.session, r.pass, r.pre.length, r.post.length]))
      .toEqual([["2026-12-04", "backfill", 2, 2], ["2026-12-03", "backfill", 0, 1]]);
    expect(jsonl(join(live, "positioning", "options", "FICX.jsonl")).map(r => [r.session, r.pass, r.source, r.callVolume]))
      .toEqual([["2026-12-03", "backfill", "history", 80], ["2026-12-02", "backfill", "history", 80]]);
    expect(jsonl(join(live, "positioning", "options", "FICZ.jsonl"))).toEqual([expect.objectContaining({ session: "2026-12-03", empty: true, source: "history" })]);

    const again = child(dir, "2026-12-05T08:10:00Z", replies, [{ pass: "backfill", symbols, creditCap: 22 }]);
    expect(again.calls.map(c => `${c.kind}:${c.symbol}:${c.params.date ?? ""}`)).toEqual(["candles:FICY:", "chain:FICX:2026-12-01", "chain:FICX:2026-11-30"]);
    expect(again.results[0]).toMatchObject({ stored: 2, credits: 22, stopReason: "Run credit cap reached." });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("an empty history candle reply is asked once, not again within 7 days, again after, and counts against the cap", () => {
  const { dir, live } = folder();
  try {
    const noData = { status: 404, body: { s: "no_data" } }, symbols = ["FICX", "FICY"], ask = (calls: { kind: string; symbol: string }[]) => calls.map(c => `${c.kind}:${c.symbol}`);
    const extended = (s: string) => jsonl(join(live, "positioning", "extended", `${s}.jsonl`));
    // Each history candle request reserves 2 credits, so a cap of 3 stops before the second name: the empty reply was paid for.
    const first = child(dir, "2026-12-05T08:00:00Z", { "candles:FICX": noData, "candles:FICY": noData }, [{ pass: "backfill", symbols, creditCap: 3 }]);
    expect(ask(first.calls)).toEqual(["candles:FICX"]);
    expect(first.results[0]).toMatchObject({ session: "2026-12-04", stored: 0, empty: 1, credits: 2, stopReason: "Run credit cap reached." });
    expect(extended("FICX")).toEqual([expect.objectContaining({ session: "2026-12-04", pass: "backfill", empty: true })]);

    // Later the same night: FICX waits on its marker, FICY is asked; the dated chains then meet the cap.
    const again = child(dir, "2026-12-05T08:10:00Z", { "candles:FICY": noData }, [{ pass: "backfill", symbols, creditCap: 4 }]);
    expect(ask(again.calls)).toEqual(["candles:FICY"]);
    expect(again.results[0]).toMatchObject({ skipped: 1, empty: 1, credits: 2, stopReason: "Run credit cap reached." });

    const within = child(dir, "2026-12-10T08:00:00Z", { "candles:FICX": noData, "candles:FICY": noData }, [{ pass: "backfill", symbols, creditCap: 4 }]);
    expect(within.results[0]).toMatchObject({ session: "2026-12-09", skipped: 2, empty: 0, credits: 0 });
    expect(within.calls).toEqual([]);

    // Seven calendar days after the marker's session it is asked again; this time the reply has bars, and the marker
    // for Dec 4 does not hide that session from the rows already stored.
    const after = child(dir, "2026-12-12T08:00:00Z", { "candles:FICX": { body: bars }, "candles:FICY": noData }, [{ pass: "backfill", symbols, creditCap: 4 }]);
    expect(after.results[0]).toMatchObject({ session: "2026-12-11", stored: 2, skipped: 0, empty: 1, credits: 4 });
    expect(ask(after.calls)).toEqual(["candles:FICX", "candles:FICY"]);
    expect(extended("FICY").map(r => r.session)).toEqual(["2026-12-04", "2026-12-11"]);
    expect(extended("FICX").map(r => [r.session, r.pass, r.empty ?? false])).toEqual([["2026-12-04", "backfill", true], ["2026-12-04", "backfill", false], ["2026-12-03", "backfill", false]]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a recent dated chain without deltas waits for a later run; an older one is stored as it comes", () => {
  const { dir, live } = folder();
  try {
    const { delta: _delta, iv: _iv, ...bare } = chain("2026-12-04T21:00:00Z"), replies = { "candles:FICX": { body: bars }, "chain:FICX": { body: bare } };
    // Candles 2 credits, then six dated chains: four sessions less than 7 days back, then Nov 27 and Nov 25.
    const first = child(dir, "2026-12-05T08:00:00Z", replies, [{ pass: "backfill", symbols: ["FICX"], creditCap: 62 }]);
    expect(first.calls.filter(c => c.kind === "chain").map(c => c.params.date)).toEqual(["2026-12-03", "2026-12-02", "2026-12-01", "2026-11-30", "2026-11-27", "2026-11-25"]);
    expect(first.results[0]).toMatchObject({ notFresh: 4, stopReason: "Run credit cap reached." });
    expect(jsonl(join(live, "positioning", "options", "FICX.jsonl")).map(r => [r.session, r.putCall])).toEqual([["2026-11-27", undefined], ["2026-11-25", undefined]]);
    const again = child(dir, "2026-12-05T08:10:00Z", replies, [{ pass: "backfill", symbols: ["FICX"], creditCap: 10 }]);
    expect(again.calls.map(c => `${c.kind}:${c.params.date}`)).toEqual(["chain:2026-12-03"]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("puts against calls sit on the end-of-week expiry nearest 30 days out, the later one on a tie", () => {
  const legs = (expiry: string, putMid: number) => [row(expiry, "put", 100, putMid - 0.1, putMid + 0.1, 1, 1, { delta: -0.25, iv: 0.4 }),
    row(expiry, "call", 100, 0.9, 1.1, 1, 1, { delta: 0.25, iv: 0.3 })];
  const weekly = optionsMeasures([...legs("2026-12-11", 1.2), ...legs("2026-12-18", 1.3), ...legs("2027-01-08", 1.4), ...legs("2027-01-15", 1.5)], "2026-12-04");
  expect([weekly.putCall?.expiry, weekly.putCall?.midRatio]).toEqual(["2027-01-08", 1.4]);
  expect(weekly.pricedMoves.map(m => m.expiry)).toEqual(["2026-12-11", "2026-12-18", "2027-01-15"]);
  // Nov 11 to Dec 4 and to Dec 18 are 23 and 37 days, both 7 from 30.
  expect(optionsMeasures([...legs("2026-12-04", 1.2), ...legs("2026-12-18", 1.3)], "2026-11-11").putCall?.expiry).toBe("2026-12-18");
  expect(optionsMeasures([...legs("2026-12-18", 1.2), ...legs("2027-01-15", 1.3)], "2026-12-04").putCall?.expiry).toBe("2027-01-15");
  // No usable put on that expiry: no measure, and no other expiry stands in.
  expect(optionsMeasures([...legs("2026-12-18", 1.2), legs("2027-01-15", 1.3)[1]!], "2026-12-04").putCall).toBeUndefined();
});

test("the put-against-call standing counts only sessions measured at a similar distance", () => {
  const dates = weekdays(25), last = dates.length - 1;
  const withRatio = (far: number) => dates.map((d, i) => {
    const near = i % 2 === 0, midRatio = i === last ? 1.5 : near ? 1.2 : 2;
    return { ...measured(d, 100, 100, 4), putCall: { expiry: plusDays(d, near ? 30 : far), put: { strike: 90, delta: -0.25, iv: 0.4, mid: midRatio },
      call: { strike: 110, delta: 0.25, iv: 0.3, mid: 1 }, ivDifference: 0.1, midRatio } } as OptionsRow;
  });
  const putsLine = (far: number) => recordBlock({ bars: [], options: withRatio(far), extended: [], short: [] }).lines.find(l => l.includes("puts cost"));
  expect(putsLine(9)).toEndWith("; only 12 earlier sessions stored to compare with.");
  expect(putsLine(35)).toEndWith("the 13th highest of 25 sessions.");
});

const weekdays = (n: number, end = "2026-12-04") => {
  const out: string[] = [];
  for (let at = Date.parse(`${end}T12:00:00Z`); out.length < n; at -= 864e5) if (new Date(at).getUTCDay() % 6) out.unshift(new Date(at).toISOString().slice(0, 10));
  return out;
};
const plusDays = (date: string, n: number) => new Date(Date.parse(`${date}T12:00:00Z`) + n * 864e5).toISOString().slice(0, 10);
const measured = (session: string, callVolume: number, putVolume: number, movePct: number): OptionsRow => ({ session, pass: "close", fetchedAt: `${session}T21:30:00.000Z`,
  source: "live", price: 100, callVolume, putVolume, callOpenInterest: 1000, putOpenInterest: 900, expiries: [],
  pricedMoves: [{ expiry: plusDays(session, 7), kind: "weekly", strike: 100, movePct }], busiest: [] });

test("the record reads each measure against the name's own stored history", () => {
  const dates = weekdays(25), last = dates.length - 1;
  const daily: Bar[] = dates.map((date, i) => ({ date, close: 100 + i, volume: i === last ? 2_000_000 : 1_000_000 }));
  const options = dates.map((d, i) => measured(d, 100 + i * 10, i === last ? 250 : 500, i === last ? 8 : 4));
  const block = recordBlock({ bars: daily, options, extended: [], short: [] });
  expect(block.label).toBe("Positioning record: context, no tested edge.");
  expect(block.lines).toEqual([
    "Dec 4: 2.0m shares traded in the regular session, 2.0 times the 20-session average.",
    "Dec 4: 340 call and 250 put contracts traded; calls 1.4 times its 20-session median, the highest of 25 sessions; puts 0.5 times its 20-session median, the lowest of 25 sessions.",
    "Dec 4: options price a move of about 8.0% either way by Dec 11, 2.0 times its 20-session median for the same time left, the highest of 25 sessions.",
  ]);
  expect(block).not.toHaveProperty("detail");
  expect(recordBlock({ bars: daily, options, extended: [], short: [], detail: true }).detail?.openInterest).toContain("open interest 1k calls");

  const few = recordBlock({ bars: [], options: options.slice(-3), extended: [], short: [] });
  expect(few.lines[0]).toBe("Dec 4: 340 call and 250 put contracts traded; calls only 2 earlier sessions stored to compare with; puts only 2 earlier sessions stored to compare with.");

  const evening = extendedRow(bars, "2026-12-04", "evening", "2026-12-05T01:00:00.000Z");
  expect(extendedRead([evening], [])).toEqual(["Dec 4 evening: 1k shares traded after the close, the first session stored; the last trade was up 14.8% from the close."]);
});

test("short interest reads against the stored settlement dates; a cycle without the name is skipped", () => {
  const rows: ShortRecordRow[] = [
    { settlementDate: "2026-11-14", fetchedAt: "2026-12-01T01:00:00.000Z", shortShares: 1_000_000, daysToCover: 2, priorCycleRevised: false },
    { settlementDate: "2026-11-28", fetchedAt: "2026-12-05T01:00:00.000Z", notCovered: true },
  ];
  expect(shortRead(rows)).toBe("Nov 14 short interest: 1.0m shares sold short, 2.0 days to cover; the only settlement date stored so far.");
  rows.push({ settlementDate: "2026-11-28", fetchedAt: "2026-12-05T02:00:00.000Z", shortShares: 1_200_000, daysToCover: 2.4, priorCycleRevised: false });
  expect(shortRead(rows)).toBe("Nov 28 short interest: 1.2m shares sold short, up 20.0% from Nov 14, 2.4 days to cover; the highest of 2 stored settlement dates.");
  expect(shortRead([])).toBeUndefined();
});

test("a leveraged fund is shown only when its daily returns track the stated leverage over 60 sessions", () => {
  const dates = weekdays(61), returns = dates.map((_, i) => 0.01 * Math.sin(i * 1.3));
  const path = (r: (i: number) => number) => { let close = 50; return dates.map((date, i) => ({ date, close: close *= i ? 1 + r(i) : 1, volume: 1_000_000 })); };
  const under = path(i => returns[i]!), twice = path(i => 2 * returns[i]!), loose = path(i => 0.02 * Math.cos(i * 2.9));
  expect(fundCheck(twice, under, 2)).toMatchObject({ passes: true });
  expect(fundCheck(twice, under, 2)!.slope).toBeCloseTo(2, 6);
  expect(fundCheck(twice, under, 3)?.passes).toBe(false);
  expect(fundCheck(loose, under, 2)?.passes).toBe(false);
  expect(fundCheck(twice.slice(-30), under, 2)).toBeUndefined();
  const lines = recordBlock({ bars: under, options: [], extended: [], short: [], funds: [
    { row: { fund: "FICL", underlying: "FICX", leverage: 2 }, bars: twice }, { row: { fund: "FICM", underlying: "FICX", leverage: 2 }, bars: loose }] }).lines;
  expect(lines.filter(l => l.includes("FICL, twice FICX:"))).toHaveLength(1);
  expect(lines.some(l => l.includes("FICM"))).toBe(false);
});
