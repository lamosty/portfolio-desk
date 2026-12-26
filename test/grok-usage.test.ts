import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  acquireGrokUsageLock, appendGrokUsageHistory, currentWeekUsage, formatUsageMeasure,
  grokUsageDir, grokUsageHistoryPath, grokUsageLatestPath, isGrokPaneReady, parseResetTime,
  parseUsagePane, readGrokUsageHistory, readLatestGrokUsage, writeGrokUsageLatest,
  type GrokUsageEntry,
} from "../src/data/grok-usage";
import { measure } from "../scripts/grok-x-measure";

const repo = resolve(import.meta.dir, "..");
const dirs: string[] = [];
const temp = () => { const d = mkdtempSync(join(tmpdir(), "desk-grok-usage-")); dirs.push(d); return d; };
const mode = (file: string) => statSync(file).mode & 0o777;
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

const NOW = Date.parse("2026-12-16T06:15:00Z");

describe("usage pane parsing", () => {
  test("parses reset dates across 24h, AM/PM, year boundary and timezones", () => {
    expect(parseResetTime("Dec 21, 22:05 CET", NOW)).toBe("2026-12-21T21:05:00.000Z");
    expect(parseResetTime("Mon, Dec 21, 10:05 PM CET", NOW)).toBe("2026-12-21T21:05:00.000Z");
    expect(parseResetTime("2026-12-21, 21:05 UTC", NOW)).toBe("2026-12-21T21:05:00.000Z");
    expect(parseResetTime("Dec 21, 22:05", NOW, "Europe/Berlin")).toBe("2026-12-21T21:05:00.000Z");
    expect(parseResetTime("Jan 4, 22:05 CET", Date.parse("2026-12-29T10:00:00Z"))).toBe("2027-01-04T21:05:00.000Z");
    expect(parseResetTime("Dec 21 at 21:05 +00:00", NOW)).toBe("2026-12-21T21:05:00.000Z");
    expect(parseResetTime("21 Dec, 22:05 (Europe/Berlin)", NOW)).toBe("2026-12-21T21:05:00.000Z");
    expect(parseResetTime("unreadable text", NOW)).toBeUndefined();
  });

  test("extracts plan, weekly % and reset time across plain, boxed and wrapped layouts", () => {
    const plain = "Usage\nWeekly limit (ExamplePlan) 41%\nResets: Dec 21, 22:05 CET\n";
    expect(parseUsagePane(plain, NOW)).toEqual({
      ok: true, plan: "ExamplePlan", weeklyPct: 41, resetsAt: "2026-12-21T21:05:00.000Z",
    });

    const boxed = [
      "\x1b[36m┌────────────────────────────────────────┐\x1b[0m",
      "│ Weekly limit (Sample Pro) ████░░ 56.5% │",
      "│ Resets: Mon Dec 21, 10:05 PM CET       │",
      "└────────────────────────────────────────┘",
    ].join("\n");
    expect(parseUsagePane(boxed, NOW)).toEqual({
      ok: true, plan: "Sample Pro", weeklyPct: 56.5, resetsAt: "2026-12-21T21:05:00.000Z",
    });

    const wrapped = "Weekly limit (TierA)\n  ██████████░░░░  73% used\nResets: Dec 21, 21:05 UTC";
    expect(parseUsagePane(wrapped, NOW)).toEqual({
      ok: true, plan: "TierA", weeklyPct: 73, resetsAt: "2026-12-21T21:05:00.000Z",
    });
  });

  test("parse failures return fixed safe reasons and never leak pane text", () => {
    const secret = "PRIVATE-ACCOUNT-TOKEN-9999";
    for (const [pane, expected] of [
      [`Account: ${secret}\nNothing here`, "weekly limit line not found"],
      [`Account: ${secret}\nWeekly limit (TierA) 150%\nResets: Dec 21, 21:05 UTC`, "weekly percentage out of range"],
      [`Account: ${secret}\nWeekly limit (TierA) 30%\n`, "reset line not found"],
      [`Account: ${secret}\nWeekly limit (TierA) 30%\nResets: someday soon`, "reset time unreadable"],
    ] as const) {
      const r = parseUsagePane(pane, NOW);
      expect(r.ok).toBe(false);
      if (!r.ok) {
        expect(r.error).toBe(expected);
        expect(r.error).not.toContain(secret);
      }
    }
  });

  test("detects ready CLI prompts", () => {
    expect(isGrokPaneReady("   \n  ")).toBe(false);
    expect(isGrokPaneReady("Grok Build\n> ")).toBe(true);
    expect(isGrokPaneReady("grok-4.7 ready\n❯ ")).toBe(true);
  });
});

