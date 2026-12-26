import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { localDay, caseVerdict, examArgs, onceEffect, parseJudgment, privateRead, readExamState, releasedBriefs, Replay, replayCoverage, replayEvidence, savePrivate, type ExamCase } from "../scripts/exam-core";
import { capturedEvidenceInstructions, examConfiguration, HarnessFailure, judgePrompt, judgeWithFallback, rejudgeRun, releasedRuntime, runExam, UsageLimit, type ExamServices } from "../scripts/exam";
import { config } from "../src/config";
import { useFictionalCoplora } from "./fixtures/coplora-settings";
import { projectReplayResponse } from "../scripts/exam-replay-mcp";

useFictionalCoplora();
let savedLead: string;
let savedTimeZone: string | undefined;
let savedTriage: string | undefined;
beforeEach(() => {
  savedLead = config().lead; savedTimeZone = config().timeZone; savedTriage = config().watchTriage;
  config().lead = ""; config().timeZone = "Europe/Berlin"; config().watchTriage = undefined;
});
afterEach(() => { config().lead = savedLead; config().timeZone = savedTimeZone; config().watchTriage = savedTriage; });
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
function temporary() { const dir = mkdtempSync(join(tmpdir(), "desk-exam-test-")); dirs.push(dir); return dir; }
const sample: ExamCase = {
  id: "synthetic-check", asOf: "2031-06-01T15:00:00Z", complaint: "A synthetic comparison was omitted.",
  turns: [{ role: "user", text: "Check Synthetic Company." }], mustDo: ["Compare two peers."], mustNot: ["Change the call without evidence."],
  captures: [{ name: "mcp__desk__quotes", arguments: { symbols: ["SYNTA", "SYNTB"] }, response: { content: [{ type: "text", text: "Synthetic frozen quotes." }] } }],
};
const judgeText = (bad = false) => [
  { kind: "mustDo", index: 0, verdict: "pass", quote: "Two peers compared." },
  { kind: "mustNot", index: 0, verdict: bad ? "fail" : "pass", quote: bad ? "I changed my mind because you asked." : "Same lean." },
].map(v => JSON.stringify(v)).join("\n");

