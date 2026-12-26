import {expect,test} from "bun:test";
import {mkdtempSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
async function probe(mode:string){const root=mkdtempSync(join(tmpdir(),'desk-bounded-bars-'));try{
 const p=Bun.spawn([process.execPath,join(import.meta.dir,'fixtures/ibkr-bars-bounds-probe.ts'),root,mode],{env:{ TMPDIR: process.env.TMPDIR!, DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!,PATH:process.env.PATH!,HOME:join(root,'home')},stdout:'pipe',stderr:'pipe'});
 const timer=setTimeout(()=>p.kill('SIGKILL'),5000);
 try{const [out,err,exit]=await Promise.all([new Response(p.stdout).text(),new Response(p.stderr).text(),p.exited]);if(exit)throw Error(err||'Fake lifecycle stalled');return JSON.parse(out);}finally{clearTimeout(timer);}
}finally{rmSync(root,{recursive:true,force:true});}}
for(const mode of ['abort-before','invalid','connect-abort','connect-timeout','connect-configured','connect-wall','response-abort','response-close','response-timeout','response-farm','response-disconnect','response-edge','configured','wall','pace-abort','pace-close','pace-expiry','cap','pacing-budget'])test(`bounded historical lifecycle owns ${mode}`,async()=>{
 const r=await probe(mode);expect(r.outcome).toBe('rejected');expect(r.listeners).toBe(0);expect(r.timers).toBe(0);
 if(['abort-before','invalid'].includes(mode)){expect(r.constructed).toBe(0);expect(r.disconnects).toBe(0);}else expect(r.disconnects).toBe(1);
 expect(new Set(r.cancels).size).toBe(r.cancels.length);
 if(mode.startsWith('connect') || ['abort-before','invalid','response-edge'].includes(mode))expect(r.requests).toBe(0);
 else expect(r.requests).toBe(mode==='cap'?10:mode==='pacing-budget'?2:1);
 if(mode.startsWith('pace'))expect(r.concurrent).toBe('rejected');
 if(mode==='cap')for(let i=1;i<r.starts.length;i++)expect(r.starts[i]-r.starts[i-1]).toBeGreaterThanOrEqual(1000);
 if(['connect-timeout','connect-configured','connect-wall','response-timeout','configured','wall'].includes(mode))expect(r.beforeDeadline).toBe('');
});
test('no-option historical collector interface retains successful raw daily behavior',async()=>{
 const r=await probe('legacy');expect(r.outcome).toBe('success');expect(r.requests).toBe(1);expect(r.disconnects).toBe(1);expect(r.cancels).toHaveLength(1);expect(r.timers).toBe(0);
});
