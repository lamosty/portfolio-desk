import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { anglesNoteFinder, anglesRoles, installWeeklyPage, longViewPrevious, newsDigest, noticeLine, portfolioQuestion, readableEvidence, runAngles, TRADE_LENSES, weeklyPage, WORLD_LENSES, type AgentRecord, type AnglesRun, type NoticeResult, type RoleKey } from "../src/angles";
import { markdownHeadings, readWeeklyPage } from "../src/weekly-page";
import { CoploraCallError, type Conversation, type Target } from "../src/coplora-client";

const ROOT = resolve(import.meta.dir, ".."), ID = "2026-12-06T06-00";
const LEAD: Conversation = { host: "host-a", engine: "claude", id: "aaaaaaaa-0000-4000-8000-000000000000" };
const LENSES = [...WORLD_LENSES, ...TRADE_LENSES] as string[];

// The judge of an earlier run, named by a resumed run's record.
const PREV_JUDGE: Conversation = { host: "host-a", engine: "claude", id: "bbbbbbbb-0000-4000-8000-000000000000" };

function harness(opts: { saved?: string[]; noNote?: string[]; working?: string[]; failStart?: string[]; question?: string; install?: { problem: string }; changes?: { applied: string[]; refused: string[] };
  judgeSends?: ("ok" | "fail")[]; judgeStates?: (string | Error)[]; pageAfterReads?: number; savedPage?: boolean; previous?: AgentRecord[]; leadNotice?: NoticeResult; triage?: boolean; lead?: Target } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "desk-angles-test-"));
  const roles = anglesRoles(ID), titles = new Map(roles.map(r => [r.key as string, r.title]));
  const templates = Object.fromEntries(roles.map(r => [r.key, readFileSync(join(ROOT, r.template), "utf8")])) as Record<RoleKey, string>;
  const run: AnglesRun = { id: ID, dir, startedAt: "2026-12-06T06:00:00.000Z", question: portfolioQuestion(opts.question), evidenceDir: join(dir, "evidence"),
    feedback: join(dir, "lead/owner-feedback.md"), templates, previous: opts.previous };
  let clock = Date.parse(run.startedAt), n = 0, judgeSent = 0, judgeReads = 0;
  const notes = new Map<string, string>(), byId = new Map<string, string>([[PREV_JUDGE.id, "judge"]]), attempts: string[] = [], failures: string[] = [], triaged: string[] = [], installs: unknown[] = [], applies: unknown[] = [];
  if (opts.savedPage) notes.set(`Angles ${ID}`, "/notes/saved-page.md");
  const started: { key: string; engine: string; model?: string; effort?: string; name: string; text: string }[] = [];
  const sent: { to: Target; text: string; flags?: { now?: boolean; report?: boolean } }[] = [];
  for (const key of opts.saved ?? []) notes.set(titles.get(key)!, `/notes/saved-${key}.md`);
  const client = {
    async start(input: any) {
      const key = input.name.split(" / ").at(-1)!;
      attempts.push(key);
      if (opts.failStart?.includes(key)) throw new CoploraCallError("Coplora returned HTTP 502.", 502);
      const id = `00000000-0000-4000-8000-${String(++n).padStart(12, "0")}`;
      started.push({ key, ...input }); byId.set(id, key);
      if (!opts.noNote?.includes(key) && !opts.working?.includes(key)) notes.set(titles.get(key)!, `/notes/${key}.md`);
      return { host: "host-a", engine: input.engine, id };
    },
    async send(to: Target, text: string, _signal: AbortSignal, flags?: { now?: boolean; report?: boolean }) {
      sent.push({ to, text, flags });
      if ("chat" in to || byId.get(to.id) !== "judge") return;
      if ((opts.judgeSends?.[judgeSent++] ?? "ok") === "fail") throw new CoploraCallError("Coplora returned HTTP 503.", 503);
      if (opts.pageAfterReads === undefined) notes.set(`Angles ${ID}`, "/notes/page.md");
    },
    async list(c: Conversation) {
      const scripted = byId.get(c.id) === "judge" && opts.judgeStates ? opts.judgeStates[Math.min(judgeReads, opts.judgeStates.length - 1)] : undefined;
      if (byId.get(c.id) === "judge" && ++judgeReads === opts.pageAfterReads) notes.set(`Angles ${ID}`, "/notes/page.md");
      if (scripted instanceof Error) throw scripted;
      return { ...c, state: scripted ?? (opts.working?.includes(byId.get(c.id)!) ? "working" : "idle") };
    },
  };
  const go = () => runAngles(run, { client, lead: opts.lead ?? LEAD, findNote: t => notes.get(t), notifyFailure: async text => { failures.push(text); return opts.leadNotice ?? "accepted"; },
    ...opts.triage && { notifyFallback: async (text: string) => { triaged.push(text); return "accepted" as const; } },
    installPage: input => { installs.push(input); return opts.install ?? { path: "/book/weekly.md" }; },
    applyChanges: input => { applies.push({ input, installs: installs.length }); return opts.changes ?? { applied: [], refused: [] }; },
    now: () => clock, pause: async ms => { clock += ms; }, signal: new AbortController().signal });
  const record = () => JSON.parse(readFileSync(join(dir, "state.json"), "utf8"));
  const state = () => record().agents as { key: string; status: string; error?: string; unclear?: boolean; resent?: boolean; seenWorking?: boolean; conversation?: Conversation; note?: string }[];
  const brief = (key: string) => started.find(s => s.key === key)!.text;
  const judgeSends = () => sent.filter(s => "id" in s.to && byId.get(s.to.id) === "judge");
  return { run, go, started, sent, attempts, failures, triaged, installs, applies, record, state, brief, judgeSends, done: () => rmSync(dir, { recursive: true, force: true }) };
}

