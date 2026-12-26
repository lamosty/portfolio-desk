import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { candidateNames, fillResultsBrief, fillResultsBriefs, readResultsConfig, readResultsState, reportForDate, resultsDefaults, runResultsPrep, selectResults, tomorrowNewYork, type ResultsCandidate, type ResultsConfig } from "../src/results-prep";
import { config } from "../src/config";
import { useFictionalCoplora } from "./fixtures/coplora-settings";
import type { Conversation, CoploraClient } from "../src/coplora-client";
import type { LiveSnapshot } from "../src/data/ibkr";
import { emptyAgreementsStore, initAgreements } from "../src/agreements";
import type { BookPlanStep } from "../src/agreement-types";

useFictionalCoplora();
let savedLead: string;
beforeEach(() => { savedLead = config().lead; config().lead = ""; });
afterEach(() => { config().lead = savedLead; });
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
function temporary() { const dir = mkdtempSync(join(tmpdir(), "desk-results-prep-test-")); dirs.push(dir); return join(dir, "results-prep"); }
const date = "2031-04-12";
const lead: Conversation = { host: "test-host", engine: "claude", id: "11111111-1111-4111-8111-111111111111" };
const settings = (cap = 4): ResultsConfig => ({ ...structuredClone(resultsDefaults), lead, cap });
const candidate = (symbol = "SYNTA", holdingWeight: number | null = 2, stepSize = 0): ResultsCandidate => ({ symbol, company: `Synthetic ${symbol}`, date, timing: "after market close", dateSource: "issuer", holdingWeight, stepSize, steps: [] });
const templates = { writer: "Writer {{company}} {{symbol}} {{date}} {{timing}} {{dateSource}} {{weight}} {{plan}} {{writer}} {{lead}} start {{reviewerEngine}} {{reviewerModel}} {{reviewerEffort}} wait {{reviewFile}} save as {{reviewerLabel}} notes {{notesDir}} <<{{reviewBrief}}>>", reviewer: "Review {{company}} {{writer}} owner {{ownerFile}} data {{dataDir}} notes {{notesDir}} write {{reviewFile}}" };
function fakeClient(root: string, fail?: "start" | "send") {
  const starts: Parameters<CoploraClient["start"]>[0][] = [], sends: { conversation: Conversation; text: string }[] = [];
  const reports: { conversation: Conversation; text: string }[] = [];
  const client: Pick<CoploraClient, "start" | "send"> = {
    async start(input) {
      const state = readResultsState(root), pair = Object.values(state.pairs).at(-1)!;
      const role = input.name.startsWith("Results review:") ? "reviewer" : "writer";
      expect(pair[role]?.status).toBe("intent"); // Must be on disk before the external effect.
      expect(lstatSync(join(root, "state.json")).mode & 0o777).toBe(0o600);
      starts.push(input);
      if (fail === "start") throw new Error("Synthetic uncertain start");
      return { host: "test-host", engine: input.engine, id: `${String(starts.length).padStart(8, "0")}-2222-4222-8222-222222222222` };
    },
    async send(target, text) {
      const conversation = target as Conversation; // The fixture lead and helpers are sessions; the chat-lead case has its own test.
      if (conversation.id === lead.id) {
        expect(Object.values(readResultsState(root).pairs).at(-1)!.leadReport?.status).toBe("intent");
        reports.push({ conversation, text }); return;
      }
      const pair = Object.values(readResultsState(root).pairs).find(p => p.writer?.conversation?.id === conversation.id)!;
      expect(pair.writer?.status).toBe("done"); expect(pair.reviewer).toBeUndefined();
      expect(pair.writerBrief?.status).toBe("intent");
      sends.push({ conversation, text }); if (fail === "send") throw new Error("Synthetic uncertain send");
    },
  };
  return { client, starts, sends, reports };
}
const step = (symbol: string, state: BookPlanStep["state"] = "next", day = date): BookPlanStep => ({ id: symbol, symbol, title: `Synthetic ${symbol} add`, date: day, state, condition: "Reported cash grows.", sizePctNav: 1.5 });

