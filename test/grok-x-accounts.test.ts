import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { Bar } from "../src/data/bars";
import {
  ensureGrokXStore, grokXNote, grokXPrompt, readX, writeGrokXRun,
  type GrokItem, type GrokRun, type GrokRunRecord, type GrokXSettings,
} from "../src/data/grok-x";
import {
  addAccountRecord, applyFollowedCap, dropAccountRecord, effectiveFollowedHandles, grokAccountsFile,
  ownStatusLink, readGrokAccounts, reviewTrialAccounts, scoreTrialCalls5d, surfacedCandidates,
  writeGrokAccounts, type GrokAccountRecord, type TrialClaimRow,
} from "../src/data/grok-x-accounts";

const repo = resolve(import.meta.dir, "..");
const dirs: string[] = [];
const temp = () => { const d = mkdtempSync(join(tmpdir(), "desk-grok-accts-")); dirs.push(d); return d; };
const mode = (file: string) => statSync(file).mode & 0o777;
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

const NOW = Date.parse("2026-12-16T06:00:00Z");
const DAYS_AGO = (n: number) => new Date(NOW - n * 864e5).toISOString();

const runRec = (over: Partial<GrokRunRecord> = {}): GrokRunRecord => ({
  version: 1, type: "morning", startedAt: DAYS_AGO(2), finishedAt: DAYS_AGO(2), seconds: 60,
  model: "grok-4.7", exit: 0, usage: {}, lookbackHours: 12, handleCount: 4, tickerCount: 2,
  flags: { farside: false, afterClose: false }, items: [],
  dropped: { invalid: 0, notStatusLink: 0, alreadyGiven: 0, duplicate: 0, outsideWindow: 0, farsideInvalid: 0 },
  farside: [], ...over,
});

const item = (handle: string, id: string, over: Partial<GrokItem> = {}): GrokItem => ({
  handle, postedAt: DAYS_AGO(1), link: `https://x.com/${handle}/status/${id}`, statusId: id,
  quote: "Synthetic post", tickers: ["ZZQ"], kind: "fact", touches: ["ZZQ"], ...over,
});

