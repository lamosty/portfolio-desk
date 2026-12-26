import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { ensureGrokXStore, extractFirstFacts, reportedLinks, writeGrokXRun, type GrokItem, type GrokRunRecord } from "../src/data/grok-x";
import { flaggedFirstFactLinks, formatValueReport, grokXValueFile, markFirstFact, readValueMarks } from "../src/data/grok-x-value";
import type { GrokUsageEntry } from "../src/data/grok-usage";

const repo = resolve(import.meta.dir, "..");
const dirs: string[] = [];
const temp = () => { const d = mkdtempSync(join(tmpdir(), "desk-grok-value-")); dirs.push(d); return d; };
const mode = (file: string) => statSync(file).mode & 0o777;
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

const item = (over: Partial<GrokItem> = {}): GrokItem => ({
  handle: "alpha_desk", postedAt: "2026-12-15T05:00:00.000Z", link: "https://x.com/alpha_desk/status/1001",
  statusId: "1001", quote: "Q4 revenue beat by 6%", tickers: ["ZZQ"], kind: "fact", touches: ["ZZQ"], ...over,
});
const record = (over: Partial<GrokRunRecord> = {}): GrokRunRecord => ({
  version: 1, type: "morning", startedAt: "2026-12-15T05:40:00.000Z", finishedAt: "2026-12-15T05:45:00.000Z",
  seconds: 300, model: "grok-4.7", exit: 0, usage: { usage: { total_tokens: 1500 }, total_cost_usd: 0.45 },
  lookbackHours: 12, handleCount: 4, tickerCount: 2, flags: { farside: true, afterClose: false },
  items: [], dropped: { invalid: 0, notStatusLink: 0, alreadyGiven: 0, duplicate: 0, outsideWindow: 0, farsideInvalid: 0 },
  farside: [], ...over,
});

