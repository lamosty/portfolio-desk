#!/usr/bin/env bun
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync, mkdirSync, chmodSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { ROOT, config } from "../src/config";
import { isOwnerTelegramMessage, isRetainedOwnerInput, recentThread, recordMessage, sendTelegram, telegramApi, telegramDirectory, telegramSettings, type TelegramApi, type ThreadMessage } from "../src/telegram";
import { heardLine, readTelegramMessage, type IncomingTelegramMessage } from "../src/telegram-media";
import { secret } from "../src/config";
import { DEFAULT_TELEGRAM_QUIET_SECONDS, configuredTelegramReplyMinutes, telegramQuietSeconds, telegramReplyMinutes, telegramReplyTimeoutText } from "../src/telegram-runtime";
import { telegramRoutingSettings, primaryEngine, usageReader, allowanceInsufficient, sharedAllowanceDelta, ROUTING_GUARD, SHARED_ALLOWANCE_NOTICE, astraUsageReader, alarmRoute, ASTRA_CHOICE } from "../src/telegram-routing";
import { readBoardQuota, recheckAstra } from "../src/board-allowance";
import type { TelegramMeta } from "./telegram-evidence";
import { recordTelegramEvidence } from "./telegram-evidence";
import { priceAlertsEnabled, pendingPricePackets, claimPricePreparationAsync, terminalPriceBatchAsync, deliverPriceBatch, repairPriceBookkeeping } from "../src/price-watch-runner";
import { ownerInputWitnesses } from "../src/idea-journal";
import { currentOwnerMode } from "../src/price-watch";
import { adoptAlarmReads, reconcileAlarmReads, readyAlarmRead, updateAlarmTurn, type AlarmTurn, ALARM_USAGE_SHORT, ALARM_USAGE_UNKNOWN } from "../src/alarm-read";
import { acceptOrderMessage, deliverOrderNotices, requestOrderCancellation } from "../src/orders-telegram";
import { replyInConversation, type ConversationReply, type WaitingNotice } from "../src/telegram-conversation";
import type { AskInbox } from "../src/web/ask-store";

type Update = { update_id: number; message?: IncomingTelegramMessage };
type State = { offset: number; pending: ThreadMessage[]; lastReceived: number; runs: number[]; capNotice: boolean; activeAnswer?: boolean };
export type ReplyRunner = (contextFile: string, signal: AbortSignal, minutes?: number, waiting?: WaitingNotice) => Promise<ConversationReply>;

export async function runReply(contextFile: string, inputSignal: AbortSignal, minutes = configuredTelegramReplyMinutes(), waiting?: WaitingNotice): Promise<ConversationReply> {
  const context = JSON.parse(readFileSync(contextFile, "utf8"));
  if ((!context.kind || context.kind === "owner_reply") && !context.alarmReads?.length) return replyInConversation(context, inputSignal, minutes, waiting);
  return runJobReply(contextFile, inputSignal, minutes);
}