describe("account store, cap and candidates", () => {
  test("enforces 5-trial cap, allows owner --status kept for followed handles, writes mode 600", () => {
    const root = temp();
    const configHandles = ["alpha_desk", "beta_wire"];
    let accounts: GrokAccountRecord[] = [];

    for (let i = 1; i <= 5; i++) {
      accounts = addAccountRecord(accounts, configHandles, {
        handle: `@trial_${i}`, side: i <= 2 ? "against" : "with", why: `Reason ${i}`, addedBy: "surfaced",
        sample: [`https://x.com/trial_${i}/status/${100 + i}`],
      }, NOW).accounts;
    }
    // 6th active trial is refused.
    expect(() => addAccountRecord(accounts, configHandles, {
      handle: "trial_6", side: "against", why: "Too many", addedBy: "owner",
    }, NOW)).toThrow("Trial cap reached");

    // --status kept with --by owner records an already-followed handle without consuming a trial slot.
    accounts = addAccountRecord(accounts, configHandles, {
      handle: "alpha_desk", side: "against", why: "Contrarian macro view", addedBy: "owner", status: "kept",
    }, NOW).accounts;
    expect(accounts.find(a => a.handle === "alpha_desk")).toMatchObject({ status: "kept", side: "against", addedBy: "owner" });

    // --status kept without --by owner is refused.
    expect(() => addAccountRecord(accounts, configHandles, {
      handle: "beta_wire", side: "with", why: "Test", addedBy: "surfaced", status: "kept",
    }, NOW)).toThrow("--by owner");

    // Drop frees a slot.
    accounts = dropAccountRecord(accounts, "trial_5", NOW).accounts;
    expect(accounts.find(a => a.handle === "trial_5")?.status).toBe("dropped");
    accounts = addAccountRecord(accounts, configHandles, {
      handle: "trial_6", side: "mixed", why: "Replacement", addedBy: "owner",
    }, NOW).accounts;
    expect(accounts.filter(a => a.status === "trial")).toHaveLength(5);

    writeGrokAccounts(root, accounts);
    expect(mode(grokAccountsFile(root))).toBe(0o600);
    expect(readGrokAccounts(root)).toHaveLength(7);

    expect(ownStatusLink("Alpha_Desk", "https://twitter.com/alpha_desk/status/55?s=1")).toBe("https://x.com/alpha_desk/status/55");
    expect(ownStatusLink("alpha_desk", "https://x.com/other_user/status/55")).toBeUndefined();
    expect(ownStatusLink("alpha_desk", "https://x.com/i/status/55")).toBeUndefined();
  });

  test("effective followed merges config + kept - muted; former fund-flow accounts have no exception", () => {
    const configHandles = ["FarsideUK", "alpha_desk", "beta_wire", "gamma_news"];
    const baseAccounts: GrokAccountRecord[] = [
      { handle: "ALPHA_DESK", side: "with", why: "already in config", sample: [], addedBy: "owner", startedAt: DAYS_AGO(30), reviewAt: DAYS_AGO(2), status: "kept" },
      { handle: "delta_kept", side: "against", why: "new keep", sample: [], addedBy: "discovery", startedAt: DAYS_AGO(30), reviewAt: DAYS_AGO(2), status: "kept" },
    ];
    expect(effectiveFollowedHandles(configHandles, baseAccounts)).toEqual(["FarsideUK", "alpha_desk", "beta_wire", "gamma_news", "delta_kept"]);

    // The former fund-flow account has no facts or items and competes under the same cap.
    // A noSave run giving gamma_news 5 facts must be skipped by the cap's fact counts!
    const runs = [
      runRec({
        items: [
          item("alpha_desk", "1", { kind: "fact" }),
          item("alpha_desk", "2", { kind: "fact" }),
          item("beta_wire", "3", { kind: "opinion" }),
          item("beta_wire", "4", { kind: "opinion" }),
          item("beta_wire", "5", { kind: "opinion" }),
          item("gamma_news", "6", { kind: "opinion" }),
        ],
      }),
      runRec({
        noSave: true,
        items: [1, 2, 3, 4, 5].map(n => item("gamma_news", `90${n}`, { kind: "fact" })),
      }),
    ];
    const capped = applyFollowedCap(baseAccounts, configHandles, runs, 4, ["delta_kept"], NOW, "Europe/Berlin");
    expect(capped.muted).toEqual(["FarsideUK"]);
    expect(capped.accounts.find(a => a.handle.toLowerCase() === "farsideuk")).toMatchObject({
      status: "muted",
      addedBy: "config",
      why: "followed list; muted by the cap on 2026-12-16",
    });
    expect(effectiveFollowedHandles(configHandles, capped.accounts)).toEqual(["alpha_desk", "beta_wire", "gamma_news", "delta_kept"]);
  });

  test("contrarian handles do not count toward maxFollowed and are never muted by applyFollowedCap or reviewTrialAccounts", () => {
    const configHandles = ["FarsideUK", "alpha_desk", "beta_wire", "retail_fade"];
    const runs = [
      runRec({
        items: [
          item("alpha_desk", "1", { kind: "fact" }),
          item("alpha_desk", "2", { kind: "fact" }),
          item("beta_wire", "3", { kind: "fact" }),
        ],
      }),
    ];
    // 3 normal followed + 1 contrarian = 4 total, maxFollowed = 3 -> contrarian does not count, so nothing is muted.
    const withinCap = applyFollowedCap([], configHandles, runs, 3, [], NOW, "Europe/Berlin", ["retail_fade"]);
    expect(withinCap.muted).toEqual([]);

    // A newly kept trial pushes normal followed above the cap; the weakest normal handle is muted.
    const startedAt = DAYS_AGO(35);
    const reviewAt = DAYS_AGO(2);
    const trialAccounts: GrokAccountRecord[] = [
      { handle: "claim_keep", side: "against", why: "w", sample: [], addedBy: "discovery", startedAt, reviewAt, status: "trial" },
    ];
    const claimRows: TrialClaimRow[] = [
      { voice: "x-claim_keep", published: DAYS_AGO(10), claims: [{ newToDesk: true, evidence: "Cited 10-Q note." }] },
    ];
    const reviewed = reviewTrialAccounts({
      accounts: trialAccounts,
      configHandles,
      runs,
      claimRows,
      maxFollowed: 3,
      contrarianHandles: ["@RETAIL_FADE"],
      now: NOW,
      timeZone: "Europe/Berlin",
    });
    expect(reviewed.decisions.map(d => [d.handle, d.outcome])).toEqual([["claim_keep", "kept"]]);
    expect(reviewed.muted).toEqual(["FarsideUK"]);
    const pinned = reviewTrialAccounts({
      accounts: trialAccounts, configHandles, runs, claimRows, maxFollowed: 3,
      pinnedHandles: ["@FARSIDEUK", "unfollowed"], contrarianHandles: ["retail_fade"], now: NOW, timeZone: "Europe/Berlin",
    });
    expect(pinned.muted).toEqual(["beta_wire"]);
    expect(effectiveFollowedHandles(configHandles, pinned.accounts)).toEqual(["FarsideUK", "alpha_desk", "retail_fade", "claim_keep"]);
    expect(reviewed.accounts.find(a => a.handle === "retail_fade")).toBeUndefined();
    expect(effectiveFollowedHandles(configHandles, reviewed.accounts)).toEqual(["alpha_desk", "beta_wire", "retail_fade", "claim_keep"]);
  });

  test("store transitions: drop refuses muted/dropped, add refuses muted and <180d dropped unless owner, owner keeps one-level previous", () => {
    const root = temp();
    const configHandles = ["alpha_desk", "gamma_news"];
    const oldVerdict = {
      decidedAt: DAYS_AGO(30), outcome: "dropped" as const, newToDeskClaims: 0,
      gradedCalls5d: 5, rightCalls5d: 2, hitRate5dPct: 40, reason: "2/5 calls right",
    };
    const initial: GrokAccountRecord[] = [
      { handle: "gamma_news", side: "mixed", why: "followed list; muted by the cap on 2026-11-16", sample: [], addedBy: "config",
        startedAt: DAYS_AGO(30), reviewAt: DAYS_AGO(30), status: "muted", mutedAt: DAYS_AGO(30) },
      { handle: "dropped_recent", side: "against", why: "trial bear", sample: [], addedBy: "discovery",
        startedAt: DAYS_AGO(58), reviewAt: DAYS_AGO(30), status: "dropped", droppedAt: DAYS_AGO(30), verdict: oldVerdict },
      { handle: "dropped_old", side: "with", why: "old bear", sample: [], addedBy: "discovery",
        startedAt: DAYS_AGO(220), reviewAt: DAYS_AGO(192), status: "dropped", droppedAt: DAYS_AGO(192) },
    ];

    // drop refuses muted and already-dropped without changing droppedAt.
    expect(() => dropAccountRecord(initial, "gamma_news", NOW)).toThrow("muted by the cap; already out of the reads");
    expect(() => dropAccountRecord(initial, "dropped_recent", NOW)).toThrow("already dropped");
    expect(initial.find(a => a.handle === "dropped_recent")?.droppedAt).toBe(DAYS_AGO(30));

    // add refuses muted and <180d dropped unless --by owner; >180d dropped is allowed for surfaced.
    expect(() => addAccountRecord(initial, configHandles, {
      handle: "gamma_news", side: "against", why: "Try again", addedBy: "surfaced",
    }, NOW)).toThrow("muted by the cap");
    expect(() => addAccountRecord(initial, configHandles, {
      handle: "dropped_recent", side: "against", why: "Try again", addedBy: "surfaced",
    }, NOW)).toThrow("dropped within the last 180 days");
    const afterOld = addAccountRecord(initial, configHandles, {
      handle: "dropped_old", side: "with", why: "Past cooldown", addedBy: "surfaced",
    }, NOW).accounts;
    expect(afterOld.find(a => a.handle === "dropped_old")?.status).toBe("trial");

    // Owner re-adding muted config handle as trial keeps previous (one level) and keeps it out of effectiveFollowedHandles.
    const ownerReaddMuted = addAccountRecord(afterOld, configHandles, {
      handle: "gamma_news", side: "against", why: "Owner wants a fresh trial", addedBy: "owner",
    }, NOW);
    expect(ownerReaddMuted.record.status).toBe("trial");
    expect(ownerReaddMuted.record.previous).toEqual({
      status: "muted", startedAt: DAYS_AGO(30), reviewAt: DAYS_AGO(30), mutedAt: DAYS_AGO(30),
    });
    expect(effectiveFollowedHandles(configHandles, ownerReaddMuted.accounts)).toEqual(["alpha_desk"]);

    // Owner re-adding <180d dropped handle keeps status, dates and verdict under previous.
    const ownerReaddDropped = addAccountRecord(ownerReaddMuted.accounts, configHandles, {
      handle: "dropped_recent", side: "against", why: "New catalyst", addedBy: "owner",
    }, NOW);
    expect(ownerReaddDropped.record.status).toBe("trial");
    expect(ownerReaddDropped.record.previous).toEqual({
      status: "dropped", startedAt: DAYS_AGO(58), reviewAt: DAYS_AGO(30), droppedAt: DAYS_AGO(30), verdict: oldVerdict,
    });

    // Dropping and owner re-adding a second time keeps only one level under previous (no previous.previous).
    const droppedAgain = dropAccountRecord(ownerReaddDropped.accounts, "dropped_recent", NOW + 864e5).accounts;
    const ownerThird = addAccountRecord(droppedAgain, configHandles, {
      handle: "dropped_recent", side: "mixed", why: "Third try", addedBy: "owner",
    }, NOW + 2 * 864e5);
    expect(ownerThird.record.previous).toEqual({
      status: "dropped",
      startedAt: new Date(NOW).toISOString(),
      reviewAt: new Date(NOW + 28 * 864e5).toISOString(),
      droppedAt: new Date(NOW + 864e5).toISOString(),
    });
    expect("previous" in ownerThird.record.previous!).toBe(false);

    // Round-trip through accounts.json validates previous and addedBy: "config"; corrupt JSON names the file.
    writeGrokAccounts(root, ownerThird.accounts);
    expect(readGrokAccounts(root).find(a => a.handle === "dropped_recent")?.previous).toEqual(ownerThird.record.previous);
    writeFileSync(grokAccountsFile(root), "{corrupt", { mode: 0o600 });
    expect(() => readGrokAccounts(root)).toThrow(grokAccountsFile(root));
  });

  test("candidates rank last-28-day surfaced handles by fact count and exclude followed, trial, muted, noSave and dropped-180d", () => {
    const configHandles = ["followed_a"];
    const accounts: GrokAccountRecord[] = [
      { handle: "on_trial", side: "against", why: "t", sample: [], addedBy: "discovery", startedAt: DAYS_AGO(10), reviewAt: DAYS_AGO(-18), status: "trial" },
      { handle: "muted_one", side: "mixed", why: "followed list; muted by the cap on 2026-12-01", sample: [], addedBy: "config", startedAt: DAYS_AGO(15), reviewAt: DAYS_AGO(15), status: "muted", mutedAt: DAYS_AGO(15) },
      { handle: "dropped_recent", side: "with", why: "d", sample: [], addedBy: "discovery", startedAt: DAYS_AGO(60), reviewAt: DAYS_AGO(32), status: "dropped", droppedAt: DAYS_AGO(30) },
      { handle: "dropped_old", side: "with", why: "d", sample: [], addedBy: "discovery", startedAt: DAYS_AGO(240), reviewAt: DAYS_AGO(212), status: "dropped", droppedAt: DAYS_AGO(200) },
    ];
    const s = (handle: string, id: string, kind: "fact" | "opinion", daysAgo = 1) => ({
      handle, link: `https://x.com/${handle}/status/${id}`, kind, postedAt: DAYS_AGO(daysAgo),
    });
    const runs = [
      runRec({ startedAt: DAYS_AGO(40), surfaced: [s("stale_one", "1", "fact", 40)] }),
      runRec({ startedAt: DAYS_AGO(1), noSave: true, surfaced: [s("nosave_one", "99", "fact", 1)] }),
      runRec({
        startedAt: DAYS_AGO(2),
        surfaced: [
          s("followed_a", "10", "fact"),
          s("on_trial", "11", "fact"),
          s("muted_one", "14", "fact"),
          s("dropped_recent", "12", "fact"),
          s("dropped_old", "13", "fact"),
          s("top_one", "20", "fact", 3),
          s("top_one", "21", "fact", 2),
          s("top_one", "22", "fact", 1),
          s("top_one", "23", "fact", 0),
          s("runner_up", "30", "fact", 2),
          s("runner_up", "31", "opinion", 1),
          s("opinion_only", "40", "opinion", 1),
        ],
      }),
    ];
    const top = surfacedCandidates(runs, configHandles, accounts, NOW, 5);
    expect(top.map(c => [c.handle, c.factCount, c.sample.length])).toEqual([
      ["top_one", 4, 3],
      ["runner_up", 1, 2],
      ["dropped_old", 1, 1],
    ]);
  });
});

