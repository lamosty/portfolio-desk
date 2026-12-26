import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import { symbolFailureReason } from "../scripts/collector-failure";

function fixture(run: (dir: string, child: (code: string) => any) => void) {
  const dir = mkdtempSync(join(tmpdir(), "flow-store-test-"));
  for (const sub of ["cache/earnings", "cache/md", "market-history"]) mkdirSync(join(dir, sub), { recursive: true });
  writeFileSync(join(dir, "desk.config.json"), JSON.stringify({ benchmark: "SYNB", universesFile: "universes.json" }));
  const child = (code: string) => {
    const setup = `const NativeDate=Date; const now=NativeDate.parse("2026-10-30T21:05:00Z");
      globalThis.Date=new Proxy(NativeDate,{construct:(t,a)=>Reflect.construct(t,a.length?a:[now]),get:(t,k)=>k==="now"?()=>now:Reflect.get(t,k)});
      globalThis.fetch=async()=>{throw new Error("Synthetic network forbidden")};`;
    const p = Bun.spawnSync(["bun", "-e", setup + code], { cwd: join(import.meta.dir, ".."), env: { ...process.env, DESK_DATA_DIR: dir, OML_DIR: join(dir, "empty") }, stdout: "pipe", stderr: "pipe" });
    if (p.exitCode) throw new Error(p.stderr.toString());
    return JSON.parse(p.stdout.toString());
  };
  try { run(dir, child); } finally { rmSync(dir, { recursive: true, force: true }); }
}
const mockChain = `const {mock}=await import("bun:test"); const calls=[];
  mock.module("./src/data/marketdata",()=>({
    cachedEarnings: symbol=>[{reportDate:symbol==="SYNLATER"?"2026-11-04":"2026-11-02",reportTime:"before market open",dateStatus:"estimated",fiscal:"2026Q3"}],
    wildChain:async()=>{throw new Error("Unexpected wild request")},
    flowChain:async(symbol,from,to,opts)=>{
      opts.beforeRequest(); opts.onCredits(1); calls.push({symbol,from,to});
      return {fetchedAt:new Date().toISOString(),rows:[{optionSymbol:symbol+"-C",expiration:"2026-11-06",dte:7,side:"call",strike:symbol==="SYNFLAG"?115:100,
        underlyingPrice:100,volume:100,openInterest:20,bid:.8,ask:1.2,updated:"2026-10-30T20:00:00Z",multiplier:100,multiplierSource:"standard_contract_filter"},
        {optionSymbol:symbol+"-P",expiration:"2026-10-30",dte:0,side:"put",strike:100,underlyingPrice:100,volume:100,openInterest:20,bid:.8,ask:1.2,updated:"2026-10-30T20:00:00Z",multiplier:100,multiplierSource:"standard_contract_filter"}]};
    }}));`;

for (const [label, mock] of [
  ["previous-session contracts", mockChain.replaceAll('updated:"2026-10-30T20:00:00Z"', 'updated:"2026-10-29T20:00:00Z"')],
  ["stale snapshot", mockChain.replace('fetchedAt:new Date().toISOString()', 'fetchedAt:"2026-10-29T21:05:00Z"')],
  ["invalid chain inputs", mockChain.replace('rows:[{optionSymbol:', 'rows:null,unused:[{optionSymbol:')],
] as const) test(`returned ${label} count as collection failures, never quiet controls`, () => fixture((_dir, child) => {
  const out = child(mock + `const {collectFlow}=await import("./scripts/collect-flow");
    const result=await collectFlow({symbols:["SYNA","SYNB","SYNC","SYND"],creditCap:3});
    const {readFlowRows}=await import("./src/data/flow"); console.log(JSON.stringify({result,calls,rows:readFlowRows()}));`);
  expect(out.result).toMatchObject({ creditsSpent: 3, swept: 0, controls: 0, skipped: 4,
    error: "3 of 3 requested symbols failed; no usable flow for this session." });
  expect(out.calls).toHaveLength(3);
  expect(out.rows.filter((r: any) => r.type === "error")).toMatchObject([{ failed: 3, attempted: 3 }]);
  expect(out.rows.filter((r: any) => r.type === "sweep")).toEqual([]);
  expect(out.rows.filter((r: any) => r.type === "skip").at(-1).reason).toBe("Run credit cap reached.");
}));

