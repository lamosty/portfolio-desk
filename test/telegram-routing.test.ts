import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync, cpSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ROOT } from "../src/config";
import { allowanceInsufficient, parseFallback, ROUTING_GUARD, sharedAllowanceDelta, usageReader, validateAllowance } from "../src/telegram-routing";
import { cliEvidence, finishTelegramEvidence, recordTelegramEvidence, EVIDENCE_TIMEOUT_SECONDS, telegramJobEvidence, type TelegramMeta } from "../scripts/telegram-evidence";

const instant = Date.parse("2026-10-13T12:00:00Z");
function observation(now = instant, used = 52) {
  return { source: "shared-claude", collectedAt: new Date(now - 300_000).toISOString(), readAt: new Date(now).toISOString(), windows: [
    { limitId: "five_hour", usedPercent: used, resetsAt: new Date(now + 3600_000).toISOString() },
    { limitId: "seven_day", usedPercent: 52, resetsAt: new Date(now + 86400_000).toISOString() },
  ] };
}
test("fallback is optional, complete and non-echoing; xhigh remains xhigh", () => {
  expect(parseFallback()).toBeNull();
  expect(parseFallback("codex", "fixture-fallback", "xhigh")).toEqual({ engine: "codex", model: "fixture-fallback", effort: "xhigh" });
  for (const args of [["private-value"], ["codex", "fixture"], ["codex", "fixture", "private-value"], ["codex", "private value", "high"], ["", "", ""]]) {
    try { parseFallback(...args as [string, string, string]); throw new Error("expected rejection"); }
    catch (error) { expect(String(error)).toContain("must be set together"); expect(String(error)).not.toContain("private-value"); expect(String(error)).not.toContain("private value"); }
  }
});

