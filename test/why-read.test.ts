import { expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { config } from "../src/config";
import { LEADERS_DISCLAIMER, readLeadersView, type LeadersFlag, type LeadersSession, type LeadersView } from "../src/leaders";
import { compactLeaders, completeWhyReads, leadersHeadline, dueWhyReadWatches, expireWhyReads, nextMorning, selectWhyReads, whyReadStage, whyReadTitle, type WhyReadContext } from "../src/why-read";

const DATE = "2026-01-05", NOW = "2026-01-06T08:00:00Z";
function flag(key: string, extra: Partial<LeadersFlag> = {}): LeadersFlag {
  return { id: `${DATE}:stock:${key}:leader`, key, name: key, symbol: key, kind: "stock", held: false,
    watchlist: false, universe: true, metrics: { percentile60d: 92, excessQqq60d: 12, groupExcess60d: 4 },
    sessionDate: DATE, flag: "leader", direction: "buy", isNew: true, since: DATE, whyRead: { status: "pending" }, ...extra };
}
function view(flags: LeadersFlag[]): LeadersView {
  return { asOf: DATE, sessions: [DATE], flags, groups: [], indexes: [], crossAssets: [], disclaimer: LEADERS_DISCLAIMER };
}
const verdicts = (context: WhyReadContext, reason = "none", business?: string) => "WHY_READ_VERDICTS: " + JSON.stringify(context.rows.map(r => ({ key: r.key, kind: r.kind, direction: r.direction, reason, ...(business ? { business } : {}) })));
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "desk-why-read-"));
  mkdirSync(join(root, "leaders"), { mode: 0o700 }); mkdirSync(join(root, "notes"));
  return { root, state: () => JSON.parse(readFileSync(join(root, "leaders/why-read-state.json"), "utf8")), clean: () => rmSync(root, { recursive: true, force: true }) };
}
function store(root: string, flags: LeadersFlag[], date = DATE) {
  const session: LeadersSession = { version: 1, asOf: date, observedAt: NOW, membershipBasis: "Synthetic current members restated.",
    rows: flags.map(({ id, sessionDate, whyRead, flag, direction, isNew, since, ...row }) => ({ ...row, flags: [{ flag, direction, isNew, since }] })) };
  writeFileSync(join(root, "leaders", `${date}.json`), JSON.stringify(session), { mode: 0o600 });
}

test("the eight-row gate prioritizes held sell/buy, Favorites, groups, other assets, then universe strength", () => {
  const flags = [flag("FICLOW", { metrics: { percentile60d: 91 } }), flag("FICBEST", { metrics: { percentile60d: 99 } }),
    flag("FICINDEX", { kind: "index", universe: false }), flag("FICGROUP", { kind: "group", universe: false }),
    flag("FICWATCH", { watchlist: true }), flag("FICHELD", { held: true }),
    flag("FICSELL", { held: true, direction: "sell", flag: "trend-break" }), flag("FICMETAL", { kind: "cross-asset", universe: false }),
    flag("FICDROP", { metrics: { percentile60d: 90 } }), flag("FICOLD", { isNew: false }), flag("FICDONE", { whyRead: { status: "done" } }),
    flag("FICEXPIRED", { whyRead: { status: "not-read" } })];
  const selected = selectWhyReads(view(flags)).rows;
  expect(selected).toHaveLength(8);
  expect(selected.slice(0, 4).map(r => r.key)).toEqual(["FICSELL", "FICHELD", "FICWATCH", "FICGROUP"]);
  expect(selected.slice(4, 6).map(r => r.kind).sort()).toEqual(["cross-asset", "index"]);
  expect(selected.slice(6).map(r => r.key)).toEqual(["FICBEST", "FICLOW"]);
});

test("multiple flags and stored-session duplicates consume one row, preserving each flag's evidence", () => {
  const f = flag("FICX"), other = flag("FICX", { id: `${DATE}:stock:FICX:riser`, flag: "riser" });
  const rows = selectWhyReads(view([f, other, { ...f, sessionDate: "2026-01-06", metrics: { percentile60d: 95 } }])).rows;
  expect(rows).toHaveLength(1); expect(rows[0]!.flags).toHaveLength(2);
  expect(rows[0]!.metrics.percentile60d).toBe(95);
  expect(rows[0]!.flags.find(x => x.id === f.id)!.metrics.percentile60d).toBe(95);
});

