import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GrokItem } from "../src/data/grok-x";
import {
  formatTriageFactsMessage, GROK_X_TRIAGE_BODY_LIMIT, GROK_X_TRIAGE_HEADER, GROK_X_TRIAGE_MESSAGE_CAP,
  readTriageSent, sendHoldingFactsToTriage, triageSentPath, unsentHoldingFacts, writeTriageSent,
} from "../src/data/grok-x-triage";

const dirs: string[] = [];
const prevBoardUrl = process.env.DESK_COPLORA_URL;

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  if (prevBoardUrl === undefined) delete process.env.DESK_COPLORA_URL;
  else process.env.DESK_COPLORA_URL = prevBoardUrl;
});

function makeRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), "desk-grok-x-triage-"));
  dirs.push(dir);
  mkdirSync(join(dir, "grok-x"), { recursive: true, mode: 0o700 });
  return dir;
}

const mkFact = (id: string, over: Partial<GrokItem> = {}): GrokItem => ({
  handle: "wire_desk",
  postedAt: "2026-11-18T13:00:00.000Z",
  link: `https://x.com/wire_desk/status/${id}`,
  statusId: id,
  quote: `Fact headline ${id} for testing.`,
  tickers: ["AAA"],
  kind: "fact",
  touches: ["AAA"],
  ...over,
});

test("unsentHoldingFacts filters opinions, non-holdings and already-sent ids, ordering by holding weight then recency", () => {
  const items: GrokItem[] = [
    mkFact("1", { kind: "opinion", touches: ["AAA"] }),
    mkFact("2", { kind: "fact", tickers: ["QQX"], touches: [] }),
    mkFact("3", { kind: "fact", tickers: ["BBB"], touches: ["BBB"], postedAt: "2026-11-18T13:50:00.000Z" }),
    mkFact("4", { kind: "fact", tickers: ["AAA"], touches: ["AAA"], postedAt: "2026-11-18T13:10:00.000Z" }),
    mkFact("5", { kind: "fact", tickers: ["AAA"], touches: ["AAA"], postedAt: "2026-11-18T13:40:00.000Z" }),
    mkFact("6", { kind: "fact", tickers: ["AAA"], touches: ["AAA"], postedAt: "2026-11-18T13:55:00.000Z" }),
  ];
  const unsent = unsentHoldingFacts(
    items,
    { "6": "2026-11-18T12:00:00.000Z" },
    [{ symbol: "AAA", weight: 0.2 }, { symbol: "BBB", weight: 0.05 }],
  );
  expect(unsent.map(i => i.statusId)).toEqual(["5", "4", "3"]);
});

test("formatTriageFactsMessage keeps header plus body within 3500 characters and ends with omitted count line", () => {
  const many = Array.from({ length: 40 }, (_, i) => mkFact(String(1000 + i), {
    quote: `Company AAA announces manufacturing expansion phase ${i} with confirmed milestone schedule and capital budget details.`,
  }));
  const { text, included, omitted } = formatTriageFactsMessage(many, "after-close");
  expect(text.length).toBeLessThanOrEqual(GROK_X_TRIAGE_BODY_LIMIT);
  expect(`${GROK_X_TRIAGE_HEADER}\n\n${text}`.length).toBeLessThanOrEqual(GROK_X_TRIAGE_MESSAGE_CAP);
  expect(included.length).toBeGreaterThan(5);
  expect(included.length).toBeLessThan(many.length);
  expect(omitted.length).toBe(many.length - included.length);
  expect(text.split("\n").at(-1)).toBe(`${omitted.length} more holding facts in the X read note`);
});

