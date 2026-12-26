import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeFictionalCoploraConfig } from "./fixtures/coplora-settings";
import { ROOT } from "../src/config";
import { listenTelegram, type ReplyRunner } from "../scripts/telegram-listen";
import type { TelegramApi } from "../src/telegram";

const pause = () => new Promise<void>(resolve => setTimeout(resolve, 1));
async function until(check: () => boolean) { for (let n = 0; n < 1000 && !check(); n++) await pause(); expect(check()).toBe(true); }
const folder = () => mkdtempSync(join(tmpdir(), "desk-quiet-test-"));
function proof(name: string, value: unknown) {
  const dir = process.env.TELEGRAM_QUIET_PROOF_DIR;
  if (dir) { mkdirSync(dir, { recursive: true, mode: 0o700 }); writeFileSync(join(dir, name), JSON.stringify(value, null, 2), { mode: 0o600 }); }
}
async function command(args: string[], env: NodeJS.ProcessEnv) {
  const child = Bun.spawn(args, { cwd: ROOT, env: { TMPDIR: process.env.TMPDIR!, ...env }, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, status] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { stdout, stderr, status };
}

test("150-second active-arrival burst uses LAST arrival, persists once and survives early/late settlement and restart", async () => {
  const dir = folder();
  try {
    const result = await command([process.execPath, "test/fixtures/telegram-quiet-clock.ts"], { DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!, HOME: dir, PATH: process.env.PATH!, DESK_DATA_DIR: join(dir, "data"), OML_DIR: join(dir, "legacy") });
    expect(result.status).toBe(0); expect(result.stderr).toBe("");
    const cases = JSON.parse(result.stdout);
    expect(cases.map((c: any) => ({ scenario: c.scenario, quietSeconds: c.quietSeconds, lastArrivalMs: c.lastArrivalMs, actualNextStartMs: c.actualNextStartMs, peak: c.peak, answers: c.sends.length, pending: c.finalState.pending.length, incoming: c.incomingRecords }))).toEqual([
      { scenario: "finishes-early", quietSeconds: 150, lastArrivalMs: 220000, actualNextStartMs: 370000, peak: 1, answers: 2, pending: 0, incoming: 4 },
      { scenario: "finishes-late", quietSeconds: 150, lastArrivalMs: 220000, actualNextStartMs: 500000, peak: 1, answers: 2, pending: 0, incoming: 4 },
      { scenario: "restart-before-quiet", quietSeconds: 150, lastArrivalMs: 220000, actualNextStartMs: 370000, peak: 1, answers: 1, pending: 0, incoming: 4 },
      { scenario: "restart-after-quiet", quietSeconds: 150, lastArrivalMs: 220000, actualNextStartMs: 500000, peak: 1, answers: 1, pending: 0, incoming: 4 },
    ]);
    expect(cases.every((c: any) => c.savedDuringActive.activeAnswer === true && c.savedDuringActive.pending.length === 3 && c.runs[1].input.newMessages.length === 3 && c.runs[1].input.newMessages[2].media[0].kind === "image")).toBe(true);
    proof("active-burst-clock.json", cases);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

for (const outcome of ["success", "agent-failure", "read-error", "delivery-failure", "cancel"]) test(`active marker covers held awaited delivery with context gone, and clears only after settlement: ${outcome}`, async () => {
  const dir = folder(), controller = new AbortController();
  let given = false, deliveryStarted = false, release!: () => void, runs = 0;
  const state = () => JSON.parse(readFileSync(join(dir, "telegram/state.json"), "utf8"));
  const api: TelegramApi = async (method, _body, signal) => {
    if (method === "getWebhookInfo") return { ok: true, status: 200, result: {} };
    if (method === "getUpdates") {
      if (!given) { given = true; return { ok: true, status: 200, result: [{ update_id: 1, message: { chat: { id: 101, type: "private" }, from: { id: 101, is_bot: false }, date: 1700000000, ...(outcome === "read-error" ? { sticker: {} } : { text: "Synthetic question." }) } }] }; }
      await new Promise<void>(resolve => { signal?.addEventListener("abort", () => resolve(), { once: true }); if (signal?.aborted) resolve(); });
      return { ok: true, status: 200, result: [] };
    }
    if (method === "sendMessage") {
      deliveryStarted = true; await new Promise<void>(resolve => { release = resolve; });
      return { ok: outcome !== "delivery-failure", status: outcome === "delivery-failure" ? 500 : 200 };
    }
    return { ok: true, status: 200 };
  };
  const run: ReplyRunner = async () => { runs++; return { exitCode: outcome === "agent-failure" ? 1 : 0, text: "Synthetic answer." }; };
  const task = listenTelegram({ api, dataDir: dir, chatId: "101", run, signal: controller.signal, quietMs: 1 }).then(() => null, error => String(error));
  try {
    await until(() => deliveryStarted);
    expect(state().activeAnswer).toBe(true); expect(existsSync(join(dir, "telegram/reply-context.json"))).toBe(false);
    expect(runs).toBe(outcome === "read-error" ? 0 : 1); await pause(); expect(state().activeAnswer).toBe(true);
    if (outcome === "cancel") { controller.abort(); await pause(); expect(state().activeAnswer).toBe(true); }
    const held = state(); release(); await until(() => state().activeAnswer === undefined);
    controller.abort(); const error = await task;
    expect(Boolean(error)).toBe(outcome === "delivery-failure");
    expect(state().activeAnswer).toBeUndefined(); expect(state().pending).toEqual([]);
    proof(`marker-${outcome}.json`, { outcome, held, contextGoneWhileHeld: true, runs, finalState: state(), error });
  } finally { release?.(); controller.abort(); await task; rmSync(dir, { recursive: true, force: true }); }
});

test("real exclusive listener lock clears a crash marker without replay and preserves next burst through held send", async () => {
  const dir = folder(), data = join(dir, "data"), telegram = join(data, "telegram"), preload = join(dir, "fake.ts"), capture = join(dir, "capture.json");
  try {
    writeFictionalCoploraConfig(data, join(dir, "fixture-adapter/client.ts"));
    mkdirSync(telegram, { recursive: true, mode: 0o700 });
    const pending = ["Synthetic retained one.", "Synthetic retained two."].map(text => ({ time: "2023-11-14T22:17:00.000Z", direction: "in", text }));
    writeFileSync(join(telegram, "state.json"), JSON.stringify({ offset: 5, pending, lastReceived: 1700000220000, runs: [1700000150000], capNotice: false, activeAnswer: true }), { mode: 0o600 });
    writeFileSync(join(telegram, "thread.jsonl"), [{ time: "2023-11-14T22:13:20.000Z", direction: "in", text: "Synthetic previously claimed question." }, ...pending].map(m => JSON.stringify(m)).join('\n')+'\n', { mode: 0o600 });
    writeFileSync(preload, `import {existsSync,readFileSync,writeFileSync} from 'node:fs';import {join} from 'node:path';
Date.now=()=>1700000370000;const dir=process.env.DESK_DATA_DIR!,file=join(dir,'telegram/state.json');const capture={};const original=Bun.spawn;
Bun.spawn=((args,options)=>{if(Array.isArray(args)&&args[0]==='flock'&&args.some(a=>String(a).endsWith('/scripts/telegram-listen.ts'))){const childArgs=[...args];childArgs.splice(childArgs.indexOf(process.execPath)+1,0,'--preload',process.env.FIXTURE_PRELOAD!);return original(childArgs,options);}if(Array.isArray(args)&&args.some(a=>String(a).endsWith('/fixture-adapter/client.ts'))){let request,sink;return {stdin:{write:line=>{request=JSON.parse(line);},end:()=>{const {name,arguments:input}=request.params,c={host:'example-host',engine:'claude',id:'11111111-1111-1111-1111-111111111111'};if(name==='start')capture.newMessages=JSON.parse(input.text.slice(input.text.lastIndexOf('\\n\\n{')+2)).newMessages;const result=name==='start'?c:name==='list'?{sessions:[{...c,state:'idle'}]}:{items:[{id:'final',kind:'assistant',at:Date.now(),parts:[{type:'text',text:'Synthetic answer.'}]}]};sink.enqueue(new TextEncoder().encode(JSON.stringify({jsonrpc:'2.0',id:1,result:{structuredContent:result}})+'\\n'));sink.close();}},stdout:new ReadableStream({start:controller=>{sink=controller;}}),exited:Promise.resolve(0),kill:()=>{}};}return original(args,options);}) as typeof Bun.spawn;
globalThis.fetch=async(url,init)=>{
 const method=String(url).split('/').at(-1);
 if(method==='getWebhookInfo'){capture.staleCleared=JSON.parse(readFileSync(file,'utf8')).activeAnswer===undefined;capture.exclusiveLockHeld=Bun.spawnSync(['flock','-n',join(dir,'telegram/listener.lock'),'true'],{stdout:'ignore',stderr:'ignore'}).exitCode!==0;return Response.json({ok:true,result:{}});}
 if(method==='getUpdates'){capture.offset=JSON.parse(String(init.body)).offset;await new Promise(resolve=>{init.signal.addEventListener('abort',resolve,{once:true});if(init.signal.aborted)resolve();});return Response.json({ok:true,result:[]});}
 if(method==='sendChatAction')return Response.json({ok:true});
 if(method==='sendMessage'){capture.markerThroughSend=JSON.parse(readFileSync(file,'utf8')).activeAnswer===true;capture.contextGone=!existsSync(join(dir,'telegram/reply-context.json'));writeFileSync(process.env.FIXTURE_CAPTURE!,JSON.stringify(capture),{mode:0o600});setTimeout(()=>process.kill(process.pid,'SIGTERM'),0);return Response.json({ok:true});}
 throw new Error('Unexpected fake API method');
};`, { mode: 0o600 });
    const result = await command([process.execPath, "--preload", preload, "scripts/telegram-listen.ts"], { DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!, HOME: dir, PATH: process.env.PATH!, DESK_DATA_DIR: data, OML_DIR: join(dir, "legacy"), DESK_TELEGRAM_BOT_TOKEN: "synthetic-marker-token", DESK_TELEGRAM_CHAT_ID: "101", DESK_TELEGRAM_QUIET_SECONDS: "150", FIXTURE_CAPTURE: capture, FIXTURE_PRELOAD: preload });
    expect(result).toEqual({ stdout: "", stderr: "", status: 0 });
    const got = JSON.parse(readFileSync(capture, "utf8"));
    expect(got).toEqual({ staleCleared: true, exclusiveLockHeld: true, offset: 5, newMessages: pending, markerThroughSend: true, contextGone: true });
    const state = JSON.parse(readFileSync(join(telegram, "state.json"), "utf8"));
    expect(state.activeAnswer).toBeUndefined(); expect(state.pending).toEqual([]); expect(state.runs).toHaveLength(2);
    const thread = readFileSync(join(telegram, "thread.jsonl"), "utf8").trim().split('\n').map(line => JSON.parse(line));
    expect(thread.filter(m => m.direction === "out")).toHaveLength(1); expect(thread.filter(m => m.direction === "in")).toHaveLength(3);
    proof("stale-marker-exclusive-startup.json", { result, got, finalState: state, incoming: 3, outgoing: 1 });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
