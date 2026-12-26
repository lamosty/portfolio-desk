import { tmpdir } from "node:os";
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CDS_RATE, CDS_RECOVERY, cdsAccrual, cdsAnnuity, cdsMaturity, cdsNetPoints, cdsReadings, cdsSpread, cdsView, newYorkDay, creditSwapLine, type CdsName, type CdsReading, type CdsRow, type CdsWatch } from "../src/calc/cds";
import { CDS_OFF, cachedCdsRows, cdsWatch, parseCdsCsv, readCdsView, refreshCds } from "../src/data/dtcc-cds";
import { withCachedData } from "../src/data/access";
import { withPoliteHttp } from "../src/data/polite-http";

const names: CdsName[] = [{ key: "ficx", name: "Fictional Cloud", match: /^FICTIONAL CLOUD CORP/i }, { key: "ficy", name: "Sample Data", match: /^SAMPLE DATA HOLDINGS INC/i }];
const watch: CdsWatch = { names, label: "Sample credit watch", about: "the credit of sample issuers", alertAboveBp: 400 };
const off: CdsWatch = { ...watch, names: [] };
// Scratch cleanup may remove the parent between runs, so create it on each use.
const root = () => (mkdirSync(join(tmpdir(), "desk-cds-build"), { recursive: true }), mkdtempSync(join(tmpdir(), "desk-cds-build/cds-")));
const execution = "2030-11-20", maturity = cdsMaturity(execution);
function row(over: Partial<CdsRow> = {}): CdsRow {
  return { key: "ficx", id: "1", originalId: "", action: "NEWT", executedAt: `${execution}T15:00:00Z`, maturity,
    fisn: "NA/CDS Corp SN Sr 5Y", notional: "1,000,000", coupon: "0.01", upfrontType: "UFRO", upfrontAmount: "100000", ...over };
}
function priced(id: string, spread: number, coupon = 0.01): CdsRow {
  return row({ id, coupon: String(coupon), upfrontAmount: String((cdsNetPoints(execution, maturity, coupon, spread) + coupon * cdsAccrual(execution).days / 360) * 1_000_000) });
}
function save(dir: string, date: string, data: unknown) {
  mkdirSync(join(dir, "cache/dtcc-cds"), { recursive: true });
  writeFileSync(join(dir, `cache/dtcc-cds/${date}.json`), JSON.stringify(data));
}
const reading = (date: string, spreadBp: number, mat = maturity): CdsReading => ({ key: "ficx", date, spreadBp, trades: 2, maturity: mat, coupon: 0.01 });

