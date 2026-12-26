import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Each probe runs in its own process with a synthetic data folder and pacing state.
// fakeClock: polite pacing sleeps advance a fake clock; otherwise FRED's real 10-second spacing applies.
function probe(body: string, fakeClock: boolean) {
  const dir = mkdtempSync(join(tmpdir(), "desk-macro-deadline-"));
  try {
    const pacing = fakeClock ? `{stateDir,now:()=>clock,sleep:async ms=>{clock+=ms;}}` : `{stateDir}`;
    const script = `import {macro} from './src/tools';import {fredSeries} from './src/data/fred';import {withPoliteHttp} from './src/data/polite-http';
      const fs=await import('node:fs'),path=await import('node:path');
      const stateDir=${JSON.stringify(join(dir, "http"))};fs.mkdirSync(stateDir,{recursive:true});
      const folder=path.join(process.env.DESK_DATA_DIR,'cache/fred');fs.mkdirSync(folder,{recursive:true});
      const save=(id,at,date)=>fs.writeFileSync(path.join(folder,id+'.json'),JSON.stringify({at,start:'2020-01-01',data:{id,title:id,units:'Percent',frequency:'Daily',obs:[{date,value:20}]}}));
      let clock=Date.now(),fredCalls=0;
      if(${fakeClock}) Date.now=()=>clock;
      // Other hosts have independent gates. Don't let their simulated sleeps advance the FRED clock.
      for(const host of ['query1.finance.yahoo.com','query2.finance.yahoo.com']) fs.writeFileSync(path.join(stateDir,host+'.json'),JSON.stringify({next:0,until:clock+3600e3,status:429,reason:'HTTP 429'}));
      globalThis.fetch=async(u)=>{const url=new URL(u);if(url.hostname!=='api.stlouisfed.org')return new Response('',{status:404});fredCalls++;
        if(url.pathname.endsWith('/release/dates'))return Response.json({count:0,release_dates:[]});
        if(url.pathname.endsWith('/observations'))return Response.json({observations:[{date:'2026-11-16',value:'1'}]});
        return Response.json({seriess:[{title:url.searchParams.get('series_id'),units:'Percent',frequency:'Daily'}]});};
      const out=await withPoliteHttp(${pacing},async()=>{${body}});
      console.log(JSON.stringify(out));process.exit(0);`;
    const r = Bun.spawnSync({ cmd: ["bun", "-e", script], cwd: join(import.meta.dir, ".."), env: { ...process.env, DESK_DATA_DIR: dir, OML_DIR: join(dir, "absent"), FRED_API_KEY: "synthetic-test-key" } });
    expect(r.stderr.toString()).not.toContain("error:");
    expect(r.exitCode).toBe(0);
    return JSON.parse(r.stdout.toString().trim().split("\n").at(-1)!);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

// All macro series except VIXCLS (old saved copy) and DGS10 (none) have a fresh cache.
const cacheSetup = `const cached=['DFF','DGS2','T10Y2Y','T10YIE','BAMLH0A0HYM2','DTWEXBGS','DGASNYH','DHOILNYH','DCOILWTICO','DCOILBRENTEU','UNRATE','PAYEMS','CPIAUCSL','PCEPILFE','WALCL','WTREGEN','RRPONTSYD','ECBASSETSW','JPNASSETS','DEXUSEU','DEXJPUS','DEXUSUK','DEXCHUS'];
  for(const id of cached)save(id,Date.now(),'2026-11-14');save('VIXCLS',Date.now()-3*864e5,'2026-11-10');`;

test("one complete pair fits at production spacing and timed-out work stops before return", () => {
  const r = probe(`${cacheSetup}
    const m=await macro({extra:['IC4WSA','SAHMREALTIME']});
    const atReturn=fredCalls;
    clock+=120000;await new Promise(resolve=>setImmediate(resolve));
    return {atReturn,fredCalls,done:m.rows.filter(row=>!row.missing).map(row=>row.id),
      timelimit:m.missing.filter(x=>x.id==='DGS10'),calendar:m.releaseCalendar.coverage.map(c=>c.status)};`, true);
  expect(r).toEqual({atReturn:3,fredCalls:3,done:["DFF"],timelimit:[{id:"DGS10",reason:"timed out"}],calendar:Array(6).fill("unavailable")});
});

test("a provider pause is honoured: no FRED request, old files ignored and missing rows name the pause", () => {
  const r = probe(`${cacheSetup}
    fs.writeFileSync(path.join(stateDir,'api.stlouisfed.org.json'),JSON.stringify({next:0,until:clock+3600e3,status:429,reason:'HTTP 429'}));
    const m=await macro({},5000);const vix=m.rows.find(x=>x.id==='VIXCLS');
    return {fredCalls,vix:vix.missing,missing:m.missing.filter(x=>x.id==='DGS10')};`, true);
  expect(r).toEqual({ fredCalls: 0, vix: true, missing: [{ id: "DGS10", reason: "paused by provider" }] });
});

test("concurrent reads of the same series are independent requests", () => {
  const r = probe(`const [a,b]=await Promise.all([fredSeries('VIXCLS','2026-08-18'),fredSeries('VIXCLS','2026-08-18')]);
    return {fredCalls,same:JSON.stringify(a.obs)===JSON.stringify(b.obs),obs:a.obs.length};`, true);
  expect(r).toEqual({ fredCalls: 4, same: true, obs: 1 });
});