describe("firstFacts and value marks", () => {
  test("extractFirstFacts keeps only new fact items touching a holding", () => {
    const prior = reportedLinks([record({ items: [item({ statusId: "900", link: "https://x.com/alpha_desk/status/900" })] })]);
    const facts = extractFirstFacts([
      item({ statusId: "900", link: "https://x.com/alpha_desk/status/900" }),
      item({ statusId: "1001", link: "https://x.com/alpha_desk/status/1001", kind: "fact", touches: ["ZZQ"] }),
      item({ statusId: "1002", link: "https://x.com/beta_wire/status/1002", kind: "opinion", touches: ["ZZQ"] }),
      item({ statusId: "1003", link: "https://x.com/gamma_news/status/1003", kind: "fact", touches: [] }),
    ], prior);
    expect(facts).toEqual([
      { link: "https://x.com/alpha_desk/status/1001", handle: "alpha_desk", tickers: ["ZZQ"], postedAt: "2026-12-15T05:00:00.000Z" },
    ]);
  });

  test("markFirstFact appends mode 600 marks, refuses unflagged, noSave-only and duplicate links", () => {
    const root = temp();
    ensureGrokXStore(root);
    writeGrokXRun(root, record({
      firstFacts: [{ link: "https://x.com/alpha_desk/status/1001", handle: "alpha_desk", tickers: ["ZZQ"], postedAt: "2026-12-15T05:00:00.000Z" }],
    }));
    writeGrokXRun(root, record({
      startedAt: "2026-12-15T06:00:00.000Z",
      noSave: true,
      firstFacts: [{ link: "https://x.com/beta_wire/status/7777", handle: "beta_wire", tickers: ["ZZQ"], postedAt: "2026-12-15T05:30:00.000Z" }],
    }));

    expect(() => markFirstFact(root, {
      link: "https://x.com/alpha_desk/status/9999", effect: "changed", why: "Unflagged post", by: "Test / model",
    })).toThrow("not flagged");
    expect(() => markFirstFact(root, {
      link: "https://x.com/beta_wire/status/7777", effect: "changed", why: "Test-only run", by: "Test / model",
    })).toThrow("not flagged");
    expect(existsSync(grokXValueFile(root))).toBe(false);

    const saved = markFirstFact(root, {
      link: "https://twitter.com/alpha_desk/status/1001?s=20",
      effect: "confirmed",
      why: "Confirmed contract timing before the morning read.",
      by: "Test / model-1",
    }, Date.parse("2026-12-15T06:10:00Z"));
    expect(saved).toEqual({
      at: "2026-12-15T06:10:00.000Z",
      link: "https://x.com/alpha_desk/status/1001",
      effect: "confirmed",
      why: "Confirmed contract timing before the morning read.",
      by: "Test / model-1",
    });
    expect(mode(grokXValueFile(root))).toBe(0o600);
    expect(readValueMarks(root)).toEqual([saved]);

    // Refuses a second mark on the same link (including host/query variants).
    expect(() => markFirstFact(root, {
      link: "https://x.com/alpha_desk/status/1001",
      effect: "changed",
      why: "Second mark attempt.",
      by: "Test / model-2",
    }, Date.parse("2026-12-15T07:00:00Z"))).toThrow("already marked");
    expect(readValueMarks(root)).toEqual([saved]);

    expect(flaggedFirstFactLinks([
      record({ firstFacts: [{ link: "https://x.com/alpha_desk/status/1001", handle: "alpha_desk", tickers: ["ZZQ"], postedAt: "2026-12-15T05:00:00.000Z" }] }),
      record({ noSave: true, firstFacts: [{ link: "https://x.com/beta_wire/status/7777", handle: "beta_wire", tickers: ["ZZQ"], postedAt: "2026-12-15T05:00:00.000Z" }] }),
    ])).toEqual(new Set(["https://x.com/alpha_desk/status/1001"]));
  });

  test("formatValueReport groups by desk time zone, lists --no-save test runs on their own line and keeps their cost in totals", () => {
    const runs = [
      record({
        startedAt: "2026-12-15T05:40:00.000Z",
        usage: { usage: { total_tokens: 1500 }, total_cost_usd: 0.45 },
        firstFacts: [{ link: "https://x.com/alpha_desk/status/1001", handle: "alpha_desk", tickers: ["ZZQ"], postedAt: "2026-12-15T05:00:00.000Z" }],
      }),
      record({
        startedAt: "2026-12-16T06:46:00.000Z",
        noSave: true,
        usage: { usage: { total_tokens: 2000 }, total_cost_usd: 1.50 },
        firstFacts: [{ link: "https://x.com/gamma_news/status/1099", handle: "gamma_news", tickers: ["ZZQ"], postedAt: "2026-12-16T06:00:00.000Z" }],
      }),
      record({
        startedAt: "2026-12-16T14:10:00.000Z",
        usage: { usage: { total_tokens: 2500 }, total_cost_usd: 0.55 },
        firstFacts: [{ link: "https://x.com/beta_wire/status/1002", handle: "beta_wire", tickers: ["YYW"], postedAt: "2026-12-16T13:00:00.000Z" }],
      }),
      // 2026-12-20T23:30:00Z is Sunday in UTC, but Monday 2026-12-21 00:30 in Europe/Berlin -> next week!
      record({
        startedAt: "2026-12-20T23:30:00.000Z",
        usage: { usage: { total_tokens: 1000 }, total_cost_usd: 0.30 },
        firstFacts: [],
      }),
    ];
    const marks = [
      { at: "2026-12-15T07:00:00.000Z", link: "https://x.com/alpha_desk/status/1001", effect: "changed" as const, why: "Trimmed size ahead of guidance.", by: "Test / model" },
    ];
    const usage: GrokUsageEntry[] = [
      { at: "2026-12-15T06:50:00.000Z", plan: "PlanA", weeklyPct: 24, resetsAt: "2026-12-21T21:05:00.000Z" },
      { at: "2026-12-16T15:20:00.000Z", plan: "PlanA", weeklyPct: 32, resetsAt: "2026-12-21T21:05:00.000Z" },
      { at: "2026-12-22T06:50:00.000Z", plan: "PlanA", weeklyPct: 8, resetsAt: "2026-12-28T21:05:00.000Z" },
    ];
    const report = formatValueReport(runs, marks, usage, "2026-12-14", "2026-12-27", "Europe/Berlin");
    expect(report).toBe([
      "Grok X value log 2026-12-14 to 2026-12-27 (Europe/Berlin weeks):",
      "Week 2026-12-14 to 2026-12-20: 2 runs, $2.50, 6000 tokens, latest weekly usage 32% (PlanA), 2 first facts flagged, 1 marked (1 changed, 0 confirmed).",
      "  Test runs (--no-save): 1 run, $1.50, 2000 tokens (cost included in week total).",
      "  - [changed] https://x.com/alpha_desk/status/1001 — Trimmed size ahead of guidance. (Test / model)",
      "Week 2026-12-21 to 2026-12-27: 1 runs, $0.30, 1000 tokens, latest weekly usage 8% (PlanA), 0 first facts flagged, 0 marked (0 changed, 0 confirmed).",
      "Totals: 3 runs, 1 test run, $2.80, 7000 tokens, 2 first facts flagged, 1 marked (1 changed, 0 confirmed).",
    ].join("\n"));
  });
});