test("a full run starts nine lenses, then the judge and the Astra review, and installs the page", async () => {
  const h = harness();
  try {
    const { ok, page } = await h.go();
    expect(ok).toBe(true);
    expect(page).toBe("/book/weekly.md");
    expect(h.started.map(s => s.key)).toEqual([...LENSES, "judge", "review"]);
    const engine = (key: string) => { const s = h.started.find(x => x.key === key)!; return [s.engine, s.model, s.effort]; };
    for (const lens of LENSES) expect(engine(lens)).toEqual(["claude", "opus", "high"]);
    expect(engine("judge")).toEqual(["claude", "opus", "xhigh"]);
    expect(engine("review")).toEqual(["codex", "gpt-6-astra", "xhigh"]);
    expect(h.started.every(s => s.name === `Angles ${ID} / ${s.key}`)).toBe(true);
    for (const s of h.started) {
      expect(s.text).toContain(h.run.feedback);
      expect(s.text).not.toContain("desk-design-decisions");
      expect(s.text).toContain(join(h.run.evidenceDir));
    }
    for (const lens of WORLD_LENSES) expect(h.brief(lens)).toContain("Never name a single stock as a trade");
    for (const lens of TRADE_LENSES) expect(h.brief(lens)).not.toContain("Never name a single stock as a trade");
    // Lenses get only their own question; the portfolio question goes to the judge and the reviewer.
    for (const lens of LENSES) expect(h.brief(lens)).not.toContain("## The question");
    for (const key of ["judge", "review"]) expect(h.brief(key)).toContain("No single holding is the subject");
    // The Book goes only to the roles that judge against it.
    for (const key of LENSES) expect(h.brief(key).includes("whats_new.md")).toBe(key === "contrarian");
    for (const key of ["judge", "review"]) expect(h.brief(key)).toContain("whats_new.md");
    expect(h.brief("judge")).toContain("- macro: /notes/macro.md");
    expect(h.brief("judge")).toContain("- contrarian: /notes/contrarian.md");
    expect(h.brief("judge")).not.toContain("Missing lenses");
    expect(h.brief("review")).toContain("The judge's draft: /notes/judge.md");
    expect(h.sent.map(s => s.flags)).toEqual([{ now: true }, { report: true }]);
    expect(h.sent[0]!.text).toContain("The reviewer's note: /notes/review.md");
    expect(h.installs).toEqual([{ final: "/notes/page.md", draft: "/notes/judge.md", review: "/notes/review.md" }]);
    expect(h.sent[1]!.to).toEqual(LEAD);
    expect(h.sent[1]!.text).toContain("installed the weekly page (/book/weekly.md)");
    expect(h.sent[1]!.text).toContain("Page: /notes/page.md");
    expect(h.sent[1]!.text).toContain("Missing lenses: none");
    expect(h.sent[1]!.text).toContain("Desk view changes: none asked.");
    expect(h.failures).toEqual([]);
    // The Book's records go to the roles that may change them.
    for (const key of ["judge", "review"]) expect(h.brief(key)).toContain(join(h.run.evidenceDir, "book-records.md"));
    for (const lens of LENSES) expect(h.brief(lens)).not.toContain("book-records.md");
    // Only the long view reads its own last note.
    expect(LENSES).toContain("long-view");
    for (const key of [...LENSES, "judge", "review"]) expect(h.brief(key).includes("long-view-previous.md")).toBe(key === "long-view");
    expect(h.brief("judge")).toContain("- long-view: /notes/long-view.md");
    expect(h.brief("judge")).toContain("**Long view**");
  } finally { h.done(); }
});