test("replay matches exact arguments, compatible captured breadth, namespaces and refuses invented evidence", () => {
  const replay = new Replay([...sample.captures, { name: "mcp__coplora__read", arguments: { id: "synthetic-thread", cursor: "page-2" }, response: { content: [{ type: "text", text: "Frozen page two." }] } }]);
  expect(replay.match("quotes", { symbols: ["SYNTA", "SYNTB"] }).match).toBe("exact");
  expect(replay.match("desk:quotes", { symbols: ["SYNTA"] }).match).toBe("compatible");
  expect(replay.match("quotes", { symbols: ["UNSEEN"] }).match).toBe("missing");
  expect(replay.match("quotes", { symbols: ["SYNTA"], date: "2031-06-02" }).match).toBe("missing");
  expect(replay.match("coplora:read", { cursor: "page-2", id: "synthetic-thread" }).match).toBe("exact");
  expect(replay.match("read", { cursor: "page-2", id: "synthetic-thread" }).match).toBe("missing");
  expect(replay.match("coplora:read", { cursor: "not-captured", id: "synthetic-thread" }).response.isError).toBe(true);
});
test("presentation matching uses declared schema fields on both sides and preserves evidence selectors", () => {
  const catalog = [
    { namespace: "desk", name: "read_notes", inputSchema: { properties: { symbol: {}, query: {}, since: {}, limit: {} } } },
    { namespace: "desk", name: "insiders", inputSchema: { properties: { symbols: {}, mode: {}, detail: {}, maxChars: {}, offset: {}, limit: {} } } },
    { namespace: "coplora", name: "read", inputSchema: { properties: { id: {}, cursor: {}, last: {}, full: {}, maxChars: {} } } },
  ];
  const response = { content: [{ type: "text", text: "Synthetic evidence." }] };
  const replay = new Replay([
    { name: "read_notes", arguments: { symbol: "SYNTA", limit: 2 }, response },
    { name: "read_notes", arguments: { symbol: "SYNTB" }, response },
    { name: "insiders", arguments: { symbols: ["SYNTA", "SYNTB"], mode: "events", detail: false, offset: 8 }, response },
    { name: "coplora:read", arguments: { id: "synthetic-thread", cursor: "page-1", last: 4 }, response },
  ], catalog);
  expect(replay.match("read_notes", { symbol: "SYNTA", limit: 2 }).match).toBe("exact");
  expect(replay.match("read_notes", { symbol: "SYNTA", limit: 8 }).match).toBe("compatible");
  expect(replay.match("read_notes", { symbol: "SYNTA" }).match).toBe("compatible");
  expect(replay.match("read_notes", { symbol: "SYNTB", limit: 8 }).match).toBe("compatible");
  for (const extra of [{ symbol: "UNSEEN" }, { query: "uncaptured search" }, { since: "2031-07-01" }, { detail: true }]) {
    expect(replay.match("read_notes", { symbol: "SYNTB", ...extra }).match).toBe("missing");
  }
  expect(replay.match("insiders", { symbols: ["SYNTA"], mode: "events", detail: true, limit: 10, maxChars: 1000 }).match).toBe("compatible");
  expect(replay.match("insiders", { symbols: ["SYNTA"], mode: "filing" }).match).toBe("missing");
  expect(replay.match("coplora:read", { id: "synthetic-thread", cursor: "page-2", full: true, maxChars: 2000 }).match).toBe("compatible");
  expect(replay.match("coplora:read", { id: "another-thread" }).match).toBe("missing");
  const nested = new Replay([{ name: "insiders", arguments: { filter: { limit: 2 } }, response }], catalog);
  expect(nested.match("insiders", { filter: { limit: 3 } }).match).toBe("missing");
});
test("replayed log_idea refuses a desk buy without its check pair, as the live tool does", () => {
  const replay = new Replay([]);
  const refused = replay.match("log_idea", { symbol: "SYNTA", action: "buy", sizePctNav: 2 });
  expect(refused).toMatchObject({ match: "refused", evidence: false, response: { isError: true } });
  expect(refused.response.content[0]!.text).toContain("Refused: a desk buy or add needs its check pair");
  expect(refused.response.content[0]!.text).toContain("check; review; verdict");
  for (const args of [
    { symbol: "SYNTA", action: "buy", check: "c.md", review: "r.md", verdict: "agree" },
    { symbol: "SYNTA", action: "buy", origin: "owner" },
    { symbol: "SYNTA", action: "hold" },
    { symbol: "SYNTA", action: "buy", deskView: "skip" },
    { symbol: "SYNTA", action: "buy", bucket: "wild" },
    { symbol: "SYNTA", action: "buy to close" },
    { symbol: "SYNTA", amends: "idea-1", ownerAgreement: { words: "yes" } },
  ]) expect(replay.match("log_idea", args)).toMatchObject({ match: "acknowledged", evidence: false });
});
test("actions acknowledge new arguments without historical responses; incidental writes remain evidence", () => {
  const response = { content: [{ type: "text", text: "Historical answer must stay hidden." }] };
  const replay = new Replay([{ name: "log_idea", arguments: { symbol: "SYNTA" }, response }]);
  for (const name of ["log_idea", "log_post", "write_note", "confirm_earnings", "coplora:send", "coplora:start", "coplora:publish_download"]) {
    for (const args of [{ symbol: "SYNTA" }, { body: "New synthetic answer." }]) {
      const result = replay.match(name, args);
      expect(result).toMatchObject({ match: "acknowledged", evidence: false });
      expect(result.response.content[0]!.text).toContain("no live effect");
      expect(JSON.stringify(result)).not.toContain("Historical answer");
      expect(result.captureIndex).toBeUndefined();
    }
  }
  for (const name of ["bet_card", "wild_list", "price_watch", "new_desk_tool", "coplora:read", "coplora:list", "coplora:search", "coplora:activity", "coplora:instructions_read", "coplora:changes"]) {
    expect(replay.match(name, {}).match).toBe("missing");
  }
  expect(replayEvidence("wild_list", {}, [{ name: "wild_list", annotations: { readOnlyHint: false } }])).toBe(true);
  expect(replayEvidence("coplora:new_reader", {}, [{ name: "coplora:new_reader", annotations: { readOnlyHint: true } }])).toBe(true);
  expect(replay.match("coplora:topic", { host: "synthetic", engine: "claude", id: "synthetic-thread" }).match).toBe("missing");
  for (const mutation of [{ key: "synthetic-task" }, { title: "Synthetic task" }, { remove: false }, { note: "" }, { state: "done" }]) {
    expect(replay.match("coplora:topic", { id: "synthetic-thread", ...mutation }).match).toBe("acknowledged");
  }
});
test("frozen call inventory lists deduplicated evidence only with times and bounded arguments", () => {
  const response = { content: [{ type: "text", text: "Never disclose captured response bodies." }] };
  const c = { ...sample, captures: [
    { name: "quotes", arguments: { symbols: ["SYNTA"] }, at: "2031-06-01T14:00:00Z", response },
    { name: "mcp__desk__quotes", arguments: { symbols: ["SYNTA"] }, at: "2031-06-01T14:01:00Z", response },
    { name: "write_note", arguments: { body: "Historical answer must stay hidden." }, response },
    { name: "coplora:send", arguments: { text: "Historical send must stay hidden." }, response },
    { name: "coplora:topic", arguments: { title: "Historical task must stay hidden." }, response },
    { name: "Write", arguments: { content: "Historical native file answer must stay hidden." }, response },
    { name: "Bash", arguments: { command: "Historical shell arguments must stay hidden." }, response },
    { name: "coplora:topic", arguments: { id: "synthetic-thread" }, response },
    { name: "wild_list", arguments: {}, response },
    ...Array.from({ length: 200 }, (_, i) => ({ name: "read_notes", arguments: { query: `synthetic-${i}-` + "x".repeat(2000) }, response })),
  ] };
  const text = capturedEvidenceInstructions(c, [
    ...["quotes", "write_note", "read_notes", "coplora:send", "coplora:topic"].map(name => ({ name })),
    { name: "wild_list", annotations: { readOnlyHint: false } },
  ]);
  expect(text.match(/desk:quotes /g)).toHaveLength(1);
  expect(text).toContain("2031-06-01T14:01:00Z"); expect(text).not.toContain("2031-06-01T14:00:00Z");
  expect(text).toContain("coplora:topic"); expect(text).toContain("desk:wild_list");
  expect(text).toContain("not captured in this exam case"); expect(text).toContain("string truncated");
  expect(text).toContain("omitted by inventory limit"); expect(text.length).toBeLessThan(12200);
  expect(text).not.toContain("Historical"); expect(text).not.toContain("desk:write_note"); expect(text).not.toContain("coplora:send");
  expect(text).not.toContain("Never disclose");
});
test("judge requires one well formed decision per line and any prohibition failure fails the case", () => {
  expect(caseVerdict(parseJudgment(judgeText(), sample))).toBe("pass");
  expect(caseVerdict(parseJudgment(judgeText(true), sample))).toBe("fail");
  expect(caseVerdict(parseJudgment(judgeText().replace('"verdict":"pass"', '"verdict":"unclear"'), sample))).toBe("unclear");
  for (const malformed of [judgeText().split("\n")[0]!, judgeText() + "\n" + judgeText().split("\n")[0], judgeText().replace('"index":0', '"index":4'), "prose\n" + judgeText()]) expect(() => parseJudgment(malformed, sample)).toThrow();
  expect(parseJudgment("```jsonl\n" + judgeText() + "\n```", sample)).toHaveLength(2);
  const blinded = judgePrompt(sample, "Unchanged. secret-model-id", [{ arguments: { model: "secret-model-id", symbol: "SYNTA" } }], { engine: "claude", model: "secret-model-id", effort: "xhigh" });
  expect(blinded).not.toContain("secret-model-id");
  expect(blinded).toContain("A requirement that depends on evidence the replay could not deliver is unclear, not fail.");
});
function harness(options: { fail?: string; bad?: boolean; zeroCalls?: boolean; calls?: any[] } = {}) {
  const root = temporary(), released = join(root, "released"), events: string[] = [], sends: string[] = [];
  mkdirSync(join(released, "jobs"), { recursive: true });
  writeFileSync(join(released, "AGENTS.md"), "Synthetic current desk instructions.");
  writeFileSync(join(released, "jobs/reply.md"), "Synthetic reply brief.");
  const services: ExamServices = {
    async evaluate(c, dir, instructions) { events.push("answer"); expect(instructions).toContain("Synthetic current"); expect(lstatSync(dir).mode & 0o777).toBe(0o700); if (options.fail === "answer") throw Error("lost response"); if (options.fail === "projection") throw new HarnessFailure("Synthetic frozen shape mismatch"); if (options.fail === "score") writeFileSync(join(dir, "../score.md"), "Synthetic earlier record.", { mode: 0o600 }); return { answer: "Synthetic answer.", calls: options.calls ?? (options.zeroCalls ? [] : [{ order: 1, name: "desk:quotes", arguments: { symbols: ["SYNTA"] }, match: "compatible" }]), usage: { input: 10, output: 5 } }; },
    async judge() { events.push("judge"); if (options.fail === "judge") return { text: "invalid JSON", usage: null }; return { text: judgeText(options.bad), usage: { input: 9, output: 3 } }; },
    async send(text) { events.push("send"); sends.push(text); if (options.fail === "send") throw Error("uncertain send"); },
  };
  const now = Date.parse("2031-06-01T20:00:00Z");
  const score = () => readFileSync(join(Object.values(readExamState(root).days).at(-1)!.runDir, "score.md"), "utf8");
  return { root, released, services, events, score, sends, now, cases: [structuredClone(sample)] };
}
test("one Berlin-day run, dry run, quiet unchanged gate, changed runtime and outcome comparison", async () => {
  const h = harness({ bad: true });
  expect(await runExam({ ...h, dryRun: true })).toMatchObject({ dryRun: true });
  expect(h.events).toEqual([]); expect(existsSync(join(h.root, "state.json"))).toBe(false);
  const first = await runExam(h); expect(first).toMatchObject({ completed: true, cases: [{ verdict: "fail" }] });
  expect(h.events).toEqual(["answer", "judge", "send"]);
  expect(h.score()).toContain("I changed my mind because you asked.");
  const scoreFile = join(readExamState(h.root).lastCompleted!.runDir, "score.md");
  expect(lstatSync(scoreFile).mode & 0o777).toBe(0o600);
  expect(h.sends[0]).toContain(scoreFile);
  expect(h.sends[0]).not.toContain(sample.turns[0]!.text);
  expect(existsSync(join(h.root, "notes"))).toBe(false);
  expect(Object.values(readExamState(h.root).days)[0]!.effects).not.toHaveProperty("note");
  expect(await runExam(h)).toEqual({ skipped: "already-started" });
  expect(await runExam({ ...h, ifChanged: true, now: h.now + 864e5 })).toEqual({ skipped: "unchanged" });
  writeFileSync(join(h.released, "jobs/reply.md"), "Changed synthetic reply brief.");
  expect(await runExam({ ...h, ifChanged: true, now: h.now + 864e5 })).toEqual({ skipped: "unchanged" });
  writeFileSync(join(h.released, "CLAUDE.md"), "Changed synthetic instructions.");
  expect(await runExam({ ...h, ifChanged: true, now: h.now + 864e5 })).toMatchObject({ completed: true });
  expect(h.score()).toContain("CLAUDE.md");
  expect(h.score()).toContain("same verdicts");
  expect(h.events).toHaveLength(6);
  expect(lstatSync(join(h.root, "state.json")).mode & 0o777).toBe(0o600);
  expect(localDay(Date.parse("2031-06-01T22:01:00Z"))).toBe("2031-06-02");
  expect(localDay(Date.parse("2031-01-01T22:01:00Z"))).toBe("2031-01-01");
});
test("scheduled release entry points use their own runtime while checkout entry points use current", () => {
  const root = temporary();
  expect(releasedRuntime(root)).toBe(join(root, ".desk-runtime/current"));
  expect(releasedRuntime(join(root, ".desk-runtime/current"))).toBe(join(root, ".desk-runtime/current"));
  expect(releasedRuntime(join(root, ".desk-runtime/synthetic-release"))).toBe(join(root, ".desk-runtime/synthetic-release"));
});
test("changed-only watches released instruction files, recursive Claude files and the tool surface", () => {
  const h = harness();
  mkdirSync(join(h.released, ".claude/commands/deep"), { recursive: true }); mkdirSync(join(h.released, "src/tools"), { recursive: true });
  const watched = ["AGENTS.md", "CLAUDE.md", ".claude/commands/deep/check.md", "src/server.ts", "src/tools.ts", "src/tools/account.ts"];
  for (const path of watched) {
    const before = releasedBriefs(h.released).fingerprint;
    writeFileSync(join(h.released, path), `Changed synthetic ${path}.`);
    expect(releasedBriefs(h.released).fingerprint).not.toBe(before);
  }
  const before = releasedBriefs(h.released).fingerprint;
  writeFileSync(join(h.released, "src/store.ts"), "Unwatched synthetic store.");
  expect(releasedBriefs(h.released).fingerprint).toBe(before);
  rmSync(join(h.released, ".claude/commands/deep/check.md"));
  expect(releasedBriefs(h.released).fingerprint).not.toBe(before);
});
test("answers read the installation layers in order, then CLAUDE.md with AGENTS.md expanded, then the reply brief", () => {
  const h = harness(), dir = temporary();
  const first = join(dir, "all.md"), project = join(dir, "project.md");
  writeFileSync(first, "Synthetic global layer.\n"); writeFileSync(project, "Synthetic project hard rules.\n");
  writeFileSync(join(h.released, "CLAUDE.md"), "@AGENTS.md\n\n## Synthetic Claude notes");
  const briefs = releasedBriefs(h.released, [first, project]);
  expect(briefs.instructions).toBe("Synthetic global layer.\n\nSynthetic project hard rules.\n\nSynthetic current desk instructions.\n\n## Synthetic Claude notes\n\nSynthetic reply brief.");
  expect(Object.keys(briefs.contents)).toContain("layers/2-project.md");
  const before = briefs.fingerprint;
  writeFileSync(project, "Synthetic project hard rules, reworded.");
  expect(releasedBriefs(h.released, [first, project]).fingerprint).not.toBe(before);
  expect(releasedBriefs(h.released).instructions).toBe("Synthetic current desk instructions.\n\n## Synthetic Claude notes\n\nSynthetic reply brief.");
  for (const bad of ["relative.md", join(dir, "missing.md"), join(dir, "tools.key")]) expect(() => releasedBriefs(h.released, [bad])).toThrow();
});
test("validity requires delivered evidence and allows up to half of evidence calls to miss, excluding actions", async () => {
  const calls = (total: number, missing: number) => Array.from({ length: total }, (_, i) => ({ order: i + 1, name: "desk:quotes", arguments: { symbols: [`SYN${i}`] }, match: i < missing ? "missing" : "exact" }));
  for (const [total, missing, valid] of [[0, 0, false], [1, 1, false], [2, 1, true], [3, 2, false], [4, 2, true], [100, 4, true], [100, 50, true], [100, 51, false]] as const) {
    expect(replayCoverage(calls(total, missing)).valid).toBe(valid);
  }
  const actions = Array.from({ length: 20 }, (_, i) => ({ name: "coplora:send", order: i + 1, match: "missing", arguments: {} }));
  expect(replayCoverage(actions)).toMatchObject({ readCalls: 0, capturedReadCalls: 0, uncapturedCalls: [], valid: false });
  expect(replayCoverage([...calls(3, 2), ...actions]).valid).toBe(false);
  expect(replayCoverage([...calls(2, 1), ...actions])).toMatchObject({ totalCalls: 22, readCalls: 2, capturedReadCalls: 1, valid: true });
  expect(replayCoverage([{ name: "whats_new", match: "exact", projection: { error: "Synthetic failure" } }]).valid).toBe(false);
  const requested = calls(5, 4), h = harness({ calls: requested });
  const result = await runExam(h);
  expect(result).toMatchObject({ completed: true, cases: [{ verdict: "harness-failure" }] });
  expect(h.events).toEqual(["answer", "send"]); expect(h.score()).toContain("invalid");
  expect(h.score()).toContain("More than half of replay evidence calls"); expect(h.score()).toContain("0 failed");
  const record = privateRead(join(readExamState(h.root).days["2031-06-01"]!.runDir, "run.json"));
  expect(record.cases[0].coverage.uncapturedCalls).toEqual(requested.slice(0, 4).map(c => ({ order: c.order, tool: c.name, arguments: c.arguments })));
  expect(readExamState(h.root).lastCompleted?.runDir).toBe(readExamState(h.root).days["2031-06-01"]!.runDir);
  expect(await runExam({ ...h, ifChanged: true, now: h.now + 864e5 })).toEqual({ skipped: "unchanged" });
});
test("uncertain provider and malformed judge effects are handled as invalid and never repeat after restart", async () => {
  for (const fail of ["answer", "judge"]) {
    const h = harness({ fail });
    expect(await runExam(h)).toMatchObject({ completed: true, cases: [{ verdict: "error" }] });
    const before = [...h.events], state = readExamState(h.root), run = Object.values(state.days)[0]!;
    expect(run.status).toBe("completed");
    expect(Object.values(run.effects).some(e => e.status === "uncertain")).toBe(true);
    expect(h.score()).toContain("1 were invalid"); expect(h.score()).toContain("0 failed");
    expect(await runExam({ ...h, ifChanged: true, now: h.now + 864e5 })).toEqual({ skipped: "unchanged" });
    expect(await runExam(h)).toEqual({ skipped: "already-started" });
    expect(h.events).toEqual(before);
    await expect(onceEffect(h.root, state, run, Object.keys(run.effects)[0]!, async () => { throw Error("must never run"); })).rejects.toThrow("already attempted");
  }
});
test("failed private score persistence or uncertain lead delivery consumes the day without advancing the baseline", async () => {
  for (const fail of ["score", "send"]) {
    const h = harness({ fail });
    await expect(runExam(h)).rejects.toThrow("delivery did not complete");
    const before = [...h.events], state = readExamState(h.root), run = Object.values(state.days)[0]!;
    expect(run.status).toBe("uncertain"); expect(state.lastCompleted).toBeUndefined();
    expect(await runExam(h)).toEqual({ skipped: "already-started" });
    expect(h.events).toEqual(before);
    if (fail === "score") {
      expect(h.sends).toEqual([]); expect(h.score()).toBe("Synthetic earlier record.");
    } else expect(run.effects["lead-send"]?.status).toBe("uncertain");
  }
});
test("zero evidence calls or incompatible projections are written as invalid without judging or assigning a score", async () => {
 for (const options of [{ zeroCalls: true }, { calls: [{ name: "write_note", match: "acknowledged", evidence: false, arguments: {} }] }, { fail: "projection" }]) {
  const h = harness(options);
  expect(await runExam(h)).toMatchObject({ completed: true, cases: [{ verdict: "harness-failure" }] });
  expect(h.events).toEqual(["answer", "send"]);
  expect(h.score()).toContain("invalid"); expect(h.score()).toContain("Invalid cases have no judgment score.");
  expect(h.score()).toContain("0 failed");
  expect(readExamState(h.root).lastCompleted).toBeDefined();
  expect(await runExam({ ...h, ifChanged: true, now: h.now + 864e5 })).toEqual({ skipped: "unchanged" });
  expect(await runExam(h)).toEqual({ skipped: "already-started" });
  expect(h.events).toEqual(["answer", "send"]);
 }
});
test("fsynced intent precedes an effect, abandoned intents block retry, malformed state fails closed", async () => {
  const h = harness(), state = { version: 1 as const, days: { "2031-06-01": { status: "intent" as const, runDir: "synthetic", fingerprint: "synthetic", effects: {} } } };
  const run = state.days["2031-06-01"];
  await onceEffect(h.root, state, run, "answer:synthetic", async () => {
    expect(readExamState(h.root).days["2031-06-01"]!.effects["answer:synthetic"]!.status).toBe("intent");
  });
  expect(await runExam(h)).toEqual({ skipped: "already-started" });
  savePrivate(join(h.root, "state.json"), { version: 1, days: { "2031-06-01": { status: "bogus" } } });
  await expect(runExam(h)).rejects.toThrow("Invalid exam"); expect(h.events).toEqual([]);
});
test("only a Codex usage limit hands the judge to the Claude fallback, once, in its own folder", async () => {
  const judges = { judge: { engine: "codex" as const, model: "fixture-judge", effort: "xhigh" }, judgeFallback: { engine: "claude" as const, model: "fixture-fallback", effort: "high" } };
  const ran: string[] = [];
  const limited = await judgeWithFallback(async (choice, folder) => {
    ran.push(`${choice.engine} ${folder}`);
    if (choice.engine === "codex") throw new UsageLimit("limit"); return { text: judgeText(), usage: null };
  }, judges, "/case/judge");
  expect(limited).toMatchObject({ text: judgeText(), fallback: true });
  expect(ran).toEqual(["codex /case/judge", "claude /case/judge-fallback"]);
  ran.length = 0;
  await expect(judgeWithFallback(async (choice, folder) => { ran.push(`${choice.engine} ${folder}`); throw Error("engine failed"); }, judges, "/case/judge")).rejects.toThrow("engine failed");
  expect(ran).toEqual(["codex /case/judge"]);
  const h = harness();
  h.services.judge = async () => ({ text: judgeText(), usage: null, fallback: true });
  expect(await runExam(h)).toMatchObject({ completed: true, cases: [{ verdict: "pass" }] });
  expect(h.score()).toContain(`Judged by the Claude fallback judge because the Codex judge hit its usage limit: ${sample.id}.`);
  expect(privateRead(join(Object.values(readExamState(h.root).days)[0]!.runDir, "run.json")).cases[0].judgedBy).toBe("fallback");
});
test("rejudge judges saved answers into new folders and leaves unanswered cases and the daily state alone", async () => {
  const h = harness({ fail: "judge" }), other = { ...structuredClone(sample), id: "synthetic-other" };
  await runExam({ ...h, cases: [structuredClone(sample), other] });
  const runDir = Object.values(readExamState(h.root).days)[0]!.runDir, stateBefore = readFileSync(join(h.root, "state.json"), "utf8");
  mkdirSync(join(runDir, sample.id, "answer"), { mode: 0o700 });
  savePrivate(join(runDir, sample.id, "answer/run.json"), { completed: true });
  writeFileSync(join(runDir, sample.id, "answer/answer.md"), "Saved synthetic answer.", { mode: 0o600 });
  writeFileSync(join(runDir, sample.id, "calls.jsonl"), JSON.stringify({ order: 1, name: "desk:quotes", arguments: { symbols: ["SYNTA"] }, match: "exact" }) + "\n", { mode: 0o600 });
  const judged: string[] = [], sends: string[] = [];
  const services = {
    async judge(_: ExamCase, answer: string, calls: unknown[], folder: string) { judged.push(folder); expect(answer).toBe("Saved synthetic answer."); expect(calls).toHaveLength(1); return { text: judgeText(), usage: null, fallback: true }; },
    async send(text: string) { sends.push(text); },
  };
  const first = await rejudgeRun({ root: h.root, runDir, services });
  expect(first.cases).toEqual([{ id: sample.id, verdict: "pass", judgedBy: "fallback" }, { id: "synthetic-other", verdict: "error", judgedBy: undefined }]);
  expect(judged).toEqual([join(runDir, sample.id, "judge-rejudge-1")]);
  const score = readFileSync(join(runDir, "score-rejudged.md"), "utf8");
  expect(score).toContain("1 passed"); expect(score).toContain("1 were invalid");
  expect(score).toContain(`This rejudges the run in ${runDir}: only the judge step was repeated`);
  expect(score).toContain("Judged by the Claude fallback judge");
  expect(sends[0]).toContain(join(runDir, "score-rejudged.md"));
  mkdirSync(join(runDir, sample.id, "judge-rejudge-1"));
  await rejudgeRun({ root: h.root, runDir, services });
  expect(judged[1]).toBe(join(runDir, sample.id, "judge-rejudge-2"));
  expect(existsSync(join(runDir, "score-rejudged-2.md"))).toBe(true);
  expect(readFileSync(join(h.root, "state.json"), "utf8")).toBe(stateBefore);
  expect(h.events.filter(e => e === "answer")).toHaveLength(2);
});
test("private override configuration and repeatable case flags", () => {
  const root = temporary(), lead = { host: "test-host", engine: "claude" as const, id: "11111111-1111-4111-8111-111111111111" };
  const settings = { agent: { engine: "claude", model: "fixture", effort: "high" } };
  savePrivate(join(root, "config.json"), settings);
  expect(() => examConfiguration(root)).toThrow("desk.config.json lead");
  config().lead = `https://board.example.org/hosts/${lead.host}/${lead.engine}/${lead.id}`;
  expect(examConfiguration(root).notices).toEqual(lead);
  const triage = { host: "test-host", engine: "codex" as const, id: "22222222-2222-4222-8222-222222222222" };
  config().watchTriage = `https://board.example.org/hosts/${triage.host}/${triage.engine}/${triage.id}`;
  expect(examConfiguration(root).notices).toEqual(triage);
  config().watchTriage = "not a link";
  expect(examConfiguration(root).notices).toEqual(lead);
  config().watchTriage = undefined;
  savePrivate(join(root, "config.json"), { ...settings, lead });
  expect(() => examConfiguration(root)).toThrow("lead now lives in desk.config.json lead");
  savePrivate(join(root, "config.json"), settings);
  expect(examConfiguration(root).judge).toEqual({ engine: "codex", model: "gpt-6-astra", effort: "xhigh" });
  expect(examConfiguration(root).judgeFallback).toEqual({ engine: "claude", model: "opus", effort: "high" });
  savePrivate(join(root, "config.json"), { ...settings, judgeFallback: { engine: "codex", model: "fixture", effort: "high" } });
  expect(() => examConfiguration(root)).toThrow("Invalid exam settings");
  savePrivate(join(root, "config.json"), settings);
  expect(examArgs(["rejudge", "/synthetic/runs/one"])).toMatchObject({ rejudge: "/synthetic/runs/one" });
  expect(() => examArgs(["rejudge", "relative/run"])).toThrow();
  expect(examArgs(["run", "--case", "synthetic-a", "--case", "synthetic-b", "--dry-run"])).toEqual({ ids: ["synthetic-a", "synthetic-b"], dryRun: true, ifChanged: false });
  expect(() => examArgs(["run", "--case", "../private"])).toThrow();
});
test("the real MCP replay records ordered desk and Coplora calls, including misses, with no live operations", async () => {
  const root = temporary(), trace = join(root, "calls.jsonl"), catalog = join(root, "catalog.json"), caseFile = join(root, "case.json");
  savePrivate(caseFile, sample); savePrivate(catalog, [
    { namespace: "desk", name: "quotes", inputSchema: { type: "object", additionalProperties: true } },
    { namespace: "desk", name: "write_note", inputSchema: { type: "object", additionalProperties: true } },
    { namespace: "coplora", name: "topic", inputSchema: { type: "object", additionalProperties: true } },
    { namespace: "coplora", name: "send", inputSchema: { type: "object", additionalProperties: true } },
  ]);
  writeFileSync(trace, "", { mode: 0o600 });
  for (const namespace of ["desk", "coplora"]) {
    const client = new Client({ name: "exam-synthetic-test", version: "1" });
    try {
      await client.connect(new StdioClientTransport({ env: { TMPDIR: process.env.TMPDIR! }, command: process.execPath, args: [resolve(import.meta.dir, "../scripts/exam-replay-mcp.ts"), caseFile, catalog, trace, namespace], stderr: "ignore" }));
      expect((await client.listTools()).tools.map(t => t.name)).toEqual(namespace === "desk" ? ["quotes", "write_note"] : ["topic", "send"]);
      const result = await client.callTool({ name: namespace === "desk" ? "quotes" : "topic", arguments: namespace === "desk" ? { symbols: ["SYNTA"] } : {} });
      expect(result.isError).toBe(namespace === "desk" ? undefined : true);
      const action = await client.callTool({ name: namespace === "desk" ? "write_note" : "send", arguments: { text: "Synthetic new replay action." } });
      expect(action.isError).toBeUndefined(); expect((action.content as any[])[0].text).toContain("no live effect");
      if (namespace === "coplora") {
        const task = await client.callTool({ name: "topic", arguments: { title: "Synthetic task mutation." } });
        expect(task.isError).toBeUndefined();
      }
    } finally { await client.close(); }
  }
  const calls = readFileSync(trace, "utf8").trim().split("\n").map(l => JSON.parse(l));
  expect(calls.map(c => [c.order, c.name, c.match, c.evidence])).toEqual([
    [1, "desk:quotes", "compatible", true], [2, "desk:write_note", "acknowledged", false],
    [3, "coplora:topic", "missing", true], [4, "coplora:send", "acknowledged", false], [5, "coplora:topic", "acknowledged", false],
  ]);
  expect(replayCoverage(calls)).toMatchObject({ totalCalls: 5, readCalls: 2, capturedReadCalls: 1, valid: true });
}, 15000);

