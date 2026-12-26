import "./fixtures/scoring-config";
import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { diaryRows, diaryTotals, scoreDiary, syncDiary, type DiaryRow } from "../src/diary";
import { sendTelegram } from "../src/telegram";
import type { Idea, Note } from "../src/store";
import { expectedHistorySessions } from "../src/data/volume";
import type { Bar } from "../src/data/bars";
const idea = { id: "idea-one", symbol: "FICT", action: "buy", direction: "long", createdAt: "2026-09-01T12:00:00Z" } as Idea;
const dates = expectedHistorySessions([], "2026-12-02", "2026-09-01");
const series = (rate: number, currency = "USD"): Bar[] => dates.map((date, n) => ({ date, close: 100 + n * rate, low: 99 + n * rate, high: 101 + n * rate, complete: true, provenance: { source: "fixture", adjustment: "split-adjusted", currency, session: "regular" } }));
test("legacy prose is unlinked; structured IDs and published morning idea links form calls; sync is idempotent", () => {
  const rows = diaryRows({ messages: [{ direction: "out", time: idea.createdAt, text: "Buy FICT at 10" }, { direction: "out", time: idea.createdAt, text: "Call", ideaIds: [idea.id], messageId: 7 }], notes: [{ file: "morning.md", job: "morning", createdAt: idea.createdAt, ideaIds: [idea.id] } as Note], ideas: [idea], trades: [] });
  expect(rows).toHaveLength(3); expect(rows[0]?.unlinked).toBe(true); expect(rows[1]?.calls[0]?.ideaId).toBe(idea.id); expect(rows[2]?.kind).toBe("morning");
  const root = mkdtempSync(join(tmpdir(), "desk-diary-fixture-")); expect(syncDiary(root, rows)).toHaveLength(3); expect(syncDiary(root, rows)).toHaveLength(3);
  expect(diaryTotals(rows, []).line).toBe("unlinked: 1");
});
test("an old alarm links only by its structured symbol and agreed level, with ambiguity left unlinked", () => {
  const i = { ...idea, entryMax: 10 };
  const input = { messages: [{ direction: "out" as const, time: idea.createdAt, text: "Arbitrary text", alarm: { symbol: "FICT", level: 10 } }], notes: [], ideas: [i], trades: [] };
  expect(diaryRows(input)[0]?.calls).toEqual([{ ideaId: i.id, symbol: i.symbol, action: i.action, direction: i.direction }]);
  expect(diaryRows({ ...input, ideas: [i, { ...i, id: "second" }] })[0]?.unlinked).toBe(true);
  expect(diaryRows({ ...input, messages: [{ ...input.messages[0]!, alarm: { symbol: "FICT", level: 9 } }] })[0]?.unlinked).toBe(true);
});
test("cash, keeping sold shares, configured fund and QQQ are distinct comparisons at exact US sessions", () => {
  const rows: DiaryRow[] = [{ key: "buy", kind: "morning", at: idea.createdAt, calls: [{ symbol: "FICT", action: "buy", direction: "long" }] }, { key: "sell", kind: "fill", at: dates[1]!, calls: [{ symbol: "FICT", action: "sell", direction: "short", entryPrice: 102, currency: "USD" }] }];
  const history = (s: string) => series(s === "FICT" ? 2 : s === "FUND" ? 1 : 0.5);
  const out = scoreDiary(rows, { symbol: "FUND", currency: "USD" }, history, "2026-12-03T15:00:00Z");
  const buy = out.find(o => o.key === "buy" && o.sessions === 5)!, sell = out.find(o => o.key === "sell" && o.sessions === 5)!;
  expect(buy.returnPct).toBeCloseTo((112 / 102 - 1) * 100); expect(buy.vsFundPct).toBeCloseTo(buy.returnPct! - (106 / 101 - 1) * 100);
  expect(buy.vsQqqPct).not.toBe(buy.vsFundPct); expect(sell.returnPct).toBe(0); expect(sell.vsNothingPct).toBeCloseTo(-(112 / 102 - 1) * 100);
  expect(diaryTotals(rows, out).qqqLabel).toBe("QQQ, dollar stand-in");
});
test("missing fund windows do not substitute QQQ or prevent cash scoring; missing/partial stock marks stay unscorable", () => {
  const rows: DiaryRow[] = [{ key: "call", kind: "morning", at: idea.createdAt, calls: [{ symbol: "FICT", action: "buy", direction: "long" }] }];
  const history = (s: string) => s === "FUND" ? [] : series(1);
  const out = scoreDiary(rows, { symbol: "FUND", currency: "EUR" }, history, "2026-12-03T15:00:00Z");
  expect(out[0]).toMatchObject({ status: "scored", fundUnavailable: expect.any(String) }); expect(out[0]?.vsFundPct).toBeUndefined(); expect(out[0]?.vsQqqPct).toBeDefined();
  const totals = diaryTotals(rows, out); expect(totals.horizons[0]?.vsFund).toMatchObject({ samples: 0, unavailable: 1, meanReturnPct: null });
  expect(scoreDiary(rows, undefined, () => series(1).map(b => ({ ...b, complete: false })), "2026-12-03T15:00:00Z")[0]?.status).toBe("unscorable");
});
test("FX uses both endpoints and missing option marks never become an underlying return", () => {
  const rows: DiaryRow[] = [{ key: "fill", kind: "fill", at: dates[1]!, calls: [{ symbol: "FICT", action: "buy", direction: "long", entryPrice: 102, currency: "EUR" }] }];
  const xs = scoreDiary(rows, { symbol: "FUND", currency: "USD" }, s => series(s === "EURUSD" ? 1 : 2, s === "FICT" ? "EUR" : "USD"), "2026-12-03T15:00:00Z");
  expect(xs[0]?.returnPct).toBeCloseTo((112 * 106 / (102 * 101) - 1) * 100);
  rows[0]!.calls[0]!.option = true; expect(scoreDiary(rows, undefined, () => [], "2026-12-03T15:00:00Z")[0]?.status).toBe("unscorable");
});
test("the configured euro fund uses its own symbol and currency and missing marks affect only their window", () => {
  const rows: DiaryRow[] = [{ key: "windows", kind: "morning", at: idea.createdAt, calls: [{ symbol: "FICT", action: "buy", direction: "long" }] }];
  const out = scoreDiary(rows, { symbol: "EUROFUND", currency: "EUR" }, s => s === "EUROFUND"
    ? series(1, "EUR").filter(b => b.date !== dates[22]) : series(s === "EURUSD" ? 0.1 : 2), "2026-12-03T15:00:00Z");
  expect(out[0]?.vsFundPct).toBeCloseTo((112 / 102 - 106 * 100.6 / (101 * 100.1)) * 100);
  expect(out[1]).toMatchObject({ status: "scored", fundUnavailable: expect.any(String) });
  expect(out[1]?.vsFundPct).toBeUndefined(); expect(out[1]?.vsQqqPct).toBeDefined();
});
test("fill basis uses native price only inside the adjusted range, otherwise labelled close-to-close", () => {
  const row: DiaryRow = { key: "fill-basis", kind: "fill", at: dates[1]!, calls: [{ symbol: "FICT", action: "buy", direction: "long", entryPrice: 101, currency: "USD" }] };
  const score = () => scoreDiary([row], undefined, () => series(2), "2026-12-03T15:00:00Z")[0]!;
  expect(score()).toMatchObject({ status: "scored", entryBasis: "native-execution" });
  expect(score().returnPct).toBeCloseTo((112 / 101 - 1) * 100);
  row.calls[0]!.entryPrice = 103; expect(score().entryBasis).toBe("native-execution");
  row.calls[0]!.entryPrice = 204;
  expect(score()).toMatchObject({ status: "scored", entryBasis: "close-to-close" });
  expect(score().returnPct).toBeCloseTo((112 / 102 - 1) * 100);
  expect(diaryTotals([row], [score()]).entryBases).toEqual([{ key: row.key, symbol: "FICT", basis: "close-to-close" }]);
  expect(scoreDiary([row], undefined, () => series(2).map(b => ({ ...b, low: undefined, high: undefined })), "2026-12-03T15:00:00Z")[0]?.entryBasis).toBe("close-to-close");
});
test("successful mocked delivery retains idea IDs; a rejected send does not create a diary row", async () => {
  const root = mkdtempSync(join(tmpdir(), "desk-delivery-fixture-"));
  await sendTelegram(async () => ({ status: 200, ok: true, result: { message_id: 17 } }), "fictional", root, "Fictional call", [], () => Date.parse(idea.createdAt), undefined, { ideaIds: [idea.id] });
  const saved = (await Bun.file(join(root, "telegram/thread.jsonl")).text()).trim().split("\n").map(l => JSON.parse(l));
  expect(saved).toHaveLength(1); expect(saved[0]).toMatchObject({ ideaIds: [idea.id], messageId: 17 });
  await sendTelegram(async () => ({ status: 403, ok: false }), "fictional", root, "Fictional call", [], Date.now, undefined, { ideaIds: [idea.id] });
  expect((await Bun.file(join(root, "telegram/thread.jsonl")).text()).trim().split("\n")).toHaveLength(1);
});
