import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { main, type GrokXScriptDeps } from "../scripts/grok-x";
import { readContrarianPosts } from "../src/data/grok-x";
import { readTriageSent, sendHoldingFactsToTriage } from "../src/data/grok-x-triage";

// The script runs as the schedules run it, in its own process, against a temporary data folder and HOME,
// with a fake grok program. Invented handles and tickers only.
const repo = resolve(import.meta.dir, "..");
const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

// Each call is numbered; it keeps its prompt and a listing of the folder it ran in, and answers by batch:
// out-farside for the Farside prompt, out-topics for the open search, out for the account batches.
const FAKE = String.raw`#!/bin/sh
d="$FAKE_GROK_DIR"
n=$(($(cat "$d/count" 2>/dev/null || echo 0) + 1)); echo "$n" > "$d/count"
printf '%s\n' "$@" > "$d/args"
ls -A > "$d/cwd-$n"
env | grep '^GROK_' | sort > "$d/env"
p=""
while [ $# -gt 0 ]; do
  if [ "$1" = "--prompt-file" ]; then p="$2"; cp "$2" "$d/prompt-$n"; stat -c %a "$2" > "$d/prompt-mode"; fi
  shift
done
case "$FAKE_GROK_MODE" in
  sleep) exec sleep 30 ;;
  fail) echo boom >&2; exit 3 ;;
  refuse) echo "This version of Grok (2.0.1) is newer than the maximum allowed by your organization (1.999.999)." >&2; exit 1 ;;
esac
if [ -n "$FAKE_GROK_SESSION_ID" ]; then
  enc=$(printf '%s' "$PWD" | sed 's|/|%2F|g')
  sdir="$HOME/.grok/sessions/$enc/$FAKE_GROK_SESSION_ID"
  mkdir -p "$sdir"
  if [ -n "$FAKE_GROK_SESSION_LOG" ]; then cp "$FAKE_GROK_SESSION_LOG" "$sdir/chat_history.jsonl"; else : > "$sdir/chat_history.jsonl"; fi
fi
if grep -q "Farside Investors" "$p"; then cat "$d/out-farside"; elif grep -q "4-week trial" "$p"; then cat "$d/out-discover"; elif grep -q "strongest case against" "$p"; then cat "$d/out-opposing"; elif grep -q "Official company announcements" "$p"; then cat "$d/out-company"; elif grep -q "Fact posts from the last 24 hours" "$p"; then cat "$d/out-sweep"; elif grep -q "top replies" "$p"; then cat "$d/out-contrarian"; elif grep -q "Open search" "$p"; then cat "$d/out-topics"; else cat "$d/out"; fi
`;

const answer = (a: unknown, extra: Record<string, unknown> = {}) => JSON.stringify({ text: JSON.stringify(a), usage: { input_tokens: 1200, output_tokens: 300 }, ...extra });

function setup(block: Record<string, unknown> | undefined, o: { signedIn?: boolean; fake?: boolean } = {}) {
  const base = mkdtempSync(join(tmpdir(), "desk-grok-x-script-")); dirs.push(base);
  const data = join(base, "data"), home = join(base, "home"), fake = join(base, "fake");
  for (const d of [data, home, fake]) mkdirSync(d);
  const bin = join(fake, "grok");
  if (o.fake !== false) { writeFileSync(bin, FAKE); chmodSync(bin, 0o755); }
  if (o.signedIn !== false) { mkdirSync(join(home, ".grok")); writeFileSync(join(home, ".grok", "auth.json"), "", { mode: 0o600 }); }
  writeFileSync(join(data, "desk.config.json"), JSON.stringify(block === undefined ? {} : { grokX: { bin, ...block } }));
  for (const [f, a] of [["out", { items: [] }], ["out-contrarian", { items: [] }], ["out-topics", { items: [] }], ["out-sweep", { items: [] }], ["out-company", { items: [] }], ["out-farside", { items: [], farside: [] }], ["out-discover", { accounts: [] }], ["out-opposing", { case: "No opposing case.", direction: "bear", facts: [], earlyConfirmations: [] }]] as const) writeFileSync(join(fake, f), answer(a));
  return { data, home, fake, bin };
}
type Env = ReturnType<typeof setup>;

function run(env: Env, args: string[] = [], mode = "ok", extraEnv: Record<string, string> = {}) {
  const r = Bun.spawnSync([process.execPath, "scripts/grok-x.ts", ...args], { cwd: repo, env: { TMPDIR: process.env.TMPDIR!,
    PATH: process.env.PATH!, HOME: env.home, DESK_DATA_DIR: env.data, FAKE_GROK_DIR: env.fake, FAKE_GROK_MODE: mode,
    DESK_HTTP_STATE_DIR: process.env.DESK_HTTP_STATE_DIR ?? env.fake, DESK_HTTP_PACE_MS: "0", ...extraEnv } });
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
}
const post = (id: string, minutesAgo: number) => ({ handle: "alpha_desk", postedAt: new Date(Date.now() - minutesAgo * 60e3).toISOString(),
  link: `https://x.com/alpha_desk/status/${id}`, quote: "Orders up 12%", tickers: ["ZZQ"], kind: "fact" });
const runs = (env: Env) => { const d = join(env.data, "grok-x", "runs"); return existsSync(d) ? readdirSync(d).sort().map(f => ({ f: join(d, f), r: JSON.parse(readFileSync(join(d, f), "utf8")) })) : []; };
const notes = (env: Env) => { const d = join(env.data, "notes"); return existsSync(d) ? readdirSync(d).filter(f => f.endsWith(".md")).map(f => readFileSync(join(d, f), "utf8")) : []; };
const mode = (file: string) => statSync(file).mode & 0o777;
const calls = (env: Env) => existsSync(join(env.fake, "count")) ? Number(readFileSync(join(env.fake, "count"), "utf8").trim()) : 0;
const prompt = (env: Env, n: number) => readFileSync(join(env.fake, `prompt-${n}`), "utf8");

test("skips cleanly with one line and writes nothing", () => {
  const cases: [Env, string][] = [
    [setup(undefined), "Grok X: no grokX block in the private desk config; nothing to do."],
    [setup({ enabled: false }), "Grok X: turned off in the private desk config; nothing to do."],
    [setup({ enabled: true }, { fake: false }), "Grok X: the grok program was not found; nothing to do."],
    [setup({ enabled: true }, { signedIn: false }), "Grok X: not signed in to Grok (no sign-in file); nothing to do."],
  ];
  for (const [env, line] of cases) {
    const r = run(env);
    expect(r.code).toBe(0);
    expect(r.out.trim()).toBe(line);
    expect(existsSync(join(env.data, "grok-x"))).toBe(false);
    expect(calls(env)).toBe(0);
  }
});

