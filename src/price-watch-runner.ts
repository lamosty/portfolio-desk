import { constants, mkdirSync, lstatSync, readFileSync, openSync, closeSync, fstatSync, fsyncSync } from "node:fs";
import { join } from "node:path";
import { config, ROOT, type DeskConfig } from "./config";
import { appendJournalRows, ownedText, readJournal, receipt, requireJournalIntegrity, safeRoot, withJournalLock, withJournalLockAsync, JournalBusyError, type Receipt } from "./idea-journal";
import { afterInstant, alarmAfterInstant, indicativePacket, intervalPacket, closePackets, digest, gateReason, latestDecisions, sessionInstant, tradePacket, type TriggerPacket, type Decision } from "./price-watch-model";
import { savedPriceWatch, refreshSymbols, currentOwnerMode } from "./price-watch";
import { minuteCoverage, type AlarmInterval } from "./calc/price-watch-evidence";
import { cachedQuote, type Quote } from "./data/marketdata";
import { bars, type Bar } from "./data/bars";
import { quoteSession, sessionClock, usRegularCloseMinute } from "./data/volume";
import { recordMessage, type TelegramApi } from "./telegram";
import { alarmReadAcceptance, type AlarmAdmission } from "./alarm-read";
import { DELIVERY_VERSION, PREPARATION_LEASE_MS, projectPriceDelivery } from "./price-delivery";

export function alertBrief(cfg: DeskConfig): string | undefined {
  try { return readFileSync(join(ROOT, "jobs/price-alert.md"), "utf8"); } catch { /* Missing installation file is ineligible. */ }
}
const cadenceMinute = (value: unknown) => {
  if (typeof value !== "string" || !/^\d\d:\d\d$/.test(value)) return;
  const [h,m] = value.split(":").map(Number); return h! < 24 && m! < 60 ? h! * 60 + m! : undefined;
};
export function validatedCadence(cfg: DeskConfig, now = Date.now()) {
  const c = cfg.priceWatch?.cadence;
  if (!c || !Number.isFinite(now) || c.timeZone !== "America/New_York" || typeof c.verifiedAt !== "string" || !Number.isFinite(Date.parse(c.verifiedAt)) || Date.parse(c.verifiedAt) > now
    || !Number.isInteger(c.everyMinutes) || c.everyMinutes < 1 || c.everyMinutes > 390 || !Array.isArray(c.weekdays) || !c.weekdays.length || c.weekdays.some(d => !Number.isInteger(d) || d < 1 || d > 5)) return;
  if(c.closeOffsetsMinutes!==undefined&&(!Array.isArray(c.closeOffsetsMinutes)||c.closeOffsetsMinutes.length>4||new Set(c.closeOffsetsMinutes).size!==c.closeOffsetsMinutes.length||c.closeOffsetsMinutes.some(n=>!Number.isInteger(n)||n!==-1&&(n<1||n>60))))return;
  const start = cadenceMinute(c.start), end = cadenceMinute(c.end);
  if (start === undefined || end === undefined || start < 570 || end > 960 || end < start) return;
  return c;
}
export function pollOccurrence(cfg: DeskConfig, startedAt: string) {
  const now = Date.parse(startedAt), c = validatedCadence(cfg, now);
  if (!c) return;
  const start = cadenceMinute(c.start)!, end = cadenceMinute(c.end)!, clock = sessionClock(startedAt), close = usRegularCloseMinute(clock.date);
  if (close === undefined || !c.weekdays.includes(new Date(clock.date + "T12:00:00Z").getUTCDay())) return;
  const closing=c.closeOffsetsMinutes?.map(n=>close+n).sort((a,b)=>b-a).find(m=>now>=sessionInstant(clock.date,m)&&now-sessionInstant(clock.date,m)<=300000);
  if(closing!==undefined){const at=sessionInstant(clock.date,closing);return {id:digest(JSON.stringify([c.timeZone,new Date(at).toISOString()])),occurrenceAt:new Date(at).toISOString(),cadenceHash:digest(JSON.stringify({...c,verifiedAt:undefined})),phase:"close"};}
  if(quoteSession(startedAt)!=="regular")return;
  const slot = start + Math.floor((clock.minute - start) / c.everyMinutes) * c.everyMinutes;
  if (slot < start || slot > Math.min(end, close)) return;
  const at = sessionInstant(clock.date, slot);
  if (now < at || now - at > 300_000) return;
  return { id: digest(JSON.stringify([c.timeZone, new Date(at).toISOString()])), occurrenceAt: new Date(at).toISOString(), cadenceHash: digest(JSON.stringify({ ...c, verifiedAt: undefined })) };
}
export function priceAlertsEnabled(cfg = config(), now = Date.now()) { return cfg.priceWatch?.enabled === true && !!alertBrief(cfg) && !!validatedCadence(cfg, now); }