test("holdings include shares and option underlyings; every open symbol step joins regardless of date", () => {
  const position = { currency: "USD", quantity: 1, marketValue: 500, marketPrice: 5, avgCost: 3, unrealizedPnl: 2 };
  const snapshot: LiveSnapshot = { fetchedAt: "2031-04-11T12:00:00Z", accounts: 1, baseCurrency: "EUR", netLiquidation: 10000, totalCash: 0, fx: { USD: .8 }, fills: [], positions: [
    { ...position, symbol: "SYNTA", secType: "STK" },
    { ...position, symbol: "SYNTA CALL", secType: "OPT", marketValue: -100, option: { underlying: "SYNTA", expiry: date, strike: 10, right: "C", multiplier: 100 } },
    { ...position, symbol: "SYNTB PUT", secType: "OPT", option: { underlying: "SYNTB", expiry: date, strike: 10, right: "P", multiplier: 100 } },
    { ...position, symbol: "SYNTX", secType: "CASH" }, { ...position, symbol: "SYNTZ", secType: "STK", quantity: 0 },
  ] };
  const steps = [step("SYNTC"), step("SYNTD", "gate"), step("SYNTE", "waiting"), step("SYNTF", "done"), step("SYNTG", "next", "2031-04-13"), { ...step("SYNTX"), symbol: undefined }];
  const names = candidateNames(snapshot, [...steps, { ...step("SYNTA", "waiting", "2031-04-20"), id: "later-held-step" }, { ...step("SYNTG", "gate", "2031-04-15"), id: "second-step" }]);
  expect([...names.keys()]).toEqual(["SYNTA", "SYNTB", "SYNTC", "SYNTD", "SYNTE", "SYNTG"]);
  expect(names.get("SYNTA")!.holdingWeight).toBeCloseTo(4.8);
  expect(names.get("SYNTA")!.steps[0]!.date).toBe("2031-04-20");
  expect(names.get("SYNTG")!.steps.map(s => s.date)).toEqual(["2031-04-13", "2031-04-15"]);
  expect(names.get("SYNTC")!.steps[0]!.sizePctNav).toBe(1.5);
  expect([...candidateNames(undefined, steps).keys()]).toEqual(["SYNTC", "SYNTD", "SYNTE", "SYNTG"]);
  expect(candidateNames(undefined, steps).get("SYNTC")!.holdingWeight).toBeNull();
});

test("tomorrow is New York calendar tomorrow across weekends and clock changes", () => {
  expect(tomorrowNewYork(Date.parse("2031-04-11T14:00:00Z"))).toBe("2031-04-12"); // Friday -> Saturday.
  expect(tomorrowNewYork(Date.parse("2031-04-13T14:00:00Z"))).toBe("2031-04-14");
  expect(tomorrowNewYork(Date.parse("2031-04-12T00:30:00Z"))).toBe("2031-04-12"); // Still Friday in New York.
  expect(tomorrowNewYork(Date.parse("2031-11-02T05:30:00Z"))).toBe("2031-11-03");
});

test("issuer date replaces provider date for that fiscal period, with printed timing retained", () => {
  const rows = [{ fiscal: "2031Q1", reportDate: date, reportTime: "after market close" }];
  const confirmation = { symbol: "SYNTA", fiscal: "2031Q1", reportDate: "2031-04-13", reportTime: "unknown" as const, issuerTime: "16:00", issuerTimeZone: "CET", sourceUrl: "https://issuer.example/results", recordedAt: "2031-04-01T00:00:00Z" };
  expect(reportForDate(rows, [confirmation], date)).toBeUndefined();
  expect(reportForDate(rows, [confirmation], "2031-04-13")).toEqual({ date: "2031-04-13", timing: "unknown; 16:00; CET", dateSource: "issuer" });
  expect(reportForDate(rows, [], date)?.dateSource).toBe("provider estimate");
  expect(reportForDate([], [{ ...confirmation, reportDate: date }], date)?.dateSource).toBe("issuer");
});

test("a non-held waiting name is selected for results tomorrow even with a later step date", () => {
  const names = candidateNames(undefined, [step("SYNTG", "waiting", "2031-04-15")]);
  const exposure = names.get("SYNTG")!;
  const report = reportForDate([{ fiscal: "2031Q1", reportDate: date }], [], date, exposure.steps);
  expect(report?.dateSource).toBe("provider estimate");
  expect(selectResults([{ ...candidate("SYNTG"), ...exposure, ...report!, stepSize: 1.5 }], 4).selected[0]!.steps[0]!.date).toBe("2031-04-15");
});