test("a retired flag runs only the account batch and open search; the next read skips reported posts", () => {
  const env = setup({ enabled: true, handles: ["alpha_desk"] });
  writeFileSync(join(env.fake, "out"), answer({ items: [post("1001", 60), post("1002", 30), { ...post("1003", 20), link: "https://news.example/x" }] }));
  writeFileSync(join(env.fake, "out-farside"), answer({ items: [],
    farside: [{ date: "2026-12-11", funds: { AAAB: -50, CCCD: null }, totalUsdM: -197, link: "https://x.com/FarsideUK/status/9", postedAt: "2026-12-12T00:10:00Z" }] }));
  const r = run(env, ["--farside", "--type", "morning"]);
  expect(r.err).toBe("");
  expect(r.code).toBe(0);
  expect(r.out).toContain("Grok X: 2 new posts");
  expect(r.out).toContain("from 2 batches");
  expect(r.out).toContain("--farside is retired");

  expect(calls(env)).toBe(2);
  expect(prompt(env, 1)).toContain("@alpha_desk");
  expect(prompt(env, 2)).toContain("Open search");
  for (const n of [1, 2]) {
    expect(readFileSync(join(env.fake, `cwd-${n}`), "utf8")).toBe("");
    expect(prompt(env, n)).toContain("Answer with one JSON object and nothing before or after it");
  }
  const args = readFileSync(join(env.fake, "args"), "utf8").split("\n");
  for (const gone of ["--tools", "--permission-mode", "--json-schema", "--disable-web-search"]) expect(args).not.toContain(gone);
  for (const kept of ["--disallowed-tools", "--no-subagents", "--no-memory", "--no-plan"]) expect(args).toContain(kept);
  expect(args.slice(args.indexOf("--max-turns"), args.indexOf("--max-turns") + 2)).toEqual(["--max-turns", "6"]);
  const grokEnv = readFileSync(join(env.fake, "env"), "utf8");
  for (const line of ["GROK_CLAUDE_HOOKS_ENABLED=0", "GROK_CLAUDE_MCPS_ENABLED=0", "GROK_MAXIMUM_VERSION=1.999.999", "GROK_REQUIRED_MAXIMUM_VERSION=1.999.999"])
    expect(grokEnv).toContain(line);
  expect(readFileSync(join(env.fake, "prompt-mode"), "utf8").trim()).toBe("600");
  expect(readdirSync(join(env.data, "grok-x", "tmp"))).toEqual([]);
  expect(existsSync(join(env.data, "grok-x", "run.lock"))).toBe(false);
  expect(mode(join(env.data, "grok-x"))).toBe(0o700);

  const [first] = runs(env);
  expect(mode(first!.f)).toBe(0o600);
  expect(first!.r).toMatchObject({ type: "morning", exit: 0, model: "grok-4.7", lookbackHours: 12, handleCount: 1, usage: { usage: { input_tokens: 2400, output_tokens: 600 } },
    dropped: { notStatusLink: 1 }, flags: { farside: false, afterClose: false }, xSearchesFrom: "session log", surfaced: [] });
  expect(first!.r.batches.map((b: { name: string; items: number }) => [b.name, b.items])).toEqual([["accounts 1", 2], ["topics", 0]]);
  expect(first!.r.items.map((i: { statusId: string }) => i.statusId).sort()).toEqual(["1001", "1002"]);
  expect(first!.r.error).toBeUndefined();

  const [note] = notes(env);
  expect(note).toContain("job: \"grok-x\"");
  expect(note).toContain("source: background");
  expect(note).toContain("model: \"grok-4.7 (grok CLI)\"");
  expect(note).toContain("ideaIds: []");
  expect(note).toContain("headline: \"X digest:");
  expect(note).toContain("X digest:");
  expect(note!.indexOf("\nX digest:")).toBeLessThan(note!.indexOf("Unverified posts from X, gathered by Grok; check before acting."));
  expect(note).toContain("Unverified posts from X, gathered by Grok; check before acting.");
  expect(note).not.toContain("Dec 11 total -$197m");
  expect(note).not.toContain("Not read this run");
  expect(existsSync(join(env.data, "btc-fund-flows.json"))).toBe(false);

  expect(run(env, ["--dry-run", "--farside"]).out).not.toContain("--- farside ---");
  writeFileSync(join(env.fake, "out"), answer({ items: [post("1001", 60)] }));
  const again = run(env);
  expect(again.code).toBe(0);
  expect(again.out).toContain("nothing new, no note");
  const second = runs(env)[1]!.r;
  // The account with the most stored posts is the canary; a reported post still shows the search reached it.
  expect(second).toMatchObject({ type: "on-demand", lookbackHours: 6, dropped: { alreadyGiven: 1 }, items: [] });
  expect(second.batches[0]).toMatchObject({ name: "accounts 1", canary: "alpha_desk", canaryFound: true, attempts: 1 });
  expect(prompt(env, calls(env) - 1)).not.toContain("1002");
  expect(notes(env).length).toBe(1);
});

test("retired flags are accepted in normal and standalone modes without reads, waits or writes", () => {
  const env = setup(undefined);
  for (const mode of [[], ["--discover"], ["--opposing"]]) {
    const r = run(env, [...mode, "--farside", "--jitter"]);
    expect(r.code).toBe(0);
    expect(r.out.split("--farside is retired")).toHaveLength(2);
    expect(r.out.split("--jitter is retired")).toHaveLength(2);
    expect(calls(env)).toBe(0);
    expect(existsSync(join(env.data, "btc-fund-flows.json"))).toBe(false);
  }
});

test("a batch that fails costs its part and the note says so; when every batch fails the read exits 1 with no note", () => {
  const partly = setup({ enabled: true, handles: ["alpha_desk"] });
  writeFileSync(join(partly.fake, "out"), answer({ items: [post("1001", 30)] }));
  writeFileSync(join(partly.fake, "out-topics"), "not json at all");
  const p = run(partly);
  expect(p.code).toBe(0);
  expect(p.out).toContain("Grok X: topics: Grok's output was not JSON.");
  expect(runs(partly)[0]!.r).toMatchObject({ exit: 0, notDone: ["topics"] });
  expect(notes(partly)[0]).toContain("Not done this run: the open search on tickers and markets.");

  const failed = setup({ enabled: true });
  expect(run(failed, [], "fail").code).toBe(1);
  expect(runs(failed)[0]!.r).toMatchObject({ exit: 1, error: "every batch failed; first: topics: exited with 3: boom" });

  const misshapen = setup({ enabled: true });
  writeFileSync(join(misshapen.fake, "out-topics"), answer({ items: [{ ...post("1001", 30), tickers: "ZZQ" }] }));
  expect(run(misshapen).code).toBe(1);
  expect(runs(misshapen)[0]!.r).toMatchObject({ error: "every batch failed; first: topics: Grok's answer does not fit the answer shape: answer.items[0].tickers should be array.",
    usage: { usage: { input_tokens: 1200, output_tokens: 300 } } });

  const slow = setup({ enabled: true, timeoutMinutes: 0.01 });
  expect(run(slow, [], "sleep").code).toBe(1);
  expect(runs(slow)[0]!.r.batches[0]).toMatchObject({ name: "topics", exit: null, timedOut: true });
  for (const env of [failed, misshapen, slow]) expect(notes(env)).toEqual([]);
  for (const env of [partly, failed, misshapen, slow]) {
    expect(readdirSync(join(env.data, "grok-x", "tmp"))).toEqual([]);
    expect(existsSync(join(env.data, "grok-x", "run.lock"))).toBe(false);
  }
}, 30_000);

