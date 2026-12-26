import { useScoringConfig } from "./fixtures/scoring-settings";
import { writeScoringConfig } from "./fixtures/scoring-config";
import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { Bar } from "../src/data/bars";
import { grade, summarize } from "../src/grade";
import { actedOn, weekMirror, type Trade } from "../src/mirror";
import { linkIdeas, type Idea } from "../src/store";

const idea = (over: Partial<Idea> = {}): Idea => ({ id: "original", createdAt: "2026-09-01T18:00:00Z", source: "interactive", origin: "desk", symbol: "TESTCO", action: "buy", direction: "long", horizonDays: 30, thesis: "Synthetic thesis", entryDate: "2026-08-31", entryPrice: 100, benchEntry: 500, ...over });
const bar = (date: string, close: number, open = close, low = Math.min(open, close), high = Math.max(open, close)): Bar => ({ date, close, open, low, high, volume: 1 });
const stock = [bar("2026-08-31", 100), bar("2026-09-01", 100), bar("2026-09-02", 100), bar("2026-09-03", 100)];
const bench = [bar("2026-08-31", 500), bar("2026-09-01", 550), bar("2026-09-02", 550), bar("2026-09-03", 550)];
const get = (s: string) => s === "SPY" ? bench : stock;

test("an intraday legacy quote after a benchmark move cannot invent -10% relative return", () => {
  expect(grade(idea(), get)).toMatchObject({ observationDate: "2026-09-02", sessions: 1, nowPct: 0, nowVsBenchPct: 0 });
});

test("a pre-market quote starts at a prospective common close, never yesterday's benchmark", () => {
  const g = grade(idea({ createdAt: "2026-09-01T12:00:00Z", entryPrice: 110 }), get);
  expect(g).toMatchObject({ observationDate: "2026-09-02", entryPrice: 100, nowPct: 0, nowVsBenchPct: 0 });
});

test("an after-hours call uses the following NY session, with no earlier price credited", () => {
  const g = grade(idea({ createdAt: "2026-09-02T01:00:00Z" }), get);
  expect(g.observationDate).toBe("2026-09-02");
  expect(g.nowVsBenchPct).toBe(0);
});

test("a never-filled level stays outside return averages", () => {
  const g = grade(idea({ entryMax: 90, fillBy: "2026-09-03" }), get);
  expect(g.fill).toBe("not_filled");
  expect(g.observationBasis).toBe("first common close on a New York date after logging; conditional entries use the close of the first later session that meets the level");
  expect(summarize([g]).all).toEqual({ ideas: 1, notFilled: 1 });
});

test("a gap through the exit reports the observed opening loss without inventing a stop fill", () => {
  const g = grade(idea({ exitPrice: 90 }), (s) => s === "SPY" ? bench : [...stock.slice(0, 3), bar("2026-09-03", 85, 80)]);
  expect(g.plan?.exitObservation).toEqual({ date: "2026-09-03", levelPct: -10, openPct: -20, gapBeyond: true, note: "Daily-bar evidence only; no executed exit or intraday sequence inferred. Returns remain hold-to-close diagnostics." });
  expect(g.nowPct).toBe(-15);
});

test("declared horizon return is distinct from later hold-to-close diagnostics", () => {
  const g = grade(idea({ horizonDays: 2 }), (s) => s === "SPY" ? [...bench, bar("2026-09-04", 550)] : [...stock.slice(0, 3), bar("2026-09-03", 110), bar("2026-09-04", 120)]);
  expect(g.plan?.horizon).toEqual({ date: "2026-09-03", pct: 10, vsBenchPct: 10 });
  expect(g.nowPct).toBe(20);
});

test("same-day date-only execution, even if actually before logging, is a candidate", () => {
  const i = idea({ origin: "x:@synthetic" });
  const t: Trade = { date: "2026-09-01", underlying: "TESTCO", side: "BUY", assetClass: "STK", realizedBase: 0 };
  expect(actedOn(i, [t], "2026-09-10")).toBe("candidate_match");
  const mirror = weekMirror([t], "2026-08-31", undefined, [i], "2026-09-10");
  expect(mirror.candidateMatches).toBe(1);
  expect("tradedAfterCheck" in mirror).toBe(false);
  expect("tradedBeforeCheck" in mirror).toBe(false);
});

test("independent calls retain returns; explicit amendments preserve original calls", () => {
  const linked = linkIdeas([idea({ model: "old-model" }), idea({ id: "repeat", createdAt: "2026-09-02T18:00:00Z", entryDate: "2026-09-01", thesis: "Updated evidence", model: "new-model" }), idea({ id: "amended", action: "sell", direction: "short", amends: "repeat", model: "new-model" })]);
  expect(linked[0]?.thesis).toBe("Synthetic thesis");
  expect(linked[1]?.amends).toBeUndefined();
  expect(linked[2]?.rootId).toBe("repeat");
  const options = linkIdeas([idea({ action: "long_call", expiry: "2026-10-16", legs: [{ action: "buy", right: "call", strike: 120, price: 2 }] }),
    idea({ id: "repriced", action: "long_call", expiry: "2026-10-16", structure: "Updated size and premium", legs: [{ action: "buy", right: "call", strike: 120, price: 3, quotedAt: "2026-09-02T18:00:00Z" }] })]);
  expect(options[1]?.rootId).toBeUndefined();
  const summary = summarize(linked.map((i) => grade(i, (s) => [...get(s), bar("2026-09-04", s === "SPY" ? 550 : 100)])));
  expect(summary.all.linkedCalls).toBe(1);
  expect(summary.all.now?.n).toBe(2);
  expect(summary.byModel["old-model"]?.now?.n).toBe(1);
  expect(summary.byModel["new-model"]?.now?.n).toBe(1);
  expect(summarize([grade(idea(), get)]).byModel.unknown?.ideas).toBe(1);
});