test("desk view changes are applied once after the page is installed and both lists reach the lead and the record", async () => {
  const changes = { applied: ["Sign ficx-supply was added to world.md."], refused: ["Calendar record ficz-day was not applied: changing a calendar record stays with the lead."] };
  const h = harness({ changes });
  try {
    expect((await h.go()).ok).toBe(true);
    expect(h.applies).toEqual([{ input: { final: "/notes/page.md" }, installs: 1 }]);
    const report = h.sent.at(-1)!.text.split("\n");
    expect(report.slice(report.findIndex(l => l.startsWith("Missing lenses")) + 1)).toEqual([
      "Desk view changes applied: Sign ficx-supply was added to world.md.",
      "Desk view changes not applied: Calendar record ficz-day was not applied: changing a calendar record stays with the lead."]);
    expect(JSON.parse(readFileSync(join(h.run.dir, "state.json"), "utf8")).changes).toEqual(changes);
  } finally { h.done(); }
});

test("a lens that ends without a note is missing, one still working at its deadline is late, and both are named", async () => {
  const h = harness({ noNote: ["quant"], working: ["wildcard"], question: "Is FICX worth adding?" });
  try {
    expect((await h.go()).ok).toBe(true);
    const status = Object.fromEntries(h.state().map(a => [a.key, a.status]));
    expect(status).toMatchObject({ quant: "missing", wildcard: "late", macro: "done", final: "done" });
    expect(h.brief("judge")).toContain("Missing lenses, with no note by their deadline: quant, wildcard.");
    expect(h.brief("judge")).toContain("Is FICX worth adding?\n\nThe whole book is in scope");
    expect(h.brief("macro")).not.toContain("FICX");
    expect(h.sent.at(-1)!.text).toContain("Missing lenses: quant, wildcard");
  } finally { h.done(); }
});

for (const status of ["missing", "late", "uncertain"]) test(`a ${status} review stops before Part 2, leaves the weekly page alone and reports the draft once`, async () => {
  const h = harness(status === "missing" ? { noNote: ["review"] } : status === "late" ? { working: ["review"] } : { failStart: ["review"] });
  try {
    expect(await h.go()).toMatchObject({ ok: false });
    expect(h.state().find(a => a.key === "review")?.status).toBe(status);
    expect(h.state().some(a => a.key === "final")).toBe(false);
    expect(h.installs).toEqual([]);
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0]).toMatchObject({ to: LEAD, flags: { report: true } });
    expect(h.sent[0]!.text).toContain("the review failed");
    expect(h.sent[0]!.text).toContain("the weekly page was not installed");
    expect(h.sent[0]!.text).toContain("Unreviewed draft: /notes/judge.md");
    expect(h.failures).toEqual([]);
  } finally { h.done(); }
});

test("a chat-link lead gets the finished run's report by chat number; the judge is still sent by session", async () => {
  const h = harness({ lead: { chat: 4242 } });
  try {
    expect(await h.go()).toMatchObject({ ok: true });
    expect(h.sent.map(s => s.to)).toEqual([expect.objectContaining({ engine: "claude" }), { chat: 4242 }]);
    expect(h.sent[1]!.text).toContain("installed the weekly page");
  } finally { h.done(); }
});

