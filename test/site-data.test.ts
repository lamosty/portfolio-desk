import { config } from "../src/config";
import { useTimeZone } from "./fixtures/time-zone";
useTimeZone("Europe/Berlin");
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { noteLine, readBetCards, readLevelObservations, readSinceLastLook } from "../src/site-data";
import { initAgreements, writeAgreements } from "../src/agreements";
import { writeWeeklyPageAtomic } from "../src/weekly-page";
import type { Bar } from "../src/data/bars";

const at = "2026-10-20T18:00:00Z", now = Date.parse("2026-10-21T22:00:00Z");
function fixture(run: (root: string) => void) {
  const root = mkdtempSync(join(tmpdir(), "site-data-"));
  try { run(root); } finally { rmSync(root, { recursive: true, force: true }); }
}
function note(root: string, name: string, fields = "") {
  mkdirSync(join(root, "notes"), { recursive: true });
  writeFileSync(join(root, "notes", name), `---\ntitle: "Synthetic research"\ncreatedAt: ${at}\nsource: background\nsymbols: ["FVEX"]\nsources: []\n${fields}---\nEvidence in words.\n`);
}
const bar: Bar = { date: "2026-10-20", close: 70, complete: true, provenance: { source: "synthetic", session: "regular", currency: "USD", adjustment: "splits" } };
test("merges existing evidence with verdicts, execution deduplication, exact close time and no writes", () => fixture(root => {
  note(root, "research.md", 'bookImpact: "plan"\nheadline: "Wait for reported cash."\n');
  note(root, "legacy.md");
  note(root, "unchanged.md", 'bookImpact: "none"\n');
  note(root, "decision.md", 'bookImpact: "needs-you"\n');
  writeWeeklyPageAtomic(root, "2026-10-21", "---\ntitle: Synthetic weekly view\nupdated: 2026-10-21\nstatus: current\nsources: []\n---\n## Now\nKeep the plan.\n## Decided\n- 2026-10-21: Keep the plan until results.\n\n## Replaced\n");
  const packet = { key: "synthetic-trigger", decision: { symbol: "FVEX" }, kind: "trade", price: 71, observedAt: at, expiresAt: "2026-10-22T18:00:00Z" };
  writeFileSync(join(root, "ideas.jsonl"), [
    { journalKind: "enqueue", id: "enqueued", at, packet },
    { journalKind: "terminal", id: "accepted", at: "2026-10-20T18:01:00Z", keys: [packet.key], outcome: "delivered" },
    { journalKind: "enqueue", id: "not-delivered", at, packet: { ...packet, key: "uncertain" } },
    { journalKind: "terminal", id: "uncertain-result", at, keys: ["uncertain"], outcome: "uncertain" },
  ].map(r => JSON.stringify(r)).join("\n") + "\n");
  const fill = { execId: "execution-one", time: "20261020 14:05:00 US/Eastern", symbol: "FVEX", side: "BOT", quantity: 2, price: 71, currency: "USD" };
  const args = { dataDir: root, since: "2026-10-19T22:00:00Z", now, account: { asOf: at, fillsToday: [fill, { ...fill, execId: undefined, time: "20261020 14:05:00" }], recentTradesLastLive: { trades: [fill] } }, closes: [{ symbol: "FVEX", bar }] };
  const before = readdirSync(root).sort();
  const result = readSinceLastLook(args);
  expect(result.rows).toHaveLength(8);
  // A note marked as a plan change stays neutral: "Plan changed" is only the Book's own fences.
  expect(result.rows.find(r => r.id === "note:research.md")).toMatchObject({ headline: "Wait for reported cash." });
  expect(result.rows.find(r => r.id === "note:research.md")).not.toHaveProperty("verdict");
  expect(result.rows.find(r => r.id === "note:legacy.md")).not.toHaveProperty("verdict");
  expect(result.rows.find(r => r.id === "note:unchanged.md")!.verdict).toBe("changes-nothing");
  expect(result.rows.find(r => r.id === "note:decision.md")!.verdict).toBe("needs-you");
  expect(result.rows.find(r => r.kind === "book")).toMatchObject({ at: "2026-10-21" });
  expect(result.rows.find(r => r.kind === "book")).not.toHaveProperty("verdict");
  expect(result.rows.filter(r => r.kind === "alarm")).toMatchObject([{ at: "2026-10-20T18:01:00Z", verdict: "needs-you" }]);
  expect(result.rows.filter(r => r.kind === "fill")).toMatchObject([{ at: "2026-10-20T18:05:00.000Z", verdict: "you-did" }]);
  expect(result.rows.find(r => r.kind === "close")!.at).toBe("2026-10-20T20:00:00.000Z");
  expect(result.rows.find(r => r.kind === "close")).not.toHaveProperty("verdict");
  expect(result.warnings).toContain("Account fill has no unambiguous execution time; omitted.");
  expect(readSinceLastLook(args)).toEqual(result);
  expect(readdirSync(root).sort()).toEqual(before);
  expect(readFileSync(join(root, "notes/research.md"), "utf8")).toContain('headline: "Wait for reported cash."');
  expect(readSinceLastLook({ ...args, since: "2026-10-20T20:00:00Z" }).rows.map(r => r.kind)).toEqual(["book"]);
}));