test("only this run's matching published research completes rows, including a no-reason finding", () => {
  const f = fixture();
  try {
    const context = selectWhyReads(view([flag("FICX"), flag("FICY"), flag("FICZ")]));
    const note = (file: string, row: number, job = "why-read") => writeFileSync(join(f.root, "notes", file),
      `---\ntitle: ${JSON.stringify(whyReadTitle(context.rows[row]!, context.date))}\ncreatedAt: ${NOW}\nsource: background\njob: ${job}\nbookImpact: none\nheadline: None found yet\nsymbols: ["${context.rows[row]!.symbol}"]\n---\nNone found yet. Synthetic company releases, filings and the past week's notes were checked.\n`);
    note("x.md", 0); note("y.md", 1); note("z.md", 2, "research");
    expect(completeWhyReads(f.root, context, [])).toBe(0); expect(existsSync(join(f.root, "leaders/why-read-state.json"))).toBe(false);
    expect(completeWhyReads(f.root, context, ["notes/x.md"], "Completed; reason found.")).toBe(0);
    expect(completeWhyReads(f.root, context, ["notes/x.md", "notes/z.md"], verdicts(context))).toBe(1);
    expect(f.state().items[context.rows[0]!.flags[0]!.id]).toMatchObject({ status: "done", notePaths: ["notes/x.md"], reason: "None found yet", verdict: { reason: "none" }, watchStatus: "watching" });
    expect(Object.keys(f.state().items)).toHaveLength(1);
    expect(completeWhyReads(f.root, context, ["notes/x.md"])).toBe(0);
    expect(lstatSync(join(f.root, "leaders/why-read-state.json")).mode & 0o777).toBe(0o600);
  } finally { f.clean(); }
});

test("a backlog expires after three stored sessions, not three calendar days, without rewriting sessions", () => {
  const f = fixture();
  try {
    const pending = flag("FICX"), done = flag("FICY");
    writeFileSync(join(f.root, "leaders/why-read-state.json"), JSON.stringify({ version: 1, items: { [done.id]: { status: "done", notePaths: ["notes/existing.md"] } } }), { mode: 0o600 });
    const v = view([pending, done]); v.sessions = [DATE, "2026-01-09", "2026-01-12"];
    expireWhyReads(f.root, v); expect(f.state().items[pending.id]).toBeUndefined();
    v.sessions.push("2026-01-13"); expireWhyReads(f.root, v);
    expect(f.state().items[pending.id].status).toBe("not-read"); expect(f.state().items[done.id].status).toBe("done");
    expect(readdirSync(join(f.root, "leaders")).sort()).toEqual(["why-read-state.json"]);
  } finally { f.clean(); }
});

test("state publication is read back by the leaders reader, while its immutable observation stays unchanged", () => {
  const f = fixture();
  try {
    store(f.root, [flag("FICX")]);
    const saved = readFileSync(join(f.root, "leaders", `${DATE}.json`), "utf8");
    const v = readLeadersView(f.root, NOW); expect(selectWhyReads(v).rows).toHaveLength(1);
    writeFileSync(join(f.root, "leaders/why-read-state.json"), JSON.stringify({ version: 1, items: { [v.flags[0]!.id]: { status: "done", notePaths: ["notes/found.md"], reason: "Synthetic capacity increase." } } }), { mode: 0o600 });
    const shown = compactLeaders(readLeadersView(f.root, NOW));
    expect(shown.flags[0]).toMatchObject({ key: "FICX", stage: "case for buying unclear; no trade", notes: ["notes/found.md"], reason: "Synthetic capacity increase." });
    expect(selectWhyReads(readLeadersView(f.root, NOW)).rows).toHaveLength(0);
    expect(readFileSync(join(f.root, "leaders", `${DATE}.json`), "utf8")).toBe(saved);
  } finally { f.clean(); }
});

