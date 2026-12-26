// Only the reply job uses structured engine output. Never forward logs, tool output or
// reasoning to Telegram; a missing final message fails the run instead.
import { readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ThreadMessage, TelegramMedia } from "../src/telegram";
import { imageType, MEDIA_BYTES, MEDIA_PER_ANSWER } from "../src/telegram-media";

export function replyImages(context: string): TelegramMedia[] {
  const parsed = JSON.parse(readFileSync(context, "utf8"));
  if (parsed.kind === "agreed_price_trigger") return [];
  const messages = parsed.newMessages as ThreadMessage[];
  const images = messages.flatMap(m => m.media ?? []).filter(m => m.kind === "image");
  if (images.length > MEDIA_PER_ANSWER) throw new Error("Too many images.");
  // Only listener-created evidence in this context's media directory may be attached.
  for (const image of images) {
    const path = realpathSync(image.path);
    if (dirname(path) !== realpathSync(join(dirname(context), "media")) || !/^\d+-[a-f0-9-]+\.(jpg|png|webp)$/.test(path.split("/").at(-1)!) || statSync(path).size > MEDIA_BYTES || !image.mimeType || imageType(readFileSync(path)) !== image.mimeType) throw new Error("Invalid image reference.");
  }
  return images;
}

export function claudeImageInput(context: string, prompt: string): string {
  const images = replyImages(context);
  return JSON.stringify({ type: "user", message: { role: "user", content: [
    { type: "text", text: prompt },
    ...images.map(image => ({ type: "image", source: { type: "base64", media_type: image.mimeType, data: readFileSync(image.path).toString("base64") } })),
  ] }, parent_tool_use_id: null }) + "\n";
}

export function finalReply(engine: string, log: string): string {
  if (engine === "codex") return readFileSync(log + ".answer", "utf8").trim();
  const raw = readFileSync(log, "utf8");
  if (engine === "claude") {
    const result = (() => { try { return JSON.parse(raw); } catch {
      const events = raw.trim().split("\n").map(line => JSON.parse(line));
      return events.findLast(event => event.type === "result");
    } })();
    if (!result) throw new Error("No final answer.");
    if (result.is_error || typeof result.result !== "string") throw new Error("No final answer.");
    return result.result.trim();
  }
  if (engine === "opencode") {
    const events = raw.split("\n").filter(Boolean).map(line => JSON.parse(line));
    if (events.some(event => event.type === "error") || events.findLast(event => event.type === "step_finish")?.part?.reason !== "stop") throw new Error("No final answer.");
    // Tool steps may contain earlier commentary. Only text after the final tool step is the answer.
    const lastTool = events.findLastIndex(event => event.type === "tool_use");
    return events.slice(lastTool + 1).filter(event => event.type === "text").map(event => event.part.text).join("\n").trim();
  }
  throw new Error("Unknown reply engine.");
}

if (import.meta.main) {
  try {
    if (process.argv[2] === "images") {
      for (const image of replyImages(process.argv[3]!)) process.stdout.write(image.path + "\0");
    } else if (process.argv[2] === "claude-input") {
      // Let the process finish naturally: an immediate exit can truncate large
      // base64 image lines while a pipe still has pending stdout writes.
      process.stdout.write(claudeImageInput(process.argv[3]!, await Bun.stdin.text()));
    } else {
      const answer = finalReply(process.argv[2]!, process.argv[3]!);
      if (!answer) throw new Error("No final answer.");
      process.stdout.write(answer);
    }
  } catch { console.error("The agent did not return a final answer."); process.exitCode = 1; }
}
