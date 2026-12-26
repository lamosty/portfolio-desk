import "./fixtures/scoring-config";
import { resetHttpFixture } from "./fixtures/http-state";
import { beforeEach, expect, test } from "bun:test";
import { unlinkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateRawSync } from "node:zlib";
import { assembleThemes, parseGlobalXHoldings, parseSPDRHoldings, refreshThemes, storedHoldingWeights, type HoldingSource, type ThemeETFConfig } from "../src/data/etf-holdings";

beforeEach(resetHttpFixture);

const csv = readFileSync(join(import.meta.dir, "fixtures/theme-holdings/globalx.csv"), "utf8");
const sheet = readFileSync(join(import.meta.dir, "fixtures/theme-holdings/spdr-sheet.xml"), "utf8");
// Small synthetic ZIP package: exercise compressed XML, shared strings and sparse columns.
function xlsx(xml = sheet): Uint8Array<ArrayBuffer> {
  const local: Buffer[] = [], central: Buffer[] = []; let offset = 0;
  for (const [name, text] of [["xl/worksheets/sheet1.xml", xml], ["xl/sharedStrings.xml", '<sst><si><r><t>Synthetic B &amp; </t></r><r><t>Company</t></r></si></sst>']]) {
    const filename = Buffer.from(name!), raw = Buffer.from(text!), compressed = deflateRawSync(raw);
    const l = Buffer.alloc(30); l.writeUInt32LE(0x04034b50); l.writeUInt16LE(8, 8); l.writeUInt32LE(compressed.length, 18); l.writeUInt32LE(raw.length, 22); l.writeUInt16LE(filename.length, 26);
    const c = Buffer.alloc(46); c.writeUInt32LE(0x02014b50); c.writeUInt16LE(8, 10); c.writeUInt32LE(compressed.length, 20); c.writeUInt32LE(raw.length, 24); c.writeUInt16LE(filename.length, 28); c.writeUInt32LE(offset, 42);
    local.push(l, filename, compressed); central.push(c, filename); offset += l.length + filename.length + compressed.length;
  }
  const directory = Buffer.concat(central), end = Buffer.alloc(22); end.writeUInt32LE(0x06054b50); end.writeUInt16LE(2, 8); end.writeUInt16LE(2, 10); end.writeUInt32LE(directory.length, 12); end.writeUInt32LE(offset, 16);
  return new Uint8Array(Buffer.concat([...local, directory, end]));
}
const mapping: ThemeETFConfig = {
  funds: { SYN: { issuer: "spdr", name: "SPDR Synthetic ETF", url: "https://www.ssga.com/library-content/products/fund-data/etfs/us/holdings-daily-us-en-syn.xlsx" } },
  themes: { synthetic: { label: "Synthetic", funds: ["SYN"], scopeNote: "Fixture basket." } },
  unsupportedThemes: { niche: "No selected source." },
};
const source = (etf: string, symbols: string[]): HoldingSource => ({ etf, symbols, asOf: "2026-09-30", fundName: "Synthetic ETF", issuer: "spdr", sourceUrl: "https://example.test/holdings.xlsx", retrievedAt: "2026-10-01T06:00:00.000Z", sha256: "synthetic-hash", rawFile: "synthetic.xlsx", excluded: {} });
const temporary = () => mkdtempSync(join(tmpdir(), "desk-issuer-themes-"));

