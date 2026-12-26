import { tmpdir } from "node:os";
import { useTimeZone } from "./fixtures/time-zone";
useTimeZone("Europe/Berlin");
import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { agreementLevelId, emptyAgreementsStore, initAgreements, readAgreements, writeAgreements } from "../src/agreements";
import { runLevelPoll, readLevelState, type LevelQuote, type LevelPollOptions } from "../src/level-watch";
import { levelTransports } from "../src/level-notify";
import { useFictionalCoplora } from "./fixtures/coplora-settings";
useFictionalCoplora();

const link = "https://board.example.org/hosts/example-host/claude/11111111-1111-1111-1111-111111111111";
const day = Date.parse("2026-11-04T16:05:00Z");
// A fictional ticker keeps the expected text independent of saved issuer-name mappings
// and of whether this test runs alone or in the full suite.
const line = (note: string, basis: "touch" | "close" = "touch", op: "below" | "above" = "below") => ({ symbol: "FVEX", op, level: 100, basis, note });
async function fixture(fn: (f: ReturnType<typeof setup>) => Promise<void>) {
  const root = mkdtempSync(join(tmpdir(), "desk-level-telegram-"));
  try { await fn(setup(root)); } finally { rmSync(root, { recursive: true, force: true }); }
}
function setup(root: string) {
  const write = (rows: Array<{ symbol: string; op: "below" | "above"; level: number; basis: "touch" | "close"; note: string }>) => {
    const levels = rows.map(r => ({ id: agreementLevelId(r), tag: "owner" as const, kind: "alert" as const, ...r }));
    const cur = readAgreements(root);
    if (cur.ok) {
      writeAgreements(root, s => ({ ...s, levels }), { expectedRevision: cur.data.revision, actor: "test", op: "replace", id: "levels", ownerWords: "Update test levels", source: "test", now: "2026-11-04T15:00:00Z" });
    } else {
      initAgreements(root, { ...emptyAgreementsStore("2026-11-04T15:00:00Z"), levels }, { actor: "test", source: "test", ownerWords: "Init test levels", now: "2026-11-04T15:00:00Z" });
    }
  };
  const calls: { channel: string; text: string }[] = [];
  const send = levelTransports(link, "/fake-adapter", async (command, input) => {
    const telegram = command.includes("--receipt-json");
    calls.push({ channel: telegram ? "telegram" : "lead", text: telegram ? input : JSON.parse(input).text });
    return { code: 0, text: telegram ? '{"status":200,"replyLink":true}' : '{"state":"accepted"}' };
  });
  const poll = (now = day, price = 99, extra: Partial<LevelPollOptions> = {}, quote: Partial<LevelQuote> = {}) => runLevelPoll({
    root, now, signal: new AbortController().signal, quote: async () => ({ price, at: now, ...quote }), send, ...extra,
  });
  return { root, write, calls, poll };
}

test("agreed buy zones and sell lines use the existing Telegram sender; lead text stays intact", () => fixture(async f => {
  f.write([line("Buy 10 shares from the fund"), line("Sell 10 shares", "touch", "above")]);
  await f.poll(); // Buy zone, below 100.
  await f.poll(day + 300000, 101); // Sell line, above 100.
  const phone = f.calls.filter(c => c.channel === "telegram");
  expect(phone.map(c => c.text)).toEqual([
    "FVEX at 99, below the 100 line (17:05 Berlin). Information only; nothing was traded.",
    "FVEX at 101, above the 100 line (17:10 Berlin). Information only; nothing was traded.",
  ]);
  expect(f.calls.find(c => c.channel === "lead")!.text).toStartWith("Buy 10 shares from the fund: FVEX at 99");
}));

test("empty agreements levels produce no Telegram alarms", () => fixture(async f => {
  f.write([]);
  await f.poll();
  expect(f.calls).toEqual([]);
}));

test("Telegram daily cap survives repeat polls, rearming, restarts and note edits; next day can alert", () => fixture(async f => {
  f.write([line("Buy zone")]);
  await f.poll(); await f.poll(); await f.poll(day + 300000, 102); await f.poll(day + 600000);
  f.write([line("Buy zone, clarified")]); await f.poll(day + 900000);
  expect(f.calls).toHaveLength(2);
  f.write([]); await f.poll(day + 1200000);
  f.write([line("Buy zone, clarified")]); await f.poll(day + 1500000);
  expect(f.calls.filter(c => c.channel === "telegram")).toHaveLength(1);
  expect(f.calls.filter(c => c.channel === "lead")).toHaveLength(2);
  expect(readLevelState(f.root).notices.at(-1)!.channels.telegram).toBe("suppressed");
  await f.poll(day + 86400000, 102); await f.poll(day + 86400000 + 300000);
  expect(f.calls.filter(c => c.channel === "telegram")).toHaveLength(2);
}));

for (const outcome of ["accepted", "accepted_without_reply_link", "failed", "uncertain"] as const) {
  test(`closing verdict reaches lead without a second Telegram after ${outcome} warning`, () => fixture(async f => {
    f.write([line("Agreed close line", "close")]);
    await f.poll(day, 99, { send: async channel => channel === "telegram" ? outcome : "accepted" });
    const closeAt = Date.parse("2026-11-04T21:00:00Z");
    await f.poll(closeAt + 300000, 99, {}, { at: -1, close: { price: 99, at: closeAt, day: "2026-11-04" } });
    expect(f.calls.map(c => c.channel)).toEqual(["lead"]);
    expect(f.calls[0]!.text).toContain("The close confirms it.");
    expect(readLevelState(f.root).notices.at(-1)!.channels.telegram).toBe("suppressed");
  }));
}

test("dry run previews exact Telegram text without dispatch or state changes and observes the daily cap", () => fixture(async f => {
  f.write([line("Buy ten shares", "close")]);
  const preview = await f.poll(day, 99, { dryRun: true });
  expect(preview.telegramPreview).toEqual(["FVEX at 99, below the 100 line (17:05 Berlin). Judged at the close. Information only; nothing was traded."]);
  expect(f.calls).toHaveLength(0);
  expect(await Bun.file(join(f.root, "level-watch-state.json")).exists()).toBe(false);
  expect(await Bun.file(join(f.root, "level-watch-status.json")).exists()).toBe(false);
  await f.poll();
  expect(f.calls.find(c => c.channel === "telegram")!.text).toBe(preview.telegramPreview[0]!);
  const before = readFileSync(join(f.root, "level-watch-state.json"), "utf8");
  expect((await f.poll(day, 99, { dryRun: true })).telegramPreview).toEqual([]);
  expect(readFileSync(join(f.root, "level-watch-state.json"), "utf8")).toBe(before);
}));