describe("scripts/grok-x-value.ts CLI", () => {
  test("marks a flagged link and prints the weekly report", () => {
    const base = temp(), data = join(base, "data"), usageHist = join(base, "history.jsonl");
    mkdirSync(data);
    ensureGrokXStore(data);
    writeGrokXRun(data, record({
      startedAt: "2026-12-15T05:40:00.000Z",
      firstFacts: [{ link: "https://x.com/alpha_desk/status/1001", handle: "alpha_desk", tickers: ["ZZQ"], postedAt: "2026-12-15T05:00:00.000Z" }],
    }));
    writeFileSync(usageHist, JSON.stringify({ at: "2026-12-15T06:50:00.000Z", plan: "PlanA", weeklyPct: 28, resetsAt: "2026-12-21T21:05:00.000Z" }) + "\n", { mode: 0o600 });

    const runCli = (args: string[]) => Bun.spawnSync([process.execPath, "scripts/grok-x-value.ts", ...args], {
      cwd: repo, env: { TMPDIR: process.env.TMPDIR!, PATH: process.env.PATH!, HOME: base, DESK_DATA_DIR: data, GROK_USAGE_HISTORY: usageHist },
    });

    const bad = runCli(["mark", "https://x.com/alpha_desk/status/8888", "--effect", "changed", "--why", "Nope", "--by", "Test"]);
    expect(bad.exitCode).toBe(1);
    expect(bad.stderr.toString()).toContain("not flagged");

    const ok = runCli(["mark", "https://x.com/alpha_desk/status/1001", "--effect", "confirmed", "--why", "Confirmed plant restart.", "--by", "Test / model"]);
    expect(ok.exitCode).toBe(0);
    expect(ok.stdout.toString()).toContain("Marked confirmed: https://x.com/alpha_desk/status/1001");
    expect(mode(grokXValueFile(data))).toBe(0o600);
    expect(readFileSync(grokXValueFile(data), "utf8")).toContain("Confirmed plant restart.");

    const dup = runCli(["mark", "https://x.com/alpha_desk/status/1001", "--effect", "changed", "--why", "Duplicate.", "--by", "Test / model"]);
    expect(dup.exitCode).toBe(1);
    expect(dup.stderr.toString()).toContain("already marked");

    const rep = runCli(["report", "--from", "2026-12-14", "--to", "2026-12-20"]);
    expect(rep.exitCode).toBe(0);
    expect(rep.stdout.toString()).toContain("latest weekly usage 28% (PlanA)");
    expect(rep.stdout.toString()).toContain("1 marked (0 changed, 1 confirmed)");
    expect(rep.stdout.toString()).toContain("Confirmed plant restart.");

    expect(runCli(["badcmd"]).exitCode).toBe(2);
  });
});