test("Book-plan fallback requires an open tomorrow step explicitly mentioning results", () => {
  expect(reportForDate([], [], date, [step("SYNTA")])).toBeUndefined();
  for (const wording of [{ title: "Review RESULTS before buying" }, { condition: "Buy only after results pass." }]) {
    expect(reportForDate([], [], date, [{ ...step("SYNTA", "gate"), ...wording }])).toEqual({ date, timing: "unknown", dateSource: "Book plan" });
  }
  expect(reportForDate([], [], date, [{ ...step("SYNTA", "waiting", "2031-04-15"), condition: "After results." }])).toBeUndefined();
  expect(reportForDate([], [], date, [{ ...step("SYNTA", "done"), condition: "After results." }])).toBeUndefined();
});

test("Book-plan fallback cannot replace a known upcoming date but historical reports do not block it", () => {
  const reminder = [{ ...step("SYNTA"), condition: "After results." }];
  const provider = [{ fiscal: "2031Q1", reportDate: "2031-04-15" }];
  const confirmed = [{ symbol: "SYNTA", fiscal: "2031Q1", reportDate: "2031-04-16", reportTime: "unknown" as const, sourceUrl: "https://issuer.example/results", recordedAt: "2031-04-01T00:00:00Z" }];
  expect(reportForDate(provider, [], date, reminder)).toBeUndefined();
  expect(reportForDate([], confirmed, date, reminder)).toBeUndefined();
  expect(reportForDate([{ fiscal: "2031Q1", reportDate: date }], confirmed, date, reminder)).toBeUndefined();
  expect(reportForDate([], [{ ...confirmed[0]!, reportDate: date }], date, reminder)?.dateSource).toBe("issuer");
  expect(reportForDate([{ fiscal: "2030Q4", reportDate: "2031-01-15", reportedEPS: 1 }], [], date, reminder)?.dateSource).toBe("Book plan");
});

test("selection ranks holding weight before step size and caps at four by default", () => {
  const candidates = [candidate("SYNTA", 0, 4), candidate("SYNTB", 5, 0), candidate("SYNTC", 2, 1), candidate("SYNTD", 2, 3), candidate("SYNTE", null, 2)];
  const selected = selectResults(candidates, resultsDefaults.cap);
  expect(selected.selected.map(c => c.symbol)).toEqual(["SYNTB", "SYNTD", "SYNTC", "SYNTA"]);
  expect(selected.skipped.map(c => c.symbol)).toEqual(["SYNTE"]);
});

test("a new pair starts only the writer and sends it one brief embedding the filled review brief", async () => {
  const root = temporary(), fake = fakeClient(root);
  const input = { root, config: settings(), candidates: [candidate()], templates, client: fake.client };
  const result = await runResultsPrep(input);
  expect(result.pairs[0]!.status).toBe("ready");
  expect(fake.starts.map(s => [s.engine, s.model, s.effort, s.name])).toEqual([["claude", "opus", "high", `Results check: Synthetic SYNTA ${date}`]]);
  expect(fake.sends).toHaveLength(1);
  const reviewFile = join(root, "reviews", `SYNTA-${date}.md`), brief = fake.sends[0]!.text;
  expect(fake.sends[0]!.conversation.id).toBe("00000001-2222-4222-8222-222222222222");
  expect(brief).toContain("test-host/claude/00000001-2222-4222-8222-222222222222 test-host/claude/11111111-1111-4111-8111-111111111111 start");
  expect(brief).toContain(`start antigravity gemini-4-neon xhigh wait ${reviewFile} save as Antigravity / gemini-4-neon`);
  expect(brief).toContain(`<<Review Synthetic SYNTA test-host/claude/00000001-2222-4222-8222-222222222222 owner ${join(root, "..", "owner.md")} data ${config().dataDir}`);
  expect(brief).toContain(`notes ${join(root, "..", "notes")} write ${reviewFile}>>`);
  expect(brief).not.toContain("{{"); expect(brief).not.toContain("placeholder");
  const state = readResultsState(root).pairs[`SYNTA:${date}`]!;
  expect(state.reviewer).toBeUndefined(); expect(state.reviewerBrief).toBeUndefined();
  expect(state.writer?.status).toBe("done"); expect(state.writerBrief?.status).toBe("done");
  await runResultsPrep(input); expect(fake.starts).toHaveLength(1); expect(fake.sends).toHaveLength(1); expect(fake.reports).toHaveLength(0);
  await runResultsPrep({ ...input, candidates: [{ ...candidate(), date: "2031-07-12" }] }); expect(fake.starts).toHaveLength(2);
  expect(lstatSync(root).mode & 0o777).toBe(0o700);
  expect(lstatSync(join(root, "reviews")).mode & 0o777).toBe(0o700);
  expect(existsSync(reviewFile)).toBe(false); // The reviewer writes it; the launcher only makes the folder.
});