test("dated allowance validates both windows and rejects stale, malformed, reversed or reset-expired evidence", () => {
  const value = observation();
  expect(validateAllowance(value, instant)).toMatchObject({ status: "known", sourceAgeSeconds: 300, collectedAt: value.collectedAt, readAt: value.readAt });
  expect(allowanceInsufficient(validateAllowance(observation(instant, 98.99), instant), "claude")).toBe(false);
  expect(allowanceInsufficient(validateAllowance(observation(instant, 99), instant), "claude")).toBe(true);
  expect(allowanceInsufficient(validateAllowance(observation(instant, 100), instant), "codex")).toBe(false);
  expect(ROUTING_GUARD).toMatchObject({ usedPercent: 99, provisional: true, basis: "near_full_operational_guard" });
  const invalid = [null, {}, { ...value, windows: [value.windows[0], value.windows[0]] }, { ...value, collectedAt: "2026-02-30T12:00:00Z" },
    { ...value, collectedAt: new Date(instant - 900_001).toISOString() }, { ...value, readAt: new Date(instant - 60_001).toISOString() },
    { ...value, collectedAt: new Date(instant + 1).toISOString() }, { ...value, windows: value.windows.map(w => ({ ...w, resetsAt: new Date(instant).toISOString() })) },
    ...["99", -1, 101, NaN].map(usedPercent => ({ ...value, windows: value.windows.map(w => ({ ...w, usedPercent })) }))];
  for (const v of invalid) { const checked = validateAllowance(v, instant); expect(checked.status).toBe("unknown"); expect(allowanceInsufficient(checked, "claude")).toBe(false); }
  expect(validateAllowance({ ...value, collectedAt: new Date(instant - 900_000).toISOString() }, instant).status).toBe("known");
  const after = validateAllowance(observation(instant, 54), instant);
  expect(sharedAllowanceDelta(validateAllowance(value, instant), after)?.[0]).toMatchObject({ usedPercentDelta: 2, resetChanged: false });
  expect(sharedAllowanceDelta(validateAllowance(null, instant), after)).toBeNull();
});

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "desk-routing-")), data = join(dir, "data"), bin = join(dir, ".local/bin");
  mkdirSync(bin, { recursive: true }); mkdirSync(join(data, "telegram/media"), { recursive: true, mode: 0o700 });
  symlinkSync(process.execPath, join(bin, "bun"));
  const env: NodeJS.ProcessEnv = { DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!, DESK_TELEGRAM_BOT_TOKEN: "synthetic-routing-token-do-not-log", HOME: dir, PATH: bin + ":/usr/bin:/bin", DESK_DATA_DIR: data, OML_DIR: join(dir, "legacy") };
  return { dir, data, bin, env, clean: () => rmSync(dir, { recursive: true, force: true }) };
}
async function command(args: string[], env: NodeJS.ProcessEnv) {
  const child = Bun.spawn(args, { cwd: ROOT, env: { TMPDIR: process.env.TMPDIR!, ...env }, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, status] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { stdout, stderr, status };
}
function readerScript(path: string, content: string) { writeFileSync(path, "#!/bin/sh\n" + content, { mode: 0o700 }); }

test("reader passes no arguments, reuses a validated read without renewing collection, refreshes and bounds failures", async () => {
  const f = fixture(), reader = join(f.bin, "reader"), count = join(f.dir, "reader-calls"), json = join(f.dir, "allowance.json");
  try {
    writeFileSync(json, JSON.stringify(observation(Date.now())));
    readerScript(reader, `test "$#" = 0 || exit 1\nprintf x >> '${count}'\nprintf 'ignored private stderr' >&2\ncat '${json}'\n`);
    const signal = new AbortController().signal, read = usageReader(reader), first = await read(signal), second = await read(signal);
    expect(first.status).toBe("known"); expect(second).toMatchObject({ status: "known", reused: true, collectedAt: first.collectedAt, readAt: first.readAt });
    expect(readFileSync(count, "utf8")).toBe("x");
    await read(signal, true); expect(readFileSync(count, "utf8")).toBe("xx");
    writeFileSync(json, JSON.stringify(observation(Date.now() - 901_000, 100)));
    expect((await read(signal, true)).status).toBe("unknown");
    readerScript(reader, "printf '{broken'; exit 1\n"); expect((await read(signal, true)).reason).toBe("reader_failed");
    readerScript(reader, "head -c 20000 /dev/zero\n"); expect((await read(signal, true)).status).toBe("unknown");
    readerScript(reader, "sleep 30\n"); const abort = new AbortController(), start = Date.now(); setTimeout(() => abort.abort(), 50);
    expect((await read(abort.signal, true)).reason).toBe("cancelled"); expect(Date.now() - start).toBeLessThan(2500);
    expect((await usageReader(join(f.bin, "missing"))(signal)).status).toBe("unknown");
  } finally { f.clean(); }
}, 8000);

test("CLI evidence retains only reported model and numeric usage, never arbitrary log material", () => {
  expect(cliEvidence("claude", JSON.stringify({ type: "result", model: "fixture-reported", usage: { input_tokens: 10, output_tokens: 4, private: "must-not-copy" }, total_cost_usd: 0.1 }))).toMatchObject({ model: "fixture-reported", usage: { inputTokens: 10, outputTokens: 4, costUsd: 0.1 } });
  expect(cliEvidence("codex", 'model: fixture-codex\nuser\nmodel: forged\n{"type":"turn.completed","usage":{"input_tokens":8,"output_tokens":3}}\ntokens used\n11\n')).toMatchObject({ model: "fixture-codex", usage: { inputTokens: 8, outputTokens: 3, totalTokens: 11 } });
  expect(cliEvidence("opencode", '{"type":"step_finish","part":{"tokens":{"input":5,"output":2},"cost":0.2}}')).toMatchObject({ model: undefined, usage: { inputTokens: 5, outputTokens: 2, costUsd: 0.2 } });
  expect(cliEvidence("claude", 'null\n{"type":"result","usage":{"input_tokens":-1,"output_tokens":"private"}}\n')).toMatchObject({ model: undefined, usage: null });
});

const fakeEngine = `#!/usr/bin/env bun
import {appendFileSync,readFileSync,writeFileSync} from 'node:fs';
const args=process.argv.slice(2),engine=process.env.DESK_JOB_ENGINE!,mode=process.env.FIXTURE_MODE!,input=await Bun.stdin.text();
const draft=engine==='claude'?JSON.parse(args[args.indexOf('--mcp-config')+1]).mcpServers.desk.args.at(-1):args.find(a=>a.includes('mcp_servers='))!.match(/"serve","([^"]+)"/)![1];
const id=engine==='claude'?'primary':'fallback';
appendFileSync(draft+'/ideas.jsonl',JSON.stringify({id,origin:'synthetic',model:'fixture',action:'hold'})+'\\n');
writeFileSync(draft+'/notes/'+id+'.md','---\\ntitle: "Synthetic '+id+'"\\ncreatedAt: 2026-10-13T12:00:00Z\\nsource: background\\njob: reply\\nmodel: fixture\\nsymbols: []\\nsources: []\\nideaIds: ["'+id+'"]\\n---\\nSynthetic evidence.\\n');
const streamed=args.includes('stream-json');
const imageCount=engine==='claude'?(streamed?JSON.parse(input).message.content.filter(b=>b.type==='image').length:0):args.filter(a=>a==='--image').length;
const effort=engine==='claude'?args[args.indexOf('--effort')+1]:args.find(a=>a.startsWith('model_reasoning_effort='));
appendFileSync(process.env.FIXTURE_CALLS!,JSON.stringify({engine,draft,imageCount,effort,contextPresent:input.includes('Synthetic caption.'),hooksDisabled:args.includes('--restricted'),hiddenRoutingSettings:!process.env.DESK_TELEGRAM_USAGE_READER&&!process.env.DESK_TELEGRAM_FALLBACK_ENGINE&&!process.env.DESK_TELEGRAM_RUN_META})+'\\n');
if(mode==='hang'){await Bun.sleep(30000);}
if(mode==='timeout'||engine==='codex'&&mode==='fallback-timeout')process.exit(124);
if(mode==='raw4')process.exit(4);
if(mode==='generic'||engine==='codex'&&mode==='fallback-generic')process.exit(1);
const limit=(engine==='claude'&&['limit','both','fallback-generic','fallback-timeout','fallback-empty'].includes(mode))||(engine==='codex'&&mode==='both');
if(engine==='claude'){
 const event={type:'result',is_error:limit||mode==='image-failure',result:limit?"You've hit your limit · resets tomorrow":mode==='image-failure'?'Image input failed.':'Synthetic answer.',model:'fixture-primary-reported',usage:{input_tokens:12,output_tokens:4,cache_read_input_tokens:20},total_cost_usd:0.01};
 if(streamed)console.log(JSON.stringify({type:'system',subtype:'init',model:'fixture-primary-reported'}));
 console.log(JSON.stringify(event));
}else if(limit){console.log("ERROR: You've hit your usage limit. Try again tomorrow.");}
else{writeFileSync(args[args.indexOf('--output-last-message')+1],mode==='fallback-empty'?'':'Synthetic answer.');console.log('model: fixture-fallback-reported\\nuser\\nSynthetic trace.\\ntokens used\\n16');}
`;
function setupEngine(f: ReturnType<typeof fixture>, images = false) {
  for (const engine of ["claude", "codex"]) writeFileSync(join(f.bin, engine), fakeEngine, { mode: 0o700 });
  const context = join(f.data, "telegram/context.json"), invoke = join(f.dir, "invoke.ts"), calls = join(f.dir, "calls.jsonl"), caps = join(f.dir, "caps.jsonl");
  const media = [];
  if (images) {
    const path = join(f.data, "telegram/media/1700000000-abcdef.png");
    writeFileSync(path, Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a9JkAAAAASUVORK5CYII=", "base64"), { mode: 0o600 });
    media.push({ kind: "image", path, mimeType: "image/png" });
  }
  writeFileSync(context, JSON.stringify({ thread: [], newMessages: [{ direction: "in", text: "Synthetic caption.", media }] }), { mode: 0o600 });
  // FIXTURE_DEADLINE_ON_CALL injects the trigger deadline's timer: runJobReply's first AbortSignal.timeout records the
  // milliseconds it asked for and expires as soon as the primary engine has logged its call, so expiry is tested
  // after the primary started, without racing process start-up against a short wall-clock deadline.
  writeFileSync(invoke, `import {runJobReply} from ${JSON.stringify(join(ROOT, "scripts/telegram-listen.ts"))};
import {appendFileSync,existsSync,readFileSync} from 'node:fs';
const c=new AbortController();if(process.env.FIXTURE_ABORT){setTimeout(()=>c.abort(),250);}
const timerLog=process.env.FIXTURE_DEADLINE_ON_CALL,callLog=process.env.FIXTURE_CALLS!;
if(timerLog){const real=AbortSignal.timeout;AbortSignal.timeout=(ms)=>{AbortSignal.timeout=real;appendFileSync(timerLog,JSON.stringify(ms)+'\\n');const d=new AbortController();
const poll=setInterval(()=>{if(existsSync(callLog)&&readFileSync(callLog,'utf8').trim()){clearInterval(poll);d.abort(new DOMException('The operation timed out.','TimeoutError'));}},5);return d.signal;};}
try{process.stdout.write(JSON.stringify(await runJobReply(process.argv[2]!,c.signal)));}catch{process.stdout.write(JSON.stringify({thrown:true}));}`);
  writeFileSync(join(f.bin, "timeout"), `#!/usr/bin/env bun
import {appendFileSync} from 'node:fs';const args=process.argv.slice(2);while(args[0]?.startsWith('--'))args.shift();appendFileSync(process.env.FIXTURE_CAPS!,JSON.stringify(args.shift())+'\\n');const p=Bun.spawn(args,{stdin:'inherit',stdout:'inherit',stderr:'inherit'});process.exit(await p.exited);`, { mode: 0o700 });
  Object.assign(f.env, { DESK_JOB_ENGINE: "claude", DESK_JOB_MODEL: "fixture-primary", DESK_JOB_EFFORT: "xhigh", DESK_TELEGRAM_REPLY_MINUTES: "10",
    DESK_TELEGRAM_FALLBACK_ENGINE: "codex", DESK_TELEGRAM_FALLBACK_MODEL: "fixture-fallback", DESK_TELEGRAM_FALLBACK_EFFORT: "xhigh", FIXTURE_CALLS: calls, FIXTURE_CAPS: caps });
  return { context, invoke, calls, caps };
}
const rows = (file: string) => existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line)).filter(row => !row.journalKind) : [];
function assertNoToken(dir: string) {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) { if (name !== "job-drafts") assertNoToken(path); }
    else if (/\.(log|jsonl|json)$/.test(name)) expect(readFileSync(path, "utf8")).not.toContain("synthetic-routing-token-do-not-log");
  }
}
function saveProof(name: string, f: ReturnType<typeof fixture>, detail: unknown) {
  assertNoToken(f.data);
  const proof = process.env.TELEGRAM_ROUTING_PROOF_DIR;
  if (!proof) return;
  const dest = join(proof, name); mkdirSync(dest, { recursive: true, mode: 0o700 });
  rmSync(join(dest, "data"), { recursive: true, force: true });
  cpSync(f.data, join(dest, "data"), { recursive: true, dereference: true });
  writeFileSync(join(dest, "result.json"), JSON.stringify(detail, null, 2), { mode: 0o600 });
}