// A child isolates the real file store/config, so this test never uses the owner's data directory.
test("public file store retains a long-horizon grade after the 400-bar cache rolls off", async () => {
  const dir = mkdtempSync(join(tmpdir(), "desk-grade-test-"));
  try {
    writeScoringConfig(dir);
    const storeUrl = new URL("../src/store.ts", import.meta.url).href;
    const gradeUrl = new URL("../src/grade.ts", import.meta.url).href;
    const script = `import { appendIdea, readIdeas, retainGradeHistory } from ${JSON.stringify(storeUrl)};
      import { grade } from ${JSON.stringify(gradeUrl)};
      const row = (n, close) => ({date: new Date(Date.UTC(2024,0,1+n)).toISOString().slice(0,10), close, open:close, high:close, low:close, volume:1});
      const i = {id:'long', symbol:'TESTCO', action:'buy', direction:'long', source:'interactive', horizonDays:1500, createdAt:'2024-01-01T18:00:00Z', entryDate:'2024-01-01', entryPrice:100, benchEntry:500, thesis:'Synthetic long horizon'};
      appendIdea(i);
      const s = Array.from({length:601}, (_,n)=>row(n, n < 2 ? 100 : 110));
      const b = Array.from({length:601}, (_,n)=>row(n, 500));
      retainGradeHistory(i,s.slice(0,301),b.slice(0,301));
      const h = retainGradeHistory(readIdeas()[0],s.slice(-400),b.slice(-400));
      const g = grade(i, sym=>sym==='SPY'?h.benchmark:h.stock);
      const repeat = appendIdea({...i,id:'repeat',amends:i.id,thesis:'Amended synthetic thesis'});
      console.log(JSON.stringify({sessions:g.sessions,now:g.nowPct,relative:g.nowVsBenchPct,d5:g.checkpoints['5d'],ungraded:g.ungraded??null,records:readIdeas().length,original:readIdeas()[0].thesis,amends:repeat.amends}));`;
    const child = Bun.spawn([process.execPath, "-e", script], { env: { ...process.env, DESK_DATA_DIR: dir }, stdout: "pipe", stderr: "pipe" });
    const output = await new Response(child.stdout).text();
    expect(await child.exited).toBe(0);
    expect(JSON.parse(output)).toEqual({ sessions: 599, now: 10, relative: 10, d5: { pct: 10, vsBenchPct: 10 }, ungraded: null, records: 2, original: "Synthetic long horizon", amends: "long" });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});


test("MCP log_idea keeps model attribution and appends a linked amendment", async () => {
  const dir = mkdtempSync(join(tmpdir(), "desk-model-test-"));
  writeScoringConfig(dir);
  const client = new Client({ name: "model-fixture", version: "1" });
  const transport = new StdioClientTransport({ command: process.execPath, args: ["run", "src/server.ts"], cwd: join(import.meta.dir, ".."),
    env: { TMPDIR: process.env.TMPDIR!, DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!, DESK_HTTP_STATE_DIR: process.env.DESK_HTTP_STATE_DIR!, PATH: process.env.PATH!, DESK_DATA_DIR: dir, OML_DIR: dir }, stderr: "pipe" });
  try {
    await client.connect(transport);
    const call = { symbol: "TESTCO", action: "buy", origin: "x:@fixture", thesis: "Original synthetic evidence", model: "model-one" };
    const first = await client.callTool({ name: "log_idea", arguments: call });
    expect(first.isError).toBeUndefined();
    const id = JSON.parse((first.content as { text: string }[])[0]!.text).logged;
    const second = await client.callTool({ name: "log_idea", arguments: { ...call, model: "model-two", action: "sell", amends: id, thesis: "Changed synthetic evidence" } });
    expect(second.isError).toBeUndefined();
    const invalid = await client.callTool({ name: "log_idea", arguments: { ...call, amends: "missing-id" } });
    expect(invalid.isError).toBe(true);
    const records = readFileSync(join(dir, "ideas.jsonl"), "utf8").trim().split("\n").map((s) => JSON.parse(s));
    expect(records.length).toBe(2);
    expect(records.map((i) => i.model)).toEqual(["model-one", "model-two"]);
    expect(records.map((i) => i.thesis)).toEqual(["Original synthetic evidence", "Changed synthetic evidence"]);
    expect(records[1].amends === records[0].id).toBe(true);
    expect(records[1].rootId === records[0].id).toBe(true);
    expect(records[0].observationBasis).toBe("next_common_close");
  } finally { await client.close(); rmSync(dir, { recursive: true, force: true }); }
});

useScoringConfig();