test("a CLI newer than the ceiling is a clean skip with its reason", () => {
  const env = setup({ enabled: true, handles: ["alpha_desk"] });
  const r = run(env, ["--farside", "--type", "morning"], "refuse");
  expect(r.code).toBe(0);
  expect(r.out.trim().split("\n").at(-1)).toBe("Grok X: skipped: This version of Grok (2.0.1) is newer than the maximum allowed by your organization (1.999.999).");
  expect(calls(env)).toBe(1);
  expect(runs(env)[0]!.r).toMatchObject({ type: "morning", skipped: "This version of Grok (2.0.1) is newer than the maximum allowed by your organization (1.999.999)." });
  expect(notes(env)).toEqual([]);
});

test("a second run while one is going exits 0 without running grok", () => {
  const env = setup({ enabled: true });
  mkdirSync(join(env.data, "grok-x"), { mode: 0o700 });
  writeFileSync(join(env.data, "grok-x", "run.lock"), `${process.pid}\n`);
  const r = run(env);
  expect(r.code).toBe(0);
  expect(r.out.trim()).toBe("Grok X: another run is going; nothing to do.");
  expect(calls(env)).toBe(0);
  expect(readFileSync(join(env.data, "grok-x", "run.lock"), "utf8").trim()).toBe(String(process.pid));
});

test("a dry run prints each batch's prompt and the paths and writes nothing", () => {
  const env = setup({ enabled: true, handles: ["alpha_desk"], canary: "alpha_desk" });
  const r = run(env, ["--dry-run", "--farside", "--after-close", "--hours", "30"]);
  expect(r.code).toBe(0);
  expect(r.out).toContain("Grok X dry run (on-demand): nothing run, nothing written.");
  expect(r.out).toContain("Look-back: 30 hours (from --hours).");
  expect(r.out).toContain("canary @alpha_desk.");
  expect(r.out).toContain("After the close: no holding reports tonight, so no results search.");
  expect(r.out).toContain(join(env.data, "grok-x", "runs"));
  expect(r.out).not.toContain("--- farside ---");
  expect(r.out).toContain("--- accounts 1 ---");
  expect(r.out).toContain("--- topics ---");
  expect(r.out).toContain("@alpha_desk");
  const typed = run(env, ["--dry-run", "--type", "morning", "--jitter"]);
  expect(typed.out).toContain("Grok X dry run (morning): nothing run, nothing written.");
  expect(typed.out).toContain("--jitter is retired");
  expect(typed.out).not.toContain("a random wait");
  expect(existsSync(join(env.data, "grok-x"))).toBe(false);
  expect(calls(env)).toBe(0);
  expect(run(env, ["--hours", "0"]).code).toBe(2);
  expect(run(env, ["--type", "weekly"]).code).toBe(2);
  expect(run(env, ["--stop-at", "105"]).code).toBe(2);
  expect(run(env, ["--dry-run", "--type", "evening"]).code).toBe(0);
});

test("--stop-at skips with no Grok call when current week's reading meets it, and ignores stale weeks", () => {
  const env = setup({ enabled: true, handles: ["alpha_desk"] });
  const usageFile = join(env.fake, "latest.json");
  const ahead = new Date(Date.now() + 48 * 3600e3).toISOString();
  const past = new Date(Date.now() - 3600e3).toISOString();
  const reading = { at: new Date().toISOString(), plan: "PlanA", weeklyPct: 82, resetsAt: ahead };
  writeFileSync(usageFile, JSON.stringify(reading), { mode: 0o600 });

  // At or above --stop-at: skipped cleanly with zero Grok calls and a skip record.
  const stopped = run(env, ["--type", "after-close", "--stop-at", "80"], "ok", { GROK_USAGE_LATEST: usageFile });
  expect(stopped.code).toBe(0);
  expect(stopped.out).toContain("Grok X: skipped:");
  expect(stopped.out).toContain("82%");
  expect(calls(env)).toBe(0);
  expect(notes(env)).toEqual([]);
  const first = runs(env)[0]!.r;
  expect(first).toMatchObject({ type: "after-close", exit: 0, usageReading: reading });
  expect(first.skipped).toContain("82%");

  // Below --stop-at: runs normally (and morning records sweepSkipped when >= sweepStopPct).
  const ran = run(env, ["--type", "morning", "--stop-at", "90"], "ok", { GROK_USAGE_LATEST: usageFile });
  expect(ran.code).toBe(0);
  expect(calls(env)).toBe(2);
  expect(runs(env)[1]!.r.sweepSkipped).toContain("82%");

  // Expired reset time: ignored even if weeklyPct was 95%.
  writeFileSync(usageFile, JSON.stringify({ at: past, plan: "PlanA", weeklyPct: 95, resetsAt: past }), { mode: 0o600 });
  const afterReset = run(env, ["--type", "evening", "--stop-at", "80"], "ok", { GROK_USAGE_LATEST: usageFile });
  expect(afterReset.code).toBe(0);
  expect(calls(env)).toBe(4);
  expect(runs(env)[2]!.r.skipped).toBeUndefined();
});

