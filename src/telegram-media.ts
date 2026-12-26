import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { ROOT } from "./config";
import { isOwnerTelegramMessage, telegramDirectory, type TelegramApi, type ThreadMessage } from "./telegram";

export const MEDIA_BYTES = 10_000_000;
export const MEDIA_PER_ANSWER = 6;
// The installation transcriber may wait two minutes; a 60-second cut-off can discard paid text.
export const TRANSCRIBER_TIMEOUT_SECONDS = 150;
export const CANNOT_READ = "The desk can read text, JPEG, PNG or WebP images, and voice or audio up to five minutes.";
export const VOICE_NOT_SETUP = "Voice is not set up on this desk. Please type instead.";
export const MEDIA_FAILED = "The desk could not read that media. Please send an image up to 10 MB or type instead.";
export const VOICE_FAILED = "The desk could not transcribe that audio. Please type instead.";
export const AUDIO_UNSUPPORTED = "The desk can read Ogg Opus, MP3 or M4A audio up to five minutes. Please send one of those or type instead.";
export const MEDIA_LIMIT = "The desk can read up to six media files per answer. Please send the rest after its reply.";

export function imageType(bytes: Uint8Array): "image/jpeg" | "image/png" | "image/webp" | undefined {
  const b = Buffer.from(bytes);
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (b.length >= 8 && b.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return "image/png";
  if (b.length >= 12 && b.toString("latin1", 0, 4) === "RIFF" && b.toString("latin1", 8, 12) === "WEBP") return "image/webp";
}

export function audioType(bytes: Uint8Array): "audio/ogg" | "audio/mpeg" | "audio/mp4" | undefined {
  const b = Buffer.from(bytes);
  // Ogg is also a video container. Require its first complete packet to identify
  // Opus audio (RFC 3533 / RFC 7845), rather than accepting the OggS marker alone.
  if (b.length >= 47 && b.toString("latin1", 0, 4) === "OggS" && b[4] === 0 && b[5] === 2 && b[26] === 1 && b[27] === 19 &&
    b.toString("latin1", 28, 36) === "OpusHead" && b[36] === 1 && (b[37] === 1 || b[37] === 2) && b[46] === 0) return "audio/ogg";
  // A generic MP4 ftyp box can describe video. Only the dedicated M4A audio
  // brand is accepted here; the transcriber remains responsible for decoding.
  if (b.length >= 20 && b.toString("latin1", 4, 8) === "ftyp" && b.toString("latin1", 8, 12) === "M4A " &&
    b.readUInt32BE(0) >= 20 && b.readUInt32BE(0) <= b.length && b.readUInt32BE(0) % 4 === 0) {
    let sound = false, video = false, data = false;
    const boxes = (start: number, end: number, depth: number): boolean => {
      for (let at = start; at < end;) {
        if (at + 8 > end) return false;
        let size = b.readUInt32BE(at), header = 8;
        if (size === 1) {
          if (at + 16 > end) return false;
          const large = b.readBigUInt64BE(at + 8);
          if (large > BigInt(end - at)) return false;
          size = Number(large); header = 16;
        } else if (size === 0) size = end - at;
        if (size < header || size > end - at) return false;
        const type = b.toString("latin1", at + 4, at + 8);
        if (depth === 0 && type === "mdat" && size > header) data = true;
        if (type === ["moov", "trak", "mdia"][depth] && !boxes(at + header, at + size, depth + 1)) return false;
        if (depth === 3 && type === "hdlr" && size >= header + 24) {
          const handler = b.toString("latin1", at + header + 8, at + header + 12);
          sound ||= handler === "soun"; video ||= handler === "vide";
        }
        at += size;
      }
      return true;
    };
    if (boxes(b.readUInt32BE(0), b.length, 0) && sound && data && !video) return "audio/mp4";
  }
  let start = 0;
  // ID3 tags alone are metadata, not audio. Skip a bounded, valid ID3v2 tag,
  // then require two complete MPEG Layer III frames with matching parameters.
  if (b.length >= 10 && b.toString("latin1", 0, 3) === "ID3") {
    if (![2, 3, 4].includes(b[3]!) || b[4] === 255 || b.subarray(6, 10).some(v => v >= 128)) return;
    start = 10 + b.subarray(6, 10).reduce((size, v) => size * 128 + v, 0) + (b[3] === 4 && (b[5]! & 16) ? 10 : 0);
  }
  const frame = (at: number) => {
    if (at + 4 > b.length || b[at] !== 255 || (b[at + 1]! & 224) !== 224) return;
    const version = (b[at + 1]! >> 3) & 3, layer = (b[at + 1]! >> 1) & 3;
    const bitrateIndex = b[at + 2]! >> 4, rateIndex = (b[at + 2]! >> 2) & 3;
    if (version === 1 || layer !== 1 || bitrateIndex === 0 || bitrateIndex === 15 || rateIndex === 3 || (b[at + 3]! & 3) === 2) return;
    const bitrates = version === 3 ? [0,32,40,48,56,64,80,96,112,128,160,192,224,256,320] : [0,8,16,24,32,40,48,56,64,80,96,112,128,144,160];
    const rate = [44100,48000,32000][rateIndex]! / (version === 3 ? 1 : version === 2 ? 2 : 4);
    const size = Math.floor((version === 3 ? 144 : 72) * bitrates[bitrateIndex]! * 1000 / rate) + ((b[at + 2]! >> 1) & 1);
    return at + size <= b.length ? { size, version, rate } : undefined;
  };
  const first = frame(start), second = first && frame(start + first.size);
  if (first && second && first.version === second.version && first.rate === second.rate) return "audio/mpeg";
}

type File = { file_id: string; file_size?: number; duration?: number };
export type IncomingTelegramMessage = {
  chat: { id: number; type?: string }; from?: { id?: number; is_bot?: boolean }; text?: string; caption?: string; date: number;
  forward_origin?: unknown; photo?: File[]; document?: File; voice?: File; audio?: File;
};

// The configured value is one executable, not a shell fragment. Downloaded content is
// never interpreted as a command. The existing runner owns timeout and child cleanup.
export async function transcribeAudio(command: string, path: string, signal: AbortSignal, timeout = `${TRANSCRIBER_TIMEOUT_SECONDS}s`): Promise<string> {
  const child = Bun.spawn(["bash", join(ROOT, "ops/run-engine.sh"), timeout, command, path], { stdin: "ignore", stdout: "pipe", stderr: "ignore" });
  const stop = () => child.kill("SIGTERM");
  signal.addEventListener("abort", stop, { once: true });
  if (signal.aborted) stop();
  try {
    const reader = child.stdout.getReader(), chunks: Uint8Array[] = [];
    let size = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.length;
        if (size > 32_768) throw new Error();
        chunks.push(value);
      }
    } finally { await reader.cancel().catch(() => {}); }
    const text = Buffer.concat(chunks).toString("utf8").trim();
    if (await child.exited !== 0 || !text || signal.aborted) throw new Error();
    return text;
  } catch { stop(); await child.exited; throw new Error(VOICE_FAILED); }
  finally { signal.removeEventListener("abort", stop); }
}

