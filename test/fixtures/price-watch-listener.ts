// Fake API/clock only. Never connects to a provider or Telegram.
import { mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { listenTelegram } from "../../scripts/telegram-listen";
import { config } from "../../src/config";
import { appendJournalRows, withJournalLock, readJournal } from "../../src/idea-journal";
import { normalizeDecision, digest, tradePacket, type Decision } from "../../src/price-watch-model";
import type { TelegramApi } from "../../src/telegram";

const root = process.env.DESK_DATA_DIR!, scenario = process.argv[2]!;
const time = Date.parse("2027-02-10T15:04:00Z"); Date.now = () => time;
mkdirSync(join(root, "telegram"), { recursive: true }); mkdirSync(join(root, "notes"), { recursive: true }); mkdirSync(join(root, "cache/ibkr-market"), { recursive: true });
writeFileSync(join(root, "desk.config.json"), JSON.stringify({ priceWatch: { enabled: true, cadence: { timeZone: "America/New_York", weekdays: [1, 2, 3, 4, 5], start: "09:30", end: "16:00", everyMinutes: 60, verifiedAt: "2027-01-01T00:00:00Z" } } }));
const a: Decision = { id: "synthetic", symbol: "SYN", source: "interactive", action: "buy", direction: "long", horizonDays: 30, thesis: "Synthetic fixture.", entryMin: 90, entryMax: 95, createdAt: "2027-02-10T15:00:00Z" };
const base = normalizeDecision(a, undefined), approved = normalizeDecision({ ...base, id: "agreed", rootId: a.id, amends: a.id, createdAt: "2027-02-10T15:02:00Z",
  ownerAgreement: { agreedAt: "2027-02-10T15:01:00Z", words: "Synthetic agreement.", evidence: { kind: "telegram", reference: "2027-02-10T15:01:00Z", digest: digest("Synthetic agreement.") } } }, base);
const trade = "2027-02-10T15:03:00Z", quote = { symbol: "SYN", source: "ibkr" as const, marketDataType: 1, last: 93, lastTradeAt: trade, fieldSources: { last: "ibkr" }, fieldTimes: { last: trade } };
const packet = tradePacket(approved, quote, time, "poll", "publication")!;
withJournalLock(root, () => appendJournalRows(root, [base, approved, { journalKind: "enqueue", id: "queue", at: new Date(time).toISOString(), packet }]));
writeFileSync(join(root, "cache/ibkr-market", createHash("sha1").update("quote:SYN").digest("hex") + ".json"), JSON.stringify({ at: time, value: quote }));
config();
const pending = { time: new Date(time).toISOString(), direction: "in", text: "Synthetic next owner question." };
if (scenario === "pending" || scenario === "rate_cap") writeFileSync(join(root, "telegram/state.json"), JSON.stringify({ offset: 0, pending: scenario === "pending" ? [pending] : [], lastReceived: time - 50_000, runs: scenario === "rate_cap" ? [time] : [], capNotice: false }));
let started = false, sending = false, downloading = false, sent = 0, updateSent = false;
const kinds: string[] = [], snapshots: unknown[] = [], controller = new AbortController();
let lockHeld = false;
const holdLock = (ms = 50) => {
  mkdirSync(join(root,"ideas.lock")); writeFileSync(join(root,"ideas.lock/owner.json"),JSON.stringify({pid:process.pid,nonce:"synthetic-holder"})); lockHeld = true;
  setTimeout(()=>{rmSync(join(root,"ideas.lock"),{recursive:true});lockHeld=false;},ms);
};
if (["preparation_lock","owner_during_preparation_lock","exhausted_lock"].includes(scenario)) holdLock(scenario==="exhausted_lock"?2200:50);
let polls = 0;
const pause = () => new Promise(r => setTimeout(r, 1));
const until = async (check: () => boolean) => { for (let n = 0; n < 2000 && !check(); n++) await pause(); if (!check()) throw new Error("Fake listener did not settle."); };
let releaseRun!: () => void, releaseSend!: () => void, releaseDownload!: () => void;
const runHeld = new Promise<void>(r => releaseRun = r), sendHeld = new Promise<void>(r => releaseSend = r), downloadHeld = new Promise<void>(r => releaseDownload = r);
const state = () => existsSync(join(root,"telegram/state.json")) ? JSON.parse(readFileSync(join(root, "telegram/state.json"), "utf8")) : {pending:[]};
const api: TelegramApi = async (method: string, _body: unknown, signal?: AbortSignal) => {
  if (method === "getWebhookInfo") return { ok: true, status: 200, result: {} };
  if (method === "getUpdates") {
    polls++;
    if (!updateSent && ["owner_during_model", "owner_during_send", "owner_during_download", "owner_during_preparation_lock", "exhausted_lock"].includes(scenario)) {
      await until(() => ["exhausted_lock", "owner_during_preparation_lock"].includes(scenario) ? !!state().activeAnswer : scenario === "owner_during_send" ? sending : started);
      updateSent = true; return { ok: true, status: 200, result: [{ update_id: 1, message: { chat: { id: 7, type: "private" }, from: { id: 7, is_bot: false }, date: Math.floor(time / 1000),
        ...(scenario === "owner_during_download" ? { caption: pending.text, photo: [{file_id:"synthetic-image",width:1,height:1,file_size:68}] } : { text: pending.text }) } }] };
    }
    await new Promise<void>(r => { signal?.addEventListener("abort", () => r(), { once: true }); if (signal?.aborted) r(); });
    return { ok: true, status: 200, result: [] };
  }
  if (method === "sendMessage") { if(scenario==="terminal_lock")holdLock(); sent++; sending = true; snapshots.push(state()); if (scenario === "owner_during_send") await sendHeld; return { ok: true, status: 200, result: { message_id: 91 } }; }
  if (method === "sendChatAction") return { ok: true, status: 200, result: {} };
  throw new Error("Unexpected fake API call.");
};
api.download = async () => { downloading = true; await downloadHeld; return Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a9JkAAAAASUVORK5CYII=", "base64"); };
let failedVisibly = false;
const work = listenTelegram({ api, dataDir: root, chatId: "7", signal: controller.signal, now: () => time, quietMs: 150_000, runsPerHour: scenario === "rate_cap" ? 1 : 20,
  run: async file => { const c = JSON.parse(readFileSync(file, "utf8")); kinds.push(c.kind); started = true; snapshots.push(state());
    if(scenario==="delivery_lock")holdLock();
    if (scenario === "owner_during_model" || scenario === "owner_during_download") await runHeld;
    return { exitCode: scenario === "failed" ? 1 : 0, text: scenario === "oversized" ? "x".repeat(4097) : "Synthetic conditional alert." };
  } }).catch(error => {
    if (scenario !== "exhausted_lock") throw error;
    failedVisibly = error instanceof Error && error.message === "The Telegram alert could not be recorded.";
  });
if (["owner_during_preparation_lock", "exhausted_lock"].includes(scenario)) {await until(()=>state().pending.length===1 && !state().activeAnswer);}
else if (scenario === "owner_during_model") { await until(() => started); await until(() => state().pending.length === 1); snapshots.push(state()); releaseRun(); await until(() => !state().activeAnswer); }
else if (scenario === "owner_during_download") { await until(() => downloading); snapshots.push(state()); releaseRun(); await until(() => !state().activeAnswer); releaseDownload(); await until(() => state().pending.length === 1); }
else if (scenario === "owner_during_send") { await until(() => sending && state().pending.length === 1); snapshots.push(state()); releaseSend(); await until(() => !state().activeAnswer); }
else if (["pending", "rate_cap"].includes(scenario)) await new Promise(r => setTimeout(r, 30));
else await until(() => started && !state().activeAnswer);
controller.abort(); await work;
console.log(JSON.stringify({ failedVisibly, kinds, sent, polls, snapshots, final: state(), receipts: readJournal(root).receipts.map(r => ({ kind: r.journalKind, outcome: r.outcome, keys: r.keys })) }));
