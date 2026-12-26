import { expect, test } from "bun:test";
import { realpathSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
const root = join(import.meta.dir, "..");
function setup(mode = "success", now = "2026-10-10T07:00:00Z") {
  const dir = mkdtempSync(join(tmpdir(), "desk-flex-refresh-")); mkdirSync(join(dir, "flex"));
  writeFileSync(join(dir, "desk.config.json"), JSON.stringify({ benchmark: "SPY", marketdata: { dailyBudget: 0 } }));
  writeFileSync(join(dir, "control.json"), JSON.stringify({ mode, now, report: "20261009" }));
  for (const file of ["latest.xml", "trades-latest.xml"]) writeFileSync(join(dir, "flex", file), '<FlexStatement accountId="SYNTHETIC" fromDate="20251001" toDate="20261002"><AccountInformation currency="USD"/><CashReportCurrency currency="BASE_SUMMARY" endingCash="900"/><OpenPosition symbol="AAA" assetCategory="STK" currency="USD" position="10" markPrice="10" positionValue="100" fxRateToBase="1"/></FlexStatement>');
  return dir;
}
async function connect(dir: string) {
  const client = new Client({ name: "flex-refresh", version: "1" });
  // Keep HOME outside removable drafts, as the real runner does. Detached Bun
  // workers can otherwise recreate a published draft with their .bun cache.
  const home = join(realpathSync(join(dir, "flex")), "..");
  await client.connect(new StdioClientTransport({ command: process.execPath, args: ["test/fixtures/flex-refresh-probe.ts", dir], cwd: root, env: { TMPDIR: process.env.TMPDIR!, DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!, PATH: process.env.PATH!, HOME: home, DESK_IBKR_CLIENT_ID: "41" }, stderr: "pipe" })); return client;
}
// These tests inspect complete statement refresh evidence, not the compact MCP summary.
async function call(client: Client, name = "account", args = {}) {
  const result = await client.callTool({ name, arguments: name === "account" ? { ...args, detail: true } : args }); expect(result.isError, JSON.stringify(result.content)).toBeFalsy(); return JSON.parse((result.content as any)[0].text);
}
async function finished(dir: string, afterRequests = -1) {
  const file = join(dir, "flex/refresh/2026-10-10.json");
  for (let i = 0; i < 200; i++) { if (requests(dir).length > afterRequests && existsSync(file) && JSON.parse(readFileSync(file, "utf8")).status !== "running") return; await Bun.sleep(20); }
  throw Error("Synthetic worker did not finish");
}
const requests = (dir: string) => existsSync(join(dir, "requests.jsonl")) ? readFileSync(join(dir, "requests.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line)) : [];
test("public account refreshes both records once daily outside the call and invalidates its cached book", async () => {
  const dir = setup(), client = await connect(dir);
  try {
    const first = await call(client);
    expect(first.asOf).toBe("20261002"); expect(first.statement).toMatchObject({ asOf: "2026-10-02", ageDays: 8, refresh: { status: "running" }, note: "End-of-day statement covers 2026-10-02 (8 calendar days old). Statement and trade refresh is running; showing retained coverage." });
    await finished(dir);
    const next = await call(client);
    expect(next.asOf).toBe("20261009"); expect(next.holdings.map((h: any) => h.symbol)).toEqual(["STATEMENT"]);
    expect(next.statement).toMatchObject({ asOf: "2026-10-09", ageDays: 1, refresh: { status: "complete" }, tradeRecordThrough: "2026-10-09" });
    expect(requests(dir)).toEqual([{ step: "SendRequest", kind: "account" }, { step: "GetStatement", kind: "account" }, { step: "SendRequest", kind: "trades" }, { step: "GetStatement", kind: "trades" }]);
    const other = await connect(dir); try { await call(other); } finally { await other.close(); }
    expect(requests(dir)).toHaveLength(4);
    expect(statSync(join(dir, "flex/refresh/2026-10-10.json")).mode & 0o777).toBe(0o600);
    expect((await call(client, "whats_new", { peek: true })).account.statement.tradeRecordThrough).toBe("2026-10-09");
  } finally { await client.close(); rmSync(dir, { recursive: true, force: true }); }
});
test("public account retains failed coverage, names its age, and only an explicit request retries", async () => {
  const dir = setup("failure"), client = await connect(dir);
  try {
    await call(client); await finished(dir);
    const account = await call(client);
    expect(account.statement.note).toBe("End-of-day statement covers 2026-10-02 (8 calendar days old). Statement or trade refresh failed; showing retained coverage. No automatic retry today.");
    expect(account.asOf).toBe("20261002"); expect(requests(dir)).toHaveLength(2);
    await call(client); expect(requests(dir)).toHaveLength(2);
    writeFileSync(join(dir, "control.json"), JSON.stringify({ mode: "success", now: "2026-10-10T07:00:00Z", report: "20261009" }));
    const retry = await call(client, "account", { refreshFlex: true }); expect(retry.flexRefresh.status).toBe("running");
    await finished(dir, 2); expect((await call(client)).asOf).toBe("20261009"); expect(requests(dir)).toHaveLength(6);
  } finally { await client.close(); rmSync(dir, { recursive: true, force: true }); }
});
test("public account identifies a broker query's older trade period despite a fresh download", async () => {
  const dir = setup("fixed"), client = await connect(dir);
  try {
    await call(client); await finished(dir); const account = await call(client);
    expect(account.statement.tradeRecordNote).toBe("Trades after 2026-10-02 are not in the record; the statement covers 2026-10-09.");
    expect(account.statement.tradeRecordThrough).toBe("2026-10-02");
  } finally { await client.close(); rmSync(dir, { recursive: true, force: true }); }
});
test("public account does not generate the next statement before its morning slot, and reports an abandoned worker timeout", async () => {
  const dir = setup("success", "2026-10-10T04:00:00Z"), client = await connect(dir);
  try {
    expect((await call(client)).statement.refresh.status).toBe("not_started"); expect(requests(dir)).toEqual([]);
    mkdirSync(join(dir, "flex/refresh"));
    writeFileSync(join(dir, "flex/refresh/2026-10-10.json"), JSON.stringify({ day: "2026-10-10", startedAt: "2026-10-10T03:00:00Z", deadline: "2026-10-10T03:05:00Z", status: "running" }));
    expect((await call(client)).statement.refresh).toMatchObject({ status: "failed", results: [{ message: "Refresh timed out; existing statements retained." }] });
    expect(requests(dir)).toEqual([]);
  } finally { await client.close(); rmSync(dir, { recursive: true, force: true }); }
});
test("public account refresh survives actual job draft publication and removal", async () => {
  const dir = setup(), draft = join(dir, "job-drafts", "synthetic");
  const operation = (args: string[]) => {
    const result = Bun.spawnSync([process.execPath, "ops/job-run.ts", ...args], { cwd: root, env: { TMPDIR: process.env.TMPDIR!, DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!, PATH: process.env.PATH!, HOME: dir, DESK_DATA_DIR: dir, OML_DIR: join(dir, "source"), DESK_IBKR_CLIENT_ID: "41" } });
    expect(result.exitCode, result.stderr.toString()).toBe(0);
  };
  let client: Client | undefined;
  try {
    operation(["prepare", draft]); client = await connect(draft);
    expect((await call(client)).statement.refresh.status).toBe("running");
    await client.close(); client = undefined;
    operation(["publish", draft, dir]); expect(existsSync(draft)).toBe(false);
    await finished(dir); client = await connect(dir);
    expect((await call(client)).asOf).toBe("20261009"); expect(requests(dir)).toHaveLength(4);
  } finally { await client?.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("public account returns promptly while its worker retrieves the same pending reference once more then updates trades", async () => {
  const dir = setup("pending-ready"), client = await connect(dir);
  try {
    const start = performance.now(), first = await call(client);
    expect(performance.now() - start).toBeLessThan(1000);
    expect(first.statement.tradeRecordThrough).toBe("2026-10-02"); expect(first.statement.refresh.status).toBe("running");
    await finished(dir);
    const next = await call(client);
    expect(next.statement.tradeRecordThrough).toBe("2026-10-09"); expect(next.statement.refresh.status).toBe("complete");
    expect(requests(dir).filter(r => r.kind === "trades" && r.step === "SendRequest")).toHaveLength(1);
    expect(requests(dir).filter(r => r.kind === "trades" && r.step === "GetStatement").map(r => r.reference)).toEqual(["2002", "2002"]);
    expect(next.statement.refresh.responses.filter((r: any) => r.kind === "trades").map((r: any) => [r.step, r.code ?? null])).toEqual([["SendRequest", null], ["GetStatement", "1019"], ["GetStatement", null]]);
    expect(next.statement.refresh.responses.filter((r: any) => r.kind === "trades" && r.step === "GetStatement").map((r: any) => r.at)).toEqual(["2026-10-10T07:02:16.100Z", "2026-10-10T07:02:46.100Z"]);
  } finally { await client.close(); rmSync(dir, { recursive: true, force: true }); }
});
test("public account retains the old trade record when generation stays pending after one later check, without another daily request", async () => {
  const dir = setup("pending-forever"), client = await connect(dir);
  try {
    const old = readFileSync(join(dir, "flex/trades-latest.xml"), "utf8");
    await call(client); await finished(dir); const next = await call(client);
    expect(next.statement.tradeRecordThrough).toBe("2026-10-02"); expect(next.statement.refresh.status).toBe("failed");
    expect(next.statement.note).toBe("End-of-day statement covers 2026-10-09 (1 calendar day old). Flex trades: statement still being generated after one later check (IBKR 1019); existing trade record retained. Saved request can be collected later.");
    expect(readFileSync(join(dir, "flex/trades-latest.xml"), "utf8")).toBe(old);
    expect(requests(dir).filter(r => r.kind === "trades" && r.step === "SendRequest")).toHaveLength(1);
    expect(requests(dir).filter(r => r.kind === "trades" && r.step === "GetStatement")).toHaveLength(2);
    expect(next.statement.refresh.responses.at(-1).at).toBe("2026-10-10T07:02:46.100Z");
    const count = requests(dir).length; await call(client); expect(requests(dir)).toHaveLength(count);
  } finally { await client.close(); rmSync(dir, { recursive: true, force: true }); }
});
for (const [mode, code] of [["pending-pacing", "1018"], ["pending-token", "1015"]]) test(`public account does not retry ${mode} errors`, async () => {
  const dir = setup(mode), client = await connect(dir);
  try {
    await call(client); await finished(dir); const next = await call(client);
    expect(next.statement.tradeRecordThrough).toBe("2026-10-02"); expect(next.statement.refresh.status).toBe("failed");
    expect(next.statement.refresh.results[1].message).toBe(`Flex trades GetStatement: IBKR error ${code}; existing statements retained.`);
    expect(requests(dir).filter(r => r.kind === "trades" && r.step === "GetStatement")).toHaveLength(1);
    expect(requests(dir).filter(r => r.kind === "trades" && r.step === "SendRequest")).toHaveLength(1);
  } finally { await client.close(); rmSync(dir, { recursive: true, force: true }); }
});

function control(dir: string, patch: Record<string, unknown>) {
  const file = join(dir, "control.json"); writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), ...patch }));
}
for (const [name, patch, pin, message] of [
  ["wrong account despite a pin", { account: "OTHER_ACCOUNT", currency: "EUR" }, true, "account identity does not match established account"],
  ["wrong account without a pin", { account: "OTHER_ACCOUNT", currency: "EUR" }, false, "account identity does not match established account"],
  ["mixed account identities", { mixedAccount: "OTHER_ACCOUNT" }, false, "report account identity is missing or ambiguous"],
  ["mixed position identity", { rowAccount: "OTHER_ACCOUNT" }, false, "report account identity is missing or ambiguous"],
  ["conflicting report currencies", { statementCurrency: "EUR" }, false, "report base currency is inconsistent"],
  ["changed base currency without matching retained evidence", { currency: "EUR" }, false, "base currency conflicts with retained account evidence"],
] as const) test(`public automatic refresh refuses ${name} before replacing either retained report`, async () => {
  const dir = setup(); control(dir, patch);
  if (pin) writeFileSync(join(dir, "desk.config.json"), JSON.stringify({ benchmark: "SPY", marketdata: { dailyBudget: 0 }, ibkr: { account: "SYNTHETIC" } }));
  const retained = ["latest.xml", "trades-latest.xml"].flatMap(name => {
    const file = join(dir, "flex", name); writeFileSync(file + ".meta.json", '{"fetchedAt":"2026-10-03T07:00:00Z"}');
    return [file, file + ".meta.json"].map(file => [file, readFileSync(file, "utf8")] as const);
  });
  const client = await connect(dir);
  try {
    await call(client); await finished(dir); const after = await call(client);
    expect(after.baseCurrency).toBe("USD"); expect(after.asOf).toBe("20261002"); expect(after.holdings.map((h: any) => h.symbol)).toEqual(["AAA"]);
    expect(after.statement.refresh.status).toBe("failed");
    expect(after.statement.refresh.results.map((r: any) => r.message)).toEqual([`Flex account: ${message}; existing statements retained.`, `Flex trades: ${message}; existing statements retained.`]);
    for (const [file, original] of retained) expect(readFileSync(file, "utf8")).toBe(original);
    expect(JSON.stringify(after.statement.refresh)).not.toContain("OTHER_ACCOUNT"); expect(JSON.stringify(after.statement.refresh)).not.toContain("SYNTHETIC");
  } finally { await client.close(); rmSync(dir, { recursive: true, force: true }); }
});
test("public first automatic refresh accepts one unambiguous account without a pin or retained statement", async () => {
  const dir = setup(); rmSync(join(dir, "flex/latest.xml")); rmSync(join(dir, "flex/trades-latest.xml"));
  const client = await connect(dir);
  try {
    // The initial read has no book yet; generation remains detached even for bootstrap.
    expect((await client.callTool({ name: "account", arguments: {} })).isError).toBe(true);
    await finished(dir); const after = await call(client);
    expect(after.statement.refresh.status).toBe("complete"); expect(after.asOf).toBe("20261009"); expect(after.baseCurrency).toBe("USD");
    expect(after.holdings.map((h: any) => h.symbol)).toEqual(["STATEMENT"]); expect(after.statement.tradeRecordThrough).toBe("2026-10-09");
  } finally { await client.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("public refresh retains both newer reports when the provider returns older coverage", async () => {
  const dir = setup(); control(dir, { report: "20261002" });
  const retained = ["latest.xml", "trades-latest.xml"].flatMap(name => {
    const file = join(dir, "flex", name); writeFileSync(file, readFileSync(file, "utf8").replace('toDate="20261002"', 'toDate="20261009"'));
    writeFileSync(file + ".meta.json", '{"fetchedAt":"2026-10-10T06:00:00Z"}');
    return [file, file + ".meta.json"].map(file => [file, readFileSync(file, "utf8")] as const);
  });
  const client = await connect(dir);
  try {
    expect((await call(client)).asOf).toBe("20261009"); await finished(dir); const after = await call(client);
    expect(after.asOf).toBe("20261009"); expect(after.statement.tradeRecordThrough).toBe("2026-10-09"); expect(after.statement.refresh.status).toBe("failed");
    expect(after.statement.refresh.results.map((r: any) => r.message)).toEqual([
      "Flex account: returned report did not advance coverage: 2026-10-02 is older than retained 2026-10-09; existing statements retained.",
      "Flex trades: returned report did not advance coverage: 2026-10-02 is older than retained 2026-10-09; existing statements retained.",
    ]);
    for (const [file, original] of retained) expect(readFileSync(file, "utf8")).toBe(original);
  } finally { await client.close(); rmSync(dir, { recursive: true, force: true }); }
});
test("public refresh compares trades with their retained reporting date while accepting an advanced portfolio", async () => {
  const dir = setup(); control(dir, { tradeReport: "20261002" });
  const file = join(dir, "flex/trades-latest.xml"); writeFileSync(file, readFileSync(file, "utf8").replace('toDate="20261002"', 'toDate="20261009"')); const original = readFileSync(file, "utf8");
  const client = await connect(dir);
  try {
    await call(client); await finished(dir); const after = await call(client);
    expect(after.asOf).toBe("20261009"); expect(after.holdings.map((h: any) => h.symbol)).toEqual(["STATEMENT"]);
    expect(after.statement.tradeRecordThrough).toBe("2026-10-09");
    expect(after.statement.refresh.results.map((r: any) => r.status)).toEqual(["complete", "failed"]);
    expect(after.statement.refresh.results[1].message).toBe("Flex trades: returned report did not advance coverage: 2026-10-02 is older than retained 2026-10-09; existing statements retained.");
    expect(readFileSync(file, "utf8")).toBe(original);
  } finally { await client.close(); rmSync(dir, { recursive: true, force: true }); }
});
test("public weekend refresh accepts corrections for the same reporting day in ISO or compact date form", async () => {
  const dir = setup();
  for (const name of ["latest.xml", "trades-latest.xml"]) {
    const file = join(dir, "flex", name); writeFileSync(file, readFileSync(file, "utf8").replace('toDate="20261002"', 'toDate="2026-10-09"'));
  }
  const client = await connect(dir);
  try {
    const before = await call(client); expect(before.asOf).toBe("2026-10-09"); expect(before.holdings.map((h: any) => h.symbol)).toEqual(["AAA"]);
    await finished(dir); const after = await call(client);
    expect(after.asOf).toBe("20261009"); expect(after.statement.refresh.status).toBe("complete"); expect(after.statement.tradeRecordThrough).toBe("2026-10-09");
    expect(after.holdings.map((h: any) => [h.symbol, h.last])).toEqual([["STATEMENT", 20]]);
    for (const name of ["latest.xml", "trades-latest.xml"]) expect(readFileSync(join(dir, "flex", name), "utf8")).toContain('symbol="STATEMENT"');
  } finally { await client.close(); rmSync(dir, { recursive: true, force: true }); }
});

for (const [name, patch] of [
  ["missing", { omitTradeDate: true }], ["empty", { tradeReport: "" }],
  ["invalid", { tradeReport: "not-a-date" }], ["impossible", { tradeReport: "20260230" }],
] as const) test(`public refresh retains the dated trade record when the returned reporting end is ${name}`, async () => {
  const dir = setup(); control(dir, patch);
  const file = join(dir, "flex/trades-latest.xml"), original = readFileSync(file, "utf8");
  writeFileSync(file + ".meta.json", '{"fetchedAt":"2026-10-03T07:00:00Z"}'); const metadata = readFileSync(file + ".meta.json", "utf8");
  const client = await connect(dir);
  try {
    await call(client); await finished(dir); const after = await call(client);
    expect(after.statement.tradeRecordThrough).toBe("2026-10-02"); expect(after.statement.refresh.status).toBe("failed");
    expect(after.statement.refresh.results.map((r: any) => r.status)).toEqual(["complete", "failed"]);
    expect(after.statement.refresh.results[1].message).toBe("Flex trades: reporting end date is missing or invalid; trade coverage is unknown; existing statements retained.");
    expect(after.statement.tradeRecordNote).toBe("Trades after 2026-10-02 are not in the record; the statement covers 2026-10-09.");
    expect(readFileSync(file, "utf8")).toBe(original); expect(readFileSync(file + ".meta.json", "utf8")).toBe(metadata);
  } finally { await client.close(); rmSync(dir, { recursive: true, force: true }); }
});
for (const storage of ["desk", "legacy"]) test(`public readers retain dated executions but keep undated ${storage} trade coverage unknown`, async () => {
  const dir = setup(); control(dir, { omitTradeDate: true });
  const own = join(dir, "flex/trades-latest.xml"), rows = '<Trades><Trade accountId="SYNTHETIC" symbol="AAA" assetCategory="STK" buySell="BUY" quantity="2" tradePrice="50" currency="USD" fxRateToBase="1" fifoPnlRealized="0" tradeDate="20261002" levelOfDetail="EXECUTION"/></Trades>';
  const undated = readFileSync(own, "utf8").replace(' toDate="20261002"', '').replace('</FlexStatement>', rows + '</FlexStatement>');
  const file = storage === "desk" ? own : join(dir, "source/data/trades-latest.xml");
  if (storage === "legacy") { rmSync(own); mkdirSync(join(dir, "source/data"), { recursive: true }); }
  writeFileSync(file, undated); const mtime = statSync(file).mtimeMs;
  const client = await connect(dir);
  try {
    const before = await call(client);
    expect(before.statement.tradeRecordThrough).toBeNull(); expect(before.statement.tradeRecordNote).toBe("Trade-record coverage is unavailable; the statement covers 2026-10-02.");
    await finished(dir); const after = await call(client);
    expect(after.statement.tradeRecordThrough).toBeNull(); expect(after.statement.refresh.status).toBe("failed");
    expect(after.statement.tradeRecordNote).toBe("Trade-record coverage is unavailable; the statement covers 2026-10-09.");
    const score = await call(client, "scoreboard", { period: "all" });
    expect(score.tradeDataThrough).toBe("");
    expect(score.ownerTrading.coverage).toMatchObject({ firstTradeDate: "2026-10-02", statementThrough: "", statementEndsBeforeWindow: true, executions: 1 });
    expect(score.ownerTrading.realizedPctNav).toBeUndefined();
    expect(readFileSync(file, "utf8")).toBe(undated); expect(statSync(file).mtimeMs).toBe(mtime);
    if (storage === "legacy") expect(existsSync(own)).toBe(false);
  } finally { await client.close(); rmSync(dir, { recursive: true, force: true }); }
});


for (const legacy of [false, true]) test(`public refresh respects an unpinned trade-only account scope (${legacy ? "legacy" : "owned"})`, async () => {
  const dir = setup(); control(dir, { account: "OTHER_ACCOUNT" }); rmSync(join(dir, "flex/latest.xml"));
  const original = readFileSync(join(dir, "flex/trades-latest.xml"), "utf8").replace("</FlexStatement>", '<Trade symbol="AAA" assetCategory="STK" currency="USD" tradeDate="20261002" buySell="BUY" quantity="2" tradePrice="50" fifoPnlRealized="0" fxRateToBase="1"/></FlexStatement>');
  const file = join(dir, legacy ? "source/data/trades-latest.xml" : "flex/trades-latest.xml");
  mkdirSync(join(file, ".."), { recursive: true }); writeFileSync(file, original);
  if (legacy) rmSync(join(dir, "flex/trades-latest.xml"));
  const client = await connect(dir);
  try {
    await call(client, "scoreboard", { period: "all" }); await finished(dir);
    const score = await call(client, "scoreboard", { period: "all" });
    expect(score.ownerTrading.coverage).toMatchObject({ executions: 1, firstTradeDate: "2026-10-02", statementThrough: "2026-10-02" });
    expect(existsSync(join(dir, "flex/latest.xml"))).toBe(false); expect(readFileSync(file, "utf8")).toBe(original);
    const status = JSON.parse(readFileSync(join(dir, "flex/refresh/2026-10-10.json"), "utf8"));
    expect(status.status).toBe("failed");
    expect(status.results.map((r: any) => r.message)).toEqual(["Flex account: account identity does not match established account; existing statements retained.", "Flex trades: account identity does not match established account; existing statements retained."]);
    expect(JSON.stringify(status)).not.toContain("OTHER_ACCOUNT"); expect(JSON.stringify(status)).not.toContain("SYNTHETIC");
  } finally { await client.close(); rmSync(dir, { recursive: true, force: true }); }
});
test("public refresh refuses conflicting retained portfolio and trade identities before either write", async () => {
  const dir = setup(), trade = join(dir, "flex/trades-latest.xml");
  writeFileSync(trade, readFileSync(trade, "utf8").replace("SYNTHETIC", "OTHER_ACCOUNT"));
  const originals = ["latest.xml", "trades-latest.xml"].map(file => readFileSync(join(dir, "flex", file), "utf8"));
  const client = await connect(dir);
  try {
    await call(client); await finished(dir); const after = await call(client);
    expect(after.asOf).toBe("20261002"); expect(after.holdings.map((h: any) => h.symbol)).toEqual(["AAA"]);
    expect(after.statement.refresh.status).toBe("failed");
    expect(after.statement.refresh.results.map((r: any) => r.message)).toEqual(["Flex account: retained report account identities conflict; existing statements retained.", "Flex trades: retained report account identities conflict; existing statements retained."]);
    expect(["latest.xml", "trades-latest.xml"].map(file => readFileSync(join(dir, "flex", file), "utf8"))).toEqual(originals);
  } finally { await client.close(); rmSync(dir, { recursive: true, force: true }); }
});
test("public unpinned refresh accepts agreeing retained portfolio and trade identities in EUR", async () => {
  const dir = setup(); control(dir, { currency: "EUR" });
  for (const file of ["latest.xml", "trades-latest.xml"]) {
    const path = join(dir, "flex", file); writeFileSync(path, readFileSync(path, "utf8").replaceAll('currency="USD"', 'currency="EUR"'));
  }
  const client = await connect(dir);
  try {
    await call(client); await finished(dir); const after = await call(client);
    expect(after.baseCurrency).toBe("EUR"); expect(after.asOf).toBe("20261009"); expect(after.statement.refresh.status).toBe("complete");
    expect(after.statement.tradeRecordThrough).toBe("2026-10-09"); expect(after.holdings.map((h: any) => h.symbol)).toEqual(["STATEMENT"]);
  } finally { await client.close(); rmSync(dir, { recursive: true, force: true }); }
});

for (const legacy of [false, true]) test(`public trade-only USD scope refuses the same account's incoming EUR portfolio and trades (${legacy ? "legacy" : "owned"})`, async () => {
  const dir = setup(); control(dir, { currency: "EUR" }); rmSync(join(dir, "flex/latest.xml"));
  const original = readFileSync(join(dir, "flex/trades-latest.xml"), "utf8").replace("</FlexStatement>", '<Trade symbol="AAA" assetCategory="STK" currency="USD" tradeDate="20261002" buySell="BUY" quantity="2" tradePrice="50" fifoPnlRealized="0" fxRateToBase="1"/></FlexStatement>');
  const file = join(dir, legacy ? "source/data/trades-latest.xml" : "flex/trades-latest.xml");
  mkdirSync(join(file, ".."), { recursive: true }); writeFileSync(file, original);
  writeFileSync(file + ".meta.json", '{"fetchedAt":"2026-10-03T07:00:00Z"}');
  if (legacy) rmSync(join(dir, "flex/trades-latest.xml"));
  const client = await connect(dir);
  try {
    await call(client, "scoreboard", { period: "all" }); await finished(dir);
    const score = await call(client, "scoreboard", { period: "all" });
    expect(score.ownerTrading.coverage).toMatchObject({ executions: 1, statementThrough: "2026-10-02" });
    expect(existsSync(join(dir, "flex/latest.xml"))).toBe(false); expect(readFileSync(file, "utf8")).toBe(original);
    expect(readFileSync(file + ".meta.json", "utf8")).toBe('{"fetchedAt":"2026-10-03T07:00:00Z"}');
    const status = JSON.parse(readFileSync(join(dir, "flex/refresh/2026-10-10.json"), "utf8"));
    expect(status.status).toBe("failed");
    expect(status.results.map((r: any) => r.message)).toEqual(["Flex account: base currency conflicts with retained account evidence; existing statements retained.", "Flex trades: base currency conflicts with retained account evidence; existing statements retained."]);
  } finally { await client.close(); rmSync(dir, { recursive: true, force: true }); }
});
test("public matching-currency trade-only scope accepts its first portfolio without a pin", async () => {
  const dir = setup(); rmSync(join(dir, "flex/latest.xml"));
  const client = await connect(dir);
  try {
    await client.callTool({ name: "account", arguments: {} }); await finished(dir);
    const after = await call(client);
    expect(after.baseCurrency).toBe("USD"); expect(after.asOf).toBe("20261009"); expect(after.statement.refresh.status).toBe("complete");
    expect(after.statement.tradeRecordThrough).toBe("2026-10-09"); expect(after.holdings.map((h: any) => h.symbol)).toEqual(["STATEMENT"]);
  } finally { await client.close(); rmSync(dir, { recursive: true, force: true }); }
});
