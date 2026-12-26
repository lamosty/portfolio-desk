import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { formatPositioningLine } from "../src/data/positioning-line";

const LABEL = "Assumed positioning, no tested edge.";
const MISSING_CHAIN = "No stored options chain; withOptions=true fetches one for 1 credit.";

// Invented data only: a synthetic account, chain and collector file in a temporary desk directory.
function fixture(write: (dir: string) => void, code: string, pre = "") {
  const dir = mkdtempSync(join(tmpdir(), "positioning-line-test-"));
  try {
    writeFileSync(join(dir, "desk.config.json"), JSON.stringify({ ibkr: { account: "SYNTHETIC" } }));
    mkdirSync(join(dir, "account-readings"), { recursive: true });
    const fetchedAt = "2026-11-14T14:00:00.000Z";
    writeFileSync(join(dir, "account-readings", `${fetchedAt.replaceAll(":", "-")}.json`), JSON.stringify({ account: "SYNTHETIC", fetchedAt, accounts: 1,
      baseCurrency: "USD", netLiquidation: 1000, totalCash: 500, fx: {}, fills: [], positions: [
        { symbol: "SYNSTK", secType: "STK", currency: "USD", quantity: 10, marketPrice: 100, marketValue: 1000, avgCost: 90, unrealizedPnl: 0 },
        { symbol: "SYNOPT 261218C00050000", secType: "OPT", currency: "USD", quantity: 1, marketPrice: 2, marketValue: 200, avgCost: 1, unrealizedPnl: 0,
          option: { underlying: "SYNOPT", right: "C", strike: 50, expiry: "20261218", multiplier: 100 } },
      ] }));
    write(dir);
    const setup = `const NativeDate=Date; const now=NativeDate.parse("2026-11-14T15:00:00Z");
      globalThis.Date=new Proxy(NativeDate,{construct:(t,a)=>Reflect.construct(t,a.length?a:[now]),get:(t,k)=>k==="now"?()=>now:Reflect.get(t,k)});
      let fetches=0; globalThis.fetch=async()=>{fetches++; throw new Error("Synthetic network forbidden")};${pre}
      const {heldPositioning}=await import("./src/data/positioning-line");`;
    const p = Bun.spawnSync(["bun", "-e", setup + code], { cwd: join(import.meta.dir, ".."), env: { ...process.env, DESK_DATA_DIR: dir, OML_DIR: join(dir, "empty") }, stdout: "pipe", stderr: "pipe" });
    if (p.exitCode) throw new Error(p.stderr.toString());
    return JSON.parse(p.stdout.toString());
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

const contract = (strike: number, side: "call" | "put", openInterest: number, gamma: number) => ({
  id: `SYNSTK261120${side === "call" ? "C" : "P"}00${strike}000`, expiration: "2026-11-20", side, strike, openInterest, gamma, iv: .5, updated: "2026-11-13T21:00:00Z" });
const flag = (side: "call" | "put", strike: number, expiry: string, volume: number, openInterest: number, mid: number) =>
  ({ side, strike, expiry, volume, openInterest, mid, optionSymbol: `SYNSTK-${side}-${strike}-${expiry}` });
const sweep = (date: string, symbol: string, flags: unknown[]) =>
  JSON.stringify({ type: "sweep", runId: "r", at: `${date}T21:10:00Z`, date, symbol, ruleVersion: 1, flags, control: !flags.length, controlContracts: [] });

function stored(dir: string) {
  mkdirSync(join(dir, "cache/positioning/SYNSTK"), { recursive: true });
  // Call wall 110 (gross 200k vs 10k), put wall 90 (600k vs 5k); net 210k − 605k is short gamma.
  writeFileSync(join(dir, "cache/positioning/SYNSTK/2026-11-13.json"), JSON.stringify({ asOf: "2026-11-13T21:05:00Z", underlyingPrice: 100, source: "MarketData cached provider chain",
    contracts: [contract(90, "call", 100, .01), contract(90, "put", 3000, .02), contract(110, "call", 1000, .02), contract(110, "put", 50, .01)] }));
  mkdirSync(join(dir, "flow"), { recursive: true });
  // An older file with flags for SYNOPT proves only the newest file is read.
  writeFileSync(join(dir, "flow/2026-11-12.jsonl"), sweep("2026-11-12", "SYNOPT", [flag("call", 80, "2026-11-20", 5000, 10, 1)]) + "\n");
  writeFileSync(join(dir, "flow/2026-11-13.jsonl"), [
    JSON.stringify({ type: "run", runId: "r", at: "2026-11-13T21:05:00Z", date: "2026-11-13", ruleVersion: 1, creditCap: 10, names: [], calendarCoverage: null }),
    sweep("2026-11-13", "SYNSTK", [flag("put", 80, "2026-11-20", 1000, 10, 1), flag("put", 75, "2026-11-27", 990, 5, .5), flag("call", 130, "2026-11-20", 300, 20, .2)]),
    sweep("2026-11-13", "SYNOPT", []),
  ].join("\n") + "\n");
}

test("held stock and held option underlying get one dated line; a name not held gets none; nothing fetched", () => {
  const r = fixture(stored, `console.log(JSON.stringify({stock:await heldPositioning("synstk"), option:await heldPositioning("SYNOPT"), none:await heldPositioning("SYNNOT") ?? null, fetches}));`);
  expect(r.stock).toBe(`${LABEL} Options Nov 13: call wall 110, put wall 90; dealers assumed short gamma, so hedging adds to moves. `
    + "Flow Nov 13: 3 flagged prints, largest put 80 expiring Nov 20, volume 1,000 vs open interest 10 ($100k); matching put sizes 1,000 and 990 look like a roll.");
  expect(r.stock.length).toBeLessThanOrEqual(300);
  expect(r.option).toBe(`${LABEL} ${MISSING_CHAIN} Flow Nov 13: no flagged prints.`);
  expect(r.none).toBeNull();
  expect(r.fetches).toBe(0);
});

test("a held name with nothing stored says what is missing and fetches nothing", () => {
  const r = fixture(() => {}, `console.log(JSON.stringify({line:await heldPositioning("SYNSTK"), fetches}));`);
  expect(r.line).toBe(`${LABEL} ${MISSING_CHAIN} No flow file yet.`);
  expect(r.fetches).toBe(0);
});

test("flow summary: one print, no roll on unequal sizes, not swept, and long lines shed detail before a cut", () => {
  const view = { asOf: "2026-11-13T21:00:00Z", snapshotAsOf: "2026-11-13T21:05:00Z", netDealerGammaPer1Pct: 5, callWall: { strikes: [120] }, putWall: null };
  const one = formatPositioningLine(view, { date: "2026-11-13", sweep: { flags: [flag("call", 120, "2026-11-20", 400, 2, 2)] } as any });
  expect(one).toBe(`${LABEL} Options Nov 13: call wall 120, put wall unknown; dealers assumed long gamma, so hedging damps moves. Flow Nov 13: 1 flagged print: call 120 expiring Nov 20, volume 400 vs open interest 2 ($80k).`);
  const unequal = formatPositioningLine(view, { date: "2026-11-13", sweep: { flags: [flag("put", 80, "2026-11-20", 1000, 1, 1), flag("put", 70, "2026-11-20", 900, 1, 1)] } as any });
  expect(unequal).not.toContain("roll");
  expect(formatPositioningLine(undefined, { date: "2026-11-13" })).toBe(`${LABEL} Options chain unreadable. Flow Nov 13: not swept.`);
  const wide = { ...view, callWall: { strikes: [12345.25, 12350.75, 12360] }, putWall: { strikes: [11000.5, 11005.5] }, refreshUnavailable: "x" };
  const big = formatPositioningLine(wide, { date: "2026-11-13", sweep: { flags: [flag("put", 11000.25, "2026-11-20", 123456, 12345, 10), flag("put", 10900.75, "2026-11-27", 123000, 12000, 10)] } as any });
  expect(big.length).toBeLessThanOrEqual(300);
  expect(big).not.toContain("roll");
  expect(big).toContain("call wall 12,345.25/12,350.75,");
});

test("withOptions refreshes only a missing chain or one stored before today's New York date", () => {
  // Now is Sat Nov 14 in New York. The mock records each call's refresh flag; no real provider is touched.
  const pre = `const {mock}=await import("bun:test"); const calls=[]; const stored={SYNSTK:"2026-11-13T21:05:00Z",SYNOPT:"2026-11-14T14:00:00Z"};
    mock.module("./src/data/positioning",()=>({optionPositioning:async(symbol,refresh=false)=>{calls.push([symbol,refresh]);
      const at=globalThis.noChain?undefined:stored[symbol]; return at||refresh?{snapshotAsOf:at??"2026-11-14T15:00:00Z",asOf:at??"2026-11-14T15:00:00Z",netDealerGammaPer1Pct:-1,callWall:{strikes:[110]},putWall:{strikes:[90]}}:{};}}));`;
  const r = fixture(() => {}, `await heldPositioning("SYNSTK",true); await heldPositioning("SYNOPT",true); await heldPositioning("SYNSTK",false);
    globalThis.noChain=true; const line=await heldPositioning("SYNOPT",true); console.log(JSON.stringify({calls,line,fetches}));`, pre);
  expect(r.calls).toEqual([["SYNSTK", false], ["SYNSTK", true], ["SYNOPT", false], ["SYNSTK", false], ["SYNOPT", false], ["SYNOPT", true]]);
  expect(r.line).toContain("Options Nov 14: call wall 110, put wall 90");
  expect(r.fetches).toBe(0);
});
