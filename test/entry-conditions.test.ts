import { useScoringConfig } from "./fixtures/scoring-settings";
import { writeCheckPair } from "./fixtures/check-pair";
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as grading from "../src/grade";
const { grade, resolvePendingEntries, summarize } = grading;
import type { Idea } from "../src/store";
import type { Bar } from "../src/data/bars";
import { writeScoringConfig } from "./fixtures/scoring-config";

const stock: Bar[] = [
  { date: "2026-09-21", close: 100, low: 99, high: 101 },
  { date: "2026-09-22", close: 90, low: 89, high: 95 },
  { date: "2026-09-23", close: 120, low: 115, high: 125 },
  { date: "2026-09-24", close: 105, low: 99, high: 111 },
  { date: "2026-09-25", close: 115, low: 114, high: 116 },
];
const bench = stock.map((b) => ({ date: b.date, close: 500 }));
const getBars = (s: string) => s === "SPY" ? bench : stock;
const idea = (over: Partial<Idea> = {}): Idea => ({ id: "proposal", createdAt: "2026-09-21T12:00:00Z", source: "interactive", symbol: "TESTCO", action: "buy", direction: "long", horizonDays: 30, thesis: "Synthetic entry condition", entryMin: 100, entryMax: 110, fillBy: "2026-09-24", entryDate: "2026-09-21", entryPrice: 100, ...over });

test("share band skips ranges below and above it; grades from the first overlapping session", () => {
  expect(grade(idea(), getBars)).toMatchObject({ fill: "filled", fillDate: "2026-09-24", entryPrice: 105, nowPct: 9.5, nowVsBenchPct: 9.5, sessions: 1 });
  expect(grade(idea({ fillBy: "2026-09-23" }), getBars).fill).toBe("not_filled");
  expect(grade(idea({ entryMin: 100, entryMax: 100 }), getBars).fillDate).toBe("2026-09-24");
  const missing = stock.map((b) => b.date === "2026-09-22" ? { date: b.date, close: b.close } : b);
  expect(grade(idea(), (s) => s === "SPY" ? bench : missing).fill).toBe("unknown");
});

test("conditional option reference legs never settle; only the first priced amendment represents the call", () => {
  const proposal = idea({ action: "long_call", model: "synthetic proposal model", pendingEntry: true, expiry: "2026-09-25", legs: [{ action: "buy", right: "call", strike: 100, price: 2 }] });
  const p = grade(proposal, getBars);
  expect(p.pendingEntry).toMatchObject({ condition: "traded", conditionDate: "2026-09-24", fillBy: "2026-09-24" });
  expect(p.pendingEntry?.referenceLegs?.[0]?.price).toBe(2);
  expect(p.pendingEntry?.expiry).toBe("2026-09-25");
  expect(p.fill).toBe("pending");
  expect(p.option).toBeUndefined();
  expect(p.ungraded).toBeUndefined();
  expect(summarize([p]).all.pendingFill).toBe(1);
  expect(summarize([p]).all.options).toBeUndefined();
  const execution = { ...proposal, id: "priced", createdAt: "2026-09-25T12:00:00Z", entryDate: "2026-09-24", entryPrice: 105, pendingEntry: undefined, entryMin: undefined, entryMax: undefined, amends: proposal.id, rootId: proposal.id, model: "synthetic execution model", legs: [{ action: "buy" as const, right: "call" as const, strike: 100, price: 5 }] };
  const g = grade(execution, getBars);
  expect(g.option).toMatchObject({ status: "settled", returnOnRiskPct: 200 });
  const later = grade({ ...execution, id: "later", amends: execution.id, legs: [{ action: "buy", right: "call", strike: 100, price: 2 }] }, getBars);
  const gs = resolvePendingEntries([p, g, later]);
  expect(gs[0]!.pendingEntry?.pricedAmendment).toBe("priced");
  expect(summarize(gs).all.options).toEqual({ settled: 1, open: 0, avgReturnOnRiskPct: 200, winRatePct: 100 });
  expect(summarize(gs).all.pendingFill).toBeUndefined();
  expect(summarize(gs).all.linkedCalls).toBe(2);
  expect(summarize(gs).byModel["synthetic execution model"]?.options?.avgReturnOnRiskPct).toBe(200);
  const invalidFirst = grade({ ...execution, priceQuality: "invalid" }, getBars);
  expect(summarize([p, invalidFirst, later]).all.options).toBeUndefined();
  expect(resolvePendingEntries([p, invalidFirst, later])[0]!.pendingEntry?.pricedAmendment).toBe("priced");
  expect(grade(proposal, () => []).pendingEntry?.condition).toBe("unknown");
  expect(grade({ ...proposal, entryMin: undefined, entryMax: 80 }, getBars).pendingEntry?.condition).toBe("not_filled");
  expect(grade({ ...proposal, entryMax: undefined, entryMin: 120 }, getBars).pendingEntry?.conditionDate).toBe("2026-09-23");
});

