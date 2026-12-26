import { test, expect } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { recentJobs } from "../src/web/jobs";

test("dashboard reads the runner ledger, preserves exits and excludes arbitrary record fields", () => {
  const dir = mkdtempSync(join(tmpdir(), "desk-jobs-ledger-"));
  try {
    mkdirSync(join(dir, "logs"));
    const codes = [0, 3, 124, 7];
    const records = Array.from({ length: 55 }, (_, i) => ({ job: "newswatch", startedAt: new Date(Date.UTC(2026, 8, 1, 0, i)).toISOString(), endedAt: new Date(Date.UTC(2026, 8, 1, 0, i, 30)).toISOString(), engine: "codex", model: "fixture", exitCode: codes[i % 4], marketDataCredits: i % 4 ? 1 : null, secret: "UNEXPOSED_FIXTURE", notePaths: ["UNEXPOSED_FIXTURE"], logFile: `job-newswatch-2026-09-01T00-00-00-${i}.log` }));
    const file = join(dir, "logs/runs.jsonl"), before = records.map(r => JSON.stringify(r)).join("\n") + '\n{"partial":';
    writeFileSync(file, before);
    const result = recentJobs(dir);
    expect(result).toMatchObject({ total: 55, returned: 50, omitted: 5, unreadable: 1 });
    expect(result.runs[0]).toMatchObject({ job: "newswatch", start: records[54]!.startedAt, end: records[54]!.endedAt, startBasis: "logged", outcome: "timeout", exitCode: 124, marketDataCredits: 1 });
    expect(new Set(result.runs.map(r => r.outcome))).toEqual(new Set(["ok", "alert", "timeout", "failed"]));
    expect(JSON.stringify(result)).not.toContain("UNEXPOSED_FIXTURE");
    expect(readFileSync(file, "utf8")).toBe(before);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a later bold rejection cannot replace the report's actual call", async () => {
  const { splitReport } = await import(`${import.meta.dir}/../web/js/notes.js`);
  expect(splitReport("Call: Buy the stronger business.\n\n**Rejected: sell the index.**").call).toBe("Buy the stronger business.");
  expect(splitReport("Buy the stronger business.\n\n**Rejected: sell the index.**").call).toBe("Buy the stronger business.");
});
