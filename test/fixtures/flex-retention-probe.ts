import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

// Isolated subprocess: only synthetic credentials/data, injected responses, no real timers/network.
const root = resolve(process.argv[2]!);
const dir = join(root, "data"), legacy = join(root, "empty-legacy");
mkdirSync(dir, { recursive: true }); mkdirSync(legacy, { recursive: true });
process.env.DESK_DATA_DIR = dir; process.env.OML_DIR = legacy;
process.env.DESK_ENV_FILE = join(dir, "absent.env");
process.env.FLEX_TOKEN = "synthetic-token";
process.env.FLEX_QUERY_ID = "111"; process.env.FLEX_TRADES_QUERY_ID = "222";
writeFileSync(join(dir, "desk.config.json"), JSON.stringify({ benchmark: "BENCH", universesFile: "themes.json" }));
const now = "2026-10-03T12:00:00.000Z", NativeDate = Date;
globalThis.Date = class extends NativeDate {
  constructor(value?: string | number) { super(value ?? now); }
  static now() { return NativeDate.parse(now); }
} as unknown as DateConstructor;
const waits: number[] = [];
globalThis.setTimeout = ((fn: () => void, ms: number) => { waits.push(ms); queueMicrotask(fn); return 1; }) as unknown as typeof setTimeout;

