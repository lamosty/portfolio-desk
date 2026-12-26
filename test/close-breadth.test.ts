import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BreadthCloseReading } from "../src/breadth-watch";
import { currentBreadth50d } from "../src/calc/breadth";
import type { Bar } from "../src/data/bars";

async function probe(mode: string) {
  const p = Bun.spawn([process.execPath, "test/fixtures/close-breadth-probe.ts", mode], { cwd: join(import.meta.dir, ".."), stdout: "pipe", stderr: "pipe",
    env: { TMPDIR: process.env.TMPDIR!, DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!, DESK_HTTP_STATE_DIR: process.env.DESK_HTTP_STATE_DIR!, PATH: process.env.PATH!, HOME: process.env.HOME! } });
  const [out, err] = [await new Response(p.stdout).text(), await new Response(p.stderr).text()];
  if (await p.exited) throw new Error(err);
  return JSON.parse(out) as Record<string, any>;
}

test("the close run writes the session bar the sweep's way, counts an older provider row and saves the close reading", async () => {
  const r = await probe("collect");
  expect(r.calls).toEqual([expect.objectContaining({ date: "2026-11-17", credits: 21 })]);
  expect(r.result).toMatchObject({ off: false, session: "2026-11-17", credits: 21, written: 20, older: 1, left: 1 });
  expect(r.result.summary).toContain("1 members returned an older bar; the account may lack same-day data");
  expect(r.s00).toMatchObject({ date: "2026-11-17", close: 101, complete: true, provenance: { source: "marketdata-app", adjustment: "split-adjusted price; dividends unadjusted", currency: "USD" } });
  expect(r.s19.date).toBe("2026-11-16");
  expect(r.saved).toMatchObject({ day: "2026-11-17", reading: 26.316, coverage: { covered: 19, members: 20 }, verdict: "at the 07:00 poll" });
  expect(r.watch.close).toEqual(r.saved); expect(r.watch.status).toBeNull();
  expect(r.sentiment).toEqual({ asOf: "2026-11-17", pct: 26.316 });
  expect(r.paid).toBe(0);
});

test("the next settled sweep confirms the provisional close without a replacement or gap, and an old session is withheld", async () => {
  const r = await probe("sweep");
  expect(r.sweep).toMatchObject({ replacedHistories: 0, rescaledHistories: 0, newGaps: [] });
  for (const row of r.sweep.results) { expect(row).toMatchObject({ status: "updated", added: 1, asOf: "2026-11-18", overlapMaxDifferencePct: 0 }); expect(row.historyReplacement).toBeUndefined(); }
  expect(r.after.map((b: Bar) => [b.date, b.close])).toEqual([["2026-11-17", 101], ["2026-11-18", 100]]);
  expect(r.staleSentiment).toEqual({ asOf: "2026-11-17", pct: null, unknown: "Unknown: the newest breadth close is 2026-11-17, not the latest completed session (2026-11-18); 19 of 20 stocks covered." });
});

test("under 95% coverage the close reading is unknown with its day, coverage, missing share and the overnight sweep", async () => {
  const r = await probe("low");
  expect(r.saved).toMatchObject({ day: "2026-11-17", reading: null, coverage: { covered: 18, members: 20 },
    note: "The 2026-11-17 close covers 18 of 20 stocks (10% missing); the settled sweep finishes overnight." });
  expect(r.sentiment.pct).toBeNull();
  expect(r.sentiment.unknown).toContain("2026-11-17");
});

test("the close collection is off by default and refuses a cap it cannot pay for", async () => {
  const off = await probe("off");
  expect(off.result).toEqual({ off: true, summary: "Close breadth collection is off: breadth.closeCollect.maxCredits is 0." });
  expect(off.calls).toEqual([]); expect(off.saved).toBeNull();
  const cap = await probe("cap");
  expect(cap.error).toBe("Close breadth needs 21 credits for 2026-11-17; the cap is 5, short by 16."); expect(cap.calls).toEqual([]);
  const budget = await probe("budget");
  expect(budget.error).toBe("breadth.closeCollect.maxCredits (50) is above the desk's daily MarketData allowance (40)."); expect(budget.calls).toEqual([]);
});