test("agreed trigger uses the current reply route, isolated fallback, whole answer and one shared deadline", async () => {
  const f = fixture(), p = setupEngine(f, false);
  try {
    writeFileSync(p.context, JSON.stringify({ kind: "agreed_price_trigger", batchId: "synthetic-batch", packets: [{ key: "synthetic-trigger" }], deadlineAt: new Date(Date.now() + 20_000).toISOString() }));
    const result = await command([process.execPath, p.invoke, p.context], { ...f.env, FIXTURE_MODE: "limit" });
    expect(result.status).toBe(0); expect(result.stderr).toBe(""); expect(JSON.parse(result.stdout)).toEqual({ text: "Synthetic answer.\n\nAnswered by Codex / fixture-fallback.", exitCode: 0 });
    const calls = rows(p.calls), runs = rows(join(f.data, "logs/runs.jsonl"));
    expect(calls.map(c => c.engine)).toEqual(["claude", "codex"]); expect(new Set(calls.map(c => c.draft)).size).toBe(2);
    expect(runs.every(r => r.job === "price-alert" && r.telegram.replyMinutes === 5 && r.telegram.input.trigger && !r.telegram.input.text && !r.telegram.input.image)).toBe(true);
    expect(runs[1].telegram.contextKind).toBe("agreed_price_trigger"); expect(runs[1].telegram.triggerBatchId).toBe("synthetic-batch");
    expect(rows(join(f.data, "ideas.jsonl")).map(i => i.id)).toEqual(["fallback"]);
  } finally { f.clean(); }
});
test("trigger expiry cancels the primary without restarting a fallback or publishing its draft", async () => {
  const f = fixture(), p = setupEngine(f, false), timerLog = join(f.dir, "deadline-timer.jsonl");
  try {
    // A deadline 60 s out is never reached during start-up; the injected timer expires it once the primary has started.
    writeFileSync(p.context, JSON.stringify({ kind: "agreed_price_trigger", batchId: "expiry", packets: [{ key: "synthetic" }], deadlineAt: new Date(Date.now() + 60_000).toISOString() }));
    const result = await command([process.execPath, p.invoke, p.context], { ...f.env, FIXTURE_MODE: "hang", FIXTURE_DEADLINE_ON_CALL: timerLog });
    expect(JSON.parse(result.stdout).exitCode).toBe(143); expect(rows(p.calls)).toHaveLength(1);
    // The timer came from deadlineAt, not the five-minute reply cap.
    const timers = rows(timerLog); expect(timers).toHaveLength(1); expect(timers[0]).toBeGreaterThan(0); expect(timers[0]).toBeLessThanOrEqual(60_000);
    expect(rows(join(f.data, "ideas.jsonl"))).toEqual([]);
    expect(rows(join(f.data, "logs/runs.jsonl")).at(-1).telegram.contextKind).toBe("agreed_price_trigger");
  } finally { f.clean(); }
});