describe("trial batch in reads and note", () => {
  const settings: GrokXSettings = {
    model: "grok-4.7", timeoutMs: 180_000, runMs: 900_000, handles: ["alpha_desk"], batchSize: 7, sweepStopPct: 70, sweepGroupSize: 6, maxFollowed: 30,
  };
  const out = (answer: unknown): GrokRun => ({
    exit: 0, stdout: JSON.stringify({ text: JSON.stringify(answer), usage: { total_tokens: 100 }, total_cost_usd: 0.01 }), stderr: "", timedOut: false, seconds: 1,
  });

  test("trial handles run in their own batch with calls validated, marked trial:true, and shown under Trial accounts with side", async () => {
    const tmpDir = temp();
    const calls: string[] = [];
    const run = async (_bin: string, args: string[]): Promise<GrokRun> => {
      const name = args[1]!.split("/").at(-1)!.replace(/^prompt-/, "").replace(/-\d+-\d+-\d+\.txt$/, "");
      calls.push(name);
      if (name === "accounts-1") {
        return out({ items: [{ handle: "alpha_desk", postedAt: DAYS_AGO(0.1), link: "https://x.com/alpha_desk/status/10", quote: "Followed news", tickers: ["ZZQ"], kind: "fact" }] });
      }
      if (name === "trial") {
        return out({
          items: [
            { handle: "alpha_desk", postedAt: DAYS_AGO(0.1), link: "https://x.com/alpha_desk/status/10", quote: "Followed news", tickers: ["ZZQ"], kind: "fact", calls: [] },
            { handle: "trial_bear", postedAt: DAYS_AGO(0.2), link: "https://x.com/trial_bear/status/20", quote: "Short ZZQ on margins", tickers: ["ZZQ"], kind: "opinion",
              calls: [{ ticker: "$zzq", direction: "short", conditional: false }] },
          ],
        });
      }
      return out({ items: [] });
    };

    const prompt = grokXPrompt({ now: NOW, hours: 12, task: { kind: "trial", handles: ["alpha_desk", "trial_bear"] } });
    expect(prompt).toContain(`"calls"`);
    expect(prompt).toContain("directional market calls");

    const r = await readX({
      bin: "grok", settings, tmpDir, now: NOW, hours: 12, tickers: ["ZZQ"], touchTickers: ["ZZQ"],
      reported: new Set(), trialHandles: ["trial_bear"], canary: "alpha_desk", start: NOW, run: run as never, clock: () => NOW,
    });
    expect(calls).toEqual(["accounts-1", "trial", "topics"]);
    expect(r.batches.find(b => b.name === "trial")).toMatchObject({ canary: "alpha_desk", canaryFound: true, items: 1 });
    const trialItem = r.items.find(i => i.handle === "trial_bear")!;
    expect(trialItem).toMatchObject({ trial: true, calls: [{ ticker: "ZZQ", direction: "short", conditional: false }] });
    expect(r.surfaced).toEqual([]);

    const note = grokXNote({ items: r.items, farside: [], afterClose: [], trialSides: { trial_bear: "against" }, now: NOW, timeZone: "Europe/Berlin" })!;
    expect(note.body).toContain("Touching your holdings:");
    expect(note.body).toContain("Trial accounts:");
    expect(note.body).toContain("@trial_bear (against):");
    expect(note.body.indexOf("Touching your holdings:")).toBeLessThan(note.body.indexOf("Trial accounts:"));
  });
});

