import { afterEach, describe, expect, test } from "bun:test";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Each case runs desk processes (test/fixtures/budget-probe.ts) against fresh temp desk and OML data
// directories and explicit synthetic private settings: a 5-credit budget and 3-credit floor.
const ROOT = join(import.meta.dir, "..");
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "desk-budget-"));
  dirs.push(dir);
  const p = { desk: join(dir, "desk"), oml: join(dir, "oml"), calls: join(dir, "calls.txt") };
  mkdirSync(join(p.desk, "logs"), { recursive: true });
  mkdirSync(join(p.oml, "data", "provider-usage", "marketdata-app"), { recursive: true });
  writeFileSync(join(p.desk, "desk.config.json"), JSON.stringify({ marketdata: { dailyBudget: 5, reserveFloor: 3 } }));
  const iso = (msAgo: number) => new Date(Date.now() - msAgo).toISOString();
  return {
    iso,
    /** A desk ledger row, as logged before or after this change. */
    desk: (row: Record<string, unknown>) => appendFileSync(join(p.desk, "logs", "marketdata.jsonl"), JSON.stringify(row) + "\n"),
    /** A row of OML's own provider-usage ledger (one file per UTC day). */
    oml: (observedAt: string, remaining: number, resetsAt: string) =>
      appendFileSync(join(p.oml, "data", "provider-usage", "marketdata-app", `${observedAt.slice(0, 10)}.jsonl`), JSON.stringify({ schemaVersion: 1, providerId: "marketdata-app", capability: "market.daily-bars.v1", observedAt, unit: "credits", limit: 100, remaining, consumed: 1, resetsAt }) + "\n"),
    calls: () => (existsSync(p.calls) ? readFileSync(p.calls, "utf8").trim().split("\n").filter(Boolean).length : 0),
    run: async (processes: number, quotes: number, outageReset = "") => {
      const env = { ...process.env, OUTAGE_RESET: outageReset, DESK_DATA_DIR: p.desk, OML_DIR: p.oml, MARKETDATA_API_TOKEN: "test-token", CALLS_FILE: p.calls, QUOTES: String(quotes), START_AT: String(processes > 1 ? Date.now() + 1500 : 0) };
      const procs = Array.from({ length: processes }, () => Bun.spawn(["bun", "test/fixtures/budget-probe.ts"], { cwd: ROOT, env, stdout: "pipe", stderr: "pipe" }));
      return Promise.all(procs.map(async (proc) => JSON.parse((await new Response(proc.stdout).text()).trim().split("\n").at(-1)!) as { ok: number; errors: string[] }));
    },
  };
}
const inHours = (h: number) => new Date(Date.now() + h * 3600_000).toISOString();

describe("desk data budget", () => {
  test("parallel requests in one process can't overrun it", async () => {
    const s = setup();
    s.desk({ at: s.iso(60_000), path: "/seed", status: 200, consumed: 4 });
    const [out] = await s.run(1, 4);
    expect(out!.ok).toBe(1);
    expect(s.calls()).toBe(1);
  });

  test("two desk processes can't both take the last credit", async () => {
    const s = setup();
    s.desk({ at: s.iso(60_000), path: "/seed", status: 200, consumed: 4 });
    const outs = await s.run(2, 1);
    expect(outs.reduce((a, o) => a + o.ok, 0)).toBe(1);
    expect(s.calls()).toBe(1);
  });
});

describe("account floor shared with OML", () => {
  test("a balance under the floor today, seen by OML, stops the desk", async () => {
    const s = setup();
    s.oml(s.iso(60_000), 2, inHours(5));
    const [out] = await s.run(1, 1);
    expect(s.calls()).toBe(0);
    expect(out!.errors[0]).toContain("configured reserve");
  });

  test("a low balance from before the provider's daily reset doesn't lock the desk out", async () => {
    const s = setup();
    s.oml(s.iso(20 * 3600_000), 2, inHours(-2)); // yesterday's window
    s.desk({ at: s.iso(3600_000), path: "/old", status: 200, consumed: 1, remaining: 2 }); // logged without a reset time
    const [out] = await s.run(1, 1);
    expect(out!.ok).toBe(1);
    expect(s.calls()).toBe(1);
  });

  test("the newest reading of the day wins, whoever made it", async () => {
    const s = setup();
    s.desk({ at: s.iso(3600_000), path: "/q", status: 200, consumed: 1, remaining: 2, reset: inHours(5) });
    s.oml(s.iso(60_000), 90, inHours(5));
    const [out] = await s.run(1, 1);
    expect(out!.ok).toBe(1);
  });
});


test("two collection processes cannot both reserve the last outage-day credit", async () => {
  const s = setup(), reset = inHours(5);
  s.desk({ at: s.iso(60_000), consumed: 1999, purpose: "outage-bars", providerDay: reset, remaining: 5000, reset });
  const outs = await s.run(2, 1, reset);
  expect(outs.reduce((n, out) => n + out.ok, 0)).toBe(1);
  expect(s.calls()).toBe(1);
});
