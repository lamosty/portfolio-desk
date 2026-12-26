import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
// Authored fictional FINRA-shaped data; no provider response was captured.
import response from "./fixtures/finra-authored-query.json";
import partitions from "./fixtures/finra-authored-partitions.json";

const cwd = join(import.meta.dir, ".."), date = "2026-10-14";
// Every child gets its own gate files, so a simulated refusal cannot affect another test or production.
const envFor = (dir: string) => ({ DESK_HTTP_PACE_MS: "0", DESK_HTTP_STATE_DIR: join(dir, "http"), PATH: process.env.PATH!, HOME: process.env.HOME!, DESK_DATA_DIR: dir, OML_DIR: join(dir, "oml") });
const prelude = `import {shortInterest} from './src/data/finra';const partitions=${JSON.stringify(partitions)}, authored=${JSON.stringify(response)};`;
function run(dir: string, script: string) {
  writeFileSync(join(dir, "desk.config.json"), JSON.stringify({ timeZone: "Europe/Berlin" }));
  const p = Bun.spawnSync({ cmd: ["bun", "-e", prelude + script], cwd, env: { TMPDIR: process.env.TMPDIR!, ...envFor(dir) } });
  expect(p.exitCode).toBe(0);
  return JSON.parse(p.stdout.toString());
}
function seed(dir: string, at = Date.now(), cycle = date, rows: unknown = response) {
  const cache = join(dir, "cache", "finra"); mkdirSync(cache, { recursive: true });
  writeFileSync(join(cache, "partitions.json"), JSON.stringify({ at, data: { partitionFields: ["settlementDate"], availablePartitions: [{ partitions: [cycle] }] } }));
  writeFileSync(join(cache, `${cycle}-ZZQX.json`), JSON.stringify({ at, data: rows }));
}