describe("in-memory call scoring and 28-day review", () => {
  // Build 40 weekdays of synthetic bars for SPY and 6 tickers.
  const days: string[] = [];
  for (let t = Date.parse("2026-10-05T00:00:00Z"); days.length < 40; t += 864e5) {
    if (![0, 6].includes(new Date(t).getUTCDay())) days.push(new Date(t).toISOString().slice(0, 10));
  }
  const makeBars = (fn: (i: number) => number): Bar[] => days.map((date, i) => ({ date, close: fn(i), complete: true }));
  const barReader = (sym: string): Bar[] => {
    if (sym === "SPY") return makeBars(() => 100);
    if (sym.startsWith("WIN")) return makeBars(i => 100 + i * 2);
    if (sym.startsWith("LOS")) return makeBars(i => 100 - i * 2);
    return makeBars(() => 100);
  };
  const reviewNow = Date.parse(`${days[35]}T22:00:00Z`);
  const startedAt = `${days[1]}T06:00:00.000Z`;
  const reviewAt = `${days[25]}T06:00:00.000Z`;

  test("keeps on >=1 newToDesk claim with evidence or >=5 graded 5d calls >50% right; drops otherwise; never saves source-direction.json", () => {
    const root = temp();
    const accounts: GrokAccountRecord[] = [
      { handle: "claim_keep", side: "against", why: "w", sample: [], addedBy: "discovery", startedAt, reviewAt, status: "trial" },
      { handle: "call_keep", side: "with", why: "w", sample: [], addedBy: "discovery", startedAt, reviewAt, status: "trial" },
      { handle: "empty_ev_drop", side: "against", why: "w", sample: [], addedBy: "discovery", startedAt, reviewAt, status: "trial" },
      { handle: "weak_calls_drop", side: "with", why: "w", sample: [], addedBy: "discovery", startedAt, reviewAt, status: "trial" },
      { handle: "too_young", side: "mixed", why: "w", sample: [], addedBy: "discovery", startedAt: `${days[30]}T06:00:00.000Z`, reviewAt: new Date(reviewNow + 10 * 864e5).toISOString(), status: "trial" },
    ];
    const callPost = (handle: string, id: string, ticker: string, direction: "long" | "short", conditional = false): GrokItem => ({
      handle, postedAt: `${days[5]}T12:00:00.000Z`, link: `https://x.com/${handle}/status/${id}`, statusId: id,
      quote: `${direction} ${ticker}`, tickers: [ticker], kind: "opinion", touches: [], trial: true,
      calls: [{ ticker, direction, conditional }],
    });
    const runs = [runRec({
      startedAt: `${days[5]}T15:00:00.000Z`,
      items: [
        // call_keep: 3 right + 2 wrong = 60% over 5 graded calls -> KEEP
        callPost("call_keep", "1", "WIN1", "long"),
        callPost("call_keep", "2", "WIN2", "long"),
        callPost("call_keep", "3", "LOS1", "short"),
        callPost("call_keep", "4", "LOS2", "long"),
        callPost("call_keep", "5", "WIN3", "short"),
        // weak_calls_drop: 2 right + 3 wrong = 40% over 5 graded calls -> DROP
        callPost("weak_calls_drop", "6", "WIN1", "long"),
        callPost("weak_calls_drop", "7", "WIN2", "long"),
        callPost("weak_calls_drop", "8", "LOS1", "long"),
        callPost("weak_calls_drop", "9", "LOS2", "long"),
        callPost("weak_calls_drop", "10", "LOS3", "long"),
        // conditional call is not graded
        callPost("weak_calls_drop", "11", "WIN3", "long", true),
      ],
    })];
    const claimRows: TrialClaimRow[] = [
      { voice: "x-claim_keep", published: `${days[10]}T12:00:00.000Z`, claims: [{ newToDesk: true, evidence: "Cited filing note 12." }] },
      { voice: "x-empty_ev_drop", published: `${days[10]}T12:00:00.000Z`, claims: [{ newToDesk: true, evidence: "   " }] },
    ];

    expect(scoreTrialCalls5d("call_keep", runs, startedAt, barReader, new Date(reviewNow).toISOString())).toEqual({
      gradedCalls5d: 5, rightCalls5d: 3, hitRate5dPct: 60,
    });

    const res = reviewTrialAccounts({
      accounts, configHandles: ["FarsideUK", "weak_followed"], runs, claimRows, maxFollowed: 3, readBars: barReader, now: reviewNow,
    });
    expect(res.decisions.map(d => [d.handle, d.outcome])).toEqual([
      ["claim_keep", "kept"],
      ["call_keep", "kept"],
      ["empty_ev_drop", "dropped"],
      ["weak_calls_drop", "dropped"],
    ]);
    // Both configured handles have no evidence; the name tie-break applies, with new keeps protected.
    expect(res.muted).toEqual(["FarsideUK"]);
    expect(res.accounts.find(a => a.handle === "too_young")?.status).toBe("trial");
    expect(res.accounts.find(a => a.handle === "call_keep")?.verdict).toMatchObject({ gradedCalls5d: 5, rightCalls5d: 3, hitRate5dPct: 60 });
    // Never creates source-direction.json!
    expect(existsSync(join(root, "source-direction.json"))).toBe(false);
  });
});

