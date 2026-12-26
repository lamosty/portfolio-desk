import assert from "node:assert/strict";
import { appendFileSync, chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { TelegramApi } from "../../src/telegram";
import type { NativeAlarmProxy, NativeToolResult, AlarmTopic } from "../../src/price-delivery";

const root = process.argv[2]!, scenario = process.argv[3]!;
if (!root || !scenario || process.env.DESK_DATA_DIR !== root) throw new Error("Explicit synthetic root required.");
let checks = 0, networkCalls = 0;
globalThis.fetch = (async () => { networkCalls++; throw new Error("Network forbidden by fixture."); }) as unknown as typeof fetch;
let denyTranscriptFlush = scenario === "transcript_durability", injectedFlushFailure = false;
const flushEvents: string[] = [];
if (scenario === "transcript_durability") {
  const fs = await import("node:fs"), original = { ...fs }, { mock } = await import("bun:test");
  const file = join(root, "durability", "telegram", "thread.jsonl"), directory = join(root, "durability", "telegram");
  mock.module("node:fs", () => ({ ...original, fsyncSync: (fd: number) => {
    const stat = original.fstatSync(fd);
    if (original.existsSync(file) && stat.ino === original.statSync(file).ino) {
      if (denyTranscriptFlush) { injectedFlushFailure = true; throw new Error("Synthetic transcript fsync failure."); }
      flushEvents.push("transcript");
    }
    if (original.existsSync(directory) && stat.ino === original.statSync(directory).ino) flushEvents.push("transcript_directory");
    original.fsyncSync(fd);
  } }));
}
const { normalizeDecision, digest, closePackets, tradePacket } = await import("../../src/price-watch-model");
const { appendJournalRows, decodeJournal, readJournal, receipt, withJournalLock, JournalBusyError } = await import("../../src/idea-journal");
const { projectPriceDelivery, escalatePriceIncidents, resolvePriceIncident, deliveryMonitorClose, alarmIncidentTopic, nativeProxyOperation, nativeProxyState } = await import("../../src/price-delivery");
const { telegramApi, recordMessage } = await import("../../src/telegram");
const { claimPricePreparation, claimPricePreparationAsync, claimPriceDelivery, deliverPriceBatch, terminalPriceBatch, pendingPricePackets, repairPriceBookkeeping } = await import("../../src/price-watch-runner");
const time = Date.parse("2027-02-10T15:04:00Z"), signal = () => new AbortController().signal;
const eq = (actual: unknown, expected: unknown) => { assert.deepEqual(actual, expected); checks++; };
const ok = (value: unknown) => { assert.ok(value); checks++; };
const throws = async (fn: () => unknown) => { let failed = false; try { await fn(); } catch { failed = true; } ok(failed); };
function setup(label: string, kind = "close") {
  const dir = join(root, label); mkdirSync(join(dir, "notes"), { recursive: true }); mkdirSync(join(dir, "telegram"));
  const base = normalizeDecision({ id: "proposed", symbol: "SYN", action: kind === "close" ? "market_watch" : "buy", direction: "long", source: "interactive", horizonDays: 30, createdAt: "2027-02-09T15:00:00Z", thesis: "Synthetic delivery test.",
    ...(kind === "close" ? { marketWatch: { kind: "close_below", levels: [100], currency: "USD", adjustment: "none", eventUntil: "2027-02-12", deliveryPolicy: "next_regular_close" } } : { entryMin: 90, entryMax: 95 }) }, undefined);
  const agreed = normalizeDecision({ ...base, id: "agreed", rootId: base.id, amends: base.id, createdAt: "2027-02-09T15:02:00Z",
    ownerAgreement: { words: "Synthetic agreement.", agreedAt: "2027-02-09T15:01:00Z", evidence: { kind: "telegram", reference: "2027-02-09T15:01:00Z", digest: digest("Synthetic agreement.") } } }, base);
  const bar = { date: "2027-02-09", close: 93, complete: true, provenance: { source: "ibkr", currency: "USD", adjustment: "none", session: "regular", fetchedAt: "2027-02-09T21:01:00Z" } };
  const quote = { symbol: "SYN", source: "ibkr" as const, marketDataType: 1, last: 93, lastTradeAt: "2027-02-10T15:03:00Z", fieldSources: { last: "ibkr" }, fieldTimes: { last: "2027-02-10T15:03:00Z" } };
  const packet = kind === "close" ? closePackets(agreed, [bar], time, "poll", "pub")[0]! : tradePacket(agreed, quote, time, "poll", "pub")!;
  assert.ok(packet);
  const append = (...rows: Parameters<typeof appendJournalRows>[1]) => withJournalLock(dir, () => appendJournalRows(dir, rows));
  append(base, agreed, receipt("poll_result", { pollId: "poll", closes: [{ symbol: "SYN", bars: [bar] }], quotes: [quote] }, time), receipt("enqueue", { packet }, time));
  let now = time, ownerPending = false, mode = "normal";
  const state = () => ({ now, ownerPending: () => ownerPending, mode, getBars: () => [bar], getQuote: () => quote });
  const projection = () => projectPriceDelivery(readJournal(dir), now)[0]!;
  return { dir, packet, agreed, append, state, projection, setTime: (t: number) => { now = t; }, setOwner: (p: boolean) => { ownerPending = p; }, setMode: (m: string) => { mode = m; } };
}
const accepted: TelegramApi = async () => ({ ok: true, status: 200, result: { message_id: 11 } });
const text = "Synthetic agreed alarm.";
async function failUncertain(f: ReturnType<typeof setup>) {
  const batch = claimPricePreparation(f.dir, f.state())!;
  await deliverPriceBatch(f.dir, batch, text, f.state, async () => { throw new Error("Synthetic timeout."); }, "synthetic", signal());
  return batch;
}

if (scenario === "leases") {
  const f = setup("leases"), original = JSON.stringify(f.packet), first = claimPricePreparation(f.dir, f.state())!;
  eq(first.packets.length, 1); eq(pendingPricePackets(f.dir, time).length, 0);
  f.setTime(Date.parse(first.deadlineAt) + 29_999); eq(claimPricePreparation(f.dir, f.state()), undefined);
  f.setTime(Date.parse(first.deadlineAt) + 30_000); const second = claimPricePreparation(f.dir, f.state())!; ok(second);
  eq(JSON.stringify(second.packets[0]), original); eq(claimPriceDelivery(f.dir, first, text, f.state()), false);
  eq(terminalPriceBatch(f.dir, first, "preparation_failed", f.state().now), true); // Already fenced, cannot close the new attempt.
  eq(f.projection().preparation?.id, second.batchId);
  eq(readJournal(f.dir).receipts.filter(r => r.outcome === "preparation_abandoned").length, 1);
  f.setTime(Date.parse(second.deadlineAt) + 119_999); eq(claimPricePreparation(f.dir, f.state()), undefined);
  f.setTime(Date.parse(second.deadlineAt) + 120_000); const third = claimPricePreparation(f.dir, f.state())!; ok(third);
  f.setTime(Date.parse(third.deadlineAt)); eq(f.projection().reason, "attempts_exhausted"); eq(claimPricePreparation(f.dir, f.state()), undefined);
  eq(f.projection().attempts.length, 3); eq(f.projection().incident, true);
}
if (scenario === "temporary") {
  const f = setup("temporary"); let calls = 0;
  const reject: TelegramApi = async () => { calls++; return { ok: false, status: 429, rejection: { errorCode: 429, retryAfterSeconds: 60 } }; };
  let batch = claimPricePreparation(f.dir, f.state())!;
  eq(await deliverPriceBatch(f.dir, batch, text, f.state, reject, "synthetic", signal()), false);
  eq(f.projection().state, "retry_wait"); eq(f.projection().retryAt, time + 60_000);
  f.setTime(time + 59_999); eq(claimPricePreparation(f.dir, f.state()), undefined);
  f.setTime(time + 60_000); batch = claimPricePreparation(f.dir, f.state())!;
  await deliverPriceBatch(f.dir, batch, text, f.state, reject, "synthetic", signal()); eq(f.projection().retryAt, time + 180_000);
  f.setTime(time + 180_000); batch = claimPricePreparation(f.dir, f.state())!; await deliverPriceBatch(f.dir, batch, text, f.state, reject, "synthetic", signal());
  eq(calls, 3); eq(f.projection().reason, "attempts_exhausted"); f.setTime(time + 1000_000); eq(claimPricePreparation(f.dir, f.state()), undefined);
  const delayed = setup("long-delay"), d = claimPricePreparation(delayed.dir, delayed.state())!;
  await deliverPriceBatch(delayed.dir, d, text, delayed.state, async () => ({ ok: false, status: 429, rejection: { errorCode: 429, retryAfterSeconds: 86400 } }), "synthetic", signal());
  delayed.setTime(Date.parse(delayed.packet.expiresAt)); eq(delayed.projection().reason, "expired_undelivered"); eq(claimPricePreparation(delayed.dir, delayed.state()), undefined);
  for (const value of [1e308, 1.5, -1, "60", null, Number.MAX_SAFE_INTEGER]) {
    const malformed = setup("delay-" + String(value)), b = claimPricePreparation(malformed.dir, malformed.state())!;
    const api = telegramApi("synthetic", async () => Response.json({ ok: false, error_code: 429, parameters: { retry_after: value } }, { status: 429 }));
    const response = await api("sendMessage", {});
    if (value !== Number.MAX_SAFE_INTEGER) eq(response.rejection?.invalidRetryDelay, true);
    await deliverPriceBatch(malformed.dir, b, text, malformed.state, api, "synthetic", signal());
    eq(malformed.projection().state, "incident"); eq(malformed.projection().reason, "invalid_retry_delay"); eq(malformed.projection().retryAt, undefined);
    malformed.setTime(time + 600_000); eq(claimPricePreparation(malformed.dir, malformed.state()), undefined);
    const { watchPriceDelivery } = await import("../../scripts/price-delivery-watch");
    const view = await watchPriceDelivery(["--root", malformed.dir, "--now", new Date(time).toISOString()]); eq(view.exitCode, 1); ok(JSON.stringify(view).includes("invalid_retry_delay"));
  }
}
if (scenario === "outcomes") {
  const outcomes: { label: string; api: TelegramApi; state: string }[] = [
    { label: "permanent", api: async () => ({ ok: false, status: 403, rejection: { errorCode: 403 } }), state: "incident" },
    { label: "timeout", api: async () => { throw new Error(); }, state: "uncertain" },
    { label: "http429", api: async () => ({ ok: false, status: 429 }), state: "uncertain" },
    { label: "http500", api: async () => ({ ok: false, status: 500 }), state: "uncertain" },
    ...[undefined, 0, -1, 1.5].map(id => ({ label: "missing-" + id, api: (async () => ({ ok: true, status: 200, result: { message_id: id } })) as TelegramApi, state: "uncertain" })),
  ];
  for (const { label, api, state } of outcomes) {
    const f = setup(label), batch = claimPricePreparation(f.dir, f.state())!; let calls = 0;
    const count: TelegramApi = async (...args) => { calls++; return api(...args); };
    eq(await deliverPriceBatch(f.dir, batch, text, f.state, count, "synthetic", signal()), false); eq(f.projection().state, state);
    f.setTime(time + 600_000); eq(claimPricePreparation(f.dir, f.state()), undefined); eq(await deliverPriceBatch(f.dir, batch, text, f.state, count, "synthetic", signal()), false); eq(calls, 1);
    f.setTime(Date.parse(f.packet.expiresAt) + 86400_000); eq(f.projection().incident, true);
  }
  for (const code of [429, 503, 403]) {
    const api = telegramApi("synthetic", async () => new Response(JSON.stringify({ ok: false, error_code: code, parameters: { retry_after: 75 }, description: "discarded synthetic description" }), { status: code }));
    const r = await api("sendMessage", {}); eq(r.rejection, { errorCode: code, retryAfterSeconds: 75 }); eq(Object.hasOwn(r, "description"), false);
  }
  const malformed = telegramApi("synthetic", async () => new Response(JSON.stringify({ ok: true }), { status: 500 }));
  eq((await malformed("sendMessage", {})).rejection, undefined);
}
if (scenario === "acceptance") {
  const f = setup("acceptance"), batch = claimPricePreparation(f.dir, f.state())!; let calls = 0;
  mkdirSync(join(f.dir, "telegram", "thread.jsonl"));
  await throws(() => deliverPriceBatch(f.dir, batch, text, f.state, async () => { calls++; return accepted("sendMessage", {}); }, "synthetic", signal()));
  eq(f.projection().state, "accepted"); eq(f.projection().terminal?.messageId, 11); eq(f.projection().bookkeepingPending, true); eq(f.projection().terminal?.answerText, text);
  rmSync(join(f.dir, "telegram", "thread.jsonl"), { recursive: true }); eq(await repairPriceBookkeeping(f.dir, time + 1), 1);
  eq(await repairPriceBookkeeping(f.dir, time + 2), 0); eq(f.projection().bookkeepingPending, false);
  eq(await deliverPriceBatch(f.dir, batch, text, f.state, accepted, "synthetic", signal()), false); eq(calls, 1);
  const thread = readFileSync(join(f.dir, "telegram", "thread.jsonl"), "utf8").trim().split("\n").map(l => JSON.parse(l)); eq(thread.length, 1); eq(thread[0].deliveryBatchId, batch.batchId);
}
if (scenario === "transcript_crash") {
  const f = setup("transcript-crash"), batch = claimPricePreparation(f.dir, f.state())!;
  ok(claimPriceDelivery(f.dir, batch, text, f.state()));
  ok(terminalPriceBatch(f.dir, batch, "delivered", time, { messageId: 12, answerText: text }));
  // Exact durable shape immediately after transcript append, before completion.
  recordMessage(f.dir, { time: new Date(time).toISOString(), direction: "out", text, ...{ deliveryBatchId: batch.batchId, messageId: 12 } });
  eq(await repairPriceBookkeeping(f.dir, time), 1); eq(await repairPriceBookkeeping(f.dir, time), 0);
  eq(readFileSync(join(f.dir, "telegram", "thread.jsonl"), "utf8").trim().split("\n").length, 1);
}
if (scenario === "transcript_durability") {
  const f = setup("durability"), b = claimPricePreparation(f.dir, f.state())!; let sends = 0;
  await throws(() => deliverPriceBatch(f.dir, b, text, f.state, async () => { sends++; return accepted("sendMessage", {}); }, "synthetic", signal()));
  eq(injectedFlushFailure, true); eq(sends, 1); eq(f.projection().state, "accepted"); eq(f.projection().bookkeepingPending, true);
  eq(f.projection().history.some(r => r.outcome === "bookkeeping_complete"), false);
  eq(await deliverPriceBatch(f.dir, b, text, f.state, accepted, "synthetic", signal()), false);
  denyTranscriptFlush = false; eq(await repairPriceBookkeeping(f.dir, time), 1); eq(await repairPriceBookkeeping(f.dir, time), 0);
  eq(flushEvents, ["transcript", "transcript_directory"]); eq(f.projection().bookkeepingPending, false);
  eq(readFileSync(join(f.dir, "telegram", "thread.jsonl"), "utf8").trim().split("\n").length, 1); eq(sends, 1);
}
if (scenario === "transcript_paths") {
  for (const target of ["empty-directory", "existing-transcript", "missing-transcript-file"]) {
    const f = setup(target), b = claimPricePreparation(f.dir, f.state())!;
    const outside = join(root, target + "-outside"); mkdirSync(outside, { mode: 0o755 });
    if (target !== "empty-directory") writeFileSync(join(outside, "sentinel"), "External synthetic bytes.", { mode: 0o644 });
    const directory = join(f.dir, "telegram"), externalFile = join(outside, "thread.jsonl");
    if (target === "existing-transcript") writeFileSync(externalFile, "External transcript bytes.\n", { mode: 0o644 });
    if (target === "missing-transcript-file") symlinkSync(externalFile, join(directory, "thread.jsonl"));
    else { rmSync(directory, { recursive: true }); symlinkSync(outside, directory); }
    const snapshot = () => ({ mode: statSync(outside).mode & 0o777,
      files: readdirSync(outside).sort().map(name => ({ name, mode: statSync(join(outside, name)).mode & 0o777, bytes: readFileSync(join(outside, name), "utf8") })) });
    const before = snapshot(); let sends = 0;
    const transport: TelegramApi = async () => { sends++; return accepted("sendMessage", {}); };
    await throws(() => deliverPriceBatch(f.dir, b, text, f.state, transport, "synthetic", signal()));
    eq(snapshot(), before); eq(existsSync(externalFile), target === "existing-transcript");
    eq(f.projection().state, "accepted"); eq(f.projection().terminal?.messageId, 11); eq(f.projection().bookkeepingPending, true);
    eq(f.projection().history.some(r => r.outcome === "bookkeeping_complete"), false);
    await throws(() => repairPriceBookkeeping(f.dir, time)); eq(snapshot(), before);
    eq(await deliverPriceBatch(f.dir, b, text, f.state, transport, "synthetic", signal()), false); eq(sends, 1);
  }
  const f = setup("missing-real-directory"), b = claimPricePreparation(f.dir, f.state())!;
  rmSync(join(f.dir, "telegram"), { recursive: true }); let sends = 0;
  eq(await deliverPriceBatch(f.dir, b, text, f.state, async () => { sends++; return accepted("sendMessage", {}); }, "synthetic", signal()), true);
  const directory = join(f.dir, "telegram");
  eq(lstatSync(directory).isSymbolicLink(), false); eq(lstatSync(directory).isDirectory(), true); eq(statSync(directory).mode & 0o777, 0o700);
  eq(f.projection().state, "accepted"); eq(f.projection().bookkeepingPending, false); eq(sends, 1);
  eq(await repairPriceBookkeeping(f.dir, time), 0);
  eq(readFileSync(join(directory, "thread.jsonl"), "utf8").trim().split("\n").length, 1);
  eq(f.projection().history.filter(r => r.outcome === "bookkeeping_complete").length, 1);
}
if (scenario === "invalid_delivery_rows") {
  const f = setup("invalid-delivery-rows"); await failUncertain(f);
  f.append(receipt("enqueue", { packet: {} }, time));
  const { alarmDeliverySummary } = await import("../../src/price-delivery");
  const summary = alarmDeliverySummary(readJournal(f.dir), time); eq(summary.status, "incomplete"); eq(summary.unresolved.length, 1);
  eq(summary.unresolved[0]!.incidentId, "alarm-delivery-" + digest(f.packet.key).slice(0, 24));
  ok(summary.errors[0]?.includes("health is unknown")); eq(summary.invalidRecords.length, 1);
  const { watchPriceDelivery } = await import("../../scripts/price-delivery-watch");
  const view = await watchPriceDelivery(["--root", f.dir, "--now", new Date(time).toISOString()]); eq(view.exitCode, 2); eq(view.incidents.length, 1);
  await throws(() => claimPricePreparation(f.dir, f.state()));
}
if (scenario === "gates") {
  for (const change of ["owner", "quiet", "consent", "evidence", "expiry", "mutated"]) {
    const f = setup(change), batch = claimPricePreparation(f.dir, f.state())!; let calls = 0;
    if (change === "owner") f.setOwner(true);
    if (change === "quiet") f.setMode("quiet");
    if (change === "consent") f.append(normalizeDecision({ ...f.agreed, id: "revoked", amends: f.agreed.id, ownerAgreement: undefined, revokeAgreement: true }, f.agreed));
    if (change === "evidence") batch.packets[0] = { ...batch.packets[0]!, price: 1 };
    if (change === "expiry") f.setTime(Date.parse(f.packet.expiresAt));
    if (change === "mutated") batch.deadlineAt = new Date(time + 600_000).toISOString();
    eq(await deliverPriceBatch(f.dir, batch, text, f.state, async () => { calls++; return accepted("sendMessage", {}); }, "synthetic", signal()), false); eq(calls, 0);
    if (change === "owner") { eq(f.projection().terminal?.provenNoDispatch, true); f.setOwner(false); f.setTime(time + 30_000); ok(claimPricePreparation(f.dir, f.state())); }
  }
  const stale = setup("stale-quote", "trade"), batch = claimPricePreparation(stale.dir, stale.state())!;
  stale.setTime(time + 300_000); eq(claimPriceDelivery(stale.dir, batch, text, stale.state()), false); eq(stale.projection().incident, true);
  const cancelled = setup("cancelled"), b = claimPricePreparation(cancelled.dir, cancelled.state())!, c = new AbortController(); c.abort();
  eq(await deliverPriceBatch(cancelled.dir, b, text, cancelled.state, accepted, "synthetic", c.signal), false); eq(cancelled.projection().claim, undefined); eq(cancelled.projection().terminal?.provenNoDispatch, true);
}
if (scenario === "races") {
  const f = setup("races");
  const batches = await Promise.all([claimPricePreparationAsync(f.dir, f.state, signal()), claimPricePreparationAsync(f.dir, f.state, signal())]);
  eq(batches.filter(Boolean).length, 1); const batch = batches.find(Boolean)!; let calls = 0;
  const send: TelegramApi = async () => { calls++; await new Promise(r => setTimeout(r, 10)); return accepted("sendMessage", {}); };
  const delivered = await Promise.all([deliverPriceBatch(f.dir, batch, text, f.state, send, "synthetic", signal()), deliverPriceBatch(f.dir, batch, text, f.state, send, "synthetic", signal())]);
  eq(delivered.filter(Boolean).length, 1); eq(calls, 1); eq(f.projection().attempts.length, 1);
}
if (scenario === "failures") {
  const f = setup("claim-lock"), batch = claimPricePreparation(f.dir, f.state())!; let calls = 0;
  mkdirSync(join(f.dir, "ideas.lock")); await throws(() => deliverPriceBatch(f.dir, batch, text, f.state, async () => { calls++; return accepted("sendMessage", {}); }, "synthetic", signal())); eq(calls, 0);
  rmSync(join(f.dir, "ideas.lock"), { recursive: true }); eq(f.projection().claim, undefined);
  const disk = setup("claim-disk"), b = claimPricePreparation(disk.dir, disk.state())!;
  appendFileSync(join(disk.dir, "ideas.jsonl"), "incomplete"); await throws(() => deliverPriceBatch(disk.dir, b, text, disk.state, accepted, "synthetic", signal()));
  await throws(() => pendingPricePackets(disk.dir, time));
  const after = setup("receipt-lock"), ab = claimPricePreparation(after.dir, after.state())!;
  await throws(() => deliverPriceBatch(after.dir, ab, text, after.state, async () => { mkdirSync(join(after.dir, "ideas.lock")); return accepted("sendMessage", {}); }, "synthetic", signal()));
  rmSync(join(after.dir, "ideas.lock"), { recursive: true }); after.setTime(time + 45_000); eq(after.projection().state, "uncertain"); eq(claimPricePreparation(after.dir, after.state()), undefined);
  const denied = setup("write-denied"), db = claimPricePreparation(denied.dir, denied.state())!;
  chmodSync(join(denied.dir, "ideas.jsonl"), 0o400);
  try { await throws(() => deliverPriceBatch(denied.dir, db, text, denied.state, accepted, "synthetic", signal())); }
  finally { chmodSync(join(denied.dir, "ideas.jsonl"), 0o600); }
  eq(denied.projection().claim, undefined);
  const lost = setup("receipt-write-denied"), lb = claimPricePreparation(lost.dir, lost.state())!;
  try {
    await throws(() => deliverPriceBatch(lost.dir, lb, text, lost.state, async () => { chmodSync(join(lost.dir, "ideas.jsonl"), 0o400); return accepted("sendMessage", {}); }, "synthetic", signal()));
  } finally { chmodSync(join(lost.dir, "ideas.jsonl"), 0o600); }
  lost.setTime(time + 45_000); eq(lost.projection().state, "uncertain"); eq(claimPricePreparation(lost.dir, lost.state()), undefined);
}
if (scenario === "legacy") {
  const repo = join(import.meta.dir, "../..");
  const retained = (path: string) => {
    const source = readFileSync(join(import.meta.dir, `legacy-${path.slice(4)}.txt`), "utf8");
    return source.replace(/from "\.\/([^"\n]+)"/g, (_m, p) => `from ${JSON.stringify(join(repo, "src", p))}`);
  };
  const runnerFile = join(root, "retained-runner.ts"), journalFile = join(root, "retained-journal.ts");
  writeFileSync(runnerFile, retained("src/price-watch-runner.ts")); writeFileSync(journalFile, retained("src/idea-journal.ts"));
  const old = await import(pathToFileURL(runnerFile).href), oldJournal = await import(pathToFileURL(journalFile).href);
  const f = setup("mixed"), batch = claimPricePreparation(f.dir, f.state())!;
  const checkOld = () => { eq(old.pendingPricePackets(f.dir, f.state().now).length, 0); const decoded = oldJournal.decodeJournal(readFileSync(join(f.dir, "ideas.jsonl"), "utf8")); eq(decoded.integrity, []); eq(decoded.ideas.length, 2); };
  checkOld(); f.setTime(Date.parse(batch.deadlineAt) + 30_000); const replacement = claimPricePreparation(f.dir, f.state())!; checkOld();
  eq(old.claimPriceDelivery(f.dir, batch, text, f.state()), false); eq(claimPriceDelivery(f.dir, batch, text, f.state()), false);
  await deliverPriceBatch(f.dir, replacement, text, f.state, accepted, "synthetic", signal()); checkOld();
  eq(readJournal(f.dir).receipts.filter(r => r.outcome === "delivered").length, 1);
  const legacy = setup("old-hold"); const oldBatch = old.claimPricePreparation(legacy.dir, legacy.state()); ok(oldBatch);
  legacy.setTime(Date.parse(oldBatch.deadlineAt) + 600_000); eq(claimPricePreparation(legacy.dir, legacy.state()), undefined); eq(legacy.projection().incident, true);
  const oldUncertain = setup("old-uncertain"); const ob = old.claimPricePreparation(oldUncertain.dir, oldUncertain.state()); old.claimPriceDelivery(oldUncertain.dir, ob, text, oldUncertain.state());
  oldUncertain.setTime(time + 600_000); eq(oldUncertain.projection().state, "uncertain"); eq(claimPricePreparation(oldUncertain.dir, oldUncertain.state()), undefined);
  const rejected = setup("mixed-rejection"), rb = claimPricePreparation(rejected.dir, rejected.state())!;
  await deliverPriceBatch(rejected.dir, rb, text, rejected.state, async () => ({ ok: false, status: 429, rejection: { errorCode: 429 } }), "synthetic", signal());
  const rejectedJournal = oldJournal.decodeJournal(readFileSync(join(rejected.dir, "ideas.jsonl"), "utf8"));
  eq(rejectedJournal.integrity, []); eq(rejectedJournal.receipts.some((r: { outcome?: string }) => r.outcome === "delivered"), false); eq(old.pendingPricePackets(rejected.dir, time).length, 0);
}