// A made-up statement: account SYNTHETIC, symbol AAA, invented quantities, prices and dates.
const envelope = (body: string, count = "1") => `<FlexQueryResponse><FlexStatements count="${count}">${body}</FlexStatements></FlexQueryResponse>`;
const statement = (body: string, date = "20261002") => `<FlexStatement accountId="SYNTHETIC" fromDate="20260901" toDate="${date}" whenGenerated="20261003;110000">${body}</FlexStatement>`;
const holding = '<OpenPositions><OpenPosition symbol="AAA" assetCategory="STK" currency="USD" fxRateToBase="1" position="4" markPrice="25" positionValue="100" levelOfDetail="SUMMARY"/></OpenPositions>';
const cash = '<CashReportCurrency currency="BASE_SUMMARY" endingCash="900"/>';
const trade = '<Trades><Trade symbol="AAA" assetCategory="STK" buySell="BUY" quantity="2" tradePrice="50" currency="USD" fxRateToBase="1" fifoPnlRealized="0" tradeDate="20261002" levelOfDetail="EXECUTION"/></Trades>';
const old = envelope(statement(holding + cash + trade, "20261001"));
const oldMeta = '{ "fetchedAt": "2026-10-02T11:00:00.000Z", "missingSections": ["Cash Transactions", "Change in NAV"] }\n';
const good = envelope(statement(holding + cash));
const cases: { name: string; kind: "account" | "trades"; response: string; failure?: "send" | "pending" | "network" | "http" }[] = [
  // Auditor's exact missing-closing-tags counterexample, unchanged.
  { name: "missing-closing-tags", kind: "account", response: '<FlexQueryResponse><FlexStatements><FlexStatement toDate="20261002"><OpenPositions></FlexQueryResponse>' },
  { name: "mismatched-inner-close", kind: "trades", response: envelope(statement('<Trades></OpenPositions>')) },
  { name: "duplicate-attribute", kind: "account", response: good.replace('toDate="20261002"', 'toDate="20261002" toDate="20261003"') },
  { name: "unquoted-attribute", kind: "account", response: good.replace('toDate="20261002"', 'toDate=20261002') },
  { name: "bare-ampersand", kind: "account", response: good.replace('symbol="AAA"', 'symbol="AAA" description="Alpha & Co"') },
  { name: "invalid-character-reference", kind: "trades", response: envelope(statement(trade.replace('symbol="AAA"', 'symbol="&#0;"'))) },
  { name: "multiple-roots", kind: "account", response: '<Other/>' + good },
  { name: "wrong-root", kind: "account", response: '<Other><FlexStatement toDate="20261002"/></Other><!-- <FlexQueryResponse> --></FlexQueryResponse>' },
  { name: "embedded-response", kind: "account", response: '<Other>' + good + '</Other><!-- </FlexQueryResponse> -->' + '</FlexQueryResponse>' },
  { name: "missing-statements-container", kind: "account", response: '<FlexQueryResponse>' + statement(holding) + '</FlexQueryResponse>' },
  { name: "no-actual-statement", kind: "account", response: '<FlexQueryResponse><FlexStatements><!-- <FlexStatement toDate="20261002"/> --></FlexStatements></FlexQueryResponse>' },
  { name: "misplaced-statement", kind: "trades", response: envelope('<Other>' + statement(trade) + '</Other>') },
  { name: "nested-statement", kind: "account", response: envelope(statement(statement(holding))) },
  { name: "count-mismatch", kind: "trades", response: envelope(statement(trade), "2") },
  { name: "duplicate-statements-container", kind: "account", response: good.replace('</FlexQueryResponse>', '<FlexStatements>' + statement(holding) + '</FlexStatements></FlexQueryResponse>') },
  { name: "doctype", kind: "account", response: '<!DOCTYPE FlexQueryResponse SYSTEM "https://synthetic.invalid/external.dtd">' + good },
  { name: "root-ordinary-text", kind: "account", response: good.replace('<FlexQueryResponse>', '<FlexQueryResponse>unexpected') },
  { name: "container-ordinary-text", kind: "account", response: envelope('unexpected' + statement(holding + cash)) },
  { name: "root-cdata-text", kind: "account", response: good.replace('<FlexQueryResponse>', '<FlexQueryResponse><![CDATA[unexpected]]>') },
  { name: "container-cdata-text", kind: "account", response: envelope('<![CDATA[unexpected]]>' + statement(holding + cash)) },
  // Exact public counterexample retained by the independent auditor.
  { name: "root-cdata-phantom-reader", kind: "account", response: '<FlexQueryResponse><![CDATA[<FlexStatement toDate="20261231"><OpenPosition symbol="PHANTOM" currency="USD" assetCategory="STK" fxRateToBase="1" position="1" positionValue="1"/>]]><FlexStatements count="1"><FlexStatement fromDate="20261001" toDate="20261002"><OpenPositions/><Trades/></FlexStatement></FlexStatements></FlexQueryResponse>' },
  { name: "provider-pending", kind: "trades", response: "", failure: "pending" },
  { name: "provider-send-error", kind: "account", response: "", failure: "send" },
  { name: "provider-network-error", kind: "account", response: "", failure: "network" },
  { name: "provider-http-error", kind: "trades", response: "", failure: "http" },
  { name: "valid-account", kind: "account", response: '<?xml version="1.0" encoding="UTF-8"?>\n<!-- Broker statement -->\n' + good },
  { name: "valid-empty-holdings", kind: "account", response: envelope(statement('<OpenPositions/>' + cash)) },
  { name: "valid-trades", kind: "trades", response: envelope(statement(trade)) },
  { name: "valid-empty-trades", kind: "trades", response: envelope(statement('<Trades/>')) },
  { name: "valid-optional-sections", kind: "account", response: envelope(statement(holding + cash + '<CashTransactions/><ChangeInNAV/>')) },
  { name: "valid-statement-cdata", kind: "account", response: envelope(statement('<![CDATA[Broker report text with < and & characters.]]>' + holding + cash)) },
  { name: "valid-envelope-whitespace-cdata", kind: "account", response: good.replace('<FlexQueryResponse>', '<FlexQueryResponse><![CDATA[ \n\t]]>').replace('<FlexStatements count="1">', '<FlexStatements count="1"><![CDATA[ \n\t]]>') },
];
let active: typeof cases[number], calls: string[] = [];
globalThis.fetch = (async (input: URL | RequestInfo) => {
  const url = new URL(String(input));
  if (url.origin !== "https://ndcdyn.interactivebrokers.com") throw new Error("Unexpected provider origin; offline only.");
  const send = url.pathname.endsWith("SendRequest"); calls.push(send ? "SendRequest" : "GetStatement");
  if (active.failure === "network" && !send) throw new Error("synthetic-token exception must be redacted");
  if (active.failure === "http" && !send) return new Response("synthetic-token", { status: 503 });
  if (active.failure === "send" && send) return new Response('<FlexStatementResponse><Status>Fail</Status><ErrorCode>1012</ErrorCode><ErrorMessage>synthetic-token</ErrorMessage></FlexStatementResponse>');
  if (send) return new Response('<FlexStatementResponse><Status>Success</Status><ReferenceCode>777</ReferenceCode></FlexStatementResponse>');
  if (active.failure === "pending") return new Response('<FlexStatementResponse><Status>Fail</Status><ErrorCode>1019</ErrorCode></FlexStatementResponse>');
  return new Response(active.response);
}) as typeof fetch;
const { fetchFlex, flexPositions, flexTrades } = await import("../../src/data/flex");
const results = [];
for (const c of cases) {
  active = c; calls = []; waits.length = 0;
  const path = join(dir, "flex", c.kind === "account" ? "latest.xml" : "trades-latest.xml");
  mkdirSync(join(dir, "flex"), { recursive: true });
  writeFileSync(path, old); writeFileSync(path + ".meta.json", oldMeta);
  const evidence = join(root, "cases", c.name); mkdirSync(evidence, { recursive: true });
  writeFileSync(join(evidence, "response.xml"), c.response);
  writeFileSync(join(evidence, "before.xml"), old); writeFileSync(join(evidence, "before.meta.json"), oldMeta);
  let result, error: string | null = null;
  try { result = await fetchFlex(c.kind); } catch (e) { error = (e as Error).message; }
  const after = readFileSync(path, "utf8"), afterMeta = readFileSync(path + ".meta.json", "utf8");
  writeFileSync(join(evidence, "after.xml"), after); writeFileSync(join(evidence, "after.meta.json"), afterMeta);
  const view = c.kind === "account" ? flexPositions() : flexTrades("2026-09-01");
  results.push({ name: c.name, kind: c.kind, error, result: result ?? null, calls: [...calls], waits: [...waits],
    xmlRetained: after === old, metadataRetained: afterMeta === oldMeta, savedExact: after === c.response,
    metadata: JSON.parse(afterMeta), view, tempFiles: readdirSync(join(dir, "flex")).filter(f => f.endsWith(".tmp")) });
}
writeFileSync(join(root, "results.json"), JSON.stringify(results, null, 2) + "\n");
console.log(JSON.stringify(results));