export type AlarmRefreshRequest = { at: string; windows: Record<string,{from:string;to:string}>; closeSymbols: string[] };
export type AlarmRefreshResult = { quotes: Quote[]; outcome: string; intervals?: AlarmInterval[]; closes?: {symbol:string;bars:Bar[]}[] };
/** Own one finite child. Cancellation closes its broker client and pending HTTP work. */
export async function boundedQuoteRefresh(symbols: string[], signal: AbortSignal, request?: AlarmRefreshRequest): Promise<AlarmRefreshResult> {
  if (signal.aborted || !symbols.length) return { quotes: [], outcome: signal.aborted ? "cancelled" : "empty_selection" };
  const child = Bun.spawn([process.execPath, join(ROOT, "scripts/price-watch.ts"), "refresh"], { cwd: ROOT, env: { ...process.env, DESK_DATA_DIR: config().dataDir }, stdin: "pipe", stdout: "pipe", stderr: "ignore" });
  child.stdin.write(JSON.stringify(request ? {symbols:symbols.slice(0,50),...request} : symbols.slice(0,50))); child.stdin.end();
  let kill: ReturnType<typeof setTimeout> | undefined;
  const stop = () => { child.kill("SIGTERM"); kill = setTimeout(() => child.kill("SIGKILL"), 1000); };
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(30_000)]);
  deadline.addEventListener("abort", stop, { once: true }); if (deadline.aborted) stop();
  try {
    const [raw, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
    if (deadline.aborted || code !== 0 || raw.length > 1_048_576) return { quotes: [], outcome: deadline.aborted ? "cancelled_or_timeout" : "refresh_failed" };
    const rows = JSON.parse(raw);
    if(Array.isArray(rows)) return rows.length<=50 ? {quotes:rows.filter(q=>symbols.includes(q.symbol)),outcome:"observed"} : {quotes:[],outcome:"invalid_refresh"};
    if(!rows||!Array.isArray(rows.quotes)||rows.quotes.length>50||!Array.isArray(rows.intervals)||rows.intervals.length>50||!Array.isArray(rows.closes)||rows.closes.length>50)return {quotes:[],outcome:"invalid_refresh"};
    return {quotes:rows.quotes.filter((q:Quote)=>symbols.includes(q.symbol)),intervals:rows.intervals.filter((e:AlarmInterval)=>symbols.includes(e.symbol)),closes:rows.closes.filter((e:{symbol:string})=>symbols.includes(e.symbol)),outcome:rows.outcome==="partial_refresh"?"partial_refresh":"observed"};
  } catch { stop(); await child.exited; return { quotes: [], outcome: "refresh_failed" }; }
  finally { clearTimeout(kill); deadline.removeEventListener("abort", stop); }
}
export async function pollPriceWatch(root: string, invocationId: string, startedAt: string, signal: AbortSignal,
  refresh = boundedQuoteRefresh, cfg = config(), scheduled = false, clock = Date.now) {
  const occurrence = pollOccurrence(cfg, startedAt);
  if (!scheduled || !priceAlertsEnabled(cfg, clock()) || !occurrence) return { outcome: "parked_or_unscheduled", view: savedPriceWatch(root, clock()) };
  const currentOccurrence = () => priceAlertsEnabled(cfg, clock()) && pollOccurrence(cfg, new Date(clock()).toISOString())?.id === occurrence.id;
  let symbols: string[] = [], claimed;
  const request:AlarmRefreshRequest={at:startedAt,windows:{},closeSymbols:[]};
  try {
    claimed = await withJournalLockAsync(root, signal, () => {
      const j = readJournal(root); requireJournalIntegrity(j);
      if (j.receipts.some(r => r.journalKind === "poll_claim" && r.id === occurrence.id)) return "already_claimed";
      if (!currentOccurrence()) return "phase_expired";
      const now = clock();
      // Frequent alarm polls must not buy data for research proposals. Resolve
      // heads before filtering so a revoked/replaced agreement cannot reappear.
      const heads=latestDecisions(j.ideas);
      const mode=currentOwnerMode(root,now);
      const armed=heads.filter(i=>!gateReason(i,now,mode,true));
      symbols = refreshSymbols(armed, Object.fromEntries(armed.map(i => [i.symbol, cachedQuote(i.symbol, root)])), now, cfg.marketdata.maxQuoteSymbols).symbols;
      const day=sessionClock(startedAt).date,open=sessionInstant(day,570),stop=Math.min(clock(),sessionInstant(day,usRegularCloseMinute(day)!));
      for(const symbol of symbols){
        const plans=armed.filter(i=>i.symbol===symbol&&i.watchIdentity?.agreement);
        if(!plans.length)continue;
        if(plans.some(i=>i.marketWatch))request.closeSymbols.push(symbol);
        const entries=plans.filter(i=>!i.marketWatch);if(!entries.length)continue;
        let from=Math.max(open,Math.ceil((Math.min(...entries.map(alarmAfterInstant))+1)/60000)*60000);
        for(const r of j.receipts)if(r.journalKind==="poll_result"&&j.receipts.some(p=>p.journalKind==="publication_commit"&&p.invocationId===r.invocationId)&&Array.isArray(r.intervals))for(const e of r.intervals as AlarmInterval[]){if(e.symbol!==symbol||sessionClock(e.from).date!==day)continue;const c=minuteCoverage(e,Date.parse(e.observedAt));if(c)from=Math.max(from,Date.parse(c.coveredThrough));}
        if(from<stop)request.windows[symbol]={from:new Date(from).toISOString(),to:new Date(stop).toISOString()};
      }
      appendJournalRows(root, [receipt("poll_claim", { ...occurrence, invocationId, symbols }, now)]); return "claimed";
    });
  } catch (e) { if (e instanceof JournalBusyError) return { outcome: "poll_lock_unavailable", pollId: occurrence.id }; throw e; }
  if (claimed !== "claimed") return { outcome: claimed, pollId: occurrence.id };
  signal.throwIfAborted();
  if (!currentOccurrence()) return { outcome: "claimed_phase_expired", pollId: occurrence.id };
  const result: AlarmRefreshResult = symbols.length ? await refresh(symbols, signal,request) : {quotes:[], outcome:"empty_selection"};
  signal.throwIfAborted();
  if(result.intervals?.some(e=>!request.windows[e.symbol]||e.from!==request.windows[e.symbol]!.from||e.to!==request.windows[e.symbol]!.to||!minuteCoverage(e,clock())))return {outcome:"invalid_interval",pollId:occurrence.id};
  if(result.closes?.some(e=>!request.closeSymbols.includes(e.symbol)||!Array.isArray(e.bars)||e.bars.length>1))return {outcome:"invalid_close",pollId:occurrence.id};
  try {
    await withJournalLockAsync(root, signal, () => appendJournalRows(root, [receipt("poll_result", { id: occurrence.id + ":result", pollId: occurrence.id, invocationId, ...result,
      costBasis: "normal_provider_reservations_in_existing_usage_ledger" }, clock())]));
  } catch (e) { if (e instanceof JournalBusyError) return { outcome: "result_lock_unavailable", pollId: occurrence.id }; throw e; }
  return { ...result, pollId: occurrence.id, view: savedPriceWatch(root, clock()) };
}
function enqueueLocked(root: string, invocationId: string, now: number, getBars: typeof bars, mode: string) {
    const j = readJournal(root); requireJournalIntegrity(j);
    const commit = j.receipts.find(r => r.journalKind === "publication_commit" && r.invocationId === invocationId);
    if (!commit) return [];
    const packets = invocationPackets(j, invocationId, commit.id, now, getBars, mode);
    if (packets.length) appendJournalRows(root, packets.map(packet => receipt("enqueue", { packet }, now)));
    return packets;
}
/** The newswatch gate skips the model only when publishing this poll would enqueue nothing:
 * a skipped run publishes no note, so its packets would wait for the next published run. */