test("morning sweep runs per holding group, records firstFacts, skips at sweepStopPct, and --no-save writes only the run record", () => {
  const env = setup({ enabled: true, handles: ["alpha_desk"], sweepGroupSize: 2, sweepStopPct: 70 });
  writeFileSync(join(env.data, "desk.config.json"), JSON.stringify({
    ibkr: { account: "DEMO-ACCT" },
    grokX: { bin: env.bin, enabled: true, handles: ["alpha_desk"], sweepGroupSize: 2, sweepStopPct: 70 },
  }));
  const readingsDir = join(env.data, "account-readings");
  mkdirSync(readingsDir, { mode: 0o700 });
  const fetchedAt = "2026-12-15T05:00:00.000Z";
  writeFileSync(join(readingsDir, `${fetchedAt.replaceAll(":", "-")}.json`), JSON.stringify({
    account: "DEMO-ACCT", fetchedAt, accounts: 1, baseCurrency: "EUR", netLiquidation: 10000, totalCash: 1000, fx: { USD: 1.05 },
    positions: [
      { symbol: "ZZQ", secType: "STK", currency: "USD", quantity: 10, marketPrice: 100, marketValue: 1000, avgCost: 90, unrealizedPnl: 100 },
      { symbol: "YYW", secType: "STK", currency: "USD", quantity: 5, marketPrice: 100, marketValue: 500, avgCost: 90, unrealizedPnl: 50 },
      { symbol: "XXV", secType: "STK", currency: "USD", quantity: 8, marketPrice: 100, marketValue: 800, avgCost: 90, unrealizedPnl: 80 },
      { symbol: "EURF", secType: "STK", currency: "EUR", quantity: 10, marketPrice: 100, marketValue: 1000, avgCost: 90, unrealizedPnl: 100 },
    ],
    fills: [],
  }), { mode: 0o600 });
  writeFileSync(join(env.fake, "out-sweep"), answer({
    items: [{ handle: "wire_one", postedAt: new Date(Date.now() - 3600e3).toISOString(), link: "https://x.com/wire_one/status/501", quote: "ZZQ signed supply deal", tickers: ["ZZQ"], kind: "fact" }],
  }));

  // --no-save runs Grok, prints validated JSON, writes run record with firstFacts, writes NO note and NO triage state.
  const noSave = run(env, ["--type", "morning", "--no-save"]);
  expect(noSave.code).toBe(0);
  expect(noSave.out).toContain("no-save");
  expect(noSave.out).toContain("https://x.com/wire_one/status/501");
  expect(notes(env)).toEqual([]);
  expect(existsSync(join(env.data, "grok-x", "triage-sent.json"))).toBe(false);
  // 1 account batch + 2 sweep batches (3 US holdings / size 2) + 1 topics batch = 4 calls.
  expect(calls(env)).toBe(4);
  expect(prompt(env, 2)).toContain("Fact posts from the last 24 hours");
  expect(prompt(env, 2)).not.toContain("1000");
  expect(prompt(env, 2)).not.toContain("EURF");
  const r0 = runs(env)[0]!.r;
  expect(r0.noSave).toBe(true);
  expect(r0.batches.map((b: { name: string }) => b.name)).toEqual(["accounts 1", "sweep 1", "sweep 2", "topics"]);
  expect(r0.items.filter((i: { sweep?: boolean }) => i.sweep)).toHaveLength(1);
  expect(r0.firstFacts).toHaveLength(1);
  expect(r0.firstFacts[0].link).toBe("https://x.com/wire_one/status/501");

  // A subsequent real read ignores the --no-save record: look-back stays 12h and status/501 is NOT dropped as alreadyGiven.
  writeFileSync(join(env.fake, "out-topics"), answer({
    items: [{ handle: "wire_one", postedAt: new Date(Date.now() - 3600e3).toISOString(), link: "https://x.com/wire_one/status/501", quote: "ZZQ signed supply deal", tickers: ["ZZQ"], kind: "fact" }],
  }));
  const aft = run(env, ["--type", "afternoon"]);
  expect(aft.code).toBe(0);
  const r1 = runs(env)[1]!.r;
  expect(r1.noSave).toBeUndefined();
  expect(r1.lookbackHours).toBe(12);
  expect(r1.dropped.alreadyGiven).toBe(0);
  expect(r1.items.map((i: { statusId: string }) => i.statusId)).toEqual(["501"]);
  expect(r1.firstFacts.map((f: { link: string }) => f.link)).toEqual(["https://x.com/wire_one/status/501"]);
  expect(r1.batches.map((b: { name: string }) => b.name)).toEqual(["accounts 1", "topics"]);

  // Morning with weeklyPct >= sweepStopPct skips sweep and records sweepSkipped.
  const usageFile = join(env.fake, "latest.json");
  writeFileSync(usageFile, JSON.stringify({ at: new Date().toISOString(), plan: "PlanA", weeklyPct: 72, resetsAt: new Date(Date.now() + 864e5).toISOString() }), { mode: 0o600 });
  const capped = run(env, ["--type", "morning"], "ok", { GROK_USAGE_LATEST: usageFile });
  expect(capped.code).toBe(0);
  expect(runs(env)[2]!.r.batches.map((b: { name: string }) => b.name)).toEqual(["accounts 1", "topics"]);
  expect(runs(env)[2]!.r.sweepSkipped).toContain("72%");
});

test("--discover and --opposing use --max-turns 20, write typed run records, notes and support --no-save", () => {
  const env = setup({ enabled: true, handles: ["alpha_desk"] });
  writeFileSync(join(env.data, "desk-view.json"), JSON.stringify({
    version: 1,
    updatedAt: "2026-12-15T18:00:00.000Z",
    view: { asOf: "2026-12-15", risk: "Constructive risk posture.", fact: "Orders expanding.", nextEuro: "Hold." },
    holdings: [], signs: [], outside: [],
  }), { mode: 0o600 });
  writeFileSync(join(env.fake, "out-discover"), answer({
    accounts: [
      { handle: "bear_one", side: "against", why: "Tracks credit stress with primary filings.", sample: ["https://x.com/bear_one/status/11", "https://x.com/bear_one/status/12", "https://x.com/bear_one/status/13"] },
      { handle: "bear_two", side: "against", why: "Tracks inventory builds.", sample: ["https://x.com/bear_two/status/21", "https://x.com/bear_two/status/22", "https://x.com/bear_two/status/23"] },
    ],
  }));
  writeFileSync(join(env.fake, "out-opposing"), answer({
    case: "Inventory is building faster than orders.",
    direction: "bear",
    facts: [{ fact: "Channel inventory up 15%", handle: "alpha_desk", link: "https://x.com/alpha_desk/status/801", postedAt: new Date(Date.now() - 3600e3).toISOString() }],
    earlyConfirmations: [{ signal: "Next distributor report shows flat sell-through", date: "2026-12-22" }],
  }));

  // --discover --no-save writes run record only (no accounts.json, no note).
  const dNoSave = run(env, ["--discover", "--no-save"]);
  expect(dNoSave.code).toBe(0);
  expect(dNoSave.out).toContain("no-save");
  expect(dNoSave.out).toContain("bear_one");
  expect(existsSync(join(env.data, "grok-x", "accounts.json"))).toBe(false);
  expect(notes(env)).toEqual([]);
  const dArgs = readFileSync(join(env.fake, "args"), "utf8").split("\n");
  expect(dArgs.slice(dArgs.indexOf("--max-turns"), dArgs.indexOf("--max-turns") + 2)).toEqual(["--max-turns", "20"]);
  expect(runs(env)[0]!.r).toMatchObject({ type: "discover", noSave: true });

  // --discover (save): writes accounts.json (600) and note ("X accounts on trial").
  const dSave = run(env, ["--discover"]);
  expect(dSave.code).toBe(0);
  expect(mode(join(env.data, "grok-x", "accounts.json"))).toBe(0o600);
  const savedAccts = JSON.parse(readFileSync(join(env.data, "grok-x", "accounts.json"), "utf8")).accounts;
  expect(savedAccts.map((a: { handle: string }) => a.handle)).toEqual(["bear_one", "bear_two"]);
  expect(notes(env)[0]).toContain("headline: \"X accounts on trial\"");

  // --opposing (save): writes note with bookImpact: "none" and headline "Case against the desk's view".
  const opp = run(env, ["--opposing"]);
  expect(opp.code).toBe(0);
  expect(runs(env)[2]!.r.type).toBe("opposing");
  const oppNote = notes(env).find(n => n.includes("Case against the desk's view"))!;
  expect(oppNote).toContain("bookImpact: \"none\"");
  expect(oppNote).toContain("job: \"grok-x\"");
  expect(oppNote).toContain("Top surfaced candidates (last 28 days):");

  // --opposing --no-save writes run record only.
  const oppNoSave = run(env, ["--opposing", "--no-save"]);
  expect(oppNoSave.code).toBe(0);
  expect(notes(env)).toHaveLength(2);
  expect(runs(env)[3]!.r).toMatchObject({ type: "opposing", noSave: true });

  // Invalid combinations exit 2.
  expect(run(env, ["--discover", "--opposing"]).code).toBe(2);
  expect(run(env, ["--discover", "--type", "morning"]).code).toBe(2);
});