test("sendHoldingFactsToTriage routes via watchTriageLink, persists pending on failed/uncertain sends, and retries on the next run", async () => {
  process.env.DESK_COPLORA_URL = "https://board.example";
  const root = makeRoot();
  const calls: { name: string; args: Record<string, unknown> }[] = [];
  let mode: "fail" | "uncertain" | "accept" = "fail";
  const fakeCall = async (name: string, args: Record<string, unknown>) => {
    calls.push({ name, args });
    if (mode === "accept") return { ok: true };
    if (mode === "uncertain") throw new Error("network timeout");
    return { ok: false, waiting: false };
  };

  const cfg = {
    lead: "https://board.example/chat/100",
    watchTriage: "https://board.example/chat/200",
  };
  const f1 = mkFact("501", { quote: "AAA clears merger approval." });
  const f2 = mkFact("502", { quote: "BBB announces closing date.", tickers: ["BBB"], touches: ["BBB"] });

  // Failed send stores f1 in pending (never sent) at mode 600 so it survives even when later runs omit reported items.
  const failed = await sendHoldingFactsToTriage({
    root, cfg, items: [f1], type: "afternoon", now: Date.parse("2026-11-18T14:15:00Z"),
    send: async () => "failed",
  });
  expect(failed).toMatchObject({ status: "failed", delivery: "failed", pendingCount: 1 });
  expect(statSync(triageSentPath(root)).mode & 0o777).toBe(0o600);
  expect(readTriageSent(root).sent).toEqual({});
  expect(readTriageSent(root).pending.map(p => p.statusId)).toEqual(["501"]);

  // Uncertain send on next run (items: [] because f1 is already in runs/) still retries f1 via watchTriageLink and keeps it pending.
  mode = "uncertain";
  const uncertain = await sendHoldingFactsToTriage({
    root, cfg, items: [], type: "evening", now: Date.parse("2026-11-18T15:00:00Z"), call: fakeCall,
  });
  expect(uncertain).toMatchObject({ status: "failed", delivery: "uncertain", pendingCount: 1 });
  expect(calls).toHaveLength(1);
  expect(calls[0]!.args.chat).toBe(200);
  expect(calls[0]!.args.report).toBe(true);
  expect(String(calls[0]!.args.text)).toContain(GROK_X_TRIAGE_HEADER);
  expect(String(calls[0]!.args.text)).toContain(f1.link);
  expect(readTriageSent(root).sent).toEqual({});
  expect(readTriageSent(root).pending.map(p => p.statusId)).toEqual(["501"]);

  // Accepted send with new f2 sends pending f1 plus new f2, marks both sent, and clears pending.
  mode = "accept";
  const merged = await sendHoldingFactsToTriage({
    root, cfg, items: [f2], type: "after-close", now: Date.parse("2026-11-18T21:20:00Z"), call: fakeCall,
  });
  expect(merged.status).toBe("sent");
  expect(merged.sentIds.sort()).toEqual(["501", "502"]);
  expect(merged.pendingCount).toBe(0);
  expect(calls).toHaveLength(2);
  expect(String(calls[1]!.args.text)).toContain(f1.link);
  expect(String(calls[1]!.args.text)).toContain(f2.link);
  expect(Object.keys(readTriageSent(root).sent).sort()).toEqual(["501", "502"]);
  expect(readTriageSent(root).pending).toEqual([]);

  // Repeat with f1 and f2 sends nothing.
  const repeat = await sendHoldingFactsToTriage({
    root, cfg, items: [f1, f2], type: "morning", now: Date.parse("2026-11-19T06:00:00Z"), call: fakeCall,
  });
  expect(repeat.status).toBe("none");
  expect(calls).toHaveLength(2);

  // Fallback to lead when watchTriage is malformed.
  const f3 = mkFact("503", { quote: "AAA signs supply deal." });
  const fallback = await sendHoldingFactsToTriage({
    root,
    cfg: { lead: cfg.lead, watchTriage: "not-a-valid-link" },
    items: [f3],
    type: "morning",
    now: Date.parse("2026-11-19T06:30:00Z"),
    call: fakeCall,
  });
  expect(fallback.status).toBe("sent");
  expect(fallback.sentIds).toEqual(["503"]);
  expect(calls).toHaveLength(3);
  expect(calls[2]!.args.chat).toBe(100);
  expect(String(calls[2]!.args.text)).toContain(f3.link);
  expect(String(calls[2]!.args.text)).not.toContain(f1.link);
});

