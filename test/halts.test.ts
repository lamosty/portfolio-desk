import { tmpdir } from "node:os";
import { join } from "node:path";
import "./fixtures/scoring-config";
import { expect, test } from "bun:test";
import { parseEquityHalts, fetchEquityHalts } from "../src/data/halts";
import { mkdirSync, mkdtempSync } from "node:fs";
const xml = `<rss xmlns:ndaq="http://www.nasdaqtrader.com/"><channel><item><title>Fictional halt</title><pubDate>Mon, 07 Jun 2027 15:00:00 GMT</pubDate><ndaq:IssueSymbol>FICX</ndaq:IssueSymbol><ndaq:HaltDate>06/07/2027</ndaq:HaltDate><ndaq:HaltTime>10:45:00</ndaq:HaltTime><ndaq:ReasonCode>T1</ndaq:ReasonCode><ndaq:ResumptionTradeTime>11:00:00</ndaq:ResumptionTradeTime><ndaq:Market>N</ndaq:Market></item></channel></rss>`;
test("halt parser retains market, reason and New York clock times", () => {
  expect(parseEquityHalts(xml)).toEqual([{ id: "FICX:2027-06-07:10:45:00:T1", symbol: "FICX", day: "2027-06-07", time: "10:45:00", code: "T1", resumption: "11:00:00", market: "N" }]);
  expect(parseEquityHalts(xml.replace("06/07/2027", "02/30/2027"))).toEqual([]);
  expect(parseEquityHalts(xml.replace("06/07/2027", "13/07/2027"))).toEqual([]);
});
test("minute-cached halt reader decodes the feed's UTF-16", async () => {
  mkdirSync(join(tmpdir(), "desk-stress2"), { recursive: true }); const dir = mkdtempSync(join(tmpdir(), "desk-stress2/halts-")); let calls = 0;
  const policy = { stateDir: dir, fetch: async () => { calls++; return new Response(Buffer.concat([Buffer.from([255, 254]), Buffer.from(xml, "utf16le")])); } };
  const signal = new AbortController().signal;
  expect((await fetchEquityHalts(signal, policy))[0]!.symbol).toBe("FICX");
  await fetchEquityHalts(signal, policy); expect(calls).toBe(1);
});
