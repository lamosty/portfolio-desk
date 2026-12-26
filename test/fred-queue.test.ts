import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Several series at once queue behind host pacing; every request must still
// complete instead of timing out while it waits its turn.
test("parallel FRED series queue 10 seconds apart and all complete", () => {
  const dir = mkdtempSync(join(tmpdir(), "desk-fred-queue-"));
  try {
    const script = `import {fredSeries} from './src/data/fred';import {withPoliteHttp} from './src/data/polite-http';
      let clock=Date.now();const starts=[];
      globalThis.fetch=async(u)=>{starts.push(clock);const url=new URL(u);
        return Response.json(url.pathname.endsWith('/observations')?{observations:[{date:'2026-10-23',value:'1'}]}:{seriess:[{title:url.searchParams.get('series_id')}]});};
      const got=await withPoliteHttp({stateDir:${JSON.stringify(join(dir, "http"))},now:()=>clock,sleep:async ms=>{clock+=ms;}},
        ()=>Promise.all(['VIXCLS','VXVCLS','BAMLH0A0HYM2'].map(id=>fredSeries(id,'2026-08-18').then(s=>s.obs.length))));
      const gaps=starts.slice(1).map((t,i)=>t-starts[i]);
      console.log(JSON.stringify({got,requests:starts.length,minGap:Math.min(...gaps)}));`;
    const r = Bun.spawnSync({ cmd: ["bun", "-e", script], cwd: join(import.meta.dir, ".."), env: { ...process.env, DESK_DATA_DIR: dir, OML_DIR: join(dir, "absent"), FRED_API_KEY: "synthetic-test-key" } });
    expect(r.exitCode).toBe(0);
    expect(JSON.parse(r.stdout.toString().trim().split("\n").at(-1)!)).toEqual({ got: [1, 1, 1], requests: 6, minGap: 10_000 });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
