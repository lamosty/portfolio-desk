import { expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, utimesSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";

function fixture(run: (dir: string, child: (code: string) => any) => void) {
  const dir = mkdtempSync(join(tmpdir(), "wild-storage-test-"));
  for (const sub of ["cache/earnings", "cache/md", "report-dates/sec", "market-history", "reuse"]) mkdirSync(join(dir, sub), { recursive: true });
  writeFileSync(join(dir, "desk.config.json"), JSON.stringify({ benchmark: "SYNB", universesFile: "universes.json", wildBets: { monthlyUsd: 900, ownerUsd: 250, deskUsd: 650, maxTicketUsd: 170 } }));
  const child = (code: string) => {
    const setup = 'const NativeDate = Date; const now = NativeDate.parse("2026-10-30T20:30:00Z"); globalThis.Date = new Proxy(NativeDate,{construct:(t,a)=>Reflect.construct(t,a.length?a:[now]),get:(t,k)=>k==="now"?()=>now:Reflect.get(t,k)}); globalThis.fetch = async()=>{throw new Error("Synthetic network forbidden")};';
    const p = Bun.spawnSync(["bun", "-e", setup + code], { cwd: join(import.meta.dir, ".."), env: { ...process.env, DESK_DATA_DIR: dir, OML_DIR: join(dir, "empty") }, stdout: "pipe", stderr: "pipe" });
    if (p.exitCode) throw new Error(p.stderr.toString());
    return JSON.parse(p.stdout.toString());
  };
  try { run(dir, child); } finally { rmSync(dir, { recursive: true, force: true }); }
}

test("collector reuses wrapped ticker map, shared issuer and older page; incremental rerun makes zero requests", () => fixture((dir, child) => {
  const at = Date.parse("2026-10-30T05:00:00Z"), name = "CIK0000000123-submissions-001.json";
  writeFileSync(join(dir, "reuse/company_tickers.json"), JSON.stringify({ at, text: JSON.stringify({ a: { ticker: "SYN", cik_str: 123 }, b: { ticker: "SYN.B", cik_str: 123 } }) }));
  const recent = { form: ["8-K"], items: ["2.02,9.01"], acceptanceDateTime: ["2026-09-01T20:00:00Z"], accessionNumber: ["new-synthetic"] };
  writeFileSync(join(dir, "reuse/CIK0000000123.json"), JSON.stringify({ at, text: JSON.stringify({ filings: { recent, files: [{ name, filingCount: 1, filingFrom: "2025-01-01", filingTo: "2025-12-31" }] } }) }));
  writeFileSync(join(dir, `reuse/${name}`), JSON.stringify({ ...recent, acceptanceDateTime: ["2025-09-01T20:00:00Z"], accessionNumber: ["old-synthetic"] }));
  // A raw page is dated by its file time; pin it before the frozen clock so the test does not
  // start failing once the real clock passes it.
  utimesSync(join(dir, `reuse/${name}`), at / 1000, at / 1000);
  const code = 'const {collectReportDates}=await import("./scripts/collect-report-dates"); console.log(JSON.stringify(await collectReportDates({symbols:["SYN","SYN.B"],since:"2025-01-01",reuseSec:process.env.DESK_DATA_DIR+"/reuse",offline:true})));';
  const first = child(code); expect(first).toMatchObject({ symbols: 2, issuers: 1, saved: 2, fetched: 0 });
  expect(JSON.parse(readFileSync(join(dir, "report-dates/SYN.json"), "utf8")).reports).toHaveLength(2);
  expect(child(code).fetched).toBe(0);
}));

test("stored list uses one cached both-side chain per symbol, saves compact output, and refresh cap zero skips uncovered symbols", () => fixture((dir, child) => {
  const symbols = ["SYN", "SYNA", "SYNC", "SYND", "SYNE"], at = "2026-10-30T20:30:00Z";
  writeFileSync(join(dir, "universes.json"), JSON.stringify({ universes: { synthetic: [...symbols, "SYNGAP"] } }));
  for (const symbol of symbols) {
    writeFileSync(join(dir, `cache/earnings/${symbol}.json`), JSON.stringify({ fetchedAt: at, rows: [{ reportDate: "2026-11-04", fiscal: "2026Q3", reportTime: "after close", fetchedAt: at }] }));
    const params = new URLSearchParams({ expiration: "all", from: "2026-11-05", to: "2026-11-29", columns: "optionSymbol,expiration,dte,side,strike,iv,delta,openInterest,volume,underlyingPrice,updated,bid,ask", nonstandard: "false", mode: "cached" });
    const key = createHash("sha1").update(`https://api.marketdata.app/v1/options/chain/${symbol}/?${params}`).digest("hex");
    const contracts = (["call", "put"] as const).flatMap(side => [75, 80, 85, 90, 100, 110, 115, 120, 125].map(strike => ({ side, strike })));
    const body = Object.fromEntries(["optionSymbol", "expiration", "dte", "side", "strike", "iv", "underlyingPrice", "updated", "bid", "ask"].map(k => [k, contracts.map((r, i) => ({ optionSymbol: `${symbol}-${i}`, expiration: Date.parse("2026-11-06T12:00:00Z") / 1000, dte: 7, side: r.side, strike: r.strike, iv: .5, underlyingPrice: 100, updated: Date.parse(at) / 1000, bid: .8, ask: 1 })[k as "side"])]));
    writeFileSync(join(dir, `cache/md/${key}.json`), JSON.stringify({ at: Date.parse(at), body }));
  }
  const result = child('const {wildList}=await import("./src/tools"); console.log(JSON.stringify(await wildList({})));');
  expect(result.window).toEqual({ from: "2026-11-02", to: "2026-11-06" });
  expect(result.creditsSpent).toBe(0); expect(result.candidates).toHaveLength(5);
  expect(result.candidates[0].tickets).toHaveLength(8);
  expect(result.candidates[0].history.n).toBe(0);
  expect(result.record.owner.month.leftUsd).toBe(250); expect(result.record.desk.month.leftUsd).toBe(650);
  expect(result.record.maxTicketUsd).toBe(170);
  const template = result.candidates[0].forLogIdea;
  expect(template).toEqual({ bucket: "wild", expiry: "2026-11-06", horizonDays: 4, contracts: 1 });
  const ticket = Object.fromEntries(result.ticketColumns.map((key: string, i: number) => [key, result.candidates[0].tickets[0][i]]));
  expect(ticket).toMatchObject({ costPerContractUsd: 100, maxContractsWithinCap: 1, overCap: false,
    priceBasis: { quotedAt: new Date(at).toISOString(), basis: "dated ask; not live" } });
  const record = { ...template, action: ticket.side === "call" ? "long_call" : "long_put",
    legs: [{ action: "buy", right: ticket.side, strike: ticket.strike, price: ticket.ask }] };
  const logged = child(`const {logIdea}=await import("./src/tools"); console.log(JSON.stringify(await logIdea({ ...${JSON.stringify(record)},
    symbol: "SYN", thesis: "Synthetic dated list ticket.", model: "Synthetic logger", source: "background" })));`);
  expect(logged.wild.premiumUsd).toBe(ticket.costPerContractUsd);
  expect(result.coverage).toMatchObject({ missing: 1, stale: 0 });
  // Original 15 KB ceiling + measured 3,529-byte growth + 171-byte margin.
  expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThan(18_700);
  expect(result.candidates.map((c: { symbol: string }) => c.symbol)).toEqual(symbols);
  expect(result.coverage.nextOffset).toBeNull();
  const page = child('const {wildList}=await import("./src/tools"); console.log(JSON.stringify(await wildList({limit:2,offset:2})));');
  expect(page.candidates.map((c: { symbol: string }) => c.symbol)).toEqual(symbols.slice(2, 4));
  expect(page.coverage.nextOffset).toBe(4);
  expect(page.creditsSpent).toBe(0);
  expect(JSON.parse(readFileSync(join(dir, result.stored), "utf8")).warning).toBe("Most of these tickets expire worthless.");
  const refresh = child('const {collectWildCalendar}=await import("./scripts/collect-wild-calendar"); console.log(JSON.stringify(await collectWildCalendar({creditCap:0})));');
  expect(refresh.creditsSpent).toBe(0); expect(refresh.skipped).toHaveLength(6);
  expect(refresh.skipped.find((r: any) => r.symbol === "SYNGAP").reason).toBe("Run credit cap reached.");
}));

test("explicit calendar refresh respects its run credit cap and logs every skipped symbol", () => fixture((_dir, child) => {
  const result = child(`
    const {mock}=await import("bun:test"); const {writeFileSync}=await import("node:fs");
    mock.module("./src/data/marketdata",()=>({cachedEarnings:()=>[],wildChain:async()=>{throw new Error("Unexpected chain");},earnings:async(symbol,opts)=>{
      opts.beforeRequest(); opts.onCredits(1);
      writeFileSync(process.env.DESK_DATA_DIR+"/cache/earnings/"+symbol+".json",JSON.stringify({fetchedAt:new Date().toISOString(),rows:[]})); return [];
    }}));
    const {collectWildCalendar}=await import("./scripts/collect-wild-calendar");
    console.log(JSON.stringify(await collectWildCalendar({symbols:["SYN","SYNA","SYNC"],creditCap:2})));
  `);
  expect(result.creditsSpent).toBe(2); expect(result.refreshed).toEqual(["SYN", "SYNA"]);
  expect(result.skipped).toEqual([{ symbol: "SYNC", reason: "Run credit cap reached." }]);
}));

function calendarMock(failures: Record<string, string>, retained = false) {
  return `const {mock}=await import("bun:test"); const {writeFileSync}=await import("node:fs");
    const {earningsView}=await import("./src/data/earnings"); const calls=[], failures=${JSON.stringify(failures)};
    mock.module("./src/data/marketdata",()=>({cachedEarnings:()=>[],wildChain:async()=>{throw new Error("Unexpected chain");},earnings:async(symbol,opts)=>{
      opts.beforeRequest(); calls.push(symbol);
      if(failures[symbol]) {
        ${retained ? 'return earningsView(symbol,[],failures[symbol]);' : 'throw new Error(failures[symbol]);'}
      }
      opts.onCredits(1);
      writeFileSync(process.env.DESK_DATA_DIR+"/cache/earnings/"+symbol+".json",JSON.stringify({fetchedAt:new Date().toISOString(),rows:[]})); return [];
    }})); const {collectWildCalendar}=await import("./scripts/collect-wild-calendar");`;
}

for (const retained of [false, true]) for (const status of [400, 404]) {
  test(`calendar skips ${status} ${retained ? "returned in retained evidence" : "thrown"} and continues within cap`, () => fixture((dir, child) => {
    // The unchanged savedAt path must also classify failures carried by issuer evidence.
    writeFileSync(join(dir, "cache/earnings/SYNA.json"), JSON.stringify({ fetchedAt: "2026-10-01T00:00:00Z", rows: [] }));
    const before = readFileSync(join(dir, "cache/earnings/SYNA.json"), "utf8");
    const result = child(calendarMock({ SYNA: `MarketData.app ${status}: Synthetic symbol unavailable` }, retained) + `
      const result=await collectWildCalendar({symbols:["SYNA","SYNB","SYNC"],creditCap:1}); console.log(JSON.stringify({result,calls}));`);
    expect(result.calls).toEqual(["SYNA", "SYNB"]);
    expect(result.result).toMatchObject({ creditsSpent: 1, refreshed: ["SYNB"], skipped: [
      { symbol: "SYNA", reason: `MarketData.app ${status}: Synthetic symbol unavailable` },
      { symbol: "SYNC", reason: "Run credit cap reached." },
    ] });
    expect(readFileSync(join(dir, "cache/earnings/SYNA.json"), "utf8")).toBe(before);
  }));
}

for (const retained of [false, true]) test(`calendar stops after three consecutive symbol failures (${retained ? "retained" : "thrown"})`, () => fixture((_dir, child) => {
  const result = child(calendarMock(Object.fromEntries(["SYNA", "SYNB", "SYNC"].map(s => [s, "MarketData.app 400: Synthetic symbol unavailable"])), retained) + `
    const result=await collectWildCalendar({symbols:["SYNA","SYNB","SYNC","SYND"],creditCap:10});console.log(JSON.stringify({result,calls}));`);
  expect(result.calls).toEqual(["SYNA", "SYNB", "SYNC"]);
  expect(result.result).toMatchObject({ creditsSpent: 0, refreshed: [] });
  expect(result.result.skipped).toHaveLength(4);
  expect(result.result.skipped[2].reason).toContain("Stopped after three consecutive symbol failures.");
  expect(result.result.skipped[3].reason).toBe("Stopped after three consecutive symbol failures.");
}));

test("successful calendar refresh resets consecutive failures", () => fixture((_dir, child) => {
  const result = child(calendarMock(Object.fromEntries(["SYNA", "SYNB", "SYND", "SYNE"].map(s => [s, "MarketData.app 400: Synthetic symbol unavailable"]))) + `
    const result=await collectWildCalendar({symbols:["SYNA","SYNB","SYNC","SYND","SYNE"],creditCap:10});console.log(JSON.stringify({result,calls}));`);
  expect(result.calls).toHaveLength(5);
  expect(result.result).toMatchObject({ creditsSpent: 1, refreshed: ["SYNC"] });
  expect(result.result.skipped).toHaveLength(4);
}));

for (const retained of [false, true]) for (const error of ["MarketData.app 429: Synthetic rate limit", "MarketData.app 503: Synthetic outage", "Synthetic network failure", "Calendar run credit cap reached."]) {
  test(`calendar stops immediately on ${error} (${retained ? "retained" : "thrown"})`, () => fixture((_dir, child) => {
    const result = child(calendarMock({ SYNA: error }, retained) + `
      const result=await collectWildCalendar({symbols:["SYNA","SYNB"],creditCap:10});console.log(JSON.stringify({result,calls}));`);
    expect(result.calls).toEqual(["SYNA"]);
    expect(result.result.refreshed).toEqual([]);
    expect(result.result.skipped).toEqual([
      { symbol: "SYNA", reason: "Budget reserve or provider failure; no retry." },
      { symbol: "SYNB", reason: "Provider work stopped after an earlier failure." },
    ]);
  }));
}

test("calendar refresh without a timestamp or failure metadata still stops", () => fixture((_dir, child) => {
  const result = child(calendarMock({}).replace('opts.onCredits(1);', 'return []; opts.onCredits(1);') + `
    const result=await collectWildCalendar({symbols:["SYNA","SYNB"],creditCap:10});console.log(JSON.stringify({result,calls}));`);
  expect(result.calls).toEqual(["SYNA"]);
  expect(result.result.skipped[0].reason).toBe("Provider refresh unavailable; old calendar or issuer-only evidence retained.");
  expect(result.result.skipped[1].reason).toBe("Provider work stopped after an earlier failure.");
}));