test("FINRA queries exact cycle and symbol, reuses per-symbol cache and never authenticates", () => {
  const dir = mkdtempSync(join(tmpdir(), "desk-finra-request-"));
  try {
    const r = run(dir, `const calls=[];let auth=false;globalThis.fetch=async(url,opts)=>{calls.push({url,method:opts.method??'GET',body:opts.body?JSON.parse(opts.body):undefined});auth ||= [...new Headers(opts.headers).keys()].some(name=>/authorization|cookie|key|token/i.test(name));return Response.json(url.includes('/partitions/')?partitions:JSON.parse(opts.body).domainFilters[0].values.includes('ZZQX')?authored:[]);};const a=await shortInterest(['zzqx','ZZQX']);const b=await shortInterest(['ZZQX']);const c=await shortInterest(['ABSENT']);const d=await shortInterest(['ABSENT','ZZQX']);console.log(JSON.stringify({a,b,c,d,calls,auth}));`);
    expect(r.calls).toEqual([
      { url: "https://api.finra.org/partitions/group/otcMarket/name/consolidatedShortInterest", method: "GET" },
      ...["ZZQX", "ABSENT"].map(symbol => ({ url: "https://api.finra.org/data/group/otcMarket/name/consolidatedShortInterest", method: "POST", body: { compareFilters: [{ compareType: "EQUAL", fieldName: "settlementDate", fieldValue: date }], domainFilters: [{ fieldName: "symbolCode", values: [symbol] }], limit: 2 } })),
    ]);
    expect(r.auth).toBe(false);
    expect(r.a).toMatchObject({ cached: false, settlementDate: date, rows: [{ symbol: "ZZQX", shortShares: 3200, daysToCover: 2, status: "reported" }] });
    expect(r.b).toMatchObject({ cached: true, fetchedAt: r.a.fetchedAt });
    expect(r.c).toMatchObject({ cached: false, rows: [{ symbol: "ABSENT", status: "not_covered" }] });
    expect(r.d.cached).toBe(true);
    expect(readdirSync(join(dir, "cache", "finra")).sort()).toEqual([`${date}-ABSENT.json`, `${date}-ZZQX.json`, "partitions.json"]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("hundreds of uncached symbols use 200-name chunks and cache every reported or absent symbol", () => {
  const dir = mkdtempSync(join(tmpdir(), "desk-finra-batch-")); seed(dir);
  try {
    const r = run(dir, `const calls=[];globalThis.fetch=async(url,opts)=>{const body=JSON.parse(opts.body);calls.push(body);return Response.json(body.domainFilters[0].values.filter(s=>['S0','S200','S404'].includes(s)).map(symbolCode=>({...authored[0],symbolCode})));};const symbols=['ZZQX',...Array.from({length:405},(_,i)=>'S'+i)];const a=await shortInterest(symbols);const b=await shortInterest([...symbols].reverse());console.log(JSON.stringify({calls,a:{cached:a.cached,count:a.rows.length,reported:a.rows.filter(r=>r.status==='reported').map(r=>r.symbol),absent:a.rows.filter(r=>r.status==='not_covered').length},b:{cached:b.cached,count:b.rows.length}}));`);
    expect(r.calls.map((c: any) => c.domainFilters[0].values.length)).toEqual([200, 200, 5]);
    expect(r.calls.map((c: any) => c.limit)).toEqual([201, 201, 6]);
    expect(r.calls.flatMap((c: any) => c.domainFilters[0].values)).toEqual(Array.from({ length: 405 }, (_, i) => `S${i}`));
    for (const call of r.calls) expect(call.compareFilters).toEqual([{ compareType: "EQUAL", fieldName: "settlementDate", fieldValue: date }]);
    expect(r.a).toEqual({ cached: false, count: 406, reported: ["ZZQX", "S0", "S200", "S404"], absent: 402 });
    expect(r.b).toEqual({ cached: true, count: 406 });
    expect(JSON.parse(readFileSync(join(dir, "cache", "finra", `${date}-S1.json`), "utf8")).data).toEqual([]);
    expect(JSON.parse(readFileSync(join(dir, "cache", "finra", `${date}-S404.json`), "utf8")).data[0].symbolCode).toBe("S404");
    expect(readdirSync(join(dir, "cache", "finra"))).toHaveLength(407);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a full batch page or duplicate symbol never writes false absent-coverage cache entries", () => {
  for (const full of [true, false]) {
    const dir = mkdtempSync(join(tmpdir(), "desk-finra-batch-invalid-"));
    try {
      const r = run(dir, `globalThis.fetch=async(url,opts)=>{if(url.includes('/partitions/'))return Response.json(partitions);const body=JSON.parse(opts.body);return Response.json(${full} ? Array.from({length:body.limit},()=>authored[0]) : [authored[0],authored[0]]);};console.log(JSON.stringify(await shortInterest(['ZZQX','FICX','FICY'])));`);
      expect(r.unavailable).toBe(true);
      expect(r.error).toContain(full ? "filled its page" : "Duplicate FINRA");
      expect(r.rows.map((row: any) => row.status)).toEqual(["unavailable", "unavailable", "unavailable"]);
      expect(readdirSync(join(dir, "cache", "finra"))).toEqual(["partitions.json"]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }
});

test("FINRA failed current query does not use expired or older-cycle cache or claim missing coverage", () => {
  const dir = mkdtempSync(join(tmpdir(), "desk-finra-outage-")); seed(dir, Date.now() - 13 * 3600_000, "2026-09-30");
  try {
    const r = run(dir, `globalThis.fetch=async(url)=>url.includes('/partitions/')?Response.json(partitions):new Response('unavailable',{status:503});console.log(JSON.stringify(await shortInterest(['ZZQX','ABSENT'])));`);
    expect(r).toMatchObject({ unavailable: true, error: "FINRA returned HTTP 503; short interest is unavailable.", rows: [{ symbol: "ZZQX", status: "unavailable" }, { symbol: "ABSENT", status: "unavailable" }] });
    expect(r.settlementDate).toBeUndefined(); expect(r.rows[0].shortShares).toBeUndefined();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("published cycle rollover forces an exact new-cycle query despite a fresh older-symbol cache", () => {
  const dir = mkdtempSync(join(tmpdir(), "desk-finra-rollover-")); seed(dir, Date.now(), "2026-09-30");
  const cache = join(dir, "cache", "finra", "partitions.json"); const old = JSON.parse(readFileSync(cache, "utf8")); old.at -= 13 * 3600_000; writeFileSync(cache, JSON.stringify(old));
  try {
    const r = run(dir, `const calls=[];globalThis.fetch=async(url,opts)=>{calls.push(opts.body?JSON.parse(opts.body):url);return Response.json(url.includes('/partitions/')?partitions:authored)};console.log(JSON.stringify({result:await shortInterest(['ZZQX']),calls}));`);
    expect(r.calls).toHaveLength(2); expect(r.calls[1].compareFilters[0].fieldValue).toBe(date);
    expect(r.result).toMatchObject({ cached: false, settlementDate: date, rows: [{ shortShares: 3200 }] });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("invalid and duplicate query responses remain unavailable and are never cached as absent", () => {
  for (const body of [[response[0], response[0]], [{ ...response[0], settlementDate: "2026-09-30" }], { error: "upstream error" }]) {
    const dir = mkdtempSync(join(tmpdir(), "desk-finra-invalid-"));
    try {
      const r = run(dir, `globalThis.fetch=async(url)=>Response.json(url.includes('/partitions/')?partitions:${JSON.stringify(body)});console.log(JSON.stringify(await shortInterest(['ZZQX'])));`);
      expect(r).toMatchObject({ unavailable: true, rows: [{ status: "unavailable" }] });
      expect(readdirSync(join(dir, "cache", "finra"))).toEqual(["partitions.json"]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }
});

test("cached-only reads use validated query caches and do not refresh missing symbol coverage", () => {
  const dir = mkdtempSync(join(tmpdir(), "desk-finra-cached-")); seed(dir, Date.now() - 13 * 3600_000);
  try {
    const r = run(dir, `import {withCachedData} from './src/data/access';globalThis.fetch=async()=>{throw Error('No network allowed')};const a=await withCachedData(()=>shortInterest(['ZZQX']));const b=await withCachedData(()=>shortInterest(['ABSENT']));console.log(JSON.stringify({a,b}));`);
    expect(r.a).toMatchObject({ cached: true, rows: [{ status: "reported" }] });
    expect(r.b).toMatchObject({ unavailable: true, rows: [{ status: "unavailable" }] });
    expect(r.b.error).toContain("no cached coverage");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("FINRA refusal and persisted cooldown stay visible, retain records and do not retry", () => {
  for (const status of [403, 429]) {
    const dir = mkdtempSync(join(tmpdir(), "desk-finra-refusal-"));
    try {
      const r = run(dir, `let calls=0;globalThis.fetch=async(url)=>{calls++;return url.includes('/partitions/')?Response.json(partitions):new Response('refused',{status:${status}})};const a=await shortInterest(['ZZQX']);const b=await shortInterest(['ZZQX']);console.log(JSON.stringify({a,b,calls}));`);
      expect(r.calls).toBe(2);
      expect(r.a.error).toContain(`FINRA refused the request (HTTP ${status})`);
      expect(r.b.error).toContain("cooldown");
      const refusal = JSON.parse(readFileSync(join(dir, "http", "refusals.jsonl"), "utf8").trim());
      expect(refusal).toMatchObject({ host: "api.finra.org", status }); expect(Date.parse(refusal.until)).toBeGreaterThan(Date.now());
      // A fresh process must also honour the persisted gate without making a request.
      const c = run(dir, `let calls=0;globalThis.fetch=async()=>{calls++;throw Error('No retry allowed')};console.log(JSON.stringify({result:await shortInterest(['ZZQX']),calls}));`);
      expect(c.calls).toBe(0); expect(c.result.error).toContain(`HTTP ${status}`); expect(c.result.error).toContain("cooldown");
      expect(c.result.error).toContain("Berlin time");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }
});

test("FINRA formats new refusal times in Berlin and keeps old-state status/cooldown wording", () => {
  const dir = mkdtempSync(join(tmpdir(), "desk-finra-times-"));
  try {
    const r = run(dir, `Date.now=()=>Date.parse('2026-11-02T05:06:49Z');globalThis.fetch=async(url)=>url.includes('/partitions/')?Response.json(partitions):new Response('refused',{status:403});const a=await shortInterest(['ZZQX']);const b=await shortInterest(['ZZQX']);console.log(JSON.stringify({a,b}));`);
    for (const result of [r.a, r.b]) {
      expect(result.error).toContain("at 06:06 on 2 Nov 2026 Berlin time");
      expect(result.error).toContain("retries after 06:06 on 3 Nov 2026 Berlin time");
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
  const old = mkdtempSync(join(tmpdir(), "desk-finra-old-gate-"));
  mkdirSync(join(old, "http"));
  writeFileSync(join(old, "http", "api.finra.org.json"), JSON.stringify({ next: 0, until: Date.now() + 24 * 3600_000, status: 403, reason: "HTTP 403" }));
  try {
    const r = run(old, `let calls=0;globalThis.fetch=async()=>{calls++;throw Error('No request allowed')};console.log(JSON.stringify({result:await shortInterest(['ZZQX']),calls}));`);
    expect(r.calls).toBe(0);
    expect(r.result.error).toBe("FINRA refused the request (HTTP 403); the desk is waiting for the source cooldown before retrying.");
  } finally { rmSync(old, { recursive: true, force: true }); }
});

test("short-interest MCP supports supplied symbols and defaults to holdings without foreign/crypto misidentification", async () => {
  const dir = mkdtempSync(join(tmpdir(), "desk-finra-mcp-")); seed(dir);
  for (const symbol of ["ABSENT", "FOREIGN", "TOKEN"]) writeFileSync(join(dir, "cache", "finra", `${date}-${symbol}.json`), JSON.stringify({ at: Date.now(), data: [] }));
  mkdirSync(join(dir, "oml", "data"), { recursive: true });
  const transport = new StdioClientTransport({ command: "bun", args: ["-e", `import {mock} from 'bun:test';mock.module('./src/data/ibkr',()=>({liveSnapshot:async()=>{throw new Error('Synthetic gateway offline')}}));globalThis.fetch=async()=>{throw Error('No network allowed')};await import('./src/server');`], cwd, env: { TMPDIR: process.env.TMPDIR!, ...envFor(dir) }, stderr: "pipe" });
  writeFileSync(join(dir, "oml", "data", "latest.xml"), '<FlexQueryResponse><FlexStatements><FlexStatement toDate="20261015" whenGenerated="20261016"><OpenPosition symbol="ZZQX" assetCategory="STK" currency="USD" position="1" positionValue="100"/><OpenPosition symbol="ZZQX OPTION" underlyingSymbol="ZZQX" assetCategory="OPT" currency="USD" position="1" positionValue="20"/><OpenPosition symbol="FOREIGN" assetCategory="STK" currency="EUR" position="1" positionValue="10"/><OpenPosition symbol="TOKEN" assetCategory="CRYPTO" currency="USD" position="1" positionValue="10"/></FlexStatement></FlexStatements></FlexQueryResponse>');
  const client = new Client({ name: "finra-test", version: "1" });
  try {
    await client.connect(transport);
    const call = async (arguments_: any) => {
      const r = await client.callTool({ name: "insiders", arguments: { mode: "short_interest", ...arguments_ } });
      expect(r.isError).toBeFalsy(); return JSON.parse((r.content as { text: string }[])[0]!.text);
    };
    expect((await call({ symbols: ["ZZQX", "ABSENT"] })).rows.map((r: any) => [r.symbol, r.status])).toEqual([["ZZQX", "reported"], ["ABSENT", "not_covered"]]);
    expect((await call({ symbol: "ZZQX" })).rows[0].daysToCover).toBe(2);
    const held = await call({}); expect(held.universeSource).toBe("flex_eod"); expect(held.universeAsOf).toBe("20261015");
    expect(held.rows.map((r: any) => [r.symbol, r.status, r.shortShares])).toEqual([["ZZQX", "reported", 3200], ["FOREIGN", "not_covered", undefined], ["TOKEN", "not_covered", undefined]]);
  } finally { await client.close(); rmSync(dir, { recursive: true, force: true }); }
});