for (const images of [false, true]) test(`recognized limit falls back once with independent drafts, native images=${images}, single publication and correlated evidence`, async () => {
  const f = fixture(), p = setupEngine(f, images);
  try {
    const result = await command([process.execPath, p.invoke, p.context], { ...f.env, FIXTURE_MODE: "limit" });
    expect(result).toEqual({ stdout: '{"text":"Synthetic answer.\\n\\nAnswered by Codex / fixture-fallback.","exitCode":0}', stderr: "", status: 0 });
    const calls = rows(p.calls), runs = rows(join(f.data, "logs/runs.jsonl"));
    expect(calls.map(c => c.engine)).toEqual(["claude", "codex"]); expect(new Set(calls.map(c => c.draft)).size).toBe(2);
    expect(calls.every(c => c.imageCount === Number(images) && c.contextPresent && c.hiddenRoutingSettings)).toBe(true);
    expect(calls[0].effort).toBe("xhigh"); expect(calls[1].effort).toBe('model_reasoning_effort="xhigh"'); expect(calls[0].hooksDisabled).toBe(true);
    expect(rows(join(f.data, "ideas.jsonl")).map(i => i.id)).toEqual(["fallback"]);
    expect(readdirSync(join(f.data, "notes"))).toEqual(["fallback.md"]);
    expect(existsSync(calls[0].draft)).toBe(true); expect(rows(join(calls[0].draft, "ideas.jsonl")).map(i => i.id)).toEqual(["primary"]);
    expect(existsSync(join(calls[0].draft, "notes/primary.md"))).toBe(true); expect(existsSync(calls[1].draft)).toBe(false);
    expect(runs).toHaveLength(2); expect(runs.map(r => r.exitCode)).toEqual([4, 0]); expect(runs.map(r => r.model)).toEqual(["fixture-primary-reported", "fixture-fallback-reported"]);
    expect(runs.every(r => r.effort === "xhigh" && r.telegram.input.image === images && r.telegram.input.text)).toBe(true);
    expect(runs[0].telegram.answerId).toBe(runs[1].telegram.answerId); expect(runs[1].telegram).toMatchObject({ routeReason: "recognized_limit", answer: { attempts: 2 }, modelBasis: "cli", effortBasis: "argument" });
    expect(runs.every(r => Number.isFinite(r.telegram.elapsedMs) && r.telegram.elapsedMs >= 0 && r.telegram.replyMinutes === 10)).toBe(true);
    expect(runs[0].telegram.cliUsage).toMatchObject({ inputTokens: 12, outputTokens: 4, cacheReadTokens: 20 });
    expect(rows(p.caps)).toEqual(["10m", "10m", "15s", "10m", "10m", "15s"]);
    expect(statSync(join(f.data, "telegram/attempts")).mode & 0o777).toBe(0o700); expect(readdirSync(join(f.data, "telegram/attempts"))).toEqual([]);
    saveProof(images ? "image-limit" : "text-limit", f, { result, calls, runs, caps: rows(p.caps) });
  } finally { f.clean(); }
}, 15_000);

for (const mode of ["success", "both", "generic", "timeout", "raw4", "image-failure", "hang"]) test(`routing does not duplicate/retry beyond its boundary: ${mode}`, async () => {
  const f = fixture(), p = setupEngine(f, mode === "image-failure");
  try {
    const result = await command([process.execPath, p.invoke, p.context], { ...f.env, FIXTURE_MODE: mode, ...(mode === "hang" ? { FIXTURE_ABORT: "1" } : {}) });
    expect(result.status).toBe(0); expect(result.stderr).toBe("");
    const runs = rows(join(f.data, "logs/runs.jsonl")), calls = rows(p.calls), expected = mode === "both" ? 2 : 1;
    expect(runs).toHaveLength(expected); expect(calls.length).toBeLessThanOrEqual(expected);
    expect(JSON.parse(result.stdout).exitCode).toBe(mode === "success" ? 0 : mode === "both" ? 4 : mode === "timeout" ? 124 : mode === "hang" ? 143 : 1);
    if (mode !== "success") { expect(rows(join(f.data, "ideas.jsonl"))).toEqual([]); expect(readdirSync(join(f.data, "notes"))).toEqual([]); }
    expect(runs.at(-1).telegram.answer.attempts).toBe(expected);
    saveProof(mode, f, { result, runs, calls });
  } finally { f.clean(); }
}, 10_000);

