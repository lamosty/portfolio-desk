import { useScoringConfig } from "./fixtures/scoring-settings";
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeScoringConfig } from "./fixtures/scoring-config";

// Use only existing public tool handlers so this literal regression also runs on old code.
test("statement account reads expose native baselines without appending saved observations", async () => {
  const dir = mkdtempSync(join(tmpdir(), "desk-wealth-tool-"));
  try {
    writeScoringConfig(dir);
    writeFileSync(join(dir, "desk.config.json"), JSON.stringify({ benchmark: "SPY", ibkr: { timeoutMs: 25 }, wealth: { comparators: { currency: "EUR", primary: { symbol: "ZZZA", currency: "EUR" }, nasdaq: { symbol: "ZZZB", currency: "EUR" }, secondary: { symbol: "SPY", currency: "USD" } } } }));
    mkdirSync(join(dir, "sources/data/market-history"), { recursive: true });
    writeFileSync(join(dir, "sources/data/latest.xml"), '<FlexStatement accountId="SYNTHETIC-A" fromDate="20260928" toDate="20260929"><AccountInformation currency="EUR"/><EquitySummaryByReportDateInBase reportDate="20260929" total="121"/><CashReportCurrency currency="BASE_SUMMARY" endingCash="121"/><CashTransactions/><ConversionRate reportDate="20260929" fromCurrency="USD" toCurrency="EUR" rate="0.9"/><OpenPosition assetCategory="STK" levelOfDetail="SUMMARY" symbol="ZZZA" currency="EUR" markPrice="440" position="0" positionValue="0" fxRateToBase="1"/></FlexStatement>');
    writeFileSync(join(dir, "sources/data/market-history/spy.json"), JSON.stringify({ series: { TRADES: [{ date: "2026-09-29", close: 550 }] } }));
    const script = `import {account,scoreboard} from './src/tools'; import {readWealthPoints} from './src/wealth';
      const a=await account({});const b=await account({});const s=await scoreboard({});
      console.log(JSON.stringify({saved:readWealthPoints().length,first:a.navObservation?.status,again:b.navObservation?.status,points:s.wealth?.points,
        start:s.wealth?.startDate,twr:s.wealth?.twrPct,priceReturn:s.wealth?.primary.returnPct}));`;
    const proc = Bun.spawn([process.execPath, "-e", script], { cwd: join(import.meta.dir, ".."), env: { TMPDIR: process.env.TMPDIR!, DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!, DESK_HTTP_STATE_DIR: process.env.DESK_HTTP_STATE_DIR!, PATH: process.env.PATH!, DESK_DATA_DIR: dir, OML_DIR: join(dir, "sources"), DESK_IBKR_CLIENT_ID: "95", IBKR_TWS_HOST: "127.0.0.1", IBKR_TWS_PORT: "1" }, stdout: "pipe", stderr: "pipe" });
    const out = await new Response(proc.stdout).text(); const err = await new Response(proc.stderr).text();
    expect(await proc.exited, err).toBe(0);
    expect(JSON.parse(out)).toEqual({ saved: 0, first: "not_recorded", again: "not_recorded", points: 1, start: "2026-09-29", twr: 0, priceReturn: 0 });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

useScoringConfig();