test("five-year standard maturity rolls on March and September 20", () => {
  expect(["2030-03-19", "2030-03-20", "2030-09-19", "2030-09-20"].map(cdsMaturity)).toEqual(["2034-12-20", "2035-06-20", "2035-06-20", "2035-12-20"]);
});
test("weekend accrual start moves to Monday and counts through step-in inclusively", () => {
  expect(cdsAccrual("2027-03-25")).toEqual({ start: "2027-03-22", stepIn: "2027-03-26", days: 5 });
  expect(cdsAccrual("2027-03-19").start).toBe("2026-12-21");
});
test("flat hazard forward price round trips to within half a basis point", () => {
  for (const coupon of [0.01, 0.05]) for (const spread of [0.075, 0.12, 0.20]) {
    const result = cdsSpread(execution, maturity, coupon, cdsNetPoints(execution, maturity, coupon, spread));
    expect("spread" in result && Math.abs(result.spread - spread) * 10_000 < 0.5).toBe(true);
  }
});
test("the first annuity period excludes the accrued coupon already removed from points", () => {
  const spread = 0.04, discount = Math.exp(-(CDS_RATE + spread / (1 - CDS_RECOVERY)) * 30 / 365);
  expect(cdsAnnuity(execution, "2030-12-20", spread)).toBeCloseTo(29 / 360 * discount, 12);
});
test("ambiguous payment direction at or below half a point gives no reading", () => {
  for (const net of [-0.01, 0, 0.005]) expect(cdsSpread(execution, maturity, 0.01, net)).toHaveProperty("unavailable");
  expect(cdsReadings([row({ upfrontAmount: "5000" })])).toEqual([]);
});
test("errors cancel, corrections replace across files, duplicate ids count once and lifecycle rows are ignored", () => {
  const dir = root();
  save(dir, execution, { rows: [priced("a", 0.04), priced("b", 0.05), priced("c", 0.06)] });
  const correction = { ...priced("replacement", 0.08), action: "CORR", originalId: "a" };
  save(dir, "2030-11-22", { rows: [row({ id: "error", action: "EROR", originalId: "b" }), correction, correction, row({ id: "mod", action: "MODI" })] });
  const result = cdsReadings(cachedCdsRows(dir).rows);
  expect(result).toHaveLength(1); expect(result[0]!.trades).toBe(2); expect(result[0]!.spreadBp).toBe(700);
  expect(result[0]!.date).toBe(execution);
});
test("capped and small notional, wrong FISN or maturity, coupon and payment type cannot price", () => {
  const bad = [row({ notional: "5,000,000+" }), row({ notional: "249999" }), row({ fisn: "NA/CDS Index" }), row({ maturity: "2034-12-20" }), row({ coupon: "0.02" }), row({ upfrontType: "OTHER" }), row({ upfrontAmount: "0" })];
  expect(cdsReadings(bad.map((r, i) => ({ ...r, id: String(i) })))).toEqual([]);
  expect(cdsReadings([priced("valid", 0.04)])[0]!.trades).toBe(1);
});
test("execution belongs to its New York day even at UTC midnight", () => {
  expect(newYorkDay("2030-11-21T01:00:00")).toBe(execution);
  expect(cdsReadings([row({ executedAt: "2030-11-21T01:00:00Z" })])[0]!.date).toBe(execution);
});
const headers = ["Dissemination Identifier", "Original Dissemination Identifier", "Action type", "Execution Timestamp", "Expiration Date", "UPI FISN", "UPI Underlier Name", "Underlying Asset Name", "Notional amount-Leg 1", "Fixed rate-Leg 1", "Other payment type", "Other payment amount"];
test("CSV matches the asset fallback, reads named headers and quoted amounts, and keeps lifecycle rows", () => {
  const cells = ["abc", "prior", "CORR", `${execution}T15:00:00Z`, maturity, "NA/CDS Corp SN Sr", "A note description", "FICTIONAL CLOUD CORP", '"3,000,000"', "0.05", "UFRO", "600000"];
  const result = parseCdsCsv(`${headers.join(",")}\n${cells.join(",")}\n`, names);
  expect(result).toEqual([row({ id: "abc", originalId: "prior", action: "CORR", notional: "3,000,000", coupon: "0.05", upfrontAmount: "600000", fisn: "NA/CDS Corp SN Sr" })]);
  expect(parseCdsCsv(`${headers.join(",")}\n${cells.map((s, i) => i === 7 ? "UNRELATED ENTITY" : s).join(",")}\n`, names)).toEqual([]);
});
test("any missing needed header refuses the file", () => {
  for (let i = 0; i < headers.length; i++) expect(() => parseCdsCsv(headers.filter((_, j) => j !== i).join(","), names)).toThrow("missing a required column");
});
test("daily median converts each trade with its own coupon and counts only readable trades", () => {
  const result = cdsReadings([priced("one", 0.08, 0.01), priced("five", 0.10, 0.05), row({ id: "ambiguous", upfrontAmount: "1000" })]);
  expect(result[0]).toMatchObject({ trades: 2, spreadBp: 900, coupon: [0.01, 0.05] });
  expect(cdsReadings([priced("only", 0.08)])[0]!.coupon).toBe(0.01);
});
test("20-day comparison takes the newest reading 26 to 35 days back and discloses a roll", () => {
  const view = cdsView([reading("2030-10-15", 100), reading("2030-10-25", 200, "2035-06-20"), reading("2030-11-01", 300), reading(execution, 400)], names, execution, execution);
  expect("names" in view && view.names[0]).toMatchObject({ change20d: { bp: 200, fromBp: 200, fromDate: "2030-10-25", acrossRoll: true } });
  const absent = cdsView([reading("2030-10-15", 100), reading("2030-11-01", 300), reading(execution, 400)], names, execution, execution);
  expect("names" in absent && absent.names[0]).toHaveProperty("change20d", null);
});
test("cache view is safe when missing or unreadable and labels trades older than seven days", () => {
  const dir = root();
  expect(readCdsView(dir, execution, watch)).toHaveProperty("unavailable");
  save(dir, execution, { rows: [priced("one", 0.04)] });
  expect(readCdsView(dir, "2030-11-28", watch)).toHaveProperty("line", expect.stringContaining("no trade since 20 Nov"));
  expect(readCdsView(dir, "2030-11-28", watch)).toHaveProperty("label", "Context, not a trigger: the credit of sample issuers, beside the high-yield bond spread.");
  expect(readCdsView(dir, "2030-11-28", off)).toEqual({ unavailable: CDS_OFF });
  save(dir, "2030-11-21", { rows: [{}] });
  expect(readCdsView(dir, execution, watch)).toHaveProperty("unavailable");
});
test("the first configured name's line holds its state in the band, re-arms below it and rejects stale readings", () => {
  const prior = { version: 1 as const, lines: { "ficx-cds": { crossed: true, told: "earlier" } } };
  const view = (value: number) => cdsView([reading(execution, value)], names, execution, execution);
  const state = (value: number, asOf: string, p: typeof prior | { version: 1; lines: {} }, w = watch) => creditSwapLine(view(value), asOf, p, w)!.state;
  expect(state(401, execution, { version: 1, lines: {} })).toBe("crossed");
  expect(state(400, execution, { version: 1, lines: {} })).toBe("quiet");
  expect(state(390, execution, prior)).toBe("crossed");
  expect(state(380, execution, prior)).toBe("quiet");
  expect(state(375, execution, prior)).toBe("quiet");
  expect(state(410, "2030-11-28", prior)).toBe("unavailable");
  // The threshold and its 20-point band follow the config.
  expect(state(360, execution, { version: 1, lines: {} }, { ...watch, alertAboveBp: 350 })).toBe("crossed");
  expect(state(335, execution, { version: 1, lines: { "ficx-cds": { crossed: true } } }, { ...watch, alertAboveBp: 350 })).toBe("crossed");
  const line = creditSwapLine(view(401), execution, { version: 1, lines: {} }, watch)!;
  expect(line.id).toBe("ficx-cds");
  expect(line.text).toStartWith("Sample credit watch: Fictional Cloud's five-year credit swap is 401 basis points");
  expect(line.text).toContain(", above 400; no comparison from 20 trading days ago. Sample Data: no qualifying trade reading. Judge it");
  expect(creditSwapLine(view(401), execution, { version: 1, lines: {} }, off)).toBeUndefined();
});
test("with no configured names the watch is off: no DTCC request and a plain reason", async () => {
  // An empty settings object, not undefined: undefined takes the default parameter, which reads
  // the installation's own desk.config.json and its configured names.
  expect(cdsWatch({})).toMatchObject({ names: [], alertAboveBp: 400 });
  const a = { key: "sample", name: "First", match: "^FIRST" };
  expect(() => cdsWatch({ names: [a, { ...a, name: "Another", match: "^ANOTHER" }] })).toThrow("unique");
  expect(cdsWatch({ names: [{ key: "ficx", name: "Fictional Cloud", match: "^FICTIONAL CLOUD" }] }).names[0]!.match.test("fictional cloud corp")).toBe(true);
  expect(() => cdsWatch({ names: [{ key: "Bad Key", name: "X", match: "^X" }] })).toThrow("creditSwaps.names");
  const original = globalThis.fetch; let calls = 0;
  globalThis.fetch = (async () => { calls++; return new Response("", { status: 404 }); }) as unknown as typeof fetch;
  try {
    expect(await refreshCds(root(), "2030-11-20T15:00:00Z", AbortSignal.timeout(10_000), off)).toEqual({ unavailable: CDS_OFF });
    expect(calls).toBe(0);
  } finally { globalThis.fetch = original; }
});
test("refresh caches old 404s once, retries recent ones and never fetches today or weekends", async () => {
  const dir = root(), calls: string[] = [], original = globalThis.fetch;
  globalThis.fetch = (async input => { calls.push(String(input)); return new Response("", { status: 404 }); }) as typeof fetch;
  try {
    let clock = Date.now();
    const opts = { stateDir: join(dir, "http"), now: () => clock, sleep: async (ms: number) => { clock += ms; } };
    await withPoliteHttp(opts, () => refreshCds(dir, "2030-11-20T15:00:00Z", AbortSignal.timeout(10_000), watch));
    const first = calls.splice(0);
    expect(first.length).toBeGreaterThan(25);
    expect(first.some(c => c.includes("2030_11_20"))).toBe(false);
    expect(first.every(c => ![0, 6].includes(new Date(`${c.match(/(\d{4}_\d{2}_\d{2})/)![1]!.replaceAll("_", "-")}T00:00:00Z`).getUTCDay()))).toBe(true);
    expect(JSON.parse(readFileSync(join(dir, "cache/dtcc-cds/2030-11-15.json"), "utf8"))).toEqual({ missing: true });
    await withPoliteHttp(opts, () => refreshCds(dir, "2030-11-20T15:00:00Z", AbortSignal.timeout(10_000), watch));
    expect(calls.map(c => c.match(/(\d{4}_\d{2}_\d{2})/)![1])).toEqual(["2030_11_18", "2030_11_19"]);
    calls.length = 0;
    await expect(withCachedData(() => refreshCds(dir, "2030-11-20T15:00:00Z", AbortSignal.timeout(10_000), watch))).rejects.toThrow("page reads do not refresh");
    expect(calls).toHaveLength(0);
  } finally { globalThis.fetch = original; }
});
test("macro exposes its saved credit view without a DTCC request, including a missing cache", () => {
  const dir = root(), date = "2020-11-20", mat = cdsMaturity(date);
  save(dir, date, { rows: [row({ executedAt: `${date}T15:00:00Z`, maturity: mat,
    upfrontAmount: String((cdsNetPoints(date, mat, 0.01, 0.04) + 0.01 * cdsAccrual(date).days / 360) * 1_000_000) })] });
  const script = `import {macro} from './src/tools/market';import {withPoliteHttp} from './src/data/polite-http';
    let calls=0, clock=Date.now();globalThis.fetch=async(u)=>{if(String(u).includes('dtcc.com'))calls++;return new Response('',{status:404});};
    const result=await withPoliteHttp({stateDir:process.env.DESK_DATA_DIR+'/http',now:()=>clock,sleep:async ms=>{clock+=ms;}},()=>macro({},100));
    console.log(JSON.stringify({credit:result.aiCreditSwaps,calls}));process.exit(0);`;
  const probe = (data: string) => {
    const p = Bun.spawnSync({ cmd: ["bun", "-e", script], cwd: join(import.meta.dir, ".."), env: { ...process.env, DESK_DATA_DIR: data, OML_DIR: join(data, "absent"), FRED_API_KEY: "synthetic-test-key" } });
    expect(p.exitCode).toBe(0); return JSON.parse(p.stdout.toString());
  };
  const configured = (data: string) => (writeFileSync(join(data, "desk.config.json"), JSON.stringify({ creditSwaps: { names: [{ key: "ficx", name: "Fictional Cloud", match: "^FICTIONAL CLOUD CORP" }] } })), data);
  const saved = probe(configured(dir));
  expect(saved.calls).toBe(0); expect(saved.credit.names[0]).toMatchObject({ spreadBp: 400, date, trades: 1, name: "Fictional Cloud" });
  expect(probe(configured(root()))).toMatchObject({ calls: 0, credit: { unavailable: "Saved DTCC credit data is missing or unreadable." } });
  expect(probe(root())).toEqual({ calls: 0, credit: { unavailable: CDS_OFF } });
});

test("a missing or non-string issuer key cannot enable DTCC through RegExp string coercion", () => {
  for (const key of [undefined, null, 123, ["issuer"], true]) {
    const input = JSON.parse(JSON.stringify({ names: [{ key, name: "Synthetic", match: "^SYNTHETIC$" }] }));
    expect(() => cdsWatch(input)).toThrow("creditSwaps.names");
  }
  expect(() => cdsWatch({ names: [{ key: "syn", name: "Synthetic", match: "   " }] })).toThrow("creditSwaps.names");
  expect(() => cdsWatch(JSON.parse('{"names":"issuer"}'))).toThrow("creditSwaps.names");
});