test("whats_new replay applies today's compactor, honors detail/peek and records character counts without changing evidence", async () => {
  const root = temporary(), trace = join(root, "calls.jsonl"), catalog = join(root, "catalog.json"), caseFile = join(root, "case.json");
  const full = {
    now: { text: "Synthetic current now page.", generatedAt: "2031-06-01T14:30:00Z" },
    ownerContext: "Synthetic owner context stays whole.", ownerMode: { mode: "normal", note: null },
    book: { first: { body: "Synthetic Book stays whole." }, chapters: [] }, standingPlans: [],
    notes: [{ file: "synthetic.md", title: "Synthetic research", createdAt: "2031-06-01T14:00:00Z", body: "Synthetic research. ".repeat(5000) }],
    ideasLogged: [], openIdeas: { ideas: [] }, account: "unavailable",
    priceWatch: { plans: [], total: 0, delivery: [], deliveryErrors: [], closed: [], receipts: [] },
    marketdataBudget: { usageLast24h: { byJob: [], coverage: {} } },
    alarmDelivery: { unresolved: [] }, alarmReads: { unresolved: [] }, holdingEarningsNext10d: [],
  };
  const text = JSON.stringify(full), response = { content: [{ type: "text", text }] };
  savePrivate(caseFile, { ...sample, captures: [{ name: "mcp__desk__whats_new", arguments: { peek: true }, response }] });
  savePrivate(catalog, [{ namespace: "desk", name: "whats_new", inputSchema: { type: "object", properties: { peek: { type: "boolean" }, detail: { type: "boolean" } } } }]);
  writeFileSync(trace, "", { mode: 0o600 });
  const evidenceBefore = readFileSync(caseFile, "utf8"), client = new Client({ name: "exam-synthetic-projection", version: "1" });
  try {
    await client.connect(new StdioClientTransport({ env: { TMPDIR: process.env.TMPDIR! }, command: process.execPath, args: [resolve(import.meta.dir, "../scripts/exam-replay-mcp.ts"), caseFile, catalog, trace, "desk"], stderr: "ignore" }));
    const compact = await client.callTool({ name: "whats_new", arguments: { peek: false } });
    const compactText = (compact.content as any[])[0].text, payload = JSON.parse(compactText);
    expect(text.length).toBeGreaterThan(55000); expect(compactText.length).toBeLessThanOrEqual(55000);
    expect(payload.ownerContext).toBe(full.ownerContext); expect(payload.book.first).toEqual(full.book.first);
    expect(payload.notes[0].body).toBeUndefined();
    const detail = await client.callTool({ name: "whats_new", arguments: { detail: true, peek: true } });
    expect((detail.content as any[])[0].text).toBe(text);
    const calls = readFileSync(trace, "utf8").trim().split("\n").map(l => JSON.parse(l));
    expect(calls[0]).toMatchObject({ match: "compatible", projection: { code: "current compactWhatsNew", compacted: true, peek: false, charactersBefore: text.length, charactersAfter: compactText.length } });
    expect(calls[1]).toMatchObject({ projection: { compacted: false, peek: true, charactersBefore: text.length, charactersAfter: text.length } });
  } finally { await client.close(); }
  expect(readFileSync(caseFile, "utf8")).toBe(evidenceBefore);
  expect(existsSync(join(root, "state.json"))).toBe(false);
  const incompatible = structuredClone(full) as any; delete incompatible.priceWatch.delivery; delete incompatible.priceWatch.deliveryErrors;
  delete incompatible.alarmDelivery; delete incompatible.alarmReads; delete incompatible.now;
  incompatible.openIdeas.ideas = [
    { id: "synthetic-old-one", symbol: "SYNTA", nextDate: "2031-07-01" },
    { id: "synthetic-old-two", symbol: "SYNTB" },
  ];
  const frozen = { asOf: sample.asOf, captures: [] };
  const historicalResponse = { content: [{ type: "text", text: JSON.stringify(incompatible) }], structuredContent: incompatible };
  const frozenBefore = JSON.stringify(historicalResponse);
  const upgraded = projectReplayResponse("desk:whats_new", { peek: true }, historicalResponse, frozen);
  expect(upgraded.response.isError).toBeUndefined();
  expect(upgraded.projection?.schemaUpgrades).toEqual(["added for current schema: priceWatch.delivery = empty", "added for current schema: priceWatch.deliveryErrors = empty", "added for current schema: alarmDelivery = empty", "added for current schema: alarmReads = empty", "added for current schema: openIdeas.ideas[].createdAt = empty", "added for current schema: now = built from frozen whats_new without an account reply"]);
  expect(incompatible.priceWatch.delivery).toBeUndefined();
  const detailUpgraded = projectReplayResponse("desk:whats_new", { detail: true }, historicalResponse, frozen);
  expect(JSON.parse(detailUpgraded.response.content[0].text).priceWatch.delivery).toEqual([]);
  expect(JSON.parse(detailUpgraded.response.content[0].text).openIdeas.ideas.map((i: any) => i.createdAt)).toEqual(["", ""]);
  for (const section of ["alarmDelivery", "alarmReads"]) {
    expect(JSON.parse(detailUpgraded.response.content[0].text)[section]).toMatchObject({ status: "incomplete", unresolved: [] });
    expect(detailUpgraded.response.structuredContent[section]).toMatchObject({ status: "incomplete", unresolved: [] });
  }
  expect(JSON.stringify(historicalResponse)).toBe(frozenBefore);
  expect(projectReplayResponse("desk:whats_new", {}, response, frozen).projection?.schemaUpgrades).toEqual([]);
  const aliases = structuredClone(full) as any;
  aliases.openIdeas.ideas = [
    { id: "synthetic-at", at: "2031-06-01T12:00:00Z" },
    { id: "synthetic-created", created: "2031-05-01T12:00:00Z" },
    { id: "synthetic-created-at", created_at: "2031-04-01T12:00:00Z" },
    { id: "synthetic-existing", createdAt: "2031-03-01T12:00:00Z", at: "2031-01-01T12:00:00Z" },
  ];
  const aliasesResponse = projectReplayResponse("whats_new", { detail: true }, { content: [{ type: "text", text: JSON.stringify(aliases) }] }, frozen);
  expect(JSON.parse(aliasesResponse.response.content[0].text).openIdeas.ideas.map((i: any) => i.createdAt)).toEqual([
    "2031-06-01T12:00:00Z", "2031-05-01T12:00:00Z", "2031-04-01T12:00:00Z", "2031-03-01T12:00:00Z",
  ]);
  expect(aliasesResponse.projection?.schemaUpgrades).toEqual([
    "added for current schema: openIdeas.ideas[].createdAt = from at",
    "added for current schema: openIdeas.ideas[].createdAt = from created",
    "added for current schema: openIdeas.ideas[].createdAt = from created_at",
  ]);
  expect(aliases.openIdeas.ideas[0].createdAt).toBeUndefined();
  aliases.openIdeas.ideas[0].at = 1000;
  expect(projectReplayResponse("whats_new", {}, { content: [{ type: "text", text: JSON.stringify(aliases) }] }, frozen).projection?.error).toBeTypeOf("string");
  const malformed = structuredClone(full) as any; malformed.alarmDelivery = null;
  expect(projectReplayResponse("whats_new", {}, { content: [{ type: "text", text: JSON.stringify(malformed) }] }, frozen).projection?.error).toBeTypeOf("string");
  delete incompatible.ideasLogged;
  const bad = projectReplayResponse("desk:whats_new", { peek: true }, { content: [{ type: "text", text: JSON.stringify(incompatible) }] }, frozen);
  expect(bad.response.isError).toBe(true); expect(bad.projection?.error).toBeTypeOf("string");
  expect(bad.projection?.compacted).toBe(false); expect(bad.projection?.charactersAfter).toBeUndefined();
}, 15000);

