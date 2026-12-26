import { constants, closeSync, existsSync, fsyncSync, openSync } from "node:fs";
import { join } from "node:path";
import { config, ROOT } from "./config";
import { ownedText } from "./idea-journal";
import { digest } from "./price-watch-model";
import { OrderStore } from "./orders-store";
import { isOwnerTelegramMessage, recordMessage, sendTelegram, type TelegramApi, type ThreadMessage } from "./telegram";
import type { IncomingTelegramMessage } from "./telegram-media";

export function acceptOrderMessage(root: string, chatId: string, message: IncomingTelegramMessage, now: number, updateId?: number) {
  // An existing analyst transcript, caption, forwarded post or group member is not
  // authenticated order input. Only typed input from the private chat's owner qualifies.
  if (!isOwnerTelegramMessage(message, chatId)
    || message.forward_origin || typeof message.text !== "string" || message.photo || message.document || message.voice || message.audio) return false;
  if (!/^(yes ORDER [a-f0-9]{20}|stop orders|resume orders)$/i.test(message.text.trim())) return false;
  const m: ThreadMessage = { direction: "in", time: new Date(message.date * 1000).toISOString(), text: message.text.trim(), telegram: { chat: { id: message.chat.id, type: message.chat.type }, from: { id: message.from?.id, is_bot: message.from?.is_bot } } };
  const store = new OrderStore(root);
  try {
    const key = updateId === undefined ? undefined : `ownerUpdate:${updateId}`;
    const signature = digest(JSON.stringify(m));
    if (key && store.getSetting(key) === signature) return true;
    const file = join(root, "telegram/thread.jsonl");
    // A crash can retain the input before its SQLite transaction/Telegram offset.
    // Preserve a single witness on replay rather than appending a second identical
    // line, which would invalidate the existing consent verifier's uniqueness proof.
    const retained = existsSync(file) ? ownedText(file).split("\n").filter(Boolean).map(l => JSON.parse(l) as ThreadMessage) : [];
    if (!retained.some(r => r.direction === "in" && !r.forwarded && !r.readError && r.time === m.time && r.text === m.text)) recordMessage(root, m);
    const fd = openSync(join(root, "telegram/thread.jsonl"), constants.O_RDONLY | constants.O_NOFOLLOW); try { fsyncSync(fd); } finally { closeSync(fd); }
    return store.transaction(() => {
      const accepted = store.ownerMessage(m, now);
      if (accepted && key) store.setSetting(key, signature);
      return accepted;
    });
  } finally { store.close(); }
}
export async function deliverOrderNotices(root: string, api: TelegramApi, chatId: string, now = Date.now) {
  if (!existsSync(join(root, "orders", "ledger.sqlite"))) return;
  const store = new OrderStore(root);
  try {
    for (let n = 0; n < 3; n++) {
      const notice = store.claimNotice(); if (!notice) break;
      const at = now();
      // A claimed send has at most one API attempt. A lost response is never re-sent,
      // and cannot create an approvable order offer without confirmed delivery.
      try { if (await sendTelegram(api, chatId, root, notice.text, [], now) > 0) store.delivered(notice, at); } catch { /* Claimed uncertain notice stays retained. */ }
    }
  } finally { store.close(); }
}
/** Stop requests bypass the analyst burst/rate cap and ask the same serialized runner
 * to cancel immediately. The next scheduled tick remains the recovery path. */
export async function requestOrderCancellation() {
  const child = Bun.spawn([process.execPath, join(ROOT, "scripts/orders.ts"), "tick"], { env: { ...process.env, DESK_DATA_DIR: config().dataDir }, stdin: "ignore", stdout: "ignore", stderr: "ignore" });
  await child.exited;
}