function fakeAdapter(mode = "ok", topics: AlarmTopic[] = []) {
  const calls: string[] = [];
  const adapter: NativeAlarmProxy = {
    readTopics: async () => topics,
    topic: async t => { calls.push("topic"); if (mode === "topic-fail") throw new Error(); return { result: { ok: true }, readback: mode === "bad-readback" ? { ...t, note: "Different retained content." } : t }; },
    copyToLead: async (): Promise<NativeToolResult> => { calls.push("copy"); if (mode === "copy-fail") throw new Error(); if (mode === "held") return { ok: true, waiting: true, correlation: "synthetic-held-evidence" }; return { ok: true }; } };
  return { adapter, calls };
}
if (scenario === "monitor") {
  const f = setup("monitor"); await failUncertain(f);
  for (let n = 0; n < 80; n++) f.append(receipt("poll_claim", { id: "later-" + n }, time + n));
  eq(f.projection().incident, true); const topic = alarmIncidentTopic(f.projection()); ok(topic.note?.includes("this may not have reached you on Telegram"));
  for (const part of ["SYN", "100", "93", f.packet.observedAt]) ok(topic.note?.includes(part));
  const a = fakeAdapter();
  const results = await Promise.all([escalatePriceIncidents(f.dir, time, a.adapter), escalatePriceIncidents(f.dir, time, a.adapter)]);
  eq(a.calls.filter(c => c === "topic").length, 1); eq(a.calls.filter(c => c === "copy").length, 1); ok(results.flat().some(r => r.status === "copy_delivered"));
  eq(f.projection().incident, true); // Acceptance of escalation is not resolution.
  f.setTime(Date.parse(f.packet.expiresAt) + 86400_000); eq(f.projection().incident, true);
  await resolvePriceIncident(f.dir, f.packet.key, "Synthetic operator reconciled acceptance evidence.", f.state().now, 11);
  eq(f.projection().state, "resolved"); eq(f.projection().incident, false); eq(claimPricePreparation(f.dir, f.state()), undefined);
  const { watchPriceDelivery } = await import("../../scripts/price-delivery-watch");
  const p = await watchPriceDelivery(["--root", f.dir, "--now", new Date(f.state().now).toISOString()]); eq(p.exitCode, 0); eq(p.route, "native_agent_required_cli_does_not_authenticate_outcomes");
}
if (scenario === "monitor_failures") {
  for (const mode of ["topic-fail", "bad-readback", "copy-fail", "held", "capacity", "conflict", "disk"]) {
    const f = setup(mode); await failUncertain(f);
    const topics = mode === "capacity" ? [1, 2, 3].map(n => ({ key: "unrelated-" + n, title: "Now: unrelated ask", state: "needs-you" as const })) : mode === "conflict" ? [{ key: f.projection().incidentId, title: "Now: conflicting ask", state: "needs-you" as const }] : [];
    const a = fakeAdapter(mode, topics), before = JSON.stringify(topics);
    if (mode === "disk") { mkdirSync(join(f.dir, "ideas.lock")); await throws(() => escalatePriceIncidents(f.dir, time, a.adapter)); rmSync(join(f.dir, "ideas.lock"), { recursive: true }); }
    else {
      const result = await escalatePriceIncidents(f.dir, time, a.adapter);
      eq(result[0]?.status, mode === "capacity" ? "topic_capacity" : mode === "conflict" ? "conflicting_topic" : mode === "held" ? "copy_held" : mode === "copy-fail" ? "copy_uncertain" : "topic_uncertain");
      const count = a.calls.length; await escalatePriceIncidents(f.dir, time, a.adapter); eq(a.calls.length, count);
    }
    eq(JSON.stringify(topics), before); eq(f.projection().incident, true);
    if (["capacity", "conflict", "disk"].includes(mode)) eq(a.calls.length, 0);
    if (mode === "held") { const held = f.projection().history.find(r => r.outcome === "escalation_copy_held")!; eq(held.nativeResult, { ok: true, waiting: true, correlation: "synthetic-held-evidence" }); }
    if (mode === "copy-fail") { ok(f.projection().history.some(r => r.outcome === "escalation_topic")); eq(f.projection().history.some(r => r.outcome === "escalation_copy"), false); }
  }
  const many = setup("many-incidents"); await failUncertain(many);
  for (let n = 1; n <= 4; n++) {
    const packet = { ...many.packet, key: "other-packet-" + n };
    many.append(receipt("enqueue", { packet }, time), receipt("terminal", { keys: [packet.key], outcome: "uncertain" }, time));
  }
  const shared = fakeAdapter();
  const both = await Promise.all([escalatePriceIncidents(many.dir, time, shared.adapter), escalatePriceIncidents(many.dir, time, shared.adapter)]);
  eq(shared.calls.filter(c => c === "topic").length, 3); eq(shared.calls.filter(c => c === "copy").length, 3);
  ok(both.flat().some(r => r.status === "topic_capacity")); eq(projectPriceDelivery(readJournal(many.dir), time).filter(r => r.incident).length, 5);
}
if (scenario === "calendar") {
  for (const [day, due] of [["2026-10-19", "2026-10-19T20:15:00.000Z"], ["2026-10-26", "2026-10-26T20:15:00.000Z"], ["2026-11-02", "2026-11-02T21:15:00.000Z"], ["2026-11-27", "2026-11-27T18:15:00.000Z"]]) {
    const at = Date.parse(due!); eq(deliveryMonitorClose(at - 1).due, false); eq(deliveryMonitorClose(at).due, true); eq(deliveryMonitorClose(at).dueAt, due); eq(deliveryMonitorClose(at).day, day);
  }
  for (const day of ["2026-11-26", "2026-10-18"]) { eq(deliveryMonitorClose(Date.parse(day + "T22:00:00Z")).due, false); eq(deliveryMonitorClose(Date.parse(day + "T22:00:00Z")).calendarKnown, true); }
  eq(deliveryMonitorClose(Date.parse("2029-02-10T22:00:00Z")).calendarKnown, false);
}