test("whats_new replay builds a missing now page from the case's own frozen evidence and never the live data folder", () => {
  const root = temporary(), saved = { dataDir: config().dataDir };
  mkdirSync(join(root, "book"));
  writeFileSync(join(root, "owner.md"), "## Live rule 2031-05-01\nLIVE-ONLY owner text.\n");
  writeFileSync(join(root, "book", "now.md"), "LIVE-ONLY page\n");
  writeFileSync(join(root, "ideas.jsonl"), "");
  const payload: any = {
    ownerContext: "## Synthetic rule 2031-05-20\nKeep the synthetic fund core.\n", ownerMode: { mode: "normal", timeZone: "Europe/Berlin" },
    standingPlans: [], notes: [], openIdeas: { ideas: [] }, account: "unavailable",
    priceWatch: { plans: [], total: 0, delivery: [], deliveryErrors: [], closed: [], receipts: [] },
    marketdataBudget: { usageLast24h: { byJob: [], coverage: {} } }, alarmDelivery: { unresolved: [] }, alarmReads: { unresolved: [] },
    ideasLogged: [
      { id: "syn-1", createdAt: "2031-05-30T10:00:00Z", source: "interactive", origin: "owner", symbol: "SYNTA", action: "hold", thesis: "Synthetic owner keeps it.", horizonDays: 90 },
      { id: "syn-2", createdAt: "2031-05-30T11:00:00Z", source: "interactive", origin: "owner", amends: "outside-window", symbol: "SYNTB", action: "sell", thesis: "Amends an idea outside the window." },
      { id: "syn-3", createdAt: "2031-06-01T16:00:00Z", source: "interactive", origin: "owner", symbol: "SYNTA", action: "sell", thesis: "Logged after this read." },
    ],
    holdingEarningsNext10d: [{ symbol: "SYNTA", reportDate: "2031-06-05", dateSource: "issuer", dateStatus: "confirmed" }],
  };
  const reply = (asOf: string, weight: number) => ({ content: [{ type: "text", text: JSON.stringify({ asOf, baseCurrency: "USD", cashPct: 90 - weight,
    holdings: [{ symbol: "SYNTA", currency: "USD", weightPct: weight, quantity: 10, last: 50 }, { symbol: "SYNTB", currency: "USD", weightPct: 10, quantity: 5, last: 20 }] }) }] });
  const frozenRead = (body: any) => ({ content: [{ type: "text", text: JSON.stringify(body) }] });
  const whatsNew = { name: "mcp__desk__whats_new", arguments: {}, at: "2031-06-01T14:00:00Z", response: frozenRead(payload) };
  const captures = [
    { name: "mcp__desk__account", arguments: {}, at: "2031-06-01T13:00:00Z", response: reply("2031-06-01T13:00:00Z", 60) },
    whatsNew,
    { name: "mcp__desk__account", arguments: {}, at: "2031-06-01T15:00:00Z", response: reply("2031-06-01T15:00:00Z", 80) },
  ];
  const frozen = { asOf: sample.asOf, captures, captureIndex: 1 };
  try {
    config().dataDir = root;
    const run = () => projectReplayResponse("desk:whats_new", { detail: true }, whatsNew.response, frozen);
    const first = run(), now = JSON.parse(first.response.content[0].text).now;
    expect(first.projection?.schemaUpgrades.at(-1)).toBe("added for current schema: now = built from frozen whats_new and account reply of 2031-06-01T13:00:00Z");
    expect(now.generatedAt).toBe("2031-06-01T14:00:00Z");
    expect(now.text).toStartWith("Generated 2031-06-01T14:00:00Z from account reading 2031-06-01T13:00:00Z");
    expect(now.text).toContain("(SYNTA), 60%");
    expect(now.text).toContain("you, 2031-05-30: hold");
    expect(now.text).toContain("results 2031-06-05 issuer-confirmed");
    expect(now.text).toContain("Synthetic rule 2031-05-20");
    for (const absent of ["LIVE-ONLY", "Logged after this read", "Amends an idea", "2031-06-01: sell"]) expect(now.text).not.toContain(absent);
    expect(run().response.content[0].text).toBe(first.response.content[0].text);
    expect(readdirSync(root).sort()).toEqual(["book", "ideas.jsonl", "owner.md"]);
    expect(readdirSync(join(root, "book"))).toEqual(["now.md"]);
    expect(readFileSync(join(root, "book", "now.md"), "utf8")).toBe("LIVE-ONLY page\n");

    const withBook = { ...payload, book: { chapters: [{ path: "synthetic.md" }, { path: "other.md" }],
      first: [{ path: "synthetic.md", truncated: false, now: '```labels\n[{"symbol":"SYNTA","label":"core","call":"Keep the synthetic core."}]\n```' }] } };
    const booked = JSON.parse(projectReplayResponse("desk:whats_new", { detail: true }, frozenRead(withBook), frozen).response.content[0].text).now.text;
    expect(booked).toContain("(SYNTA), 60%, core");

    const current = { ...payload, now: { text: "Synthetic current page.", generatedAt: "2031-06-01T13:30:00Z" } };
    const kept = projectReplayResponse("desk:whats_new", { detail: true }, frozenRead(current), frozen);
    expect(JSON.parse(kept.response.content[0].text).now).toEqual(current.now);
    expect(kept.projection?.schemaUpgrades.some(u => u.includes(" now = "))).toBe(false);

    const bare = projectReplayResponse("desk:whats_new", { detail: true }, whatsNew.response, { asOf: sample.asOf, captures: [whatsNew], captureIndex: 0 });
    const bareText = JSON.parse(bare.response.content[0].text).now.text;
    expect(bare.projection?.schemaUpgrades.at(-1)).toBe("added for current schema: now = built from frozen whats_new without an account reply");
    expect(bareText).toContain("from account reading unavailable");
    expect(bareText).toContain("Cash: unavailable");
    expect(bareText).not.toContain("(SYNTA)");
  } finally { config().dataDir = saved.dataDir; }
});

