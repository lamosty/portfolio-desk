import { collectX } from "./fixtures/x-provider";
import { mkdtempXBudget as mkdtempSync } from "./fixtures/x-budget";
import { expect, test } from "bun:test";
import {cpSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { xBackfillPlanFromRecords } from "../src/data/x-feed";
import { XFeedStore, type XRecord } from "../src/data/x-feed-store";
import { parseXBackfillArgs } from "../scripts/backfill-x";

const now = Date.parse("2026-10-15T08:00:00Z"), uid = "12345";
const settings = { enabled: true, handles: ["fixture_a", "fixture_b"], monthlyBudgetUsd: 5, cadenceMinutes: 60 };
const history = (days = 60) => parseXBackfillArgs(["--handles", "fixture_a,fixture_b", "--days", String(days), "--dry-run"], now);
const fingerprint = (dir: string): unknown => readdirSync(dir).sort().map(name => {
  const p = join(dir, name), s = statSync(p);
  return [name, s.mode, s.isDirectory() ? fingerprint(p) : readFileSync(p).toString("base64")];
});
async function records(root: string) {
  const store = new XFeedStore(root, true);
  try { expect(await store.lock(new AbortController().signal)).toBe(true); return store.load(() => {}, false); }
  finally { await store.close(); }
}

test("60-day preflight cannot enable an unverified paid 60-day request", () => {
  expect(history().startTime).toBe("2026-08-16T08:00:01.000Z");
  expect(() => parseXBackfillArgs(["--handles", "fixture_a", "--days", "60"], now)).toThrow();
  expect(() => history(61)).toThrow();
  expect(() => history(0)).toThrow();
  const plan = xBackfillPlanFromRecords([], settings, history(), now);
  expect(plan).toMatchObject({ dryRun: true, paidRequestsMade: 0, plannedInitialRequests: 4, requestsUpperBound: 42, exactRequestCount: null, exactCostUsd: null, totalCostUpperBoundUsd: null, paidExecutionSupportsRequestedWindow: false });
  expect(plan.accounts[0]).toMatchObject({ lookupRequests: 1, uncoveredIntervals: 1, timelineRequestsUpperBound: 20, knownPostUserCostUpperBoundUsd: 4.01 });
  expect(plan.unpricedResources).toEqual([]);
  expect(() => xBackfillPlanFromRecords([], settings, { ...history(), handles: ["not_configured"] }, now)).toThrow();
});

test("validated store coverage and lost paid responses determine planning before any further read", async () => {
  const root = mkdtempSync(join(tmpdir(), "desk-x-plan-"));
  try {
    const result = await collectX({ dataDir: root, settings: { ...settings, handles: ["fixture_a"] }, wallNow: () => now,
      getToken: () => "synthetic-preflight-credential", fetch: (async (input: any) => {
        const u = new URL(input);
        return u.pathname.includes("/by/username/") ? Response.json({ data: { id: uid, username: "fixture_a" } }) : Response.json({ data: [], meta: { result_count: 0 } });
      }) as typeof fetch });
    expect(result.status).toBe("complete");
    const saved = await records(root), plan = xBackfillPlanFromRecords(saved, settings, history(), now);
    expect(plan.accounts[0]).toMatchObject({ lookupRequests: 0, uncoveredIntervals: 1, initialTimelineRequests: 1 });
    expect(plan.currentMonthKnownCostUsd).toBe(.01);
    const window = { handles: ["fixture_a"], startTime: history(7).startTime };
    expect(await collectX({ dataDir: root, settings, wallNow: () => now, backfill: window,
      getToken: () => "synthetic-preflight-credential", fetch: (async () => { throw new Error("Synthetic response loss."); }) as unknown as typeof fetch })).toMatchObject({ status: "partial", requests: 1 });
    const lost = xBackfillPlanFromRecords(await records(root), settings, history(), now);
    expect(lost.accounts[0]).toMatchObject({ blocked: "unreconciled_paid_response", timelineRequestsUpperBound: 0, initialTimelineRequests: 0 });
    expect(lost.currentMonthKnownCostUsd).toBe(.51);
    const invalid = [...saved, { version: 1, sequence: saved.length + 1, previous: "", digest: "", event: { type: "unknown-event" } }] as XRecord[];
    expect(() => xBackfillPlanFromRecords(invalid, settings, history(), now)).toThrow();
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("actual CLI dry-run on a copied store leaves its journal and media byte-identical without credentials", async () => {
  const root = mkdtempSync(join(tmpdir(), "desk-x-plan-cli-")), copy = mkdtempSync(join(tmpdir(), "desk-x-plan-copy-"));
  try {
    const store = new XFeedStore(root);
    expect(await store.lock(new AbortController().signal)).toBe(true); store.load(() => {}); await store.close();
    cpSync(join(root, "x-feed"), join(copy, "x-feed"), { recursive: true, preserveTimestamps: true });
    writeFileSync(join(copy, "desk.config.json"), JSON.stringify({ xFeed: settings, omlDir: "empty" }));
    const before = fingerprint(join(copy, "x-feed"));
    const child = Bun.spawn([process.execPath, "scripts/backfill-x.ts", "--handles", "fixture_a,fixture_b", "--days", "60", "--dry-run"], {
      cwd: resolve(import.meta.dir, ".."), env: { TMPDIR: process.env.TMPDIR!, DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!, PATH: process.env.PATH!, HOME: copy, DESK_DATA_DIR: copy }, stdout: "pipe", stderr: "pipe",
    });
    const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect(code).toBe(0); expect(err).toBe("");
    expect(JSON.parse(out)).toMatchObject({ dryRun: true, paidRequestsMade: 0, exactCostUsd: null, plannedInitialRequests: 4 });
    expect(fingerprint(join(copy, "x-feed"))).toEqual(before);
    expect(fingerprint(join(root, "x-feed"))).toEqual(before);
  } finally { rmSync(root, { recursive: true, force: true }); rmSync(copy, { recursive: true, force: true }); }
});
