import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

async function probe(mode: string) {
  const dir=mkdtempSync(join(tmpdir(),"desk-standalone-"));
  try {
    const env: Record<string,string|undefined>={...process.env,DESK_DATA_DIR:join(dir,"desk"),OML_DIR:join(dir,"legacy")};
    delete env.DESK_ENV_FILE;
    const child=Bun.spawn([process.execPath,"test/fixtures/standalone-probe.ts",mode],{cwd:join(import.meta.dir,".."),env,stdout:"pipe",stderr:"pipe"});
    const [out,err]=await Promise.all([new Response(child.stdout).text(),new Response(child.stderr).text()]);
    expect(await child.exited).toBe(0);expect(err).toBe("");return JSON.parse(out);
  }finally{rmSync(dir,{recursive:true,force:true});}
}
test("desk env precedes legacy, process env wins, missing names fall back",async()=>{
  expect(await probe("secrets")).toEqual({desk:true,quoted:true,process:true,fallback:true,missing:true});
});
test("DESK_ENV_FILE selects a private env file before both default and legacy files",async()=>{
  expect(await probe("env-file")).toEqual({selected:true});
});
test("all Flex readers prefer desk statements and fall back per absent file",async()=>{
  expect(await probe("readers")).toEqual({first:{symbol:"AAA",nav:1000,lot:{quantity:4,over1yPct:100},trade:"LEGACY",wealth:[1000,900]},deskTrade:"AAA",fallbackSymbol:"LEGACY"});
});
test("two-step Flex fetch saves exact XML and fetch time, naming missing native sections",async()=>{
  const r=await probe("fetch-success");
  expect(r.result).toEqual({kind:"account",fetchedAt:"2026-10-02T12:00:00.000Z",missingSections:["Cash Transactions","Change in NAV"]});
  expect(r.steps).toEqual(["SendRequest","GetStatement"].map(step=>({step,origin:"https://ndcdyn.interactivebrokers.com",version:"3",tokenMatches:true,queryMatches:true,redirect:"manual"})));
  expect(r.waits).toEqual([15000]);expect(r.savedExact).toBe(true);expect(r.meta).toEqual({fetchedAt:"2026-10-02T12:00:00.000Z",missingSections:["Cash Transactions","Change in NAV"]});expect(r.positions).toBe("AAA");expect(r.flows).toBe(false);
});
test("generation pending has no polling and leaves last good statement intact",async()=>{
  expect(await probe("fetch-pending")).toEqual({error:"Flex account GetStatement: IBKR error 1019 (statement generation in progress; try a later explicit fetch); existing statements retained.",steps:2,waits:[15000],retained:true,metaExists:false});
});
test("a cold one-year trades statement gets one 120-second wait and one retrieval, not polling", async () => {
  expect(await probe("fetch-trades-slow")).toEqual({result:{kind:"trades",fetchedAt:"2026-10-02T12:00:00.000Z",missingSections:["Cash Transactions","Change in NAV"]},steps:2,waits:[120000],tradeSymbol:"AAA"});
});
test("Flex error payloads never leak secret values or replace valid XML",async()=>{
  expect(await probe("fetch-send-error")).toEqual({error:"Flex account SendRequest: IBKR error 1012; existing statements retained.",steps:1,waits:[],retained:true,metaExists:false});
});
test("Flex network failures hide credential-bearing exceptions",async()=>{
  expect(await probe("fetch-network")).toEqual({error:"Flex account SendRequest: request failed; existing statements retained.",steps:1,waits:[],retained:true,metaExists:false});
});
test("invalid statement body is absent instead of clobbering cached evidence",async()=>{
  expect(await probe("fetch-invalid")).toEqual({error:"Flex account: response is not a complete XML statement; existing statements retained.",steps:2,waits:[15000],retained:true,metaExists:false});
});
test("explicit background account refresh invalidates the old fallback cache", async () => {
  const r = await probe("refresh");
  expect(r.before).toBe("LEGACY"); expect(r.after).toBe("AAA"); expect(r.steps).toBe(4); expect(r.waits).toEqual([15000,1100,120000]);
  expect(r.refreshed).toEqual({ day: "2026-10-02", startedAt: "2026-10-02T12:00:00.000Z", deadline: "2026-10-02T12:22:00.000Z", status: "complete",
    responses: ["account", "trades"].flatMap(kind => [{ kind, step: "SendRequest", attempt: 1, at: "2026-10-02T12:00:00.000Z", status: "success" }, { kind, step: "GetStatement", attempt: 1, at: "2026-10-02T12:00:00.000Z", status: "received" }]),
    results: ["account", "trades"].map(kind => ({ kind, fetchedAt: "2026-10-02T12:00:00.000Z", missingSections: [], status: "complete" })) });
});
test("successful background account fetch invalidates cache even when the trades fetch fails", async () => {
  const r = await probe("refresh-partial");
  expect(r.before).toBe("LEGACY"); expect(r.after).toBe("AAA"); expect(r.steps).toBe(3); expect(r.waits).toEqual([15000,1100]);
  expect(r.refreshed.status).toBe("failed");
  expect(r.refreshed.results[1]).toEqual({ kind: "trades", status: "failed", message: "Flex trades SendRequest: request failed; existing statements retained." });
});

for(const mode of ["usage-shared","usage-own","usage-shared-missing-balance","usage-own-missing-balance"]){
  test(`${mode}: one provider observation, no duplicate charge or missing balance undercount`,async()=>{
    const r=await probe(mode);expect(r).toEqual({calls:1,rows:2,observedConsumed:4,last:{providerId:"marketdata-app",capability:"market.quotes.v1",consumed:3,limit:10000,remaining:mode.endsWith("missing-balance")?null:9996},deskUsed:3,providerRemaining:9996,inFlight:0,legacyCreated:!mode.startsWith("usage-own"),otherRows:mode.startsWith("usage-own")?0:1});
  });
}
test("an empty OML directory keeps provider observations in the desk, without double-counting", async () => {
  expect(await probe("usage-own-empty")).toEqual({calls:1,rows:2,observedConsumed:4,last:{providerId:"marketdata-app",capability:"market.quotes.v1",consumed:3,limit:10000,remaining:9996},deskUsed:3,providerRemaining:9996,inFlight:0,legacyCreated:true,otherRows:0});
});
test("unknown provider debit leaves the shared balance unavailable",async()=>{
  expect(await probe("usage-shared-unknown-charge")).toEqual({calls:1,rows:2,observedConsumed:1,last:{providerId:"marketdata-app",capability:"market.quotes.v1",consumed:null,limit:10000,remaining:null},deskUsed:1,providerRemaining:null,inFlight:0,legacyCreated:true,otherRows:1});
});

for (const mode of ["privacy", "privacy-selected"]) test(`${mode}: HTTP redactor covers desk and overridden legacy secrets`, async () => {
  expect(await probe(mode)).toEqual({ redacted: true });
});
for (const suffix of ["missing-balance", "unknown-charge", "empty-charge"]) test(`same millisecond ${suffix} preserves shared debit accounting`, async () => {
  const result = await probe(`usage-shared-same-time-${suffix}`);
  expect(result.providerRemaining).toBe(suffix === "missing-balance" ? 9996 : null);
  expect(result.deskUsed).toBe(suffix === "missing-balance" ? 3 : 1);
  expect(result.rows).toBe(2);
  expect(result.calls).toBe(1);
});