test("backfill review files are kept apart from results review files", () => {
  const root = temporary();
  expect(fillResultsBriefs(templates, { ...candidate(), mode: "backfill" }, settings(), root).writer).toContain(join(root, "reviews", `backfill-SYNTA-${date}.md`));
});

test("a reviews folder with open permissions stops the run before any start", async () => {
  const root = temporary(), fake = fakeClient(root);
  mkdirSync(join(root, "reviews"), { recursive: true, mode: 0o700 }); chmodSync(root, 0o700); chmodSync(join(root, "reviews"), 0o755);
  await expect(runResultsPrep({ root, config: settings(), candidates: [candidate()], templates, client: fake.client })).rejects.toThrow("0700");
  expect(fake.starts).toHaveLength(0);
});

const legacyPairs = {
  done: { writer: { status: "done", conversation: { ...lead, id: "33333333-3333-4333-8333-333333333333" } }, reviewer: { status: "done", conversation: { host: "test-host", engine: "codex", id: "44444444-4444-4444-8444-444444444444" } }, writerBrief: { status: "done" }, reviewerBrief: { status: "done" } },
  intent: { reviewer: { status: "intent" } },
  uncertain: { reviewer: { status: "uncertain", error: "Coplora start did not return a conversation." }, leadReport: { status: "done" } },
  stopped: { reviewer: { status: "done", conversation: { host: "test-host", engine: "codex", id: "44444444-4444-4444-8444-444444444444" } } },
  briefStopped: { writer: { status: "done", conversation: { ...lead, id: "33333333-3333-4333-8333-333333333333" } }, reviewer: { status: "done", conversation: { host: "test-host", engine: "codex", id: "44444444-4444-4444-8444-444444444444" } }, reviewerBrief: { status: "done" } },
} as const;
for (const [kind, recorded] of Object.entries(legacyPairs)) test(`a pair recorded with a launcher-started reviewer (${kind}) keeps its effects and never gets a start`, async () => {
  const root = temporary(), fake = fakeClient(root);
  mkdirSync(root, { mode: 0o700 });
  const before = { version: 1, pairs: { [`SYNTA:${date}`]: { candidate: candidate(), ...recorded } } };
  writeFileSync(join(root, "state.json"), JSON.stringify(before), { mode: 0o600 });
  const input = { root, config: settings(), candidates: [candidate()], templates, client: fake.client };
  for (let i = 0; i < 2; i++) {
    const pair = (await runResultsPrep(input)).pairs[0]!;
    expect(pair.status).toBe(kind === "done" ? "ready" : "incomplete; uncertain effects are never repeated");
  }
  expect(fake.starts).toHaveLength(0); expect(fake.sends).toHaveLength(0);
  const after = readResultsState(root).pairs[`SYNTA:${date}`]!;
  if (kind === "done" || kind === "uncertain") expect(after).toEqual(before.pairs[`SYNTA:${date}`] as any);
  // Unreported incomplete pairs are reported to the lead once, as before.
  expect(fake.reports).toHaveLength(kind === "intent" || kind === "stopped" || kind === "briefStopped" ? 1 : 0);
  if (kind === "intent") expect(fake.reports[0]!.text).toContain("reviewer start: No error recorded");
  // A pair stopped part-way names the first effect, in the launcher's order, that is not done.
  if (kind === "stopped") expect(fake.reports[0]!.text).toContain("writer start: Pair was recorded");
  if (kind === "briefStopped") expect(fake.reports[0]!.text).toContain("writer brief: Pair was recorded");
});

test("no lead means no start, send, lock or private directory", async () => {
  const root = temporary(), fake = fakeClient(root);
  const result = await runResultsPrep({ root, config: resultsDefaults, candidates: [candidate()], templates, client: fake.client });
  expect(result.blocked).toContain("No lead"); expect(fake.starts).toHaveLength(0); expect(existsSync(root)).toBe(false);
});

test("dry-run fills briefs and starts/sends nothing or writes any state", async () => {
  const root = temporary(), fake = fakeClient(root);
  const result = await runResultsPrep({ root, config: settings(1), candidates: [candidate(), candidate("SYNTB", 1)], templates, client: fake.client, dryRun: true });
  expect(result.selected).toHaveLength(1); expect(result.skipped).toHaveLength(1);
  expect(result.briefs[0]!.writer).toContain("Synthetic SYNTA"); expect(result.briefs[0]!.writer).toContain("placeholder");
  expect(fake.starts).toHaveLength(0); expect(fake.sends).toHaveLength(0); expect(existsSync(root)).toBe(false);
});

