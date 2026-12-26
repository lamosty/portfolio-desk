import { useTimeZone } from "./fixtures/time-zone";
useTimeZone("Europe/Berlin");
import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { replyInConversation } from "../src/telegram-conversation";
import { conversationLink, type Conversation, type CoploraClient } from "../src/coplora-client";
import { recentThread, sendTelegram, type ThreadMessage, type TelegramApi } from "../src/telegram";
import { listenTelegram } from "../scripts/telegram-listen";
import { ROOT } from "../src/config";

import { useFictionalCoplora } from "./fixtures/coplora-settings";
useFictionalCoplora();

const c: Conversation = { host: "example-host", engine: "claude", id: "11111111-1111-1111-1111-111111111111" };
const newer: Conversation = { ...c, engine: "codex", id: "22222222-2222-2222-2222-222222222222" };
const signal = new AbortController().signal;
const inbound: ThreadMessage[] = [ { time: "2026-10-19T06:00:00Z", direction: "in", text: "First question." },
  { time: "2026-10-19T06:00:01Z", direction: "in", text: "Image caption.", media: [{ path: "/private/saved.png", kind: "image" }] },
  { time: "2026-10-19T06:00:02Z", direction: "in", text: "Voice words.", transcript: "Voice words.", media: [{ path: "/private/saved.ogg", kind: "voice" }] } ];
const context = (thread: ThreadMessage[] = []) => ({ thread: [...thread, ...inbound], newMessages: inbound, ownerInputWitnesses: [{ words: "First question." }] });
function fake() {
  const calls: { method: string; input: any }[] = [];
  let sent = false;
  const client: CoploraClient = {
    async start(input) { calls.push({ method: "start", input }); sent = true; return newer; },
    async send(c, text) { calls.push({ method: "send", input: { c, text } }); sent = true; },
    async list(c) { calls.push({ method: "list", input: c }); return { ...c, state: "idle" }; },
    async read(c) { calls.push({ method: "read", input: c }); return [{ id: sent ? "new" : "old", text: sent ? "  Final answer, as written.\n" : "Old answer." }]; },
  };
  return { calls, client };
}
const choose = async () => ({ engine: "codex" as const, model: "gpt-6-astra", effort: "xhigh" });

test("whole Telegram burst goes once to latest notice's conversation with paths, transcript and witnesses", async () => {
  const f = fake();
  const result = await replyInConversation(context([{ time: "2026-10-19T05:59:00Z", direction: "out", text: "Morning read.", conversation: conversationLink(c) }]), signal, 15, undefined, { client: f.client, choose });
  expect(result).toEqual({ exitCode: 0, text: "  Final answer, as written.\n", conversation: conversationLink(c) });
  expect(f.calls.filter(c => c.method === "start")).toHaveLength(0);
  const sends = f.calls.filter(c => c.method === "send"); expect(sends).toHaveLength(1);
  expect(sends[0]!.input.c).toEqual(c);
  expect(sends[0]!.input.text.split("\n")[0]).toContain("forwarded to Telegram as is: plain text, no tables");
  expect(sends[0]!.input.text).toContain("/private/saved.png"); expect(sends[0]!.input.text).toContain("/private/saved.ogg");
  expect(sends[0]!.input.text).toContain('"transcript": "Voice words."');
  expect(JSON.parse(sends[0]!.input.text.slice(sends[0]!.input.text.indexOf("{")))).toMatchObject({ newMessages: inbound, ownerInputWitnesses: [{ words: "First question." }] });
});