describe("lock, store and current-week check", () => {
  test("takes over a dead pid lock, waits for a live lock, and returns undefined on timeout", async () => {
    const d = temp(), lock = join(d, "lock");
    writeFileSync(lock, "999999999\n");
    const release = await acquireGrokUsageLock(lock, { waitMs: 200, pollMs: 10 });
    expect(release).toBeFunction();
    expect(mode(lock)).toBe(0o600);

    // Busy while held by current pid.
    const timedOut = await acquireGrokUsageLock(lock, { waitMs: 40, pollMs: 10 });
    expect(timedOut).toBeUndefined();

    // Waiting caller acquires as soon as first releases.
    setTimeout(() => release!(), 30);
    const second = await acquireGrokUsageLock(lock, { waitMs: 500, pollMs: 10 });
    expect(second).toBeFunction();
    second!();
    expect(existsSync(lock)).toBe(false);
  });

  test("latest.json and history.jsonl keep mode 600 inside mode 700 folders; expired resetsAt is ignored", () => {
    const d = temp(), dir = join(d, "usage");
    const latest = join(dir, "latest.json"), history = join(dir, "history.jsonl");
    const active = { at: "2026-12-16T06:15:00.000Z", plan: "TierA", weeklyPct: 32, resetsAt: "2026-12-21T21:05:00.000Z" };
    writeGrokUsageLatest(latest, active);
    appendGrokUsageHistory(history, active);
    appendGrokUsageHistory(history, { at: "2026-12-16T07:00:00.000Z", error: "reset line not found" });
    expect(mode(dir)).toBe(0o700);
    expect(mode(latest)).toBe(0o600);
    expect(mode(history)).toBe(0o600);
    expect(readLatestGrokUsage(latest)).toEqual(active);
    expect(currentWeekUsage(NOW, latest)).toEqual(active);
    expect(currentWeekUsage(Date.parse("2026-12-21T21:05:00.000Z"), latest)).toBeUndefined();
    expect(currentWeekUsage(Date.parse("2026-12-22T00:00:00.000Z"), latest)).toBeUndefined();
    expect(readGrokUsageHistory(history)).toHaveLength(2);

    const env = { HOME: d, GROK_USAGE_DIR: dir, GROK_USAGE_LATEST: join(d, "alt-latest.json"), GROK_USAGE_HISTORY: join(d, "alt-hist.jsonl") };
    expect(grokUsageDir(env)).toBe(dir);
    expect(grokUsageLatestPath(env)).toBe(join(d, "alt-latest.json"));
    expect(grokUsageHistoryPath(env)).toBe(join(d, "alt-hist.jsonl"));
  });
});

// Fake tmux and fake grok scripts on PATH for end-to-end script tests.
const FAKE_TMUX = String.raw`#!/bin/sh
state="$FAKE_TMUX_DIR"
cmd="$1"; shift
printf '%s %s\n' "$cmd" "$*" >> "$state/tmux.log"
case "$cmd" in
  new-session)
    session=""; cwd=""
    while [ $# -gt 0 ]; do
      case "$1" in
        -s) session="$2"; shift 2 ;;
        -c) cwd="$2"; shift 2 ;;
        --) shift; break ;;
        -x|-y) shift 2 ;;
        -d) shift ;;
        *) shift ;;
      esac
    done
    printf '%s' "$session" > "$state/session"
    ls -A "$cwd" > "$state/cwd-listing"
    printf '%s\n' "$@" > "$state/launch-args"
    if [ "$1" = "env" ]; then
      shift
      while [ $# -gt 0 ]; do
        case "$1" in
          *=*) printf '%s\n' "$1" >> "$state/grok-env"; shift ;;
          *) break ;;
        esac
      done
    fi
    "$1" --fake-init "$state"
    echo "ready" > "$state/stage"
    exit 0
    ;;
  capture-pane)
    stage=$(cat "$state/stage" 2>/dev/null || echo "")
    if [ "$FAKE_TMUX_MODE" = "refuse" ]; then
      echo "This version of Grok (2.0.1) is newer than the maximum allowed by your organization (1.999.999)."
      exit 0
    fi
    if [ "$stage" = "usage" ]; then
      cat "$state/usage-pane"
    else
      cat "$state/ready-pane"
    fi
    exit 0
    ;;
  send-keys)
    for a in "$@"; do
      if [ "$a" = "/usage" ]; then echo "typed" > "$state/sent-usage"; fi
      if [ "$a" = "Enter" ]; then
        if [ -f "$state/sent-usage" ]; then echo "usage" > "$state/stage"; fi
      fi
    done
    exit 0
    ;;
  kill-session)
    printf '%s\n' "$*" >> "$state/killed"
    exit 0
    ;;
  *)
    exit 1
    ;;
esac
`;