describe("scripts/grok-x-accounts.ts CLI", () => {
  test("list, add, drop, candidates and review --dry-run work end to end without modifying desk.config.json", () => {
    const base = temp(), data = join(base, "data");
    mkdirSync(data);
    const cfgBody = JSON.stringify({ grokX: { enabled: true, handles: ["alpha_desk", "beta_wire"], maxFollowed: 3 } });
    writeFileSync(join(data, "desk.config.json"), cfgBody, { mode: 0o600 });
    ensureGrokXStore(data);
    writeGrokXRun(data, runRec({
      startedAt: new Date(Date.now() - 3600e3).toISOString(),
      surfaced: [{ handle: "fresh_wire", link: "https://x.com/fresh_wire/status/777", kind: "fact", postedAt: new Date(Date.now() - 3600e3).toISOString() }],
    }));

    const cli = (args: string[]) => Bun.spawnSync([process.execPath, "scripts/grok-x-accounts.ts", ...args], {
      cwd: repo, env: { TMPDIR: process.env.TMPDIR!, PATH: process.env.PATH!, HOME: base, DESK_DATA_DIR: data },
    });

    expect(cli(["candidates"]).stdout.toString()).toContain("@fresh_wire: 1 fact post");
    const add = cli(["add", "fresh_wire", "--side", "against", "--why", "First with data", "--by", "surfaced", "--sample", "https://x.com/fresh_wire/status/777"]);
    expect(add.exitCode).toBe(0);
    expect(mode(grokAccountsFile(data))).toBe(0o600);
    expect(cli(["list"]).stdout.toString()).toContain("@fresh_wire [trial]");
    expect(cli(["review", "--dry-run"]).stdout.toString()).toContain("no trial accounts due");
    expect(cli(["drop", "fresh_wire"]).exitCode).toBe(0);
    expect(cli(["list"]).stdout.toString()).toContain("@fresh_wire [dropped]");
    // Dropping again is refused.
    expect(cli(["drop", "fresh_wire"]).exitCode).toBe(1);

    // Dropping a kept handle that is also in desk.config.json prints that it stays followed until removed from private config.
    expect(cli(["add", "alpha_desk", "--side", "against", "--why", "Kept handle", "--by", "owner", "--status", "kept"]).exitCode).toBe(0);
    const dropConfig = cli(["drop", "alpha_desk"]);
    expect(dropConfig.exitCode).toBe(0);
    expect(dropConfig.stdout.toString()).toContain("stays followed until it is removed from the private config");

    // add while a read holds run.lock fails without modifying accounts.json.
    const beforeLock = readFileSync(grokAccountsFile(data), "utf8");
    writeFileSync(join(data, "grok-x", "run.lock"), `${process.pid}\n`, { mode: 0o600 });
    const lockedAdd = cli(["add", "blocked_one", "--side", "against", "--why", "While locked", "--by", "owner"]);
    expect(lockedAdd.exitCode).toBe(1);
    expect(lockedAdd.stderr.toString()).toContain("lock is busy");
    expect(readFileSync(grokAccountsFile(data), "utf8")).toBe(beforeLock);
    rmSync(join(data, "grok-x", "run.lock"));

    expect(readFileSync(join(data, "desk.config.json"), "utf8")).toBe(cfgBody);
  });

  test("list and review exempt configured contrarian handles from maxFollowed", () => {
    const base = temp(), data = join(base, "data");
    mkdirSync(data);
    writeFileSync(join(data, "desk.config.json"), JSON.stringify({
      grokX: { enabled: true, handles: ["alpha_desk", "beta_wire", "retail_fade"], contrarian: ["retail_fade"], maxFollowed: 2 },
    }), { mode: 0o600 });
    ensureGrokXStore(data);
    writeGrokXRun(data, runRec({
      startedAt: new Date(Date.now() - 3600e3).toISOString(),
      items: [item("alpha_desk", "1", { kind: "fact" }), item("alpha_desk", "2", { kind: "fact" })],
    }));
    writeGrokAccounts(data, [{
      handle: "claim_keep", side: "against", why: "w", sample: [], addedBy: "discovery",
      startedAt: new Date(Date.now() - 35 * 864e5).toISOString(),
      reviewAt: new Date(Date.now() - 2 * 864e5).toISOString(),
      status: "trial",
    }]);
    mkdirSync(join(data, "voices"), { recursive: true, mode: 0o700 });
    writeFileSync(join(data, "voices", "claims.jsonl"), JSON.stringify({
      voice: "x-claim_keep", published: new Date(Date.now() - 5 * 864e5).toISOString(),
      claims: [{ newToDesk: true, evidence: "Cited filing." }],
    }) + "\n", { mode: 0o600 });

    const cli = (args: string[]) => Bun.spawnSync([process.execPath, "scripts/grok-x-accounts.ts", ...args], {
      cwd: repo, env: { TMPDIR: process.env.TMPDIR!, PATH: process.env.PATH!, HOME: base, DESK_DATA_DIR: data },
    });

    expect(cli(["list"]).stdout.toString()).toContain("2/2 followed (+1 contrarian)");
    const rev = cli(["review", "--dry-run"]);
    expect(rev.exitCode).toBe(0);
    expect(rev.stdout.toString()).toContain("Muted by cap (2): @beta_wire.");
    expect(rev.stdout.toString()).not.toContain("@retail_fade");
  });
});

