import { expect } from "bun:test";
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const root = process.argv[2]!, dir = join(root, "data"), flexDir = join(dir, "flex"), history = join(flexDir, "history");
mkdirSync(history, { recursive: true });
process.env.FLEX_TOKEN = "synthetic-history-token";
process.env.FLEX_TRADES_QUERY_ID = "111"; process.env.FLEX_QUERY_ID = "222";
const row = (date: string, id: string) => `<Trade accountId="SYNTHETIC" transactionID="${id}" symbol="SYNTHCO" tradeDate="${date}" levelOfDetail="EXECUTION" buySell="BUY" quantity="3" tradePrice="17"/>`;
const xml = (from: string, to: string, body = "", account = "SYNTHETIC") => `<FlexQueryResponse><FlexStatements count="1"><FlexStatement accountId="${account}" fromDate="${from}" toDate="${to}"><Trades>${body}</Trades></FlexStatement></FlexStatements></FlexQueryResponse>`;
const { flexTrades, parseFlexTrades } = await import("../../src/data/flex");
expect(flexTrades("")).toBeUndefined();
const latest = join(flexDir, "trades-latest.xml"), rolling = xml("20320301", "20320331", row("20320310", "rolling"));
writeFileSync(latest, rolling);
const alone = flexTrades("")!;
expect(alone).toEqual({ ...parseFlexTrades(rolling), asOf: new Date(statSync(latest).mtimeMs).toISOString() });
const older = join(history, "trades-20320101-20320229.xml");
const earlier = xml("20320101", "20320229", row("20320110", "first"));
writeFileSync(older, earlier);
// Account summaries and temporary files must never join the trade history.
writeFileSync(join(history, "account-20320101-20321231.xml"), "not trade history");
writeFileSync(join(history, "trades-ignored.xml.tmp"), "unfinished");
utimesSync(older, 1_900_000_000, 1_900_000_000);
expect(flexTrades("")!.trades.map(t => t.transactionID)).toEqual(["rolling", "first"]);
// Same metadata deliberately hides changed bytes: returning old rows proves the file was
// not read again. Then independently change mtime and size to exercise both cache keys.
writeFileSync(older, earlier.replace("first", "other"));
utimesSync(older, 1_900_000_000, 1_900_000_000);
expect(flexTrades("")!.trades.at(-1)!.transactionID).toBe("first");
utimesSync(older, 1_900_000_001, 1_900_000_001);
expect(flexTrades("")!.trades.at(-1)!.transactionID).toBe("other");
writeFileSync(older, earlier.replace("first", "size-changed"));
utimesSync(older, 1_900_000_001, 1_900_000_001);
expect(flexTrades("")!.trades.at(-1)!.transactionID).toBe("size-changed");
expect(flexTrades("2032-03-01")!.firstTradeDate).toBe("2032-01-10");
expect(flexTrades("2032-03-01")!.trades).toHaveLength(1);

