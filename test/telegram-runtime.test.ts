import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ROOT } from "../src/config";
import { telegramQuietSeconds, telegramReplyMinutes } from "../src/telegram-runtime";

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "desk-telegram-runtime-"));
  const env = { DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!, PATH: process.env.PATH!, HOME: dir, DESK_DATA_DIR: join(dir, "data"), OML_DIR: join(dir, "legacy") };
  return { dir, env, clean: () => rmSync(dir, { recursive: true, force: true }) };
}
async function command(args: string[], env: NodeJS.ProcessEnv) {
  const child = Bun.spawn(args, { cwd: ROOT, env: { TMPDIR: process.env.TMPDIR!, ...env }, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, status] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { stdout, stderr, status };
}
function proof(name: string, value: unknown) {
  const dir = process.env.TELEGRAM_MEDIA_PROOF_DIR;
  if (dir) { mkdirSync(dir, { recursive: true, mode: 0o700 }); writeFileSync(join(dir, name), JSON.stringify(value, null, 2), { mode: 0o600 }); }
}

test("quiet seconds default to 20, accept 1–180 whole integers and reject invalid values without echo", () => {
  expect(telegramQuietSeconds()).toBe(20);
  for (const value of ["1", "20", "120", "150", "180"]) expect(telegramQuietSeconds(value)).toBe(Number(value));
  for (const value of ["", "0", "-1", "181", "1.5", "1e2", " 20", "NaN", "private-invalid-value"]) {
    try { telegramQuietSeconds(value); throw new Error("Expected rejection."); }
    catch (error) { expect((error as Error).message).toBe("DESK_TELEGRAM_QUIET_SECONDS must be an integer from 1 to 180."); }
  }
});

test("reply minutes share bounded integer parsing, default to 5 and allow 10", () => {
  expect(telegramReplyMinutes()).toBe(5);
  for (const value of ["1", "5", "10", "30"]) expect(telegramReplyMinutes(value)).toBe(Number(value));
  for (const value of ["", "0", "-1", "31", "1.5", "1e1", " 10", "private-invalid-value"]) {
    expect(() => telegramReplyMinutes(value)).toThrow("DESK_TELEGRAM_REPLY_MINUTES must be an integer from 1 to 30.");
  }
});

test("listener startup applies default/private-file quiet seconds, and rejects invalid setting before HTTP", async () => {
  const cases: unknown[] = [];
  for (const value of [undefined, "45", "150", "180", "181", "private-invalid-value", ""]) {
    const f = fixture(), preload = join(f.dir, "fake.ts"), capture = join(f.dir, "quiet.json");
    try {
      writeFileSync(preload, `import {writeFileSync} from "node:fs";
Date.now=()=>1700000000000;
const timeout=globalThis.setTimeout; globalThis.setTimeout=((fn,ms,...args)=>{
 if(ms>=1000&&ms<=180000){writeFileSync(process.env.FIXTURE_CAPTURE!,JSON.stringify({quietMs:ms}),{mode:0o600});return timeout(()=>process.kill(process.pid,"SIGTERM"),1);}
 return timeout(fn,ms,...args);
});
let delivered=false;
globalThis.fetch=async(url,init)=>{
 writeFileSync(process.env.FIXTURE_HTTP!,"called",{mode:0o600});
 const method=String(url).split('/').at(-1);
 if(method==='getWebhookInfo')return Response.json({ok:true,result:{}});
 if(method==='getUpdates'){
  if(!delivered){delivered=true;return Response.json({ok:true,result:[{update_id:1,message:{chat:{id:101,type:'private'},from:{id:101,is_bot:false},date:1700000000,text:'Synthetic question.'}}]});}
  await new Promise(resolve=>{init.signal.addEventListener('abort',resolve,{once:true});if(init.signal.aborted)resolve();});
  return Response.json({ok:true,result:[]});
 }
 throw new Error('Unexpected fake API method.');
};`, { mode: 0o600 });
      const privateEnv = join(f.dir, "private.env");
      writeFileSync(privateEnv, value === undefined ? "" : `DESK_TELEGRAM_QUIET_SECONDS=${value}\n`, { mode: 0o600 });
      const result = await command([process.execPath, "--preload", preload, "scripts/telegram-listen.ts"], { ...f.env, DESK_ENV_FILE: privateEnv,
        DESK_TELEGRAM_BOT_TOKEN: "synthetic", DESK_TELEGRAM_CHAT_ID: "101", DESK_TELEGRAM_LOCKED: "1", FIXTURE_CAPTURE: capture,
        FIXTURE_HTTP: join(f.dir, "http"), ...(value === "" ? { DESK_TELEGRAM_QUIET_SECONDS: "" } : {}) });
      const invalid = value === "private-invalid-value" || value === "181" || value === "";
      if (invalid) {
        expect(result).toEqual({ stdout: "", stderr: "DESK_TELEGRAM_QUIET_SECONDS must be an integer from 1 to 180.\n", status: 1 });
        if (value) expect(result.stderr.includes(value)).toBe(false);
        expect(existsSync(join(f.dir, "http"))).toBe(false);
        expect(readFileSync(privateEnv, "utf8").length).toBeGreaterThan(0);
      } else {
        expect(result).toEqual({ stdout: "", stderr: "", status: 0 });
        expect(JSON.parse(readFileSync(capture, "utf8"))).toEqual({ quietMs: value === undefined ? 20000 : Number(value)*1000 });
      }
      cases.push({ case: value === undefined ? "default" : ["45","150","180"].includes(value) ? "private env" : value === "" ? "empty process env" : "invalid", result,
        httpCalled: existsSync(join(f.dir, "http")), ...(invalid ? {} : JSON.parse(readFileSync(capture, "utf8"))) });
    } finally { f.clean(); }
  }
  proof("quiet-startup.json", cases);
});

test("typing repeats at four seconds and clears on success, failure and cancellation before runner settlement", async () => {
  const f = fixture(), invoke = join(f.dir, "heartbeat.ts");
  try {
    writeFileSync(invoke, `import {mkdirSync,rmSync} from 'node:fs'; import {join} from 'node:path';
import {listenTelegram} from ${JSON.stringify(join(ROOT, "scripts/telegram-listen.ts"))};
let live, cadence, clears=0; globalThis.setInterval=(callback,ms)=>{live=callback;cadence=ms;return 1;};globalThis.clearInterval=()=>{live=undefined;clears++;};
const pause=()=>new Promise(r=>setTimeout(r,1)); const until=async check=>{for(let i=0;i<1000&&!check();i++)await pause();if(!check())throw new Error('Fixture did not settle.');};
const results=[];
for(const outcome of ['success','failure','cancel']){
 const dir=join(process.argv[2],outcome);mkdirSync(dir,{recursive:true,mode:0o700}); const controller=new AbortController();let delivered=false,typing=0,started=false,release;
 const api=async(method,body,signal)=>{
  if(method==='getWebhookInfo')return {ok:true,status:200,result:{}};
  if(method==='sendChatAction'){typing++;return {ok:true,status:200};}
  if(method==='getUpdates'){
   if(!delivered){delivered=true;return {ok:true,status:200,result:[{update_id:1,message:{chat:{id:101,type:'private'},from:{id:101,is_bot:false},date:1700000000,text:'Synthetic question.'}}]};}
   await new Promise(resolve=>{signal.addEventListener('abort',resolve,{once:true});if(signal.aborted)resolve();});return {ok:true,status:200,result:[]};
  }
  return {ok:true,status:200};
 };
 const before=clears;
 const task=listenTelegram({api,chatId:'101',dataDir:dir,signal:controller.signal,quietMs:1,run:async()=>{started=true;await new Promise(resolve=>{release=resolve;});if(outcome==='failure')throw new Error('Synthetic failure.');return {exitCode:0,text:'Synthetic answer.'};}});
 try {
  await until(()=>started);const initial=typing;live();const repeated=typing;
  if(outcome==='cancel')controller.abort();else release();
  await until(()=>live===undefined);
  const after=typing;await pause();
  results.push({outcome,cadence,initial,repeated,cleared:clears>before,clearedBeforeRunnerSettlement:outcome==='cancel',noExtraTyping:typing===after});
 } finally {release?.();controller.abort();await task;rmSync(dir,{recursive:true,force:true});}
}
process.stdout.write(JSON.stringify(results));`, { mode: 0o600 });
    const result = await command([process.execPath, invoke, f.dir], f.env);
    expect(result.stderr).toBe(""); expect(result.status).toBe(0);
    const cases = JSON.parse(result.stdout);
    expect(cases).toEqual(["success", "failure", "cancel"].map(outcome => ({ outcome, cadence: 4000, initial: 1, repeated: 2,
      cleared: true, clearedBeforeRunnerSettlement: outcome === "cancel", noExtraTyping: true })));
    proof("heartbeat.json", cases);
  } finally { f.clean(); }
});

test("listener timeout reply names configured minutes, including singular", async () => {
  const f = fixture(), invoke = join(f.dir, "timeout-copy.ts");
  try {
    writeFileSync(invoke, `import {listenTelegram} from ${JSON.stringify(join(ROOT, "scripts/telegram-listen.ts"))};
const results=[];
for(const minutes of [undefined,10,1]) {
 const controller=new AbortController();let delivered=false,answer='';
 const api=async(method,body,signal)=>{
  if(method==='getWebhookInfo')return {ok:true,status:200,result:{}};
  if(method==='sendMessage'){answer=body.text;controller.abort();return {ok:true,status:200};}
  if(method==='getUpdates'){
   if(!delivered){delivered=true;return {ok:true,status:200,result:[{update_id:1,message:{chat:{id:101,type:'private'},from:{id:101,is_bot:false},date:1700000000,text:'Synthetic question.'}}]};}
   await new Promise(resolve=>{signal.addEventListener('abort',resolve,{once:true});if(signal.aborted)resolve();});return {ok:true,status:200,result:[]};
  }
  return {ok:true,status:200};
 };
 await listenTelegram({api,chatId:'101',dataDir:process.argv[2]+'/'+(minutes??5),quietMs:1,replyMinutes:minutes,signal:controller.signal,run:async()=>({exitCode:124,text:''})});
 results.push({minutes:minutes??5,answer});
}
process.stdout.write(JSON.stringify(results));`, { mode: 0o600 });
    const result = await command([process.execPath, invoke, f.dir], f.env);
    expect(result.status).toBe(0); expect(result.stderr).toBe("");
    const cases = JSON.parse(result.stdout);
    expect(cases).toEqual([
      { minutes: 5, answer: "The desk could not answer because it took longer than five minutes. Please try again." },
      { minutes: 10, answer: "The desk could not answer because it took longer than 10 minutes. Please try again." },
      { minutes: 1, answer: "The desk could not answer because it took longer than 1 minute. Please try again." },
    ]);
    proof("reply-timeout-copy.json", cases);
  } finally { f.clean(); }
});

test("shared cap CLI reads private settings and rejects invalid values without echo", async () => {
  const f = fixture(), privateEnv = join(f.dir, "private.env");
  try {
    writeFileSync(privateEnv, "DESK_TELEGRAM_REPLY_MINUTES=10\n", { mode: 0o600 });
    const env = { ...f.env, DESK_ENV_FILE: privateEnv };
    expect(await command([process.execPath, "src/telegram-runtime.ts", "reply-minutes"], env)).toEqual({ stdout: "10", stderr: "", status: 0 });
    for (const value of ["private-invalid-value", ""]) {
      const result = await command([process.execPath, "src/telegram-runtime.ts", "reply-minutes"], { ...env, DESK_TELEGRAM_REPLY_MINUTES: value });
      expect(result).toEqual({ stdout: "", stderr: "DESK_TELEGRAM_REPLY_MINUTES must be an integer from 1 to 30.\n", status: 1 });
    }
  } finally { f.clean(); }
});
