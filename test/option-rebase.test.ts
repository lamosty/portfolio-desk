import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
async function connect(dir: string, mode: string) {
  const client = new Client({ name: "option-rebase", version: "1" });
  await client.connect(new StdioClientTransport({ command: "bun", args: ["test/fixtures/grading-evidence-probe.ts", dir, mode], cwd: join(import.meta.dir, ".."), env: { TMPDIR: process.env.TMPDIR!, DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!, DESK_HTTP_STATE_DIR: process.env.DESK_HTTP_STATE_DIR!, PATH: process.env.PATH!, HOME: process.env.HOME!, DESK_IBKR_CLIENT_ID: "41" }, stderr: "pipe" }));
  return client;
}
async function scoreboard(client: Client) {
  const r = await client.callTool({ name: "scoreboard", arguments: {} });
  expect(r.isError).toBeFalsy();
  return JSON.parse((r.content as { text: string }[])[0]!.text);
}
for (const benchmark of ["SPY", "NONUS.L"]) test(`public Saturday expiry retains a Friday revision before Monday's bar arrives (${benchmark})`, async () => {
  const dir = mkdtempSync(join(tmpdir(), "desk-option-early-fallback-revision-"));
  let client = await connect(dir, benchmark === "SPY" ? "fallback-weekend-option" : "fallback-foreign-weekend-option");
  try {
    const file = join(dir, "market-history/aaa.json"), source = JSON.parse(readFileSync(file, "utf8")), monday = source.series.TRADES.pop();
    const benchFile = join(dir, `market-history/${benchmark.toLowerCase()}.json`), bench = JSON.parse(readFileSync(benchFile, "utf8")), benchMonday = bench.series.TRADES.pop();
    writeFileSync(file, JSON.stringify(source)); writeFileSync(benchFile, JSON.stringify(bench));
    expect((await scoreboard(client)).recent[0].option).toEqual({ expiry: "2026-10-03", status: "open", underlyingPct: 10 });
    source.series.TRADES = source.series.TRADES.map((b: any) => ({ ...b, open: b.open / 2, high: b.high / 2, low: b.low / 2, close: b.close / 2 }));
    source.series.TRADES[1].high = 50.02;
    writeFileSync(file, JSON.stringify(source));
    utimesSync(file, new Date("2026-10-05T22:01:00Z"), new Date("2026-10-05T22:01:00Z"));
    const friday = (await scoreboard(client)).recent[0].option;
    const retained = JSON.parse(readFileSync(join(dir, "grades/fallback.json"), "utf8"));
    source.series.TRADES.push(monday); bench.series.TRADES.push(benchMonday);
    writeFileSync(file, JSON.stringify(source)); writeFileSync(benchFile, JSON.stringify(bench));
    utimesSync(file, new Date("2026-10-05T22:02:00Z"), new Date("2026-10-05T22:02:00Z"));
    const expected = { expiry: "2026-10-03", status: "unavailable", note: "Retained underlying closes were revised; unchanged option strikes may use different share units. Expiry settlement is unavailable until the expiry-date units are verified." };
    expect((await scoreboard(client)).recent[0].option).toEqual(expected);
    expect(friday).toEqual({ expiry: "2026-10-03", status: "open", underlyingPct: -45 });
    expect(retained.optionPriceRevisionHistory.at(-1)).toMatchObject({ date: "2026-10-02", previousClose: 110, revisedClose: 55 });
    await client.close(); client = await connect(dir, "restart-fallback-option");
    expect((await scoreboard(client)).recent[0].option).toEqual(expected);
  } finally { await client.close(); rmSync(dir, { recursive: true, force: true }); }
});
test("public option expiry preserves a verified earlier correction when only new sessions arrive", async () => {
  const dir = mkdtempSync(join(tmpdir(), "desk-option-resolved-before-expiry-"));
  let client = await connect(dir, "option");
  try {
    const ideaFile = join(dir, "ideas.jsonl"), idea = JSON.parse(readFileSync(ideaFile, "utf8"));
    idea.expiry = "2026-10-02"; writeFileSync(ideaFile, JSON.stringify(idea) + "\n");
    const sourceFile = join(dir, "market-history/aaa.json"), source = JSON.parse(readFileSync(sourceFile, "utf8"));
    source.series.TRADES[2] = { ...source.series.TRADES[2], open: 110.01, high: 110.01, low: 110.01, close: 110.01 };
    writeFileSync(sourceFile, JSON.stringify(source));
    expect((await scoreboard(client)).recent[0].option).toEqual({ expiry: "2026-10-02", status: "open", underlyingPct: 10 });
    source.series.TRADES[2] = { ...source.series.TRADES[2], open: 110, high: 110, low: 110, close: 110 };
    writeFileSync(sourceFile, JSON.stringify(source));
    await scoreboard(client);
    const gradeFile = join(dir, "grades/option.json"), saved = JSON.parse(readFileSync(gradeFile, "utf8"));
    const verified = { date: "2026-09-30", previousClose: 110.01, revisedClose: 110, detectedAt: "2026-10-01T15:00:00Z",
      reason: "Retained underlying closes were revised; unchanged option strikes may use different share units. Expiry settlement is unavailable until the expiry-date units are verified.",
      unitCheck: { symbol: "AAA", date: "2026-09-30", adjustedClose: 110, unadjustedClose: 110, sourceUrl: "https://api.marketdata.app/v1/stocks/candles/D/AAA/?from=2026-09-30&to=2026-09-30&adjustsplits=false&adjustdividends=false", checkedAt: "2026-10-01T15:00:00Z" } };
    saved.optionPriceRevision = verified; writeFileSync(gradeFile, JSON.stringify(saved));
    expect((await scoreboard(client)).recent[0].option).toEqual({ expiry: "2026-10-02", status: "open", underlyingPct: 10 });
    for (const [date, close] of [["2026-10-01", 112], ["2026-10-02", 115]] as const) source.series.TRADES.push({ ...source.series.TRADES[2], date, open: close, high: close, low: close, close, provenance: { ...source.series.TRADES[2].provenance, fetchedAt: "2026-10-02T22:00:00Z" } });
    const benchFile = join(dir, "market-history/bench.json"), bench = JSON.parse(readFileSync(benchFile, "utf8"));
    for (const date of ["2026-10-01", "2026-10-02"]) bench.series.TRADES.push({ ...bench.series.TRADES[2], date, provenance: { ...bench.series.TRADES[2].provenance, fetchedAt: "2026-10-02T22:00:00Z" } });
    writeFileSync(sourceFile, JSON.stringify(source)); writeFileSync(benchFile, JSON.stringify(bench));
    const expected = { expiry: "2026-10-02", status: "settled", returnOnRiskPct: 200, settledOn: "2026-10-02" };
    expect((await scoreboard(client)).recent[0].option).toEqual(expected);
    expect(JSON.parse(readFileSync(gradeFile, "utf8")).optionPriceRevision).toEqual(verified);
    await client.close(); client = await connect(dir, "restart-option");
    expect((await scoreboard(client)).recent[0].option).toEqual(expected);
    source.series.TRADES[4] = { ...source.series.TRADES[4], open: 57.5, high: 57.5, low: 57.5, close: 57.5 };
    writeFileSync(sourceFile, JSON.stringify(source));
    expect((await scoreboard(client)).recent[0].option).toEqual({ expiry: "2026-10-02", status: "unavailable", note: verified.reason });
    const revised = JSON.parse(readFileSync(gradeFile, "utf8"));
    expect(revised.optionPriceRevision).toMatchObject({ date: "2026-10-02", previousClose: 115, revisedClose: 57.5 });
    expect(revised.optionPriceRevisionHistory.at(-1)).toEqual(verified);
  } finally { await client.close(); rmSync(dir, { recursive: true, force: true }); }
});
for (const latest of [109.8, 54.95]) test(`public expiry verification follows the latest close and rejects an earlier check (${latest})`, async () => {
  const dir = mkdtempSync(join(tmpdir(), "desk-option-latest-correction-"));
  let client = await connect(dir, "option");
  try {
    expect((await scoreboard(client)).recent[0].option).toEqual({ expiry: "2026-09-30", status: "settled", returnOnRiskPct: 100, settledOn: "2026-09-30" });
    const sourceFile = join(dir, "market-history/aaa.json"), source = JSON.parse(readFileSync(sourceFile, "utf8"));
    source.series.TRADES[2].close = 109.9; writeFileSync(sourceFile, JSON.stringify(source));
    utimesSync(sourceFile, new Date("2026-10-01T15:01:00Z"), new Date("2026-10-01T15:01:00Z"));
    expect((await scoreboard(client)).recent[0].option.status).toBe("unavailable");
    const file = join(dir, "grades/option.json"), first = JSON.parse(readFileSync(file, "utf8")).optionPriceRevision;
    source.series.TRADES[2].close = latest; writeFileSync(sourceFile, JSON.stringify(source));
    utimesSync(sourceFile, new Date("2026-10-01T15:02:00Z"), new Date("2026-10-01T15:02:00Z"));
    expect((await scoreboard(client)).recent[0].option.status).toBe("unavailable");
    const saved = JSON.parse(readFileSync(file, "utf8")), checkedClose = latest === 109.8 ? latest : 109.9;
    expect(saved.stock.at(-1).close).toBe(latest);
    saved.optionPriceRevision.unitCheck = { symbol: "AAA", date: "2026-09-30", adjustedClose: checkedClose, unadjustedClose: checkedClose, sourceUrl: "https://api.marketdata.app/v1/stocks/candles/D/AAA/?from=2026-09-30&to=2026-09-30&adjustsplits=false&adjustdividends=false", checkedAt: "2026-10-01T15:00:00Z" };
    writeFileSync(file, JSON.stringify(saved));
    const expected = latest === 109.8 ? { expiry: "2026-09-30", status: "settled", returnOnRiskPct: 96, settledOn: "2026-09-30" }
      : { expiry: "2026-09-30", status: "unavailable", note: "Retained underlying closes were revised; unchanged option strikes may use different share units. Expiry settlement is unavailable until the expiry-date units are verified." };
    expect((await scoreboard(client)).recent[0].option).toEqual(expected);
    const retained = JSON.parse(readFileSync(file, "utf8"));
    expect(retained.optionPriceRevision).toMatchObject({ date: "2026-09-30", previousClose: 109.9, revisedClose: latest });
    expect(retained.optionPriceRevisionHistory).toEqual([first]);
    await client.close(); client = await connect(dir, "restart-option");
    expect((await scoreboard(client)).recent[0].option).toEqual(expected);
  } finally { await client.close(); rmSync(dir, { recursive: true, force: true }); }
});
for (const scenario of ["weekend", "holiday"]) test(`public ${scenario} expiry guards a revised preceding-session close with corrected OHLC and an unchanged later row`, async () => {
  const dir = mkdtempSync(join(tmpdir(), "desk-option-fallback-units-"));
  let client = await connect(dir, `fallback-${scenario}-option`);
  try {
    const expiry = scenario === "weekend" ? "2026-10-03" : "2026-09-07", settledOn = scenario === "weekend" ? "2026-10-02" : "2026-09-04";
    const settled = { expiry, status: "settled", returnOnRiskPct: 100, settledOn,
      ...(scenario === "holiday" ? { note: "no bar on the expiry date; settled on the 2026-09-04 close" } : {}) };
    expect((await scoreboard(client)).recent[0].option).toEqual(settled);
    const file = join(dir, "market-history/aaa.json"), source = JSON.parse(readFileSync(file, "utf8"));
    source.series.TRADES = source.series.TRADES.map((b: any, i: number) => i === 3 ? b : { ...b, open: b.open / 2, high: b.high / 2, low: b.low / 2, close: b.close / 2 });
    source.series.TRADES[1].high = 50.02;
    writeFileSync(file, JSON.stringify(source));
    utimesSync(file, new Date("2026-10-05T22:01:00Z"), new Date("2026-10-05T22:01:00Z"));
    const expected = { expiry, status: "unavailable", note: "Retained underlying closes were revised; unchanged option strikes may use different share units. Expiry settlement is unavailable until the expiry-date units are verified." };
    expect((await scoreboard(client)).recent[0].option).toEqual(expected);
    expect(JSON.parse(readFileSync(join(dir, "grades/fallback.json"), "utf8")).optionPriceRevision).toMatchObject({ date: settledOn, previousClose: 110, revisedClose: 55 });
    await client.close(); client = await connect(dir, "restart-fallback-option");
    expect((await scoreboard(client)).recent[0].option).toEqual(expected);
  } finally { await client.close(); rmSync(dir, { recursive: true, force: true }); }
});
for (const scenario of ["corrected-high", "unchanged-post-split"] as const) test(`public expired payoff requires native units despite a split with ${scenario}`, async () => {
  const dir = mkdtempSync(join(tmpdir(), "desk-option-expiry-units-"));
  let client = await connect(dir, "option");
  try {
    const file = join(dir, "market-history/aaa.json"), source = JSON.parse(readFileSync(file, "utf8"));
    if (scenario === "unchanged-post-split") {
      source.series.TRADES.push({ ...source.series.TRADES[2], date: "2026-10-01", open: 55, high: 55, low: 55, close: 55 });
      writeFileSync(file, JSON.stringify(source));
      const benchFile = join(dir, "market-history/bench.json"), bench = JSON.parse(readFileSync(benchFile, "utf8"));
      bench.series.TRADES.push({ ...bench.series.TRADES[2], date: "2026-10-01" }); writeFileSync(benchFile, JSON.stringify(bench));
    }
    expect((await scoreboard(client)).recent[0].option).toEqual({ expiry: "2026-09-30", status: "settled", returnOnRiskPct: 100, settledOn: "2026-09-30" });
    source.series.TRADES = source.series.TRADES.map((b: any) => b.date === "2026-10-01" ? b : { ...b, open: b.open / 2, high: b.high / 2, low: b.low / 2, close: b.close / 2 });
    if (scenario === "corrected-high") source.series.TRADES[1].high = 50.02;
    writeFileSync(file, JSON.stringify(source));
    const expected = { expiry: "2026-09-30", status: "unavailable", note: "Retained underlying closes were revised; unchanged option strikes may use different share units. Expiry settlement is unavailable until the expiry-date units are verified." };
    expect((await scoreboard(client)).recent[0].option).toEqual(expected);
    const saved = JSON.parse(readFileSync(join(dir, "grades/option.json"), "utf8"));
    expect(saved.optionPriceRevision).toMatchObject({ date: "2026-09-30", previousClose: 110, revisedClose: 55 });
    await client.close(); client = await connect(dir, "restart-option");
    expect((await scoreboard(client)).recent[0].option).toEqual(expected);
  } finally { await client.close(); rmSync(dir, { recursive: true, force: true }); }
});
test("public settlement permits an ordinary expiry correction only after native-price verification", async () => {
  const dir = mkdtempSync(join(tmpdir(), "desk-option-expiry-correction-"));
  let client = await connect(dir, "option");
  try {
    await scoreboard(client);
    const file = join(dir, "market-history/aaa.json"), source = JSON.parse(readFileSync(file, "utf8"));
    source.series.TRADES[2].close = 109.9; writeFileSync(file, JSON.stringify(source));
    expect((await scoreboard(client)).recent[0].option.status).toBe("unavailable");
    const gradeFile = join(dir, "grades/option.json"), saved = JSON.parse(readFileSync(gradeFile, "utf8"));
    saved.optionPriceRevision.unitCheck = { symbol: "AAA", date: "2026-09-30", adjustedClose: 109.9, unadjustedClose: 109.9, sourceUrl: "https://api.marketdata.app/v1/stocks/candles/D/AAA/?from=2026-09-30&to=2026-09-30&adjustsplits=false&adjustdividends=false", checkedAt: "2026-10-01T15:00:00Z" };
    writeFileSync(gradeFile, JSON.stringify(saved));
    expect((await scoreboard(client)).recent[0].option).toEqual({ expiry: "2026-09-30", status: "settled", returnOnRiskPct: 98, settledOn: "2026-09-30" });
    await client.close(); client = await connect(dir, "restart-option");
    expect((await scoreboard(client)).recent[0].option).toEqual({ expiry: "2026-09-30", status: "settled", returnOnRiskPct: 98, settledOn: "2026-09-30" });
  } finally { await client.close(); rmSync(dir, { recursive: true, force: true }); }
});
test("public option settlement becomes unavailable after a share-price rebase, rather than reversing its expired payoff", async () => {
  const dir = mkdtempSync(join(tmpdir(), "desk-option-rebase-"));
  let client = await connect(dir, "option");
  try {
    const before = await scoreboard(client);
    expect(before.recent[0].option).toEqual({ expiry: "2026-09-30", status: "settled", returnOnRiskPct: 100, settledOn: "2026-09-30" });
    const file = join(dir, "market-history/aaa.json"), source = JSON.parse(readFileSync(file, "utf8"));
    source.series.TRADES = source.series.TRADES.map((b: any) => ({ ...b, open: b.open / 2, high: b.high / 2, low: b.low / 2, close: b.close / 2 }));
    writeFileSync(file, JSON.stringify(source));
    const after = await scoreboard(client);
    expect(after.recent[0].option).toEqual({ expiry: "2026-09-30", status: "unavailable", note: "Retained underlying closes were revised; unchanged option strikes may use different share units. Expiry settlement is unavailable until the expiry-date units are verified." });
    expect(after.recent[0].ungraded).toBe("Retained underlying closes were revised; unchanged option strikes may use different share units. Expiry settlement is unavailable until the expiry-date units are verified.");
    expect(after.summary.all).toEqual({ ideas: 1, ungraded: 1 });
    const saved = JSON.parse(readFileSync(join(dir, "grades/option.json"), "utf8"));
    expect(saved.optionPriceRevision).toEqual({ date: "2026-09-30", previousClose: 110, revisedClose: 55, detectedAt: "2026-10-01T15:00:00.000Z", reason: "Retained underlying closes were revised; unchanged option strikes may use different share units. Expiry settlement is unavailable until the expiry-date units are verified." });
    await client.close(); client = await connect(dir, "restart-option");
    expect((await scoreboard(client)).recent[0].option).toEqual(after.recent[0].option);
    expect(JSON.parse(readFileSync(join(dir, "ideas.jsonl"), "utf8")).legs).toEqual([{ action: "buy", right: "call", strike: 100, price: 5, priceSource: "quote" }]);
  } finally { await client.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("public open-option grading accepts an ordinary close correction without changing the contract's units", async () => {
  const dir = mkdtempSync(join(tmpdir(), "desk-option-correction-"));
  const client = await connect(dir, "option");
  try {
    const ideaFile = join(dir, "ideas.jsonl"), idea = JSON.parse(readFileSync(ideaFile, "utf8"));
    idea.expiry = "2026-10-16";
    writeFileSync(ideaFile, JSON.stringify(idea) + "\n");
    expect((await scoreboard(client)).recent[0].option).toEqual({ expiry: "2026-10-16", status: "open", underlyingPct: 10 });
    const file = join(dir, "market-history/aaa.json"), source = JSON.parse(readFileSync(file, "utf8"));
    source.series.TRADES[2].close = 109.9;
    writeFileSync(file, JSON.stringify(source));
    expect((await scoreboard(client)).recent[0].option).toEqual({ expiry: "2026-10-16", status: "open", underlyingPct: 9.9 });
    expect(JSON.parse(readFileSync(join(dir, "grades/option.json"), "utf8")).optionPriceRevision).toBeUndefined();
    expect(JSON.parse(readFileSync(ideaFile, "utf8")).legs).toEqual([{ action: "buy", right: "call", strike: 100, price: 5, priceSource: "quote" }]);
  } finally { await client.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("public grading reconciles a stored false unit warning only with matching native-price evidence, then guards a new split", async () => {
  const dir = mkdtempSync(join(tmpdir(), "desk-option-unit-check-"));
  let client = await connect(dir, "option");
  try {
    const ideaFile = join(dir, "ideas.jsonl"), idea = JSON.parse(readFileSync(ideaFile, "utf8"));
    idea.expiry = "2026-10-16"; writeFileSync(ideaFile, JSON.stringify(idea) + "\n");
    await scoreboard(client);
    const file = join(dir, "grades/option.json"), saved = JSON.parse(readFileSync(file, "utf8"));
    saved.optionPriceRevision = { date: "2026-09-30", previousClose: 110.01, revisedClose: 110, detectedAt: "2026-10-01T15:00:00Z", reason: "Synthetic old unit warning" };
    writeFileSync(file, JSON.stringify(saved));
    expect((await scoreboard(client)).recent[0].option).toEqual({ expiry: "2026-10-16", status: "unavailable", note: "Synthetic old unit warning" });
    saved.optionPriceRevision.unitCheck = { symbol: "AAA", date: "2026-09-30", adjustedClose: 110, unadjustedClose: 220, sourceUrl: "https://api.marketdata.app/v1/stocks/candles/D/AAA/?from=2026-09-30&to=2026-09-30&adjustsplits=false&adjustdividends=false", checkedAt: "2026-10-01T15:00:00Z" };
    writeFileSync(file, JSON.stringify(saved));
    expect((await scoreboard(client)).recent[0].option.status).toBe("unavailable");
    saved.optionPriceRevision.unitCheck.unadjustedClose = 110;
    saved.optionPriceRevision.unitCheck.symbol = "BBB"; writeFileSync(file, JSON.stringify(saved));
    expect((await scoreboard(client)).recent[0].option.status).toBe("unavailable");
    saved.optionPriceRevision.unitCheck.symbol = "AAA"; writeFileSync(file, JSON.stringify(saved));
    expect((await scoreboard(client)).recent[0].option).toEqual({ expiry: "2026-10-16", status: "open", underlyingPct: 10 });
    await client.close(); client = await connect(dir, "restart-option");
    expect((await scoreboard(client)).recent[0].option.status).toBe("open");
    const sourceFile = join(dir, "market-history/aaa.json"), source = JSON.parse(readFileSync(sourceFile, "utf8"));
    source.series.TRADES = source.series.TRADES.map((b: any) => ({ ...b, open: b.open / 2, high: b.high / 2, low: b.low / 2, close: b.close / 2 }));
    writeFileSync(sourceFile, JSON.stringify(source));
    expect((await scoreboard(client)).recent[0].option.status).toBe("unavailable");
    expect(JSON.parse(readFileSync(file, "utf8")).optionPriceRevisionHistory[0]).toEqual(saved.optionPriceRevision);
  } finally { await client.close(); rmSync(dir, { recursive: true, force: true }); }
});
