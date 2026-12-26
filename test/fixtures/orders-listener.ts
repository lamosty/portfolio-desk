// Entirely synthetic listener routing. No broker, Telegram or engine process.
import { mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { listenTelegram } from "../../scripts/telegram-listen";
import { OrderStore } from "../../src/orders-store";
import type { TelegramApi } from "../../src/telegram";
const root = process.env.DESK_DATA_DIR!, now = Date.parse("2027-02-10T15:00:00Z");
mkdirSync(join(root, "telegram")); writeFileSync(join(root, "ideas.jsonl"), JSON.stringify({ id: "synthetic", symbol: "SYN", source: "interactive", action: "buy", direction: "long", horizonDays: 30, createdAt: new Date(now - 10000).toISOString() }) + "\n");
const store = new OrderStore(root), id = store.propose({ ideaId: "synthetic", mode: "paper", instrument: { kind: "stock", symbol: "SYN", currency: "USD" }, side: "BUY", quantity: 1, bound: 100, tif: "GTD", endDate: "2027-02-11", conditions: [] }, now - 5000);
writeFileSync(join(root, "telegram/state.json"), JSON.stringify({ offset: 0, pending: [], lastReceived: now, runs: [now], capNotice: false }));
const controller = new AbortController(); let sent = 0, polls = 0, agent = 0;
const api: TelegramApi = async (method, body) => {
  if (method === "getWebhookInfo") return { ok: true, status: 200, result: {} };
  if (method === "sendMessage") { sent++; if (String(body.text).startsWith("Paper order agreed:")) controller.abort(); return { ok: true, status: 200 }; }
  if (method === "getUpdates") { polls++; return { ok: true, status: 200, result: polls === 1 ? [{ update_id: 1, message: { chat: { id: 7, type: "private" }, from: { id: 7 }, date: now / 1000, text: `yes ORDER ${id}` } }] : [] }; }
  throw new Error("Unexpected fake method.");
};
await listenTelegram({ api, chatId: "7", dataDir: root, signal: controller.signal, now: () => now, runsPerHour: 1, alertsEnabled: () => false, run: async () => { agent++; throw new Error("No LLM on order input."); } });
console.log(JSON.stringify({ sent, agent, state: store.get(id)?.state, pending: JSON.parse(readFileSync(join(root, "telegram/state.json"), "utf8")).pending.length })); store.close();