async function fixture(script: string) {
  const dir = mkdtempSync(join(tmpdir(), "desk-entry-conditions-"));
  try {
    writeScoringConfig(dir);
    const pair = writeCheckPair(dir, ["TESTCO"]);
    const source = join(dir, "sources/data/market-history"); mkdirSync(source, { recursive: true });
    writeFileSync(join(source, "testco.json"), JSON.stringify({ series: { TRADES: stock } }));
    writeFileSync(join(source, "spy.json"), JSON.stringify({ series: { TRADES: bench } }));
    const prelude = `import {logIdea,scoreboard,whatsNew} from './src/tools';import {readIdeas} from './src/store';import {writeFileSync,mkdirSync} from 'node:fs';import {join} from 'node:path';import {createHash} from 'node:crypto';
      const NativeDate=Date;let now='2026-09-21T12:00:00Z';globalThis.Date=class extends NativeDate {constructor(value){super(value===undefined?now:value)}static now(){return NativeDate.parse(now)}};
      const common={...${JSON.stringify(pair)},symbol:'TESTCO',action:'buy',source:'interactive',model:'synthetic model',thesis:'Synthetic entry condition',price:100,fillBy:'2026-09-24'};`;
    const child = Bun.spawn([process.execPath, "-e", prelude + script], { cwd: join(import.meta.dir, ".."), env: { TMPDIR: process.env.TMPDIR!, DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!, DESK_HTTP_STATE_DIR: process.env.DESK_HTTP_STATE_DIR!, PATH: process.env.PATH!, DESK_DATA_DIR: dir, OML_DIR: join(dir, "sources"), DESK_IBKR_CLIENT_ID: "95", IBKR_TWS_HOST: "127.0.0.1", IBKR_TWS_PORT: "1" }, stdout: "pipe", stderr: "pipe" });
    const out = await new Response(child.stdout).text(), err = await new Response(child.stderr).text();
    expect(await child.exited, err).toBe(0); return JSON.parse(out);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

test("log_idea accepts share bands through the public handler and rejects an inverted band", async () => {
  const result = await fixture(`const log=logIdea({...common,entryMin:100,entryMax:110});let inverted=false;
    try{logIdea({...common,entryMin:110,entryMax:100})}catch{inverted=true}
    const s=await scoreboard({});now='2026-09-22T22:00:00Z';
    const cache=join(process.env.DESK_DATA_DIR,'cache/md');mkdirSync(cache,{recursive:true});
    const url='https://api.marketdata.app/v1/stocks/quotes/TESTCO/?mode=cached';
    writeFileSync(join(cache,createHash('sha1').update(url).digest('hex')+'.json'),JSON.stringify({at:Date.now(),body:{s:'ok',last:[94],bid:[93],ask:[95],updated:[(Date.now()-60000)/1000]}}));
    const handoff=await whatsNew({detail:true,peek:true});const open=handoff.openIdeas.ideas.find(i=>i.id===log.logged);
    console.log(JSON.stringify({logged:!!log.logged,inverted,min:readIdeas()[0].entryMin,max:readIdeas()[0].entryMax,fill:s.recent[0].fill,date:s.recent[0].fillDate,pct:s.recent[0].nowPct,quoteBandStatus:open.entry.status,condition:open.entry.condition,priceBasis:open.priceBasis}));`);
  expect(result).toEqual({ logged: true, inverted: true, min: 100, max: 110, fill: "filled", date: "2026-09-24", pct: 9.5, quoteBandStatus: "pending", condition: "band", priceBasis: "eod_close" });
});

test("log_idea, whats_new and scoreboard retain pending options and the next-session priced amendment", async () => {
  const result = await fixture(`const legs=[{action:'buy',right:'call',strike:100,price:2}];
    const log=logIdea({...common,action:'long_call',legs,expiry:'2026-09-25',entryMin:100,entryMax:110});
    const before=await scoreboard({});const handoff=await whatsNew({detail:true,peek:true,since:'2026-09-24T00:00:00Z'});
    now='2026-09-25T12:00:00Z';const priced=logIdea({...common,action:'long_call',legs:[{...legs[0],price:5}],expiry:'2026-09-25',price:105,amends:log.logged});
    const after=await scoreboard({});const refreshed=await whatsNew({detail:true,peek:true,since:'2026-09-20T00:00:00Z'});const proposal=after.recent.find(g=>g.id===log.logged);
    console.log(JSON.stringify({storedPending:readIdeas()[0].pendingEntry,referencePrice:readIdeas()[0].legs[0].price,pendingCount:before.summary.all.pendingFill,ungradedCount:before.summary.all.ungraded??0,referenceGraded:!!before.recent[0].option,handoffCondition:handoff.ideasLogged[0].pendingEntry.condition,openPending:!!handoff.openIdeas.ideas[0].result.pendingEntry,openEntryStatus:handoff.openIdeas.ideas[0].entry.status,amends:priced.amends===log.logged,repricedBy:proposal.pendingEntry.pricedAmendment===priced.logged,refreshedLink:refreshed.ideasLogged.find(i=>i.id===log.logged).pendingEntry.pricedAmendment===priced.logged,settled:after.summary.all.options.settled,pct:after.summary.all.options.avgReturnOnRiskPct}));`);
  expect(result).toEqual({ storedPending: true, referencePrice: 2, pendingCount: 1, ungradedCount: 0, referenceGraded: false, handoffCondition: "traded", openPending: true, openEntryStatus: "pending", amends: true, repricedBy: true, refreshedLink: true, settled: 1, pct: 200 });
});

useScoringConfig();