test("weekly unexplained watches use stored sessions, re-read only flagged rows, and retire after ten quiet sessions", () => {
  const f = fixture();
  try {
    const row = selectWhyReads(view([flag("FICX")])).rows[0]!;
    const id = row.flags[0]!.id;
    const save = (extra = {}) => writeFileSync(join(f.root, "leaders/why-read-state.json"), JSON.stringify({ version: 1, items: {
      [id]: { status: "done", row, verdict: { reason: "none" }, nextReadAt: "2026-01-12T08:00:00Z", lastFlagSession: DATE, watchStatus: "watching", ...extra },
    } }), { mode: 0o600 });
    store(f.root, [flag("FICX")]); store(f.root, [flag("FICX")], "2026-01-12"); save();
    expect(dueWhyReadWatches(f.root, "2026-01-12", "2026-01-11T08:00:00Z")).toHaveLength(0);
    expect(dueWhyReadWatches(f.root, "2026-01-12", "2026-01-12T08:00:00Z")).toHaveLength(1);
    expect(f.state().items[id].lastFlagSession).toBe("2026-01-12");
    for (let d = 13; d <= 21; d++) store(f.root, [], `2026-01-${d}`);
    expect(dueWhyReadWatches(f.root, "2026-01-21", "2026-01-21T08:00:00Z")).toHaveLength(0);
    expect(f.state().items[id].watchStatus).toBe("watching");
    store(f.root, [], "2026-01-22"); dueWhyReadWatches(f.root, "2026-01-22", "2026-01-22T08:00:00Z");
    expect(f.state().items[id].watchStatus).toBe("dropped");
    expect(f.state().items[id].status).toBe("done");
  } finally { f.clean(); }
});

test("structured supported business verdicts queue checks and dates respect the morning clock in winter and summer", () => {
  const f = fixture(), desk = config(), zone = desk.timeZone;
  // The desk's own zone, or this computer's when it has none, decides the morning; the test must not depend on either.
  desk.timeZone = "Europe/Berlin";
  try {
    const context = selectWhyReads(view([flag("FICX")]), [], NOW);
    writeFileSync(join(f.root, "notes/x.md"), `---\ntitle: ${JSON.stringify(whyReadTitle(context.rows[0]!, DATE))}\ncreatedAt: ${NOW}\nsource: background\njob: why-read\nbookImpact: none\nheadline: Synthetic capacity gain.\nsymbols: ["FICX"]\n---\nCapacity rose with supported profit growth.\n`);
    expect(completeWhyReads(f.root, context, ["notes/x.md"], verdicts(context, "found"))).toBe(0);
    expect(completeWhyReads(f.root, context, ["notes/x.md"], verdicts(context, "found", "holds"))).toBe(1);
    const item = f.state().items[context.rows[0]!.flags[0]!.id];
    expect(item.check).toEqual({ status: "due", dueAt: "2026-01-07T06:00:00.000Z" });
    expect(whyReadStage(item)).toContain("checking (call by");
    expect(nextMorning("2026-07-07T01:00:00.000Z")).toBe("2026-07-07T05:00:00.000Z");
    expect(nextMorning("2026-01-07T01:00:00.000Z")).toBe("2026-01-07T06:00:00.000Z");
    expect(whyReadStage({ status: "done", verdict: { reason: "none" }, nextReadAt: "2026-01-12T08:00:00Z" })).toBe("no reason yet (re-read on 2026-01-12)");
  } finally { desk.timeZone = zone; f.clean(); }
});

test("eight supported rows get achievable call dates across the three-per-night and weekend limits", () => {
  const f = fixture();
  try {
    const context = selectWhyReads(view(Array.from({ length: 8 }, (_, i) => flag(`FIC${i}`))), [], "2026-01-09T00:30:00.000Z");
    const published = context.rows.map((row, i) => {
      writeFileSync(join(f.root, "notes", `${i}.md`), `---\ntitle: ${JSON.stringify(whyReadTitle(row, DATE))}\ncreatedAt: ${NOW}\nsource: background\njob: why-read\nbookImpact: none\nheadline: Supported synthetic capacity gain.\nsymbols: ["${row.symbol}"]\n---\nSynthetic growth and profit support the capacity gain.\n`);
      return `notes/${i}.md`;
    });
    expect(completeWhyReads(f.root, context, published, verdicts(context, "found", "holds"))).toBe(8);
    const dates = Object.values(f.state().items).map((i: any) => i.check.dueAt.slice(0, 10));
    expect(dates).toEqual(["2026-01-09", "2026-01-09", "2026-01-09", "2026-01-10", "2026-01-10", "2026-01-10", "2026-01-13", "2026-01-13"]);
  } finally { f.clean(); }
});