for (const quota of ["near-full", "weekly-full", "available", "stale", "reset", "malformed"]) test(`quota preflight ${quota}: known near-full only selects fallback; unknown tries primary`, async () => {
  const f = fixture(), p = setupEngine(f), reader = join(f.bin, "reader"), json = join(f.dir, "allowance.json");
  try {
    const value = observation(Date.now(), quota === "available" ? 98 : 99);
    if (quota === "weekly-full") { value.windows[0]!.usedPercent = 10; value.windows[1]!.usedPercent = 99; }
    if (quota === "stale") value.collectedAt = new Date(Date.now() - 901_000).toISOString();
    if (quota === "reset") value.windows[0]!.resetsAt = new Date(Date.now() - 1).toISOString();
    writeFileSync(json, quota === "malformed" ? '{"source":"wrong"}' : JSON.stringify(value)); readerScript(reader, `test "$#" = 0 || exit 1\ncat '${json}'\n`);
    const result = await command([process.execPath, p.invoke, p.context], { ...f.env, FIXTURE_MODE: "success", DESK_TELEGRAM_USAGE_READER: reader });
    expect(result.status).toBe(0); expect(JSON.parse(result.stdout).exitCode).toBe(0);
    const runs = rows(join(f.data, "logs/runs.jsonl")); expect(runs).toHaveLength(1); expect(runs[0].engine).toBe(["near-full", "weekly-full"].includes(quota) ? "codex" : "claude");
    const evidence = runs[0].telegram;
    expect(evidence.routeReason).toBe(["near-full", "weekly-full"].includes(quota) ? "allowance_insufficient" : quota === "available" ? "primary_allowance_available" : "usage_unknown_try_primary");
    expect(evidence.sharedAllowanceNotice).toContain("not exact Telegram attribution");
    if (["near-full", "weekly-full", "available"].includes(quota)) { expect(evidence.allowanceBefore.sourceAgeSeconds).toBeGreaterThanOrEqual(300); expect(evidence.allowanceBefore.collectedAt).toBe(value.collectedAt); expect(evidence.sharedAllowanceDelta[0].usedPercentDelta).toBe(0); }
    saveProof("quota-" + quota, f, { result, runs, calls: rows(p.calls) });
  } finally { f.clean(); }
}, 10_000);

test("evidence completion preserves unrelated ledger lines and updates one matching attempt", () => {
  const f = fixture();
  try {
    mkdirSync(join(f.data, "logs")); const file = join(f.data, "logs/runs.jsonl"), metaFile = join(f.dir, "meta.json");
    const unrelated = ' {"job":"other","kept":"exact spacing"}';
    writeFileSync(file, unrelated + '\n' + JSON.stringify({ job: "reply", notePaths: ["notes/fallback.md"], telegram: { answerId: "synthetic-id", attempt: 1, cliUsage: { inputTokens: 10 } } }) + '\n');
    const meta: TelegramMeta = { dataDir: f.data, telegram: { answerId: "synthetic-id", attempt: 1, role: "primary", routeReason: "usage_unknown_try_primary", choice: { engine: "claude", model: null, effort: null }, input: { text: true, image: false }, guard: ROUTING_GUARD, allowanceBefore: validateAllowance(null), sharedAllowanceNotice: "shared", startedAt: "2026-10-13T12:00:00Z", elapsedMs: 10 } };
    writeFileSync(metaFile, JSON.stringify(meta)); finishTelegramEvidence(metaFile);
    expect(readFileSync(file, "utf8").split('\n')[0]).toBe(unrelated);
    const recorded = rows(file); expect(recorded).toHaveLength(2); expect(recorded[1]).toMatchObject({ notePaths: ["notes/fallback.md"], telegram: { elapsedMs: 10, cliUsage: { inputTokens: 10 } } });
    expect(statSync(file).mode & 0o777).toBe(0o600);
  } finally { f.clean(); }
});

test("disabled fallback tries primary at near-full and returns its single recognized limit", async () => {
  const f = fixture(), p = setupEngine(f), reader = join(f.bin, "reader"), json = join(f.dir, "allowance.json");
  try {
    for (const key of ["DESK_TELEGRAM_FALLBACK_ENGINE", "DESK_TELEGRAM_FALLBACK_MODEL", "DESK_TELEGRAM_FALLBACK_EFFORT"]) delete f.env[key];
    writeFileSync(json, JSON.stringify(observation(Date.now(), 100))); readerScript(reader, `cat '${json}'\n`);
    const result = await command([process.execPath, p.invoke, p.context], { ...f.env, FIXTURE_MODE: "limit", DESK_TELEGRAM_USAGE_READER: reader });
    expect(JSON.parse(result.stdout).exitCode).toBe(4);
    const runs = rows(join(f.data, "logs/runs.jsonl")); expect(runs).toHaveLength(1);
    expect(runs[0].telegram).toMatchObject({ role: "primary", routeReason: "insufficient_fallback_disabled", answer: { attempts: 1 } });
  } finally { f.clean(); }
});

test("thrown process start is recorded truthfully and cannot trigger fallback", async () => {
  const f = fixture(), p = setupEngine(f), preload = join(f.dir, "spawn-failure.ts");
  try {
    writeFileSync(preload, `const original=Bun.spawn;Bun.spawn=((args,options)=>{if(Array.isArray(args)&&args.some(a=>String(a).endsWith('/scripts/run-job.sh')))throw new Error('synthetic start failure');return original(args,options);}) as typeof Bun.spawn;`);
    const result = await command([process.execPath, "--preload", preload, p.invoke, p.context], { ...f.env, FIXTURE_MODE: "limit" });
    expect(result).toEqual({ stdout: '{"thrown":true}', stderr: "", status: 0 }); expect(rows(p.calls)).toEqual([]);
    const runs = rows(join(f.data, "logs/runs.jsonl")); expect(runs).toHaveLength(1);
    expect(runs[0].telegram).toMatchObject({ thrownFailure: true, runnerRecordMissing: true, answer: { attempts: 1 } });
    saveProof("spawn-failure", f, { result, runs });
  } finally { f.clean(); }
});

