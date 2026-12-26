import { useScoringConfig } from "./fixtures/scoring-settings";
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeScoringConfig } from "./fixtures/scoring-config";

// Exercise the exported file store and scoreboard handler in an isolated process.
test("a fully backfilled retained gap clears on disk and restores scoreboard returns", async () => {
  const dir = mkdtempSync(join(tmpdir(), "desk-backfilled-history-"));
  try {
    writeScoringConfig(dir);
    const history = join(dir, "sources", "data", "market-history");
    mkdirSync(history, { recursive: true });
    const series = (benchmark: boolean) => Array.from({ length: 45 }, (_, n) => {
      const close = benchmark ? 500 : n < 6 ? 100 : n < 10 ? 110 : 120;
      return { date: new Date(Date.UTC(2026, 0, n + 1)).toISOString().slice(0, 10), close, open: close, high: close, low: close, volume: 1 };
    });
    for (const [name, benchmark] of [["spy", true], ["testco", false]] as const) writeFileSync(join(history, `${name}.json`), JSON.stringify({ series: { TRADES: series(benchmark) } }));
    const script = `import {appendIdea,retainGradeHistory} from './src/store'; import {scoreboard} from './src/tools';
      import {historyBars} from './src/data/bars';import {readFileSync} from 'node:fs';import {config} from './src/config';
      const i={id:'gap',symbol:'TESTCO',action:'buy',direction:'long',source:'interactive',createdAt:'2026-01-01T18:00:00Z',horizonDays:90,thesis:'Synthetic gap repair'};
      appendIdea(i);const s=historyBars('TESTCO'),b=historyBars('SPY');
      retainGradeHistory(i,s.slice(0,8),b.slice(0,8));
      const missing=retainGradeHistory(i,s.slice(20,30),b.slice(20,30));
      const rightOnly=retainGradeHistory(i,s.slice(20,30),b.slice(20,30));
      const incompleteStock=retainGradeHistory(i,s.filter(x=>x.date!=='2026-01-15'),b);
      const repaired=retainGradeHistory(i,s,b);const repeated=retainGradeHistory(i,s.slice(-10),b.slice(-10));
      const onDisk=JSON.parse(readFileSync(config().dataDir+'/grades/gap.json','utf8'));
      const score=await scoreboard({});const g=score.recent[0];
      console.log(JSON.stringify({missingAfter:missing.gap?.after,rightOnlyAfter:rightOnly.gap?.after,
        incompleteStockAfter:incompleteStock.gap?.after,repairedGap:repaired.gap??null,repeatedGap:repeated.gap??null,diskGap:onDisk.gap??null,
        now:g.nowPct,relative:g.nowVsBenchPct,ungraded:g.ungraded??null,d5:g.checkpoints['5d'],d21:g.checkpoints['21d'],sample:score.summary.all.now?.n}));`;
    const child = Bun.spawn([process.execPath, "-e", script], { cwd: join(import.meta.dir, ".."), env: { TMPDIR: process.env.TMPDIR!, DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!, DESK_HTTP_STATE_DIR: process.env.DESK_HTTP_STATE_DIR!, PATH: process.env.PATH!,
      DESK_DATA_DIR: dir, OML_DIR: join(dir, "sources"), DESK_IBKR_CLIENT_ID: "95", IBKR_TWS_HOST: "127.0.0.1", IBKR_TWS_PORT: "1" }, stdout: "pipe", stderr: "pipe" });
    const result = await new Response(child.stdout).text(); const error = await new Response(child.stderr).text();
    expect(await child.exited, error).toBe(0);
    expect(JSON.parse(result)).toEqual({ missingAfter: "2026-01-08", rightOnlyAfter: "2026-01-08", incompleteStockAfter: "2026-01-08",
      repairedGap: null, repeatedGap: null, diskGap: null, now: 20, relative: 20, ungraded: null,
      d5: { pct: 10, vsBenchPct: 10 }, d21: { pct: 20, vsBenchPct: 20 }, sample: 1 });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

useScoringConfig();
