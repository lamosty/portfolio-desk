import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { root, mode } from "./freshness-env";

const { parseFlexPositions } = await import("../../src/data/flex");
const { statementSnapshot, savedAccountBook } = await import("../../src/data/account-book");
const reportDate = ({ older: "20261208", current: "20261209", future: "20261210", invalid: "20260230", malformed: "unreadable" } as Record<string, string>)[mode];
const xml = `<FlexQueryResponse><FlexStatements count="1"><FlexStatement accountId="SYNTHETIC" fromDate="20261208" toDate="20261209" whenGenerated="20261210;070000" currency="USD">
  <AccountInformation accountId="SYNTHETIC" currency="USD" />
  <OpenPositions><OpenPosition accountId="SYNTHETIC" symbol="FICT" conid="42" assetCategory="STK" currency="USD" ${reportDate === undefined ? "" : `reportDate="${reportDate}"`} position="10" markPrice="100" positionValue="1000" fxRateToBase="1" levelOfDetail="SUMMARY" /></OpenPositions>
  <CashReport><CashReportCurrency accountId="SYNTHETIC" currency="BASE_SUMMARY" fromDate="20261208" toDate="20261209" endingCash="100" /></CashReport>
</FlexStatement></FlexStatements></FlexQueryResponse>`;
mkdirSync(join(root, "flex"), { recursive: true });
writeFileSync(join(root, "flex/latest.xml"), xml);
const parsed = parseFlexPositions(xml), snapshot = statementSnapshot(parsed), warnings: string[] = [];
const saved = savedAccountBook(warnings);
console.log(JSON.stringify({ parsed, snapshot, saved, warnings }));