for (const mode of ["limit", "both"]) test(`fake Bot API sends one answer for two attempts, counts one hourly answer, ${mode}`, async () => {
  const f = fixture(), p = setupEngine(f, true), invoke = join(f.dir, "listen.ts"), sends = join(f.dir, "sends.jsonl");
  try {
    writeFileSync(invoke, `import {listenTelegram,runJobReply} from ${JSON.stringify(join(ROOT, "scripts/telegram-listen.ts"))};
import {appendFileSync} from 'node:fs';const c=new AbortController();let given=false;
const api=Object.assign(async(method,body,signal)=>{
 if(method==='getWebhookInfo')return {ok:true,status:200,result:{}};
 if(method==='sendChatAction')return {ok:true,status:200};
 if(method==='sendMessage'){appendFileSync(process.env.FIXTURE_SENDS!,JSON.stringify({text:body.text})+'\\n');setTimeout(()=>c.abort(),0);return {ok:true,status:200};}
 if(method==='getUpdates'){if(!given){given=true;return {ok:true,status:200,result:[{update_id:1,message:{chat:{id:101,type:"private"},from:{id:101,is_bot:false},date:1700000000,caption:'Synthetic caption.',photo:[{file_id:'synthetic-photo',file_size:100}]}}]};}
 await new Promise(resolve=>{signal.addEventListener('abort',resolve,{once:true});if(signal.aborted)resolve();});return {ok:true,status:200,result:[]};}
 throw new Error('unexpected fake API method');
},{download:async()=>Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a9JkAAAAASUVORK5CYII=','base64')});
await listenTelegram({api,chatId:'101',dataDir:process.env.DESK_DATA_DIR!,run:runJobReply,signal:c.signal,quietMs:1,replyMinutes:10});`);
    const result = await command([process.execPath, invoke], { ...f.env, DESK_TELEGRAM_CHAT_ID:"101", FIXTURE_MODE: mode, FIXTURE_SENDS: sends });
    expect(result).toEqual({ stdout: "", stderr: "", status: 0 });
    const delivered = rows(sends); expect(delivered).toHaveLength(1);
    expect(delivered[0].text).toBe(mode === "limit" ? "Synthetic answer.\n\nAnswered by Codex / fixture-fallback." : "The desk could not answer because its agent has reached a usage limit. Please try again later.");
    const state = JSON.parse(readFileSync(join(f.data, "telegram/state.json"), "utf8")); expect(state.runs).toHaveLength(1);
    expect(rows(join(f.data, "telegram/thread.jsonl")).filter(r => r.direction === "out")).toHaveLength(1);
    expect(rows(p.calls).map(c => c.imageCount)).toEqual([1, 1]);
    const runs = rows(join(f.data, "logs/runs.jsonl")); expect(runs).toHaveLength(2);
    saveProof("listener-" + mode, f, { result, delivered, state, calls: rows(p.calls), runs });
  } finally { f.clean(); }
}, 10_000);

test("per-step CLI totals add repeated values, and reply duration sits with token evidence at the configured 15-minute cap", async () => {
  const event = { type: "step_finish", part: { tokens: { input: 5, output: 2, cache: { read: 3, write: 1 } }, cost: 0.1 } };
  expect(cliEvidence("opencode", JSON.stringify(event) + '\n' + JSON.stringify(event)).usage).toMatchObject({ inputTokens: 10, outputTokens: 4, cacheReadTokens: 6, cacheCreationTokens: 2, costUsd: 0.2 });
  const turn = { type: "turn.completed", usage: { input_tokens: 3, output_tokens: 2 } };
  expect(cliEvidence("codex", JSON.stringify(turn) + '\n' + JSON.stringify(turn)).usage).toMatchObject({ inputTokens: 6, outputTokens: 4 });
  const f = fixture(), p = setupEngine(f);
  try {
    const result = await command([process.execPath, p.invoke, p.context], { ...f.env, FIXTURE_MODE: "limit", DESK_TELEGRAM_REPLY_MINUTES: "15" });
    expect(result.status).toBe(0); expect(JSON.parse(result.stdout).exitCode).toBe(0);
    const runs = rows(join(f.data, "logs/runs.jsonl")); expect(runs).toHaveLength(2);
    expect(runs.every(r => r.telegram.elapsedMs > 0 && r.telegram.cliUsage && r.telegram.replyMinutes === 15)).toBe(true);
    expect(rows(p.caps)).toEqual(["15m", "15m", "15s", "15m", "15m", "15s"]);
    saveProof("explicit-duration-15m", f, { result, runs, caps: rows(p.caps) });
  } finally { f.clean(); }
});

for (const mode of ["fallback-generic", "fallback-timeout", "fallback-empty"]) test(`failed fallback is final with no fabricated answer or publication: ${mode}`, async () => {
  const f = fixture(), p = setupEngine(f);
  try {
    const result = await command([process.execPath, p.invoke, p.context], { ...f.env, FIXTURE_MODE: mode });
    expect(result.status).toBe(0); expect(JSON.parse(result.stdout)).toEqual({ text: "", exitCode: mode === "fallback-timeout" ? 124 : 1 });
    const runs = rows(join(f.data, "logs/runs.jsonl")); expect(runs).toHaveLength(2); expect(runs.map(r => r.engine)).toEqual(["claude", "codex"]);
    expect(rows(join(f.data, "ideas.jsonl"))).toEqual([]); expect(readdirSync(join(f.data, "notes"))).toEqual([]);
    expect(runs[1].telegram.answer.attempts).toBe(2); saveProof(mode, f, { result, runs, calls: rows(p.calls) });
  } finally { f.clean(); }
});

