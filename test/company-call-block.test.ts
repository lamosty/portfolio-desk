import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateDemoDataInChild as generateDemoData } from "./fixtures/demo-child";

const REPO = join(import.meta.dir, "..");
const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

/** Company call blocks after one extra agreement write: an ended alarm on BBB. */
function callBlocks() {
  const dir = mkdtempSync(join(tmpdir(), "desk-company-call-"));
  dirs.push(dir);
  const out = generateDemoData(dir, new Date());
  const proc = Bun.spawnSync([process.execPath, "-e", `
    process.env.DESK_DATA_DIR = ${JSON.stringify(out)};
    process.env.OML_DIR = ${JSON.stringify(join(out, "sources"))};
    process.env.DESK_ENV_FILE = ${JSON.stringify(join(out, "absent.env"))};
    const { agreementLevelId, readAgreements, writeAgreements } = await import("./src/agreements");
    const { readDeskView } = await import("./src/desk-view");
    const { companyViewFromStores } = await import("./src/web/snapshot");
    const cur = readAgreements(${JSON.stringify(out)});
    if (!cur.ok) throw new Error(cur.error);
    const ended = { tag: "owner", kind: "alert", symbol: "BBB", op: "below", level: 10, basis: "close", note: "Retired synthetic alarm", until: "2020-01-01" };
    const id = agreementLevelId(ended);
    writeAgreements(${JSON.stringify(out)}, s => ({ ...s, levels: [...s.levels, { ...ended, id }] }), { expectedRevision: cur.data.revision, actor: "test", op: "add", id: "levels:" + id, source: "synthetic", ownerWords: "Synthetic alarm words.", now: "2026-11-20T10:00:00Z" });
    const dv = readDeskView(${JSON.stringify(out)});
    console.log(JSON.stringify({
      asOf: dv.ok ? dv.data.view.asOf : null,
      AAA: companyViewFromStores("AAA"), BBB: companyViewFromStores("BBB"), DDD: companyViewFromStores("DDD"),
    }));
  `], { cwd: REPO, stdout: "pipe", stderr: "pipe" });
  expect(proc.exitCode, proc.stderr.toString()).toBe(0);
  return JSON.parse(proc.stdout.toString());
}

test("the call block names only levels in effect, and says there is no price line when none is", () => {
  const { AAA, BBB, DDD } = callBlocks();
  expect(AAA.now).toContain("Sell line: below");
  expect(AAA.now).not.toContain("No price line.");
  expect(BBB.now).not.toContain("Retired synthetic alarm");
  expect(BBB.now).toContain("No price line.");
  expect(DDD.now).toContain("No price line.");
});

test("the call block keeps the day its text was written, never the migration or the desk view's date", () => {
  const { asOf, AAA, BBB, DDD } = callBlocks();
  // AAA's text comes from its archived chapter, dated three days before the demo day.
  expect(AAA.updated).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  expect(AAA.updated < asOf).toBe(true);
  expect(AAA.updated).not.toBe(AAA.archivedOn);
  // BBB has no archived chapter, and the only later change is an ended alarm the block doesn't show.
  expect(BBB.updated).toBeUndefined();
  expect(DDD.updated).toBeUndefined();
});

test("the call block opens with the call, not a raw label", () => {
  const { AAA } = callBlocks();
  expect(AAA.now.startsWith("Fictional demand and cash-flow view.")).toBe(true);
  expect(AAA.now).not.toMatch(/\*\*(trade|core|conviction|new-money|cash):\*\*/);
});