test("every lens overrides startup and forbids live desk context while the judge and review retain their tools", async () => {
  const h = harness();
  try {
    await h.go();
    const forbidden = "Never call whats_new, read_notes, account, ladder, bet_card, scoreboard, log_idea, log_post, wild_list or price_watch, or any Coplora tool that reads conversations or tasks.";
    for (const lens of LENSES) {
      expect(h.brief(lens)).toContain("overrides AGENTS.md's startup rule");
      expect(h.brief(lens)).toContain(forbidden);
      expect(h.brief(lens)).toContain("captured pack plus market-data tools for your own question");
      expect(h.brief(lens)).not.toContain("call every other desk tool you need");
      expect(h.brief(lens)).toContain("save it with write_note");
    }
    expect(h.brief("contrarian")).toContain("Use only this captured material.");
    for (const key of ["judge", "review"]) {
      expect(h.brief(key)).not.toContain("overrides AGENTS.md's startup rule");
      expect(h.brief(key)).not.toContain(forbidden);
      expect(h.brief(key)).toContain("call every other desk tool you need");
    }
  } finally { h.done(); }
});

test("a refused weekly page is reported to the lead and the run is not ok", async () => {
  const h = harness({ install: { problem: "its parts are Result, Stance" } });
  try {
    expect((await h.go()).ok).toBe(false);
    expect(h.sent.at(-1)!.text).toContain("the weekly page was not installed: its parts are Result, Stance.");
    expect(h.applies).toEqual([]);
    expect(h.sent.at(-1)!.text).toContain("Desk view changes: not applied, because the page was not installed.");
  } finally { h.done(); }
});

test("when no lens writes a note the run stops, starts no judge and tells the lead", async () => {
  const h = harness({ noNote: LENSES });
  try {
    expect((await h.go()).ok).toBe(false);
    expect(h.started.map(s => s.key)).not.toContain("judge");
    expect(h.sent).toEqual([]);
    expect(h.failures).toHaveLength(1);
    expect(h.failures[0]).toContain(`Angles ${ID} stopped: no lens wrote its note.`);
  } finally { h.done(); }
});

test("a resumed run keeps the lens notes already saved, starts only the missing roles and names the saved notes to the judge", async () => {
  const h = harness({ saved: LENSES.filter(k => k !== "quant") });
  try {
    expect((await h.go()).ok).toBe(true);
    expect(h.started.map(s => s.key)).toEqual(["quant", "judge", "review"]);
    expect(h.state().filter(a => LENSES.includes(a.key)).every(a => a.status === "done")).toBe(true);
    expect(h.brief("judge")).toContain("- macro: /notes/saved-macro.md");
    expect(h.brief("judge")).toContain("- quant: /notes/quant.md");
    expect(h.brief("judge")).not.toContain("Missing lenses");
  } finally { h.done(); }
});

test("an uncertain start is recorded once and never repeated", async () => {
  const h = harness({ failStart: ["macro"] });
  try {
    expect((await h.go()).ok).toBe(true);
    expect(h.attempts.filter(k => k === "macro")).toHaveLength(1);
    expect(h.state().find(a => a.key === "macro")).toMatchObject({ status: "uncertain", error: "Coplora start failed: Coplora returned HTTP 502." });
    expect(h.brief("judge")).toContain("Missing lenses, with no note by their deadline: macro.");
  } finally { h.done(); }
});

test("an uncertain Part 2 whose judge is then seen working is never sent again", async () => {
  const h = harness({ judgeSends: ["fail"], judgeStates: ["working"], pageAfterReads: 1 });
  try {
    expect((await h.go()).ok).toBe(true);
    expect(h.judgeSends()).toHaveLength(1);
    expect(h.state().find(a => a.key === "final")).toMatchObject({ status: "done", seenWorking: true, error: "Coplora send failed: Coplora returned HTTP 503." });
    expect(h.state().find(a => a.key === "final")?.resent).toBeUndefined();
    expect(h.installs).toHaveLength(1);
  } finally { h.done(); }
});

test("an uncertain Part 2 whose judge stays idle for ten minutes is sent once more", async () => {
  const h = harness({ judgeSends: ["fail", "ok"], judgeStates: ["idle"] });
  try {
    expect((await h.go()).ok).toBe(true);
    const sends = h.judgeSends();
    expect(sends).toHaveLength(2);
    expect(sends.map(s => s.flags)).toEqual([{ now: true }, { now: true }]);
    expect(sends[1]!.text.startsWith(sends[0]!.text)).toBe(true);
    expect(sends[1]!.text).toContain("If you have already saved the page, just end your turn.");
    expect(h.state().find(a => a.key === "final")).toMatchObject({ status: "done", resent: true, note: "/notes/page.md" });
  } finally { h.done(); }
});

