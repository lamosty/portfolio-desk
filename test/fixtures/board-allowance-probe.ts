import assert from "node:assert/strict";
import { appendFileSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";

const root = process.argv[2]!, data = join(root, "data"), source = join(root, "source"), bin = join(root, "bin");
if (process.env.DESK_DATA_DIR !== data) throw new Error("Explicit synthetic root required.");
mkdirSync(data, { recursive: true }); mkdirSync(join(data, "notes")); mkdirSync(join(root, "legacy")); mkdirSync(bin);
writeFileSync(join(root, "empty.env"), "");
writeFileSync(join(data, "desk.config.json"), JSON.stringify({ omlDir: join(root, "legacy"), archiveDir: join(root, "archive"), bookDir: join(root, "book"), xFeed: { enabled: false } }));
const { ROOT } = await import("../../src/config");
for (const dir of ["src", "scripts", "ops", "jobs"]) cpSync(join(ROOT, dir), join(source, dir), { recursive: true });
for (const file of ["desk.config.json", "AGENTS.md"]) cpSync(join(ROOT, file), join(source, file));
symlinkSync(join(ROOT, "node_modules"), join(source, "node_modules")); symlinkSync(process.execPath, join(bin, "bun"));
writeFileSync(join(source, ".mcp.json"), JSON.stringify({ mcpServers: { desk: { command: "bun", args: [] } } }));
const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const bootstrap = 'export PATH="$HOME/.local/bin:$HOME/.bun/bin:$HOME/.local/share/fnm/aliases/default/bin:$PATH"', substitution = `export PATH="${bin}:/usr/bin:/bin"`;
const original = readFileSync(join(source, "scripts/run-job.sh"), "utf8");
assert.equal(original.split(bootstrap).length, 2);
writeFileSync(join(source, "scripts/run-job.sh"), original.replace(bootstrap, substitution));
writeFileSync(join(root, "pipeline-substitution.json"), JSON.stringify({ originalHash: hash(original), fixtureHash: hash(original.replace(bootstrap, substitution)), originalBootstrap: bootstrap, fixtureBootstrap: substitution, reason: "Only the executable PATH bootstrap is replaced in the copied fixture. HOME and CODEX_HOME are never reassigned; no real engine executable is reachable." }));
const calls = join(root, "engine-calls.jsonl"), caps = join(root, "caps.jsonl"), readerCalls = join(root, "reader-calls"), sampleFile = join(root, "board-quota.json"), reader = join(root, "reader");
writeFileSync(join(bin, "timeout"), `#!${process.execPath}\nimport{appendFileSync}from'node:fs';const args=process.argv.slice(2);appendFileSync(process.env.SYNTHETIC_CAPS,JSON.stringify({cap:args.find(a=>/^[0-9]+[sm]$/.test(a)),morningRoute:args.includes(${JSON.stringify(join(source, "scripts/run-job.sh"))})&&args.at(-1)==='morning'})+'\\n');const c=Bun.spawn(['/usr/bin/timeout',...args],{stdin:'inherit',stdout:'inherit',stderr:'inherit'});process.exit(await c.exited);`, { mode: 0o700 });
writeFileSync(reader, `#!/bin/sh\ntest "$#" = 0 || exit 1\nprintf x >> '${readerCalls}'\ncat '${sampleFile}'\n`, { mode: 0o700 });
const forbidden = join(root, "forbidden-reader"), forbiddenCalled = join(root, "forbidden-called");
writeFileSync(forbidden, `#!/bin/sh\nprintf x >> '${forbiddenCalled}'\nexit 1\n`, { mode: 0o700 });
const fake = `#!${process.execPath}
import{appendFileSync,readFileSync,writeFileSync}from'node:fs';import{createHash}from'node:crypto';
const args=process.argv.slice(2),engine=process.env.DESK_JOB_ENGINE,mode=process.env.SYNTHETIC_MODE,input=await Bun.stdin.text();
const draft=engine==='claude'?JSON.parse(args[args.indexOf('--mcp-config')+1]).mcpServers.desk.args.at(-1):args.find(a=>a.includes('mcp_servers=')).match(/"serve","([^"]+)"/)[1];
const baseline=JSON.parse(readFileSync(draft+'/baseline.json','utf8'));
const actualPrompt=engine==='claude'?(args.includes('-p')&&args[args.indexOf('-p')+1]?.startsWith('--')?input:args[args.indexOf('-p')+1]??input):args.at(-1),sourceBrief=readFileSync(${JSON.stringify(join(source, "jobs"))}+'/'+baseline.job+'.md','utf8'),expectedBrief=sourceBrief.replace(/\\n+$/,'');
const hasBrief=actualPrompt.includes(expectedBrief),receivedBrief=hasBrief?actualPrompt.slice(actualPrompt.indexOf(expectedBrief),actualPrompt.indexOf(expectedBrief)+expectedBrief.length):'',digest=v=>createHash('sha256').update(v).digest('hex');
appendFileSync(process.env.SYNTHETIC_CALLS,JSON.stringify({engine,model:args[args.indexOf('--model')+1],effort:engine==='claude'?args[args.indexOf('--effort')+1]??null:args.find(a=>a.startsWith('model_reasoning_effort='))??null,brief:baseline.job,hasBrief,sourceBriefHash:digest(sourceBrief),expectedBriefHash:digest(expectedBrief),receivedBriefHash:digest(receivedBrief),machine:!!baseline.machineAlarmRead,hiddenReaders:!process.env.DESK_BOARD_USAGE_READER&&!process.env.DESK_TELEGRAM_USAGE_READER&&!process.env.DESK_TELEGRAM_ASTRA_USAGE_READER&&!process.env.DESK_MORNING_ROUTE_ID})+'\\n');
if(mode==='raw4')process.exit(4);
if(mode==='fail')process.exit(1);
if(mode==='timeout')process.exit(124);
const limit=engine==='claude'&&['limit','both'].includes(mode)||engine==='codex'&&['astra-limit','both'].includes(mode);
if(engine==='codex'&&mode==='capacity'){console.log('ERROR: Selected model is at capacity.');process.exit(0);}
if(!limit&&baseline.job==='morning')writeFileSync(draft+'/notes/morning-read-'+process.env.SYNTHETIC_CASE+'.md','---\\ntitle: "Morning read '+new Date().toISOString().slice(0,10)+'"\\ncreatedAt: '+new Date().toISOString()+'\\nsource: background\\njob: morning\\nmodel: "'+engine+' / '+args[args.indexOf('--model')+1]+'"\\nsymbols: []\\nsources: []\\nideaIds: []\\n---\\nDo nothing. Synthetic canonical Morning read.\\n');
if(engine==='claude')console.log(JSON.stringify({type:'result',is_error:limit,result:limit?"You've hit your limit · resets tomorrow":'Do nothing. Synthetic read.',model:'opus'}));
else if(limit)console.log("ERROR: You've hit your usage limit. Try again tomorrow.");
else{if(args.includes('--output-last-message'))writeFileSync(args[args.indexOf('--output-last-message')+1],'Do nothing. Synthetic read.');console.log('model: gpt-6-astra\\nuser\\nsynthetic\\nQUIET');}
`;
for (const name of ["claude", "codex"]) writeFileSync(join(bin, name), fake, { mode: 0o700 });
const invoke = join(root, "invoke.ts"), context = join(data, "context.json");
writeFileSync(invoke, `import{runJobReply}from${JSON.stringify(join(source, "scripts/telegram-listen.ts"))};console.log(JSON.stringify(await runJobReply(process.argv[2],new AbortController().signal,1)));`);
const { projectBoardQuota } = await import("../../src/board-allowance");
const { adoptAlarmReads, alarmReadAcceptance, reconcileAlarmReads, queuedAlarmRead, updateAlarmTurn, ALARM_USAGE_SHORT, ALARM_USAGE_UNKNOWN } = await import("../../src/alarm-read");
const { appendJournalRows, receipt, withJournalLock } = await import("../../src/idea-journal");
const admission = adoptAlarmReads(data, "7"), at = Date.now();
const packet = { key: "invented", decision: { symbol: "SYN", action: "buy" } } as any;
withJournalLock(data, () => appendJournalRows(data, [receipt("terminal", { batchId: "invented", outcome: "delivered", messageId: 11, answerText: "Synthetic accepted alarm.", ...alarmReadAcceptance(admission, "7", [packet]) }, at)]));
reconcileAlarmReads(data, admission, at);
const alarm = updateAlarmTurn(data, queuedAlarmRead(data)!.id, "claimed", at);
let checks = 0, counter = 0;
const eq = (a: unknown, b: unknown) => { assert.deepEqual(a, b); checks++; };
const ok = (v: unknown) => { assert.ok(v); checks++; };
const rows = (file: string) => existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).map(l => JSON.parse(l)) : [];
const proof: unknown[] = [];
const snapshot = (c: number | null, a: number | null, status = "fresh") => {
  const now = Date.now(), collectedAt = now - (status === "stale" ? 901000 : 1000.5);
  const window = (limitId: string, minutes: number, usedPercent: number) => ({ limitId, minutes, usedPercent, resetsAt: (status === "reset" ? now - 1000 : now + 3600_000) / 1000 });
  return projectBoardQuota({ hosts: [{ host: "invented", online: true, connected: status !== "disconnected", usage: {
    claude: c === null ? null : { collectedAt, windows: [window("five_hour", 300, 5), window("seven_day", 10080, c)] },
    codex: a === null ? null : { collectedAt, windows: [window("invented-bucket", 10080, a)] },
  } }] }, "invented", { model: "gpt-6-astra", effort: "xhigh", entitlement: "subscription-or-existing-credits", evidence: { establishedAt: new Date(now - 2000).toISOString(), reference: "Synthetic native mapping proof." }, windows: [{ limitId: "invented-bucket", minutes: 10080 }] }, now);
};
async function run(kind: "owner" | "alarm" | "morning", c: number | null, a: number | null, mode = "ok", status = "fresh") {
  counter++;
  writeFileSync(sampleFile, JSON.stringify(snapshot(c, a, status)));
  const ownerMessage = { time: new Date(at + counter).toISOString(), direction: "in", text: "Synthetic request.", telegram: { chat: { id: 7, type: "private" }, from: { id: 7 } } };
  if (kind === "owner") {
    mkdirSync(join(data, "telegram"), { recursive: true });
    appendFileSync(join(data, "telegram/thread.jsonl"), JSON.stringify(ownerMessage) + "\n");
  }
  writeFileSync(context, JSON.stringify(kind === "alarm" ? { kind: "alarm_reply", thread: [], newMessages: [], ownerInputWitnesses: [], alarmReads: [alarm] }
    : { kind: "owner_reply", thread: [], newMessages: [ownerMessage], ownerInputWitnesses: [] }));
  const startCalls = rows(calls).length, startCaps = rows(caps).length, startReads = existsSync(readerCalls) ? readFileSync(readerCalls, "utf8").length : 0;
  const env = { DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!, DESK_HTTP_STATE_DIR: process.env.DESK_HTTP_STATE_DIR!, ...Object.fromEntries(["PATH", "HOME"].flatMap(k => process.env[k] ? [[k, process.env[k]!]] : [])), PATH: bin + ":/usr/bin:/bin", DESK_DATA_DIR: data, DESK_ENV_FILE: join(root, "empty.env"), OML_DIR: join(root, "legacy"), DESK_BOARD_USAGE_READER: reader,
    DESK_TELEGRAM_USAGE_READER: forbidden, DESK_TELEGRAM_ASTRA_USAGE_READER: forbidden, DESK_TELEGRAM_CHAT_ID: "7", DESK_JOB_EFFORT: "xhigh", SYNTHETIC_CALLS: calls, SYNTHETIC_CAPS: caps, SYNTHETIC_MODE: mode, SYNTHETIC_CASE: String(counter) };
  const child = Bun.spawn(kind === "morning" ? [process.execPath, join(source, "scripts/run-morning-routed.ts")] : [process.execPath, invoke, context], { cwd: source, env: { TMPDIR: process.env.TMPDIR!, ...env }, stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  eq(err, "");
  const result = kind === "morning" ? { exitCode: code, text: out.trim() } : JSON.parse(out);
  if (kind !== "morning") eq(code, 0);
  const callsNow = rows(calls).slice(startCalls), reads = readFileSync(readerCalls, "utf8").length - startReads;
  eq(reads, 1); eq(existsSync(forbiddenCalled), false);
  for (const call of callsNow) { eq(call.hiddenReaders, true); eq(call.brief, kind === "morning" ? "morning" : "reply"); eq(call.hasBrief, true); eq(call.receivedBriefHash, call.expectedBriefHash); eq(call.sourceBriefHash, hash(readFileSync(join(source, "jobs", `${call.brief}.md`), "utf8"))); }
  const morningCaps = rows(caps).slice(startCaps).filter(c => c.morningRoute).map(c => c.cap);
  if (kind === "morning") {
    eq(morningCaps.length, callsNow.length);
    for (const cap of morningCaps) ok(/^\d+s$/.test(cap) && parseInt(cap) <= 3300);
    if (morningCaps.length === 2) ok(parseInt(morningCaps[1]) <= parseInt(morningCaps[0]));
  }
  proof.push({ case: counter, kind, c, a, mode, status, result, calls: callsNow, reads, morningCaps });
  return { result, calls: callsNow };
}
for (const kind of ["owner", "alarm", "morning"] as const) {
  const exhausted = await run(kind, 100, 30); eq(exhausted.result.exitCode, 0); eq(exhausted.calls.map(c => [c.engine, c.model]), [["codex", "gpt-6-astra"]]); eq(exhausted.calls[0].effort, 'model_reasoning_effort="xhigh"');
  const recovered = await run(kind, 20, 30); eq(recovered.result.exitCode, 0); eq(recovered.calls.map(c => [c.engine, c.model]), [["claude", "opus"]]); eq(recovered.calls[0].effort, "xhigh");
  const limit = await run(kind, 20, 30, "limit"); eq(limit.result.exitCode, 0); eq(limit.calls.map(c => c.engine), ["claude", "codex"]);
  const both = await run(kind, 20, 30, "both"); eq(both.calls.map(c => c.engine), ["claude", "codex"]); eq(both.result.text, ALARM_USAGE_SHORT);
  const capacity = await run(kind, 100, 30, "capacity"); eq(capacity.calls.length, 1); eq(capacity.result.exitCode, 4);
  const raw = await run(kind, 20, 30, "raw4"); eq(raw.calls.length, 1); ok(raw.result.exitCode !== 0);
  const short = await run(kind, 100, 100); eq(short.calls.length, 0); eq(short.result.text, ALARM_USAGE_SHORT);
  const unknown = await run(kind, 100, null); eq(unknown.calls.length, 0); eq(unknown.result.text, ALARM_USAGE_UNKNOWN);
  const missing = await run(kind, null, null); eq(missing.calls.map(c => c.engine), kind === "alarm" ? [] : ["claude"]); if (kind === "alarm") eq(missing.result.text, ALARM_USAGE_UNKNOWN);
  for (const status of ["stale", "reset", "disconnected"]) {
    const p = await run(kind, 100, 30, "ok", status); eq(p.calls.map(c => c.engine), kind === "alarm" ? [] : ["claude"]); if (kind === "alarm") eq(p.result.text, ALARM_USAGE_UNKNOWN);
  }
}
const publication = rows(join(data, "ideas.jsonl")).filter(r => r.journalKind === "publication_commit");
ok(publication.some(r => r.notes?.some((n: any) => n.file.startsWith("morning-read-"))));
const notes = readdirSync(join(data, "notes")).filter(n => n.startsWith("morning-read-")); ok(notes.length > 0);
for (const note of notes) { const text = readFileSync(join(data, "notes", note), "utf8"); ok(text.includes("source: background")); ok(text.includes("job: morning")); ok(text.includes("Morning read ")); }
const runRows = rows(join(data, "logs/runs.jsonl"));
for (const row of runRows.filter(r => r.telegram)) { eq(row.telegram.allowanceAfter.reason, "not_collected_one_snapshot"); eq(row.telegram.sharedAllowanceDelta, null); }
cpSync(join(data, "logs/morning-routing.jsonl"), join(root, "morning-routing.jsonl"));
writeFileSync(join(root, "pipeline-proof.json"), JSON.stringify({ checks, cases: proof, publicationCommits: publication.length, morningNotes: notes.length, morningBriefHash: hash(readFileSync(join(source, "jobs/morning.md"), "utf8")), replyBriefHash: hash(readFileSync(join(source, "jobs/reply.md"), "utf8")) }, null, 2));
console.log(JSON.stringify({ checks, cases: proof.length }));