test("a stored close reading shows until the 07:00 poll evaluates that close, and the watcher line marks it", async () => {
  // The poll's 07:00 window follows the desk's time zone, so the run gets its own data folder and a UTC configuration.
  const root = mkdtempSync(join(tmpdir(), "close-breadth-watch-"));
  try {
    mkdirSync(join(root, "desk"));
    writeFileSync(join(root, "desk/desk.config.json"), JSON.stringify({ timeZone: "UTC" }));
    const close: BreadthCloseReading = { checkedAt: "2026-11-17T22:05:00Z", day: "2026-11-17", reading: null, coverage: { covered: 18, members: 20, fraction: .9 }, verdict: "at the 07:00 poll",
      note: "The 2026-11-17 close covers 18 of 20 stocks (10% missing); the settled sweep finishes overnight." };
    const src = (path: string) => JSON.stringify(join(import.meta.dir, "../src", path));
    const script = `
      import { BREADTH_CLOSE, readBreadthWatch, runBreadthPoll } from ${src("breadth-watch")};
      import { saveLevelJson } from ${src("level-watch")};
      import { composeWatchers } from ${src("web/watchers")};
      import { emptyAgreementsStore, initAgreements } from ${src("agreements")};
      const root = ${JSON.stringify(root)}, close = ${JSON.stringify(close)};
      initAgreements(root, emptyAgreementsStore(), { actor: "test", source: "synthetic fixture", ownerWords: "Synthetic empty store" });
      const dates = Array.from({ length: 50 }, (_, i) => new Date(Date.parse("2026-11-16") - (49 - i) * 864e5).toISOString().slice(0, 10)), members = Array.from({ length: 20 }, (_, i) => "M" + i);
      await runBreadthPoll({ root, now: Date.parse("2026-11-17T07:00:00Z"), signal: new AbortController().signal, send: async () => "accepted",
        source: () => ({ dates, members, readHistories: () => new Map(members.map(s => [s, dates.map(date => ({ date, close: 100 }))])) }) });
      saveLevelJson(root, BREADTH_CLOSE, close);
      const watch = readBreadthWatch(root);
      const context = { levelStatus: { asOf: close.checkedAt, coverage: [] }, levelState: { notices: [] }, refresh: null, check: null, bitcoin: null, readingAt: null, temperature: null };
      const schedule = [{ key: "price-lines", label: "Your price lines and alarms", cadence: "every 5 minutes", timing: { kind: "interval", timeZone: "UTC", days: [1, 2, 3, 4, 5, 6, 7], start: "07:00", end: "23:01", everyMinutes: 5 } }];
      const sources = { schedule, breadth: watch, blackSwan: null, bandStatus: null, xFeed: null, broker: [], builders: null, switch2022: null, notes: [] };
      const row = composeWatchers(sources, context, Date.parse("2026-11-17T22:10:00Z")).rows.find(r => r.key === "breadth-washout").result;
      saveLevelJson(root, BREADTH_CLOSE, { ...close, day: "2026-11-16" });
      console.log(JSON.stringify({ day: watch.status?.day, close: watch.close, row, closeAfterOlderDay: readBreadthWatch(root).close ?? null }));`;
    const p = Bun.spawn([process.execPath, "-e", script], { cwd: join(import.meta.dir, ".."), stdout: "pipe", stderr: "pipe",
      env: { TMPDIR: process.env.TMPDIR!, DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!, DESK_HTTP_STATE_DIR: process.env.DESK_HTTP_STATE_DIR!, PATH: process.env.PATH!, HOME: process.env.HOME!,
        DESK_DATA_DIR: join(root, "desk"), OML_DIR: join(root, "absent") } });
    const [out, err] = [await new Response(p.stdout).text(), await new Response(p.stderr).text()];
    if (await p.exited) throw new Error(err);
    const r = JSON.parse(out);
    expect(r.day).toBe("2026-11-16"); expect(r.close).toEqual(close);
    expect(r.row).toEndWith(" Close reading: The 2026-11-17 close covers 18 of 20 stocks (10% missing); the settled sweep finishes overnight; verdict at the 07:00 poll.");
    expect(r.closeAfterOlderDay).toBeNull();
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("a 50-day percentage is stated only for the latest completed session at full coverage", () => {
  expect(currentBreadth50d("2026-11-17", 36.5, 1157, 1217, "2026-11-17")).toMatchObject({ pctAbove50d: 36.5, covered: 1157, members: 1217 });
  expect(currentBreadth50d("2026-11-16", 40.5, 1205, 1217, "2026-11-17")).toMatchObject({ pctAbove50d: null,
    unknown: "Unknown: the newest breadth close is 2026-11-16, not the latest completed session (2026-11-17); 1205 of 1217 stocks covered." });
  expect(currentBreadth50d("2026-11-16", 40.5, 134, 1217, "2026-11-16")).toMatchObject({ pctAbove50d: null,
    unknown: "Unknown: 134 of 1217 stocks covered at the 2026-11-16 close; at least 95% is required." });
});