test("missing/malformed sources warn without hiding other rows; invalid windows and unverifiable closes", () => fixture(root => {
  note(root, "legacy.md");
  writeFileSync(join(root, "level-watch-state.json"), "bad json");
  const args = { dataDir: root, since: "2026-10-19", now, account: { fills: [] }, closes: [
    { symbol: "FVEX", bar: { ...bar, complete: false } },
    { symbol: "OTHER", bar: { ...bar, provenance: { ...bar.provenance!, currency: "EUR" } } },
  ] };
  expect(readSinceLastLook(args).rows.map(r => r.kind)).toEqual(["note"]);
  expect(readSinceLastLook(args).warnings.length).toBeGreaterThan(1);
  expect(readSinceLastLook({ ...args, since: "not a date" }).rows).toEqual([]);
  expect(readSinceLastLook({ ...args, since: "2027-01-01" }).rows).toEqual([]);
}));

test("date-only Book alarms retain precision without inventing verdicts; uncertain delivery stays out", () => fixture(root => {
  writeFileSync(join(root, "level-watch-state.json"), JSON.stringify({ version: 1, levels: {}, notices: [
    { id: "held", day: "2026-10-20", kind: "held", symbol: "FVEX", text: "The close did not confirm it.", channels: { telegram: "accepted", lead: "failed" } },
    { id: "uncertain", day: "2026-10-20", kind: "touch", text: "Uncertain", channels: { telegram: "uncertain", lead: "accepted" } },
    { id: "timed", day: "2026-10-20", at: "2026-10-20T18:05:00.000Z", kind: "touch", symbol: "FVEX", text: "Crossed.", channels: { telegram: "accepted", lead: "accepted" } },
  ] }));
  const rows = readSinceLastLook({ dataDir: root, since: "2026-10-19", now }).rows;
  // A notice that saved its crossing time keeps it.
  expect(rows).toMatchObject([{ at: "2026-10-20T18:05:00.000Z", kind: "alarm" }, { at: "2026-10-20", kind: "close" }]);
  expect(rows[1]).not.toHaveProperty("verdict");
}));

test("date-only weekly changes use Berlin days, including midnight and the DST change", () => fixture(root => {
  const page = (date: string) => `---\ntitle: Synthetic dated view\nupdated: ${date}\nstatus: current\nsources: []\n---\n## Now\nKeep the view.\n## Decided\n- ${date}: Keep the dated view.\n\n## Replaced\n`;
  writeWeeklyPageAtomic(root, "2026-10-22", page("2026-10-22"));
  const result = readSinceLastLook({ dataDir: root, since: "2026-10-21T22:10:00Z", now: Date.parse("2026-10-21T23:00:00Z") });
  expect(result.rows).toMatchObject([{ at: "2026-10-22", kind: "book" }]);
  expect(result.warnings.some(w => w.includes("only a local date"))).toBe(true);
  writeWeeklyPageAtomic(root, "2026-10-25", page("2026-10-25"));
  expect(readSinceLastLook({ dataDir: root, since: "2026-10-25T22:30:00Z", now: Date.parse("2026-10-25T22:45:00Z") }).rows).toHaveLength(1);
  expect(readSinceLastLook({ dataDir: root, since: "2026-10-25T23:00:00Z", now: Date.parse("2026-10-26T00:00:00Z") }).rows).toHaveLength(0);
}));

