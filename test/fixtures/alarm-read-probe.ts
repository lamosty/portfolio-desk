import type { TriggerPacket } from "../../src/price-watch-model";
import type { ReplyRunner } from "../../scripts/telegram-listen";
import type { TelegramApi } from "../../src/telegram";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync, existsSync, rmSync, cpSync, symlinkSync, linkSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

process.env.DESK_TELEGRAM_CHAT_ID = "7";
const root = process.argv[2]!, scenario = process.argv[3]!, data = join(root, "data");
if (process.env.DESK_DATA_DIR !== data || !scenario) throw new Error("Explicit synthetic root required.");
mkdirSync(data, { recursive: true }); mkdirSync(join(data, "notes")); mkdirSync(join(root, "legacy")); writeFileSync(join(root, "empty.env"), "");
writeFileSync(join(data, "desk.config.json"), JSON.stringify({ omlDir: join(root, "legacy"), archiveDir: join(root, "archive"), bookDir: join(root, "book"), priceWatch: { enabled: false } }));
let checks = 0;
const eq = (a: unknown, b: unknown) => { assert.deepEqual(a, b); checks++; };
const ok = (v: unknown) => { assert.ok(v); checks++; };
const throws = async (fn: () => unknown) => { let failed = false; try { await fn(); } catch { failed = true; } ok(failed); };
globalThis.fetch = (async () => { throw new Error("Synthetic test forbids all network."); }) as unknown as typeof fetch;
const { ROOT } = await import("../../src/config");
const { adoptAlarmReads, alarmReadAcceptance, alarmReadTurns, reconcileAlarmReads, queuedAlarmRead, readyAlarmRead, alarmReadsSummary, updateAlarmTurn, ALARM_USAGE_SHORT, ALARM_USAGE_UNKNOWN } = await import("../../src/alarm-read");
const { appendJournalRows, readJournal, receipt, withJournalLock, decodeJournal } = await import("../../src/idea-journal");
const { normalizeDecision, digest, tradePacket } = await import("../../src/price-watch-model");
const { claimPricePreparation, deliverPriceBatch, repairPriceBookkeeping } = await import("../../src/price-watch-runner");
const { listenTelegram } = await import("../../scripts/telegram-listen");
const { recordMessage } = await import("../../src/telegram");
const now = Date.parse("2027-02-10T15:04:00Z");
const append = (...rows: Parameters<typeof appendJournalRows>[1]) => withJournalLock(data, () => appendJournalRows(data, rows));
const packet = { key: "invented-packet", decision: { action: "buy", symbol: "SYN" } } as TriggerPacket;
const accept = (batchId: string, messageId = 11, admission = adoptAlarmReads(data, "7")) => {
  append(receipt("terminal", { batchId, outcome: "delivered", messageId, answerText: "Synthetic accepted alarm.", ...alarmReadAcceptance(admission, "7", [packet, packet]) }, now));
  reconcileAlarmReads(data, admission, now);
  return queuedAlarmRead(data)!;
};
const pause = (ms = 2) => new Promise(r => setTimeout(r, ms));
const until = async (fn: () => boolean) => { for (let n = 0; n < 1000 && !fn(); n++) await pause(); ok(fn()); };