// Accepted-alarm reads and agreed-price preparation keep their existing job route.
export async function runJobReply(contextFile: string, inputSignal: AbortSignal, minutes = configuredTelegramReplyMinutes()): Promise<ConversationReply> {
  const context = JSON.parse(readFileSync(contextFile, "utf8"));
  const trigger = context.kind === "agreed_price_trigger";
  const alarm = context.kind === "alarm_reply" || Array.isArray(context.alarmReads) && context.alarmReads.length > 0;
  if (context.kind && !["owner_reply", "alarm_reply", "agreed_price_trigger"].includes(context.kind)) throw new Error("Invalid routed context.");
  const deadline = trigger ? Date.parse(context.deadlineAt) : Infinity;
  if (trigger && (!Number.isFinite(deadline) || deadline <= Date.now() || !Array.isArray(context.packets) || !context.packets.length || context.packets.length > 3)) return { text: "", exitCode: 143 };
  const signal = trigger ? AbortSignal.any([inputSignal, AbortSignal.timeout(Math.max(1, Math.min(deadline - Date.now(), Math.min(minutes, 5) * 60_000)))]) : inputSignal;
  if (signal.aborted) return { text: "", exitCode: 143 };
  // Text stays in a private file/stdin. Only a file path enters argv, never the owner's words.
  // Bound the whole job, including preparation/publication, using the existing process owner.
  const cap = telegramReplyMinutes(String(trigger ? Math.min(minutes, 5) : minutes));
  const settings = telegramRoutingSettings(), configuredPrimary = primaryEngine(), readUsage = usageReader(settings.usageReader), readAstra = astraUsageReader(settings.astraUsageReader);
  const boardRouting = !!settings.boardUsageReader && !trigger;
  const primary = alarm || boardRouting ? { engine: "claude" as const, model: "opus", effort: configuredPrimary.engine === "claude" ? configuredPrimary.effort : null } : configuredPrimary;
  const fallback = alarm || boardRouting ? ASTRA_CHOICE : settings.fallback;
  const dataDir = config().dataDir, dir = join(telegramDirectory(dataDir), "attempts");
  mkdirSync(dir, { recursive: true, mode: 0o700 }); chmodSync(dir, 0o700);
  mkdirSync(join(dataDir, "logs"), { recursive: true });
  const messages = trigger ? [] : context.newMessages as ThreadMessage[];
  const input = { text: messages.some(m => Boolean(m.text?.trim())), image: messages.some(m => m.media?.some(a => a.kind === "image")), ...(trigger ? { trigger: true as const } : {}) };
  const answerId = randomUUID(), answerStarted = Date.now();
  const boardQuota = boardRouting ? await readBoardQuota(settings.boardUsageReader, signal) : undefined;
  let before = boardQuota ? boardQuota.claude : await readUsage(signal);
  const initialClaude = before;
  let claudeProvenShort = false;
  const insufficient = allowanceInsufficient(before, primary.engine);
  let role: "primary" | "fallback" = insufficient && fallback ? "fallback" : "primary";
  let choice = role === "fallback" ? fallback! : primary;
  let reason = role === "fallback" ? "allowance_insufficient" : insufficient ? "insufficient_fallback_disabled" : before.status === "unknown" ? "usage_unknown_try_primary" : primary.engine !== "claude" ? "primary_usage_not_applicable" : "primary_allowance_available";
  if (alarm || boardRouting && insufficient) {
    const astra = boardQuota ? boardQuota.astra : before.status === "known" && !insufficient ? undefined : await readAstra(signal);
    const route = alarmRoute(before, astra ?? { status: "unknown", checkedAt: new Date().toISOString(), reused: false });
    if (route === "short" || route === "unknown") return { text: route === "short" ? ALARM_USAGE_SHORT : ALARM_USAGE_UNKNOWN, exitCode: 0 };
    role = route === "opus" ? "primary" : "fallback"; choice = role === "primary" ? primary : ASTRA_CHOICE;
    reason = `${alarm ? "alarm" : "board"}_${route === "opus" ? "opus" : "astra"}_allowance_available`;
    if (role === "fallback" && astra) before = astra;
  }
  for (let attempt = 1; attempt <= 2; attempt++) {
    if (signal.aborted) return { text: "", exitCode: 143 };
    const started = Date.now(), metaFile = join(dir, `${answerId}-${attempt}.json`);
    const meta: TelegramMeta = { dataDir, telegram: { answerId, attempt, role, routeReason: reason, choice, input, replyMinutes: cap, guard: ROUTING_GUARD,
      contextKind: trigger ? "agreed_price_trigger" : context.kind === "alarm_reply" ? "alarm_reply" : "owner_reply", ...(trigger ? { triggerBatchId: context.batchId } : {}),
      allowanceBefore: before, sharedAllowanceNotice: SHARED_ALLOWANCE_NOTICE, startedAt: new Date(started).toISOString() } };
    writeFileSync(metaFile, JSON.stringify(meta), { mode: 0o600, flag: "wx" });
    // Reply children opt into exit 4 on recognized limits so this listener can route a fallback.
    const env: NodeJS.ProcessEnv = { ...process.env, DESK_JOB_LIMIT_EXIT: "4", DESK_TELEGRAM_REPLY_MINUTES: String(cap), DESK_DATA_DIR: dataDir, DESK_TELEGRAM_RUN_META: metaFile };
    for (const key of ["DESK_BOARD_USAGE_READER", "DESK_TELEGRAM_USAGE_READER", "DESK_TELEGRAM_ASTRA_USAGE_READER", "DESK_TELEGRAM_FALLBACK_ENGINE", "DESK_TELEGRAM_FALLBACK_MODEL", "DESK_TELEGRAM_FALLBACK_EFFORT"]) delete env[key];
    if (role === "fallback" || alarm || boardRouting) {
      env.DESK_JOB_ENGINE = choice.engine; env.DESK_JOB_MODEL = choice.model!;
      if (choice.effort) env.DESK_JOB_EFFORT = choice.effort; else delete env.DESK_JOB_EFFORT;
    }
    let result: { text: string; exitCode: number } | undefined, thrown = false;
    try {
      // Freeze the parsed cap across the outer job and its engine.
      const child = Bun.spawn(["bash", join(ROOT, "ops/run-engine.sh"), `${cap}m`, "bash", join(ROOT, "scripts/run-job.sh"), trigger ? "price-alert" : "reply", contextFile], {
        cwd: ROOT, env, stdout: "pipe", stderr: "ignore",
      });
      const stop = () => child.kill("SIGTERM");
      signal.addEventListener("abort", stop, { once: true });
      if (signal.aborted) stop();
      try {
        const [text, exitCode] = await Promise.all([new Response(child.stdout).text(), child.exited]);
        result = { text: text.trim(), exitCode };
      } catch {
        stop(); await child.exited; throw new Error();
      } finally { signal.removeEventListener("abort", stop); }
    } catch { thrown = true; }
    const ended = Date.now(), after = boardRouting
      ? { status: "unknown" as const, reason: "not_collected_one_snapshot", checkedAt: new Date(ended).toISOString(), reused: false }
      : await (alarm && choice.engine === "codex" ? readAstra : readUsage)(signal, true);
    const verifiedUsageLimit = (() => {
      if (result?.exitCode !== 4 || !(alarm || boardRouting)) return false;
      try { return readFileSync(join(dataDir, "logs/runs.jsonl"), "utf8").split("\n").filter(Boolean).some(line => {
        try { const row = JSON.parse(line); return row.telegram?.answerId === answerId && row.telegram?.attempt === attempt && row.engine === choice.engine && row.limitKind === "usage" && row.exitCode === 4; } catch { return false; }
      }); } catch { return false; }
    })();
    const retry = !thrown && !signal.aborted && result?.exitCode === 4 && role === "primary" && attempt === 1 && fallback !== null && (!(alarm || boardRouting) || verifiedUsageLimit);
    Object.assign(meta.telegram, { endedAt: new Date(ended).toISOString(), elapsedMs: ended - started, exitCode: result?.exitCode ?? 1,
      thrownFailure: thrown, cancelled: signal.aborted, agentExitCode: result?.exitCode ?? 1, evidenceCompletion: "pending",
      allowanceAfter: after, sharedAllowanceDelta: sharedAllowanceDelta(before, after),
      ...(!retry ? { answer: { answerId, startedAt: new Date(answerStarted).toISOString(), endedAt: new Date().toISOString(),
        elapsedMs: Date.now() - answerStarted, attempts: attempt, finalExitCode: result?.exitCode ?? 1, input } } : {}) });
    writeFileSync(metaFile, JSON.stringify(meta), { mode: 0o600 });
    const recorded = await recordTelegramEvidence(metaFile, signal);
    if (recorded !== "recorded" || signal.aborted) {
      const exitCode = signal.aborted ? 143 : 1;
      Object.assign(meta.telegram, { cancelled: signal.aborted, exitCode, evidenceCompletion: recorded,
        answer: { answerId, startedAt: new Date(answerStarted).toISOString(), endedAt: new Date().toISOString(),
          elapsedMs: Date.now() - answerStarted, attempts: attempt, finalExitCode: exitCode, input } });
      writeFileSync(metaFile, JSON.stringify(meta), { mode: 0o600 });
      // Cancellation gets one nonblocking, one-second bookkeeping attempt. A held
      // lock cannot delay it; keep private metadata if recording remains unavailable.
      const cleanup = await recordTelegramEvidence(metaFile, AbortSignal.timeout(1000), 1, false);
      if (cleanup === "recorded") rmSync(metaFile, { force: true });
      return { text: "", exitCode };
    }
    rmSync(metaFile, { force: true });
    if (thrown) throw new Error("Telegram reply agent could not start.");
    if (!retry) {
      if ((alarm || boardRouting) && verifiedUsageLimit && choice.engine === "codex") {
        const route = alarmRoute(initialClaude, before, claudeProvenShort, true);
        return { text: route === "short" ? ALARM_USAGE_SHORT : ALARM_USAGE_UNKNOWN, exitCode: 0 };
      }
      if (!alarm && role === "fallback" && result?.exitCode === 0 && result.text) {
        const engine = { claude: "Claude", codex: "Codex", opencode: "OpenCode" }[choice.engine];
        return { ...result, text: `${result.text}\n\nAnswered by ${engine} / ${choice.model}.` };
      }
      return result!;
    }
    // A fully finished recognized limit keeps its unpublished draft. The next
    // run-job invocation prepares an independent draft and publishes only itself.
    if (alarm || boardRouting) {
      // The finished, recognized Claude usage-limit attempt has been fully reaped
      // and durably recorded above. It is confirmed short for this answer only.
      claudeProvenShort = true;
      const astra = boardQuota ? recheckAstra(boardQuota.astra) : await readAstra(signal, true), route = alarmRoute(initialClaude, astra, true);
      if (route !== "astra") return { text: route === "short" ? ALARM_USAGE_SHORT : ALARM_USAGE_UNKNOWN, exitCode: 0 };
      before = astra;
    } else before = await readUsage(signal);
    role = "fallback"; choice = fallback!; reason = "recognized_limit";
  }
  throw new Error("Telegram reply could not finish.");
}

