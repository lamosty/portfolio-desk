import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { secret } from "../../src/config";

const dir = process.env.DESK_DATA_DIR!, mode = process.argv[2]!, oml = process.env.OML_DIR!;
mkdirSync(dir, { recursive: true });
if (!mode.startsWith("usage-own")) mkdirSync(oml, { recursive: true });
writeFileSync(join(dir, "desk.config.json"), JSON.stringify({ benchmark: "BENCH", universesFile: "themes.json", ibkr: { timeoutMs: 5 }, marketdata: { dailyBudget: 10, reserveFloor: 0 } }));
writeFileSync(join(dir, "themes.json"), '{"universes":{}}');
let clock = "2026-10-02T12:00:00.000Z";
const NativeDate = Date;
globalThis.Date = class extends NativeDate {
  constructor(value?: string | number) { super(value ?? clock); }
  static now() { return NativeDate.parse(clock); }
} as unknown as DateConstructor;

if (mode === "privacy" || mode === "privacy-selected") {
  const file = mode === "privacy-selected" ? join(dir, "selected.env") : join(dir, ".env");
  if (mode === "privacy-selected") process.env.DESK_ENV_FILE = file;
  writeFileSync(file, 'export FLEX_TOKEN="synthetic-desk-flex" # private\nFRED_API_KEY=synthetic-desk-fred\n');
  writeFileSync(join(oml, ".env"), 'FLEX_TOKEN=synthetic-legacy-flex\n');
  const { responseRedactor } = await import("../../src/web/privacy");
  const result = responseRedactor()({ body: "synthetic-desk-flex synthetic-desk-fred synthetic-legacy-flex" });
  console.log(JSON.stringify({ redacted: JSON.stringify(result) === JSON.stringify({body: "[private] [private] [private]"}) }));
  process.exit();
}

if (mode === "secrets") {
  writeFileSync(join(oml, ".env"), 'PROBE_PRIORITY=synthetic-legacy\nPROBE_FALLBACK=synthetic-fallback\n');
  writeFileSync(join(dir, ".env"), 'export PROBE_PRIORITY="synthetic-desk" # comment\nPROBE_QUOTED=\'synthetic # quoted\'\n');
  const first = secret("PROBE_PRIORITY") === "synthetic-desk", quoted = secret("PROBE_QUOTED") === "synthetic # quoted";
  process.env.PROBE_PRIORITY = "synthetic-process";
  console.log(JSON.stringify({ desk: first, quoted, process: secret("PROBE_PRIORITY") === "synthetic-process", fallback: secret("PROBE_FALLBACK") === "synthetic-fallback", missing: secret("PROBE_ABSENT") === undefined }));
  process.exit();
}
if (mode === "env-file") {
  writeFileSync(join(oml, ".env"), 'PROBE_PRIORITY=synthetic-legacy\n');
  writeFileSync(join(dir, ".env"), 'PROBE_PRIORITY=synthetic-default\n');
  process.env.DESK_ENV_FILE = join(dir,"selected.env");
  writeFileSync(process.env.DESK_ENV_FILE, 'PROBE_PRIORITY=synthetic-selected\n');
  console.log(JSON.stringify({ selected: secret("PROBE_PRIORITY") === "synthetic-selected" }));
  process.exit();
}

