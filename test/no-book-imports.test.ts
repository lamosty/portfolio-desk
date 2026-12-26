import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import {
  AGREEMENTS_ACTIVATE_JOURNAL,
  AGREEMENTS_ROLLBACK_JOURNAL,
  checkAgreementsReleaseGate,
  emptyAgreementsStore,
  initAgreements,
  readAgreements,
  recoverAgreements,
} from "../src/agreements";
import { runAgreementsCli } from "../scripts/agreements-write";

const REPO = join(import.meta.dir, "..");
const dirs: string[] = [];
function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), "desk-nobook-"));
  dirs.push(dir);
  return dir;
}
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

function walkTs(dir: string): string[] {
  const out: string[] = [];
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, ent.name);
    if (ent.isDirectory()) out.push(...walkTs(full));
    else if (ent.isFile() && /\.(?:ts|tsx|js|mjs)$/.test(ent.name)) out.push(full);
  }
  return out;
}

test("deleted Book modules and scripts no longer exist in the repository", () => {
  for (const rel of [
    "src/book.ts",
    "src/now-page.ts",
    "src/book-fences.ts",
    "src/angles-apply.ts",
    "src/book-step-trigger.ts",
    "scripts/now-page.ts",
    "scripts/check-first-page.ts",
  ]) {
    expect(existsSync(join(REPO, rel)), `${rel} should be deleted`).toBe(false);
  }
});

test("zero files in src, scripts, or test import deleted Book modules", () => {
  const selfRel = "test/no-book-imports.test.ts";
  const banned = /(?:\bfrom\s+|import\s*\(\s*)['"](?:\.\.?\/)+(?:(?:src|scripts)\/)?(?:book|now-page|book-fences|angles-apply|book-step-trigger|check-first-page)['"]/;
  const offenders: string[] = [];
  for (const dir of ["src", "scripts", "test"]) {
    for (const file of walkTs(join(REPO, dir))) {
      const rel = relative(REPO, file);
      if (rel === selfRel) continue;
      const content = readFileSync(file, "utf8");
      if (banned.test(content)) offenders.push(rel);
    }
  }
  expect(offenders).toEqual([]);
});

test("config tolerates legacy bookDir and nowPage keys in desk.config.json without exposing bookDir", () => {
  const dir = tempDir();
  writeFileSync(join(dir, "desk.config.json"), JSON.stringify({
    benchmark: "SPY",
    bookDir: join(dir, "book"),
    nowPage: { groups: [{ name: "Legacy group", symbols: ["FICX"], capPct: 25 }] },
    marketdata: { dailyBudget: 0 },
  }));
  const proc = Bun.spawnSync([process.execPath, "-e", `
    const { config } = await import("./src/config");
    const cfg = config();
    console.log(JSON.stringify({ dataDir: cfg.dataDir, benchmark: cfg.benchmark }));
  `], {
    cwd: REPO,
    env: { ...process.env, DESK_DATA_DIR: dir, DESK_ENV_FILE: join(dir, "absent.env") },
  });
  expect(proc.exitCode, proc.stderr.toString()).toBe(0);
  expect(JSON.parse(proc.stdout.toString())).toEqual({ dataDir: dir, benchmark: "SPY" });
  const configSrc = readFileSync(join(REPO, "src/config.ts"), "utf8");
  expect(configSrc).not.toContain("bookDir");
  expect(configSrc).not.toContain("nowPage");
});

test("agreements fail closed on leftover transition journals and CLI retires stage/activate/rollback", () => {
  for (const journal of [AGREEMENTS_ACTIVATE_JOURNAL, AGREEMENTS_ROLLBACK_JOURNAL]) {
    const dir = tempDir();
    initAgreements(dir, emptyAgreementsStore("2027-04-06T12:00:00Z"), {
      actor: "test", source: "synthetic", now: "2027-04-06T12:00:00Z",
    });
    writeFileSync(join(dir, journal), JSON.stringify({ version: 1, stale: true }));
    expect(readAgreements(dir).ok).toBe(false);
    expect(() => recoverAgreements(dir)).toThrow();
    expect(checkAgreementsReleaseGate(dir).ok).toBe(false);
  }
  const dir = tempDir();
  initAgreements(dir, emptyAgreementsStore("2027-04-06T12:00:00Z"), {
    actor: "test", source: "synthetic", now: "2027-04-06T12:00:00Z",
  });
  for (const cmd of ["stage", "activate", "rollback"]) {
    expect(runAgreementsCli([cmd, "--root", dir])).toBe(2);
  }
  expect(runAgreementsCli(["check-gate", "--root", dir])).toBe(0);
});