test("collector respects credit cap, appends flags/controls/skips, and resumes without duplicating completed names", () => fixture((dir, child) => {
  const code = mockChain + `const {collectFlow}=await import("./scripts/collect-flow");
    const first=await collectFlow({symbols:["SYNFLAG","SYNCTRL","SYNSKIP"],creditCap:2});
    const second=await collectFlow({symbols:["SYNFLAG","SYNCTRL","SYNSKIP"],creditCap:1});
    const {readFlowRows}=await import("./src/data/flow"); console.log(JSON.stringify({first,second,calls,rows:readFlowRows()}));`;
  const result = child(code);
  expect(result.first).toMatchObject({ creditsSpent: 2, swept: 2, flagged: 1, controls: 1, skipped: 1 });
  expect(result.second).toMatchObject({ creditsSpent: 1, swept: 1, controls: 1, skipped: 2 });
  expect(result.calls.map((r: any) => r.symbol)).toEqual(["SYNCTRL", "SYNFLAG", "SYNSKIP"]);
  expect(result.calls.every((r: any) => r.from === "2026-10-30" && r.to === "2026-11-13")).toBe(true);
  const sweeps = result.rows.filter((r: any) => r.type === "sweep");
  expect(sweeps).toHaveLength(3); expect(sweeps.find((r: any) => r.symbol === "SYNFLAG").flags[0]).toMatchObject({ ruleVersion: 1, daysToExpiry: 7, sessionsToExpiry: 5 });
  expect(sweeps.find((r: any) => r.symbol === "SYNCTRL").control).toBe(true);
  const before = readFileSync(join(dir, "flow/2026-10-30.jsonl"), "utf8");
  child(mockChain + 'const {collectFlow}=await import("./scripts/collect-flow"); console.log(JSON.stringify(await collectFlow({symbols:["SYNFLAG"],creditCap:0})));');
  expect(readFileSync(join(dir, "flow/2026-10-30.jsonl"), "utf8").startsWith(before)).toBe(true);
}));

test("selection uses the next two sessions plus Favorites and saved holdings, with explicit missing calendar coverage", () => fixture((dir, child) => {
  writeFileSync(join(dir, "owner-watchlist.json"), JSON.stringify({ version: 1, name: "Synthetic Favorites", source: { note: "synthetic.md", asOf: "2026-10-30", sha256: "0".repeat(64), method: "saved_screenshot_transcription", omissions: ["Synthetic fixture only."] },
    entries: [{ id: "synthetic", label: "Synthetic Watch", sourceSymbol: "SYNWATCH", kind: "stock", venue: "NASDAQ", currency: "USD", status: "supported", symbol: "SYNWATCH", reason: "Synthetic US identity." }] }));
  const result = child(mockChain + `mock.module("./src/data/report-dates",()=>({reportSymbols:()=>["SYNREPORT","SYNLATER"],savedHoldingSymbols:()=>["SYNHOLD"],readReportDates:()=>undefined}));
    const {collectFlow}=await import("./scripts/collect-flow");const result=await collectFlow({creditCap:400});
    const {readFlowRows}=await import("./src/data/flow");console.log(JSON.stringify({result,calls,run:readFlowRows().find(r=>r.type==="run")}));`);
  expect(result.run.names).toEqual(["SYNHOLD", "SYNREPORT", "SYNWATCH"]);
  expect(result.calls).toHaveLength(3); expect(result.run.creditCap).toBe(400);
  expect(result.run.calendarCoverage.stale).toBe(2);
}));

