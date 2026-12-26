import { expect, test } from "bun:test";
async function probe(mode: string) {
 const p=Bun.spawn([process.execPath,"test/fixtures/weekday-bars-probe.ts",mode],{env:{ TMPDIR: process.env.TMPDIR!, DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!, DESK_HTTP_STATE_DIR: process.env.DESK_HTTP_STATE_DIR!,PATH:process.env.PATH!,HOME:process.env.HOME!},stdout:"pipe",stderr:"pipe"});
 const out=await new Response(p.stdout).text(),err=await new Response(p.stderr).text();expect(await p.exited).toBe(0);if(err)throw Error(err);return JSON.parse(out);
}
test("non-US requests use UTC and retain only requested settled dates",async()=>{
 const r=await probe("utc");expect(r.requests).toEqual([{symbol:"AAA",end:"20260930-23:59:59",currency:"EUR",conId:456}]);
 expect(r.rows.map((b:any)=>b.date)).toEqual(["2026-09-29","2026-09-30"]);expect(r.paid).toBe(0);expect(r.result.broker.codes).toEqual([]);
});
test("broker refusal survives the non-US fallback refusal without cancellation noise or private details",async()=>{
 const r=await probe("refusal");expect(r.result.results[0]).toMatchObject({status:"unavailable",brokerError:{code:10314,reason:"Invalid historical end date/time."},error:"No verified US MarketData fallback for this held contract; retained existing bars."});
 expect(r.result.broker.codes).toEqual([10314]);expect(JSON.stringify(r.status)).not.toContain("synthetic account");expect(JSON.stringify(r.status)).not.toContain("gateway.invalid");
});
test("a non-US venue holiday is not rejected as an omitted New York session",async()=>{
 const r=await probe("venue-holiday");expect(r.paid).toBe(0);expect(r.result.results[0]).toMatchObject({status:"venue_calendar_unverified",asOf:"2026-04-30"});
 expect(r.coverage.missingSessions).toEqual([]);expect(r.coverage.calendarVerified).toBe(false);expect(r.coverage.expectedThrough).toBeNull();
});
test("a non-US session on a New York holiday is collected without claiming a verified venue calendar",async()=>{
 const r=await probe("ny-holiday");expect(r.requests[0].end).toBe("20261126-23:59:59");expect(r.rows.map((b:any)=>b.date)).toEqual(["2026-11-25","2026-11-26"]);
 expect(r.result.results[0].status).toBe("venue_calendar_unverified");expect(r.result.coverage.completeSymbols).toBe(0);expect(r.paid).toBe(0);
});