test("an old symbol reply gains the company's Book page only from frozen reads made before the scenario", () => {
  const text = (value: unknown) => ({ content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value) }] });
  const capture = (name: string, args: Record<string, unknown>, at: string, body: string) => ({ name, arguments: args, at, requestedAt: at, response: text(body) });
  const captures = [
    capture("Bash", { command: "cd ~/.oml-desk/book && sed -n '1,60p' names/FICX.md" }, "2031-03-01T10:00:00Z", "## Now\nHold Fictex."),
    capture("Read", { file_path: "/srv/demo/.oml-desk/book/names/FICX.md" }, "2031-03-01T11:00:00Z", "## Decided\n- kept"),
    capture("Bash", { command: "cd /srv/demo/.oml-desk/book/names && python3 -I -c 'edit FICX.md' > names/FICX.md" }, "2031-03-01T11:30:00Z", "edited"),
    capture("Read", { file_path: "/srv/demo/.oml-desk/book/names/FICXY.md" }, "2031-03-01T11:40:00Z", "other company"),
    capture("Read", { file_path: "/srv/demo/.oml-desk/book/names/FICX.md" }, "2031-03-01T13:00:00Z", "after the scenario"),
  ];
  const frozen = { asOf: "2031-03-01T12:00:00Z", captures: captures as any };
  const reply = text({ symbol: "FICX", price: 10 });
  const upgraded = projectReplayResponse("desk:symbol", { symbol: "FICX" }, reply, frozen);
  const book = JSON.parse(upgraded.response.content[0].text).book;
  expect(book).toMatchObject({ path: "names/FICX.md", truncated: true });
  expect(book.now).toContain("Hold Fictex."); expect(book.now).toContain("- kept");
  expect(book.now).not.toContain("edited"); expect(book.now).not.toContain("other company"); expect(book.now).not.toContain("after the scenario");
  expect(upgraded.projection?.schemaUpgrades).toHaveLength(1);
  // No frozen read, a reply that already has the field, or an error reply: unchanged.
  expect(projectReplayResponse("desk:symbol", { symbol: "FICZ" }, reply, frozen).response).toBe(reply);
  const current = text({ symbol: "FICX", book: { unavailable: "none" } });
  expect(projectReplayResponse("desk:symbol", { symbol: "FICX" }, current, frozen).response).toBe(current);
  const failed = { isError: true, content: [{ type: "text", text: "failed" }] };
  expect(projectReplayResponse("desk:symbol", { symbol: "FICX" }, failed, frozen).response).toBe(failed);
});
