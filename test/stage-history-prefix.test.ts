import {expect,test} from 'bun:test';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
async function probe(mode:string){const root=mkdtempSync(join(tmpdir(),'desk-stage-prefix-'));try{
 const p=Bun.spawn([process.execPath,join(import.meta.dir,'fixtures/stage-history-prefix-probe.ts'),root,mode],{env:{ TMPDIR: process.env.TMPDIR!, DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!,PATH:process.env.PATH!,HOME:join(root,'home')},stdout:'pipe',stderr:'pipe'});
 const timer=setTimeout(()=>p.kill('SIGKILL'),5000);try{const [out,err,exit]=await Promise.all([new Response(p.stdout).text(),new Response(p.stderr).text(),p.exited]);if(exit)throw Error(err||'Fake stage stalled');return JSON.parse(out);}finally{clearTimeout(timer);}
}finally{rmSync(root,{recursive:true,force:true});}}
test('Phase A stages ten bounded broker-only windows; copied readers retain exact tail/latest400/technicals',async()=>{
 const r=await probe('positive');expect(r.result.status).toBe('staged');expect(r.requests).toBe(10);expect(r.opens).toBe(1);expect(r.closes).toBe(1);expect(r.forbidden).toEqual([]);
 expect(r.result.paidRequests).toBe(0);expect(r.result.paidCredits).toBe(0);expect(r.result.pendingWindows).toEqual([]);expect(r.options).toMatchObject({deadline:480000,cap:30000,max:10});
 expect(r.comparison).toMatchObject({exactRawTail:true,normalizedTail:true,latest400:true,technical:true,coverageFrom:'2021-07-20'});expect(r.comparison.after).toBeGreaterThan(r.comparison.before);
 expect(r.windows).toHaveLength(5);expect(r.windows[0].from).toBe('2021-07-20');expect(r.windows[4].to).toBe('2025-08-19');
});
for(const mode of ['clipped','gap','duplicate','conflict','short-overlap','short19','retained-basis','first-date','identity','currency','future-identity','basis','raw-basis','premature-overlap','outside-boundary','raw-partial','raw-incomplete','raw-volume-incomplete','duplicate-partial','retained-incomplete-conflict'])test(`unsupported prefix remains quarantined: ${mode}`,async()=>{
 const r=await probe(mode);expect(r.result.status).toBe('quarantined');expect(r.files).not.toContain('rsp-proposal.json');expect(r.forbidden).toEqual([]);expect(r.requests).toBeLessThanOrEqual(10);expect(r.closes).toBe(1);
 expect(r.result.coverageFrom).toBe('2021-07-20');expect(r.result.results.find((x:any)=>x.symbol==='RSP').status).toBe('quarantined');
});
for(const mode of ['boundary-plus','boundary-minus','duplicate-same','exact20','retained-incomplete-agreeing'])test(`agreeing native overlap preserves retained rows: ${mode}`,async()=>{const r=await probe(mode);expect(r.result.status).toBe('staged');expect(r.comparison.exactRawTail).toBe(true);if(mode==='exact20')expect(r.result.results[0].overlapSessions).toBe(20);});
for(const mode of ['abort-before','cancel-late','wall-late','write-expiry','failure'])test(`stage cancellation suppresses late raw/proposal/status publication: ${mode}`,async()=>{
 const r=await probe(mode);expect(r.result.status).toBe('stopped');expect(r.files.some((x:string)=>x.endsWith('.tmp'))).toBe(false);expect(r.files).not.toContain('rsp-proposal.json');expect(r.forbidden).toEqual([]);
 if(mode==='abort-before'){expect(r.opens).toBe(0);expect(r.files).toEqual([]);expect(r.result.pendingWindows).toHaveLength(10);}else expect(r.closes).toBe(1);
 if(['cancel-late','wall-late'].includes(mode)){expect(r.files).toEqual(['rsp-raw-1.json']);expect(r.result.pendingWindows).toHaveLength(9);expect(r.requests).toBe(2);}
 else expect(r.files).toEqual([]);
});
for(const mode of ['canonical-root','root-swap'])test(`stage ownership cannot write into the canonical store: ${mode}`,async()=>{
 const r=await probe(mode);expect(r.result.status).toBe('stopped');expect(r.retainedSourceUnchanged).toBe(true);expect(r.files).toEqual(['rsp.json','tlt.json']);
 expect(r.result.artifacts).toEqual([]);expect(r.forbidden).toEqual([]);if(mode==='canonical-root')expect(r.requests).toBe(0);else{expect(r.requests).toBe(1);expect(r.abandonedStageFiles).toEqual([]);}
});
for(const mode of ['temp-collision','temp-replacement','temp-replacement-live'])test(`temporary publication never deletes or publishes foreign bytes: ${mode}`,async()=>{
 const r=await probe(mode);expect(r.result.status).toBe('stopped');expect(r.requests).toBe(1);expect(r.result.artifacts).toEqual([]);expect(r.files).toEqual(['.rsp-raw-1.json.fixed-test-nonce.tmp']);
 expect(r.collisionContent).toBe(mode==='temp-collision'?'foreign-original':'foreign-replacement');expect(r.forbidden).toEqual([]);
});