test("persisted intent or uncertain writer start is never retried and never sends a brief", async () => {
  const root = temporary(), fake = fakeClient(root, "start");
  const input = { root, config: settings(), candidates: [candidate()], templates, client: fake.client };
  await runResultsPrep(input); await runResultsPrep(input);
  expect(fake.starts).toHaveLength(1); expect(fake.sends).toHaveLength(0);
  expect(fake.reports).toHaveLength(1);
  expect(fake.reports[0]!.text).toContain(`SYNTA, ${date}. writer start: Synthetic uncertain start`);
  expect(readResultsState(root).pairs[`SYNTA:${date}`]!.writer!.error).toBe("Synthetic uncertain start");
  const state = readResultsState(root); state.pairs[`SYNTA:${date}`]!.writer!.status = "intent";
  writeFileSync(join(root, "state.json"), JSON.stringify(state), { mode: 0o600 });
  await runResultsPrep(input); expect(fake.starts).toHaveLength(1);
});

test("uncertain brief sends are consumed across reruns", async () => {
  const root = temporary(), fake = fakeClient(root, "send");
  const input = { root, config: settings(), candidates: [candidate()], templates, client: fake.client };
  await runResultsPrep(input); await runResultsPrep(input);
  expect(fake.starts).toHaveLength(1); expect(fake.sends).toHaveLength(1);
  expect(fake.reports).toHaveLength(1);
  expect(fake.reports[0]!.text).toContain("writer brief: Synthetic uncertain send");
});

test("writer start failure retains a bounded scrubbed reason and reports once without restarting", async () => {
  const root = temporary(), fake = fakeClient(root), start = fake.client.start;
  let writerStarts = 0;
  fake.client.start = async (input, signal) => {
    if (input.engine === "claude") { writerStarts++; throw new Error(`Writer unavailable: token=synthetic-private-value. ${"x".repeat(300)}`); }
    return start(input, signal);
  };
  const input = { root, config: settings(), candidates: [candidate()], templates, client: fake.client };
  const result = await runResultsPrep(input);
  const failure = result.pairs[0]!.failures![0]!;
  expect(failure).toMatchObject({ role: "writer", phase: "start" });
  expect(failure.error).toHaveLength(200);
  expect(failure.error).toContain("token=[private]");
  expect(JSON.stringify(result)).not.toContain("synthetic-private-value");
  expect(readFileSync(join(root, "state.json"), "utf8")).not.toContain("synthetic-private-value");
  expect(result.pairs[0]!.leadReport?.status).toBe("done");
  await runResultsPrep(input);
  expect(writerStarts).toBe(1);
  expect(fake.starts).toHaveLength(0); expect(fake.sends).toHaveLength(0); expect(fake.reports).toHaveLength(1);
});

