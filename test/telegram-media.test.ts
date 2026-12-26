import { expect, test } from "bun:test";
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { ROOT } from "../src/config";
import { telegramApi, recentThread, type ThreadMessage } from "../src/telegram";
import { AUDIO_UNSUPPORTED, CANNOT_READ, MEDIA_BYTES, MEDIA_FAILED, MEDIA_LIMIT, VOICE_FAILED, VOICE_NOT_SETUP, audioType, imageType, readTelegramMessage, transcribeAudio } from "../src/telegram-media";
import { syntheticOgg, syntheticMp3, syntheticTaggedMp3 } from "./fixtures/telegram-audio";
import { listenTelegram } from "../scripts/telegram-listen";
import { replyImages, claudeImageInput } from "../scripts/job-reply";

// One transparent pixel. No owner content, account data or real Bot API is used.
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jX1cAAAAASUVORK5CYII=", "base64");
const base = { chat: { id: 101, type: "private" }, from: { id: 101, is_bot: false }, date: 1_700_000_000 };
const pause = (ms = 5) => new Promise(resolve => setTimeout(resolve, ms));
async function until(check: () => boolean) { for (let i = 0; i < 500 && !check(); i++) await pause(); expect(check()).toBe(true); }
function files(dir: string): string[] { return readdirSync(dir).flatMap(n => { const p = join(dir, n); return statSync(p).isDirectory() ? files(p) : [p]; }); }

test("signature detection ignores names and declared MIME", () => {
  expect(imageType(png)).toBe("image/png");
  expect(imageType(Buffer.from([255, 216, 255, 0]))).toBe("image/jpeg");
  expect(imageType(Buffer.from("RIFF0000WEBP"))).toBe("image/webp");
  expect(imageType(Buffer.from("RIFF0000WEBP").map(v => v | 128))).toBeUndefined();
  for (const b of [Buffer.from("#!/bin/sh\necho unsafe"), Buffer.from("GIF89a"), Buffer.from("RIFF"), Buffer.alloc(0)]) expect(imageType(b)).toBeUndefined();
});

test("download failures scrub transport errors; stream and metadata limits and redirects are bounded", async () => {
  const token = randomUUID();
  for (const failure of ["metadata", "header", "stream", "network", "path", "redirect"]) {
    let downloads = 0;
    const api = telegramApi(token, async (url, init) => {
      if (String(url).includes("/getFile")) return Response.json({ ok: true, result: { file_path: failure === "path" ? "../escape" : "photo/remote-name.png", file_size: failure === "metadata" ? MEDIA_BYTES + 1 : 1 } });
      downloads++;
      expect(init.redirect).toBe("error");
      if (failure === "network") throw new Error(String(url));
      if (failure === "redirect") return new Response(null, { status: 302, headers: { location: "https://example.com" } });
      if (failure === "header") return new Response(png, { headers: { "content-length": String(MEDIA_BYTES + 1) } });
      return new Response(new ReadableStream({ start(controller) { controller.enqueue(new Uint8Array(MEDIA_BYTES)); controller.enqueue(new Uint8Array(1)); controller.close(); } }));
    });
    try { await api.download!("id", MEDIA_BYTES, new AbortController().signal); throw new Error("expected failure"); }
    catch (error) { expect((error as Error).message).toBe("Telegram media could not be downloaded."); expect(String(error).includes(token)).toBe(false); }
    if (["metadata", "path"].includes(failure)) expect(downloads).toBe(0);
  }
});