test("pre-close collection refuses without creating a flow store; grading reader makes no provider calls", () => fixture((dir, child) => {
  const result = child(`const {collectFlow}=await import("./scripts/collect-flow");let refused=false;
    try{await collectFlow({now:Date.parse("2026-10-30T19:00:00Z"),creditCap:0})}catch{refused=true}
    const {storedFlowRecord}=await import("./scripts/flow-record"); console.log(JSON.stringify({refused,record:storedFlowRecord()}));`);
  expect(result.refused).toBe(true); expect(result.record.contractFlags).toBe(0);
  expect(result.record.cohorts[0].windows[0].flagged).toMatchObject({ n: 0, thin: true, meanPct: null });
}));

for (const [label, from, dated] of [["undated chain for the just-closed session (provider rejects a same-day date)", "2026-10-30", false], ["dated EOD chain for a past session", "2026-10-29", true]] as const)
test(`real cached reader requests a ${label}, both sides, without another request or credit`, () => fixture((dir, child) => {
  const params = new URLSearchParams({ ...(dated ? { date: from } : {}), expiration: "all", from, to: "2026-11-13", columns: "optionSymbol,expiration,dte,side,strike,iv,delta,openInterest,volume,underlyingPrice,updated,bid,ask", nonstandard: "false", ...(dated ? {} : { mode: "cached" }) });
  const key = createHash("sha1").update(`https://api.marketdata.app/v1/options/chain/SYN/?${params}`).digest("hex");
  const body = { optionSymbol: ["SYN-ZERO-C", "SYN-LATER-P"], expiration: [Date.parse("2026-10-30T20:00:00Z") / 1000, Date.parse("2026-11-13T21:00:00Z") / 1000], dte: [0, 14], side: ["call", "put"], strike: [115, 85],
    openInterest: [20, 0], volume: [100, 100], underlyingPrice: [100, 100], updated: [1793390400, 1793390400], bid: [.8, .8], ask: [1.2, 1.2] };
  writeFileSync(join(dir, `cache/md/${key}.json`), JSON.stringify({ at: Date.parse("2026-10-30T21:04:00Z"), body }));
  const result = child(`const {flowChain}=await import("./src/data/marketdata");const {withCachedData}=await import("./src/data/access");
    let credits=0,requests=0;const chain=await withCachedData(()=>flowChain("SYN","${from}","2026-11-13",{onCredits:n=>credits+=n,beforeRequest:()=>{requests++}}));
    console.log(JSON.stringify({chain,credits,requests}));`);
  expect(result.credits).toBe(0); expect(result.requests).toBe(0);
  expect(result.chain.rows.map((r: any) => [r.side, r.expiration, r.volume, r.openInterest])).toEqual([["put", "2026-11-13", 100, 0], ["call", "2026-10-30", 100, 20]]);
}));

test("provider failure spends at most its dispatched request and never invents no-flag controls", () => fixture((_dir, child) => {
  const failing = mockChain.replace('return {fetchedAt:new Date().toISOString()', 'throw new Error("Synthetic failure"); return {fetchedAt:new Date().toISOString()');
  const result = child(failing + `const {collectFlow}=await import("./scripts/collect-flow");
    const result=await collectFlow({symbols:["SYNA","SYNB","SYNC"],creditCap:400});
    const {flowSweeps}=await import("./src/data/flow");console.log(JSON.stringify({result,calls,sweeps:flowSweeps()}));`);
  expect(result.result).toMatchObject({ creditsSpent: 1, swept: 0, controls: 0, skipped: 3 });
  expect(result.calls).toHaveLength(1); expect(result.sweeps).toEqual([]);
}));

