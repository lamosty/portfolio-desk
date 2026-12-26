import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

async function probe(mode:string) {
 const root=mkdtempSync(join(tmpdir(),"desk-resolution-cache-"));
 try {
  const p=Bun.spawn([process.execPath,join(import.meta.dir,"fixtures/option-resolution-cache-probe.ts"),root,mode],{env:{ TMPDIR: process.env.TMPDIR!, DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!,PATH:process.env.PATH!,HOME:join(root,"home")},stdout:"pipe",stderr:"pipe"});
  const [out,err,exit]=await Promise.all([new Response(p.stdout).text(),new Response(p.stderr).text(),p.exited]);
  if(exit)throw Error(err);const result=JSON.parse(out);
  expect(result.fetches).toBe(0);expect(result.connections).toBe(0);expect(result.unchanged).toBe(true);
  return result;
 } finally { rmSync(root,{recursive:true,force:true}); }
}
test("indexed selected contract survives more than 611 unrelated records and a hazardous unrelated file",async()=>{
 const r=await probe("large-indexed");expect(r.found).toBe(true);expect(r.usable).toBe(true);expect(r.quote).toMatchObject({bid:2,ask:4,underlyingPrice:105,source:"marketdata"});
});
test("a large cache without an index refuses admission without acquisition",async()=>{
 const r=await probe("large-unindexed");expect(r.found).toBe(false);expect(r.usable).toBe(false);expect(r.quote.bid).toBeUndefined();expect(r.quote.fallbackReason).toContain("AAA261030C00110000");expect(r.quote.fallbackReason).toContain("lookup bound");
});
test("an indexed cache treats a contract without an entry as unsaved instead of scanning the whole cache",async()=>{
 const r=await probe("large-absent");expect(r.found).toBe(false);expect(r.usable).toBe(false);expect(r.quote.bid).toBeUndefined();expect(r.quote.fallbackReason).not.toContain("lookup bound");
});
test("legacy small-cache lookup retains its inclusive bound",async()=>{
 expect((await probe("legacy-boundary")).usable).toBe(true);expect((await probe("legacy-overflow")).found).toBe(false);
});
test("newest consistent evidence is retained, while old qualification cannot freshen a delayed price",async()=>{
 expect((await probe("newest")).observedAt).toBe("2026-09-30T14:59:59.000Z");
 const r=await probe("stale-price");expect(r.found).toBe(true);expect(r.usable).toBe(false);
});
test("saved details that conflict with an indexed or legacy chain refuse pricing", async () => {
 for (const mode of ["details-conflict", "legacy-details-conflict"]) {
  const r = await probe(mode);
  expect(r.found).toBe(false);
  expect(r.quote.fallbackReason).toContain("saved contract identities conflict");
  expect(r.quote.bid).toBeUndefined();
 }
});
test("saved details and chain agree when only the broker's expiry spelling differs", async () => {
 const r = await probe("details-expiry-format");
 expect(r.found).toBe(true);
 expect(r.usable).toBe(true);
 const c = await probe("details-expiry-format-conflict");
 expect(c.found).toBe(false);
 expect(c.quote.fallbackReason).toContain("saved contract identities conflict");
});
test("saved details require a complete bounded legacy check when no index exists", async () => {
 const r = await probe("legacy-details-overflow");
 expect(r.quote.fallbackReason).toContain("lookup bound");
 expect(r.quote.bid).toBeUndefined();
});
test("an expiry shares its saved details and legacy scan while checking each contract", async () => {
 const r = await probe("legacy-details-batch");
 expect(r).toMatchObject({ found: true, detailsOpens: 1, chainOpens: 1, legacyScans: 1 });
 expect(r.conflict).toContain("saved contract identities conflict");
});
for(const mode of ["wrong-option","invalid-multiplier","invalid-security","unsupported-underlying","wrong-underlying","future","ambiguous","conflict","stale-reference","dangling-reference","index-symlink","target-symlink","cache-symlink","reference-bound","byte-bound"])
 test(`selected resolution refuses invalid or bounded evidence: ${mode}`,async()=>{const r=await probe(mode);expect(r.found).toBe(false);expect(r.usable).toBe(false);});
for(const where of ["legacy","ref","source"])for(const kind of ["fifo","symlink","directory","hardlink","oversized","malformed"])
 test(`selected resolution refuses unsafe ${where} ${kind}`,async()=>{const r=await probe(`${where}-${kind}`);expect(r.found).toBe(false);expect(r.usable).toBe(false);});