test("corrupt accounts.json stops discover, opposing, review and add cleanly and stays byte-identical through a scheduled read", () => {
  const env = setup({ enabled: true, handles: ["alpha_desk"] });
  mkdirSync(join(env.data, "grok-x"), { recursive: true, mode: 0o700 });
  const acctFile = join(env.data, "grok-x", "accounts.json");
  const corrupt = "{corrupt-accounts-payload\n";
  writeFileSync(acctFile, corrupt, { mode: 0o600 });

  const acctCli = (args: string[]) => Bun.spawnSync([process.execPath, "scripts/grok-x-accounts.ts", ...args], {
    cwd: repo, env: { TMPDIR: process.env.TMPDIR!, PATH: process.env.PATH!, HOME: env.home, DESK_DATA_DIR: env.data },
  });

  // discover, opposing, review, add and drop all stop with an error naming accounts.json and write nothing.
  for (const args of [["--discover"], ["--opposing"]]) {
    const r = run(env, args);
    expect(r.code).toBe(1);
    expect(r.err).toContain(acctFile);
  }
  expect(calls(env)).toBe(0);
  expect(runs(env)).toEqual([]);
  expect(notes(env)).toEqual([]);

  for (const args of [["review"], ["add", "fresh_one", "--side", "against", "--why", "Test", "--by", "owner"], ["drop", "alpha_desk"]]) {
    const r = acctCli(args);
    expect(r.exitCode).toBe(1);
    expect(r.stderr.toString()).toContain(acctFile);
  }
  expect(readFileSync(acctFile, "utf8")).toBe(corrupt);

  // Scheduled read continues with config handles only, notes the gap in the run record and note, and leaves accounts.json byte-identical.
  writeFileSync(join(env.fake, "out"), answer({ items: [post("1001", 30)] }));
  const read = run(env, ["--type", "morning"]);
  expect(read.code).toBe(0);
  expect(read.err).toBe("");
  expect(readFileSync(acctFile, "utf8")).toBe(corrupt);
  const rec = runs(env)[0]!.r;
  expect(rec.accountStoreWarning).toBe("account store unreadable; trial and kept accounts not read");
  expect(rec.batches.map((b: { name: string }) => b.name)).toEqual(["accounts 1", "topics"]);
  expect(notes(env)[0]).toContain("Not read this run: account store unreadable; trial and kept accounts not read.");
});

test("discover and opposing fail with no note or store write when session log counts 0 X searches, or opposing has zero valid facts", () => {
  const env = setup({ enabled: true, handles: ["alpha_desk"] });
  mkdirSync(join(env.data, "grok-x"), { recursive: true, mode: 0o700 });
  const acctFile = join(env.data, "grok-x", "accounts.json");
  // Place a due trial account to verify no store write happens when X search did not run.
  const dueAccounts = JSON.stringify({
    version: 1,
    accounts: [{
      handle: "due_trial", side: "against", why: "Due for review", sample: [], addedBy: "discovery",
      startedAt: "2026-10-01T00:00:00.000Z", reviewAt: "2026-10-29T00:00:00.000Z", status: "trial",
    }],
  }, null, 2) + "\n";
  writeFileSync(acctFile, dueAccounts, { mode: 0o600 });

  const zeroLog = join(env.fake, "zero-x.jsonl");
  writeFileSync(zeroLog, JSON.stringify({ type: "message", text: "answered from memory" }) + "\n");
  writeFileSync(join(env.fake, "out-discover"), answer({
    accounts: [
      { handle: "bear_one", side: "against", why: "Tracks filings.", sample: ["https://x.com/bear_one/status/1", "https://x.com/bear_one/status/2", "https://x.com/bear_one/status/3"] },
    ],
  }, { sessionId: "sess-zero" }));
  writeFileSync(join(env.fake, "out-opposing"), answer({
    case: "Bearish inventory build.",
    direction: "bear",
    facts: [{ fact: "Inventory up 15%", handle: "alpha_desk", link: "https://x.com/alpha_desk/status/801", postedAt: new Date(Date.now() - 3600e3).toISOString() }],
    earlyConfirmations: [{ signal: "Monthly print drops", date: "2027-01-10" }],
  }, { sessionId: "sess-zero" }));

  const dZero = run(env, ["--discover"], "ok", { FAKE_GROK_SESSION_ID: "sess-zero", FAKE_GROK_SESSION_LOG: zeroLog });
  expect(dZero.code).toBe(1);
  expect(dZero.err).toContain("X search did not run");
  expect(notes(env)).toEqual([]);
  expect(readFileSync(acctFile, "utf8")).toBe(dueAccounts);
  expect(runs(env)[0]!.r).toMatchObject({ type: "discover", exit: 1, error: "X search did not run" });
  expect(runs(env)[0]!.r.batches[0]).toMatchObject({ xSearches: 0, error: "X search did not run" });

  const oZero = run(env, ["--opposing"], "ok", { FAKE_GROK_SESSION_ID: "sess-zero", FAKE_GROK_SESSION_LOG: zeroLog });
  expect(oZero.code).toBe(1);
  expect(oZero.err).toContain("X search did not run");
  expect(notes(env)).toEqual([]);
  expect(readFileSync(acctFile, "utf8")).toBe(dueAccounts);
  expect(runs(env)[1]!.r).toMatchObject({ type: "opposing", exit: 1, error: "X search did not run" });
  expect(runs(env)[1]!.r.batches[0]).toMatchObject({ xSearches: 0, error: "X search did not run" });

  // Opposing run with X search > 0 but zero valid own-handle facts (only /i/status and foreign handle links) fails with no note and error in run record.
  const oneSearchLog = join(env.fake, "one-x.jsonl");
  writeFileSync(oneSearchLog, JSON.stringify({ type: "backend_tool_call", kind: { tool_type: "x_search", name: "x_keyword_search" } }) + "\n");
  writeFileSync(join(env.fake, "out-opposing"), answer({
    case: "Bearish inventory build.",
    direction: "bear",
    facts: [
      { fact: "Generic link", handle: "alpha_desk", link: "https://x.com/i/status/901", postedAt: new Date(Date.now() - 3600e3).toISOString() },
      { fact: "Other handle link", handle: "alpha_desk", link: "https://x.com/other_wire/status/902", postedAt: new Date(Date.now() - 3600e3).toISOString() },
    ],
    earlyConfirmations: [{ signal: "Next month", date: "next month" }],
  }, { sessionId: "sess-one" }));
  const oNoFacts = run(env, ["--opposing"], "ok", { FAKE_GROK_SESSION_ID: "sess-one", FAKE_GROK_SESSION_LOG: oneSearchLog });
  expect(oNoFacts.code).toBe(1);
  expect(oNoFacts.err).toContain("zero valid facts");
  expect(notes(env)).toEqual([]);
  expect(readFileSync(acctFile, "utf8")).toBe(dueAccounts);
  expect(runs(env)[2]!.r).toMatchObject({ type: "opposing", exit: 1 });
  expect(runs(env)[2]!.r.error).toContain("zero valid facts");
});