test("counted pins bound simultaneous keeps, a full list defers them and a repeated review stays bounded", () => {
  const handles = ["trial_new", "trial_two"];
  const accounts: GrokAccountRecord[] = handles.map(handle => ({
    handle, side: "against", why: "test", sample: [], addedBy: "discovery", startedAt: DAYS_AGO(35), reviewAt: DAYS_AGO(2), status: "trial",
  }));
  const common = { configHandles: ["Ordinary", "other", "fade"], pinnedHandles: ["@ordinary", "neverFollowed"],
    contrarianHandles: ["@FADE"], now: NOW, timeZone: "UTC", runs: [], readBars: () => [],
    claimRows: handles.map(h => ({ voice: "x-" + h, published: DAYS_AGO(10), claims: [{ newToDesk: true, evidence: "filing" }] })) };
  const reviewed = reviewTrialAccounts({ ...common, accounts, maxFollowed: 2 });
  expect(reviewed.muted).toEqual(["other"]);
  expect(reviewed.decisions.map(d => d.handle)).toEqual(["trial_new"]);
  expect(reviewed.capacityIssue).toContain("@trial_two");
  expect(effectiveFollowedHandles(common.configHandles, reviewed.accounts)).toEqual(["Ordinary", "fade", "trial_new"]);
  const full = { ...common, configHandles: ["Ordinary", "fade"], maxFollowed: 1 };
  const first = reviewTrialAccounts({ ...full, accounts });
  const again = reviewTrialAccounts({ ...full, accounts: first.accounts });
  expect(first).toEqual(again);
  expect(first.accounts).toEqual(accounts);
  expect(first.decisions).toEqual([]);
  expect(first.muted).toEqual([]);
  expect(first.capacityIssue).toContain("@trial_new");
  const impossible = reviewTrialAccounts({ ...common, accounts: [], maxFollowed: 1 });
  expect(impossible.capacityIssue).toContain("2 counted follows");
  expect(impossible.muted).toEqual([]);
});