export function packetsAwaitingPublication(root: string, invocationId: string, now = Date.now(), getBars = bars, mode = currentOwnerMode(root, now)) {
  return withJournalLock(root, () => { const j = readJournal(root); requireJournalIntegrity(j); return invocationPackets(j, invocationId, "unpublished", now, getBars, mode); });
}
function invocationPackets(j: ReturnType<typeof readJournal>, invocationId: string, publicationId: string, now: number, getBars: typeof bars, mode: string) {
    const poll = j.receipts.find(r => r.journalKind === "poll_result" && r.invocationId === invocationId);
    const claim = poll && j.receipts.find(r => r.journalKind === "poll_claim" && r.id === poll.pollId && r.invocationId === invocationId);
    if (!poll || !claim || !Array.isArray(poll.quotes)) return [];
    const observations = Object.fromEntries((poll.quotes as Quote[]).map(q => [q.symbol, q]));
    const used = new Set(j.receipts.filter(r => r.journalKind === "enqueue").map(r => (r.packet as TriggerPacket)?.key));
    return latestDecisions(j.ideas).flatMap(i => {
      const interval=Array.isArray(poll.intervals)?(poll.intervals as AlarmInterval[]).find(e=>e.symbol===i.symbol):undefined;
      let t = intervalPacket(i,interval,now,String(poll.pollId),publicationId,mode) ?? tradePacket(i, observations[i.symbol], now, String(poll.pollId), publicationId, mode,true) ?? indicativePacket(i,observations[i.symbol],now,String(poll.pollId),publicationId,mode);
      // Recover a genuine published but not yet enqueued dated interval after
      // completion-lock contention. Never replay an uncommitted job or a stale spot.
      if(!t)for(const prior of j.receipts.filter(r=>r.journalKind==="poll_result"&&r!==poll&&Array.isArray(r.intervals)).slice(-32).reverse()){
        const publication=j.receipts.find(r=>r.journalKind==="publication_commit"&&r.invocationId===prior.invocationId);if(!publication)continue;
        const e=(prior.intervals as AlarmInterval[]).find(e=>e.symbol===i.symbol);
        t=intervalPacket(i,e,now,String(prior.pollId),publication.id,mode);if(t)break;
      }
      const savedClose=Array.isArray(poll.closes)?(poll.closes as {symbol:string;bars:Bar[]}[]).find(e=>e.symbol===i.symbol)?.bars:undefined;
      return t ? [t] : closePackets(i, savedClose?.length?savedClose:getBars(i.symbol), now, String(poll.pollId), publicationId, mode);
    }).filter(p => !used.has(p.key));
}
export function enqueueAfterPublication(root: string, invocationId: string, now = Date.now(), getBars = bars, mode = currentOwnerMode(root, now)) {
  return withJournalLock(root, () => enqueueLocked(root, invocationId, now, getBars, mode));
}
export async function enqueueAfterPublicationAsync(root: string, invocationId: string, signal: AbortSignal, clock = Date.now, getBars = bars, mode?: () => string) {
  try {
    return await withJournalLockAsync(root, signal, () => {
      const now = clock(); return enqueueLocked(root, invocationId, now, getBars, mode?.() ?? currentOwnerMode(root, now));
    });
  } catch (e) { if (e instanceof JournalBusyError) return []; throw e; }
}
export type WorkState = { now: number; ownerPending: () => boolean; mode?: string; getQuote?: (symbol: string) => Quote | undefined; getBars?: (symbol: string) => Bar[] };
function activePacket(packet: TriggerPacket, ideas: Decision[], state: WorkState, root: string) {
  const head = latestDecisions(ideas).find(i => (i.rootId ?? i.id) === packet.rootId);
  if (!head || state.now >= Date.parse(packet.expiresAt) || head.watchIdentity?.generation !== packet.generation || head.watchIdentity.agreement?.identity !== packet.agreementIdentity || gateReason(head, state.now, state.mode,true)) return false;
  if (packet.kind === "trade") return !!tradePacket(head, (state.getQuote ?? (s => cachedQuote(s, root)))(head.symbol), state.now, packet.pollId, packet.publicationId, state.mode,true);
  const poll=readJournal(root).receipts.find(r=>r.journalKind==="poll_result"&&r.pollId===packet.pollId);
  if(packet.kind==="indicative"){if(!Array.isArray(poll?.quotes)||!poll.quotes.some(q=>digest(JSON.stringify(q))===digest(JSON.stringify(packet.observation))))return false;const p=indicativePacket(head,packet.observation,state.now,packet.pollId,packet.publicationId,state.mode);return !!p&&p.price===packet.price&&p.observedAt===packet.observedAt;}
  if(packet.kind==="interval"){if(!Array.isArray(poll?.intervals)||!poll.intervals.some(e=>digest(JSON.stringify(e))===digest(JSON.stringify(packet.interval))))return false;const p=intervalPacket(head,packet.interval,state.now,packet.pollId,packet.publicationId,state.mode);return !!p&&p.price===packet.price&&p.observedAt===packet.observedAt;}
  const recorded=packet.close&&Array.isArray(poll?.closes)&&(poll.closes as {symbol:string;bars:Bar[]}[]).some(e=>e.symbol===head.symbol&&e.bars.some(b=>digest(JSON.stringify(b))===digest(JSON.stringify(packet.close))));
  return closePackets(head, recorded?[packet.close!]:(state.getBars ?? bars)(head.symbol), state.now, packet.pollId, packet.publicationId, state.mode).some(p => p.level === packet.level && p.observedAt === packet.observedAt && p.price === packet.price);
}
function keys(r: Receipt): string[] { return Array.isArray(r.keys) ? r.keys as string[] : []; }
export function pendingPricePackets(root: string, now = Date.now()) {
  return projectPriceDelivery(readJournal(root), now).filter(r => r.state === "queued" || r.state === "recovery_due").map(r => r.packet)
    .sort((a, b) => a.expiresAt.localeCompare(b.expiresAt) || a.observedAt.localeCompare(b.observedAt) || a.key.localeCompare(b.key));
}
function prepareLocked(root: string, state: WorkState) {
    if (state.ownerPending()) return;
    const j = readJournal(root); requireJournalIntegrity(j);
    const pending = pendingPricePackets(root, state.now), expired = pending.filter(p => !activePacket(p, j.ideas, state, root));
    if (expired.length) appendJournalRows(root, [receipt("terminal", { keys: expired.map(p => p.key), outcome: "expired_or_ineligible" }, state.now)]);
    const packets = pending.filter(p => activePacket(p, j.ideas, state, root)).slice(0, 3);
    if (!packets.length || state.ownerPending()) return;
    const batchId = crypto.randomUUID();
    const deadlineAt = new Date(Math.min(state.now + PREPARATION_LEASE_MS, ...packets.map(p => Date.parse(p.expiresAt)))).toISOString();
    // Fence retained delivery code as well: it recognizes terminal holds but
    // does not know about replacement preparation tokens. Never rewrite history.
    const fences = new Map<string, Receipt>();
    for (const row of projectPriceDelivery(j, state.now).filter(r => packets.some(p => p.key === r.packet.key))) {
      if (row.preparation && !row.terminal) fences.set(row.preparation.id, receipt("terminal", { deliveryVersion: DELIVERY_VERSION,
        batchId: row.preparation.id, keys: keys(row.preparation), outcome: "preparation_abandoned", provenNoDispatch: true, retryable: true }, state.now));
    }
    appendJournalRows(root, [...fences.values(), receipt("preparation", { deliveryVersion: DELIVERY_VERSION, id: batchId, keys: packets.map(p => p.key), packetHashes: packets.map(p => digest(JSON.stringify(p))), deadlineAt }, state.now)]);
    return { kind: "agreed_price_trigger" as const, batchId, packets, deadlineAt };
}
export function claimPricePreparation(root: string, state: WorkState) { return withJournalLock(root, () => prepareLocked(root, state)); }
export function claimPricePreparationAsync(root: string, state: () => WorkState, signal: AbortSignal) { return withJournalLockAsync(root, signal, () => prepareLocked(root, state())); }
export type PriceTriggerContext = NonNullable<ReturnType<typeof claimPricePreparation>>;
function terminalLocked(root: string, batch: PriceTriggerContext, outcome: string, now: number, extra: Record<string, unknown>) {
  const j = readJournal(root); requireJournalIntegrity(j);
  if (j.receipts.some(r => r.journalKind === "terminal" && r.batchId === batch.batchId)) return true;
  // A worker whose preparation was replaced cannot close the replacement's keys.
  const rows = projectPriceDelivery(j, now).filter(r => batch.packets.some(p => p.key === r.packet.key));
  if (rows.length !== batch.packets.length || rows.some(r => r.preparation?.id !== batch.batchId)) return false;
  const noDispatch = !rows.some(r => r.claim);
  const retryable = noDispatch && ["preparation_failed", "cancelled_or_expired", "owner_priority_suppressed"].includes(outcome);
  appendJournalRows(root, [receipt("terminal", { ...extra, deliveryVersion: DELIVERY_VERSION,
    ...(retryable ? { retryable: true, provenNoDispatch: true } : {}), batchId: batch.batchId, keys: batch.packets.map(p => p.key), outcome }, now)]); return true;
}
export function terminalPriceBatch(root: string, batch: PriceTriggerContext, outcome: string, now = Date.now(), extra: Record<string, unknown> = {}) {
  return withJournalLock(root, () => terminalLocked(root, batch, outcome, now, extra));
}
export async function terminalPriceBatchAsync(root: string, batch: PriceTriggerContext, outcome: string, now = Date.now(), extra: Record<string, unknown> = {}, signal = AbortSignal.timeout(2000)) {
  try { return await withJournalLockAsync(root, signal, () => terminalLocked(root, batch, outcome, now, extra)); }
  catch (e) { if (e instanceof JournalBusyError || signal.aborted) return false; throw e; }
}
function deliveryLocked(root: string, batch: PriceTriggerContext, text: string, state: WorkState) {
    const j = readJournal(root); requireJournalIntegrity(j);
    const ids = batch.packets.map(p => p.key);
    const prep = j.receipts.find(r => r.journalKind === "preparation" && r.id === batch.batchId);
    const rows = projectPriceDelivery(j, state.now).filter(r => ids.includes(r.packet.key));
    if (!prep || prep.deliveryVersion !== DELIVERY_VERSION || JSON.stringify(keys(prep)) !== JSON.stringify(ids) || rows.length !== ids.length
      || rows.some(r => r.preparation?.id !== batch.batchId || r.state !== "preparing" || r.claim || r.terminal)) return false;
    const valid = ids.length > 0 && ids.length <= 3 && JSON.stringify(prep.packetHashes) === JSON.stringify(batch.packets.map(p => digest(JSON.stringify(p))))
      && Date.parse(batch.deadlineAt) <= Date.parse(String(prep.deadlineAt)) && text.trim() && text.length <= 4096 && state.now < Date.parse(batch.deadlineAt)
      && !state.ownerPending() && batch.packets.every(p => activePacket(p, j.ideas, state, root));
    if (!valid) { terminalLocked(root, batch, state.ownerPending() ? "owner_priority_suppressed" : "invalid_or_expired_preparation", state.now, {}); return false; }
    appendJournalRows(root, [receipt("delivery_claim", { deliveryVersion: DELIVERY_VERSION, batchId: batch.batchId, keys: ids, answerHash: digest(text), dispatchDeadlineAt: new Date(state.now + 45_000).toISOString() }, state.now)]); return true;
}
export function claimPriceDelivery(root: string, batch: PriceTriggerContext, text: string, state: WorkState) { return withJournalLock(root, () => deliveryLocked(root, batch, text, state)); }
export function claimPriceDeliveryAsync(root: string, batch: PriceTriggerContext, text: string, state: () => WorkState, signal: AbortSignal) { return withJournalLockAsync(root, signal, () => deliveryLocked(root, batch, text, state())); }
export async function deliverPriceBatch(root: string, batch: PriceTriggerContext, text: string, state: WorkState | (() => WorkState), api: TelegramApi, chatId: string, signal: AbortSignal, alarmAdmission?: AlarmAdmission) {
  const current = typeof state === "function" ? state : () => state;
  // Never conceal a lock/disk failure and never send without a durable intent.
  try { if (!await claimPriceDeliveryAsync(root, batch, text, current, signal)) return false; }
  catch (error) {
    if (!signal.aborted) throw error;
    // Cancellation before acquiring intent proves that this worker did not
    // dispatch. Record that proof with an independent bounded cleanup signal.
    if (!await terminalPriceBatchAsync(root, batch, "cancelled_or_expired", current().now)) throw new Error("Alarm cancellation receipt could not be recorded.");
    return false;
  }
  let outcome = "uncertain", extra: Record<string, unknown> = {};
  try {
    if (signal.aborted || current().now >= Date.parse(batch.deadlineAt) || current().ownerPending()) {
      outcome = signal.aborted ? "cancelled_before_transport" : current().ownerPending() ? "owner_priority_suppressed" : "expired_before_transport";
      extra = { provenNoDispatch: true, retryable: true };
    }
    else {
      const result = await api("sendMessage", { chat_id: chatId, text }, signal);
      if (result.ok) {
        const messageId = (result.result as { message_id?: number })?.message_id;
        if (!Number.isSafeInteger(messageId) || messageId! <= 0) throw new Error();
        outcome = "delivered"; extra = { messageId, answerText: text, ...alarmReadAcceptance(alarmAdmission, chatId, batch.packets) };
      } else {
        outcome = result.rejection ? "rejected" : "uncertain";
        if (result.rejection) {
          const code = result.rejection.errorCode;
          extra = { rejectionCode: code, ...(result.rejection.invalidRetryDelay ? { invalidRetryDelay: true } : {}), ...(result.rejection.retryAfterSeconds === undefined ? {} : { retryAfterSeconds: result.rejection.retryAfterSeconds }),
            ...((code === 429 || code >= 500 && code <= 599) ? { completeTemporaryRejection: true, retryable: true } : {}) };
        }
      }
    }
  } catch { /* No automatic retry of an ambiguous transport response. */ }
  // Acceptance is the primary durable evidence, before auxiliary transcript work.
  if (!await terminalPriceBatchAsync(root, batch, outcome, current().now, extra)) throw new Error("Alarm delivery receipt could not be recorded.");
  if (outcome === "delivered") await repairPriceBookkeeping(root, current().now);
  return outcome === "delivered";
}