test("near-full routes directly to fallback and its recognized limit cannot cause another attempt", async () => {
  const f = fixture(), p = setupEngine(f), reader = join(f.bin, "reader"), json = join(f.dir, "allowance.json");
  try {
    writeFileSync(json, JSON.stringify(observation(Date.now(), 99))); readerScript(reader, `cat '${json}'\n`);
    const result = await command([process.execPath, p.invoke, p.context], { ...f.env, FIXTURE_MODE: "both", DESK_TELEGRAM_USAGE_READER: reader });
    expect(JSON.parse(result.stdout).exitCode).toBe(4); expect(rows(p.calls).map(c => c.engine)).toEqual(["codex"]);
    const runs = rows(join(f.data, "logs/runs.jsonl")); expect(runs).toHaveLength(1);
    expect(runs[0].telegram).toMatchObject({ role: "fallback", routeReason: "allowance_insufficient", answer: { attempts: 1, finalExitCode: 4 } });
    saveProof("quota-fallback-limit", f, { result, runs });
  } finally { f.clean(); }
});

test("outer timeout owns the truthful ledger outcome when the inner job records termination, without fallback", async () => {
  const f = fixture(), p = setupEngine(f);
  try {
    writeFileSync(join(f.bin, "timeout"), `#!/usr/bin/env bun
import {appendFileSync} from 'node:fs';const args=process.argv.slice(2);while(args[0]?.startsWith('--'))args.shift();appendFileSync(process.env.FIXTURE_CAPS!,JSON.stringify(args.shift())+'\\n');
const outer=args.some(a=>a.endsWith('/scripts/run-job.sh'));const child=Bun.spawn(args,{stdin:'inherit',stdout:'inherit',stderr:'inherit'});
const timer=outer?setTimeout(()=>child.kill('SIGTERM'),250):undefined;await child.exited;clearTimeout(timer);process.exit(outer?124:await child.exited);`, { mode: 0o700 });
    const result = await command([process.execPath, p.invoke, p.context], { ...f.env, FIXTURE_MODE: "hang" });
    expect(JSON.parse(result.stdout).exitCode).toBe(124);
    const runs = rows(join(f.data, "logs/runs.jsonl")); expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ exitCode: 124, outcome: "timeout", telegram: { exitCode: 124, answer: { attempts: 1 } } });
    expect(runs[0].elapsedMs).toBe(runs[0].telegram.elapsedMs); expect(rows(p.calls).length).toBeLessThanOrEqual(1);
    saveProof("outer-timeout", f, { result, runs, calls: rows(p.calls) });
  } finally { f.clean(); }
}, 10_000);

function evidenceFixture(f: ReturnType<typeof fixture>) {
  mkdirSync(join(f.data, "logs"), { recursive: true });
  const metaFile = join(f.data, "telegram/meta.json");
  const meta: TelegramMeta = { dataDir: f.data, telegram: { answerId: "synthetic-evidence", attempt: 1, role: "primary", routeReason: "usage_unknown_try_primary", choice: { engine: "claude", model: "fixture-requested", effort: "xhigh" }, input: { text: true, image: false }, guard: ROUTING_GUARD, allowanceBefore: validateAllowance(null), sharedAllowanceNotice: "shared", startedAt: new Date().toISOString(), exitCode: 0, elapsedMs: 10 } };
  writeFileSync(metaFile, JSON.stringify(meta), { mode: 0o600 }); return metaFile;
}
async function holdLedger(f: ReturnType<typeof fixture>) {
  const marker = join(f.dir, "lock-held");
  const child = Bun.spawn(["bash", join(ROOT, "ops/run-engine.sh"), "10s", "flock", join(f.data, "logs/runs.lock"), "bash", "-c", 'printf held > "$1"; sleep 9', "_", marker], { stdout: "ignore", stderr: "ignore" });
  for (let n = 0; n < 200 && !existsSync(marker); n++) await Bun.sleep(5);
  if (!existsSync(marker)) { child.kill("SIGTERM"); await child.exited; throw new Error("Synthetic lock did not start."); }
  return child;
}

test("evidence writer records ordinarily and its lock/process deadline settles without a later write", async () => {
  const f = fixture(), meta = evidenceFixture(f);
  let holder: Awaited<ReturnType<typeof holdLedger>> | undefined;
  try {
    expect(EVIDENCE_TIMEOUT_SECONDS).toBe(15);
    expect(await recordTelegramEvidence(meta, new AbortController().signal)).toBe("recorded");
    expect(rows(join(f.data, "logs/runs.jsonl"))[0].telegram.evidenceCompletion).toBe("recorded");
    rmSync(join(f.data, "logs/runs.jsonl"));
    holder = await holdLedger(f); const started = Date.now();
    expect(await recordTelegramEvidence(meta, new AbortController().signal, 1)).toBe("failed");
    expect(Date.now() - started).toBeLessThan(2500); expect(rows(join(f.data, "logs/runs.jsonl"))).toEqual([]);
    holder.kill("SIGTERM"); await holder.exited; holder = undefined;
    await Bun.sleep(50); expect(rows(join(f.data, "logs/runs.jsonl"))).toEqual([]);
    expect(existsSync(meta)).toBe(true); saveProof("evidence-deadline", f, { settledBeforeLockRelease: true, deadlineSeconds: 1, productionDeadlineSeconds: EVIDENCE_TIMEOUT_SECONDS });
  } finally { holder?.kill("SIGTERM"); if (holder) await holder.exited; f.clean(); }
}, 6000);

