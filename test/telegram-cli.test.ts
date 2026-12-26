import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ROOT } from "../src/config";
import { TRANSCRIBER_TIMEOUT_SECONDS } from "../src/telegram-media";
import { writeFictionalCoploraConfig } from "./fixtures/coplora-settings";
import { syntheticOgg } from "./fixtures/telegram-audio";

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "desk-telegram-cli-")), data = join(dir, "data"), bin = join(dir, ".local/bin");
  mkdirSync(bin, { recursive: true });
  symlinkSync(process.execPath, join(bin, "bun"));
  // Minimal environment keeps installation credentials and private config out of fixtures.
  const env = { DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!, PATH: bin + ":" + process.env.PATH!, HOME: dir, DESK_DATA_DIR: data, OML_DIR: join(dir, "legacy") };
  return { dir, data, bin, env, clean: () => rmSync(dir, { recursive: true, force: true }) };
}
async function command(args: string[], env: NodeJS.ProcessEnv, text = "") {
  const child = Bun.spawn(args, { cwd: ROOT, env: { TMPDIR: process.env.TMPDIR!, ...env }, stdin: new Blob([text]), stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, status] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { stdout, stderr, status };
}

test("sender CLI prints only status, falls back without buttons, and uses legacy settings", async () => {
  const f = setup();
  try {
    const preload = join(f.dir, "fake-http.ts");
    writeFileSync(preload, `import {appendFileSync} from "node:fs";
let calls=0;
globalThis.fetch=async (_url, init) => {
  const body=JSON.parse(String(init?.body));
  if(body.chat_id!=="101") throw new Error("unexpected chat");
  appendFileSync(process.env.FIXTURE_CALLS!,JSON.stringify(body)+"\\n");
  calls++;
  return new Response(JSON.stringify({ok:calls>1}),{status:calls===1?400:200});
};`);
    const result = await command([process.execPath, "--preload", preload, "scripts/telegram-send.ts", "Read", "https://example.com/report"], { ...f.env, OML_TELEGRAM_BOT_TOKEN: "synthetic-token", OML_TELEGRAM_CHAT_ID: "101", FIXTURE_CALLS: join(f.dir, "calls.jsonl") }, "Plain <text> & no formatting.");
    expect(result).toEqual({ stdout: "200\n", stderr: "", status: 0 });
    expect(readFileSync(join(f.dir, "calls.jsonl"), "utf8")).toBe('{"chat_id":"101","text":"Plain <text> & no formatting.","reply_markup":{"inline_keyboard":[[{"text":"Read","url":"https://example.com/report"}]]}}\n{"chat_id":"101","text":"Plain <text> & no formatting."}\n');
    const thread = JSON.parse(readFileSync(join(f.data, "telegram/thread.jsonl"), "utf8"));
    expect({ direction: thread.direction, text: thread.text }).toEqual({ direction: "out", text: "Plain <text> & no formatting." });
    expect(typeof thread.time).toBe("string");
  } finally { f.clean(); }
});

test("missing listener settings exit clearly without making an HTTP call", async () => {
  const f = setup();
  try {
    const result = await command([process.execPath, "scripts/telegram-listen.ts"], f.env);
    expect(result).toEqual({ stdout: "", stderr: "Set DESK_TELEGRAM_BOT_TOKEN and DESK_TELEGRAM_CHAT_ID before using Telegram.\n", status: 1 });
    const sender = await command([process.execPath, "scripts/telegram-send.ts"], f.env, "Test.");
    expect(sender).toEqual({ stdout: "0\n", stderr: "", status: 1 });
  } finally { f.clean(); }
});

test("desk setting names take precedence over legacy names", async () => {
  const f = setup();
  try {
    const preload = join(f.dir, "fake-http.ts");
    writeFileSync(preload, `globalThis.fetch=async (url, init) => {
if(!String(url).includes("botsynthetic-desk/")||JSON.parse(String(init?.body)).chat_id!=="101") throw new Error("wrong settings");
return new Response('{"ok":true}',{status:200});
};`);
    expect(await command([process.execPath, "--preload", preload, "scripts/telegram-send.ts"], { ...f.env, DESK_TELEGRAM_BOT_TOKEN: "synthetic-desk", DESK_TELEGRAM_CHAT_ID: "101", OML_TELEGRAM_BOT_TOKEN: "synthetic-legacy", OML_TELEGRAM_CHAT_ID: "202" }, "Test.")).toEqual({ stdout: "200\n", stderr: "", status: 0 });
  } finally { f.clean(); }
});

test("reply runner applies default and configured caps to both process owners for every engine", async () => {
  const f = setup();
  try {
    const context = join(f.dir, "context.json"), capture = join(f.dir, "capture.json"), caps = join(f.dir, "caps.jsonl");
    writeFileSync(context, '{"newMessages":[{"text":"Owner literal: $(do-not-execute) `also-literal`"}]}', { mode: 0o600 });
    writeFileSync(join(f.bin, "timeout"), `#!/usr/bin/env bun
import {appendFileSync} from "node:fs";
const args=process.argv.slice(2); while(args[0]?.startsWith("--")) args.shift();
appendFileSync(process.env.FIXTURE_CAPS!,JSON.stringify(args.shift())+"\\n");
const child=Bun.spawn(args,{stdin:"inherit",stdout:"inherit",stderr:"inherit"}); process.exit(await child.exited);
`, { mode: 0o755 });
    const agent = `#!/usr/bin/env bun
import {readFileSync,writeFileSync} from "node:fs";
const args=process.argv.slice(2),engine=process.env.DESK_JOB_ENGINE;
const input=engine==="opencode"?readFileSync(args[args.indexOf("--file")+1],"utf8"):await Bun.stdin.text();
writeFileSync(process.env.FIXTURE_CAPTURE!,JSON.stringify({args,input}));
if(engine==="codex") {writeFileSync(args[args.indexOf("--output-last-message")+1],"Wait.\\nThe next report matters.");console.log("Trace and tool output must not become the reply.");}
else if(engine==="claude") console.log(JSON.stringify({is_error:false,result:"Wait.\\nThe next report matters."}));
else for(const event of [{type:"text",part:{text:"Earlier commentary."}},{type:"tool_use"},{type:"step_finish",part:{reason:"tool-calls"}},{type:"text",part:{text:"Wait.\\nThe next report matters."}},{type:"step_finish",part:{reason:"stop"}}]) console.log(JSON.stringify(event));
`;
    for (const engine of ["claude", "codex", "opencode"]) writeFileSync(join(f.bin, engine), agent, { mode: 0o755 });
    for (const minutes of [undefined, "10"]) for (const engine of ["claude", "codex", "opencode"]) {
      const invoke = join(f.dir, "invoke.ts");
      writeFileSync(invoke, `import {runJobReply as runReply} from ${JSON.stringify(join(ROOT, "scripts/telegram-listen.ts"))};
const result=await runReply(process.argv[2]!,new AbortController().signal);process.stdout.write(JSON.stringify(result));`);
      const result = await command([process.execPath, invoke, context], { ...f.env, DESK_JOB_ENGINE: engine, DESK_JOB_MODEL: "fixture/model", FIXTURE_CAPTURE: capture, FIXTURE_CAPS: caps, ZAI_API_KEY: "synthetic-test-key", ...(minutes ? { DESK_TELEGRAM_REPLY_MINUTES: minutes } : {}) });
      expect(result).toEqual({ stdout: '{"text":"Wait.\\nThe next report matters.","exitCode":0}', stderr: "", status: 0 });
      const got = JSON.parse(readFileSync(capture, "utf8"));
      expect(got.input.includes("Owner literal: $(do-not-execute) `also-literal`")).toBe(true);
      expect(got.args.some((arg: string) => arg.includes("Owner literal:"))).toBe(false);
      if (engine === "claude") expect(got.args.slice(-2)).toEqual(["--output-format", "json"]);
      if (engine === "opencode") expect(got.args.slice(4, 8)).toEqual(["--format", "json", "--file", context]);
    }
    const captured = readFileSync(caps, "utf8").trim().split("\n").map(line => JSON.parse(line));
    expect(captured).toEqual([...Array.from({length:3},()=>["5m","5m","15s"]).flat(), ...Array.from({length:3},()=>["10m","10m","15s"]).flat()]);
    const proof = process.env.TELEGRAM_MEDIA_PROOF_DIR;
    if (proof) writeFileSync(join(proof, "reply-caps.json"), JSON.stringify({ engines: ["claude", "codex", "opencode"], processCaps: captured }, null, 2), { mode: 0o600 });
  } finally { f.clean(); }
}, 15_000);

test("listener transcriber default reaches its process owner as a 150-second timeout", async () => {
  const f = setup(), caps = join(f.dir, "caps.jsonl"), argv = join(f.dir, "argv.json"), invoke = join(f.dir, "invoke.ts"), transcriber = join(f.bin, "transcriber");
  try {
    expect(TRANSCRIBER_TIMEOUT_SECONDS).toBe(150);
    writeFileSync(join(f.bin, "timeout"), `#!/usr/bin/env bun
import {appendFileSync} from "node:fs";
const args=process.argv.slice(2); while(args[0]?.startsWith("--")) args.shift();
appendFileSync(process.env.FIXTURE_CAPS!,JSON.stringify(args.shift())+"\\n");
const child=Bun.spawn(args,{stdin:"inherit",stdout:"inherit",stderr:"inherit"}); process.exit(await child.exited);
`, { mode: 0o700 });
    writeFileSync(transcriber, `#!/usr/bin/env bun
import {writeFileSync} from "node:fs";
writeFileSync(process.env.FIXTURE_ARGV!,JSON.stringify(process.argv.slice(2)));process.stdout.write("Synthetic transcript.");
`, { mode: 0o700 });
    writeFileSync(invoke, `import {readTelegramMessage} from ${JSON.stringify(join(ROOT, "src/telegram-media.ts"))};
import {syntheticOgg} from ${JSON.stringify(join(ROOT, "test/fixtures/telegram-audio.ts"))};
const api=Object.assign(async()=>({ok:true,status:200}),{download:async()=>syntheticOgg});
const record=await readTelegramMessage({chat:{id:101,type:"private"},from:{id:101,is_bot:false},date:1700000000,voice:{file_id:"synthetic",duration:1}},{api,chatId:"101",dataDir:process.argv[2]!,transcriber:process.argv[3]!,signal:new AbortController().signal,mediaCount:0});
process.stdout.write(JSON.stringify({text:record.text,readError:record.readError}));
`, { mode: 0o600 });
    const result = await command([process.execPath, invoke, f.data, transcriber], { ...f.env, FIXTURE_CAPS: caps, FIXTURE_ARGV: argv });
    expect(result).toEqual({ stdout: '{"text":"Synthetic transcript."}', stderr: "", status: 0 });
    expect(readFileSync(caps, "utf8")).toBe('"150s"\n');
    const args = JSON.parse(readFileSync(argv, "utf8")) as string[];
    expect(args.length).toBe(1); expect(args[0]!.endsWith(".ogg")).toBe(true);
    expect(readFileSync(args[0]!).equals(syntheticOgg)).toBe(true);
    const proof = process.env.TELEGRAM_MEDIA_PROOF_DIR;
    if (proof) {
      writeFileSync(join(proof, "timeout-capture.json"), JSON.stringify({ timeout: JSON.parse(readFileSync(caps, "utf8")), audioArguments: args.length, syntheticAudioMatched: true, result }, null, 2), { mode: 0o600 });
    }
  } finally { f.clean(); }
});

test("configured listener waits 10 minutes, sends one still-working line, then forwards a late Coplora final", async () => {
  const f = setup(), response = join(f.dir, "response.json"), preload = join(f.dir, "fake-http.ts");
  const entry = join(f.dir, "fixture-adapter/client.ts"), count = join(f.dir, "poll-count");
  try {
    writeFictionalCoploraConfig(f.data, entry);
    mkdirSync(join(entry, ".."), { recursive: true });
    writeFileSync(entry, `import {existsSync,readFileSync,writeFileSync} from 'node:fs';
const request=JSON.parse(await Bun.stdin.text()),name=request.params.name,c={host:'example-host',engine:'claude',id:'11111111-1111-1111-1111-111111111111'};
let result;if(name==='start')result=c;else if(name==='list'){const path=${JSON.stringify(count)},n=existsSync(path)?Number(readFileSync(path,'utf8')):0;writeFileSync(path,String(n+1));result={sessions:[{...c,state:n<2?'working':'idle'}]};}else if(name==='read')result={items:[{id:'final',kind:'assistant',parts:[{type:'text',text:'Late final answer.'}]}]};else throw new Error('Unexpected fake Coplora call');
console.log(JSON.stringify({jsonrpc:'2.0',id:request.id,result:{structuredContent:result}}));`, { mode: 0o600 });
    writeFileSync(preload, `import {writeFileSync} from 'node:fs';let delivered=false,clock=1700000000000;const sends=[];
Date.now=()=>clock;const timer=globalThis.setTimeout;globalThis.setTimeout=((fn,ms,...args)=>{if(ms===10000){clock+=600000;return timer(fn,0,...args);}return timer(fn,ms,...args);});
globalThis.fetch=async(url,init)=>{
 const method=String(url).split('/').at(-1),body=JSON.parse(String(init.body));
 if(method==='getWebhookInfo')return Response.json({ok:true,result:{}});
 if(method==='sendMessage'){sends.push(body);writeFileSync(process.env.FIXTURE_RESPONSE!,JSON.stringify(sends),{mode:0o600});if(body.text==='Late final answer.')process.kill(process.pid,'SIGTERM');return Response.json({ok:true});}
 if(method==='getUpdates'){
  if(!delivered){delivered=true;return Response.json({ok:true,result:[{update_id:1,message:{chat:{id:101,type:"private"},from:{id:101,is_bot:false},date:1700000000,text:'Synthetic question.'}}]});}
  await new Promise(resolve=>{init.signal.addEventListener('abort',resolve,{once:true});if(init.signal.aborted)resolve();});return Response.json({ok:true,result:[]});
 }
 if(method==='sendChatAction')return Response.json({ok:true});
 throw new Error('Unexpected fake API method.');
};`, { mode: 0o600 });
    const result = await command([process.execPath, "--preload", preload, "scripts/telegram-listen.ts"], { ...f.env,
      DESK_TELEGRAM_LOCKED: "1", DESK_TELEGRAM_BOT_TOKEN: "synthetic", DESK_TELEGRAM_CHAT_ID: "101", DESK_TELEGRAM_QUIET_SECONDS: "1",
      DESK_TELEGRAM_REPLY_MINUTES: "10", DESK_JOB_ENGINE: "claude", DESK_JOB_MODEL: "fixture/model", FIXTURE_RESPONSE: response });
    expect(result).toEqual({ stdout: "", stderr: "", status: 0 });
    const delivered = JSON.parse(readFileSync(response, "utf8"));
    expect(delivered.map((m: any) => m.text)).toEqual(["It is still working. Open the conversation to follow along.", "Late final answer."]);
    expect(delivered.every((m: any) => m.reply_markup.inline_keyboard[0][0].text === "Open")).toBe(true);
    expect(delivered[0].reply_markup).toEqual(delivered[1].reply_markup);
    const state = JSON.parse(readFileSync(join(f.dir, "data/telegram/state.json"), "utf8"));
    expect(state.runs).toHaveLength(1); expect(state.activeAnswer).toBeUndefined();
  } finally { f.clean(); }
}, 10_000);

test("reply setting never changes other jobs' engine caps", async () => {
  const f = setup(), caps = join(f.dir, "caps.jsonl");
  try {
    writeFileSync(join(f.bin, "timeout"), `#!/usr/bin/env bun
import {appendFileSync} from 'node:fs';const args=process.argv.slice(2);while(args[0]?.startsWith('--'))args.shift();appendFileSync(process.env.FIXTURE_CAPS!,JSON.stringify(args.shift())+'\\n');const child=Bun.spawn(args,{stdin:'inherit',stdout:'inherit',stderr:'inherit'});process.exit(await child.exited);
`, { mode: 0o700 });
    for (const engine of ["claude", "codex", "opencode"]) writeFileSync(join(f.bin, engine), "#!/bin/sh\nprintf 'Synthetic result.\\n'\n", { mode: 0o700 });
    for (const engine of ["claude", "codex", "opencode"]) {
      const result = await command(["bash", "scripts/run-job.sh", "research"], { ...f.env, DESK_JOB_ENGINE: engine, DESK_JOB_MODEL: "fixture/model",
        DESK_TELEGRAM_REPLY_MINUTES: "private-invalid-value", FIXTURE_CAPS: caps, ZAI_API_KEY: "synthetic" });
      expect(result.status).toBe(0); expect(result.stderr).toBe("");
    }
    const processCaps = readFileSync(caps, "utf8").trim().split("\n").map(line => JSON.parse(line));
    expect(processCaps).toEqual(["55m", "55m", "40m"]);
    const proof = process.env.TELEGRAM_MEDIA_PROOF_DIR;
    if (proof) writeFileSync(join(proof, "other-job-caps.json"), JSON.stringify({ job: "research", processCaps }, null, 2), { mode: 0o600 });
  } finally { f.clean(); }
}, 10_000);