test("audio command receives exactly the path and rejects empty, nonzero, overlong and timed-out output", async () => {
  const dir = mkdtempSync(join(tmpdir(), "desk-voice-")), path = join(dir, "audio"), command = join(dir, "transcriber");
  try {
    writeFileSync(path, syntheticOgg);
    for (const body of ["exit 1", "exit 0", "sleep 2", "head -c 33000 /dev/zero"]) {
      writeFileSync(command, `#!/bin/sh\n${body}\n`, { mode: 0o700 });
      await expect(transcribeAudio(command, path, new AbortController().signal, "0.1s")).rejects.toThrow(VOICE_FAILED);
    }
    writeFileSync(command, '#!/bin/sh\n[ "$#" = 1 ] && [ -f "$1" ] || exit 2\nprintf "Synthetic voice question.\\n"\n', { mode: 0o700 });
    expect(await transcribeAudio(command, path, new AbortController().signal)).toBe("Synthetic voice question.");
  } finally { rmSync(dir, { recursive: true, force: true }); }
}, 10_000);

test("media admission checks caps and duration before downloading, and accepts only image documents", async () => {
  const dir = mkdtempSync(join(tmpdir(), "desk-media-admit-"));
  let downloads = 0;
  const api = Object.assign(async () => ({ status: 200, ok: true }), { download: async () => { downloads++; return png; } });
  const input = { api, chatId: "101", dataDir: dir, signal: new AbortController().signal, mediaCount: 0 };
  try {
    const voice = { ...base, voice: { file_id: "id", duration: 10 } };
    expect((await readTelegramMessage(voice, input)).readError).toBe(VOICE_NOT_SETUP);
    expect((await readTelegramMessage({ ...voice, voice: { file_id: "id", duration: 301 } }, { ...input, transcriber: "/unused" })).readError).toBe(MEDIA_FAILED);
    expect((await readTelegramMessage({ ...base, photo: [{ file_id: "id", file_size: MEDIA_BYTES + 1 }] }, input)).readError).toBe(MEDIA_FAILED);
    expect((await readTelegramMessage({ ...base, photo: [{ file_id: "id" }] }, { ...input, mediaCount: 6 })).readError).toBe(MEDIA_LIMIT);
    expect(downloads).toBe(0);
    const record = await readTelegramMessage({ ...base, document: { file_id: "id" }, caption: "Synthetic caption." }, input);
    expect(record.text).toBe("Synthetic caption."); expect(record.media?.[0]?.mimeType).toBe("image/png");
    const context = join(dir, "telegram/reply-context.json"); writeFileSync(context, JSON.stringify({ newMessages: [record] }));
    expect(replyImages(context)).toEqual(record.media!);
    const native = JSON.parse(claudeImageInput(context, "Synthetic prompt."));
    expect(native.message.content[1].type).toBe("image"); expect(Buffer.from(native.message.content[1].source.data, "base64").equals(png)).toBe(true);
    record.media![0]!.path = context; writeFileSync(context, JSON.stringify({ newMessages: [record] }));
    expect(() => replyImages(context)).toThrow("Invalid image reference.");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("fake Bot API delivers captioned images as native engine input, voice, rejections and private token-free evidence", async () => {
  const proof = process.env.TELEGRAM_MEDIA_PROOF_DIR;
  const dir = proof ? join(proof, "fake-run") : mkdtempSync(join(tmpdir(), "desk-media-e2e-"));
  mkdirSync(dir, { recursive: true, mode: 0o700 }); chmodSync(dir, 0o700);
  const bin = join(dir, ".local/bin"); mkdirSync(bin, { recursive: true, mode: 0o700 });
  const launcher = join(bin, "bun"), runtimeMode = statSync(process.execPath).mode & 0o777;
  const quotedRuntime = "'" + process.execPath.replaceAll("'", "'\"'\"'") + "'";
  writeFileSync(launcher, '#!/bin/sh\nexec ' + quotedRuntime + ' "$@"\n', { mode: 0o700, flag: "wx" });
  expect(lstatSync(launcher).isSymbolicLink()).toBe(false);
  expect(lstatSync(launcher).nlink).toBe(1);
  chmodSync(launcher, 0o600);
  expect(statSync(process.execPath).mode & 0o777).toBe(runtimeMode);
  chmodSync(launcher, 0o700);
  const transcript = join(bin, "transcriber"), capture = join(dir, "engine-input.jsonl");
  writeFileSync(transcript, '#!/bin/sh\n[ "$#" = 1 ] && [ -f "$1" ] || exit 2\nprintf "Check the synthetic company claim.\\n"\n', { mode: 0o700 });
  const stub = `#!/usr/bin/env bun
import {readFileSync,appendFileSync,writeFileSync} from "node:fs";
const args=process.argv.slice(2), engine=process.env.DESK_JOB_ENGINE;
const input=engine==='opencode'?readFileSync(args[args.indexOf('--file')+1],'utf8'):await Bun.stdin.text();
let nativeImages=0;
if(engine==='claude') {
 const user=JSON.parse(input); nativeImages=user.message.content.filter(c=>c.type==='image'&&c.source.media_type==='image/png'&&Buffer.from(c.source.data,'base64')[0]===137).length;
} else {
 const flag=engine==='codex'?'--image':'--file';
 nativeImages=args.filter((a,i)=>a===flag&&args[i+1]?.endsWith('.png')&&readFileSync(args[i+1])[0]===137).length;
}
appendFileSync(process.env.FIXTURE_CAPTURE,JSON.stringify({engine,nativeImages,caption:input.includes('Is this synthetic claim true?'),forwarded:input.includes('forwarded'),transcript:input.includes('Check the synthetic company claim.')})+'\\n',{mode:0o600});
if(nativeImages!==2)process.exit(2);
if(engine==='codex')writeFileSync(args[args.indexOf('--output-last-message')+1],'Synthetic answer.');
else if(engine==='claude')for(const e of [{type:'system'},{type:'result',is_error:false,result:'Synthetic answer.'}])console.log(JSON.stringify(e));
else for(const e of [{type:'text',part:{text:'Synthetic answer.'}},{type:'step_finish',part:{reason:'stop'}}])console.log(JSON.stringify(e));
`;
  for (const engine of ["claude", "codex", "opencode"]) writeFileSync(join(bin, engine), stub, { mode: 0o700 });
  const invoke = join(dir, "invoke.ts");
  writeFileSync(invoke, `import {runJobReply} from ${JSON.stringify(join(ROOT, "scripts/telegram-listen.ts"))};\nprocess.stdout.write(JSON.stringify(await runJobReply(process.argv[2]!,new AbortController().signal)));`, { mode: 0o600 });
  const sent: string[] = [], controller = new AbortController(), token = randomUUID();
  let delivered = false, downloads = 0, runs = 0;
  const updates = [
    { ...base, photo: [{ file_id: "small" }, { file_id: "image" }], caption: "Is this synthetic claim true?", forward_origin: { type: "channel" } },
    { ...base, document: { file_id: "image", file_name: "untrusted-name.exe", mime_type: "application/octet-stream" } },
    { ...base, voice: { file_id: "voice", duration: 10 } },
    { ...base, audio: { file_id: "voice", duration: 10 }, forward_origin: { type: "channel" } },
    { ...base, document: { file_id: "wrongtype", file_name: "image.png", mime_type: "image/png" } },
    { ...base, photo: [{ file_id: "oversize" }] },
    { ...base, sticker: { file_id: "unused" } },
    { ...base, photo: [{ file_id: "unused" }], from: { is_bot: true } },
    { ...base, photo: [{ file_id: "unused" }], chat: { id: 202 } },
  ].map((message, i) => ({ update_id: i + 1, message }));
  const api = telegramApi(token, async (url, init) => {
    const method = String(url).split("/").at(-1)!;
    const body = init.method === "POST" ? JSON.parse(String(init.body)) : {};
    if (method === "getWebhookInfo") return Response.json({ ok: true, result: {} });
    if (method === "getUpdates") {
      if (!delivered) { delivered = true; return Response.json({ ok: true, result: updates }); }
      await new Promise<void>(resolve => { init.signal!.addEventListener("abort", () => resolve(), { once: true }); if (init.signal!.aborted) resolve(); });
      return Response.json({ ok: true, result: [] });
    }
    if (method === "getFile") return Response.json({ ok: true, result: { file_path: `remote/${body.file_id}`, file_size: body.file_id === "oversize" ? MEDIA_BYTES + 1 : 10 } });
    if (init.method === "GET") { downloads++; return new Response(method === "image" ? png : method === "voice" ? syntheticOgg : Buffer.from("#!/bin/sh\nnot an image")); }
    if (method === "sendMessage") sent.push(body.text);
    return Response.json({ ok: true });
  });
  const task = listenTelegram({ api, dataDir: dir, chatId: "101", signal: controller.signal, quietMs: 1, transcriber: transcript,
    run: async context => {
      runs++;
      // Preserve a synthetic context as review evidence before the listener removes it.
      writeFileSync(join(dir, "context.json"), readFileSync(context), { mode: 0o600 });
      for (const engine of ["claude", "codex", "opencode"]) {
        const child = Bun.spawn([process.execPath, invoke, context], { cwd: ROOT, env: { TMPDIR: process.env.TMPDIR!, DESK_TELEGRAM_CHAT_ID:"101", DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!, PATH: bin + ":" + process.env.PATH!, HOME: dir, DESK_DATA_DIR: dir, OML_DIR: join(dir, "legacy"), DESK_JOB_ENGINE: engine, DESK_JOB_MODEL: "fixture/model", FIXTURE_CAPTURE: capture, ZAI_API_KEY: "synthetic-fixture" }, stdout: "pipe", stderr: "pipe" });
        const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
        expect(code).toBe(0); expect(stderr).toBe(""); expect(JSON.parse(stdout)).toEqual({ exitCode: 0, text: "Synthetic answer." });
      }
      return { exitCode: 0, text: "Synthetic answer." };
    } });
  try {
    await until(() => sent.length === 4); controller.abort(); await task;
    expect(runs).toBe(1); expect(downloads).toBe(5);
    expect(sent).toEqual([CANNOT_READ, MEDIA_FAILED, CANNOT_READ, "Heard: Check the synthetic company claim.; forwarded audio: Check the synthetic company claim.\nSynthetic answer."]);
    const incoming = recentThread(dir).filter(m => m.direction === "in");
    expect(incoming.length).toBe(7); expect(incoming[0]!.forwarded).toBe(true); expect(incoming[3]!.forwarded).toBe(true);
    expect(incoming[2]!.media![0]!.kind).toBe("voice"); expect(incoming[2]!.transcript).toBe("Check the synthetic company claim.");
    const engineInputs = readFileSync(capture, "utf8").trim().split("\n").map(line => JSON.parse(line));
    expect(engineInputs.map(c => c.nativeImages)).toEqual([2, 2, 2]); expect(engineInputs.every(c => c.caption && c.transcript)).toBe(true);
    const media = files(join(dir, "telegram/media")); expect(media.length).toBe(4);
    expect(statSync(join(dir, "telegram/media")).mode & 0o777).toBe(0o700);
    for (const path of media) { expect(statSync(path).mode & 0o777).toBe(0o600); expect(path.includes("untrusted-name")).toBe(false); }
    const searched = files(dir).filter(p => !p.endsWith(".png"));
    expect(searched.every(p => !p.includes(token) && !readFileSync(p).includes(Buffer.from(token)))).toBe(true);
    writeFileSync(join(dir, "token-scan.json"), JSON.stringify({ tokenAbsent: true, files: searched.map(p => p.slice(dir.length + 1)) }, null, 2), { mode: 0o600 });
    writeFileSync(join(dir, "summary.json"), JSON.stringify({ runs, downloads, sent, engineInputs, tokenAbsent: true, scannedFiles: searched.length, savedMedia: media.length }, null, 2), { mode: 0o600 });
  } finally { controller.abort(); await task; if (!proof) rmSync(dir, { recursive: true, force: true }); }
}, 20_000);

function mediaListener(dir: string, options: { cap?: number; transcriber?: string; quietMs?: number } = {}) {
  const controller = new AbortController(), sent: string[] = [], contexts: { newMessages: ThreadMessage[] }[] = [];
  let poll: ((messages: unknown[]) => void) | undefined, downloaded = 0;
  const queued: unknown[][] = [];
  const api = Object.assign(async (method: string, body: Record<string, unknown>, signal?: AbortSignal) => {
    if (method === "getWebhookInfo") return { ok: true, status: 200, result: {} };
    if (method === "getUpdates") {
      const result = queued.length ? queued.shift() : await new Promise<unknown[]>(resolve => {
        const finish = (updates: unknown[]) => { signal?.removeEventListener("abort", abort); poll = undefined; resolve(updates); };
        const abort = () => finish([]); poll = finish; signal?.addEventListener("abort", abort, { once: true }); if (signal?.aborted) abort();
      });
      return { ok: true, status: 200, result };
    }
    if (method === "sendMessage") sent.push(String(body.text));
    return { ok: true, status: 200 };
  }, { download: async (id: string) => { downloaded++; if (id === "fail") throw new Error("private transport detail"); return id === "voice" ? syntheticOgg : id === "script" ? Buffer.from("#!/bin/sh\nprintf NEVER_EXECUTED") : png; } });
  const task = listenTelegram({ api, dataDir: dir, chatId: "101", runsPerHour: options.cap, quietMs: options.quietMs ?? 5, transcriber: options.transcriber, signal: controller.signal,
    run: async file => { contexts.push(JSON.parse(readFileSync(file, "utf8"))); return { exitCode: 0, text: "Synthetic answer." }; } });
  return { sent, contexts, downloaded: () => downloaded, feed: (messages: unknown[]) => poll ? poll(messages) : queued.push(messages), stop: async () => { controller.abort(); await task; } };
}

test("six-image burst is one answer; seventh is explained, and hourly-capped media is never downloaded", async () => {
  const dir = mkdtempSync(join(tmpdir(), "desk-media-cap-")), f = mediaListener(dir, { cap: 1 });
  try {
    f.feed(Array.from({ length: 7 }, (_, i) => ({ update_id: i + 1, message: { ...base, photo: [{ file_id: "image" }] } })));
    await until(() => f.sent.length === 2);
    expect(f.downloaded()).toBe(6); expect(f.contexts.length).toBe(1); expect(f.contexts[0]!.newMessages.length).toBe(6);
    expect(f.sent).toEqual([MEDIA_LIMIT, "Synthetic answer."]);
    f.feed([{ update_id: 8, message: { ...base, voice: { file_id: "unused", duration: 10 } } }]);
    await until(() => f.sent.length === 3);
    expect(f.downloaded()).toBe(6); expect(f.contexts.length).toBe(1);
    expect(f.sent[2]).toBe("The desk has reached its hourly reply limit. Please try again in an hour.");
  } finally { await f.stop(); rmSync(dir, { recursive: true, force: true }); }
});

test("failed download and transcription get plain replies; listener answers the next text and retains failed audio", async () => {
  const dir = mkdtempSync(join(tmpdir(), "desk-media-failure-")), command = join(dir, "transcriber");
  writeFileSync(command, '#!/bin/sh\nexit 2\n', { mode: 0o700 });
  const f = mediaListener(dir, { transcriber: command });
  try {
    f.feed([
      { update_id: 1, message: { ...base, photo: [{ file_id: "fail" }] } },
      { update_id: 2, message: { ...base, voice: { file_id: "voice", duration: 10 }, forward_origin: { type: "channel" } } },
      { update_id: 3, message: { ...base, video: { file_id: "unused" }, caption: "Synthetic caption." } },
      { update_id: 4, message: { ...base, text: "Synthetic text." } },
    ]);
    await until(() => f.sent.length === 4);
    expect(f.sent).toEqual([MEDIA_FAILED, VOICE_FAILED, CANNOT_READ, "Synthetic answer."]);
    const audio = recentThread(dir).find(m => m.media?.[0]?.kind === "voice")!;
    expect(audio.forwarded).toBe(true); expect(audio.readError).toBe(VOICE_FAILED); expect(statSync(audio.media![0]!.path).mode & 0o777).toBe(0o600);
    f.feed([{ update_id: 5, message: { ...base, text: "Next synthetic question." } }]);
    await until(() => f.sent.length === 5); expect(f.sent[4]).toBe("Synthetic answer.");
  } finally { await f.stop(); rmSync(dir, { recursive: true, force: true }); }
});

test("media skipped at the cap boundary receives an explanation even if the limit expires before its answer", async () => {
  const dir = mkdtempSync(join(tmpdir(), "desk-cap-boundary-")), telegram = join(dir, "telegram");
  mkdirSync(telegram, { mode: 0o700 });
  writeFileSync(join(telegram, "state.json"), JSON.stringify({ offset: 0, pending: [], lastReceived: 0, runs: [Date.now() - 3_600_000 + 100], capNotice: false }), { mode: 0o600 });
  const f = mediaListener(dir, { cap: 1, quietMs: 150 });
  try {
    f.feed([{ update_id: 1, message: { ...base, photo: [{ file_id: "image" }] } }]);
    await until(() => f.sent.length === 1);
    expect(f.downloaded()).toBe(0); expect(f.contexts).toEqual([]);
    expect(f.sent).toEqual(["That message arrived after the desk reached its hourly reply limit. Please send it again."]);
  } finally { await f.stop(); rmSync(dir, { recursive: true, force: true }); }
});

function m4aHeaders(handler = "soun", brand = "M4A ") {
  const box = (name: string, data: Buffer) => { const b = Buffer.alloc(8 + data.length); b.writeUInt32BE(b.length); b.write(name, 4); data.copy(b, 8); return b; };
  const type = Buffer.alloc(12); type.write(brand); type.write(brand, 8);
  const hdlr = Buffer.alloc(24); hdlr.write(handler, 8);
  return Buffer.concat([box("ftyp", type), box("moov", box("trak", box("mdia", box("hdlr", hdlr)))), box("mdat", Buffer.from([1]))]);
}

test("audio signatures require Opus, complete MP3 frames or an M4A audio track, never metadata or video alone", () => {
  expect(audioType(syntheticOgg)).toBe("audio/ogg");
  expect(audioType(syntheticMp3)).toBe("audio/mpeg");
  expect(audioType(syntheticTaggedMp3)).toBe("audio/mpeg");
  // Container recognition is tested separately; decoding belongs to the transcriber.
  expect(audioType(m4aHeaders())).toBe("audio/mp4");
  const videoOgg = Buffer.from(syntheticOgg); videoOgg.write("theora00", 28);
  const invalidOgg = Buffer.from(syntheticOgg); invalidOgg[0]! |= 128;
  for (const bytes of [Buffer.from("#!/bin/sh\nprintf NEVER_EXECUTED"), png, Buffer.from("ID3arbitrary text"), syntheticTaggedMp3.subarray(0, 10),
    syntheticOgg.subarray(0, 46), videoOgg, invalidOgg, syntheticMp3.subarray(0, 417), m4aHeaders("vide"), m4aHeaders("soun", "isom"), m4aHeaders().subarray(0, 20)]) expect(audioType(bytes)).toBeUndefined();
});

test("script text and image bytes declared as voice/audio never become a transcript or reach the command", async () => {
  const dir = mkdtempSync(join(tmpdir(), "desk-audio-types-")), command = join(dir, "transcriber"), marker = join(dir, "called");
  writeFileSync(command, `#!/bin/sh\nprintf called > '${marker}'\nprintf 'Synthetic audio question.'\n`, { mode: 0o700 });
  try {
    for (const bytes of [Buffer.from("#!/bin/sh\nprintf NEVER_EXECUTED"), png]) {
      const api = Object.assign(async () => ({ ok: true, status: 200 }), { download: async () => bytes });
      for (const kind of ["voice", "audio"]) {
        const record = await readTelegramMessage({ ...base, [kind]: { file_id: "id", duration: 1, file_name: "safe.mp3", mime_type: "audio/mpeg" } }, { api, chatId: "101", dataDir: dir, signal: new AbortController().signal, mediaCount: 0, transcriber: command });
        expect(record.readError).toBe(AUDIO_UNSUPPORTED); expect(record.transcript).toBeUndefined(); expect(record.media).toEqual([]);
      }
    }
    expect(readdirSync(dir)).toEqual(["transcriber"]);
    for (const bytes of [syntheticOgg, syntheticMp3, syntheticTaggedMp3]) {
      const api = Object.assign(async () => ({ ok: true, status: 200 }), { download: async () => bytes });
      const record = await readTelegramMessage({ ...base, voice: { file_id: "id", duration: 1 } }, { api, chatId: "101", dataDir: dir, signal: new AbortController().signal, mediaCount: 0, transcriber: command });
      expect(record.readError).toBeUndefined(); expect(record.transcript).toBe("Synthetic audio question.");
      expect(record.media![0]!.mimeType).toBe(audioType(bytes));
    }
    expect(readFileSync(marker, "utf8")).toBe("called");
    // The reviewer's exact cat reproduction is rejected too.
    const api = Object.assign(async () => ({ ok: true, status: 200 }), { download: async () => Buffer.from("#!/bin/sh\nprintf NEVER_EXECUTED") });
    const result = await readTelegramMessage({ ...base, voice: { file_id: "id", duration: 1 } }, { api, chatId: "101", dataDir: dir, signal: new AbortController().signal, mediaCount: 0, transcriber: "/usr/bin/cat" });
    expect(result.readError).toBe(AUDIO_UNSUPPORTED); expect(result.transcript).toBeUndefined();
    const proof = process.env.TELEGRAM_MEDIA_PROOF_DIR;
    if (proof) {
      mkdirSync(proof, { recursive: true, mode: 0o700 });
      writeFileSync(join(proof, "audio-type-result.json"), JSON.stringify({ catReproduction: result, commandNotCalledForRejectedBytes: true, acceptedSilenceFormats: ["Ogg Opus", "MP3", "ID3-tagged MP3"] }, null, 2), { mode: 0o600 });
      writeFileSync(join(proof, "silence.ogg"), syntheticOgg, { mode: 0o600 });
      writeFileSync(join(proof, "silence.mp3"), syntheticMp3, { mode: 0o600 });
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("rejected fake voice gets one plain line; the listener then answers typed text normally", async () => {
  const dir = mkdtempSync(join(tmpdir(), "desk-audio-continue-")), f = mediaListener(dir, { transcriber: "/usr/bin/cat" });
  try {
    f.feed([{ update_id: 1, message: { ...base, voice: { file_id: "script", duration: 1 } } }]);
    await until(() => f.sent.length === 1);
    expect(f.sent).toEqual([AUDIO_UNSUPPORTED]); expect(f.contexts).toEqual([]);
    expect(recentThread(dir).some(m => m.transcript)).toBe(false);
    f.feed([{ update_id: 2, message: { ...base, text: "Next synthetic question." } }]);
    await until(() => f.sent.length === 2);
    expect(f.sent[1]).toBe("Synthetic answer."); expect(f.contexts.length).toBe(1);
  } finally { await f.stop(); rmSync(dir, { recursive: true, force: true }); }
});
