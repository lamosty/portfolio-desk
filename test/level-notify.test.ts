import { expect, test } from "bun:test";
import { notifyEventLead, notifyLevelLead, notifyMacroLead, notifyVixCurveLead, notifyJobLead, notifyKeyRecoveryLead, notifyForcedFlowLead, notifyMoverLead, KEY_RECOVERY_HEADER, levelTransports, watchTriageLink } from "../src/level-notify";
import { KEY_NEWS_URGENT_HEADER } from "../src/key-news-watch";
import type { LevelNotice } from "../src/level-watch";
import { sendTelegram, recentThread } from "../src/telegram";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { useFictionalCoplora } from "./fixtures/coplora-settings";
useFictionalCoplora();

const link = "https://board.example.org/hosts/example-host/claude/11111111-1111-1111-1111-111111111111";
const notice: LevelNotice = { id: "test", generation: "one", levelKey: "test", symbol: "FICY", day: "2026-10-20", kind: "touch", text: "Ficy crossed its line.", channels: { telegram: "pending", lead: "pending" } };
const signal = new AbortController().signal;
test("standalone watches send once without a button and never use the board", async () => {
  for (const notify of [notifyLevelLead, notifyEventLead, notifyMacroLead, notifyVixCurveLead, notifyForcedFlowLead]) {
    let attempts = 0;
    const board = async () => { throw Error("Unexpected board send"); };
    const run = async (command: string[], input: string) => {
      attempts++;
      expect(command.at(-1)).toBe("--receipt-json");
      expect(command).not.toContain("Open");
      expect(input).toBe(notice.text);
      return { code: 0, text: '{"status":200,"replyLink":false}' };
    };
    expect(await notify("", notice.text, signal, board, run, () => true)).toBe("accepted");
    expect(attempts).toBe(1);
    expect(await notify("invalid", notice.text, signal, board, run, () => true)).toBe("failed");
    expect(await notify(link, notice.text, signal, async () => { throw Error("Unavailable"); }, run, () => true)).toBe("uncertain");
    expect(attempts).toBe(1);
  }
});

test("standalone transport reuses the price channel and delivers suppressed event channels", async () => {
  let attempts = 0;
  const run = async (command: string[]) => {
    attempts++; expect(command.at(-1)).toBe("--receipt-json");
    return { code: 0, text: '{"status":200,"replyLink":false}' };
  };
  const send = levelTransports("", "/unused", run, undefined, "", undefined, () => true);
  expect(await send("telegram", notice, signal)).toBe("accepted");
  for (const state of ["accepted", "failed", "uncertain", "pending", "suppressed"] as const)
    expect(await send("lead", { ...notice, channels: { telegram: state, lead: "pending" } }, signal)).toBe("accepted");
  expect(attempts).toBe(1);
  const event = levelTransports("", "/unused", run, "event", "", undefined, () => true);
  expect(await event("lead", { ...notice, channels: { telegram: "suppressed", lead: "pending" } }, signal)).toBe("accepted");
  expect(attempts).toBe(2);
  expect(await levelTransports("invalid", "/unused", run)("telegram", notice, signal)).toBe("failed");
  expect(attempts).toBe(2);
});

