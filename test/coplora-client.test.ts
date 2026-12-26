import { expect, test } from "bun:test";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createCoploraClient, currentChatSession, installedCoploraCall, conversationLink, parseConversation, parseTarget, targetLink, type Conversation } from "../src/coplora-client";
import { ROOT } from "../src/config";
import { useFictionalCoplora } from "./fixtures/coplora-settings";
useFictionalCoplora();

const c: Conversation = { host: "example-host", engine: "claude", id: "11111111-1111-1111-1111-111111111111" };
const signal = new AbortController().signal;
test("an unconfigured installation fails clearly without launching an adapter or reading a key", async () => {
  const dir = mkdtempSync(join(tmpdir(), "desk-coplora-unconfigured-"));
  try {
    const script = `import {createCoploraClient,installedCoploraCall,conversationLink,parseConversation} from './src/coplora-client';
const errors=[]; const c={host:'example-host',engine:'claude',id:'11111111-1111-1111-1111-111111111111'};
Bun.spawn=()=>{throw new Error('Unexpected adapter launch');};
for(const run of [()=>createCoploraClient().start({engine:'claude',name:'Test',text:'Synthetic'},new AbortController().signal),()=>installedCoploraCall()('list',{},new AbortController().signal),()=>conversationLink(c)])try{await run();}catch(e){errors.push(e.message);}
console.log(JSON.stringify({errors,disabled:parseConversation('https://board.example.org/hosts/example-host/claude/'+c.id)===undefined}));`;
    const child = Bun.spawn([process.execPath, "-e", script], { cwd: ROOT,
      env: { TMPDIR: process.env.TMPDIR!, DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!, PATH: process.env.PATH!, HOME: dir, DESK_DATA_DIR: dir, OML_DIR: join(dir, "legacy") }, stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect(code).toBe(0); expect(stderr).toBe("");
    expect(JSON.parse(stdout)).toEqual({ errors: [
      "Set coplora.host in the private desk.config.json before using Coplora.",
      "Set coplora.entry in the private desk.config.json before using Coplora.",
      "Set coplora.url to a board origin in the private desk.config.json before using Coplora.",
    ], disabled: true });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("client uses exact start/send/list/read contracts without report or source", async () => {
  const calls: { name: string; args: any }[] = [];
  const client = createCoploraClient(async (name, args) => {
    calls.push({ name, args });
    if (name === "start") return c;
    if (name === "list") return { sessions: [{ ...c, state: "idle" }] };
    if (name === "read") return { items: [{ id: "tool", kind: "assistant", parts: [{ type: "tool", result: "private" }] },
      { id: "answer", kind: "assistant", at: 123, parts: [{ type: "text", text: "Final answer." }] }] };
    return {};
  });
  expect(await client.start({ engine: "claude", model: "opus", effort: "xhigh", name: "Telegram reply 08:15", text: "Owner input." }, signal)).toEqual(c);
  await client.send(c, "Whole burst.", signal);
  expect(await client.list(c, signal)).toMatchObject({ state: "idle" });
  expect(await client.read(c, signal)).toEqual([{ id: "answer", at: 123, text: "Final answer." }]);
  expect(calls).toEqual([
    { name: "start", args: { host: "example-host", folder: "example-project", engine: "claude", model: "opus", effort: "xhigh", name: "Telegram reply 08:15", text: "Owner input." } },
    { name: "send", args: { ...c, text: "Whole burst." } }, { name: "list", args: { host: "example-host", engine: "claude", ids: [c.id] } },
    { name: "read", args: { ...c, who: "agents", limit: 10 } },
  ]);
  expect(parseConversation(conversationLink(c))).toEqual(c);
  // A Neon triage seat is a valid target, so a watch's notice is not rerouted to the lead.
  expect(parseConversation("https://board.example.org/hosts/example-host/antigravity/" + c.id)).toEqual({ ...c, engine: "antigravity" });
  for (const link of ["https://other.example/hosts/example-host/claude/" + c.id, conversationLink(c) + "?x=1", "https://board.example.org/hosts/example-host/claude/wrong"]) expect(parseConversation(link)).toBeUndefined();
});

test("parseTarget takes a session link or a chat link on this board and refuses anything else", async () => {
  expect(parseTarget(conversationLink(c))).toEqual(c);
  expect(parseTarget("https://board.example.org/chat/4242")).toEqual({ chat: 4242 });
  expect(parseTarget("https://board.example.org/chat/123456789")).toEqual({ chat: 123456789 });
  expect(parseConversation("https://board.example.org/chat/4242")).toBeUndefined();
  for (const link of [undefined, "", "https://board.example.org/chat/0", "https://board.example.org/chat/01", "https://board.example.org/chat/abc",
    "https://board.example.org/chat/12?x=1", "https://board.example.org/chat/12?", "https://board.example.org/chat/12#a", "https://board.example.org/chat/1234567890",
    "https://other.example/chat/12", "https://board.example.org/chat/12/", "https://someone@board.example.org/chat/12", "https://board.example.org/chat/-1"])
    expect(parseTarget(link)).toBeUndefined();
  expect(targetLink({ chat: 4242 })).toBe("https://board.example.org/chat/4242");
  expect(targetLink(c)).toBe(conversationLink(c));
  const calls: { name: string; args: Record<string, unknown> }[] = [];
  await createCoploraClient(async (name, args) => { calls.push({ name, args }); return { ok: true }; }).send({ chat: 4242 }, "Synthetic.", signal, { report: true });
  expect(calls).toEqual([{ name: "send", args: { chat: 4242, text: "Synthetic.", report: true } }]);
});

test("currentChatSession resolves a chat to its one open session and gives undefined otherwise", async () => {
  const other: Conversation = { host: "example-host", engine: "codex", id: "22222222-2222-2222-2222-222222222222" };
  const calls: { name: string; args: Record<string, unknown> }[] = [];
  const listing = (sessions: unknown) => async (name: string, args: Record<string, unknown>) => { calls.push({ name, args }); return { sessions }; };
  expect(await currentChatSession(4242, listing([{ ...other, chat: 4343 }, { ...c, chat: 4242, state: "working" }]), signal)).toEqual(c);
  expect(calls).toEqual([{ name: "list", args: { scope: "all", project: "example-project", limit: 100 } }]);
  expect(await currentChatSession(4242, listing([{ ...other, chat: 4343 }]), signal)).toBeUndefined();
  expect(await currentChatSession(4242, listing([]), signal)).toBeUndefined();
  expect(await currentChatSession(4242, listing([{ ...c, chat: 4242 }, { ...other, chat: 4242 }]), signal)).toBeUndefined();
  expect(await currentChatSession(4242, listing([{ ...c, chat: "4242" }]), signal)).toBeUndefined();
  expect(await currentChatSession(4242, listing([{ ...c, id: "not-a-session", chat: 4242 }]), signal)).toBeUndefined();
  expect(await currentChatSession(4242, listing([{ ...c, engine: "other", chat: 4242 }]), signal)).toBeUndefined();
  expect(await currentChatSession(4242, listing(undefined), signal)).toBeUndefined();
  expect(await currentChatSession(4242, async () => { throw new Error("list failed"); }, signal)).toBeUndefined();
  // A folder given as a path is named by its last part; the fixture restores the setting after the test.
  process.env.DESK_COPLORA_FOLDER = "/fictional/projects/other-project/";
  calls.length = 0; await currentChatSession(4242, listing([]), signal);
  expect(calls[0]!.args).toEqual({ scope: "all", project: "other-project", limit: 100 });
});

test("fragmented agent history is reassembled before forwarding", async () => {
  const item = { id: "answer", kind: "assistant", parts: [{ type: "text", text: "Whole answer." }] }, json = JSON.stringify(item);
  let n = 0;
  const client = createCoploraClient(async () => ({ items: [{ id: "answer", fragment: { offset: n++ ? 25 : 0, total: json.length, json: n === 1 ? json.slice(0, 25) : json.slice(25) } }], older: "next" }));
  expect(await client.read(c, signal)).toEqual([{ id: "answer", text: "Whole answer." }]);
});

test("installed client accepts one JSON-RPC frame and bounds errors, output and time without opening a key", async () => {
  const dir = mkdtempSync(join(tmpdir(), "desk-")), entry = join(dir, "client.ts");
  const options = { entry, keyFile: join(dir, "nonexistent.key"), url: "https://board.example.org", host: "example-host", timeoutMs: 1500 };
  try {
    writeFileSync(entry, `const r=JSON.parse(await Bun.stdin.text());if(process.argv.slice(2).join(' ').includes('--key-file')===false)process.exit(1);console.log(JSON.stringify({jsonrpc:'2.0',id:r.id,result:{structuredContent:{name:r.params.name,args:r.params.arguments}}}));`);
    expect(await installedCoploraCall(options)("send", { ...c, text: "Synthetic burst." }, signal)).toEqual({ name: "send", args: { ...c, text: "Synthetic burst." } });
    for (const script of ["console.log('private raw failure');", "console.log(JSON.stringify({jsonrpc:'2.0',id:1,result:{isError:true,content:[{type:'text',text:'private failure'}]}}));", "console.log('x'.repeat(1000));", "await Bun.sleep(30000);"]) {
      writeFileSync(entry, script);
      const start = Date.now();
      await expect(installedCoploraCall({ ...options, maxBytes: 500, timeoutMs: 60 })("list", {}, signal)).rejects.toThrow("Coplora call failed:");
      expect(Date.now() - start).toBeLessThan(2500);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
