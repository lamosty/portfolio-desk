import { DESK_USER_AGENT } from "./data/polite-http";
import { outboundIdentity } from "./data/outbound-identity";
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { config, secret } from "./config";
import { conversationLink, parseConversation } from "./coplora-client";
import type { AskContext } from "./web/ask-store";

export type TelegramApi = ((method: string, body: Record<string, unknown>, signal?: AbortSignal) => Promise<{ status: number; ok: boolean; result?: unknown;
  rejection?: { errorCode: number; retryAfterSeconds?: number; invalidRetryDelay?: true } }>) & {
  download?: (fileId: string, maxBytes: number, signal: AbortSignal) => Promise<Uint8Array>;
};
export type TelegramMedia = { path: string; kind: "image" | "voice" | "audio"; mimeType?: string };
export type TelegramSender = { chat: { id: number; type?: string }; from?: { id?: number; is_bot?: boolean } };
export function isOwnerTelegramMessage(message: TelegramSender | undefined, chatId: string) {
  return /^[1-9]\d*$/.test(chatId) && message?.chat?.type === "private" && String(message.chat.id) === chatId
    && String(message.from?.id) === chatId && !message.from?.is_bot;
}
export function ownerTelegramChatId() {
  return secret("DESK_TELEGRAM_CHAT_ID") ?? secret("OML_TELEGRAM_CHAT_ID") ?? "";
}
export type ThreadMessage = { time: string; direction: "in" | "out"; text: string; conversation?: string; forwarded?: true; media?: TelegramMedia[]; transcript?: string; readError?: string;
  source?: "page"; askId?: string; pageContext?: AskContext; telegram?: TelegramSender;
  ideaIds?: string[]; alarm?: { symbol: string; level: number }; messageId?: number; deliveryBatchId?: string };
export function isRetainedOwnerInput(message: ThreadMessage, chatId: string) {
  // Before sender retention, the listener still required the configured chat id.
  // A positive private id preserves those owner messages; new records must prove the sender.
  return message.direction === "in" && message.source !== "page" && (Object.hasOwn(message, "telegram")
    ? isOwnerTelegramMessage(message.telegram, chatId) : /^[1-9]\d*$/.test(chatId));
}

export function telegramSettings() {
  // As with other migrated credentials, a desk name wins; OML is only a fallback.
  const token = secret("DESK_TELEGRAM_BOT_TOKEN") ?? secret("OML_TELEGRAM_BOT_TOKEN");
  const chatId = ownerTelegramChatId();
  if (!token || !chatId) throw new Error("Set DESK_TELEGRAM_BOT_TOKEN and DESK_TELEGRAM_CHAT_ID before using Telegram.");
  if (!/^[1-9]\d*$/.test(chatId)) throw new Error("DESK_TELEGRAM_CHAT_ID must identify the owner's private chat.");
  return { token, chatId, dataDir: config().dataDir };
}