const FAKE_GROK = String.raw`#!/bin/sh
if [ "$1" = "--fake-init" ]; then
  echo "started" > "$2/grok-started"
fi
exit 0
`;

function setupMeter(o: { mode?: string; usagePane?: string; signedIn?: boolean } = {}) {
  const base = temp();
  const home = join(base, "home"), binDir = join(base, "bin"), state = join(base, "state"), usageDir = join(base, "usage");
  for (const d of [home, binDir, state, usageDir]) mkdirSync(d);
  writeFileSync(join(binDir, "tmux"), FAKE_TMUX); chmodSync(join(binDir, "tmux"), 0o755);
  writeFileSync(join(binDir, "grok"), FAKE_GROK); chmodSync(join(binDir, "grok"), 0o755);
  writeFileSync(join(state, "ready-pane"), "Grok Build\n> \n");
  writeFileSync(join(state, "usage-pane"), o.usagePane ?? "Weekly limit (PlanA) 32%\nResets: Dec 21, 22:05 CET\n");
  if (o.signedIn !== false) { mkdirSync(join(home, ".grok")); writeFileSync(join(home, ".grok", "auth.json"), "", { mode: 0o600 }); }
  const env: Record<string, string> = {
    PATH: `${binDir}:${process.env.PATH ?? ""}`,
    HOME: home,
    GROK_USAGE_DIR: usageDir,
    FAKE_TMUX_DIR: state,
    FAKE_TMUX_MODE: o.mode ?? "ok",
    GROK_USAGE_POLL_MS: "10",
    GROK_USAGE_READY_TIMEOUT_MS: "200",
    GROK_USAGE_PANEL_TIMEOUT_MS: "120",
    GROK_USAGE_LOCK_WAIT_MS: "60",
  };
  return { base, home, binDir, state, usageDir, env };
}

function runMeter(env: Record<string, string>, args: string[] = []) {
  const r = Bun.spawnSync([process.execPath, "scripts/grok-usage.ts", ...args], { cwd: repo, env: { TMPDIR: process.env.TMPDIR!, ...env } });
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
}