test("company-accounts batch runs only for current holdings in morning and after-close and respects --stop-at", () => {
  const env = setup({ enabled: true, handles: ["alpha_desk"] });
  writeFileSync(join(env.data, "desk.config.json"), JSON.stringify({
    ibkr: { account: "DEMO-ACCT" },
    grokX: { bin: env.bin, enabled: true, handles: ["alpha_desk"] },
  }));
  const readingsDir = join(env.data, "account-readings");
  mkdirSync(readingsDir, { mode: 0o700 });
  const writeReading = (fetchedAt: string, positions: Record<string, unknown>[]) =>
    writeFileSync(join(readingsDir, `${fetchedAt.replaceAll(":", "-")}.json`), JSON.stringify({
      account: "DEMO-ACCT", fetchedAt, accounts: 1, baseCurrency: "EUR", netLiquidation: 10000, totalCash: 1000, fx: { USD: 1.05 },
      positions, fills: [],
    }), { mode: 0o600 });

  writeReading("2026-12-15T05:00:00.000Z", [
    { symbol: "ZZQ", secType: "STK", currency: "USD", quantity: 10, marketPrice: 100, marketValue: 1000, avgCost: 90, unrealizedPnl: 100 },
    { symbol: "SOLD", secType: "STK", currency: "USD", quantity: 0, marketPrice: 50, marketValue: 0, avgCost: 50, unrealizedPnl: 0 },
  ]);

  // Absent company-accounts.json: no company batch in morning or after-close.
  expect(run(env, ["--dry-run", "--type", "morning"]).out).not.toContain("--- company-accounts ---");
  expect(run(env, ["--dry-run", "--type", "after-close"]).out).not.toContain("--- company-accounts ---");

  mkdirSync(join(env.data, "grok-x"), { recursive: true, mode: 0o700 });
  writeFileSync(join(env.data, "grok-x", "company-accounts.json"), JSON.stringify([
    { symbol: "ZZQ", handle: "ZedqOfficial", verifiedFrom: "https://zedq.example/ir" },
    { symbol: "SOLD", handle: "SoldCorpX", verifiedFrom: "https://sold.example/ir" },
    { symbol: "GONE", handle: "GoneCorpX", verifiedFrom: "https://gone.example/ir" },
  ]), { mode: 0o600 });

  // Dry run includes only held ZZQ in morning and after-close (drops SOLD and GONE), omits in afternoon and evening.
  const dryMorning = run(env, ["--dry-run", "--type", "morning"]);
  expect(dryMorning.code).toBe(0);
  expect(dryMorning.out).toContain("--- company-accounts ---");
  expect(dryMorning.out).toContain("@ZedqOfficial (ZZQ)");
  expect(dryMorning.out).not.toContain("SoldCorpX");
  expect(dryMorning.out).not.toContain("GoneCorpX");
  expect(run(env, ["--dry-run", "--type", "after-close"]).out).toContain("--- company-accounts ---");
  expect(run(env, ["--dry-run", "--type", "afternoon"]).out).not.toContain("--- company-accounts ---");
  expect(run(env, ["--dry-run", "--type", "evening"]).out).not.toContain("--- company-accounts ---");

  // --stop-at skips the entire after-close run including the company-accounts batch.
  const usageFile = join(env.fake, "latest.json");
  writeFileSync(usageFile, JSON.stringify({
    at: new Date().toISOString(), plan: "PlanA", weeklyPct: 88, resetsAt: new Date(Date.now() + 864e5).toISOString(),
  }), { mode: 0o600 });
  const stopped = run(env, ["--type", "after-close", "--stop-at", "80"], "ok", { GROK_USAGE_LATEST: usageFile });
  expect(stopped.code).toBe(0);
  expect(calls(env)).toBe(0);

  // Live after-close run asks Grok only about held ZZQ alongside accounts and topics.
  writeFileSync(join(env.fake, "out-company"), answer({
    items: [{
      handle: "ZedqOfficial",
      postedAt: new Date(Date.now() - 18 * 3600e3).toISOString(),
      link: "https://x.com/ZedqOfficial/status/911",
      quote: "Regulatory approval granted; closing date set.",
      tickers: [],
      kind: "fact",
      lean: { ZZQ: "neutral" },
    }],
  }));
  const live = run(env, ["--type", "after-close"]);
  expect(live.code).toBe(0);
  const rec = runs(env).at(-1)!.r;
  expect(rec.batches.map((b: { name: string }) => b.name)).toEqual(["company-accounts", "accounts 1", "topics"]);
  expect(rec.batches[0]).toMatchObject({ handles: ["ZedqOfficial"], tickers: ["ZZQ"] });
  expect(rec.items.map((i: { statusId: string; tickers: string[] }) => [i.statusId, i.tickers])).toEqual([["911", ["ZZQ"]]]);

  // Once ZZQ is sold in a newer account reading, the company-accounts batch drops out without editing the file.
  writeReading("2026-12-16T05:00:00.000Z", [
    { symbol: "OTHR", secType: "STK", currency: "USD", quantity: 5, marketPrice: 50, marketValue: 250, avgCost: 40, unrealizedPnl: 50 },
  ]);
  expect(run(env, ["--dry-run", "--type", "morning"]).out).not.toContain("--- company-accounts ---");
});