for (const [name, states] of [["a failed read", [new Error("list failed"), "idle"]], ["a state other than idle", ["attention", "idle"]]] as const) {
  test(`an uncertain Part 2 is never sent again after ${name}, and the run stops at the deadline`, async () => {
    const h = harness({ judgeSends: ["fail"], judgeStates: [...states] });
    try {
      expect((await h.go()).ok).toBe(false);
      expect(h.judgeSends()).toHaveLength(1);
      expect(h.state().find(a => a.key === "final")).toMatchObject({ status: "uncertain", unclear: true });
      expect(h.failures).toHaveLength(1);
      expect(h.failures[0]).toContain("the judge wrote no final page.");
      expect(h.failures[0]).toContain("final uncertain (Coplora send failed: Coplora returned HTTP 503.)");
      expect(h.installs).toEqual([]);
    } finally { h.done(); }
  });
}

test("a failure notice the lead does not accept goes once to the watch triage seat, and both results are recorded", async () => {
  const h = harness({ noNote: LENSES, leadNotice: "uncertain", triage: true });
  try {
    const result = await h.go();
    expect(result).toMatchObject({ ok: false, notice: { lead: "uncertain", triage: "accepted" } });
    expect(h.record().notice).toEqual({ lead: "uncertain", triage: "accepted" });
    expect(h.failures).toHaveLength(1);
    expect(h.triaged).toHaveLength(1);
    expect(h.triaged[0]).toStartWith("The lead conversation could not be told (its notice was uncertain); pass this on to it.\n\n");
    expect(h.triaged[0]).toContain(h.failures[0]!);
    expect(noticeLine(result.notice!)).toBe("the lead's notice was uncertain, so the watch triage seat was told");
  } finally { h.done(); }
});

test("an accepted failure notice is not sent to the triage seat", async () => {
  const h = harness({ noNote: LENSES, triage: true });
  try {
    const result = await h.go();
    expect(result.notice).toEqual({ lead: "accepted" });
    expect(h.triaged).toEqual([]);
    expect(noticeLine(result.notice!)).toBe("the lead was told");
    expect(noticeLine({ lead: "failed" })).toBe("nobody was told: the lead's notice was failed, and no watch triage seat is configured");
    expect(noticeLine({ lead: "uncertain", triage: "uncertain" })).toBe("nobody was told: the lead's notice was uncertain and the watch triage seat's uncertain");
  } finally { h.done(); }
});

test("a resumed run keeps a saved draft and review and sends Part 2 to the judge who drafted", async () => {
  const h = harness({ saved: [...LENSES, "judge", "review"], previous: [{ key: "judge", title: `Angles ${ID} / draft`, status: "done", conversation: PREV_JUDGE }] });
  try {
    expect((await h.go()).ok).toBe(true);
    expect(h.started).toEqual([]);
    expect(h.judgeSends().map(s => s.to)).toEqual([PREV_JUDGE]);
    expect(h.judgeSends()[0]!.text).toContain("The reviewer's note: /notes/saved-review.md");
    expect(h.installs).toEqual([{ final: "/notes/page.md", draft: "/notes/saved-judge.md", review: "/notes/saved-review.md" }]);
  } finally { h.done(); }
});

test("a resumed run whose judge already saved the page installs it without sending Part 2", async () => {
  const h = harness({ saved: [...LENSES, "judge", "review"], savedPage: true, previous: [{ key: "judge", title: `Angles ${ID} / draft`, status: "done", conversation: PREV_JUDGE }] });
  try {
    expect((await h.go()).ok).toBe(true);
    expect(h.started).toEqual([]);
    expect(h.judgeSends()).toEqual([]);
    expect(h.installs).toEqual([{ final: "/notes/saved-page.md", draft: "/notes/saved-judge.md", review: "/notes/saved-review.md" }]);
    expect(h.sent.map(s => s.to)).toEqual([LEAD]);
  } finally { h.done(); }
});

test("a resumed run with a saved draft but no known judge stops before the review", async () => {
  const h = harness({ saved: [...LENSES, "judge"] });
  try {
    expect((await h.go()).ok).toBe(false);
    expect(h.started).toEqual([]);
    expect(h.failures[0]).toContain("the judge's conversation is unknown");
  } finally { h.done(); }
});