test("Global X CSV returns literal equities and dated exclusions, not cash or overseas guesses", () => {
  expect(parseGlobalXHoldings(csv)).toEqual({ asOf: "2026-09-30", fundName: "Global X Synthetic Theme ETF", symbols: ["CASH", "TEST.C", "TSTA", "TSTB", "TSTD", "TSTE"], excluded: { "overseas or non-stock ticker format": 1, "cash, derivative or untickered row": 4 } });
});
test("Global X rejects HTML, malformed quotes and impossible source dates", () => {
  expect(() => parseGlobalXHoldings("<html>Access denied</html>")).toThrow("date missing");
  expect(() => parseGlobalXHoldings(csv.replace("09/30/2026", "02/30/2026"))).toThrow("Invalid holdings date");
  expect(() => parseGlobalXHoldings(csv + '1,TSTC,"unterminated')).toThrow("Unterminated CSV field");
});
test("SPDR XLSX reads shared strings and sparse addressed columns without shifting tickers", () => {
  expect(parseSPDRHoldings(xlsx(), "SYN")).toEqual({ asOf: "2026-09-30", fundName: "SPDR Synthetic ETF", symbols: ["TSTB", "TSTC"], excluded: { "cash, derivative or untickered row": 1 } });
});
test("stored SPDR weights retain sparse columns and shared names for earnings selection", () => {
  expect(storedHoldingWeights(xlsx(), "spdr")).toEqual([
    { symbol: "TSTB", name: "Synthetic B & Company", weightPct: 0.6 },
    { symbol: "TSTC", name: "Synthetic C Corp", weightPct: 0.4 },
  ]);
});
test("SPDR rejects wrong fund, missing dates and non-XLSX denial responses", () => {
  expect(() => parseSPDRHoldings(xlsx(), "OTHER")).toThrow("ticker mismatch");
  expect(() => parseSPDRHoldings(xlsx(sheet.replace("As of 30-Sep-2026", "unknown")), "SYN")).toThrow("date missing");
  expect(() => parseSPDRHoldings(Buffer.from("<html>Access denied</html>"), "SYN")).toThrow();
});
test("ETF unions deduplicate members and preserve each dated source and unsupported theme", () => {
  const m: ThemeETFConfig = { ...mapping, themes: { synthetic: { label: "Synthetic", funds: ["SYN", "SYNB"] } } };
  const u = assembleThemes(m, [source("SYN", ["TSTA", "TSTB"]), { ...source("SYNB", ["TSTB", "TSTC"]), asOf: "2026-09-29" }], "2026-10-01T06:00:00.000Z");
  expect(u.universes).toEqual({ synthetic: ["TSTA", "TSTB", "TSTC"] });
  expect(u.universeMeta.synthetic!.sources.map(({ etf, asOf, sourceUrl }) => ({ etf, asOf, sourceUrl }))).toEqual([
    { etf: "SYN", asOf: "2026-09-30", sourceUrl: "https://example.test/holdings.xlsx" }, { etf: "SYNB", asOf: "2026-09-29", sourceUrl: "https://example.test/holdings.xlsx" },
  ]);
  expect(u.unsupportedThemes).toEqual({ niche: "No selected source." });
  expect(() => assembleThemes(m, [source("SYN", ["TSTA"])], "2026-10-01")).toThrow("Holdings missing for SYNB");
});
test("refresh writes only the fallback, retains original files and leaves private override byte-identical", async () => {
  const dir = temporary();
  try {
    mkdirSync(join(dir, "sources")); const privateFile = join(dir, "sources/universes.json");
    writeFileSync(privateFile, '{"universes":{"private":["PRIVATE"]}}\n');
    const u = await refreshThemes(mapping, dir, (async () => new Response(xlsx())), async () => {});
    expect(u.universes).toEqual({ synthetic: ["TSTB", "TSTC"] });
    expect(u.sources[0]!.sourceUrl).toBe("https://www.ssga.com/library-content/products/fund-data/etfs/us/holdings-daily-us-en-syn.xlsx");
    expect(readFileSync(u.sources[0]!.rawFile)).toEqual(Buffer.from(xlsx()));
    expect(u.sources[0]!.sha256.length).toBe(64);
    expect(JSON.parse(readFileSync(join(dir, "sources/issuer-universes.json"), "utf8")).universes).toEqual({ synthetic: ["TSTB", "TSTC"] });
    expect(readFileSync(privateFile, "utf8")).toBe('{"universes":{"private":["PRIVATE"]}}\n');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
test("Global X refresh follows only its own dated fund CSV and records its actual download URL", async () => {
  const dir = temporary(), calls: string[] = [], pauses: number[] = [];
  const url = "https://assets.globalxetfs.com/funds/holdings/syn_full-holdings_20260930.csv";
  const m: ThemeETFConfig = { ...mapping, funds: { SYN: { issuer: "globalx", name: "Synthetic ETF", url: "https://www.globalxetfs.com/funds/syn/" } } };
  try {
    const result = await refreshThemes(m, dir, (async (input: string | URL | Request) => {
      calls.push(String(input)); return new Response(calls.length === 1 ? `<a href="${url}">Download</a><a href="https://unreviewed.test/file.csv">Ignore</a>` : csv);
    }), async (ms) => { pauses.push(ms); });
    expect(calls).toEqual(["https://www.globalxetfs.com/funds/syn/", url]); expect(pauses).toEqual([1000, 1000]);
    expect(result.sources[0]!.asOf).toBe("2026-09-30"); expect(result.sources[0]!.sourceUrl).toBe(url);
    expect(result.universes).toEqual({ synthetic: ["CASH", "TEST.C", "TSTA", "TSTB", "TSTD", "TSTE"] });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
test("a failed refresh preserves the last complete basket instead of publishing partial memberships", async () => {
  const dir = temporary();
  try {
    mkdirSync(join(dir, "sources")); const file = join(dir, "sources/issuer-universes.json"); writeFileSync(file, "previous complete basket\n");
    await expect(refreshThemes(mapping, dir, (async () => new Response("Denied", { status: 403 })), async () => {})).rejects.toThrow("HTTP 403");
    expect(readFileSync(file, "utf8")).toBe("previous complete basket\n");
    let pausedCalls = 0;
    await expect(refreshThemes(mapping, dir, async () => { pausedCalls++; return new Response(xlsx()); }, async () => {})).rejects.toThrow("refused earlier in this run");
    expect(pausedCalls).toBe(0);
    // The partial-basket and malformed-file cases are independent provider scenarios.
    resetHttpFixture();
    const two: ThemeETFConfig = { ...mapping, funds: { ...mapping.funds, SYNB: { issuer: "spdr", name: "Second synthetic ETF", url: "https://www.ssga.com/library-content/products/fund-data/etfs/us/holdings-daily-us-en-synb.xlsx" } }, themes: { synthetic: { label: "Synthetic", funds: ["SYN", "SYNB"] } } };
    let calls = 0;
    await expect(refreshThemes(two, dir, async () => ++calls === 1 ? new Response(xlsx()) : new Response("Denied", { status: 403 }), async () => {})).rejects.toThrow("HTTP 403");
    expect(calls).toBe(2);
    expect(readFileSync(file, "utf8")).toBe("previous complete basket\n");
    resetHttpFixture();
    await expect(refreshThemes(mapping, dir, (async () => new Response("<html>Denied</html>")), async () => {})).rejects.toThrow();
    expect(readFileSync(file, "utf8")).toBe("previous complete basket\n");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
test("public loader uses generated baskets only when the configured private file is absent", () => {
  const dir = temporary(), root = join(import.meta.dir, "..");
  const run = () => {
    const r = Bun.spawnSync({ cmd: ["bun", "-e", "import {loadThemes} from './src/calc/themes'; console.log(JSON.stringify(loadThemes()))"], cwd: root, env: { ...process.env, DESK_DATA_DIR: dir } });
    if (r.exitCode !== 0) throw new Error(r.stderr.toString());
    return JSON.parse(r.stdout.toString());
  };
  try {
    mkdirSync(join(dir, "sources"));
    writeFileSync(join(dir, "desk.config.json"), JSON.stringify({ universesFile: "custom.json", benchmark: "SYNBENCH" }));
    const u = assembleThemes(mapping, [source("SYN", ["TSTA"])], "2026-10-01T06:00:00.000Z");
    writeFileSync(join(dir, "sources/issuer-universes.json"), JSON.stringify(u));
    expect(run().universes).toEqual({ synthetic: ["TSTA"] });
    writeFileSync(join(dir, "custom.json"), JSON.stringify({ universes: { overridden: ["TSTB"] } }));
    expect(run()).toEqual({ universes: { overridden: ["TSTB"] } });
    expect(existsSync(join(dir, "sources/universes.json"))).toBe(false);
    writeFileSync(join(dir, "custom.json"), "malformed private override");
    expect(run).toThrow(); // A broken override must not silently fall back to another basket.
    unlinkSync(join(dir, "custom.json")); unlinkSync(join(dir, "sources/issuer-universes.json"));
    expect(run()).toEqual({ universes: {} });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("theme view exposes issuer dates, scope notes and uncovered themes to the agent", () => {
  const dir = temporary();
  try {
    mkdirSync(join(dir, "sources"));
    writeFileSync(join(dir, "desk.config.json"), JSON.stringify({ benchmark: "SYNBENCH" }));
    writeFileSync(join(dir, "sources/issuer-universes.json"), JSON.stringify(assembleThemes(mapping, [source("SYN", ["TSTA"])], "2026-10-01T06:00:00.000Z")));
    const r = Bun.spawnSync({ cmd: ["bun", "-e", "import {themeView,themePresentation} from './src/calc/themes';const v=themeView();console.log(JSON.stringify({...v,...themePresentation(v)}))"], cwd: join(import.meta.dir, ".."), env: { ...process.env, DESK_DATA_DIR: dir } });
    expect(r.exitCode).toBe(0);
    const v = JSON.parse(r.stdout.toString());
    expect(v.membership.unsupportedThemes).toEqual({ niche: "No selected source." });
    expect(v.themes[0].membershipSources[0]).toMatchObject({ etf: "SYN", asOf: "2026-09-30", sourceUrl: "https://example.test/holdings.xlsx" });
    expect(v.themes[0].scopeNote).toBe("Fixture basket.");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