test("facts cut by the 3500-character cap stay pending and drain with new facts on the next run", async () => {
  process.env.DESK_COPLORA_URL = "https://board.example";
  const root = makeRoot();
  const sentTexts: string[] = [];
  const cfg = { lead: "https://board.example/chat/100", watchTriage: "https://board.example/chat/200" };
  const batch1 = Array.from({ length: 30 }, (_, i) => mkFact(String(2000 + i), {
    postedAt: new Date(Date.parse("2026-11-18T14:00:00Z") - i * 60_000).toISOString(),
    quote: `Company AAA announces factory expansion milestone ${i} with confirmed budget and construction dates.`,
  }));

  const first = await sendHoldingFactsToTriage({
    root,
    cfg,
    items: batch1,
    type: "afternoon",
    now: Date.parse("2026-11-18T14:15:00Z"),
    send: async (_link, text) => { sentTexts.push(text); return "accepted"; },
  });
  expect(first.status).toBe("sent");
  expect(first.sentIds.length).toBeGreaterThan(5);
  expect(first.sentIds.length).toBeLessThan(batch1.length);
  expect(first.pendingCount).toBe(batch1.length - first.sentIds.length);
  expect(sentTexts[0]!.split("\n").at(-1)).toBe(`${first.pendingCount} more holding facts in the X read note`);

  const afterFirst = readTriageSent(root);
  expect(Object.keys(afterFirst.sent)).toHaveLength(first.sentIds.length);
  expect(afterFirst.pending).toHaveLength(first.pendingCount);
  const cutIds = afterFirst.pending.map(p => p.statusId);

  // Next run brings one new fact; pending cut facts plus the new fact are sent and marked sent.
  const fNew = mkFact("3001", { quote: "AAA confirms closing date." });
  const second = await sendHoldingFactsToTriage({
    root,
    cfg,
    items: [fNew],
    type: "evening",
    now: Date.parse("2026-11-18T18:00:00Z"),
    send: async (_link, text) => { sentTexts.push(text); return "accepted"; },
  });
  expect(second.status).toBe("sent");
  expect(second.pendingCount).toBe(0);
  expect(new Set(second.sentIds)).toEqual(new Set([...cutIds, "3001"]));
  expect(sentTexts[1]).toContain(fNew.link);
  expect(sentTexts[1]).toContain(afterFirst.pending[0]!.link);
  expect(readTriageSent(root).pending).toEqual([]);
  expect(Object.keys(readTriageSent(root).sent)).toHaveLength(batch1.length + 1);
});

test("sendHoldingFactsToTriage skips cleanly when no target is configured and prunes old sent and pending entries on write", async () => {
  delete process.env.DESK_COPLORA_URL;
  const root = makeRoot();
  const res = await sendHoldingFactsToTriage({
    root,
    cfg: { lead: "" },
    items: [mkFact("601")],
    type: "morning",
  });
  expect(res.status).toBe("no_target");
  expect(existsSync(triageSentPath(root))).toBe(false);

  const now = Date.parse("2026-11-18T15:00:00Z");
  writeTriageSent(root, {
    version: 1,
    sent: {
      old1: "2026-08-01T00:00:00.000Z",
      fresh1: "2026-11-17T00:00:00.000Z",
    },
    pending: [
      { ...mkFact("oldP"), queuedAt: "2026-11-03T00:00:00.000Z" },
      { ...mkFact("fresh1"), queuedAt: "2026-11-18T10:00:00.000Z" },
      { ...mkFact("freshP"), queuedAt: "2026-11-18T12:00:00.000Z" },
    ],
  }, now);
  const stored = JSON.parse(readFileSync(triageSentPath(root), "utf8"));
  expect(Object.keys(stored.sent)).toEqual(["fresh1"]);
  expect(stored.pending.map((p: { statusId: string }) => p.statusId)).toEqual(["freshP"]);

  // Legacy triage-sent.json without a pending field still reads cleanly.
  writeFileSync(triageSentPath(root), JSON.stringify({ version: 1, sent: { legacy1: "2026-11-18T10:00:00.000Z" } }), { mode: 0o600 });
  expect(readTriageSent(root)).toEqual({ version: 1, sent: { legacy1: "2026-11-18T10:00:00.000Z" }, pending: [] });
});