export async function readTelegramMessage(message: IncomingTelegramMessage, input: {
  api: TelegramApi; chatId: string; dataDir: string; signal: AbortSignal; mediaCount: number; transcriber?: string;
}): Promise<ThreadMessage> {
  if (!isOwnerTelegramMessage(message, input.chatId)) throw new Error("Only the owner's private Telegram chat can supply owner input.");
  const record: ThreadMessage = { time: new Date(message.date * 1000).toISOString(), direction: "in", text: message.text ?? message.caption ?? "", telegram: { chat: { id: message.chat.id, type: message.chat.type }, from: { id: message.from?.id, is_bot: message.from?.is_bot } }, ...(message.forward_origin ? { forwarded: true } : {}) };
  const audio = message.voice ?? message.audio;
  const file = audio ?? message.photo?.at(-1) ?? message.document;
  if (!file) {
    if (!message.text?.trim()) record.readError = CANNOT_READ;
    return record;
  }
  // An empty reference list also counts a rejected media attempt in this burst,
  // bounding downloads even when every file has the wrong signature.
  record.media = [];
  if (input.mediaCount >= MEDIA_PER_ANSWER) return { ...record, readError: MEDIA_LIMIT };
  if (audio && !input.transcriber) return { ...record, readError: VOICE_NOT_SETUP };
  if ((file.file_size ?? 0) > MEDIA_BYTES || (audio && (!Number.isFinite(audio.duration) || audio.duration! < 0 || audio.duration! > 300))) return { ...record, readError: MEDIA_FAILED };
  let path: string;
  try {
    if (!input.api.download) throw new Error();
    const bytes = await input.api.download(file.file_id, MEDIA_BYTES, input.signal);
    if (!bytes.length || bytes.length > MEDIA_BYTES) throw new Error();
    const mimeType = audio ? audioType(bytes) : imageType(bytes);
    if (!mimeType) return { ...record, readError: audio ? AUDIO_UNSUPPORTED : CANNOT_READ };
    const dir = join(telegramDirectory(input.dataDir), "media");
    mkdirSync(dir, { recursive: true, mode: 0o700 }); chmodSync(dir, 0o700);
    const extension = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp", "audio/ogg": "ogg", "audio/mpeg": "mp3", "audio/mp4": "m4a" }[mimeType];
    path = join(dir, `${Date.now()}-${randomUUID()}.${extension}`);
    writeFileSync(path, bytes, { mode: 0o600, flag: "wx" });
    record.media = [{ path, kind: audio ? message.voice ? "voice" : "audio" : "image", mimeType }];
  } catch { return { ...record, readError: MEDIA_FAILED }; }
  if (audio) {
    try {
      record.transcript = await transcribeAudio(input.transcriber!, path, input.signal);
      record.text = record.transcript + (record.text ? `\nCaption: ${record.text}` : "");
    } catch { record.readError = VOICE_FAILED; }
  }
  return record;
}

export function heardLine(messages: ThreadMessage[]): string {
  const heard = messages.filter(m => !m.readError && m.transcript).map(m => `${m.forwarded ? "forwarded audio: " : ""}${m.transcript}`);
  if (!heard.length) return "";
  const text = heard.join("; ").replace(/\s+/g, " ").trim();
  return `Heard: ${text.length > 200 ? text.slice(0, 197) + "..." : text}\n`;
}
