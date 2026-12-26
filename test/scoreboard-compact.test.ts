import { useScoringConfig } from "./fixtures/scoring-settings";
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addDays, periodMirror, type Trade } from "../src/mirror";
import type { Bar } from "../src/data/bars";
import type { ClosedLot } from "../src/data/flex";
import { writeScoringConfig } from "./fixtures/scoring-config";

const dates = Array.from({ length: 100 }, (_, n) => addDays("2026-01-01", n));
const histories = new Map<string, Bar[]>([["SPY", dates.map((date) => ({ date, close: 100 }))]]);
const trades: Trade[] = [], lots: ClosedLot[] = [];
const returns = [40, -40, 30, -20, 10, -10, 0, 20];
const lotReturns = [10, -10, 20, -20, 10, -10, 0, 0];
for (let n = 0; n < 8; n++) {
  const suffix = String.fromCharCode(65 + n), at = 21 + n;
  const buy = "BUYCO" + suffix, sell = "SELLCO" + suffix;
  const own = dates.map((date) => ({ date, close: 100 }));
  own[at - 1]!.close = 130; own[at + 20]!.close = 100 + returns[n]!;
  histories.set(buy, own);
  const sold = dates.map((date) => ({ date, close: 100 }));
  sold[at + 5]!.close = 190 - n * 10; histories.set(sell, sold);
  trades.push({ date: dates[at]!, symbol: buy, underlying: buy, side: "BUY", assetClass: "STK", openClose: "O", price: 100, realizedBase: 0, realizedAvailable: true },
    { date: dates[at]!, symbol: sell, underlying: sell, side: "SELL", assetClass: "STK", openClose: "C", price: 100, realizedBase: lotReturns[n]! * 10, realizedAvailable: true });
  lots.push({ date: dates[at]!, opened: dates[at - 5]!, symbol: sell, assetClass: "STK", side: "SELL", realizedBase: lotReturns[n]! * 10, returnPct: lotReturns[n]! });
}
const input = { period: "all" as const, today: "2026-04-10", trades, closedLots: lots, coveredFrom: "2026-01-01", coveredUntil: "2026-04-10", firstTradeDate: "2026-01-22", navBase: 10_000, history: (s: string) => histories.get(s) ?? [] };

test("compact trading examples retain extremes and recent observations; full-period counts and means stay literal", () => {
  const compact = periodMirror(input), full = periodMirror({ ...input, detail: true });
  expect(compact.buysAfterRun.rows.map((r) => r.symbol)).toEqual(["BUYCOH", "BUYCOG", "BUYCOD", "BUYCOC", "BUYCOB", "BUYCOA"]);
  expect(compact.soldEarly.rows.map((r) => r.symbol)).toEqual(["SELLCOH", "SELLCOG", "SELLCOB", "SELLCOA"]);
  expect(compact.rowDetail).toBe("examples");
  expect(compact.buysAfterRun).toMatchObject({ count: 8, observed20: 8, avgPct20: 3.75, avgSpyPct20: 0, avgVsSpyPp20: 3.75, rowsShown: 6, rowsOmitted: 2 });
  expect(compact.soldEarly).toMatchObject({ count: 8, rowsShown: 4, rowsOmitted: 4 });
  expect(compact.outcomes).toMatchObject({ closedLots: 8, winners: 3, losers: 3, flat: 2, winRatePct: 37.5, avgWinningPct: 13.33, avgLosingPct: -13.33 });
  expect(compact.realizedPctNav).toBe(0);
  expect(compact.quickRoundTrips.count).toBe(8);
  expect(compact.coverage).toMatchObject({ executions: 16, buys: 8, closingShareSells: 8, sellComplete: 8 });
  expect(full.rowDetail).toBe("full");
  expect(full.buysAfterRun.rows.map((r) => r.symbol)).toEqual(["BUYCOA", "BUYCOB", "BUYCOC", "BUYCOD", "BUYCOE", "BUYCOF", "BUYCOG", "BUYCOH"]);
  expect(full.soldEarly.rows.map((r) => r.symbol)).toEqual(["SELLCOA", "SELLCOB", "SELLCOC", "SELLCOD", "SELLCOE", "SELLCOF", "SELLCOG", "SELLCOH"]);
  expect(full.buysAfterRun.rowsOmitted).toBe(0);
  expect(full.soldEarly.rowsOmitted).toBe(0);
  expect(full.outcomes).toEqual(compact.outcomes);
  expect(full.coverage).toEqual(compact.coverage);
});

test("scoreboard MCP detail=true restores complete trading lists in one call", async () => {
  const dir = mkdtempSync(join(tmpdir(), "desk-scoreboard-compact-"));
  try {
    writeScoringConfig(dir);
    const source = join(dir, "sources/data/market-history"); mkdirSync(source, { recursive: true });
    for (const [symbol, bars] of histories) writeFileSync(join(source, symbol.toLowerCase() + ".json"), JSON.stringify({ series: { TRADES: bars } }));
    const xml = trades.map((t) => `<Trade tradeDate="${t.date.replaceAll("-", "")}" symbol="${t.symbol}" buySell="${t.side}" assetCategory="STK" openCloseIndicator="${t.openClose}" tradePrice="100" fifoPnlRealized="${t.realizedBase}" fxRateToBase="1" levelOfDetail="EXECUTION"/>`).join("");
    writeFileSync(join(dir, "sources/data/trades-latest.xml"), `<FlexStatement fromDate="20260101" toDate="20260410">${xml}</FlexStatement>`);
    const script = `import {Client} from '@modelcontextprotocol/sdk/client/index.js';import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';
      const c=new Client({name:'compact scoreboard fixture',version:'1'});const t=new StdioClientTransport({command:process.execPath,args:['src/server.ts'],env:process.env,stderr:'pipe'});
      try{await c.connect(t);const call=async detail=>{const r=await c.callTool({name:'scoreboard',arguments:{period:'all',...(detail?{detail:true}:{})}});if(r.isError)throw new Error('fixture tool failed');return JSON.parse(r.content[0].text).ownerTrading};
      const small=await call(false),full=await call(true);console.log(JSON.stringify({smallBuys:small.buysAfterRun.rows.length,smallSells:small.soldEarly.rows.length,buyCount:small.buysAfterRun.count,sellCount:small.soldEarly.count,fullBuys:full.buysAfterRun.rows.length,fullSells:full.soldEarly.rows.length,mean:full.buysAfterRun.avgVsSpyPp20,omitted:full.soldEarly.rowsOmitted}));}finally{await c.close()}`;
    const proc = Bun.spawn([process.execPath, "-e", script], { cwd: join(import.meta.dir, ".."), env: { TMPDIR: process.env.TMPDIR!, DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!, DESK_HTTP_STATE_DIR: process.env.DESK_HTTP_STATE_DIR!, PATH: process.env.PATH!, DESK_DATA_DIR: dir, OML_DIR: join(dir, "sources"), DESK_IBKR_CLIENT_ID: "95", IBKR_TWS_HOST: "127.0.0.1", IBKR_TWS_PORT: "1" }, stdout: "pipe", stderr: "pipe" });
    const text = await new Response(proc.stdout).text(), err = await new Response(proc.stderr).text();
    expect(await proc.exited, err).toBe(0);
    expect(JSON.parse(text)).toEqual({ smallBuys: 6, smallSells: 4, buyCount: 8, sellCount: 8, fullBuys: 8, fullSells: 8, mean: 3.75, omitted: 0 });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

useScoringConfig();