test("archive and observation readers retain source dates, skip corrupt records and tolerate absence", () => fixture(root => {
  expect(readBetCards(root)).toEqual({ cards: [], warnings: [] });
  expect(readLevelObservations(root)).toEqual({ observations: {}, warnings: [] });
  const card = { status: "computed", symbol: "FVEX", timestamp: at, lean: { action: "dont-buy", reason: "Wait for results." }, marketOdds: { aboveTargetPct: 20 } };
  writeFileSync(join(root, "bet-cards.jsonl"), JSON.stringify(card) + "\nnot json\n" + JSON.stringify({ ...card, timestamp: "2026-10-21T18:00:00Z", lean: undefined }) + "\n");
  expect(readBetCards(root).cards).toHaveLength(2);
  expect(readBetCards(root).warnings).toHaveLength(1);
  expect(readBetCards(root).cards[0]).not.toHaveProperty("lean");
  expect(readBetCards(root).cards[1]!.lean).toEqual(card.lean);
  writeFileSync(join(root, "level-watch-state.json"), JSON.stringify({ version: 1, observations: { FVEX: { price: 71, at: Date.parse(at) }, BAD: { price: -1, at: 1 } } }));
  const cfg = config(), old = cfg.ownTermsSources;
  try {
    cfg.ownTermsSources = ["yahoo"];
    expect(readLevelObservations(root).observations).toEqual({ FVEX: { price: 71, at: Date.parse(at) } });
    expect(readLevelObservations(root).warnings).toHaveLength(1);
    cfg.ownTermsSources = [];
    expect(readLevelObservations(root).observations).toEqual({});
    const row = { price: 71, at: Date.parse(at) };
    writeFileSync(join(root, "level-watch-state.json"), JSON.stringify({ version: 1, observations: {
      FVEX: row, FICY: { ...row, source: "yahoo" }, FICX: { ...row, source: "marketdata" },
    } }));
    expect(Object.keys(readLevelObservations(root).observations)).toEqual(["FICX"]);
    cfg.ownTermsSources = ["yahoo"];
    expect(Object.keys(readLevelObservations(root).observations).sort()).toEqual(["FICX", "FICY", "FVEX"]);
  } finally { cfg.ownTermsSources = old; }
}));

test("only interactive note choices compose; raw archive choices, background metadata and same-time conflicts do not invent a current choice", () => fixture(root => {
  const card = { status: "computed" as const, symbol: "FVEX", timestamp: at, lean: { action: "buy", reason: "Synthetic lean only." } };
  const archive = join(root, "bet-cards.jsonl");
  writeFileSync(archive, JSON.stringify({ ...card, ownerChoice: { choice: "bought", basis: "owner-stated" }, ownerChoiceHistory: [{ choice: "bought" }] }) + "\n");
  expect(readBetCards(root).cards[0]).toEqual(card);
  const choice = { cardAt: "2026-10-20T20:00:00+02:00", symbol: "FVEX", choice: "skipped", choiceAt: "2026-10-21T12:00:00Z" };
  note(root, "background.md", `betCardChoice: ${JSON.stringify(choice)}\n`);
  expect(readBetCards(root).cards[0]).not.toHaveProperty("ownerChoice");
  const putChoice = (file: string, value: unknown, body = 'Owner: "I skipped this one."') => {
    writeFileSync(join(root, "notes", file), `---\ntitle: Synthetic owner words\ncreatedAt: 2026-10-21T13:00:00Z\nsource: interactive\nsymbols: []\nsources: []\nbetCardChoice: ${JSON.stringify(value)}\n---\n${body}\n`);
  };
  putChoice("skipped.md", choice);
  expect(readBetCards(root).cards[0]).toMatchObject({ ownerChoice: { choice: "skipped", basis: "owner-stated" } });
  putChoice("conflict.md", { ...choice, choice: "bought" }, 'Owner: "I bought it."');
  const conflict = readBetCards(root);
  expect(conflict.cards[0]).not.toHaveProperty("ownerChoice");
  expect(conflict.cards[0]).toMatchObject({ ownerChoiceHistory: [{ choice: "bought" }, { choice: "skipped" }] });
  expect(conflict.warnings.some(w => w.includes("conflicting choices share the same time"))).toBe(true);
  putChoice("empty.md", { ...choice, choiceAt: "2026-10-21T14:00:00Z" }, "  ");
  putChoice("unknown.md", { ...choice, symbol: "OTHER" });
  expect(readBetCards(root).warnings).toContain("Bet card choice: note words or recorded time unavailable.");
  expect(readBetCards(root).warnings).toContain("Bet card choice: card not found.");
  // A later archive collision makes all references ambiguous instead of silently
  // moving the recorded choice onto a different card or proposed structure.
  writeFileSync(archive, (JSON.stringify(card) + "\n").repeat(2));
  const ambiguous = readBetCards(root);
  expect(ambiguous.cards.every(c => !Object.hasOwn(c, "ownerChoice"))).toBe(true);
  expect(ambiguous.warnings).toContain("Bet card choice: ambiguous card reference.");
}));