export async function listenTelegram(input: {
  api: TelegramApi; chatId: string; dataDir: string; run: ReplyRunner; signal: AbortSignal;
  runsPerHour?: number; now?: () => number; quietMs?: number; transcriber?: string; replyMinutes?: number;
  alertsEnabled?: () => boolean;
  ask?: AskInbox;
}) {
  const { api, chatId, dataDir, run, signal } = input;
  const now = input.now ?? Date.now, quietMs = input.quietMs ?? DEFAULT_TELEGRAM_QUIET_SECONDS * 1000, cap = input.runsPerHour ?? 20;
  const replyMinutes = telegramReplyMinutes(input.replyMinutes === undefined ? undefined : String(input.replyMinutes));
  if (!Number.isInteger(cap) || cap < 1) throw new Error("DESK_TELEGRAM_RUNS_PER_HOUR must be a positive integer.");
  const dir = telegramDirectory(dataDir), file = join(dir, "state.json");
  let state: State = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : { offset: 0, pending: [], lastReceived: 0, runs: [], capNotice: false };
  if (!Number.isSafeInteger(state.offset) || state.offset < 0 || !Array.isArray(state.pending) || !Array.isArray(state.runs)) throw new Error("Telegram state could not be read; it was left untouched.");
  state.pending = state.pending.filter(m => isRetainedOwnerInput(m, chatId));
  const save = () => {
    writeFileSync(file + ".tmp", JSON.stringify(state), { mode: 0o600 });
    renameSync(file + ".tmp", file);
  };
  // Production startup already owns listener.lock. A leftover marker is stale;
  // clear it without replaying claimed work or disturbing the retained next burst.
  if (state.activeAnswer !== undefined) { delete state.activeAnswer; save(); }
  const webhook = async () => {
    const response = await api("getWebhookInfo", {}, signal);
    if (!response.ok) throw new Error("Telegram webhook status could not be checked.");
    return Boolean((response.result as { url?: string })?.url);
  };
  if (await webhook()) throw new Error("Telegram has a webhook; remove it yourself before running this listener.");
  input.ask?.recover();
  // Runtime adoption is explicit here, never in MCP/import or producer code.
  const alarmAdmission = adoptAlarmReads(dataDir, chatId);
  reconcileAlarmReads(dataDir, alarmAdmission, now());

  let timer: ReturnType<typeof setTimeout> | undefined, active: Promise<void> | undefined, fatal: Error | undefined;
  let receivingOwner = false;
  const controller = new AbortController();
  const stop = () => { clearTimeout(timer); controller.abort(); };
  signal.addEventListener("abort", stop, { once: true });
  const workSignal = AbortSignal.any([signal, controller.signal]);
  const retryPause = () => new Promise<void>(resolve => {
    const finish = () => { clearTimeout(wait); workSignal.removeEventListener("abort", finish); resolve(); };
    const wait = setTimeout(finish, 3000);
    workSignal.addEventListener("abort", finish, { once: true });
    if (workSignal.aborted) finish();
  });
  const send = async (text: string, conversation?: string) => {
    if (workSignal.aborted) return;
    if (await sendTelegram(api, chatId, dataDir, text, conversation ? [{ text: "Open", url: conversation }] : [], now) < 0) throw new Error("Telegram refused the desk's reply.");
  };
  const schedule = () => {
    clearTimeout(timer);
    if (active || receivingOwner || workSignal.aborted) return;
    if (!state.pending.length && !readyAlarmRead(dataDir)) {
      if (input.ask?.pending()) {
        timer = setTimeout(() => {
          active = answerPage().catch(() => {
            fatal = new Error("The page reply could not be recorded."); stop();
          }).finally(() => { active = undefined; schedule(); });
        }, 0);
        return;
      }
      if (!(input.alertsEnabled?.() ?? priceAlertsEnabled()) || !pendingPricePackets(dataDir, now()).length) return;
      timer = setTimeout(() => { active = answerAlert().catch(() => {
        if (workSignal.aborted) return;
        fatal = new Error("The Telegram alert could not be recorded."); stop();
      }).finally(() => { active = undefined; if (state.pending.length || readyAlarmRead(dataDir)) schedule(); }); }, 0);
      return;
    }
    timer = setTimeout(() => {
      active = answer().catch(() => {
        fatal = new Error("The Telegram reply could not be delivered or recorded.");
        stop();
      }).finally(() => { active = undefined; schedule(); });
    }, Math.max(0, state.lastReceived + quietMs - now()));
  };
  const deliverRead = async (alarm: AlarmTurn, answerText: string, ownerInitiated: boolean) => {
    updateAlarmTurn(dataDir, alarm.id, "prepared", now(), { answerText });
    const mode = currentOwnerMode(dataDir, now());
    const quietAllowed = alarm.packets.every(p => /^(sell|trim|exit|reduce|cut)\b/.test(p.decision.action) || p.decision.watchIdentity?.agreement?.quietInterruption);
    if (workSignal.aborted || !ownerInitiated && mode === "quiet" && !quietAllowed) {
      updateAlarmTurn(dataDir, alarm.id, "failed", now(), { reason: workSignal.aborted ? "cancelled_before_read_delivery" : "quiet_delivery_suppressed",
        completionLine: workSignal.aborted ? "No read: delivery was interrupted. Reply here to get one." : "The read is prepared; quiet mode is holding delivery. Reply here to get it." }); return;
    }
    updateAlarmTurn(dataDir, alarm.id, "delivery_intent", now());
    let result;
    try { result = await api("sendMessage", { chat_id: chatId, text: answerText, reply_parameters: { message_id: alarm.messageId } }, workSignal); }
    catch { updateAlarmTurn(dataDir, alarm.id, "uncertain", now(), { reason: "read_delivery_unconfirmed", completionLine: "The read may have reached you on Telegram. Reply here to get one." }); return; }
    const messageId = (result.result as { message_id?: number })?.message_id;
    if (!result.ok || !Number.isSafeInteger(messageId) || messageId! <= 0) {
      updateAlarmTurn(dataDir, alarm.id, result.rejection ? "failed" : "uncertain", now(), { reason: result.rejection ? "read_delivery_rejected" : "read_delivery_unconfirmed",
        completionLine: result.rejection ? "No read: Telegram refused delivery. Reply here to get one." : "The read may have reached you on Telegram. Reply here to get one." }); return;
    }
    // Durable acceptance precedes auxiliary transcript work. Never resend after it.
    updateAlarmTurn(dataDir, alarm.id, "delivered", now(), { answerMessageId: messageId });
    recordMessage(dataDir, { time: new Date(now()).toISOString(), direction: "out", text: answerText });
  };
  const performAnswer = async () => {
    const pending = state.pending;
    const alarm = readyAlarmRead(dataDir);
    const thread = recentThread(dataDir).filter(m => m.direction === "out" || m.source === "page" || isRetainedOwnerInput(m, chatId));
    state.runs = state.runs.filter(time => time > now() - 3_600_000);
    if (state.runs.length < cap) state.capNotice = false;
    // Claim before launching or sending. A crashed run is not replayed on restart: Telegram
    // has no idempotency key for sends, so automatic replay could answer the same burst twice.
    state.pending = [];
    if (alarm && (alarm.status === "prepared" || state.runs.length >= cap)) {
      if (alarm.status === "prepared") state.pending = pending;
      save();
      const text = alarm.status === "prepared" && alarm.answerText ? alarm.answerText : "No read: the hourly reply limit is reached. Reply here later to get one.";
      if (alarm.status !== "prepared") updateAlarmTurn(dataDir, alarm.id, "prepared", now(), { answerText: text, reason: "hourly_cap_no_read", completionLine: text });
      await deliverRead(alarm, text, pending.some(m => !m.readError)); return;
    }
    if (state.runs.length >= cap) {
      const notify = !state.capNotice;
      state.capNotice = true;
      save();
      if (notify) await send("The desk has reached its hourly reply limit. Please try again in an hour.");
      return;
    }
    state.runs.push(now());
    save();
    for (const message of pending.filter(m => m.readError)) await send(message.readError!);
    const readable = pending.filter(m => !m.readError);
    if (!readable.length && !alarm) return;
    if (alarm) Object.assign(alarm, updateAlarmTurn(dataDir, alarm.id, "claimed", now()));
    const context = join(dir, "reply-context.json");
    writeFileSync(context, JSON.stringify({ kind: readable.length ? "owner_reply" : "alarm_reply", thread, newMessages: readable,
      ownerInputWitnesses: readable.length ? ownerInputWitnesses(dataDir, [...thread, ...readable], chatId) : [],
      ...(alarm ? { alarmReads: [alarm], recentOwner10min: state.lastReceived > 0 && now() >= state.lastReceived && now() - state.lastReceived <= 600_000 } : {}) }, null, 2), { mode: 0o600 });
    const typing = () => { if (!workSignal.aborted) void api("sendChatAction", { chat_id: chatId, action: "typing" }, workSignal).catch(() => {}); };
    typing();
    const heartbeat = setInterval(typing, 4000);
    const clearHeartbeat = () => clearInterval(heartbeat);
    workSignal.addEventListener("abort", clearHeartbeat, { once: true });
    if (workSignal.aborted) clearHeartbeat();
    let text: string, conversation: string | undefined;
    try {
      const result = await run(context, workSignal, replyMinutes, link => send("It is still working. Open the conversation to follow along.", link));
      conversation = result.conversation;
      if (result.exitCode === 124) text = alarm ? "No read: preparation timed out. Reply here to get one." : telegramReplyTimeoutText(replyMinutes);
      else if (result.exitCode === 4) text = alarm ? "No read: the agent is unavailable. Reply here to get one." : "The desk could not answer because its agent has reached a usage limit. Please try again later.";
      else if (result.exitCode !== 0) text = alarm ? "No read: the agent failed. Reply here to get one." : "The desk could not answer because its agent failed. Please try again.";
      else if (!result.text.trim()) text = alarm ? "No read: the agent returned no answer. Reply here to get one." : "The desk could not answer because its agent returned an empty answer. Please try again.";
      else if (alarm && result.text.trim().split(/\s+/).length >= 200) text = "The desk could not deliver its read because the answer exceeded its brief. Reply here to ask again.";
      else if (!conversation && result.text.length + heardLine(readable).length > 4096) text = "The desk could not answer because its answer was too long for Telegram. Please ask a narrower question.";
      else text = conversation ? result.text : result.text.trim();
    } catch { text = alarm ? "No read: the agent could not start. Reply here to get one." : "The desk could not answer because its agent failed to start. Please try again."; }
    finally { clearHeartbeat(); workSignal.removeEventListener("abort", clearHeartbeat); rmSync(context, { force: true }); }
    if (!alarm && conversation) {
      // Telegram's transport limit may split a detailed answer, but its text is
      // preserved. Each accepted part carries the same conversation button.
      for (let offset = 0; offset < text.length;) {
        let end = Math.min(offset + 4096, text.length);
        if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1]!)) end--;
        await send(text.slice(offset, end), conversation); offset = end;
      }
    }
    else if (!alarm) await send(heardLine(readable) + text);
    else await deliverRead(alarm, heardLine(readable) + text, readable.length > 0);
  };
  const answer = async () => {
    state.activeAnswer = true;
    save();
    try { await performAnswer(); }
    finally { delete state.activeAnswer; save(); }
  };
  const answerPage = async () => {
    // This runs under the very same `active` slot as Telegram and alarm replies.
    // The web process never launches an agent or writes the listener's state file.
    const turn = input.ask?.claim();
    if (!turn) return;
    state.activeAnswer = true;
    save();
    const context = join(dir, "reply-context.json");
    try {
      state.runs = state.runs.filter(time => time > now() - 3_600_000);
      if (state.runs.length >= cap) {
        input.ask!.finish(turn.id, "The desk's hourly reply allowance is full. Try again later.", true);
        return;
      }
      state.runs.push(now()); save();
      const message: ThreadMessage = { time: new Date(turn.created).toISOString(), direction: "in", text: turn.words,
        source: "page", askId: turn.id, pageContext: turn.context };
      recordMessage(dataDir, message);
      writeFileSync(context, JSON.stringify({ kind: "owner_reply", channel: "page", thread: recentThread(dataDir), newMessages: [message], ownerInputWitnesses: [] }), { mode: 0o600 });
      let result: ConversationReply;
      try { result = await run(context, workSignal, replyMinutes); }
      catch { result = { exitCode: 1, text: "" }; }
      const failed = result.exitCode !== 0 || !result.text.trim();
      const text = failed ? "The desk could not finish this answer. Your question has not been sent again." : result.text;
      // Keep the binding in the private transcript so the next Telegram reply
      // continues this conversation too. No typing, waiting or answer is sent to Telegram.
      recordMessage(dataDir, { time: new Date(now()).toISOString(), direction: "out", text, source: "page", askId: turn.id,
        ...(result.conversation ? { conversation: result.conversation } : {}) });
      input.ask!.finish(turn.id, text, failed);
    } finally {
      rmSync(context, { force: true });
      delete state.activeAnswer; save();
    }
  };
  const answerAlert = async () => {
    if (state.pending.length || receivingOwner || workSignal.aborted) return;
    state.runs = state.runs.filter(time => time > now() - 3_600_000);
    if (state.runs.length >= cap) return;
    state.activeAnswer = true; save();
    const context = join(dir, "price-alert-context.json");
    try {
      const current = () => ({ now: now(), ownerPending: () => receivingOwner || !!state.pending.length, mode: currentOwnerMode(dataDir, now()) });
      const batch = await claimPricePreparationAsync(dataDir, current, workSignal);
      if (!batch) return;
      state.runs.push(now()); save();
      batch.deadlineAt = new Date(Math.min(Date.parse(batch.deadlineAt), now() + Math.min(replyMinutes, 5) * 60_000)).toISOString();
      writeFileSync(context, JSON.stringify(batch), { mode: 0o600 });
      const signal = AbortSignal.any([workSignal, AbortSignal.timeout(Math.max(1, Date.parse(batch.deadlineAt) - now()))]);
      let result;
      try { result = await run(context, signal, Math.min(replyMinutes, 5)); }
      catch { if (!await terminalPriceBatchAsync(dataDir, batch, "preparation_failed", now())) throw new Error("Alarm preparation receipt could not be recorded."); return; }
      if (result.exitCode !== 0 || signal.aborted || !result.text.trim() || result.text.length > 4096) { if (!await terminalPriceBatchAsync(dataDir, batch, signal.aborted ? "cancelled_or_expired" : "preparation_failed", now())) throw new Error("Alarm preparation receipt could not be recorded."); return; }
      await deliverPriceBatch(dataDir, batch, result.text, current, api, chatId, signal, alarmAdmission);
      reconcileAlarmReads(dataDir, alarmAdmission, now());
    } finally { rmSync(context, { force: true }); delete state.activeAnswer; save(); }
  };
  let askTimer: ReturnType<typeof setInterval> | undefined;
  if (input.ask) {
    const tick = () => {
      if (workSignal.aborted) return;
      try {
        input.ask!.heartbeat(cap - state.runs.filter(time => time > now() - 3_600_000).length);
        schedule();
      } catch { fatal = new Error("The page inbox could not be read."); stop(); }
    };
    tick(); askTimer = setInterval(tick, 1000);
  }
  try {
    schedule();
    while (!workSignal.aborted) {
      reconcileAlarmReads(dataDir, alarmAdmission, now());
      await repairPriceBookkeeping(dataDir, now());
      await deliverOrderNotices(dataDir, api, chatId, now);
      let response;
      try { response = await api("getUpdates", { offset: state.offset, timeout: 30, allowed_updates: ["message"] }, workSignal); }
      catch {
        if (workSignal.aborted) break;
        // Only polling is safe to retry after uncertain network delivery.
        await retryPause();
        continue;
      }
      if (workSignal.aborted) break;
      if (response.status === 429 || response.status >= 500) { await retryPause(); continue; }
      if (response.status === 409) {
        const hasWebhook = await webhook();
        throw new Error(hasWebhook ? "Telegram has a webhook; remove it yourself before running this listener." : "Telegram has another getUpdates poller; stop that poller before running this listener.");
      }
      if (!response.ok) throw new Error(`Telegram polling failed (HTTP ${response.status}).`);
      for (const update of response.result as Update[]) {
        if (update.update_id < state.offset) continue;
        state.offset = update.update_id + 1;
        const message = update.message;
        let received: ThreadMessage | undefined;
        if (message && isOwnerTelegramMessage(message, chatId)) {
          if (acceptOrderMessage(dataDir, chatId, message, now(), update.update_id)) {
            state.lastReceived = now();
            save();
            if (message.text?.trim().toLowerCase() === "stop orders") void requestOrderCancellation().catch(() => {});
            continue;
          }
          // Do not let a timer split an album while its downloads are still in progress.
          clearTimeout(timer);
          const capped = state.runs.filter(time => time > now() - 3_600_000).length >= cap;
          receivingOwner = true;
          try { received = capped ? { time: new Date(message.date * 1000).toISOString(), direction: "in", text: message.text ?? message.caption ?? "", telegram: { chat: { id: message.chat.id, type: message.chat.type }, from: { id: message.from?.id, is_bot: message.from?.is_bot } }, readError: "That message arrived after the desk reached its hourly reply limit. Please send it again.", ...(message.forward_origin ? { forwarded: true as const } : {}) }
            : await readTelegramMessage(message, { api, chatId, dataDir, signal: workSignal, transcriber: input.transcriber,
              mediaCount: state.pending.filter(m => m.media).length }); } finally { receivingOwner = false; }
          state.pending.push(received);
          state.lastReceived = now();
        }
        // Advance even ignored updates, and persist the pending burst alongside its offset.
        save();
        if (received) recordMessage(dataDir, received);
      }
      schedule();
    }
  } finally {
    clearInterval(askTimer);
    input.ask?.offline();
    stop();
    signal.removeEventListener("abort", stop);
    await active;
  }
  if (fatal) throw fatal;
}