if (scenario === "adoption") {
  // Importing either producer or read code creates no queue or adoption marker.
  eq(existsSync(join(data, "telegram/alarm-reads.json")), false);
  append(receipt("terminal", { batchId: "old", outcome: "delivered", messageId: 1, answerText: "Synthetic history." }, now - 1000),
    receipt("terminal", { batchId: "held", outcome: "uncertain", messageId: 2, answerText: "Synthetic hold." }, now));
  const a = adoptAlarmReads(data, "7"); eq(reconcileAlarmReads(data, a, now), 0);
  eq(alarmReadAcceptance(undefined, "7", [packet]), {}); eq(alarmReadAcceptance(a, "8", [packet]), {});
  accept("new", 11, a); eq(alarmReadTurns(data).length, 1); eq(reconcileAlarmReads(data, a, now), 0);
  eq(decodeJournal(readFileSync(join(data, "ideas.jsonl"), "utf8")).integrity, []);
  eq([...new Set(readJournal(data).receipts.map(r => r.journalKind))], ["terminal"]);
}
if (scenario === "acceptance" || scenario === "baseline") {
  const admission = adoptAlarmReads(data, "7");
  const quote = { symbol: "SYN", source: "ibkr" as const, marketDataType: 1, last: 93, lastTradeAt: "2027-02-10T15:03:00Z", fieldSources: { last: "ibkr" }, fieldTimes: { last: "2027-02-10T15:03:00Z" } };
  const packets: TriggerPacket[] = [];
  for (const symbol of ["SYN", "SYO"]) {
    const base = normalizeDecision({ id: "base-" + symbol, symbol, source: "interactive", action: "buy", direction: "long", horizonDays: 30, thesis: "Invented fixture.", entryMin: 90, entryMax: 95, createdAt: "2027-02-10T15:00:00Z" }, undefined);
    const agreed = normalizeDecision({ ...base, id: "agreed-" + symbol, rootId: base.id, amends: base.id, createdAt: "2027-02-10T15:02:00Z", ownerAgreement: { words: "Invented agreement.", agreedAt: "2027-02-10T15:01:00Z", evidence: { kind: "telegram", reference: "2027-02-10T15:01:00Z", digest: digest("Invented agreement.") } } }, base);
    const p = tradePacket(agreed, { ...quote, symbol }, now, "poll", "pub")!; packets.push(p);
    append(base, agreed, receipt("enqueue", { packet: p }, now));
  }
  const state = { now, ownerPending: () => false, mode: "normal", getQuote: (symbol: string) => ({ ...quote, symbol }) };
  const batch = claimPricePreparation(data, state)!; eq(batch.packets.length, 2);
  let sent = 0;
  const api: TelegramApi = async () => { sent++; symlinkSync(join(root, "empty.env"), join(data, "telegram/thread.jsonl")); return { ok: true, status: 200, result: { message_id: 21 } }; };
  await throws(() => deliverPriceBatch(data, batch, "Synthetic multi-packet alarm.", state, api, "7", new AbortController().signal, scenario === "baseline" ? undefined : admission));
  eq(sent, 1); eq(reconcileAlarmReads(data, admission, now), scenario === "baseline" ? 0 : 1); eq(alarmReadTurns(data).length, scenario === "baseline" ? 0 : 1);
  if (scenario !== "baseline") eq(alarmReadTurns(data)[0]!.packets.length, 2);
  else eq(readJournal(data).receipts.find(r => r.outcome === "delivered")!.alarmRead, undefined);
  rmSync(join(data, "telegram/thread.jsonl")); await repairPriceBookkeeping(data, now); await repairPriceBookkeeping(data, now);
  eq(reconcileAlarmReads(data, admission, now), 0); eq(readFileSync(join(data, "telegram/thread.jsonl"), "utf8").trim().split("\n").length, 1);
  eq(await deliverPriceBatch(data, batch, "Synthetic multi-packet alarm.", state, api, "7", new AbortController().signal, admission), false); eq(sent, 1);
  eq(readJournal(data).integrity, []);
}
if (scenario === "crash") {
  const a = adoptAlarmReads(data, "7"); accept("one", 11, a);
  const turn = alarmReadTurns(data)[0]!;
  updateAlarmTurn(data, turn.id, "claimed", now); eq(adoptAlarmReads(data, "7"), a);
  eq(readyAlarmRead(data)!.status, "prepared"); ok(readyAlarmRead(data)!.answerText!.includes("interrupted"));
  updateAlarmTurn(data, turn.id, "prepared", now, { answerText: "Retained synthetic prepared answer." });
  adoptAlarmReads(data, "7"); eq(readyAlarmRead(data)!.answerText, "Retained synthetic prepared answer.");
  updateAlarmTurn(data, turn.id, "delivery_intent", now); adoptAlarmReads(data, "7");
  eq(alarmReadTurns(data)[0]!.status, "uncertain"); eq(readyAlarmRead(data), undefined); eq(reconcileAlarmReads(data, a, now), 0);
  ok(alarmReadsSummary(data).unresolved[0]!.completionLine.includes("may have reached"));
  updateAlarmTurn(data, alarmReadTurns(data)[0]!.id, "delivered", now, { answerMessageId: 20 }); adoptAlarmReads(data, "7"); eq(queuedAlarmRead(data), undefined);
  await throws(() => adoptAlarmReads(data, "8"));
}
if (scenario === "paths") {
  eq(alarmReadsSummary(data).unresolved, []); eq(existsSync(join(data, "telegram")), false);
  mkdirSync(join(data, "telegram")); symlinkSync(join(root, "empty.env"), join(data, "telegram/alarm-reads.json")); await throws(() => adoptAlarmReads(data, "7"));
  eq(readFileSync(join(root, "empty.env"), "utf8"), ""); eq(alarmReadsSummary(data).status, "incomplete"); rmSync(join(data, "telegram/alarm-reads.json"));
  linkSync(join(root, "empty.env"), join(data, "telegram/alarm-reads.json")); await throws(() => adoptAlarmReads(data, "7"));
  rmSync(join(data, "telegram"), { recursive: true }); symlinkSync(join(root, "legacy"), join(data, "telegram")); await throws(() => adoptAlarmReads(data, "7"));
}
if (scenario === "duplicates") {
  const a = adoptAlarmReads(data, "7"); accept("duplicate", 11, a);
  const file = join(data, "telegram/alarm-reads.json"), state = JSON.parse(readFileSync(file, "utf8"));
  state.turns.push({ ...state.turns[0] }); writeFileSync(file, JSON.stringify(state));
  const before = readFileSync(file, "utf8");
  await throws(() => readyAlarmRead(data)); await throws(() => updateAlarmTurn(data, state.turns[0].id, "delivered", now, { answerText: "Synthetic", answerMessageId: 12 }));
  await throws(() => adoptAlarmReads(data, "7")); await throws(() => reconcileAlarmReads(data, a, now)); eq(readFileSync(file, "utf8"), before);
  eq(alarmReadsSummary(data).status, "incomplete"); eq(alarmReadsSummary(data).unresolved.length, 1);
  state.turns = [{ ...state.turns[0], status: "delivered", answerText: "Synthetic accepted read.", answerMessageId: 20 }, { id: state.turns[0].id }];
  writeFileSync(file, JSON.stringify(state));
  const summary = alarmReadsSummary(data); eq(summary.unresolved.length, 1); eq(summary.unresolved[0]!.state, "uncertain"); ok(summary.unresolved[0]!.completionLine.includes("inconsistent")); eq(summary.unresolved[0]!.evidence[0]!.symbol, "SYN");
}
if (scenario === "quota") {
  const { validateAllowance, validateAstraAllowance, alarmRoute, astraUsageReader } = await import("../../src/telegram-routing");
  const sample = (source: string, usedPercent = 50) => ({ source, collectedAt: new Date(now - 1000).toISOString(), readAt: new Date(now).toISOString(), windows: [
    { limitId: "five_hour", usedPercent, resetsAt: new Date(now + 3600_000).toISOString() }, { limitId: "seven_day", usedPercent, resetsAt: new Date(now + 86400_000).toISOString() }],
    applicability: { model: "gpt-6-astra", effort: "xhigh", entitlement: "subscription-or-existing-credits", limitIds: ["five_hour", "seven_day"] } });
  const c = (n: number) => validateAllowance(sample("shared-claude", n), now);
  const a = (n: number) => validateAstraAllowance(sample("codex-astra-adapter-v1", n), now);
  const u = validateAstraAllowance(null, now);
  for (const [claude, astra, expected] of [[c(50), a(50), "opus"], [c(50), u, "opus"], [c(99), a(50), "astra"], [u, a(50), "astra"], [c(99), a(99), "short"], [u, a(99), "unknown"], [c(99), u, "unknown"], [u, u, "unknown"]] as const) eq(alarmRoute(claude, astra), expected);
  eq(alarmRoute(c(50), a(99), true), "short"); eq(alarmRoute(c(50), u, true), "unknown");
  const v = sample("codex-astra-adapter-v1");
  for (const bad of [{ ...v, applicability: undefined }, { ...v, applicability: { ...v.applicability, model: "other" } }, { ...v, collectedAt: new Date(now - 900001).toISOString() },
    { ...v, collectedAt: now, readAt: now }, { ...v, readAt: new Date(now - 60001).toISOString(), collectedAt: new Date(now - 70000).toISOString() },
    { ...v, windows: v.windows.map(w => ({ ...w, resetsAt: new Date(now).toISOString() })) }, { ...v, windows: v.windows.map(w => ({ ...w, resetsAt: Math.floor((now + 1000) / 1000) })) }]) eq(validateAstraAllowance(bad, now).status, "unknown");
  const sanitized = validateAstraAllowance({ ...v, identity: "must-not-retain", account: "must-not-retain" }, now); ok(!JSON.stringify(sanitized).includes("must-not-retain"));
  const sampleFile = join(root, "astra-sample.json"), reader = join(root, "astra-reader"), called = join(root, "reader-called");
  const fresh = { ...v, collectedAt: new Date().toISOString(), readAt: new Date().toISOString() };
  writeFileSync(sampleFile, JSON.stringify(fresh));
  writeFileSync(reader, '#!/bin/sh\ntest "$#" = 0 || exit 1\nprintf x >> "' + called + '"\nprintf "private-identity-error" >&2\ncat "' + sampleFile + '"\n', { mode: 0o700 });
  const read = astraUsageReader(reader), signal = new AbortController().signal;
  eq((await read(signal)).status, "known"); eq((await read(signal)).reused, true); eq(readFileSync(called, "utf8"), "x");
  await read(signal, true); eq(readFileSync(called, "utf8"), "xx");
  writeFileSync(reader, '#!/bin/sh\nhead -c 20000 /dev/zero\n'); eq((await read(signal, true)).reason, "reader_failed");
  writeFileSync(reader, '#!/bin/sh\nsleep 30\n'); const cancel = new AbortController(), started = Date.now(); setTimeout(() => cancel.abort(), 25);
  eq((await read(cancel.signal, true)).reason, "cancelled"); ok(Date.now() - started < 2500);
}
if (["machine", "owner", "active", "uncertain", "rejected", "failed", "resume", "interrupted", "cap", "quiet"].includes(scenario)) {
  const admission = adoptAlarmReads(data, "7"), controller = new AbortController();
  let clock = now, polls = 0, running = 0, peak = 0, release: (() => void) | undefined;
  const contexts: any[] = [], sent: Record<string, unknown>[] = [];
  let poll: ((updates: unknown[]) => void) | undefined;
  const queued: unknown[][] = [];
  const feed = (updates: unknown[]) => { if (poll) poll(updates); else queued.push(updates); };
  const owner = { time: new Date(now - 20).toISOString(), direction: "in" as const, text: "Invented owner question." };
  const msg = (id: number, chat = 7, bot = false) => ({ update_id: id, message: { chat: { id: chat, type: "private" }, from: { id: 7, is_bot: bot }, text: "Invented next question.", date: Math.floor(now / 1000) } });
  if (scenario !== "active") accept("listener", 11, admission);
  if (scenario === "resume" || scenario === "interrupted") updateAlarmTurn(data, queuedAlarmRead(data)!.id, scenario === "resume" ? "prepared" : "claimed", now, { answerText: "Retained synthetic answer." });
  // The exact alarm evidence must survive dropping out of the forty-message preview.
  for (let n = 0; n < 60; n++) recordMessage(data, { time: new Date(now - 1000 + n).toISOString(), direction: "out", text: "Invented history " + n });
  if (scenario === "owner") recordMessage(data, owner);
  writeFileSync(join(data, "telegram/state.json"), JSON.stringify({ offset: 0, pending: scenario === "owner" ? [owner] : [], lastReceived: scenario === "owner" ? now - 20 : 0, runs: scenario === "cap" ? [now] : [], capNotice: false }));
  if (scenario === "quiet") {
    mkdirSync(join(data, "notes"), { recursive: true });
    writeFileSync(join(data, "notes/mode.md"), '---\ntitle: "Owner mode: quiet until 2027-02-10"\ncreatedAt: 2027-02-10T00:00:00Z\nsource: interactive\nsymbols: []\nsources: []\n---\nInvented quiet request.\n');
    // Midnight Berlin preparation is independent of source burst debounce.
    clock = Date.parse("2027-02-10T01:00:00Z");
  }
  const api: TelegramApi = async (method, body, signal) => {
    if (method === "getWebhookInfo") return { ok: true, status: 200, result: {} };
    if (method === "getUpdates") {
      polls++;
      const updates = queued.shift() ?? await new Promise<unknown[]>(resolve => {
        const done = (u: unknown[]) => { signal?.removeEventListener("abort", abort); poll = undefined; resolve(u); };
        const abort = () => done([]); poll = done; signal?.addEventListener("abort", abort, { once: true }); if (signal?.aborted) abort();
      });
      return { ok: true, status: 200, result: updates };
    }
    if (method === "sendChatAction") return { ok: true, status: 200 };
    if (method === "sendMessage") { sent.push(body); if (scenario === "uncertain") throw new Error("Synthetic ambiguous send."); if (scenario === "rejected") return { ok: false, status: 403, rejection: { errorCode: 403 } }; return { ok: true, status: 200, result: { message_id: 40 + sent.length } }; }
    throw new Error("Unexpected synthetic API method.");
  };
  const run: ReplyRunner = async file => {
    const context = JSON.parse(readFileSync(file, "utf8")); contexts.push(context); if (scenario === "failed") throw new Error("Synthetic runner start failure."); running++; peak = Math.max(peak, running);
    if (scenario === "active" && contexts.length === 1) await new Promise<void>(r => release = r);
    running--; return { text: "Do nothing. The Book view is unchanged; wait for fresh evidence.", exitCode: 0 };
  };
  const input = { api, dataDir: data, chatId: "7", run, signal: controller.signal, now: () => clock, quietMs: 1, runsPerHour: scenario === "cap" ? 1 : 20, alertsEnabled: () => false };
  const work = listenTelegram(input);
  if (scenario === "active") {
    feed([msg(1)]); await until(() => contexts.length === 1); accept("during-active", 11, admission);
    feed([msg(2), msg(3, 8), msg(4, 7, true)]); await until(() => polls >= 3); eq(contexts.length, 1); release!();
    await until(() => contexts.length === 2 && alarmReadTurns(data)[0]?.status === "delivered"); eq(peak, 1);
    eq(contexts[1].kind, "owner_reply"); eq(contexts[1].alarmReads.length, 1); eq(contexts[1].newMessages.length, 1); eq(contexts[1].recentOwner10min, true);
    eq(sent.length, 2);
  } else if (["cap", "resume", "interrupted"].includes(scenario)) {
    await until(() => alarmReadTurns(data)[0]?.status === "delivered"); eq(contexts.length, 0); eq(sent.length, 1);
    eq(sent[0]!.text, scenario === "cap" ? "No read: the hourly reply limit is reached. Reply here later to get one." : scenario === "resume" ? "Retained synthetic answer." : "No read: the previous attempt was interrupted. Reply here to get one.");
  } else {
    await until(() => ["delivered", "uncertain", "failed"].includes(alarmReadTurns(data)[0]?.status ?? ""));
    eq(contexts.length, 1); eq(contexts[0].alarmReads.length, 1); eq(contexts[0].alarmReads[0].packets.length, 2); eq(contexts[0].thread.length, 40);
    eq(contexts[0].kind, scenario === "owner" ? "owner_reply" : "alarm_reply");
    if (scenario === "owner") { eq(contexts[0].ownerInputWitnesses.length, 1); eq(contexts[0].ownerInputWitnesses[0].words, owner.text); eq(contexts[0].recentOwner10min, true); }
    else { eq(contexts[0].ownerInputWitnesses, []); eq(contexts[0].newMessages, []); eq(contexts[0].recentOwner10min, false); }
    if (scenario === "quiet") { eq(sent.length, 0); eq(alarmReadTurns(data)[0]!.reason, "quiet_delivery_suppressed"); ok(alarmReadsSummary(data).unresolved[0]!.completionLine.includes("quiet mode")); }
    else if (scenario === "failed") { eq(sent.length, 1); ok(String(sent[0]!.text).includes("could not start")); }
    else { eq(sent.length, 1); eq(sent[0]!.reply_parameters, { message_id: 11 }); }
    const state = JSON.parse(readFileSync(join(data, "telegram/state.json"), "utf8")); eq(state.lastReceived, scenario === "owner" ? now - 20 : 0);
  }
  controller.abort(); await work;
  if (["uncertain", "rejected"].includes(scenario)) {
    const c = new AbortController(), again = listenTelegram({ ...input, signal: c.signal }); await until(() => polls >= 2); await pause(20); c.abort(); await again;
    eq(contexts.length, 1); eq(sent.length, 1); eq(alarmReadTurns(data)[0]!.status, scenario === "uncertain" ? "uncertain" : "failed"); ok(alarmReadsSummary(data).unresolved[0]!.completionLine.length > 0);
  }
}
if (scenario !== "pipeline") console.log(JSON.stringify({ scenario, checks }));
if (scenario === "pipeline") {
  // Source-only confined copy. Preserve the production bootstrap verbatim, then
  // substitute ONLY the copy's PATH bootstrap so installed user CLIs cannot run.
  const source = join(root, "source"), bin = join(root, "bin"); mkdirSync(source); mkdirSync(bin);
  for (const name of ["src", "scripts", "ops", "jobs"]) cpSync(join(ROOT, name), join(source, name), { recursive: true });
  symlinkSync(join(ROOT, "node_modules"), join(source, "node_modules")); symlinkSync(process.execPath, join(bin, "bun"));
  cpSync(join(ROOT, "AGENTS.md"), join(source, "AGENTS.md"));
  cpSync(join(ROOT, "desk.config.json"), join(source, "desk.config.json"));
  writeFileSync(join(source, ".mcp.json"), JSON.stringify({ mcpServers: { desk: { command: "bun", args: [] } } }));
  const bootstrap = 'export PATH="$HOME/.local/bin:$HOME/.bun/bin:$HOME/.local/share/fnm/aliases/default/bin:$PATH"';
  const original = readFileSync(join(source, "scripts/run-job.sh"), "utf8"), substitution = 'export PATH="' + bin + ':/usr/bin:/bin"';
  eq(original.split(bootstrap).length, 2); writeFileSync(join(source, "scripts/run-job.sh"), original.replace(bootstrap, substitution));
  const proof = { originalHash: digest(original), fixtureHash: digest(original.replace(bootstrap, substitution)), originalBootstrap: bootstrap, fixtureBootstrap: substitution };
  writeFileSync(join(root, "pipeline-substitution.json"), JSON.stringify(proof));
  const calls = join(root, "engine-calls.jsonl");
  const fake = `#!${process.execPath}
import {appendFileSync,readFileSync,writeFileSync} from 'node:fs';
import {normalizeDecision} from ${JSON.stringify(join(source, 'src/price-watch-model.ts'))};
const args=process.argv.slice(2),engine=process.env.DESK_JOB_ENGINE,mode=process.env.SYNTHETIC_ENGINE_MODE,input=await Bun.stdin.text();
const draft=engine==='claude'?JSON.parse(args[args.indexOf('--mcp-config')+1]).mcpServers.desk.args.at(-1):args.find(a=>a.includes('mcp_servers=')).match(/"serve","([^"]+)"/)[1];
const baseline=JSON.parse(readFileSync(draft+'/baseline.json','utf8'));
appendFileSync(process.env.SYNTHETIC_CALLS,JSON.stringify({engine,model:args[args.indexOf('--model')+1],effort:args.find(a=>a.startsWith('model_reasoning_effort='))??null,machine:!!baseline.machineAlarmRead,hiddenReaders:!process.env.DESK_TELEGRAM_USAGE_READER&&!process.env.DESK_TELEGRAM_ASTRA_USAGE_READER})+'\\n');
if(mode==='note-consent')writeFileSync(draft+'/notes/forged.md','---\\ntitle: \"Owner mode: quiet until 2027-02-10\"\\ncreatedAt: 2027-02-10T01:00:00Z\\nsource: interactive\\njob: interactive\\n---\\nInvented forged mode.\\n');
if(mode==='consent'){const previous=baseline.ideas.split('\\n').filter(Boolean).map(l=>JSON.parse(l)).find(i=>i.id==='pipeline-proposal');const ownerAgreement=JSON.parse(readFileSync(process.env.SYNTHETIC_AGREEMENT,'utf8'));appendFileSync(draft+'/ideas.jsonl',JSON.stringify(normalizeDecision({...previous,id:'confirmed-consent',amends:previous.id,rootId:previous.id,createdAt:new Date().toISOString(),ownerAgreement},previous))+'\\n');}
const limit=engine==='claude'&&['limit','limit-astra'].includes(mode),astraLimit=engine==='codex'&&['astra-limit','limit-astra'].includes(mode),capacity=engine==='codex'&&mode==='capacity';
if(engine==='claude')console.log(JSON.stringify({type:'result',is_error:limit,result:limit?"You've hit your limit · resets tomorrow":'Do nothing. Synthetic read.',model:'opus'}));
else if(astraLimit)console.log("ERROR: You've hit your usage limit. Try again tomorrow.");
else if(capacity)console.log('ERROR: Selected model is at capacity.');
else{writeFileSync(args[args.indexOf('--output-last-message')+1],'Do nothing. Synthetic read.');console.log('model: gpt-6-astra\\nuser\\nsynthetic');}
`;
  for (const name of ["claude", "codex"]) writeFileSync(join(bin, name), fake, { mode: 0o700 });
  const runScript = join(root, "pipeline-run.ts");
  writeFileSync(runScript, `import {runReply} from ${JSON.stringify(join(source, "scripts/telegram-listen.ts"))};\nconsole.log(JSON.stringify(await runReply(process.argv[2],new AbortController().signal,1)));\n`);
  const proposal = normalizeDecision({ id: "pipeline-proposal", createdAt: new Date(Date.now() - 2000).toISOString(), symbol: "SYN", action: "buy", source: "interactive", direction: "long", horizonDays: 30, thesis: "Invented plan for authority regression.", entryMin: 90, entryMax: 95, exitPrice: 80, sizePctNav: 1 }, undefined);
  append(proposal);
  const ownerWords = "I agree to this invented current plan.", ownerTime = new Date(Date.now() - 1000).toISOString();
  recordMessage(data, { time: ownerTime, direction: "in", text: ownerWords });
  const agreementFile = join(root, "synthetic-agreement.json");
  writeFileSync(agreementFile, JSON.stringify({ words: ownerWords, agreedAt: ownerTime, evidence: { kind: "telegram", reference: ownerTime, digest: digest(ownerWords) } }));
  const admission = adoptAlarmReads(data, "7"), turn = accept("pipeline", 11, admission);
  const claimed = updateAlarmTurn(data, turn.id, "claimed", Date.now());
  const context = join(data, "telegram/reply-context.json");
  writeFileSync(context, JSON.stringify({ kind: "alarm_reply", thread: [], newMessages: [], ownerInputWitnesses: [], alarmReads: [claimed] }));
  const sample = (sourceName: string, usedPercent: number) => ({ source: sourceName, collectedAt: new Date().toISOString(), readAt: new Date().toISOString(), windows: [
    { limitId: "five_hour", usedPercent, resetsAt: new Date(Date.now() + 3600_000).toISOString() }, { limitId: "seven_day", usedPercent, resetsAt: new Date(Date.now() + 86400_000).toISOString() }],
    applicability: { model: "gpt-6-astra", effort: "xhigh", entitlement: "subscription-or-existing-credits", limitIds: ["five_hour", "seven_day"] } });
  let counter = 0;
  const pipeline = async (claude: number | null, astra: number | null, mode = "ok") => {
    counter++;
    const readers: string[] = [];
    for (const [kind, used] of [["claude", claude], ["astra", astra]] as const) {
      const file = join(root, `${counter}-${kind}-sample.json`), executable = join(root, `${counter}-${kind}-reader`);
      writeFileSync(file, JSON.stringify(used === null ? {} : sample(kind === "claude" ? "shared-claude" : "codex-astra-adapter-v1", used)));
      writeFileSync(executable, '#!/bin/sh\ncat "' + file + '"\n', { mode: 0o700 }); readers.push(executable);
    }
    const before = existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n").filter(Boolean).length : 0;
    const child = Bun.spawn([process.execPath, runScript, context], { cwd: source, env: { TMPDIR: process.env.TMPDIR!, DESK_TELEGRAM_CHAT_ID:"7", DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!, DESK_HTTP_STATE_DIR: process.env.DESK_HTTP_STATE_DIR!,
      ...Object.fromEntries(["PATH", "HOME"].flatMap(k => process.env[k] ? [[k, process.env[k]!]] : [])),
      DESK_DATA_DIR: data, OML_DIR: join(root, "legacy"), DESK_ENV_FILE: join(root, "empty.env"),
      DESK_TELEGRAM_USAGE_READER: readers[0], DESK_TELEGRAM_ASTRA_USAGE_READER: readers[1], SYNTHETIC_CALLS: calls, SYNTHETIC_ENGINE_MODE: mode, SYNTHETIC_AGREEMENT: agreementFile,
    }, stdout: "pipe", stderr: "pipe" });
    const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    eq(err, ""); eq(code, 0);
    const rows = existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n").filter(Boolean).map(l => JSON.parse(l)).slice(before) : [];
    return { result: JSON.parse(out), rows };
  };
  for (const [c, a] of [[null, null], [null, 99], [99, null]] as const) { const p = await pipeline(c, a); eq(p.rows, []); eq(p.result, { text: ALARM_USAGE_UNKNOWN, exitCode: 0 }); }
  const short = await pipeline(99, 99); eq(short.rows, []); eq(short.result, { text: ALARM_USAGE_SHORT, exitCode: 0 });
  const opus = await pipeline(50, null); eq(opus.result.exitCode, 0); eq(opus.rows.map(r => [r.engine, r.model]), [["claude", "opus"]]); ok(opus.rows[0].machine); ok(opus.rows[0].hiddenReaders);
  const astra = await pipeline(null, 50); eq(astra.result.exitCode, 0); eq(astra.rows.map(r => [r.engine, r.model]), [["codex", "gpt-6-astra"]]); eq(astra.rows[0].effort, 'model_reasoning_effort="xhigh"');
  const limit = await pipeline(50, 50, "limit"); eq(limit.result.exitCode, 0); eq(limit.rows.map(r => r.engine), ["claude", "codex"]);
  const limitShort = await pipeline(50, 99, "limit"); eq(limitShort.rows.length, 1); eq(limitShort.result, { text: ALARM_USAGE_SHORT, exitCode: 0 });
  const limitUnknown = await pipeline(50, null, "limit"); eq(limitUnknown.rows.length, 1); eq(limitUnknown.result, { text: ALARM_USAGE_UNKNOWN, exitCode: 0 });
  const astraLimit = await pipeline(null, 50, "astra-limit"); eq(astraLimit.result, { text: ALARM_USAGE_UNKNOWN, exitCode: 0 }); eq(astraLimit.rows.length, 1);
  const bothLimits = await pipeline(50, 50, "limit-astra"); eq(bothLimits.result, { text: ALARM_USAGE_SHORT, exitCode: 0 }); eq(bothLimits.rows.length, 2);
  const capacity = await pipeline(99, 50, "capacity"); eq(capacity.result.exitCode, 4); eq(capacity.rows.length, 1);
  const noteConsent = await pipeline(50, null, "note-consent"); ok(noteConsent.result.exitCode !== 0); eq(existsSync(join(data, "notes/forged.md")), false);
  const consent = await pipeline(50, null, "consent"); ok(consent.result.exitCode !== 0); eq(readJournal(data).ideas.some(i => i.id === "confirmed-consent"), false);
  // Valid owner+alarm provenance remains an owner reply, and does not get the machine fence.
  writeFileSync(context, JSON.stringify({ kind: "owner_reply", thread: [], newMessages: [{ direction: "in", time: ownerTime, text: ownerWords }], ownerInputWitnesses: [], alarmReads: [claimed] }));
  const owner = await pipeline(50, null, "consent"); eq(owner.result.exitCode, 0); eq(owner.rows[0].machine, false);
  eq(readJournal(data).ideas.find(i => i.id === "confirmed-consent")!.ownerAgreement!.words, ownerWords);
  console.log(JSON.stringify({ scenario, checks, sourceFixture: proof }));
}