async function runInProcess(env: Env, args: string[], deps: GrokXScriptDeps, extraEnv: Record<string, string | undefined> = {}) {
  const vars: Record<string, string | undefined> = {
    HOME: env.home,
    DESK_DATA_DIR: env.data,
    FAKE_GROK_DIR: env.fake,
    FAKE_GROK_MODE: "ok",
    DESK_HTTP_STATE_DIR: env.fake,
    DESK_HTTP_PACE_MS: "0",
    ...extraEnv,
  };
  const saved = new Map<string, string | undefined>();
  for (const [k, v] of Object.entries(vars)) {
    saved.set(k, process.env[k]);
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    return await main(args, deps);
  } finally {
    for (const [k, v] of saved) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

test("a throwing digest build falls back to the old headline and still saves the note", async () => {
  const env = setup({ enabled: true, handles: ["alpha_desk"] });
  writeFileSync(join(env.fake, "out"), answer({ items: [post("1201", 30)] }));
  const code = await runInProcess(env, ["--type", "afternoon"], {
    buildDigest: () => { throw new Error("digest boom"); },
  });
  expect(code).toBe(0);
  const [rec] = runs(env);
  expect(rec!.r.exit).toBe(0);
  expect(rec!.r.error).toBeUndefined();
  expect(rec!.r.digestError).toBe("digest boom");
  expect(rec!.r.note).toBeTruthy();

  const [note] = notes(env);
  expect(note).toContain('headline: "X posts via Grok: 1 new, 0 touch holdings"');
  expect(note).not.toContain("X digest:");
  expect(note).toContain("Unverified posts from X, gathered by Grok; check before acting.");
});

test("a throwing triage send is recorded in the run record and never marks the run failed", async () => {
  const env = setup({ enabled: true, handles: ["alpha_desk"] });
  writeFileSync(join(env.fake, "out"), answer({ items: [post("1301", 30)] }));
  const code = await runInProcess(env, ["--type", "afternoon"], {
    sendTriage: async () => { throw new Error("triage boom"); },
  });
  expect(code).toBe(0);
  const [rec] = runs(env);
  expect(rec!.r.exit).toBe(0);
  expect(rec!.r.error).toBeUndefined();
  expect(rec!.r.note).toBeTruthy();
  expect(rec!.r.triage).toEqual({ count: 0, delivery: "failed", error: "triage boom" });
  expect(notes(env)).toHaveLength(1);
});

test("real flow retries pending holding facts on the next run after writeGrokXRun marks them reported", async () => {
  const env = setup({ enabled: true, handles: ["alpha_desk"] });
  writeFileSync(join(env.data, "desk.config.json"), JSON.stringify({
    lead: "https://board.example/chat/100",
    watchTriage: "https://board.example/chat/200",
    ibkr: { account: "DEMO-ACCT" },
    grokX: { bin: env.bin, enabled: true, handles: ["alpha_desk"] },
  }));
  const readingsDir = join(env.data, "account-readings");
  mkdirSync(readingsDir, { mode: 0o700 });
  writeFileSync(join(readingsDir, "2026-12-15T05-00-00.000Z.json"), JSON.stringify({
    account: "DEMO-ACCT", fetchedAt: "2026-12-15T05:00:00.000Z", accounts: 1, baseCurrency: "EUR", netLiquidation: 10000, totalCash: 1000, fx: { USD: 1.05 },
    positions: [{ symbol: "ZZQ", secType: "STK", currency: "USD", quantity: 10, marketPrice: 100, marketValue: 1000, avgCost: 90, unrealizedPnl: 100 }],
    fills: [],
  }), { mode: 0o600 });

  // Run 1 finds holding fact 1401, but triage delivery fails; writeGrokXRun still records 1401 as reported.
  writeFileSync(join(env.fake, "out"), answer({ items: [post("1401", 30)] }));
  const sentPayloads: string[] = [];
  let accept = false;
  const sendTriage: typeof sendHoldingFactsToTriage = opts => sendHoldingFactsToTriage({
    ...opts,
    send: async (_link, text) => {
      sentPayloads.push(text);
      return accept ? "accepted" : "failed";
    },
  });

  const code1 = await runInProcess(env, ["--type", "afternoon"], { sendTriage }, { DESK_COPLORA_URL: "https://board.example" });
  expect(code1).toBe(0);
  expect(runs(env)[0]!.r.triage).toEqual({ count: 0, delivery: "failed", pending: 1 });
  expect(readTriageSent(env.data).pending.map(p => p.statusId)).toEqual(["1401"]);

  // Run 2 sees 1401 again (dropped as alreadyGiven) plus new fact 1402; triage sends both 1401 and 1402 and clears pending.
  await Bun.sleep(5);
  accept = true;
  writeFileSync(join(env.fake, "out"), answer({ items: [post("1401", 30), post("1402", 10)] }));
  const code2 = await runInProcess(env, ["--type", "evening"], { sendTriage }, { DESK_COPLORA_URL: "https://board.example" });
  expect(code2).toBe(0);
  const r2 = runs(env)[1]!.r;
  expect(r2.dropped.alreadyGiven).toBe(1);
  expect(r2.items.map((i: { statusId: string }) => i.statusId)).toEqual(["1402"]);
  expect(r2.triage).toEqual({ count: 2, delivery: "accepted" });
  expect(sentPayloads).toHaveLength(2);
  expect(sentPayloads[1]).toContain("https://x.com/alpha_desk/status/1401");
  expect(sentPayloads[1]).toContain("https://x.com/alpha_desk/status/1402");
  expect(readTriageSent(env.data).pending).toEqual([]);
  expect(Object.keys(readTriageSent(env.data).sent).sort()).toEqual(["1401", "1402"]);
});

test("saved afternoon run passes held company accounts to digest and triage without adding a company-accounts Grok batch", async () => {
  const env = setup({ enabled: true, handles: ["alpha_desk"] });
  writeFileSync(join(env.data, "desk.config.json"), JSON.stringify({
    lead: "https://board.example/chat/100",
    watchTriage: "https://board.example/chat/200",
    ibkr: { account: "DEMO-ACCT" },
    grokX: { bin: env.bin, enabled: true, handles: ["alpha_desk"] },
  }));
  const readingsDir = join(env.data, "account-readings");
  mkdirSync(readingsDir, { mode: 0o700 });
  writeFileSync(join(readingsDir, "2026-12-15T05-00-00.000Z.json"), JSON.stringify({
    account: "DEMO-ACCT", fetchedAt: "2026-12-15T05:00:00.000Z", accounts: 1, baseCurrency: "EUR", netLiquidation: 10000, totalCash: 1000, fx: { USD: 1.05 },
    positions: [{ symbol: "ZZQ", secType: "STK", currency: "USD", quantity: 10, marketPrice: 100, marketValue: 1000, avgCost: 90, unrealizedPnl: 100 }],
    fills: [],
  }), { mode: 0o600 });
  mkdirSync(join(env.data, "grok-x"), { recursive: true, mode: 0o700 });
  writeFileSync(join(env.data, "grok-x", "company-accounts.json"), JSON.stringify([
    { symbol: "ZZQ", handle: "ZedqOfficial", verifiedFrom: "https://zedq.example/ir" },
    { symbol: "GONE", handle: "GoneCorpX", verifiedFrom: "https://gone.example/ir" },
  ]), { mode: 0o600 });
  writeFileSync(join(env.fake, "out"), answer({ items: [post("1501", 30)] }));

  let digestAccounts: unknown;
  let triageAccounts: unknown;
  const code = await runInProcess(env, ["--type", "afternoon"], {
    buildDigest: input => {
      digestAccounts = input.companyAccounts;
      return { headline: "X digest: test.", text: "X digest: test.", wordCount: 3, hasLeans: false, crowd: [], picks: [], holdingFacts: [], macroMatches: [] };
    },
    sendTriage: async opts => {
      triageAccounts = opts.companyAccounts;
      return { status: "none", unsentCount: 0, sentIds: [], pendingCount: 0 };
    },
  });
  expect(code).toBe(0);
  expect(digestAccounts).toEqual([{ symbol: "ZZQ", handle: "ZedqOfficial", verifiedFrom: "https://zedq.example/ir" }]);
  expect(triageAccounts).toEqual([{ symbol: "ZZQ", handle: "ZedqOfficial", verifiedFrom: "https://zedq.example/ir" }]);
  expect(runs(env)[0]!.r.batches.map((b: { name: string }) => b.name)).toEqual(["accounts 1", "topics"]);
});

test("contrarian handles leave normal account batches, run in their own batch, note ignored entries, and round-trip via readContrarianPosts", () => {
  const env = setup({ enabled: true, handles: ["alpha_desk", "retail_fade"], contrarian: ["retail_fade", "ghost_fade"], canary: "alpha_desk" });

  const dry = run(env, ["--dry-run", "--type", "afternoon"]);
  expect(dry.code).toBe(0);
  expect(dry.out).toContain("Ignored contrarian handles (not in the effective followed set): @ghost_fade.");
  expect(dry.out).toContain("--- accounts 1 ---");
  expect(dry.out).toContain("--- contrarian ---");
  expect(dry.out.indexOf("--- accounts 1 ---")).toBeLessThan(dry.out.indexOf("--- contrarian ---"));
  expect(dry.out.indexOf("--- contrarian ---")).toBeLessThan(dry.out.indexOf("--- topics ---"));
  const accountsPrompt = dry.out.slice(dry.out.indexOf("--- accounts 1 ---"), dry.out.indexOf("--- contrarian ---"));
  expect(accountsPrompt).not.toContain("@retail_fade");
  const contrarianPrompt = dry.out.slice(dry.out.indexOf("--- contrarian ---"), dry.out.indexOf("--- topics ---"));
  expect(contrarianPrompt).toContain("@retail_fade");
  expect(contrarianPrompt).not.toContain("@alpha_desk");

  writeFileSync(join(env.fake, "out"), answer({
    items: [{ ...post("2101", 40), lean: { ZZQ: "bearish" } }],
  }));
  writeFileSync(join(env.fake, "out-contrarian"), answer({
    items: [
      { ...post("2101", 40), lean: { ZZQ: "bearish" } },
      {
        handle: "retail_fade",
        postedAt: new Date(Date.now() - 25 * 60e3).toISOString(),
        link: "https://x.com/retail_fade/status/2102",
        quote: "Loading weekly calls on ZZQ and YYW",
        tickers: ["ZZQ", "YYW"],
        kind: "opinion",
        lean: { ZZQ: "bullish", YYW: "bullish" },
        replies: { sampled: 20, bullish: 15, bearish: 3, neutral: 2, tickers: ["ZZQ", "YYW", "XXV"] },
      },
    ],
  }));

  const res = run(env, ["--type", "afternoon"]);
  expect(res.code).toBe(0);
  expect(res.err).toBe("");
  const rec = runs(env)[0]!.r;
  expect(rec.batches.map((b: { name: string }) => b.name)).toEqual(["accounts 1", "contrarian", "topics"]);
  expect(rec.ignoredContrarian).toEqual(["ghost_fade"]);

  const [note] = notes(env);
  expect(note).toContain("Contrarian accounts (fade signals, no tested edge):");
  expect(note).toContain("@retail_fade: bullish on ZZQ and YYW");
  expect(note).toContain("Top 20 replies: 15 bullish, 3 bearish, 2 neutral; they name ZZQ, YYW, XXV.");
  expect(note).toContain("Ignored contrarian handles (not in the effective followed set): @ghost_fade.");

  const savedContra = readContrarianPosts(env.data);
  expect(savedContra).toHaveLength(1);
  expect(savedContra[0]).toMatchObject({
    statusId: "2102",
    handle: "retail_fade",
    tickers: ["ZZQ", "YYW"],
    lean: { ZZQ: "bullish", YYW: "bullish" },
    replies: { sampled: 20, bullish: 15, bearish: 3, neutral: 2, tickers: ["ZZQ", "YYW", "XXV"] },
  });
});

test("ordinary followed posts cannot smuggle a fund table into a run, note or flow file", () => {
  const env = setup({ enabled: true, handles: ["alpha_desk"] });
  writeFileSync(join(env.fake, "out"), answer({ items: [post("4001", 2)], farside: [{
    date: "2026-12-11", funds: {}, totalUsdM: 123, link: "https://x.com/alpha_desk/status/4001", postedAt: "2026-12-11T21:15:00Z",
  }] }));
  expect(run(env).code).toBe(0);
  const daily = runs(env)[0]!.r;
  expect(daily.items).toHaveLength(1);
  expect(daily.farside).toEqual([]);
  expect(daily.jitterSeconds).toBeUndefined();
  expect(notes(env).join(" ")).not.toContain("Bitcoin funds' flows");
  expect(existsSync(join(env.data, "btc-fund-flows.json"))).toBe(false);
});

test("ordinary searches with a counted zero cannot import a plausible post or mark the whole read successful", () => {
  for (const partial of [false, true]) {
    const env = setup({ enabled: true, handles: ["alpha_desk"] });
    const path = join(env.fake, "none.jsonl");
    writeFileSync(path, JSON.stringify({ type: "message", text: "from memory" }) + "\n");
    writeFileSync(join(env.fake, "out"), answer({ items: [post("1001", 30)] }, { sessionId: "sess-zero" }));
    // No session evidence on the other batch tests the difference between unknown and a confirmed zero.
    writeFileSync(join(env.fake, "out-topics"), answer({ items: [] }, partial ? {} : { sessionId: "sess-zero" }));
    const r = run(env, [], "ok", { FAKE_GROK_SESSION_ID: "sess-zero", FAKE_GROK_SESSION_LOG: path });
    const record = runs(env)[0]!.r;
    expect(record.items).toEqual([]);
    expect(record.batches[0]).toMatchObject({ xSearches: 0, error: "X search did not run" });
    expect(record.missed).toContain("alpha_desk");
    expect(r.code).toBe(partial ? 0 : 1);
    if (!partial) expect(notes(env)).toEqual([]);
  }
});

test("retired flags add no batch in any enabled mode and a followed post never imports a structured table", () => {
  for (const args of [["--type","morning"], ["--type","afternoon"], ["--type","evening"],
      ["--after-close","--type","after-close"], ["--discover"], ["--opposing"]]) {
    const measure = (extra: string[]) => {
      const env = setup({ enabled: true, handles: ["FarsideUK", "beta_wire"], canary: "muted_probe" });
      const file = join(env.data, "btc-fund-flows.json");
      const original = JSON.stringify({ version: 1, source: "fixture", days: [] });
      writeFileSync(file, original);
      const item = { ...post("1001", 30), handle: "FarsideUK", link: "https://x.com/FarsideUK/status/1001" };
      writeFileSync(join(env.fake, "out"), answer({ items: [item],
        farside: [{ date: "2026-03-09", funds: { AAA: 1 }, totalUsdM: 1, postedAt: item.postedAt, link: item.link }] }));
      const r = run(env, [...args, ...extra]);
      const n = calls(env), prompts = Array.from({ length: n }, (_, i) => readFileSync(join(env.fake, "prompt-" + (i + 1)), "utf8"));
      expect(prompts.join("\n")).not.toMatch(/Farside Investors|muted_probe|totalUsdM/i);
      expect(readFileSync(file, "utf8")).toBe(original);
      if (args.includes("--type")) {
        expect(r.code).toBe(0);
        const record = runs(env)[0]!.r;
        expect(record.items.some((i: { handle: string }) => i.handle.toLowerCase() === "farsideuk")).toBe(true);
        expect(record.farside).toEqual([]);
        expect(record.batches.some((b: { name: string }) => b.name === "farside")).toBe(false);
      }
      return { code: r.code, n };
    };
    expect(measure(["--farside", "--jitter"])).toEqual(measure([]));
  }
});