for (const status of [400, 404]) test(`flow skips one ${status} and collects the next symbol within the cap`, () => fixture((_dir, child) => {
  const mock = mockChain.replace('opts.beforeRequest(); opts.onCredits(1); calls.push({symbol,from,to});',
    `opts.beforeRequest(); calls.push({symbol,from,to}); if(symbol==="SYNA")throw new Error("MarketData.app ${status}: Synthetic symbol unavailable"); opts.onCredits(1);`);
  const result = child(mock + `const {collectFlow}=await import("./scripts/collect-flow");
    const result=await collectFlow({symbols:["SYNA","SYNB","SYNC"],creditCap:1});
    const {readFlowRows}=await import("./src/data/flow");console.log(JSON.stringify({result,calls,skips:readFlowRows().filter(r=>r.type==="skip")}));`);
  expect(result.result).toMatchObject({ creditsSpent: 1, swept: 1, skipped: 2 });
  expect(result.calls.map((r: any) => r.symbol)).toEqual(["SYNA", "SYNB"]);
  expect(result.skips[0].reason).toBe(`MarketData.app ${status}: Synthetic symbol unavailable`);
  expect(result.skips[1].reason).toBe("Run credit cap reached.");
}));

test("flow stops after three consecutive symbol failures", () => fixture((_dir, child) => {
  const mock = mockChain.replace('opts.beforeRequest(); opts.onCredits(1); calls.push({symbol,from,to});',
    'opts.beforeRequest(); calls.push({symbol,from,to}); throw new Error("MarketData.app 400: Synthetic symbol unavailable");');
  const result = child(mock + `const {collectFlow}=await import("./scripts/collect-flow");
    const result=await collectFlow({symbols:["SYNA","SYNB","SYNC","SYND"],creditCap:10});
    const {readFlowRows}=await import("./src/data/flow");console.log(JSON.stringify({result,calls,skips:readFlowRows().filter(r=>r.type==="skip"),errors:readFlowRows().filter(r=>r.type==="error")}));`);
  expect(result.calls).toHaveLength(3);
  expect(result.result).toMatchObject({ creditsSpent: 0, swept: 0, skipped: 4 });
  expect(result.skips[2].reason).toContain("Stopped after three consecutive symbol failures.");
  expect(result.skips[3].reason).toBe("Stopped after three consecutive symbol failures.");
  expect(result.result.error).toBe("4 of 4 requested symbols failed; no usable flow for this session.");
  expect(result.errors).toMatchObject([{ type: "error", failed: 4, attempted: 4 }]);
}));

test("a mostly failed run exits non-zero from the command line; a mostly good run does not", () => fixture((dir) => {
  const run = (failing: string) => {
    const preload = join(dir, `preload-${failing.length}.ts`), root = join(import.meta.dir, "..");
    writeFileSync(preload, `import {mock} from "bun:test";
      const NativeDate=Date; const now=NativeDate.parse("2026-10-30T21:05:00Z");
      globalThis.Date=new Proxy(NativeDate,{construct:(t,a)=>Reflect.construct(t,a.length?a:[now]),get:(t,k)=>k==="now"?()=>now:Reflect.get(t,k)}) as any;
      globalThis.fetch=(async()=>{throw new Error("Synthetic network forbidden")}) as any;
      mock.module(${JSON.stringify(join(root, "src/data/report-dates"))},()=>({reportSymbols:()=>[],savedHoldingSymbols:()=>["SYNA","SYNB","SYNC"],readReportDates:()=>undefined}));
      mock.module(${JSON.stringify(join(root, "src/data/marketdata"))},()=>({cachedEarnings:()=>[],wildChain:async()=>{throw new Error("Unexpected")},
        flowChain:async(symbol:string,_f:string,_t:string,opts:any)=>{opts.beforeRequest(); if(${JSON.stringify(failing)}.includes(symbol))throw new Error("MarketData.app 400: Invalid date."); opts.onCredits(1);
          return {fetchedAt:new Date().toISOString(),rows:[{optionSymbol:symbol+"-C",expiration:"2026-11-06",dte:7,side:"call",strike:100,underlyingPrice:100,volume:100,openInterest:20,bid:.8,ask:1.2,updated:"2026-10-30T20:00:00Z",multiplier:100,multiplierSource:"standard_contract_filter"}]};}}));`);
    return Bun.spawnSync(["bun", "--preload", preload, "scripts/collect-flow.ts"], { cwd: root, env: { ...process.env, DESK_DATA_DIR: dir, OML_DIR: join(dir, "empty") }, stdout: "pipe", stderr: "pipe" });
  };
  const bad = run("SYNA,SYNB");
  expect(bad.exitCode).toBe(1);
  expect(bad.stderr.toString()).toContain("2 of 3 requested symbols failed");
  expect(readFileSync(join(dir, "flow/2026-10-30.jsonl"), "utf8")).toContain('"type":"error"');
  rmSync(join(dir, "flow"), { recursive: true, force: true });
  const good = run("SYNA");
  expect(good.exitCode).toBe(0);
  expect(readFileSync(join(dir, "flow/2026-10-30.jsonl"), "utf8")).not.toContain('"type":"error"');
}));