function listenerSettings() {
  telegramRoutingSettings();
  return { ...telegramSettings(), quietMs: telegramQuietSeconds(process.env.DESK_TELEGRAM_QUIET_SECONDS ?? secret("DESK_TELEGRAM_QUIET_SECONDS")) * 1000,
    replyMinutes: configuredTelegramReplyMinutes() };
}

if (import.meta.main) {
  // An OS-held lock prevents two local listeners racing the same state and burst timers.
  // flock releases it on every exit, including SIGKILL; no stale PID files to guess about.
  if (process.env.DESK_TELEGRAM_LOCKED !== "1") {
    try {
      const settings = listenerSettings();
      const child = Bun.spawn(["flock", "--no-fork", "-n", "-E", "73", join(telegramDirectory(settings.dataDir), "listener.lock"), process.execPath, import.meta.path], {
        env: { ...process.env, DESK_TELEGRAM_LOCKED: "1" }, stdout: "inherit", stderr: "inherit",
      });
      const stop = () => child.kill("SIGTERM");
      process.on("SIGTERM", stop); process.on("SIGINT", stop);
      const status = await child.exited;
      if (status === 73) console.error("A Telegram listener is already running in this data directory.");
      process.exitCode = status;
    } catch (error) {
      console.error(error instanceof Error && /^(Set DESK_|DESK_TELEGRAM_)/.test(error.message) ? error.message : "Telegram listener could not start; check its settings and flock installation.");
      process.exitCode = 1;
    }
  } else {
    try {
      const settings = listenerSettings(), controller = new AbortController();
      process.on("SIGTERM", () => controller.abort()); process.on("SIGINT", () => controller.abort());
      // Routed jobs import this module under an already-running trigger deadline.
      // Load optional web configuration and Ask storage only in listener startup.
      const { readSiteConfig } = await import("../src/web/site-auth");
      const ask = readSiteConfig(settings.dataDir)?.ask?.enabled ? new (await import("../src/web/ask-store")).AskStore(settings.dataDir) : undefined;
      try {
        await listenTelegram({ ...settings, api: telegramApi(settings.token), run: runReply, signal: controller.signal, transcriber: secret("DESK_TELEGRAM_TRANSCRIBER"), runsPerHour: Number(process.env.DESK_TELEGRAM_RUNS_PER_HOUR ?? 20), ask });
      } finally { ask?.close(); }
    } catch (error) {
      // Our errors contain fixed explanations only. Never print raw API or runner errors.
      console.error(error instanceof Error && /^(Telegram|Set DESK_|DESK_TELEGRAM_|The Telegram)/.test(error.message) ? error.message : "Telegram listener stopped because its private state could not be read or saved.");
      process.exitCode = 1;
    }
  }
}