test("the note finder matches the exact title of this run and keeps the latest", () => {
  const dir = mkdtempSync(join(tmpdir(), "desk-angles-notes-"));
  try {
    const note = (file: string, title: string) => writeFileSync(join(dir, file), `---\ntitle: ${title}\nsource: background\n---\nFictex body.\n`);
    note("2026-12-06-06-20--angle-2026-12-06t06-00-macro.md", JSON.stringify(`Angle ${ID} / macro`));
    note("2026-12-06-06-40--angle-2026-12-06t06-00-macro.md", JSON.stringify(`Angle ${ID} / macro`));
    note("2026-12-06-06-50--angle-2026-12-06t06-00-macro-extra.md", JSON.stringify(`Angle ${ID} / macro extra`));
    note("2026-11-29-06-20--angle-2026-11-29t06-00-macro.md", JSON.stringify("Angle 2026-11-29T06-00 / macro"));
    note("2026-12-06-07-30--angles-2026-12-06t06-00.md", `Angles ${ID}`);
    const find = anglesNoteFinder(dir, ID);
    expect(find(`Angle ${ID} / macro`)).toBe(join(dir, "2026-12-06-06-40--angle-2026-12-06t06-00-macro.md"));
    expect(find(`Angles ${ID}`)).toBe(join(dir, "2026-12-06-07-30--angles-2026-12-06t06-00.md"));
    expect(find(`Angle ${ID} / quant`)).toBeUndefined();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("the long view's previous note is the latest earlier run's, else the seed, else a first-run line", () => {
  const dir = mkdtempSync(join(tmpdir(), "desk-angles-longview-"));
  try {
    const notes = join(dir, "notes"), seed = join(dir, "angles", "long-view-seed.md");
    mkdirSync(notes); mkdirSync(join(dir, "angles"));
    const note = (file: string, title: string, body: string) => writeFileSync(join(notes, file), `---\ntitle: ${JSON.stringify(title)}\nsource: background\n---\n${body}\n`);
    expect(longViewPrevious(notes, seed, ID)).toContain("no seed: this is the first run");
    writeFileSync(seed, "Fictex seed: debt at 101% of output (fictional office, 2026-01-05).\n");
    expect(longViewPrevious(notes, seed, ID)).toContain("Fictex seed: debt at 101%");
    note("2026-11-29-06-20--angle-2026-11-29t06-00-long-view.md", "Angle 2026-11-29T06-00 / long-view", "Fictex paths of Nov 29.");
    note("2026-11-22-06-20--angle-2026-11-22t06-00-long-view.md", "Angle 2026-11-22T06-00 / long-view", "Fictex paths of Nov 22.");
    note(`2026-12-06-06-20--angle-2026-12-06t06-00-long-view.md`, `Angle ${ID} / long-view`, "Fictex paths of this run.");
    note("2026-11-29-06-25--angle-2026-11-29t06-00-macro.md", "Angle 2026-11-29T06-00 / macro", "Fictex macro.");
    const previous = longViewPrevious(notes, seed, ID);
    expect(previous).toContain("from the Angles run 2026-11-29T06-00");
    expect(previous).toContain("Fictex paths of Nov 29.");
    expect(previous).not.toContain("Fictex seed");
    expect(longViewPrevious(notes, seed, `${ID}-dry`)).toContain("Fictex paths of Nov 29.");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("the digest lists only the week's X and news notes, newest first, with their files", () => {
  const dir = mkdtempSync(join(tmpdir(), "desk-angles-digest-"));
  try {
    const note = (file: string, job: string, at: string, title: string, headline?: string) => writeFileSync(join(dir, file),
      `---\ntitle: ${JSON.stringify(title)}\ncreatedAt: ${at}\nsource: background\njob: ${JSON.stringify(job)}\n${headline ? `headline: ${JSON.stringify(headline)}\n` : ""}---\nFictex body.\n`);
    note("2026-12-05-15-00--newswatch-a.md", "newswatch", "2026-12-05T15:00:00.000Z", "Newswatch Fictex", "Fictex raised its outlook.");
    note("2026-12-04-09-00--xread-a.md", "xread", "2026-12-04T09:00:00.000Z", "X read FICX");
    note("2026-12-05-16-00--chat.md", "interactive", "2026-12-05T16:00:00.000Z", "Owner chat about FICX");
    note("2026-11-20-09-00--newswatch-old.md", "newswatch", "2026-11-20T09:00:00.000Z", "Old newswatch");
    const out = newsDigest(dir, Date.parse("2026-12-06T06:00:00.000Z"));
    expect(out).toContain(`- 2026-12-05 15:00 UTC, newswatch: Newswatch Fictex. Fictex raised its outlook. (${join(dir, "2026-12-05-15-00--newswatch-a.md")})`);
    expect(out.indexOf("Newswatch Fictex")).toBeLessThan(out.indexOf("X read FICX"));
    expect(out).not.toContain("Owner chat");
    expect(out).not.toContain("Old newswatch");
    expect(newsDigest(dir, Date.parse("2027-01-30T06:00:00.000Z"))).toContain("No xread, voice-watch, newswatch, black-swan notes in these days.");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

const PAGE = ["### Result", "Fictex fell 2% this week.", "## A stray heading", "Below the index.", "---", "### Stance", "Hold.", "#### Now",
  "### Big bets", "FICX 9%.", "### Swaps", "| Sell | Buy |", "|---|---|", "| FICX | Nasdaq 100 fund |", "### Decisions for you", "1. Swap FICX? Yes."].join("\n");

test("the weekly page keeps the five parts and nothing that would break the chapter", () => {
  const result = weeklyPage(`---\ntitle: "Angles ${ID}"\n---\nFor the lead: the review changed one swap.\n\n${PAGE}\n\n## Checks\nFICX check with tool names.\n`);
  expect("page" in result).toBe(true);
  const page = (result as { page: string }).page;
  expect(page.startsWith("### Result")).toBe(true);
  expect(page).not.toContain("For the lead");
  expect(page).not.toContain("Checks");
  expect(page).toContain("#### A stray heading");
  expect(page).toContain("#### Now this week");
  expect(page).toContain("|---|---|");
  expect(page.split("\n")).not.toContain("---");
  expect(weeklyPage(PAGE.replace("### Stance", "### Risk"))).toEqual({ problem: "its parts are Result, Big bets, Swaps, Decisions for you; the page needs Result, Stance, Big bets, Swaps, Decisions for you, once each and in that order" });
  expect(weeklyPage(PAGE.replace("Hold.", "```plan\nFICX\n```"))).toEqual({ problem: "the page has a code fence, which the weekly page does not allow" });
});

test("an installed weekly page lands in weekly/latest.md and dated archive, keeps the week's decisions and names the page it replaced", () => {
  const dir = mkdtempSync(join(tmpdir(), "desk-angles-weekly-"));
  try {
    const final = (name: string) => { const path = join(dir, name); writeFileSync(path, `---\ntitle: "Angles"\n---\n${PAGE}\n`); return path; };
    const first = final("first.md");
    expect(installWeeklyPage(dir, { runId: ID, date: "2026-12-06", final: first, draft: join(dir, "draft.md") })).toEqual({ path: join(dir, "weekly", "latest.md") });
    const read = readWeeklyPage(dir);
    expect(read && !("unavailable" in read)).toBe(true);
    if (read && !("unavailable" in read)) expect(read.title).toBe("This week");
    expect(existsSync(join(dir, "weekly", "2026-12-06.md"))).toBe(true);
    // An interactive session records a decision during the week; the next page keeps it.
    const latest = join(dir, "weekly", "latest.md");
    writeFileSync(latest, readFileSync(latest, "utf8").replace("## Replaced", "- 2026-12-08: the owner kept FICX after its results.\n\n## Replaced"));
    installWeeklyPage(dir, { runId: "2026-12-13T06-00", date: "2026-12-13", final: final("second.md") });
    const text = readFileSync(latest, "utf8");
    expect(text).toContain("- 2026-12-13: the Angles run 2026-12-13T06-00 wrote this page.");
    expect(text).toContain("- 2026-12-08: the owner kept FICX after its results.");
    expect(text).not.toContain(`the Angles run ${ID} wrote this page`);
    expect(text).toContain(`- 2026-12-13: the page before this one, ${first}.`);
    const reread = readWeeklyPage(dir);
    expect(reread && !("unavailable" in reread)).toBe(true);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

for (const padding of [0, 14900]) {
  test(`the installed weekly page keeps the Long view inside Stance with ${padding} padding characters`, () => {
    const dir = mkdtempSync(join(tmpdir(), "desk-angles-long-view-"));
    try {
      const final = join(dir, "final.md");
      const longView = ["**Long view**",
        "Broad invention spreads: desk odds 55%; a diversified mix benefits.",
        "Progress stalls: desk odds 30%; reserves soften the loss.",
        "Supply breaks: desk odds 15%; a resilient mix matters.",
        "The invented mix leans toward broad invention; no odds changed."].join("\n");
      const context = "Invented context. ".repeat(Math.ceil(padding / 18)).slice(0, padding);
      writeFileSync(final, PAGE.replace("Hold.\n#### Now", ["**Possibilities**", "An invented expansion remains possible.",
        context, longView, "Hold a balanced mix."].join("\n\n")));
      expect(installWeeklyPage(dir, { runId: "fixture-long-view", date: "2044-04-04", final }))
        .toEqual({ path: join(dir, "weekly", "latest.md") });
      const read = readWeeklyPage(dir);
      expect(read && !("unavailable" in read)).toBe(true);
      if (!read || "unavailable" in read) throw new Error("Invented weekly page unavailable.");
      for (const text of [readFileSync(join(dir, "weekly", "latest.md"), "utf8"), read.now]) {
        const headings = markdownHeadings(text);
        const stance = headings.find(h => h.title === "Stance")!;
        const next = headings.find(h => h.start > stance.start)!;
        expect(next.title).toBe("Big bets");
        expect(text.slice(stance.end, next.start)).toContain(longView);
      }
      if (padding) {
        expect(read.now.indexOf(longView) + longView.length).toBeGreaterThan(15000);
      }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
}

for (const [heading, normalized] of [["  ## Detail", "#### Detail"], ["  ### Now", "### Now this week"]] as const) {
  test(`the installed weekly page keeps every part whole after ${JSON.stringify(heading)}`, () => {
    const dir = mkdtempSync(join(tmpdir(), "desk-angles-headings-"));
    try {
      const final = join(dir, "final.md");
      writeFileSync(final, PAGE.replace("### Stance", `${heading}\nFictex detail stays visible.\n### Stance`));
      const page = weeklyPage(readFileSync(final, "utf8"));
      expect("page" in page).toBe(true);
      expect(installWeeklyPage(dir, { runId: ID, date: "2026-12-06", final })).toEqual({ path: join(dir, "weekly", "latest.md") });
      const read = readWeeklyPage(dir);
      expect(read && !("unavailable" in read)).toBe(true);
      if (!read || "unavailable" in read) return;
      expect(read.now.trim()).toBe((page as { page: string }).page);
      expect(read.now).toContain(`${normalized}\nFictex detail stays visible.`);
      expect(markdownHeadings(read.now).filter(h => h.level === 3 && ["Result", "Stance", "Big bets", "Swaps", "Decisions for you"].includes(h.title)).map(h => h.title))
        .toEqual(["Result", "Stance", "Big bets", "Swaps", "Decisions for you"]);
      expect(read.now).toContain("1. Swap FICX? Yes.");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
}

test("an invalid weekly page leaves the previous weekly/latest.md untouched", () => {
  const dir = mkdtempSync(join(tmpdir(), "desk-angles-refusal-"));
  try {
    const final = join(dir, "final.md"), path = join(dir, "weekly", "latest.md");
    writeFileSync(final, PAGE);
    expect(installWeeklyPage(dir, { runId: ID, date: "2026-12-06", final })).toEqual({ path });
    const previous = readFileSync(path, "utf8");
    expect(installWeeklyPage(dir, { runId: ID, date: "invalid", final })).toEqual({ problem: "weekly page refused: Invalid weekly page metadata." });
    expect(readFileSync(path, "utf8")).toBe(previous);
    writeFileSync(final, `${PAGE}\n### Swaps\nDuplicate part.`);
    expect(installWeeklyPage(dir, { runId: ID, date: "2026-12-13", final })).toHaveProperty("problem");
    expect(readFileSync(path, "utf8")).toBe(previous);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("evidence files keep short JSON inline and move long texts under their own headings", () => {
  const book = "# Book\n" + "Fictex holds its course.\n".repeat(30);
  const out = readableEvidence(JSON.stringify({ ownerContext: { book }, symbol: "FICX" }));
  expect(out).toContain('"book": "(below, under \\"## ownerContext.book\\")"');
  expect(out).toContain('"symbol": "FICX"');
  expect(out).toContain(`## ownerContext.book\n\n${book.trim()}`);
  expect(readableEvidence("plain text answer")).toBe("plain text answer\n");
});