test("market-wide facts tagged with 3+ holdings and naming none are never forwarded to triage", async () => {
  process.env.DESK_COPLORA_URL = "https://board.example";
  const root = makeRoot();
  const cfg = { lead: "https://board.example/chat/100", watchTriage: "https://board.example/chat/200" };
  const holdings = [
    { symbol: "ALPH", weight: 0.22, name: "Alpha Paper" },
    { symbol: "LRKX", weight: 0.14, name: "Larkspur Foods" },
    { symbol: "HLWX", weight: 0.10, name: "Hollowell Ferries" },
    { symbol: "CCCA", weight: 0.08, name: "Cobalt Grid" },
  ];
  const companyAccounts = [{ symbol: "LRKX", handle: "LarkspurFoods" }];

  const marketWideNew = mkFact("701", {
    handle: "jp_index_feed",
    quote: "All three major indexes closed higher led by broad technology gains.",
    tickers: ["ALPH", "LRKX", "HLWX", "CCCA"],
    touches: ["ALPH", "LRKX", "HLWX", "CCCA"],
  });
  const marketWidePending = {
    ...mkFact("702", {
      handle: "macro_desk",
      quote: "Broad market rallied 2% into the close.",
      touches: ["ALPH", "LRKX", "HLWX"],
    }),
    queuedAt: "2026-11-18T12:00:00.000Z",
  };
  const namedByWord = mkFact("703", {
    handle: "wire_desk",
    quote: "The port of Norvik orders two ferries from Hollowell.",
    tickers: ["ALPH", "LRKX", "HLWX"],
    touches: ["ALPH", "LRKX", "HLWX"],
  });
  const namedByHandle = mkFact("704", {
    handle: "LarkspurFoods",
    quote: "Our new cold store opens in May.",
    tickers: ["ALPH", "LRKX", "HLWX"],
    touches: ["ALPH", "LRKX", "HLWX"],
  });
  const twoHoldingUnnamed = mkFact("705", {
    handle: "sector_pulse",
    quote: "Transport shares slipped 1.3% today.",
    tickers: ["ALPH", "HLWX"],
    touches: ["ALPH", "HLWX"],
  });

  // Only market-wide facts (new + pre-existing pending): triage sends nothing.
  writeTriageSent(root, { version: 1, sent: {}, pending: [marketWidePending] }, Date.parse("2026-11-18T14:00:00Z"));
  let sendCalls = 0;
  const skipped = await sendHoldingFactsToTriage({
    root,
    cfg,
    items: [marketWideNew],
    type: "evening",
    holdings,
    companyAccounts,
    now: Date.parse("2026-11-18T15:00:00Z"),
    send: async () => { sendCalls++; return "accepted"; },
  });
  expect(skipped).toEqual({ status: "none", unsentCount: 0, sentIds: [], pendingCount: 0 });
  expect(sendCalls).toBe(0);

  // Mixed batch: forwards named-by-word, named-by-handle, and 2-holding fact, while skipping both 3+-holding market-wide facts.
  const sentTexts: string[] = [];
  const res = await sendHoldingFactsToTriage({
    root,
    cfg,
    items: [marketWideNew, namedByWord, namedByHandle, twoHoldingUnnamed],
    type: "evening",
    holdings,
    companyAccounts,
    now: Date.parse("2026-11-18T16:00:00Z"),
    send: async (_link, text) => { sentTexts.push(text); return "accepted"; },
  });
  expect(res.status).toBe("sent");
  expect(res.sentIds.sort()).toEqual(["703", "704", "705"]);
  expect(sentTexts[0]).not.toContain("status/701");
  expect(sentTexts[0]).not.toContain("status/702");
  expect(sentTexts[0]).toContain("status/703");
  expect(sentTexts[0]).toContain("status/704");
  expect(sentTexts[0]).toContain("status/705");
});

test("contrarian opinions never go to triage while contrarian facts touching a holding are handled like any other fact", () => {
  const items: GrokItem[] = [
    mkFact("801", { handle: "retail_fade", kind: "opinion", tickers: ["AAA"], touches: ["AAA"], quote: "All-in AAA calls", lean: { AAA: "bullish" }, contrarian: true }),
    mkFact("802", { handle: "retail_fade", kind: "fact", tickers: ["AAA"], touches: ["AAA"], quote: "AAA confirms Q4 plant closure in 8-K", lean: { AAA: "bearish" }, contrarian: true }),
  ];
  const unsent = unsentHoldingFacts(items, {}, [{ symbol: "AAA", weight: 0.2 }]);
  expect(unsent.map(i => i.statusId)).toEqual(["802"]);
});