test("a change row's line speaks to the owner: a plain headline, a title, or the note's opening call, never a job stamp", () => {
  expect(noteLine({ headline: "Final review: verified prices and refreshed odds.", title: "Markets", body: "" })).toBe("Verified prices and refreshed odds.");
  for (const label of ["analyst:", "analyst review:", "analyst evidence update:", "Analyst view:", "analyst proposals:"]) {
    expect(noteLine({ headline: `${label} retained the rotation view.`, title: "Markets", body: "" })).toBe("Retained the rotation view.");
  }
  expect(noteLine({ headline: "Analyst preliminary evidence update: retained the view.", title: "Markets", body: "" })).toBe("Analyst preliminary evidence update: retained the view.");
  expect(noteLine({ headline: "The analyst view: retain the view.", title: "Markets", body: "" })).toBe("The analyst view: retain the view.");
  expect(noteLine({ title: "Analyst proposals: Hold the fund.", body: "" })).toBe("Hold the fund.");
  expect(noteLine({ title: "Post-close 2026-10-22", body: "Analyst evidence update: Hold the fund. The next sentence stays in the note." })).toBe("Hold the fund.");
  expect(noteLine({ headline: "Keep FICX; the trim waits.", title: "Post-close 2030-03-04", body: "" })).toBe("Keep FICX; the trim waits.");
  expect(noteLine({ title: "Mar 5: the sample ledger, restated", body: "Long body." })).toBe("Mar 5: the sample ledger, restated");
  expect(noteLine({ title: "Post-close 2030-03-04", body: "# Heading\n\n**Keep FICX; its trim waits. Move the sample step to Friday.** More.\n" })).toBe("Keep FICX; its trim waits.");
  expect(noteLine({ title: "Newswatch 2030-03-05 10:15 ET", body: "No new filing changes the Book. FICX fell 3.1%." })).toBe("No new filing changes the Book.");
  expect(noteLine({ title: "X read 2030-03-05 07:40", body: "" })).toBe("");
});


test("agreement history mutations emit plan-changed rows and skip init/migrate records", () => fixture(root => {
  initAgreements(root, {
    version: 1, revision: 0, updatedAt: "2026-10-20T12:00:00Z",
    pots: [], bets: [], labels: [], levels: [], events: [], plan: [], stress: [], fundMap: [], standingPlanOverrides: [], rules: [],
  }, { actor: "test", source: "synthetic", now: "2026-10-20T12:00:00Z" });
  const args = { dataDir: root, since: "2026-10-19T22:00:00Z", now };
  expect(readSinceLastLook(args).rows).toEqual([]);
  writeAgreements(root, s => ({
    ...s,
    plan: [{ id: "step-1", tag: "desk", title: "Wait for results", date: "2026-10-28", condition: "Check revenue", state: "waiting" }],
  }), { expectedRevision: 1, actor: "test", op: "add", id: "plan:step-1", source: "synthetic-note", now: "2026-10-20T18:00:00Z" });
  expect(readSinceLastLook(args).rows).toMatchObject([{ kind: "plan", verdict: "plan-changed", at: "2026-10-20T18:00:00Z", reference: "agreements.json" }]);
  expect(readSinceLastLook({ ...args, since: "2026-10-20T22:00:00Z" }).rows).toEqual([]);
}));