test("standalone failures are bounded and missing Telegram configuration is explicit", async () => {
  const errors: string[] = [], original = console.error;
  console.error = (message: string) => { errors.push(message); };
  try {
    let attempts = 0;
    const run = async () => { attempts++; return { code: 0, text: "{}" }; };
    expect(await notifyEventLead("", notice.text, signal, undefined, run, () => false)).toBe("failed");
    expect(errors).toEqual(["Watch notice failed: no board conversation is set and Telegram is not configured for a private chat."]);
    expect(attempts).toBe(0);
    for (const output of [{ code: 1, text: "" }, { code: 0, text: "bad JSON" }, { code: 0, text: "{}" }])
      expect(await notifyEventLead("", notice.text, signal, undefined, async () => output, () => true)).toBe("uncertain");
    expect(await notifyEventLead("", "", signal, undefined, run, () => true)).toBe("failed");
  } finally { console.error = original; }
});
test("price lead text is unchanged and explicit event transport selects the event header", async () => {
  const texts: unknown[] = [];
  const call = async (_name: string, args: Record<string, unknown>) => { texts.push(args.text); return { ok: true }; };
  expect(await notifyLevelLead(link, notice.text, signal, call)).toBe("accepted");
  expect(texts[0]).toBe(`Agreed Book level alarm. Information only; no order is authorized. Read the relevant Book page and answer the owner in this lead conversation.\n\n${notice.text}`);
  expect(await notifyEventLead(link, notice.text, signal, call)).toBe("accepted");
  expect(texts[1]).toBe(`Book event watch. Information only; no order is authorized. Review in this agent conversation; do not send a phone notification.\n\n${notice.text}`);
  const send = levelTransports(link, "/adapter", async (_command, input) => {
    expect(JSON.parse(input)).toEqual({ lead: link, text: notice.text, kind: "event" });
    return { code: 0, text: '{"state":"accepted"}' };
  }, "event");
  expect(await send("lead", notice, signal)).toBe("accepted");
});
test("lead adapter uses listener's native send route with no trade authority; queue acknowledgement counts", async () => {
  let calls = 0;
  expect(await notifyLevelLead(link, notice.text, signal, async (name, args) => {
    calls++; expect(name).toBe("send"); expect(args).toMatchObject({ host: "example-host", engine: "claude", id: "11111111-1111-1111-1111-111111111111" });
    expect(args.text).toContain("no order is authorized"); return { waiting: true, clientId: "queued" };
  })).toBe("accepted"); expect(calls).toBe(1);
  expect(await notifyLevelLead("https://example.com", notice.text, signal, async () => { throw new Error(); })).toBe("failed");
});
test("unknown native response or thrown send is uncertain and gets no retry", async () => {
  for (const result of [{}, { ok: false }, { waiting: true }]) expect(await notifyLevelLead(link, notice.text, signal, async () => result)).toBe("uncertain");
  let calls = 0; expect(await notifyLevelLead(link, notice.text, signal, async () => { calls++; throw new Error(); })).toBe("uncertain"); expect(calls).toBe(1);
});
test("Telegram notice carries the lead Open button and adapter outcomes are bounded", async () => {
  const calls: { command: string[]; input: string }[] = [];
  const send = levelTransports(link, "/private/level-notify.ts", async (command, input) => { calls.push({ command, input }); return { code: 0, text: command.at(-1) === link ? '{"status":200,"replyLink":true}' : '{"state":"accepted"}' }; });
  expect(await send("telegram", notice, signal)).toBe("accepted"); expect(calls[0]!.command.slice(-2)).toEqual(["Open", link]); expect(calls[0]!.input).toBe(notice.text);
  expect(await send("lead", notice, signal)).toBe("accepted"); expect(JSON.parse(calls[1]!.input)).toEqual({ lead: link, text: notice.text });
  for (const output of [{ code: 1, text: "private raw failure" }, { code: 0, text: "bad JSON" }, { code: 0, text: "{}" }]) expect(await levelTransports(link, "/adapter", async () => output)("lead", notice, signal)).toBe("uncertain");
});
const triage = "https://board.example.org/hosts/example-host/codex/22222222-2222-2222-2222-222222222222";
test("information notices use a valid triage link and anything else falls back to the lead", () => {
  for (const watchTriage of [undefined, "", 7, "not a link", "https://board.example.org/elsewhere"]) expect(watchTriageLink({ lead: link, watchTriage })).toBe(link);
  expect(watchTriageLink({ lead: link })).toBe(link);
  expect(watchTriageLink({ lead: link, watchTriage: triage })).toBe(triage);
  const neon = "https://board.example.org/hosts/example-host/antigravity/33333333-3333-3333-3333-333333333333";
  expect(watchTriageLink({ lead: link, watchTriage: neon })).toBe(neon);
});
test("a chat link sends by chat number, and a chat-link triage seat is kept", async () => {
  const chat = "https://board.example.org/chat/4242", sends: Record<string, unknown>[] = [];
  const call = async (name: string, args: Record<string, unknown>) => { expect(name).toBe("send"); sends.push(args); return { ok: true }; };
  expect(await notifyJobLead(chat, notice.text, signal, call)).toBe("accepted");
  expect(await notifyKeyRecoveryLead(chat, notice.text, signal, call)).toBe("accepted");
  for (const args of sends) {
    expect(args).toMatchObject({ chat: 4242 }); expect(typeof args.text).toBe("string");
    for (const key of ["host", "engine", "id"]) expect(Object.hasOwn(args, key)).toBe(false);
  }
  expect(watchTriageLink({ lead: link, watchTriage: chat })).toBe(chat);
  expect(watchTriageLink({ lead: chat, watchTriage: "https://board.example.org/chat/0" })).toBe(chat);
  expect(await levelTransports(chat, "/adapter", async (_command, input) => {
    expect(JSON.parse(input)).toEqual({ lead: chat, text: notice.text }); return { code: 0, text: '{"state":"accepted"}' };
  })("lead", notice, signal)).toBe("accepted");
});
test("a chat lead's Telegram button is the chat's open session, or the chat link when that can't be found", async () => {
  const chat = "https://board.example.org/chat/4242", commands: string[][] = [], asked: number[] = [];
  const run = async (command: string[]) => { commands.push(command); return { code: 0, text: command.at(-1) === link ? '{"status":200,"replyLink":true}' : '{"status":200,"replyLink":false}' }; };
  const found = async (n: number) => { asked.push(n); return { host: "example-host", engine: "claude" as const, id: "11111111-1111-1111-1111-111111111111" }; };
  expect(await levelTransports(chat, "/adapter", run, undefined, chat, found)("telegram", notice, signal)).toBe("accepted");
  expect(asked).toEqual([4242]); expect(commands[0]!.slice(-2)).toEqual(["Open", link]);
  for (const missing of [async () => undefined, async () => { throw new Error("list failed"); }]) {
    expect(await levelTransports(chat, "/adapter", run, undefined, chat, missing)("telegram", notice, signal)).toBe("accepted_without_reply_link");
    expect(commands.at(-1)!.slice(-2)).toEqual(["Open", chat]);
  }
  let resolved = 0;
  expect(await levelTransports(link, "/adapter", run, undefined, link, async () => { resolved++; return undefined; })("telegram", notice, signal)).toBe("accepted");
  expect(resolved).toBe(0);
});