const xml = (symbol: string, total: number, sections = "") => `<FlexQueryResponse><FlexStatements count="1"><FlexStatement accountId="SYNTHETIC" currency="USD" fromDate="20260930" toDate="20261001" whenGenerated="20261002;110000">
<AccountInformation currency="USD"/><OpenPositions><OpenPosition symbol="${symbol}" assetCategory="STK" currency="USD" fxRateToBase="1" position="4" markPrice="50" positionValue="200" levelOfDetail="SUMMARY"/><OpenPosition symbol="${symbol}" assetCategory="STK" position="4" levelOfDetail="LOT" holdingPeriodDateTime="20250101;120000"/></OpenPositions>
<CashReportCurrency currency="BASE_SUMMARY" endingCash="800"/><EquitySummaryByReportDateInBase reportDate="20261001" total="${total}"/>
<Trades><Trade symbol="${symbol}" assetCategory="STK" buySell="BUY" quantity="2" tradePrice="50" currency="USD" fxRateToBase="1" fifoPnlRealized="0" tradeDate="20261001" levelOfDetail="EXECUTION"/></Trades>${sections}</FlexStatement></FlexStatements></FlexQueryResponse>`;
const complete = '<CashTransactions/><ChangeInNAV total="1000"/>';
const legacy = xml("LEGACY", 900), own = xml("AAA", 1000, complete);
mkdirSync(join(oml,"data","market-history"), { recursive:true });
writeFileSync(join(oml,"data","latest.xml"), legacy);
writeFileSync(join(oml,"data","trades-latest.xml"), legacy);
const flex = await import("../../src/data/flex");
if (mode === "readers") {
  mkdirSync(join(dir,"flex")); writeFileSync(join(dir,"flex","latest.xml"), own);
  const first = { symbol: flex.flexPositions()?.positions[0]?.symbol, nav: flex.flexWealth()[0]?.nav,
    lot: flex.flexLotAges(new Date("2026-10-02T12:00:00Z")).get("AAA"), trade: flex.flexTrades("2026-09-01")?.trades[0]?.symbol, wealth: flex.flexWealth().map(x=>x.nav) };
  writeFileSync(join(dir,"flex","trades-latest.xml"),own);
  const deskTrade = flex.flexTrades("2026-09-01")?.trades[0]?.symbol;
  rmSync(join(dir,"flex","latest.xml"));
  console.log(JSON.stringify({ first, deskTrade, fallbackSymbol:flex.flexPositions()?.positions[0]?.symbol })); process.exit();
}

if (mode.startsWith("fetch") || mode.startsWith("refresh")) {
  writeFileSync(join(dir,".env"), 'FLEX_TOKEN=synthetic-flex-token\nFLEX_QUERY_ID=111\nFLEX_TRADES_QUERY_ID=222\n');
  const steps: object[] = [], waits: number[] = [];
  globalThis.setTimeout = ((fn: () => void, ms: number) => { waits.push(ms); queueMicrotask(fn); return 1; }) as unknown as typeof setTimeout;
  globalThis.fetch = (async (input: URL | RequestInfo, init?: RequestInit) => {
    const u = new URL(String(input)), send = u.pathname.endsWith("SendRequest");
    steps.push({ step: send ? "SendRequest" : "GetStatement", origin: u.origin, version:u.searchParams.get("v"),
      tokenMatches:u.searchParams.get("t")==="synthetic-flex-token", queryMatches:send?["111","222"].includes(u.searchParams.get("q")!):u.searchParams.get("q")==="777", redirect:init?.redirect });
    if (mode === "fetch-network") throw new Error("synthetic-flex-token private URL");
    if (mode === "refresh-partial" && send && u.searchParams.get("q") === "222") throw new Error("synthetic-flex-token private URL");
    if (send) return new Response(mode === "fetch-send-error" ? '<FlexStatementResponse><Status>Fail</Status><ErrorCode>1012</ErrorCode><ErrorMessage>synthetic-flex-token</ErrorMessage></FlexStatementResponse>'
      : '<FlexStatementResponse><Status>Success</Status><ReferenceCode>777</ReferenceCode><url>https://untrusted.invalid/</url></FlexStatementResponse>');
    if (mode === "fetch-pending" || (mode === "fetch-trades-slow" && waits.at(-1)! < 120000)) return new Response('<FlexStatementResponse><Status>Fail</Status><ErrorCode>1019</ErrorCode><ErrorMessage>synthetic-flex-token</ErrorMessage></FlexStatementResponse>');
    if (mode === "fetch-invalid") return new Response('<html>synthetic-flex-token</html>');
    return new Response(mode.startsWith("refresh") ? own : xml("AAA",1000));
  }) as typeof fetch;
  mkdirSync(join(dir,"flex"),{recursive:true}); writeFileSync(join(dir,"flex","latest.xml"),legacy);
  if (mode === "fetch-trades-slow") {
    const result = await flex.fetchFlex("trades");
    console.log(JSON.stringify({result,steps:steps.length,waits,tradeSymbol:flex.flexTrades("2026-09-01")?.trades[0]?.symbol})); process.exit();
  }
  if (mode.startsWith("refresh")) {
    const { mock } = await import("bun:test");
    mock.module("../../src/data/ibkr",()=>({ liveSnapshot:async()=>{throw Error("Synthetic offline");}, requireSession:async()=>{throw Error("Synthetic offline");} }));
    const { runFlexRefresh } = await import("../../src/data/flex-refresh");
    let worker: Promise<void> | undefined;
    const childProcess = await import("node:child_process");
    mock.module("node:child_process", () => ({ ...childProcess, spawn: (_command: string, args: string[]) => {
      worker = runFlexRefresh(args.at(-1)!, args.includes("--retry"));
      return { on() { return this; }, unref() {} };
    } }));
    const { account } = await import("../../src/tools");
    clock = "2026-10-02T04:00:00.000Z"; // Before the automatic morning slot.
    const before = await account({});
    clock = "2026-10-02T12:00:00.000Z";
    await account({ refreshFlex: true });
    await worker;
    const after = await account({});
    console.log(JSON.stringify({ before: before.holdings[0]?.symbol, after: after.holdings[0]?.symbol,
      refreshed: after.statement.refresh, steps: steps.length, waits })); process.exit();
  }

  try {
    const result=await flex.fetchFlex("account"),file=join(dir,"flex","latest.xml");
    console.log(JSON.stringify({result,steps,waits,savedExact:readFileSync(file,"utf8")===xml("AAA",1000),meta:JSON.parse(readFileSync(file+".meta.json","utf8")),positions:flex.flexPositions()?.positions[0]?.symbol,flows: flex.flexWealth()[0]?.flows.available}));
  }catch(e){console.log(JSON.stringify({error:(e as Error).message,steps:steps.length,waits,retained:readFileSync(join(dir,"flex","latest.xml"),"utf8")===legacy,metaExists:existsSync(join(dir,"flex","latest.xml.meta.json"))}));}
  process.exit();
}

