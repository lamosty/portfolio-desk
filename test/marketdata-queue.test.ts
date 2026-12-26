import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// The level watch and the black-swan watch ask for live prices on the same
// minute. A request queued 20 seconds behind host pacing must still get its
// full response window instead of expiring in line.
test("live price requests queued behind host pacing still complete", () => {
  const dir = mkdtempSync(join(tmpdir(), "desk-marketdata-queue-")), live = join(dir, "live");
  try {
    mkdirSync(join(live, "logs"), { recursive: true });
    writeFileSync(join(live, "desk.config.json"), JSON.stringify({ marketdata: { dailyBudget: 9000, reserveFloor: 1500 } }));
    const script = `import {marketDataLevelPrices} from './src/data/marketdata';import {withPoliteHttp} from './src/data/polite-http';
      // One clock for host pacing and the request window: pacing sleeps advance it.
      let clock=Date.now();performance.now=()=>clock;const starts=[];
      globalThis.fetch=async(u)=>{starts.push(clock);const symbol=new URL(u).searchParams.get('symbols');
        return Response.json({s:'ok',symbol:[symbol],mid:[100],updated:[Math.floor(clock/1000)],change:[1]},{status:203});};
      const got=await withPoliteHttp({stateDir:${JSON.stringify(join(dir, "http"))},now:()=>clock,sleep:async ms=>{clock+=ms;}},
        ()=>Promise.all(Array.from({length:21},(_,i)=>'S'+i).map(s=>marketDataLevelPrices([s],AbortSignal.timeout(60_000)).then(r=>Object.keys(r)))));
      console.log(JSON.stringify({got,queued:starts.at(-1)-starts[0]}));`;
    const r = Bun.spawnSync({ cmd: [process.execPath, "-e", script], cwd: join(import.meta.dir, ".."), env: { TMPDIR: process.env.TMPDIR!, PATH: process.env.PATH!, HOME: dir, DESK_DATA_DIR: live, OML_DIR: join(dir, "absent"), DESK_ENV_FILE: join(dir, "absent.env"), MARKETDATA_API_TOKEN: "synthetic-test-token" } });
    expect(r.exitCode).toBe(0);
    const out = JSON.parse(r.stdout.toString().trim().split("\n").at(-1)!);
    expect(out.got).toEqual(Array.from({ length: 21 }, (_, i) => [`S${i}`]));
    // Host-lock polling sleeps add a few milliseconds to the twenty one-second gaps.
    expect(out.queued).toBeGreaterThanOrEqual(20_000);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a request with cache: false neither reads nor writes the request cache", () => {
  const dir = mkdtempSync(join(tmpdir(), "desk-marketdata-nocache-")), live = join(dir, "live");
  try {
    mkdirSync(join(live, "logs"), { recursive: true });
    writeFileSync(join(live, "desk.config.json"), JSON.stringify({ marketdata: { dailyBudget: 9000, reserveFloor: 1500 } }));
    const script = `import {get} from './src/data/marketdata';import {withPoliteHttp} from './src/data/polite-http';
      import {readdirSync,readFileSync} from 'node:fs';
      let clock=Date.now(),calls=0;performance.now=()=>clock;
      globalThis.fetch=async()=>{calls++;return Response.json({s:'ok',c:[calls]});};
      const md=${JSON.stringify(join(live, "cache", "md"))},opts={mode:false,ttlOpenMin:60,ttlClosedMin:60};
      const out=await withPoliteHttp({stateDir:${JSON.stringify(join(dir, "http"))},now:()=>clock,sleep:async ms=>{clock+=ms;}},async()=>{
        const cached=await get('/v1/stocks/candles/30/FICX/',{from:'2026-12-04'},opts);
        const file=readdirSync(md)[0],saved=readFileSync(md+'/'+file,'utf8');
        const again=await get('/v1/stocks/candles/30/FICX/',{from:'2026-12-04'},{...opts,cache:false});
        const other=await get('/v1/stocks/candles/30/FICY/',{from:'2026-12-04'},{...opts,cache:false});
        return {cached:cached.c,again:again.c,other:other.c,files:readdirSync(md).length,unchanged:readFileSync(md+'/'+file,'utf8')===saved};
      });
      console.log(JSON.stringify({...out,calls}));`;
    const r = Bun.spawnSync({ cmd: [process.execPath, "-e", script], cwd: join(import.meta.dir, ".."), env: { TMPDIR: process.env.TMPDIR!, PATH: process.env.PATH!, HOME: dir, DESK_DATA_DIR: live, OML_DIR: join(dir, "absent"), DESK_ENV_FILE: join(dir, "absent.env"), MARKETDATA_API_TOKEN: "synthetic-test-token" } });
    expect(r.exitCode).toBe(0);
    expect(JSON.parse(r.stdout.toString().trim().split("\n").at(-1)!)).toEqual({ cached: [1], again: [2], other: [3], files: 1, unchanged: true, calls: 3 });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