test("a notice link moves only the adapter's input; the Telegram button keeps the lead", async () => {
  for (const kind of [undefined, "event" as const]) {
    const calls: { command: string[]; input: string }[] = [];
    const send = levelTransports(link, "/adapter", async (command, input) => { calls.push({ command, input }); return { code: 0, text: command.at(-1) === link ? '{"status":200,"replyLink":true}' : '{"state":"accepted"}' }; }, kind, triage);
    expect(await send("telegram", notice, signal)).toBe("accepted"); expect(calls[0]!.command.slice(-2)).toEqual(["Open", link]);
    expect(await send("lead", notice, signal)).toBe("accepted"); expect(JSON.parse(calls[1]!.input)).toEqual({ lead: triage, text: notice.text, ...(kind ? { kind } : {}) });
  }
});

test("accepted Telegram notice without its button is recorded distinctly and never retried", async () => {
  let attempts = 0;
  const send = levelTransports(link, "/adapter", async () => { attempts++; return { code: 0, text: '{"status":200,"replyLink":false}' }; });
  expect(await send("telegram", notice, signal)).toBe("accepted_without_reply_link"); expect(attempts).toBe(1);
});

test("existing sender reports the actual surviving reply link after a definite 400 refusal", async () => {
  const root = mkdtempSync(join(tmpdir(), "desk-level-receipt-"));
  try {
    for (const refused of [false, true]) {
      let calls = 0, receipt: { replyLink: boolean } | undefined;
      const status = await sendTelegram(async () => { calls++; return { status: refused && calls === 1 ? 400 : 200, ok: !(refused && calls === 1) }; }, "101", root, "Synthetic notice.", [{ text: "Open", url: link }], () => 1, r => { receipt = r; });
      expect(status).toBe(200); expect(calls).toBe(refused ? 2 : 1); expect(receipt?.replyLink).toBe(!refused);
      expect(recentThread(root).at(-1)?.conversation).toBe(refused ? undefined : link);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});


test("job findings use one native send to the agent and prohibit phone delivery", async () => {
 let calls=0;
 const result=await notifyJobLead(link,"Synthetic scheduled job finding.",signal,async(name,args)=>{
  calls++; expect(name).toBe("send"); expect(args.id).toBe("11111111-1111-1111-1111-111111111111");
  expect(args.text).toContain("Do not send failures, findings or status to the owner's phone.");
  return {ok:true};
 });
 expect(result).toBe("accepted"); expect(calls).toBe(1);
});

test("key-recovery notice wakes the configured lead with no phone or order authority", async () => {
  let calls = 0;
  const text = "3 Dec, 12:41 CET: Fictional key recovery paper — https://research.example/1 (matched ECDSA).";
  expect(await notifyKeyRecoveryLead(link, text, signal, async (name, args) => {
    calls++; expect(name).toBe("send");
    expect(args).toEqual({ host: "example-host", engine: "claude", id: "11111111-1111-1111-1111-111111111111", text: `${KEY_RECOVERY_HEADER}\n\n${text}`, now: true });
    expect(args.text).toContain("do not send a phone notification"); return { ok: true };
  })).toBe("accepted"); expect(calls).toBe(1);
  // An urgent line opens with its own header, which says what is worth passing on, and carries no more authority.
  expect(await notifyKeyRecoveryLead(link, text, signal, async (_name, args) => {
    expect(args).toMatchObject({ id: "11111111-1111-1111-1111-111111111111", text: `${KEY_NEWS_URGENT_HEADER}\n\n${text}`, now: true }); return { ok: true };
  }, KEY_NEWS_URGENT_HEADER)).toBe("accepted");
  // A line nothing waits on goes as a batched report instead of now.
  expect(await notifyKeyRecoveryLead(link, text, signal, async (_name, args) => {
    expect(args).toEqual({ host: "example-host", engine: "claude", id: "11111111-1111-1111-1111-111111111111", text: `${KEY_RECOVERY_HEADER}\n\n${text}`, report: true }); return { ok: true };
  }, undefined, true)).toBe("accepted");
  expect(KEY_NEWS_URGENT_HEADER).toContain("no order is authorized"); expect(KEY_NEWS_URGENT_HEADER).toContain("do not send a phone notification");
  expect(await notifyKeyRecoveryLead(link, text, signal, async () => ({ waiting: true, clientId: "fictional-queue" }))).toBe("accepted");
  expect(await notifyKeyRecoveryLead(link, text, signal, async () => ({ ok: false, waiting: false }))).toBe("failed");
  for (const result of [{}, { ok: false }, { waiting: true }]) expect(await notifyKeyRecoveryLead(link, text, signal, async () => result)).toBe("uncertain");
  expect(await notifyKeyRecoveryLead(link, text, signal, async () => { throw Error("Synthetic transport failure"); })).toBe("uncertain");
  expect(await notifyKeyRecoveryLead("https://invalid.example", text, signal, async () => { throw Error("Unexpected call"); })).toBe("failed");
});

test("calendar notices go as batched reports while moves happening now are delivered at once", async () => {
  const sent: Record<string, unknown>[] = [], signal = AbortSignal.timeout(1000);
  const call = async (_name: string, args: Record<string, unknown>) => { sent.push(args); return { waiting: true, clientId: "fictional-queue" }; };
  expect(await notifyForcedFlowLead(link, "Invented calendar item.", signal, call)).toBe("accepted");
  expect(await notifyMoverLead(link, "Invented move.", signal, call)).toBe("accepted");
  expect(sent[0]!.report).toBe(true);
  expect(sent[1]).not.toHaveProperty("report");
});