export function telegramApi(token: string, request: (url: string, init: RequestInit) => Promise<Response> = fetch): TelegramApi {
  // Our authenticated Bot API uses published limits and its own retry_after handling;
  // long polls must not hold the public-source host gate and delay outgoing notices.
  const api: TelegramApi = async (method, body, signal) => {
    try {
      const response = await request(`https://api.telegram.org/bot${token}/${method}`, {
        method: "POST", redirect: "error", headers: { "Content-Type": "application/json", "User-Agent": outboundIdentity(DESK_USER_AGENT, "Telegram User-Agent") }, body: JSON.stringify(body),
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(40_000)]) : AbortSignal.timeout(40_000),
      });
      const payload = await response.json() as { ok?: boolean; result?: unknown; error_code?: number; parameters?: { retry_after?: number } };
      // Never retain Telegram's descriptions or fetch errors: they can contain private values.
      const delay = payload.parameters?.retry_after;
      // Telegram documents an integer number of seconds. Preserve invalid
      // explicit delays as a hold; dropping them could authorize an early retry.
      const hasDelay = payload.parameters != null && Object.hasOwn(payload.parameters, "retry_after");
      const validDelay = Number.isSafeInteger(delay) && delay! >= 0;
      const rejection = payload.ok === false && Number.isSafeInteger(payload.error_code) && payload.error_code! >= 400 && payload.error_code! <= 599
        ? { errorCode: payload.error_code!, ...(hasDelay ? validDelay ? { retryAfterSeconds: delay! } : { invalidRetryDelay: true as const } : {}) } : undefined;
      return { status: response.status, ok: response.ok && payload.ok === true, result: payload.result, ...(rejection ? { rejection } : {}) };
    } catch {
      throw new Error("Telegram could not be reached.");
    }
  };
  api.download = async (fileId, maxBytes, signal) => {
    try {
      const info = await api("getFile", { file_id: fileId }, signal);
      const file = info.result as { file_path?: string; file_size?: number } | undefined;
      const path = file?.file_path;
      if (!info.ok || !path || !/^[a-zA-Z0-9_./-]+$/.test(path) || path.split("/").some(p => !p || p === "." || p === "..") || (file?.file_size ?? 0) > maxBytes) throw new Error();
      // No redirects: credentials in the download URL must stay at the Bot API host.
      const response = await request(`https://api.telegram.org/file/bot${token}/${path}`, {
        method: "GET", redirect: "error", headers: { "User-Agent": outboundIdentity(DESK_USER_AGENT, "Telegram User-Agent") }, signal: AbortSignal.any([signal, AbortSignal.timeout(40_000)]),
      });
      if (!response.ok || !response.body || Number(response.headers.get("content-length") ?? 0) > maxBytes) throw new Error();
      const reader = response.body.getReader(), chunks: Uint8Array[] = [];
      let size = 0;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          size += value.length;
          if (size > maxBytes) throw new Error();
          chunks.push(value);
        }
      } finally { await reader.cancel().catch(() => {}); }
      if (!size) throw new Error();
      return Buffer.concat(chunks, size);
    } catch { throw new Error("Telegram media could not be downloaded."); }
  };
  return api;
}

export function telegramDirectory(dataDir: string) {
  const dir = join(dataDir, "telegram");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  return dir;
}

export function recordMessage(dataDir: string, message: ThreadMessage) {
  const file = join(telegramDirectory(dataDir), "thread.jsonl");
  // A single append keeps independently running scheduled senders from overwriting the listener.
  appendFileSync(file, JSON.stringify(message) + "\n", { mode: 0o600 });
  chmodSync(file, 0o600);
}

export function recentThread(dataDir: string): ThreadMessage[] {
  const file = join(telegramDirectory(dataDir), "thread.jsonl");
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8").trim().split("\n").filter(Boolean).slice(-40).map(line => JSON.parse(line));
}

export async function sendTelegram(api: TelegramApi, chatId: string, dataDir: string, text: string, buttons: { text: string; url: string }[] = [], now = Date.now,
  receipt?: (result: { replyLink: boolean }) => void, delivery: Pick<ThreadMessage, "ideaIds" | "alarm"> = {}): Promise<number> {
  if (!text.trim() || text.length > 4096) throw new Error("Telegram messages must contain 1 to 4096 characters.");
  if (delivery.ideaIds && (!Array.isArray(delivery.ideaIds) || delivery.ideaIds.some(id => typeof id !== "string" || !id.trim()))) throw new Error("Delivery idea IDs must be nonempty strings.");
  for (const button of buttons) {
    if (!button.text.trim() || new URL(button.url).protocol !== "https:") throw new Error("Link buttons need a label and an HTTPS address.");
  }
  const body = { chat_id: chatId, text };
  let response = await api("sendMessage", { ...body, ...(buttons.length ? { reply_markup: { inline_keyboard: buttons.map(button => [button]) } } : {}) });
  // Retry only a definite refusal, never an ambiguous network failure (which may have delivered).
  if (!response.ok && response.status === 400 && buttons.length) { response = await api("sendMessage", body); buttons = []; }
  const conversation = buttons.map(b => parseConversation(b.url)).find(Boolean);
  if (response.ok) recordMessage(dataDir, { time: new Date(now()).toISOString(), direction: "out", text,
    ...delivery, ...(Number.isSafeInteger((response.result as { message_id?: number })?.message_id) ? { messageId: (response.result as { message_id: number }).message_id } : {}),
    ...(conversation ? { conversation: conversationLink(conversation) } : {}) });
  receipt?.({ replyLink: response.ok && !!conversation });
  return response.ok ? response.status : -response.status;
}
