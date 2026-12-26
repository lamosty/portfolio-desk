import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const dir = process.env.DESK_DATA_DIR!, control = () => JSON.parse(readFileSync(join(dir, "control.json"), "utf8"));
const NativeDate = Date;
let elapsed = 0, tradeReads = 0;
globalThis.Date = new Proxy(NativeDate, { construct: (target, args) => Reflect.construct(target, args.length ? args : [NativeDate.parse(control().now) + elapsed]), get: (target, key) => key === "now" ? () => NativeDate.parse(control().now) + elapsed : Reflect.get(target, key) });
const timer = globalThis.setTimeout;
globalThis.setTimeout = ((fn: any, ms: number, ...args: any[]) => [15000, 120000, 1100, 30000, 10000, 8900].includes(ms) ? timer(() => { elapsed += ms; fn(...args); }, 40) : timer(fn, ms, ...args)) as typeof setTimeout;
globalThis.fetch = (async (input: any) => {
  const url = new URL(input), c = control(), step = url.pathname.split("/").at(-1), kind = url.searchParams.get("q") === "222" || url.searchParams.get("q") === "2002" ? "trades" : "account";
  appendFileSync(join(dir, "requests.jsonl"), JSON.stringify({ step, kind, ...(c.mode.startsWith("pending") ? { reference: url.searchParams.get("q") } : {}) }) + "\n");
  if (c.mode === "failure") throw new Error("Synthetic failure");
  if (step === "SendRequest") return new Response(`<FlexStatementResponse><Status>Success</Status><ReferenceCode>${kind === "trades" ? "2002" : "1001"}</ReferenceCode></FlexStatementResponse>`);
  if (kind === "trades") {
    if (c.mode === "collection-held") {
      writeFileSync(join(dir, "collection-held.json"), JSON.stringify({ pid: process.pid }));
      await new Promise<void>(() => { setInterval(() => {}, 1000); });
    }
    tradeReads++;
    const code = c.mode === "pending-ready" && tradeReads <= 1 || c.mode === "pending-forever" ? "1019" : c.mode === "pending-pacing" ? "1018" : c.mode === "pending-token" ? "1015" : undefined;
    if (code) return new Response(`<FlexStatementResponse><Status>Fail</Status><ErrorCode>${code}</ErrorCode></FlexStatementResponse>`);
  }
  const toDate = kind === "trades" ? c.tradeReport ?? (c.mode === "fixed" ? "20261002" : c.report) : c.report;
  return new Response(`<FlexQueryResponse><FlexStatements count="1"><FlexStatement accountId="${c.account ?? "SYNTHETIC"}" ${c.statementCurrency ? `currency="${c.statementCurrency}"` : ""} fromDate="20251001" ${kind === "trades" && c.omitTradeDate ? "" : `toDate="${toDate}"`} whenGenerated="20261010;040000"><AccountInformation ${c.mixedAccount ? `accountId="${c.mixedAccount}"` : ""} currency="${c.currency ?? "USD"}"/><CashReportCurrency currency="BASE_SUMMARY" endingCash="800"/><OpenPosition ${c.rowAccount ? `accountId="${c.rowAccount}"` : ""} symbol="STATEMENT" assetCategory="STK" currency="${c.currency ?? "USD"}" position="10" markPrice="20" positionValue="200" fxRateToBase="1"/><CashTransactions/><ChangeInNAV/></FlexStatement></FlexStatements></FlexQueryResponse>`);
}) as typeof fetch;