for (const agentExitCode of [0,4]) test(`held evidence lock plus abort promptly settles exit${agentExitCode} cancelled, retaining truthful metadata without retry or delayed write`, async () => {
  const f = fixture(), p = setupEngine(f), preload = join(f.dir, "held-evidence.ts"), marker = join(f.dir, "record-started");
  evidenceFixture(f); let holder: Awaited<ReturnType<typeof holdLedger>> | undefined;
  try {
    holder = await holdLedger(f);
    writeFileSync(preload, `import {writeFileSync,appendFileSync} from 'node:fs';const original=Bun.spawn;
Bun.spawn=((args,options)=>{if(Array.isArray(args)&&args.some(a=>String(a).endsWith('/scripts/run-job.sh'))){appendFileSync(process.env.FIXTURE_CALLS!,JSON.stringify({engine:options.env.DESK_JOB_ENGINE})+'\\n');return {stdout:new Response('Synthetic answer.').body,exited:Promise.resolve(Number(process.env.FIXTURE_AGENT_EXIT)),kill:()=>{}};}
if(Array.isArray(args)&&args.some(a=>String(a).endsWith('/scripts/telegram-evidence.ts')))writeFileSync(process.env.FIXTURE_RECORD_MARKER!,'started');return original(args,options);}) as typeof Bun.spawn;`);
    writeFileSync(p.invoke, `import {runJobReply} from ${JSON.stringify(join(ROOT, "scripts/telegram-listen.ts"))};import {existsSync} from 'node:fs';
const c=new AbortController();const task=runJobReply(process.argv[2]!,c.signal);for(let n=0;n<200&&!existsSync(process.env.FIXTURE_RECORD_MARKER!);n++)await Bun.sleep(5);
if(!existsSync(process.env.FIXTURE_RECORD_MARKER!))throw new Error('No evidence phase');const start=Date.now();c.abort();const result=await task;process.stdout.write(JSON.stringify({result,abortElapsedMs:Date.now()-start}));`);
    const result = await command([process.execPath, "--preload", preload, p.invoke, p.context], { ...f.env, FIXTURE_RECORD_MARKER: marker, FIXTURE_MODE: "success", FIXTURE_AGENT_EXIT: String(agentExitCode) });
    expect(result.status).toBe(0); expect(result.stderr).toBe("");
    const detail = JSON.parse(result.stdout); expect(detail.result).toEqual({ text: "", exitCode: 143 }); expect(detail.abortElapsedMs).toBeLessThan(1500);
    expect(rows(p.calls).map(c=>c.engine)).toEqual(["claude"]); expect(rows(join(f.data, "logs/runs.jsonl"))).toEqual([]);
    const pending = readdirSync(join(f.data, "telegram/attempts")).map(n => JSON.parse(readFileSync(join(f.data, "telegram/attempts", n), "utf8")));
    expect(pending).toHaveLength(1); expect(pending[0].telegram).toMatchObject({ cancelled: true, evidenceCompletion: "cancelled", exitCode: 143, agentExitCode, answer: { attempts: 1, finalExitCode: 143 } });
    holder.kill("SIGTERM"); await holder.exited; holder = undefined; await Bun.sleep(50);
    expect(rows(join(f.data, "logs/runs.jsonl"))).toEqual([]);
    saveProof("evidence-cancel-"+agentExitCode, f, { result, pending, settledBeforeLockRelease: true, noDelayedWrite: true });
  } finally { holder?.kill("SIGTERM"); if (holder) await holder.exited; f.clean(); }
}, 6000);

test("Claude answering identity overrides init, preserving requested/init and explicit multiple/conflicting/unknown evidence", () => {
  const f = fixture(), meta = evidenceFixture(f), log = join(f.dir, "model.log");
  try {
    const init = { type: "system", subtype: "init", model: "fixture-requested" };
    const assistant = { type: "assistant", message: { model: "fixture-answered" } };
    const result = { type: "result", is_error: false, result: "Synthetic answer.", modelUsage: { "fixture-answered": { inputTokens: 4, outputTokens: 2 } }, usage: { input_tokens: 4, output_tokens: 2 } };
    writeFileSync(log, [init, assistant, result].map(x => JSON.stringify(x)).join('\n'));
    const recorded: any = telegramJobEvidence(meta, log, "claude");
    expect(recorded.model).toBe("fixture-answered"); expect(recorded.telegram.choice.model).toBe("fixture-requested");
    expect(recorded.telegram.modelEvidence).toEqual({ initModels: ["fixture-requested"], respondingModels: ["fixture-answered"], terminalModels: ["fixture-answered"], observedModels: ["fixture-answered"], status: "observed", initDiffers: true });
    const second = { type: "assistant", message: { model: "fixture-other" } };
    const multi = { ...result, modelUsage: { ...result.modelUsage, "fixture-other": {} } };
    const multiple = cliEvidence("claude", [init, assistant, second, multi].map(x => JSON.stringify(x)).join('\n'));
    expect(multiple.model).toBeUndefined(); expect(multiple.modelEvidence).toMatchObject({ status: "multiple", observedModels: ["fixture-answered", "fixture-other"] });
    const conflicting = cliEvidence("claude", [assistant, { ...result, modelUsage: { "fixture-other": {} } }].map(x => JSON.stringify(x)).join('\n'));
    expect(conflicting.model).toBeUndefined(); expect(conflicting.modelEvidence.status).toBe("conflict");
    writeFileSync(log, JSON.stringify(init)); const unknown: any = telegramJobEvidence(meta, log, "claude");
    expect(unknown.model).toBeNull(); expect(unknown.telegram.modelBasis).toBe("unknown"); expect(unknown.telegram.modelEvidence.initModels).toEqual(["fixture-requested"]);
    saveProof("model-identity", f, { recorded, multiple, conflicting, unknown });
  } finally { f.clean(); }
});