describe("scripts/grok-usage.ts end-to-end", () => {
  test("reads /usage via tmux in an empty dir, kills only its session, writes 600 files outside ~/.oml-desk", () => {
    const f = setupMeter();
    const latestOverride = join(f.base, "custom", "latest.json");
    const historyOverride = join(f.base, "custom", "history.jsonl");
    const r = runMeter({ ...f.env, GROK_USAGE_LATEST: latestOverride, GROK_USAGE_HISTORY: historyOverride });
    expect(r.code).toBe(0);
    expect(r.err).toBe("");
    expect(r.out).toContain("Grok usage: PlanA 32%");

    const session = readFileSync(join(f.state, "session"), "utf8");
    expect(session).toMatch(/^grok-usage-\d+$/);
    expect(readFileSync(join(f.state, "cwd-listing"), "utf8")).toBe("");
    expect(readFileSync(join(f.state, "grok-started"), "utf8").trim()).toBe("started");
    const grokEnv = readFileSync(join(f.state, "grok-env"), "utf8");
    for (const key of ["GROK_CLAUDE_AGENTS_ENABLED=0", "GROK_CLAUDE_HOOKS_ENABLED=0", "GROK_CLAUDE_MCPS_ENABLED=0", "GROK_REQUIRED_MAXIMUM_VERSION=1.999.999"]) {
      expect(grokEnv).toContain(key);
    }
    const tmuxLog = readFileSync(join(f.state, "tmux.log"), "utf8");
    expect(tmuxLog).not.toContain("kill-server");
    expect(tmuxLog).toContain(`capture-pane -p -t =${session}:`);
    expect(tmuxLog).toContain(`send-keys -t =${session}: -l /usage`);
    expect(readFileSync(join(f.state, "killed"), "utf8").trim()).toBe(`-t =${session}`);
    expect(readdirSync(join(f.usageDir, "tmp"))).toEqual([]);
    expect(existsSync(join(f.usageDir, "lock"))).toBe(false);
    expect(existsSync(join(f.home, ".oml-desk"))).toBe(false);

    expect(mode(latestOverride)).toBe(0o600);
    expect(mode(historyOverride)).toBe(0o600);
    expect(mode(join(f.base, "custom"))).toBe(0o700);
    const latest = JSON.parse(readFileSync(latestOverride, "utf8"));
    expect(latest).toMatchObject({ plan: "PlanA", weeklyPct: 32 });
    expect(Number.isFinite(Date.parse(latest.at))).toBe(true);
    expect(Number.isFinite(Date.parse(latest.resetsAt))).toBe(true);
    const lines = readFileSync(historyOverride, "utf8").trim().split("\n");
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]!)).toEqual(latest);
  });

  test("parse failure leaves latest.json untouched, logs safe error without pane text and kills session", () => {
    const secret = "ACCOUNT-PRIVATE-DATA-7777";
    const f = setupMeter({ usagePane: `Signed in as ${secret}\nSomething unexpected\n` });
    const prev = { at: "2026-12-15T06:00:00.000Z", plan: "PlanA", weeklyPct: 20, resetsAt: "2026-12-21T21:05:00.000Z" };
    writeGrokUsageLatest(join(f.usageDir, "latest.json"), prev);

    const r = runMeter(f.env);
    expect(r.code).toBe(1);
    expect(r.err).not.toContain(secret);
    expect(JSON.parse(readFileSync(join(f.usageDir, "latest.json"), "utf8"))).toEqual(prev);
    const histRaw = readFileSync(join(f.usageDir, "history.jsonl"), "utf8");
    expect(histRaw).not.toContain(secret);
    const entry = JSON.parse(histRaw.trim());
    expect(entry.error).toContain("weekly limit line not found");
    expect(existsSync(join(f.state, "killed"))).toBe(true);
    expect(readdirSync(join(f.usageDir, "tmp"))).toEqual([]);
  });

  test("busy lock exits 0 with busy without starting tmux", () => {
    const f = setupMeter();
    writeFileSync(join(f.usageDir, "lock"), `${process.pid}\n`);
    const r = runMeter(f.env);
    expect(r.code).toBe(0);
    expect(r.out.trim()).toBe("busy");
    expect(existsSync(join(f.state, "tmux.log"))).toBe(false);
  });

  test("skips cleanly when not signed in or CLI version is refused", () => {
    const noAuth = setupMeter({ signedIn: false });
    const r1 = runMeter(noAuth.env);
    expect(r1.code).toBe(0);
    expect(r1.out).toContain("not signed in");

    const refused = setupMeter({ mode: "refuse" });
    const r2 = runMeter(refused.env);
    expect(r2.code).toBe(0);
    expect(r2.out).toContain("skipped");
    expect(existsSync(join(refused.state, "killed"))).toBe(true);
  });
});

describe("measurement with weekly usage history", () => {
  test("reports latest weekly % and per-day changes including resets and shared-plan notice", () => {
    const history: GrokUsageEntry[] = [
      { at: "2026-12-14T22:30:00.000Z", plan: "PlanA", weeklyPct: 12, resetsAt: "2026-12-21T21:05:00.000Z" },
      { at: "2026-12-15T06:50:00.000Z", plan: "PlanA", weeklyPct: 18, resetsAt: "2026-12-21T21:05:00.000Z" },
      { at: "2026-12-15T22:30:00.000Z", plan: "PlanA", weeklyPct: 26, resetsAt: "2026-12-21T21:05:00.000Z" },
      { at: "2026-12-16T06:50:00.000Z", error: "reset line not found" },
      { at: "2026-12-16T15:20:00.000Z", plan: "PlanA", weeklyPct: 32, resetsAt: "2026-12-21T21:05:00.000Z" },
      { at: "2026-12-21T19:10:00.000Z", plan: "PlanA", weeklyPct: 80, resetsAt: "2026-12-21T21:05:00.000Z" },
      { at: "2026-12-21T22:30:00.000Z", plan: "PlanA", weeklyPct: 5, resetsAt: "2026-12-28T21:05:00.000Z" },
    ];
    const lines = formatUsageMeasure(history, "2026-12-15", "2026-12-21");
    expect(lines).toEqual([
      "Weekly usage (includes other projects sharing the same Grok plan):",
      "Latest: PlanA 5% at 2026-12-21T22:30:00.000Z (resets 2026-12-28T21:05:00.000Z).",
      "2026-12-15: 12% -> 26% (+14%, 2 readings).",
      "2026-12-16: 26% -> 32% (+6%, 1 reading).",
      "2026-12-21: 32% -> 80% (+48%), reset -> 5% (+5%) (total +53%, 2 readings).",
    ]);
    const report = measure([], "2026-12-15", "2026-12-16", history);
    expect(report).toContain("Weekly usage (includes other projects sharing the same Grok plan):");
    expect(report).toContain("2026-12-15: 12% -> 26% (+14%, 2 readings).");
  });
});