if (scenario === "native_protocol") {
  const f = setup("native-protocol"); await failUncertain(f);
  const incidentId = f.projection().incidentId;
  const run = (input: unknown) => nativeProxyOperation(f.dir, time, input);
  const before = readFileSync(join(f.dir, "ideas.jsonl"), "utf8");
  await throws(() => run({ operation: "claim", incidentId, topics: [], caller: "forged-identity" }));
  await throws(() => run({ operation: "claim", incidentId, topics: [{ key: "x", title: "x", state: "invalid" }] }));
  await throws(() => run({ operation: "claim", incidentId, topics: [{ key: "x", title: "x", state: "working" }, { key: "x", title: "x", state: "working" }] }));
  await throws(() => run({ operation: "claim", incidentId, topics: [], payload: "x".repeat(32769) }));
  eq(readFileSync(join(f.dir, "ideas.jsonl"), "utf8"), before);
  const claim = await run({ operation: "claim", incidentId, topics: [] }); eq(claim.status, "claimed");
  eq(claim.trust, "reported_by_native_proxy_not_authenticated_by_cli");
  eq(nativeProxyState(f.projection()).status, "topic_uncertain");
  eq((await run({ operation: "claim", incidentId, topics: [] })).status, "escalation_held");
  const association = { incidentId, claimId: claim.claimId };
  await throws(() => run({ operation: "copy-intent", ...association }));
  await throws(() => run({ operation: "topic-result", incidentId, claimId: crypto.randomUUID(), result: { ok: true }, readback: claim.topic }));
  await throws(() => run({ operation: "topic-result", ...association, result: { ok: "true" }, readback: claim.topic }));
  eq((await run({ operation: "topic-result", ...association, result: { ok: true }, readback: { ...claim.topic, key: "unrelated" } })).status, "topic_uncertain");
  await throws(() => run({ operation: "copy-intent", ...association }));
  eq((await run({ operation: "topic-result", ...association, result: { ok: true }, readback: claim.topic })).status, "topic_result_already_recorded");
  eq((await run({ operation: "topic-result", ...association, result: { ok: true }, readback: claim.topic, reconciled: true })).status, "topic_stored");
  eq(nativeProxyState(f.projection()).status, "topic_stored");
  const copy = await run({ operation: "copy-intent", ...association }); eq(copy.status, "copy_claimed");
  eq(nativeProxyState(f.projection()).status, "copy_uncertain");
  eq((await run({ operation: "copy-intent", ...association })).status, "copy_held_for_reconciliation");
  await throws(() => run({ operation: "copy-result", ...association, copyToken: crypto.randomUUID(), result: { ok: true } }));
  eq((await run({ operation: "copy-result", ...association, copyToken: copy.copyToken, result: { ok: true, waiting: true, correlation: { pending: "synthetic-only" } } })).status, "copy_held");
  eq(nativeProxyState(f.projection()).nativeResult, { ok: true, waiting: true, correlation: { pending: "synthetic-only" } });
  eq((await run({ operation: "copy-result", ...association, copyToken: copy.copyToken, result: { ok: true } })).status, "copy_result_already_recorded");
  eq(f.projection().history.some(r => r.outcome === "escalation_copy"), false);
  eq((await run({ operation: "copy-result", ...association, copyToken: copy.copyToken, result: { ok: true }, reconciled: true })).status, "copy_delivered");
  eq(nativeProxyState(f.projection()).status, "copy_delivered"); eq(f.projection().incident, true);
  const fresh = setup("native-cli"); await failUncertain(fresh);
  const invoke = async (input: unknown) => {
    const child = Bun.spawn([process.execPath, "scripts/price-delivery-watch.ts", "--root", fresh.dir, "--now", new Date(time).toISOString(), "--native-proxy-stdin"], { cwd: join(import.meta.dir, "../.."), env: { TMPDIR: process.env.TMPDIR!, DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!, DESK_HTTP_STATE_DIR: process.env.DESK_HTTP_STATE_DIR!, PATH: process.env.PATH!, DESK_DATA_DIR: root, OML_DIR: join(root, "empty-source") }, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
    child.stdin.write(JSON.stringify(input)); child.stdin.end();
    const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    return { code, out, err };
  };
  const cli = await invoke({ operation: "claim", incidentId: fresh.projection().incidentId, topics: [] }); eq(cli.code, 1); eq(cli.err, ""); eq(JSON.parse(cli.out).proxyOperation.status, "claimed");
  const invalid = await invoke({ operation: "claim", incidentId: "unknown", topics: [] }); eq(invalid.code, 2); ok(invalid.err.includes("delivery health is unknown"));
  const failed = setup("native-no-response"); await failUncertain(failed);
  const claimFailure = await nativeProxyOperation(failed.dir, time, { operation: "claim", incidentId: failed.projection().incidentId, topics: [] });
  eq((await nativeProxyOperation(failed.dir, time, { operation: "failure", incidentId: failed.projection().incidentId, claimId: claimFailure.claimId, stage: "topic", reason: "no_response" })).status, "topic_uncertain");
  eq(failed.projection().history.find(r => r.outcome === "escalation_topic_uncertain")?.nativeResult, undefined);
  eq((await nativeProxyOperation(failed.dir, time, { operation: "claim", incidentId: failed.projection().incidentId, topics: [] })).status, "escalation_held");
}

if (scenario.startsWith("crash-child-")) {
  const phase = scenario.slice("crash-child-".length), f = setup("crash-store");
  if (phase === "before-preparation") process.exit(73);
  const batch = claimPricePreparation(f.dir, f.state())!;
  if (phase === "after-preparation") process.exit(73);
  if (phase === "after-api") {
    await deliverPriceBatch(f.dir, batch, text, f.state, async () => { appendFileSync(join(root, "transport-count"), "1"); process.exit(73); }, "synthetic", signal());
  }
  ok(claimPriceDelivery(f.dir, batch, text, f.state()));
  if (phase === "after-intent") process.exit(73);
  ok(terminalPriceBatch(f.dir, batch, "delivered", time, { messageId: 11, answerText: text }));
  if (phase === "after-receipt") process.exit(73);
  recordMessage(f.dir, { time: new Date(time).toISOString(), direction: "out", text, ...{ deliveryBatchId: batch.batchId } });
  if (phase === "after-transcript") process.exit(73);
  await repairPriceBookkeeping(f.dir, time); process.exit(73);
}
if (scenario === "crash_boundaries") {
  for (const phase of ["before-preparation", "after-preparation", "after-intent", "after-api", "after-receipt", "after-transcript", "after-bookkeeping"]) {
    const dir = join(root, phase); mkdirSync(dir);
    const child = Bun.spawn([process.execPath, import.meta.path, dir, "crash-child-" + phase], { env: { TMPDIR: process.env.TMPDIR!, DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!, DESK_HTTP_STATE_DIR: process.env.DESK_HTTP_STATE_DIR!, PATH: process.env.PATH!, DESK_DATA_DIR: dir, OML_DIR: join(dir, "empty-source") }, stdout: "pipe", stderr: "pipe" });
    eq(await child.exited, 73); eq(await new Response(child.stderr).text(), "");
    const store = join(dir, "crash-store"), at = time + 330_000;
    const row = projectPriceDelivery(readJournal(store), at)[0]!;
    eq(row.state, phase === "before-preparation" ? "queued" : phase === "after-preparation" ? "recovery_due" : ["after-intent", "after-api"].includes(phase) ? "uncertain" : "accepted");
    eq(pendingPricePackets(store, at).length, ["before-preparation", "after-preparation"].includes(phase) ? 1 : 0);
    if (row.state === "accepted") { await repairPriceBookkeeping(store, at); eq(readFileSync(join(store, "telegram", "thread.jsonl"), "utf8").trim().split("\n").length, 1); }
    if (phase === "after-api") eq(readFileSync(join(dir, "transport-count"), "utf8"), "1");
  }
}
if (scenario === "listener") {
  const { listenTelegram } = await import("../../scripts/telegram-listen");
  const f = setup("listener"); let now = time, preparations = 0, sends = 0, polls = 0;
  const controller = new AbortController();
  // Preparation fails once, then polling advances the fake clock to the safe retry.
  const api: TelegramApi = async method => {
    if (method === "getWebhookInfo") return { ok: true, status: 200, result: {} };
    if (method === "getUpdates") {
      polls++; await new Promise(r => setTimeout(r, 3));
      if (preparations === 1 && !readJournal(f.dir).receipts.some(r => r.outcome === "delivered")) now = time + 30_000;
      if (sends === 1 && projectPriceDelivery(readJournal(f.dir), now)[0]?.state === "accepted") controller.abort();
      if (polls > 1000) throw new Error("Synthetic listener stalled.");
      return { ok: true, status: 200, result: [] };
    }
    if (method === "sendMessage") { sends++; return { ok: true, status: 200, result: { message_id: 21 } }; }
    throw new Error("Unexpected synthetic API method.");
  };
  await listenTelegram({ dataDir: f.dir, chatId: "synthetic", api, now: () => now, signal: controller.signal, alertsEnabled: () => true,
    run: async () => { preparations++; return { exitCode: preparations === 1 ? 1 : 0, text }; } });
  eq(preparations, 2); eq(sends, 1); eq(projectPriceDelivery(readJournal(f.dir), now)[0]!.state, "accepted");
}
eq(networkCalls, 0);
console.log(JSON.stringify({ scenario, checks, networkCalls }));