test("runner skips an empty list without invoking a model, and links only successful publication without a phone or lead wake", async () => {
  for (const mode of ["skip", "success", "failed"] as const) {
    const f = fixture(), bin = join(f.root, ".local/bin"), capture = join(f.root, "engine-called.json");
    try {
      mkdirSync(bin, { recursive: true }); symlinkSync(process.execPath, join(bin, "bun"));
      writeFileSync(join(bin, "op"), "#!/bin/sh\nexit 99\n", { mode: 0o700 });
      writeFileSync(join(bin, "claude"), `#!${process.execPath}
import {readFileSync,writeFileSync} from "node:fs";
const args=process.argv.slice(2), input=await Bun.stdin.text();
writeFileSync(${JSON.stringify(capture)},JSON.stringify(args));
const cfg=JSON.parse(args[args.indexOf("--mcp-config")+1]), draft=cfg.mcpServers.desk.args.at(-1);
const context=JSON.parse(input.split("\\n").find(line=>line.startsWith('{"date":')));
const row=context.rows[0];
writeFileSync(draft+"/notes/found.md",'---\\ntitle: '+JSON.stringify('Why-read: '+row.name+' leading, '+context.date)+'\\ncreatedAt: ${NOW}\\nsource: background\\njob: why-read\\nbookImpact: none\\nheadline: None found yet\\nsymbols: ["FICX"]\\n---\\nNone found yet. Synthetic sources checked.\\n');
console.log('WHY_READ_VERDICTS: '+JSON.stringify([{key:row.key,kind:row.kind,direction:row.direction,reason:'none'}]));
process.exit(${mode === "failed" ? 9 : 0});
`, { mode: 0o700 });
      if (mode !== "skip") store(f.root, [flag("FICX")]);
      const child = Bun.spawn(["bash", "scripts/run-job.sh", "why-read"], { cwd: join(import.meta.dir, ".."),
        env: { TMPDIR: process.env.TMPDIR!, HOME: f.root, PATH: `${bin}:${process.env.PATH}`, DESK_DATA_DIR: f.root, OML_DIR: join(f.root, "legacy"),
          DESK_ENV_FILE: join(f.root, "absent.env"), DESK_JOB_ENGINE: "claude", DESK_JOB_MODEL: "claude-sonnet-5-5", DESK_JOB_EFFORT: "high",
          DESK_HTTP_STATE_DIR: join(f.root, "http"), DESK_HTTP_PACE_MS: "0" }, stdout: "pipe", stderr: "pipe", stdin: "ignore" });
      const [out, err, status] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
      expect(status, err + out).toBe(mode === "failed" ? 9 : 0);
      expect(existsSync(capture)).toBe(mode !== "skip");
      expect(existsSync(join(f.root, "notes/found.md"))).toBe(mode === "success");
      expect(existsSync(join(f.root, "leaders/why-read-state.json"))).toBe(mode === "success");
      if (mode === "success") expect(Object.values(f.state().items)[0]).toMatchObject({ status: "done", notePaths: ["notes/found.md"], reason: "None found yet", verdict: { reason: "none" } });
      expect(existsSync(join(f.root, "telegram"))).toBe(false);
      expect(existsSync(join(f.root, "stress-watch.json"))).toBe(false);
      const runs = readFileSync(join(f.root, "logs/runs.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
      expect(runs).toHaveLength(1); expect(runs[0].job).toBe("why-read");
      expect(runs[0].outcome).toBe(mode === "skip" ? "skipped" : mode === "success" ? "ok" : "failed");
      expect(runs[0].notePaths).toEqual(mode === "success" ? ["notes/found.md"] : []);
    } finally { f.clean(); }
  }
});

test("the shared digest keeps one row per name and direction and drops old Favorites and universe rows without an open read", () => {
  const old = "2025-12-29";
  const shown = compactLeaders(view([
    flag("FICX"), flag("FICX", { id: `${DATE}:stock:FICX:riser`, flag: "riser" }),
    flag("FICOLD", { isNew: false, since: old }), flag("FICFAV", { watchlist: true, isNew: false, since: old }),
    flag("FICHELD", { held: true, isNew: false, since: old, direction: "sell", flag: "laggard" }),
    flag("FICWATCHED", { isNew: false, since: old, whyRead: { status: "done", watchStatus: "watching", nextReadAt: "2026-01-12T07:00:00Z", verdict: { reason: "none" } } }),
  ]));
  expect(shown.flags.map(r => r.key).sort()).toEqual(["FICHELD", "FICWATCHED", "FICX"]);
  expect(shown.flags.find(r => r.key === "FICX")).toMatchObject({ flags: ["leader", "riser"], pct60: 92, xsQqq60: 12, stage: "why-read pending" });
  expect(shown.flags.find(r => r.key === "FICWATCHED")!.stage).toBe("no reason yet (re-read on 2026-01-12)");
});

test("a finished why-read names the flag's own case, so a failed case for selling never reads as a failed business", () => {
  const done = (business: "fails" | "unclear") => ({ status: "done" as const, verdict: { reason: "found" as const, business } });
  const sell = (business: "fails" | "unclear") => flag("FICX", { held: true, direction: "sell", flag: "laggard", whyRead: done(business) });
  const buy = (business: "fails" | "unclear") => flag("FICY", { held: true, whyRead: done(business) });
  expect(compactLeaders(view([sell("fails")])).flags[0]!.stage).toBe("case for selling failed: the business re-check found no deterioration; no trade");
  const held = leadersHeadline(view([sell("fails")])).held!;
  expect(held[0]).toContain("FICX, held: sell (laggard)");
  expect(held[0]).not.toContain("business case failed");
  expect(compactLeaders(view([buy("fails")])).flags[0]!.stage).toBe("case for buying failed: the business does not back the move; no trade");
  expect(leadersHeadline(view([buy("fails")])).held![0]).not.toContain("business case failed");
  expect(compactLeaders(view([sell("unclear")])).flags[0]!.stage).toBe("case for selling unclear; no trade");
  expect(compactLeaders(view([buy("unclear")])).flags[0]!.stage).toBe("case for buying unclear; no trade");
  expect(whyReadStage(done("fails"))).toBe("the flag's case failed; no trade");
  expect(whyReadStage(done("unclear"))).toBe("the flag's case unclear; no trade");
  expect(whyReadStage({ status: "done", reason: "Synthetic capacity increase." })).toBe("the flag's case unclear; no trade");
});

test("whats_new's headline puts weakening holdings first, then other assets, groups, new Favorites and three universe names each way", () => {
  const universe = (key: string, direction: "buy" | "sell" = "buy") => flag(key, { direction, metrics: { percentile60d: 90 } });
  const h = leadersHeadline(view([
    universe("FICU1"), flag("FICHELD", { held: true }),
    flag("FICG", { kind: "group", name: "Fic Tools", symbol: undefined, held: true, metrics: { rank60d: 2, rank60dChange5: 3, excessQqq60d: 5 } }),
    flag("FICSELL", { held: true, direction: "sell", flag: "laggard" }),
    flag("FICFAV", { watchlist: true }), universe("FICU2"), universe("FICU3"), universe("FICU4"), universe("FICD1", "sell"),
    flag("FICBTC", { kind: "cross-asset", name: "Fic Coin", flag: "extreme", direction: "sell", metrics: { return20d: -8.04, return20dPercentile5y: 3.2 } }),
  ]));
  if (!h.held || !h.other) throw new Error("headline unavailable");
  expect(h.note).toContain("Where to look, never a call; a laggard flag is never a sell reason.");
  expect(h.held.map(l => l.split(":")[0])).toEqual(["FICSELL, held", "FICHELD, held", "Fic Tools group, held"]);
  expect(h.held[2]).toContain("rank 2 (+3 in 5 sessions); +5 pp vs Nasdaq 100");
  expect(h.other.map(l => l.split(":")[0])).toEqual(["Fic Coin", "FICFAV, Favorite", "FICU1", "FICU2", "FICU3", "FICD1"]);
  expect(h.other[0]).toBe("Fic Coin: sell (extreme) since 2026-01-05; -8% in 20 sessions, percentile 3.2 of its own history; why-read pending");
  expect(leadersHeadline({ ...view([]), asOf: null })).toEqual({ unavailable: "No stored leaders list yet." });
});