test("a successful flow request resets consecutive symbol failures", () => fixture((_dir, child) => {
  const mock = mockChain.replace('opts.beforeRequest(); opts.onCredits(1); calls.push({symbol,from,to});',
    'opts.beforeRequest(); calls.push({symbol,from,to}); if(symbol!=="SYNC")throw new Error("MarketData.app 400: Synthetic symbol unavailable"); opts.onCredits(1);');
  const result = child(mock + `const {collectFlow}=await import("./scripts/collect-flow");
    const result=await collectFlow({symbols:["SYNA","SYNB","SYNC","SYND","SYNE"],creditCap:10});console.log(JSON.stringify({result,calls}));`);
  expect(result.calls).toHaveLength(5);
  expect(result.result).toMatchObject({ swept: 1, skipped: 4, creditsSpent: 1 });
}));

for (const status of [401, 402, 403, 429, 503]) test(`flow stops immediately on ${status}`, () => fixture((_dir, child) => {
  const mock = mockChain.replace('return {fetchedAt:new Date().toISOString()', `throw new Error("MarketData.app ${status}: Synthetic provider failure"); return {fetchedAt:new Date().toISOString()`);
  const result = child(mock + `const {collectFlow}=await import("./scripts/collect-flow");
    const result=await collectFlow({symbols:["SYNA","SYNB"],creditCap:10});console.log(JSON.stringify({result,calls}));`);
  expect(result.calls).toHaveLength(1);
  expect(result.result).toMatchObject({ creditsSpent: 1, swept: 0, skipped: 2 });
}));

test("symbol failure diagnostics omit URLs, headers and credential values and stay short", () => {
  const reason = symbolFailureReason(new Error("MarketData.app 400: Invalid synthetic symbol https://example.invalid/?token=synthetic-canary Authorization: Bearer synthetic-header\nX-Synthetic: omitted"));
  expect(reason).toContain("MarketData.app 400: Invalid synthetic symbol");
  expect(reason).not.toMatch(/https:|token=|Authorization|synthetic-canary|synthetic-header|X-Synthetic/);
  expect(symbolFailureReason(new Error(`MarketData.app 404: ${"x".repeat(300)}`))!.length).toBeLessThan(190);
  // The provider's usual {s:"error"} body keeps its HTTP status in the text.
  expect(symbolFailureReason(new Error("MarketData.app error 400: Synthetic symbol unavailable"))).toBe("MarketData.app 400: Synthetic symbol unavailable");
  for (const error of [new Error("Synthetic network failure"), new Error("Flow credit cap reached."), new Error("MarketData.app error: Synthetic unknown failure"), new Error("MarketData.app error 429: Synthetic rate limit"), {}, undefined]) {
    expect(symbolFailureReason(error)).toBeUndefined();
  }
});
