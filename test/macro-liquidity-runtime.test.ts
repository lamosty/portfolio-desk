import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

function probe(script: string) {
  const dir = mkdtempSync(join(tmpdir(), "desk-global-liquidity-"));
  try {
    const split = script.indexOf(";");
    const isolated = script.slice(0, split + 1) + `import {withPoliteHttp} from './src/data/polite-http';let clock=Date.now();await withPoliteHttp({stateDir:${JSON.stringify(join(dir,"http-pacing"))},now:()=>clock,sleep:async ms=>{clock+=ms;}},async()=>{` + script.slice(split + 1) + '});';
    const r = Bun.spawnSync({ cmd: ["bun", "-e", isolated], cwd: join(import.meta.dir, ".."), env: { ...process.env, DESK_DATA_DIR: dir, OML_DIR: join(dir, "absent"), FRED_API_KEY: "synthetic-test-key" } });
    expect(r.exitCode).toBe(0);
    return JSON.parse(r.stdout.toString());
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

test("BoE official CSV uses the total-assets series, date syntax and 12-hour cache", () => {
  expect(probe(`import {boeAssets} from './src/data/fred';let calls=0,params;
    globalThis.fetch=async(u)=>{calls++;const p=new URL(u).searchParams;params=[p.get('SeriesCodes'),p.get('Datefrom')];return new Response('DATE,RPQB75A\\r\\n31 Dec 2025,80000\\r\\n31 Mar 2026,100000\\r\\n');};
    const a=await boeAssets('2025-01-01');const b=await boeAssets('2025-01-01');console.log(JSON.stringify({calls,params,obs:a.obs,same:JSON.stringify(a)===JSON.stringify(b)}));`)).toEqual({ calls: 1, params: ["RPQB75A", "01/Jan/2025"], obs: [{ date: "2025-12-31", value: 80000 }, { date: "2026-03-31", value: 100000 }], same: true });
});

test("BoE malformed responses and fetch errors are absent with safe messages", () => {
  expect(probe(`import {boeAssets} from './src/data/fred';const errors=[];
    for(const text of ['<html>not CSV</html>','DATE,RPQB75A\\n31 Apr 2026,100','DATE,RPQB75A\\n31 Mar 2026,100\\n31 Dec 2025,90']){globalThis.fetch=async()=>new Response(text);try{await boeAssets('2025-01-01')}catch(e){errors.push(e.message)}}
    globalThis.fetch=async()=>{throw Error('private transport details')};try{await boeAssets('2025-01-01')}catch(e){errors.push(e.message)}console.log(JSON.stringify(errors));`)).toEqual(["BoE total assets invalid CSV", "BoE total assets invalid quarter end", "BoE total assets unordered observations", "BoE total assets request failed"]);
});

test("PBOC collection stays off without reading providers or modifying a saved table", () => {
  expect(probe(`import {pbocAssets,PBOC_GAP} from './src/data/fred';
    const fs=await import('node:fs'),path=await import('node:path');
    const folder=path.join(process.env.DESK_DATA_DIR,'cache/fred');fs.mkdirSync(folder,{recursive:true});
    const file=path.join(folder,'PBOCASSETS2026.json'),saved=JSON.stringify({at:Date.now(),data:{id:'PBOC_ASSETS',obs:[{date:'2026-01-31',value:100}]}});fs.writeFileSync(file,saved);
    let calls=0,error;globalThis.fetch=async()=>{calls++;throw new Error('Network forbidden');};
    try{await pbocAssets(2026)}catch(e){error=e.message}
    console.log(JSON.stringify({calls,error,same:fs.readFileSync(file,'utf8')===saved}));`)).toEqual({calls:0,error:"Chinese central-bank balance-sheet collection is off because its page forbids automated access.",same:true});
});

test("macro declares China missing while retaining the other banks and unchanged US net liquidity", () => {
  const r = probe(`import {macro} from './src/tools';
    const units={WALCL:'Millions of U.S. Dollars',ECBASSETSW:'Millions of Euros',JPNASSETS:'100 Million Yen',DEXUSEU:'U.S. Dollars to One Euro',DEXJPUS:'Japanese Yen to One U.S. Dollar',DEXUSUK:'U.S. Dollars to One U.K. Pound Sterling',DEXCHUS:'Chinese Yuan Renminbi to One U.S. Dollar'};
    const values={WALCL:120000,WTREGEN:10000,RRPONTSYD:2,ECBASSETSW:90000,JPNASSETS:150000,DEXUSEU:1.2,DEXJPUS:150,DEXUSUK:1.25,DEXCHUS:8};
    globalThis.fetch=async(u)=>{const url=new URL(u);if(url.hostname==='www.bankofengland.co.uk')return new Response('DATE,RPQB75A\\n31 Mar 2026,80000\\n30 Jun 2026,100000');
      if(url.hostname==='www.pbc.gov.cn')throw new Error('Forbidden Chinese source was contacted');
      if(url.pathname.endsWith('/release/dates'))return Response.json({count:0,release_dates:[]});
      const id=url.searchParams.get('series_id');if(url.pathname.endsWith('/observations'))return Response.json({observations:[{date:id==='JPNASSETS'?'2026-08-01':'2026-09-25',value:String(values[id]??100)}]});return Response.json({seriess:[{title:id,units:units[id]??'Index',frequency:id==='JPNASSETS'?'Monthly, End of Period':['WALCL','ECBASSETSW'].includes(id)?'Weekly':'Daily'}]});};
    // Give the synthetic clock time for all 82 paced series calls and the calendar.
    const m=await macro({extra:['DEXJPUS']},1_200_000);console.log(JSON.stringify({banks:m.globalLiquidity.centralBanks.map(b=>[b.id,b.billionsUsd]),total:m.globalLiquidity.combined.billionsUsd,net:m.netLiquidity.billionsUsd,extra:m.extra[0].value,errors:m.errors??[],china:m.globalLiquidity.centralBanks.find(b=>b.id==='PBOC_ASSETS').unavailable,missing:m.globalLiquidity.combined.missing}));`);
  expect(r).toEqual({ banks: [["WALCL", 120], ["ECBASSETSW", 108], ["JPNASSETS", 100], ["RPQB75A", 125], ["PBOC_ASSETS", null]], total: null, net: 108, extra: 150, errors: ["Chinese central-bank balance-sheet collection is off because its page forbids automated access."], china: "Chinese central-bank balance-sheet collection is off because its page forbids automated access.", missing: ["PBOC_ASSETS"] });
});