if (mode.startsWith("usage")) {
  const shared=join(oml,"data","provider-usage","marketdata-app"),local=join(dir,"provider-usage","marketdata-app");
  const seed={schemaVersion:1,providerId:"marketdata-app",capability:"market.quotes.v1",observedAt:mode.includes("same-time")?clock:"2026-10-02T11:00:00.000Z",unit:"credits",limit:10000,remaining:9999,consumed:1,resetsAt:"2026-10-03T13:30:00.000Z"};
  if(mode.startsWith("usage-own")){rmSync(oml,{recursive:true});mkdirSync(local,{recursive:true});writeFileSync(join(local,"2026-10-02.jsonl"),JSON.stringify(seed)+"\n");}
  else {mkdirSync(shared,{recursive:true});writeFileSync(join(shared,"2026-10-02.jsonl"),JSON.stringify(seed)+"\n");mkdirSync(local,{recursive:true});writeFileSync(join(local,"2026-10-02.jsonl"),JSON.stringify({...seed,remaining:0})+"\n");}
  writeFileSync(join(mode.startsWith("usage-own")?local:shared,"2026-10-01.jsonl"),'null\n{}\n{"partial":\n');
  if (mode === "usage-own-empty") mkdirSync(oml);
  process.env.MARKETDATA_API_TOKEN="synthetic-market-token";
  let calls=0;
  globalThis.fetch=(async()=>{calls++;return new Response('{"s":"ok","last":[50]}',{headers:{...(mode.endsWith("unknown-charge")?{}:{"x-api-ratelimit-consumed":mode.endsWith("empty-charge")?"":"3"}),"x-api-ratelimit-limit":"10000",...(mode.endsWith("missing-balance") || mode.endsWith("unknown-charge") || mode.endsWith("empty-charge")?{}:{"x-api-ratelimit-remaining":"9996","x-api-ratelimit-reset":String(Date.parse(seed.resetsAt)/1000)})}});}) as unknown as typeof fetch;
  const md=await import("../../src/data/marketdata");await md.quote("SYNTH");await md.quote("SYNTH");
  const usedDir=mode.startsWith("usage-own")?local:shared,rows=readFileSync(join(usedDir,"2026-10-02.jsonl"),"utf8").trim().split("\n").map(s=>JSON.parse(s));
  const budget=md.budgetStatus();
  console.log(JSON.stringify({calls,rows:rows.length,observedConsumed:rows.reduce((s,r)=>s+r.consumed,0),last: {providerId:rows.at(-1).providerId,capability:rows.at(-1).capability,consumed:rows.at(-1).consumed,limit:rows.at(-1).limit,remaining:rows.at(-1).remaining},deskUsed:budget.usedLast24h,providerRemaining:budget.providerRemaining,inFlight:budget.inFlight,legacyCreated:existsSync(oml),otherRows:mode.startsWith("usage-own")?0:readFileSync(join(local,"2026-10-02.jsonl"),"utf8").trim().split("\n").length}));
}