for (const scenario of ["no notice", "latest has no conversation", "closed", "unreachable"]) test(`new reply conversation uses chosen engine and brief: ${scenario}`, async () => {
  const f = fake(), thread: ThreadMessage[] = scenario === "no notice" ? [] : [{ time: "2026-10-19T05:58:00Z", direction: "out", text: "Prior read.", conversation: conversationLink(c) }];
  if (scenario === "latest has no conversation") thread.push({ time: "2026-10-19T05:59:00Z", direction: "out", text: "Job watch." });
  const list = f.client.list;
  f.client.list = async (ref, s) => {
    if (ref.id === c.id && scenario === "closed") return undefined;
    if (ref.id === c.id && scenario === "unreachable") throw new Error("Read unavailable.");
    return list(ref, s);
  };
  const result = await replyInConversation(context(thread), signal, 15, undefined, { client: f.client, choose, now: () => Date.parse("2026-10-19T06:15:00Z") });
  expect(result.conversation).toBe(conversationLink(newer));
  expect(f.calls.filter(c => c.method === "send")).toHaveLength(0);
  expect(f.calls.filter(c => c.method === "start")).toHaveLength(1);
  expect(f.calls.find(c => c.method === "start")!.input).toMatchObject({ engine: "codex", model: "gpt-6-astra", effort: "xhigh", name: "Telegram reply 08:15" });
  const text = f.calls.find(c => c.method === "start")!.input.text;
  expect(text).toContain("# Answer the owner in Telegram"); expect(text).toContain('"newMessages"'); expect(text).toContain('"thread"');
});

test("working state withholds interim prose; 15-minute notice is sent once and a late final answer survives", async () => {
  const f = fake(), waiting: string[] = [];
  let clock = 0, polls = 0, reads = 0;
  f.client.list = async ref => ({ ...ref, state: ++polls < 4 ? "working" : "idle" });
  f.client.read = async () => { reads++; return [{ id: "final", text: "Late final answer." }]; };
  const result = await replyInConversation(context(), signal, 15, async link => { waiting.push(link); }, {
    client: f.client, choose, now: () => clock, pause: async () => { clock += 900_000; },
  });
  expect(waiting).toEqual([conversationLink(newer)]); expect(reads).toBe(1);
  expect(result).toEqual({ exitCode: 0, text: "Late final answer.", conversation: conversationLink(newer) });
});

test("a turn that never ends is released after four reply caps; single failed polls are tolerated", async () => {
  const f = fake();
  let clock = 0, polls = 0;
  f.client.list = async ref => { if (++polls % 3 === 0) throw new Error("Blip."); return { ...ref, state: "working" }; };
  const result = await replyInConversation(context(), signal, 15, undefined, {
    client: f.client, choose, now: () => clock, pause: async () => { clock += 300_000; },
  });
  expect(result).toEqual({ exitCode: 0, text: "No final answer after an hour. Open the conversation to see where it is.", conversation: conversationLink(newer) });
});

test("uncertain send is never replayed or replaced with a start", async () => {
  const f = fake(); let sends = 0;
  f.client.send = async () => { sends++; throw new Error("Uncertain transport."); };
  await expect(replyInConversation(context([{ time: "2026-10-19T05:59:00Z", direction: "out", text: "Read.", conversation: conversationLink(c) }]), signal, 15, undefined, { client: f.client, choose })).rejects.toThrow("Uncertain transport.");
  expect(sends).toBe(1); expect(f.calls.some(c => c.method === "start")).toBe(false);
});

