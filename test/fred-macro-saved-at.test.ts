import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

test("stored-only macro reads ignore every old FRED row and extra", () => {
  const dataDir = mkdtempSync(join(tmpdir(), "desk-macro-saved-at-"));
  const script = `
    import {macro} from './src/tools/market'; import {MACRO_FRED_SERIES} from './src/data/fred';
    import {withCachedData} from './src/data/access';
    import {mkdirSync,writeFileSync} from 'node:fs'; import {join} from 'node:path';
    const now=Date.parse('2026-12-10T18:00:00Z');Date.now=()=>now;
    const RealDate=Date;globalThis.Date=class extends RealDate{constructor(...a){super(...(a.length?a:[now]));}};
    const folder=join(process.env.DESK_DATA_DIR,'cache/fred');mkdirSync(folder,{recursive:true});
    for(const {id} of MACRO_FRED_SERIES)writeFileSync(join(folder,id+'.json'),JSON.stringify({at:now,start:'2020-01-01',data:{id,title:'Invented',units:'Index',frequency:'Daily',obs:[{date:'2026-10-01',value:100},{date:id==='DGS10'?'2026-12-01':'2026-12-09',value:110}]}}));
    globalThis.fetch=async()=>{throw Error('No network is allowed in this fixture');};
    const result=await withCachedData(()=>macro({extra:['IC4WSA']},100));
    console.log(JSON.stringify({rows:result.rows,extra:result.extra,note:result.note}));process.exit(0);`;
  const child = Bun.spawnSync({ cmd: ["bun", "-e", script], cwd: join(import.meta.dir, ".."), env: { ...process.env,
    DESK_DATA_DIR: dataDir, DESK_ENV_FILE: join(dataDir, "absent.env"), OML_DIR: join(dataDir, "absent"), FRED_API_KEY: "",
  } });
  expect(child.exitCode).toBe(0);
  const result = JSON.parse(child.stdout.toString()) as { rows: Record<string, unknown>[]; extra: Record<string, unknown>[]; note: string };
  expect([...result.rows, ...result.extra].every(r => r.missing && !("value" in r) && !("savedAt" in r))).toBe(true);
  expect(result.note).toContain("must not be read as current");
});
