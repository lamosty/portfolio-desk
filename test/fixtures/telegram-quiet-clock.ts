import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { telegramQuietSeconds } from "../../src/telegram-runtime";
import { listenTelegram } from "../../scripts/telegram-listen";

// Only this isolated process has a virtual timer clock. Advance the full 150s
// interval precisely; do not shorten listener intervals or touch a real Bot API.
const base = 1700000000000, realTimeout = globalThis.setTimeout;
let clock = base, nextTimer = 0;
const timers = new Map<number, { at: number; callback: (...args: any[]) => void; args: any[]; repeat?: number }>();
globalThis.setTimeout = ((callback: any, delay = 0, ...args: any[]) => {
  const id = ++nextTimer; timers.set(id, { at: clock + Math.max(0, Number(delay)), callback, args }); return id;
}) as any;
globalThis.clearTimeout = ((id: number) => timers.delete(id)) as any;
globalThis.setInterval = ((callback: any, delay: number, ...args: any[]) => {
  const id = ++nextTimer; timers.set(id, { at: clock + delay, callback, args, repeat: delay }); return id;
}) as any;
globalThis.clearInterval = globalThis.clearTimeout as any;
const flush = () => new Promise<void>(resolve => realTimeout(resolve, 0));
async function advance(to: number) {
  assert.ok(to >= clock); await flush();
  for (let n = 0; n < 10000; n++) {
    const due = [...timers.entries()].filter(([, t]) => t.at <= to).sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0];
    if (!due) { clock = to; await flush(); return; }
    clock = due[1].at; timers.delete(due[0]);
    if (due[1].repeat) timers.set(due[0], { ...due[1], at: clock + due[1].repeat });
    due[1].callback(...due[1].args); await flush();
  }
  throw new Error("Synthetic timer fixture did not settle.");
}
const result: any[] = [];
for (const scenario of ["finishes-early", "finishes-late", "restart-before-quiet", "restart-after-quiet"]) {
  clock = base; timers.clear();
  const dataDir = mkdtempSync(join(tmpdir(), "desk-quiet-clock-"));
  let pendingPoll: ((updates: any[]) => void) | undefined;
  const queued: any[][] = [], sends: any[] = [], runs: any[] = [], controllers: AbortController[] = [];
  let running = 0, peak = 0, release: (() => void) | undefined;
  const api = async (method: string, body: any, signal?: AbortSignal) => {
    if (method === "getWebhookInfo") return { ok: true, status: 200, result: {} };
    if (method === "sendMessage") { sends.push({ at: clock - base, text: body.text }); return { ok: true, status: 200 }; }
    if (method !== "getUpdates") return { ok: true, status: 200 };
    const updates = queued.length ? queued.shift() : await new Promise<any[]>(resolve => {
      const finish = (value: any[]) => { signal?.removeEventListener("abort", stop); pendingPoll = undefined; resolve(value); };
      const stop = () => finish([]); pendingPoll = finish; signal?.addEventListener("abort", stop, { once: true }); if (signal?.aborted) stop();
    });
    return { ok: true, status: 200, result: updates };
  };
  // Include a captioned synthetic image in the pending burst, with bytes admitted
  // by the real media reader. The other arrivals are ordinary typed messages.
  (api as any).download = async () => Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a9JkAAAAASUVORK5CYII=", "base64");
  const run = async (context: string) => {
    const input = JSON.parse(readFileSync(context, "utf8"));
    const index = runs.length; runs.push({ at: clock - base, input }); running++; peak = Math.max(peak, running);
    if (index === 0) await new Promise<void>(resolve => { release = resolve; });
    running--; return { exitCode: 0, text: index === 0 ? "First synthetic answer." : "Next synthetic answer." };
  };
  const start = () => { const c = new AbortController(); controllers.push(c); return { c, task: listenTelegram({ api, chatId: "101", dataDir, run, signal: c.signal, quietMs: telegramQuietSeconds("150") * 1000, now: () => clock }) }; };
  const feed = async (messages: any[]) => { if (pendingPoll) pendingPoll(messages); else queued.push(messages); await flush(); };
  const message = (id: number, text: string) => ({ update_id: id, message: { chat: { id: 101, type: "private" }, from: { id: 101, is_bot: false }, date: Math.floor(clock / 1000), ...(id === 4 ? { caption: text, photo: [{file_id:"synthetic-photo",file_size:100}] } : {text}) } });
  const state = () => JSON.parse(readFileSync(join(dataDir, "telegram/state.json"), "utf8"));
  let live = start();
  try {
    await feed([message(1, "Initial synthetic question.")]); await advance(base + 150000); assert.equal(runs.length, 1);
    await advance(base + 180000); await feed([message(2, "Synthetic follow-up one.")]);
    await advance(base + 220000); await feed([message(3, "Synthetic follow-up two."), message(4, "Synthetic follow-up three.")]);
    const saved = state(), texts = ["Synthetic follow-up one.", "Synthetic follow-up two.", "Synthetic follow-up three."];
    assert.deepEqual(saved.pending.map((m: any) => m.text), texts); assert.equal(saved.lastReceived, base + 220000); assert.equal(saved.offset, 5);
    assert.equal(runs.length, 1); assert.equal(saved.runs.length, 1); assert.equal(saved.activeAnswer, true);
    let expected: number;
    if (scenario.startsWith("restart")) {
      live.c.abort(); release?.(); await live.task;
      assert.deepEqual(state().pending.map((m: any) => m.text), texts); assert.equal(sends.length, 0); assert.equal(state().activeAnswer, undefined);
      // Crash marker is stale only once a new listener owns its startup.
      writeFileSync(join(dataDir,"telegram/state.json"),JSON.stringify({...state(),activeAnswer:true}),{mode:0o600});
      await advance(base + (scenario === "restart-before-quiet" ? 260000 : 500000));
      live = start(); await flush();
      await feed([message(2, "Synthetic follow-up one.")]); // Old offset must not duplicate or renew quiet.
      expected = scenario === "restart-before-quiet" ? 370000 : 500000;
    } else {
      await advance(base + (scenario === "finishes-early" ? 240000 : 500000));
      assert.equal(runs.length, 1); assert.equal(sends.length, 0); release?.(); await flush();
      expected = scenario === "finishes-early" ? 370000 : 500000;
    }
    if (expected > clock - base) { await advance(base + expected - 1); assert.equal(runs.length, 1); assert.deepEqual(state().pending.map((m: any) => m.text), texts); }
    await advance(base + expected); assert.equal(runs.length, 2); assert.equal(runs[1].at, expected);
    assert.deepEqual(runs[0].input.newMessages.map((m: any) => m.text), ["Initial synthetic question."]);
    assert.deepEqual(runs[1].input.newMessages.map((m: any) => m.text), texts); assert.equal(peak, 1);
    await advance(base + expected + 300000); assert.equal(runs.length, 2);
    assert.equal(sends.length, scenario.startsWith("restart") ? 1 : 2);
    assert.equal(state().pending.length, 0); assert.equal(state().runs.length, 2); assert.equal(state().offset, 5);
    const thread = readFileSync(join(dataDir, "telegram/thread.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
    assert.equal(thread.filter(m => m.direction === "in").length, 4);
    result.push({ scenario, quietSeconds: 150, lastArrivalMs: 220000, expectedNextStartMs: expected, actualNextStartMs: runs[1].at,
      savedDuringActive: saved, restartRetention: scenario.startsWith("restart"), sends, runs, peak, finalState: state(), incomingRecords: 4 });
  } finally { live.c.abort(); release?.(); await live.task; rmSync(dataDir, { recursive: true, force: true }); }
}
console.log(JSON.stringify(result));