for (const leadFails of [false, true]) test(`CLI incomplete writer exits ${leadFails ? 1 : 0} and attempts starts and lead report only once`, async () => {
  const root = temporary(), data = join(root, ".."), tomorrow = tomorrowNewYork(Date.now());
  for (const dir of [root, join(data, "earnings-confirmations")]) mkdirSync(dir, { mode: 0o700 });
  const entry = join(data, "adapter.ts"), calls = join(data, "calls.jsonl");
  writeFileSync(join(data, "desk.config.json"), JSON.stringify({
    lead: `https://board.example.org/hosts/${lead.host}/${lead.engine}/${lead.id}`,
    coplora: { url: "https://board.example.org", host: lead.host, folder: "synthetic-project", entry, keyFile: join(data, "nonexistent.key") },
    dailyPage: { instruments: { SYNTA: { name: "Synthetic SYNTA", kind: "company", currency: "USD" } } },
  }));
  initAgreements(data, {
    ...emptyAgreementsStore(`${tomorrow}T12:00:00Z`),
    plan: [{ ...step("SYNTA", "waiting", tomorrow), tag: "owner" }],
  }, { actor: "test", source: "test", ownerWords: "Seed test plan", now: `${tomorrow}T12:00:00Z` });
  writeFileSync(join(data, "earnings-confirmations/SYNTA-2031Q1.json"), JSON.stringify({ symbol: "SYNTA", fiscal: "2031Q1", reportDate: tomorrow, reportTime: "unknown", sourceUrl: "https://issuer.example/results", recordedAt: new Date().toISOString() }));
  writeFileSync(entry, `import {appendFileSync} from 'node:fs';
const r=JSON.parse(await Bun.stdin.text()), {name,arguments:a}=r.params;
appendFileSync(${JSON.stringify(calls)},JSON.stringify({name,args:a})+'\\n');
const failed=name==='start'&&a.engine==='claude'||name==='send'&&${leadFails};
console.log(JSON.stringify({jsonrpc:'2.0',id:r.id,result:failed?{isError:true,content:[{type:'text',text:'Synthetic refusal'}]}:{structuredContent:name==='start'?{host:a.host,engine:a.engine,id:'22222222-2222-4222-8222-222222222222'}:{}}}));`);
  const script = `globalThis.fetch=async()=>{throw Error('Network forbidden')};
const {resultsPrepMain}=await import('./scripts/results-prep');
const outputs=[],log=console.log;console.log=text=>outputs.push(JSON.parse(text));
const codes=[await resultsPrepMain([]),await resultsPrepMain([])];
log(JSON.stringify({codes,outputs}));process.exitCode=codes[0];`;
  const child = Bun.spawn([process.execPath, "-e", script], { cwd: join(import.meta.dir, ".."), env: { TMPDIR: process.env.TMPDIR!, PATH: process.env.PATH!, HOME: data, DESK_DATA_DIR: data, OML_DIR: join(data, "legacy"), DESK_HTTP_STATE_DIR: process.env.DESK_HTTP_STATE_DIR!, DESK_HTTP_PACE_MS: "0" }, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  expect(code, stderr).toBe(leadFails ? 1 : 0);
  const { codes, outputs } = JSON.parse(stdout);
  expect(codes).toEqual(leadFails ? [1, 1] : [0, 0]);
  expect(outputs[0].pairs[0]).toMatchObject({ symbol: "SYNTA", date: tomorrow,
    failures: [{ role: "writer", phase: "start", error: "Coplora call failed: MCP rejected the request." }], leadReport: { status: leadFails ? "uncertain" : "done" } });
  const requests = readFileSync(calls, "utf8").trim().split("\n").map(row => JSON.parse(row));
  expect(requests.map(r => r.name)).toEqual(["start", "send"]);
  expect(requests[0].args.engine).toBe("claude");
  expect(requests[1].args).toMatchObject(lead);
  expect(requests[1].args.text).toContain("writer start: Coplora call failed: MCP rejected the request.");
});

test("old uncertain state reports missing diagnostics; a failed lead send is also never repeated", async () => {
  const root = temporary(), fake = fakeClient(root, "start");
  mkdirSync(root, { mode: 0o700 });
  writeFileSync(join(root, "state.json"), JSON.stringify({ version: 1, pairs: {
    [`SYNTA:${date}`]: { candidate: candidate(), writer: { status: "intent" } },
  } }), { mode: 0o600 });
  let reports = 0;
  fake.client.send = async (_, text) => {
    reports++; expect(text).toContain("writer start: No error recorded");
    throw new Error("Lead send unavailable");
  };
  const input = { root, config: settings(), candidates: [candidate()], templates, client: fake.client };
  for (let i = 0; i < 2; i++) {
    expect((await runResultsPrep(input)).pairs[0]!.leadReport).toEqual({ status: "uncertain", error: "Lead send unavailable" });
  }
  expect(reports).toBe(1); expect(fake.starts).toHaveLength(0);
});

test("daily cap survives ranking changes and reports newly capped names", async () => {
  const root = temporary(), fake = fakeClient(root);
  const input = { root, config: settings(1), candidates: [candidate()], templates, client: fake.client };
  await runResultsPrep(input);
  const result = await runResultsPrep({ ...input, candidates: [candidate("SYNTB", 20)] });
  expect(result.selected).toHaveLength(0); expect(result.skipped.map(c => c.symbol)).toEqual(["SYNTB"]); expect(fake.starts).toHaveLength(1);
  const preview = await runResultsPrep({ ...input, candidates: [candidate("SYNTB", 20)], dryRun: true });
  expect(preview.selected).toHaveLength(0); expect(preview.skipped.map(c => c.symbol)).toEqual(["SYNTB"]); expect(fake.starts).toHaveLength(1);
});

test("private configuration defaults refuse starts; configured overrides and permissions are checked", () => {
  const root = temporary(); expect(readResultsConfig(root).lead).toBeUndefined();
  mkdirSync(root, { mode: 0o700 });
  const file = join(root, "config.json"); writeFileSync(file, JSON.stringify({ cap: 2 }), { mode: 0o600 });
  config().lead = `https://board.example.org/hosts/${lead.host}/${lead.engine}/${lead.id}`;
  expect(readResultsConfig(root)).toEqual(settings(2));
  writeFileSync(file, JSON.stringify({ cap: 2, lead: "" }));
  expect(() => readResultsConfig(root)).toThrow("lead now lives in desk.config.json lead");
  writeFileSync(file, JSON.stringify({ cap: 2 }));
  chmodSync(file, 0o644); expect(() => readResultsConfig(root)).toThrow("0600");
  chmodSync(file, 0o600);
  const neon = { engine: "antigravity", model: "gemini-4-neon", effort: "xhigh" };
  writeFileSync(file, JSON.stringify({ reviewer: neon }));
  expect(readResultsConfig(root).reviewer).toEqual(neon as any);
  writeFileSync(file, JSON.stringify({ writer: neon }));
  expect(() => readResultsConfig(root)).toThrow("Invalid results-prep engine settings.");
  writeFileSync(file, JSON.stringify({ reviewer: { ...neon, engine: "gemini" } }));
  expect(() => readResultsConfig(root)).toThrow("Invalid results-prep engine settings.");
  expect(resultsDefaults.reviewer).toEqual(neon as any);
});

test("repository briefs contain the background hand-off and exact check amendment fields", () => {
  const writer = readFileSync(join(import.meta.dir, "../jobs/results-check.md"), "utf8");
  const reviewer = readFileSync(join(import.meta.dir, "../jobs/results-review.md"), "utf8");
  expect(writer).toContain("peek: true"); expect(writer).toContain("bet_card"); expect(writer).toContain("do not close your own conversation");
  expect(writer).toContain("check is"); expect(writer).toContain("review is"); expect(writer).toContain("verdict is"); expect(writer).toContain("start no second reviewer");
  expect(reviewer).toContain("Verdict: agree"); expect(reviewer).toContain("Verdict: disagree"); expect(reviewer).toContain("END"); expect(reviewer).toContain("sec-get.ts");
  const root = temporary(), filled = fillResultsBriefs({ writer, reviewer }, candidate(), settings(), root);
  expect(filled.writer).not.toContain("{{"); expect(filled.reviewer).not.toContain("{{");
  for (const file of ["agreements.json", "desk-view.json", "weekly/latest.md"]) expect(filled.reviewer).toContain(join(config().dataDir, file));
  expect(reviewer).not.toContain("bookDir");
  expect(filled.reviewer).toContain("Never edit these files.");
  expect(filled.writer).toContain(filled.reviewer);
  const reviewFile = join(root, "reviews", `SYNTA-${date}.md`);
  expect(filled.writer).toContain(`timeout 3600 sh -c 'until [ -f "${reviewFile}" ] && tail -n1 "${reviewFile}" | grep -qx END; do sleep 60; done'`);
  expect(filled.writer).toContain("engine antigravity, model gemini-4-neon, effort xhigh");
  expect(filled.writer).toContain("Antigravity / gemini-4-neon (saved by");
  expect(() => fillResultsBrief("{{unknownField}}", candidate(), settings())).toThrow("Unknown results brief placeholder.");
});

test("a chat-link lead is read from the desk config, named in the brief and sent the report by chat number", async () => {
  config().lead = "https://board.example.org/chat/4242";
  const cfg = readResultsConfig(temporary());
  expect(cfg.lead).toEqual({ chat: 4242 });
  expect(fillResultsBrief("Lead conversation: {{lead}}.", candidate(), cfg)).toBe("Lead conversation: https://board.example.org/chat/4242.");
  const root = temporary(), sent: { to: unknown; text: string }[] = [];
  const client: Pick<CoploraClient, "start" | "send"> = {
    async start() { throw new Error("Synthetic writer unavailable"); },
    async send(to, text) { sent.push({ to, text }); },
  };
  const result = await runResultsPrep({ root, config: cfg, candidates: [candidate()], templates, client });
  expect(sent.map(s => s.to)).toEqual([{ chat: 4242 }]);
  expect(sent[0]!.text).toContain("Results check incomplete: SYNTA");
  expect(result.pairs[0]!.leadReport?.status).toBe("done");
});

test("CLI dry-run uses saved holdings and issuer dates with broker, provider and Coplora calls forbidden", async () => {
  const root = temporary(), data = join(root, "..");
  for (const dir of [root, join(data, "account-readings"), join(data, "earnings-confirmations")]) mkdirSync(dir, { mode: 0o700 });
  writeFileSync(join(root, "config.json"), JSON.stringify({}), { mode: 0o600 });
  writeFileSync(join(data, "desk.config.json"), JSON.stringify({ lead: `https://board.example.org/hosts/${lead.host}/${lead.engine}/${lead.id}`, coplora: { url: "https://board.example.org" }, ibkr: { account: "SYNTHETIC" }, dailyPage: { instruments: Object.fromEntries(["SYNTA", "SYNTB", "SYNTC", "SYNTD", "SYNTE"].map(symbol => [symbol, { name: symbol === "SYNTA" ? "Synthetic Company" : `Synthetic ${symbol}`, kind: "company", currency: "USD" }])) } }));
  const fetchedAt = new Date(Date.now() - 60_000).toISOString(), tomorrow = tomorrowNewYork(Date.now());
  const later = new Date(Date.parse(tomorrow) + 3 * 864e5).toISOString().slice(0, 10);
  const plan = [step("SYNTB", "waiting", later), { ...step("SYNTC", "gate", tomorrow), condition: "Buy after results." }, step("SYNTD", "next", tomorrow), { ...step("SYNTE", "waiting", tomorrow), condition: "Buy after results." }];
  initAgreements(data, {
    ...emptyAgreementsStore(fetchedAt),
    plan: plan.map(p => ({ ...p, tag: "owner" as const })),
  }, { actor: "test", source: "test", ownerWords: "Seed dry-run plan", now: fetchedAt });
  const snapshot: LiveSnapshot = { account: "SYNTHETIC", fetchedAt, accounts: 1, baseCurrency: "USD", netLiquidation: 10000, totalCash: 9500, fx: {}, fills: [], positions: [
    { symbol: "SYNTA", secType: "STK", currency: "USD", quantity: 10, marketPrice: 50, marketValue: 500, avgCost: 40, unrealizedPnl: 100 },
  ] };
  writeFileSync(join(data, "account-readings", `${fetchedAt.replaceAll(":", "-")}.json`), JSON.stringify(snapshot));
  writeFileSync(join(data, "earnings-confirmations", "SYNTA-2031Q1.json"), JSON.stringify({ symbol: "SYNTA", fiscal: "2031Q1", reportDate: tomorrow, reportTime: "after market close", sourceUrl: "https://issuer.example/results", recordedAt: fetchedAt }));
  for (const [symbol, reportDate] of [["SYNTB", tomorrow], ["SYNTE", later]]) writeFileSync(join(data, "earnings-confirmations", `${symbol}-2031Q1.json`), JSON.stringify({ symbol, fiscal: "2031Q1", reportDate, reportTime: "unknown", sourceUrl: "https://issuer.example/results", recordedAt: fetchedAt }));
  const script = `globalThis.fetch=async()=>{throw Error('Network forbidden')}; Bun.spawn=()=>{throw Error('External process forbidden')}; const {resultsPrepMain}=await import('./scripts/results-prep'); process.exitCode=await resultsPrepMain(['--dry-run']);`;
  const child = Bun.spawn([process.execPath, "-e", script], { cwd: join(import.meta.dir, ".."), env: { TMPDIR: process.env.TMPDIR!, PATH: process.env.PATH!, HOME: data, DESK_DATA_DIR: data, OML_DIR: join(data, "legacy"), DESK_HTTP_STATE_DIR: process.env.DESK_HTTP_STATE_DIR!, DESK_HTTP_PACE_MS: "0" }, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  expect(code, stderr).toBe(0);
  const result = JSON.parse(stdout);
  expect(result.selected[0]).toMatchObject({ symbol: "SYNTA", company: "Synthetic Company", holdingWeight: 5, date: tomorrow, dateSource: "issuer" });
  expect(result.selected.map((c: ResultsCandidate) => c.symbol)).toEqual(["SYNTA", "SYNTB", "SYNTC"]);
  expect(result.selected[1].steps[0].date).toBe(later);
  expect(result.selected[2]).toMatchObject({ dateSource: "Book plan", timing: "unknown", date: tomorrow });
  expect(result.readingAt).toBe(fetchedAt); expect(result.briefs[0].writer).toContain("Synthetic Company");
  expect(existsSync(join(root, "state.json"))).toBe(false); expect(existsSync(join(root, "run.lock"))).toBe(false);
});
