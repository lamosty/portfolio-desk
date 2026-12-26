import { useTelegramOwner } from "./fixtures/telegram-owner";
import { expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OrderStore } from "../src/orders-store";
import { acceptOrderMessage, deliverOrderNotices } from "../src/orders-telegram";
import type { TelegramApi } from "../src/telegram";
const at = Date.parse("2027-02-10T15:00:00Z");
test("only a delivered exact order offer plus authenticated private typed yes arms; notifications use trusted delivery", async () => {
  const root = mkdtempSync(join(tmpdir(), "order-telegram-"));
  try {
    mkdirSync(join(root, "telegram")); writeFileSync(join(root, "ideas.jsonl"), JSON.stringify({ id: "synthetic", symbol: "SYN", source: "interactive", action: "buy", direction: "long", createdAt: new Date(at - 10000).toISOString(), horizonDays: 30 }) + "\n");
    const s = new OrderStore(root); const id = s.propose({ ideaId: "synthetic", mode: "paper", instrument: { kind: "stock", symbol: "SYN", currency: "USD" }, side: "BUY", quantity: 1, bound: 100, tif: "GTD", endDate: "2027-02-11", conditions: [] }, at);
    const m = { chat: { id: 7, type: "private" }, from: { id: 7 }, date: (at + 2000) / 1000, text: `yes ORDER ${id}` };
    expect(acceptOrderMessage(root, "7", { ...m, forward_origin: {} }, at + 2000)).toBe(false);
    expect(acceptOrderMessage(root, "7", { ...m, chat: { id: 7, type: "group" } }, at + 2000)).toBe(false);
    expect(acceptOrderMessage(root, "7", { ...m, from: { id: 8 } }, at + 2000)).toBe(false);
    const sent: string[] = []; const api: TelegramApi = async (method, body) => { expect(method).toBe("sendMessage"); sent.push(String(body.text)); return { ok: true, status: 200 }; };
    await deliverOrderNotices(root, api, "7", () => at + 1000); expect(sent).toHaveLength(1); expect(sent[0]).toContain(`yes ORDER ${id}`);
    expect(acceptOrderMessage(root, "7", m, at + 2000, 1)).toBe(true); expect(s.get(id)?.state).toBe("armed");
    expect(acceptOrderMessage(root, "7", m, at + 2000, 1)).toBe(true); expect(s.get(id)?.state).toBe("armed");
    expect(acceptOrderMessage(root, "7", { ...m, date: m.date + 1, text: "stop orders" }, at + 3000)).toBe(true); expect(s.getSetting("stopped")).toBe("yes");
    expect(acceptOrderMessage(root, "7", { ...m, date: m.date + 2, text: "resume orders" }, at + 4000)).toBe(true); expect(s.getSetting("stopped")).toBe("no"); s.close();
  } finally { rmSync(root, { recursive: true, force: true }); }
});
test("uncertain delivery never becomes approval evidence or an automatic resend", async () => {
  const root = mkdtempSync(join(tmpdir(), "order-notice-"));
  try {
    const s = new OrderStore(root); s.notice("Synthetic notification"); let calls = 0;
    const api: TelegramApi = async () => { calls++; throw new Error("uncertain"); };
    await deliverOrderNotices(root, api, "7"); await deliverOrderNotices(root, api, "7"); expect(calls).toBe(1); s.close();
  } finally { rmSync(root, { recursive: true, force: true }); }
});

useTelegramOwner("7");