/** Replay only auxiliary bookkeeping. The acceptance record supplies its exact
 * text/time; a retained batch marker closes the transcript/journal crash gap. */
export async function repairPriceBookkeeping(root: string, now = Date.now()) {
  if (!projectPriceDelivery(readJournal(root), now).some(r => r.bookkeepingPending)) return 0;
  return withJournalLockAsync(root, AbortSignal.timeout(2000), () => {
    const rows = projectPriceDelivery(readJournal(root), now).filter(r => r.bookkeepingPending);
    if (!rows.length) return 0;
    // Validate before recordMessage can mkdir/chmod/append through this path.
    // A missing real directory may be created; an existing symlink is rejected
    // without touching its target, including when no transcript exists there.
    const parent = safeRoot(root), directory = join(parent, "telegram");
    try { mkdirSync(directory, { mode: 0o700 }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
    safeRoot(directory);
    if (lstatSync(directory).uid !== process.getuid?.()) throw new Error("Alarm transcript directory is not owned.");
    const done = new Set<string>();
    for (const row of rows) {
      const accepted = row.terminal!, batchId = String(accepted.batchId);
      if (done.has(batchId)) continue;
      if (typeof accepted.answerText !== "string" || !Number.isSafeInteger(accepted.messageId) || Number(accepted.messageId) <= 0) throw new Error("Accepted alarm bookkeeping evidence is incomplete.");
      let retained: { deliveryBatchId?: string }[] = [];
      const file = join(directory, "thread.jsonl");
      try { retained = ownedText(file).split("\n").filter(Boolean).map(l => JSON.parse(l)); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
      if (!retained.some(m => m.deliveryBatchId === batchId)) {
        const ideaIds = [...new Set(rows.filter(r => r.terminal?.batchId === batchId).map(r => r.packet.headId))];
        const message = { time: accepted.at, direction: "out" as const, text: accepted.answerText, deliveryBatchId: batchId, messageId: Number(accepted.messageId), ideaIds };
        recordMessage(root, message);
      }
      // Completion may outlive a power loss. Flush the exact transcript and its
      // directory first, including when repairing an already-appended marker.
      const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        const stat = fstatSync(fd);
        if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid?.()) throw new Error("Alarm transcript is not an owned regular file.");
        fsyncSync(fd);
      } finally { closeSync(fd); }
      const dir = openSync(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      try { fsyncSync(dir); } finally { closeSync(dir); }
      // Also persist a directory created by this or an interrupted prior repair
      // before the completion receipt can last through a power loss.
      const parentFd = openSync(parent, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      try { fsyncSync(parentFd); } finally { closeSync(parentFd); }
      appendJournalRows(root, [receipt("terminal", { deliveryVersion: DELIVERY_VERSION, batchId, keys: keys(accepted), outcome: "bookkeeping_complete", messageId: accepted.messageId }, now)]);
      done.add(batchId);
    }
    return done.size;
  });
}