// Fetch tests never contact IBKR or load actual private credentials.
const { rmSync } = await import("node:fs");
rmSync(join(history, "account-20320101-20321231.xml"));
const { main } = await import("../../scripts/flex-history");
let now = Date.parse("2032-04-01T12:00:00Z");
const NativeDate = Date;
globalThis.Date = class extends NativeDate {
  constructor(value?: string | number) { super(value ?? now); }
  static now() { return now; }
} as unknown as DateConstructor;
const waits: number[] = [], sends: { at: number; from: string | null; to: string | null }[] = [];
globalThis.setTimeout = ((fn: () => void, ms: number) => { waits.push(ms); now += ms; queueMicrotask(fn); return 1; }) as unknown as typeof setTimeout;
let response = xml("20310101", "20311231", row("20310510", "fetched")), pending = false, failSend = false, windowResponse = false, failGetCode: string | undefined;
globalThis.fetch = (async (input: URL | RequestInfo, init?: RequestInit) => {
  const url = new URL(String(input));
  expect(url.origin).toBe("https://ndcdyn.interactivebrokers.com"); expect(init?.redirect).toBe("manual");
  if (url.pathname.endsWith("SendRequest")) {
    if (process.env.FLEX_HISTORY_QUERY_ID) expect(url.searchParams.get("q")).toBe(process.env.FLEX_HISTORY_QUERY_ID);
    sends.push({ at: now, from: url.searchParams.get("fd"), to: url.searchParams.get("td") });
    if (failSend) return new Response('<FlexStatementResponse><Status>Fail</Status><ErrorCode>1003</ErrorCode><ErrorMessage>synthetic-history-token 111 https://synthetic.invalid/secret</ErrorMessage></FlexStatementResponse>');
    return new Response('<FlexStatementResponse><Status>Success</Status><ReferenceCode>777</ReferenceCode></FlexStatementResponse>');
  }
  if (failGetCode) return new Response(`<FlexStatementResponse><Status>Fail</Status><ErrorCode>${failGetCode}</ErrorCode></FlexStatementResponse>`);
  if (pending) { pending = false; return new Response('<FlexStatementResponse><Status>Fail</Status><ErrorCode>1019</ErrorCode></FlexStatementResponse>'); }
  return new Response(windowResponse ? xml(sends.at(-1)!.from!, sends.at(-1)!.to!) : response);
}) as typeof fetch;
const logs: string[] = [], originalLog = console.log;
console.log = (...parts: unknown[]) => { logs.push(parts.join(" ")); };
try {
  pending = true;
  expect(await main(["trades", "20310101", "20311231"])).toBe(0);
  expect(waits).toEqual([6_000, 60_000, 30_000]);
  const saved = join(history, "trades-20310101-20311231.xml");
  expect(readFileSync(saved, "utf8")).toBe(response); expect(statSync(saved).mode & 0o777).toBe(0o600);
  expect(JSON.parse(logs.at(-1)!)).toEqual({ window: "trades 20310101-20311231", status: "saved", from: "20310101", to: "20311231", tradeRows: 1, executions: 1, lotRows: 0, positionRows: 0, firstTrade: "20310510", lastTrade: "20310510", unlistedAccounts: 0, identifiedPredecessorTransfers: 0 });
  response = xml("20300101", "20301231", "", "OTHER-SYNTHETIC");
  expect(await main(["trades", "20300101", "20301231"])).toBe(0);
  expect(existsSync(join(history, "trades-20300101-20301231.xml"))).toBe(false);
  response = "<FlexQueryResponse>broken";
  expect(await main(["account", "20300101", "20301231"])).toBe(1);
  expect(existsSync(join(history, "account-20300101-20301231.xml"))).toBe(false);
  // The previous-year shortcut supplies the exact calendar window and retains empty years.
  response = xml("20310101", "20311231");
  expect(await main(["account", "--previous-year"])).toBe(0);
  expect(sends.at(-1)).toMatchObject({ from: "20310101", to: "20311231" });
  expect(statSync(join(history, "account-20310101-20311231.xml")).mode & 0o777).toBe(0o600);
  failSend = true;
  expect(await main(["trades", "20290101", "20291231"])).toBe(0);
  expect(JSON.parse(logs.at(-1)!)).toMatchObject({ status: "send-failed", code: "1003", message: "Provider message omitted." });
  for (let i = 1; i < sends.length; i++) expect(sends[i]!.at - sends[i - 1]!.at).toBeGreaterThanOrEqual(6_000);
  expect(readdirSync(history).filter(n => n.endsWith(".tmp"))).toEqual(["trades-ignored.xml.tmp"]);
  const before = sends.length;
  for (const args of [["trades", "20320230", "20321231"], ["trades", "20321231", "20320101"], ["other", "--previous-year"], ["account", "--previous-year", "extra"]]) {
    await expect(main(args)).rejects.toThrow("usage:");
  }
  expect(sends).toHaveLength(before);
  writeFileSync(join(history, "account-conflict.xml"), xml("20300101", "20301231", "", "OTHER-SYNTHETIC"));
  expect(await main(["account", "--previous-year"])).toBe(1); expect(sends).toHaveLength(before);
  const invalidRetained = join(history, "account-invalid.xml");
  writeFileSync(invalidRetained, "not a Flex statement");
  expect(await main(["account", "--previous-year"])).toBe(1);
  expect(JSON.parse(logs.at(-1)!)).toMatchObject({ status: "retained-data-invalid" });
  rmSync(invalidRetained);
  // The new history query can return both accounts. Unknown accounts are retained
  // privately for identification but remain excluded until explicitly allowlisted.
  failSend = false;
  rmSync(join(history, "account-conflict.xml"));
  process.env.FLEX_HISTORY_QUERY_ID = "synthetic-history-query";
  const predecessor = "PREDECESSOR-SYNTHETIC";
  writeFileSync(join(flexDir, "predecessors.json"), JSON.stringify([{ account: predecessor, label: "old account" }]));
  const oldBody = `<AccountInformation accountId="${predecessor}" currency="USD" dateOpened="20200101" dateFunded="20200102"/><Trades>${row("20300510", "old-fetch").replaceAll('accountId="SYNTHETIC"', `accountId="${predecessor}"`)}</Trades><Transfers><Transfer accountId="${predecessor}" date="20300601" direction="OUT" type="INTERNAL" account="SYNTHETIC" accountName="Synthetic counterpart" symbol="SYNTHCO" quantity="3"/></Transfers><OpenPositions/><CashTransactions/><ChangeInNAV startingValue="1000" endingValue="2000"/><CorporateActions/>`;
  const oldStatement = `<FlexStatement accountId="${predecessor}" fromDate="20300101" toDate="20301231">${oldBody}</FlexStatement>`;
  response = `<FlexQueryResponse><FlexStatements count="2">${xml("20300101", "20301231").match(/<FlexStatement .*?<\/FlexStatement>/s)![0]}${oldStatement}</FlexStatements></FlexQueryResponse>`;
  expect(await main(["trades", "20300101", "20301231"])).toBe(0);
  expect(JSON.parse(logs.at(-1)!)).toMatchObject({ identifiedPredecessorTransfers: 1, unlistedAccounts: 0 });
  expect(readFileSync(join(history, "raw-trades-20300101-20301231.xml"), "utf8")).toBe(response);
  const oldFile = join(history, "trades-old%20account-20300101-20301231.xml");
  expect(statSync(oldFile).mode & 0o777).toBe(0o600);
  const savedOld = readFileSync(oldFile, "utf8");
  for (const section of ["CashTransactions", "ChangeInNAV", "CorporateActions", "Transfers", "OpenPositions"]) expect(savedOld).toContain(`<${section}`);
  expect(flexTrades("")!.trades.some(t => t.transactionID === "old-fetch" && t.accountLabel === "old account")).toBe(true);
  const coverage = JSON.parse(readFileSync(join(flexDir, "history-coverage.json"), "utf8"));
  expect(coverage.files["trades-old%20account-20300101-20301231.xml"].dates.opened).toBe("20200101");
  expect(coverage.files["trades-old%20account-20300101-20301231.xml"].transfers[0].counterpartLast3).toBe("TIC");
  expect(statSync(join(flexDir, "history-coverage.json")).mode & 0o777).toBe(0o600);
  // Reordering the private list cannot change filenames or replace another account.
  writeFileSync(join(flexDir, "predecessors.json"), JSON.stringify([{ account: "ANOTHER-PREDECESSOR", label: "another old account" }, { account: predecessor, label: "old account" }]));
  expect(await main(["trades", "20300101", "20301231"])).toBe(0);
  expect(readFileSync(oldFile, "utf8")).toBe(savedOld);
  expect(readdirSync(history).some(n => /^trades-old-\d-/.test(n))).toBe(false);
  failGetCode = "1019";
  expect(await main(["trades", "20270101", "20271231"])).toBe(0);
  expect(JSON.parse(logs.at(-1)!)).toMatchObject({ status: "get-failed", code: "1019" });
  expect(existsSync(join(history, "trades-20270101-20271231.xml"))).toBe(false);
  failGetCode = undefined;
  response = xml("20280101", "20281231");
  const blockedRaw = join(history, "raw-account-20280101-20281231.xml");
  mkdirSync(blockedRaw);
  await expect(main(["account", "20280101", "20281231"])).rejects.toThrow();
  rmSync(blockedRaw, { recursive: true });
  response = xml("20290101", "20291231", row("20290510", "unlisted").replaceAll('accountId="SYNTHETIC"', 'accountId="UNLISTED-SYNTHETIC"'), "UNLISTED-SYNTHETIC");
  expect(await main(["trades", "20290101", "20291231"])).toBe(0);
  expect(JSON.parse(logs.at(-1)!)).toMatchObject({ status: "saved-unlisted-accounts-excluded", unlistedAccounts: 1, identifiedPredecessorTransfers: 0 });
  expect(flexTrades("")!.trades.some(t => t.transactionID === "unlisted")).toBe(false);
  expect(flexTrades("")!.ignoredFiles?.some(f => f.reason.includes("listed predecessor"))).toBe(true);
  expect(readdirSync(history).some(n => n.includes("PREDECESSOR") || n.includes("UNLISTED"))).toBe(false);
  const unlistedFiles = readdirSync(history).filter(n => /^trades-unlisted-[a-f0-9]{12}-20290101-20291231\.xml$/.test(n));
  expect(unlistedFiles).toHaveLength(1);
  const otherUnknown = xml("20290101", "20291231", "", "SECOND-UNLISTED-SYNTHETIC").match(/<FlexStatement .*?<\/FlexStatement>/s)![0];
  const firstUnknown = response.match(/<FlexStatement .*?<\/FlexStatement>/s)![0];
  response = `<FlexQueryResponse><FlexStatements count="2">${otherUnknown}${firstUnknown}</FlexStatements></FlexQueryResponse>`;
  expect(await main(["trades", "20290101", "20291231"])).toBe(0);
  const stableFiles = readdirSync(history).filter(n => /^trades-unlisted-[a-f0-9]{12}-20290101-20291231\.xml$/.test(n)).sort();
  expect(stableFiles).toHaveLength(2);
  expect(stableFiles).toContain(unlistedFiles[0]!);
  response = `<FlexQueryResponse><FlexStatements count="2">${firstUnknown}${otherUnknown}</FlexStatements></FlexQueryResponse>`;
  expect(await main(["trades", "20290101", "20291231"])).toBe(0);
  expect(readdirSync(history).filter(n => /^trades-unlisted-[a-f0-9]{12}-20290101-20291231\.xml$/.test(n)).sort()).toEqual(stableFiles);
  const warningLines: string[] = [], originalError = console.error;
  console.error = (...parts: unknown[]) => { warningLines.push(parts.join(" ")); };
  try {
    writeFileSync(join(flexDir, "predecessors.json"), "invalid private JSON");
    const fallback = flexTrades("")!;
    expect(fallback.trades.every(t => t.account === "SYNTHETIC")).toBe(true);
    expect(warningLines).toEqual(["Private Flex predecessor list is invalid; using the current account only."]);
  } finally {
    console.error = originalError;
    writeFileSync(join(flexDir, "predecessors.json"), JSON.stringify([{ account: predecessor, label: "old account" }]));
  }
  failSend = true;
  const conditionStart = sends.length;
  expect(await main(["trades", "--since-2020"])).toBe(0);
  expect(sends.length - conditionStart).toBe(1);
  failSend = false;
  windowResponse = true;
  const yearsStart = sends.length;
  expect(await main(["trades", "--since-2020"])).toBe(0);
  expect(sends.slice(yearsStart).map(s => s.from)).toEqual(Array.from({ length: 13 }, (_, n) => `${2020 + n}0101`));
  expect(sends.at(-1)!.to).toBe("20320401");
  delete process.env.FLEX_HISTORY_QUERY_ID;
  expect(await main(["trades", "--since-2020"])).toBe(1);
  const output = logs.join("\n");
  for (const privateText of ["synthetic-history-token", "SYNTHETIC", "SYNTHCO", "https://", "111", "222", "quantity", "tradePrice", "accountId", "PREDECESSOR", "UNLISTED", "synthetic-history-query"]) expect(output).not.toContain(privateText);
} finally { console.log = originalLog; }
console.log(JSON.stringify({ passed: true }));