test("new-conversation preflight retains one Board read and Claude-or-Astra choices", async () => {
  const dir = mkdtempSync(join(tmpdir(), "desk-conversation-choice-")), reader = join(dir, "reader"), count = join(dir, "count"), quotaFile = join(dir, "quota.json");
  try {
    writeFileSync(reader, `#!${process.execPath}\nimport {appendFileSync,readFileSync} from 'node:fs';appendFileSync(${JSON.stringify(count)},'x');console.log(readFileSync(${JSON.stringify(quotaFile)},'utf8'));`, { mode: 0o700 });
    for (const mode of ["room", "unknown", "astra", "short"]) {
      const now = Date.now(), date = new Date(now).toISOString(), reset = new Date(now + 3600_000).toISOString();
      writeFileSync(quotaFile, JSON.stringify({ source: "board-quota-v1",
        claude: mode === "unknown" ? { status: "unknown" } : { source: "shared-claude", collectedAt: date, readAt: date,
          windows: ["five_hour", "seven_day"].map(limitId => ({ limitId, usedPercent: ["astra", "short"].includes(mode) ? 100 : 10, resetsAt: reset })) },
        astra: { source: "codex-astra-adapter-v1", collectedAt: date, readAt: date, windows: [{ limitId: "codex:300", usedPercent: mode === "short" ? 100 : 10, resetsAt: reset }],
          applicability: { model: "gpt-6-astra", effort: "xhigh", entitlement: "subscription-or-existing-credits", limitIds: ["codex:300"] } } }));
      const script = `import {chooseReplyConversation} from ${JSON.stringify(join(ROOT, "src/telegram-conversation.ts"))}; console.log(JSON.stringify(await chooseReplyConversation(new AbortController().signal)));`;
      const child = Bun.spawn([process.execPath, "-e", script], { env: { TMPDIR: process.env.TMPDIR!, DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!, HOME: dir, PATH: process.env.PATH!, DESK_DATA_DIR: join(dir, "data"), OML_DIR: join(dir, "legacy"), DESK_JOB_EFFORT: "xhigh", DESK_BOARD_USAGE_READER: reader }, stdout: "pipe", stderr: "pipe" });
      const [output, error, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
      expect(code).toBe(0); expect(error).toBe("");
      expect(JSON.parse(output)).toEqual(mode === "short" ? "no read, usage is short" : mode === "astra"
        ? { engine: "codex", model: "gpt-6-astra", effort: "xhigh" } : { engine: "claude", model: "opus", effort: "xhigh" });
    }
    expect(readFileSync(count, "utf8")).toBe("xxxx");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("outgoing buttons retain their conversation; fallback without buttons leaves no invented link", async () => {
  const dir = mkdtempSync(join(tmpdir(), "desk-conversation-thread-"));
  try {
    await sendTelegram(async () => ({ ok: true, status: 200 }), "101", dir, "Read.", [{ text: "Reply", url: conversationLink(c) }]);
    expect(recentThread(dir).at(-1)?.conversation).toBe(conversationLink(c));
    let calls = 0;
    await sendTelegram(async () => ({ ok: ++calls > 1, status: calls === 1 ? 400 : 200 }), "101", dir, "Plain fallback.", [{ text: "Open", url: conversationLink(c) }]);
    expect(recentThread(dir).at(-1)?.conversation).toBeUndefined();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("listener forwards a fake Coplora final as written with Open, records identity, and keeps its answer cap", async () => {
  const dir = mkdtempSync(join(tmpdir(), "desk-conversation-listener-")), controller = new AbortController(), f = fake();
  const sends: any[] = []; let incoming = false;
  const api: TelegramApi = async (method, body, s) => {
    if (method === "getWebhookInfo") return { ok: true, status: 200, result: {} };
    if (method === "getUpdates") {
      if (!incoming) { incoming = true; return { ok: true, status: 200, result: [{ update_id: 1, message: { chat: { id: 101, type: "private" }, from: { id: 101, is_bot: false }, date: 1792390000, text: "First question." } }] }; }
      await new Promise<void>(resolve => { s?.addEventListener("abort", () => resolve(), { once: true }); if (s?.aborted) resolve(); });
      return { ok: true, status: 200, result: [] };
    }
    if (method === "sendMessage") { sends.push(body); queueMicrotask(() => controller.abort()); }
    return { ok: true, status: 200 };
  };
  try {
    await listenTelegram({ api, dataDir: dir, chatId: "101", signal: controller.signal, quietMs: 1,
      run: async (file, signal, minutes, waiting) => replyInConversation(JSON.parse(readFileSync(file, "utf8")), signal, minutes!, waiting, { client: f.client, choose }) });
    expect(sends).toEqual([{ chat_id: "101", text: "  Final answer, as written.\n", reply_markup: { inline_keyboard: [[{ text: "Open", url: conversationLink(newer) }]] } }]);
    expect(recentThread(dir).at(-1)?.conversation).toBe(conversationLink(newer));
    expect(JSON.parse(readFileSync(join(dir, "telegram/state.json"), "utf8")).runs).toHaveLength(1);
  } finally { controller.abort(); rmSync(dir, { recursive: true, force: true }); }
});
