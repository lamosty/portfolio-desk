import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateDemoDataInChild as generateDemoData } from "./fixtures/demo-child";

const REPO = join(import.meta.dir, "..");
const dirs: string[] = [];
function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), "desk-site-no-book-"));
  dirs.push(dir);
  return dir;
}
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

test("demo data seeds core stores without creating book/ or first-page-check.json", () => {
  const dir = tempDir();
  const out = generateDemoData(dir, new Date("2027-04-06T16:00:00Z"));
  expect(existsSync(join(out, "book"))).toBe(false);
  expect(existsSync(join(out, "first-page-check.json"))).toBe(false);
  expect(existsSync(join(out, "agreements.json"))).toBe(true);
  expect(existsSync(join(out, "desk-view.json"))).toBe(true);
  expect(existsSync(join(out, "weekly", "latest.md"))).toBe(true);
  expect(existsSync(join(out, "book-state.json"))).toBe(true);
  expect(existsSync(join(out, "projection.json"))).toBe(true);
});

test("R6: site adapters preserve screens and controls across switch rows, archived prose, Ideas decisions, Since last look, and Waiting on you pointer", () => {
  const dir = tempDir();
  const nowIso = "2027-04-06T16:00:00Z";
  const out = generateDemoData(dir, new Date(nowIso));
  const proc = Bun.spawnSync([process.execPath, "-e", `
    import { symlinkSync, writeFileSync } from "node:fs";
    import { join } from "node:path";
    process.env.DESK_DATA_DIR = ${JSON.stringify(out)};
    process.env.OML_DIR = ${JSON.stringify(join(out, "sources"))};
    process.env.DESK_ENV_FILE = ${JSON.stringify(join(out, "absent.env"))};
    const tools = await import("./src/tools");
    const { loadFirstPageInputs, composeFirstPage } = await import("./src/web/first-page");
    const { bookSnapshot, companySnapshot, nowSnapshot } = await import("./src/web/snapshot");
    const { planData, marketBookData, ideasData } = await import("./src/web/pages-data");
    const { readSinceLastLook } = await import("./src/site-data");
    const { renderFirstPage } = await import("./web/js/first.js");
    const { renderCompany } = await import("./web/js/site-view.js");
    const { writeAgreements, readAgreements } = await import("./src/agreements");
    const cur = readAgreements(${JSON.stringify(out)});
    if (cur.ok) {
      writeAgreements(${JSON.stringify(out)}, s => ({
        ...s,
        plan: [...s.plan, { id: "plan-secret-id-99", title: "Synthetic added step", date: "2027-04-08", condition: "After review", state: "waiting", tag: "owner" }],
      }), { expectedRevision: cur.data.revision, actor: "test-actor-xyz", op: "add", id: "plan:plan-secret-id-99", source: "synthetic", ownerWords: "Wait for Q2 before adding.", now: "2027-04-06T15:30:00Z" });
    }
    // Add an archive symlink escape attempt to verify confinement.
    const outsideFile = join(${JSON.stringify(out)}, "secret-outside.md");
    writeFileSync(outsideFile, "---\\ntitle: Secret\\nupdated: 2027-04-01\\nstatus: current\\nsources: []\\n---\\n## Now\\nSecret\\n");
    try { symlinkSync(outsideFile, join(${JSON.stringify(out)}, "archive", "book-2026-12", "evil-link.md")); } catch {}

    const inputs = await loadFirstPageInputs(tools, ${JSON.stringify(nowIso)});
    const page = composeFirstPage(inputs, ${JSON.stringify(nowIso)});
    const html = String(renderFirstPage(page));
    const book = bookSnapshot();
    const bookFull = bookSnapshot("weekly/latest.md");
    const archivedList = (book.chapters ?? []).filter((c: any) => c.archived);
    const archivedOpened = archivedList[0] ? bookSnapshot(archivedList[0].path) : null;
    const escapedTraversal = bookSnapshot("../secret-outside.md");
    const escapedSymlink = bookSnapshot("archive/evil-link.md");
    const nowSnap = await nowSnapshot(tools);
    const co = await companySnapshot(tools, "AAA");
    const coHtml = String(renderCompany(co));
    const plan = planData();
    const market = marketBookData();
    const peopleChapter = market.chapters.find((c: any) => /people/i.test(c.path));
    const ideas = await ideasData(tools);
    const since = readSinceLastLook({ since: "2027-04-05T20:00:00Z", dataDir: ${JSON.stringify(out)}, now: Date.parse(${JSON.stringify(nowIso)}) });
    const planRow = since.rows.find(r => r.verdict === "plan-changed");
    console.log(JSON.stringify({
      pageErrors: page.errors,
      agreementResult: page.agreement?.result,
      hasWaitingSection: html.includes("Waiting on you"),
      hasNeedsYouPointer: html.includes("Needs you"),
      firstSwitchesCount: page.switches?.length ?? 0,
      firstSwitchRule: page.switches?.[0]?.rule ?? "",
      nowSwitchesCount: nowSnap.switches?.switch?.length ?? 0,
      nowSwitchRule: nowSnap.switches?.switch?.[0]?.rule ?? "",
      bookFirstCount: book.first?.length ?? 0,
      bookFullHasResult: typeof (bookFull as any)?.now === "string" && (bookFull as any).now.includes("Result"),
      archivedChapterCount: archivedList.length,
      archivedOpenedBody: (archivedOpened as any)?.body ?? (archivedOpened as any)?.now ?? "",
      archivedOpenedNotice: (archivedOpened as any)?.archiveNotice ?? "",
      escapedTraversalUnavailable: Boolean((escapedTraversal as any)?.unavailable),
      escapedSymlinkUnavailable: Boolean((escapedSymlink as any)?.unavailable),
      coBookNow: co.book?.now ?? "",
      coHtml,
      peopleNow: peopleChapter?.now ?? "",
      planHasSteps: plan.plan.plan.length > 0,
      ideasDecided: ideas.decided,
      planChangeHeadline: planRow?.headline ?? "",
    }));
  `], { cwd: REPO });
  expect(proc.exitCode, proc.stderr.toString()).toBe(0);
  const res = JSON.parse(proc.stdout.toString());
  expect(res.pageErrors).toEqual([]);
  expect(res.agreementResult).toBe("passed");
  // 1. Open questions live in Coplora, so Today has no Waiting on you block and no pointer to it.
  expect(res.hasWaitingSection).toBe(false);
  expect(res.hasNeedsYouPointer).toBe(false);
  // 2. Switch rows from agreements rules of kind switch_action appear on Today and Market.
  expect(res.firstSwitchesCount).toBeGreaterThan(0);
  expect(res.firstSwitchRule).toContain("breadth");
  expect(res.nowSwitchesCount).toBeGreaterThan(0);
  expect(res.nowSwitchRule).toContain("breadth");
  // 3. Archived prose: /book lists & opens older chapters read-only with required notice; refuses traversal & symlinks.
  expect(res.bookFirstCount).toBe(1);
  expect(res.bookFullHasResult).toBe(true);
  expect(res.archivedChapterCount).toBeGreaterThan(0);
  // The site's own date form ("9 Dec"), never the stored ISO day.
  expect(res.archivedOpenedNotice).toMatch(/^Archived on \d{1,2} [A-Z][a-z]{2}; no longer updated\.$/);
  expect(res.archivedOpenedBody.length).toBeGreaterThan(10);
  expect(res.escapedTraversalUnavailable).toBe(true);
  expect(res.escapedSymlinkUnavailable).toBe(true);
  // Company page keeps structured block ABOVE archived reasoning with notice.
  const structuredIdx = res.coBookNow.indexOf("Stance:");
  const archivedIdx = res.coBookNow.indexOf("Archived on ");
  const reasoningIdx = res.coBookNow.indexOf("Archived synthetic reasoning");
  expect(structuredIdx).toBeGreaterThanOrEqual(0);
  expect(archivedIdx).toBeGreaterThan(structuredIdx);
  expect(reasoningIdx).toBeGreaterThan(archivedIdx);
  expect(res.coHtml).toContain("Archived on ");
  // Market people chapter ("Account records and the desk's read") comes from archive with notice.
  expect(res.peopleNow).toMatch(/Archived on \d{1,2} [A-Z][a-z]{2}; no longer updated\./);
  expect(res.peopleNow).toContain("Archived synthetic people read");
  // 4. Ideas "Recently decided": plain rows + owner words + interactive decision notes; NO IDs, revisions, or actors.
  const decidedText = JSON.stringify(res.ideasDecided);
  expect(res.ideasDecided.length).toBeGreaterThan(0);
  expect(decidedText).toContain("Synthetic added step");
  expect(decidedText).toContain("Wait for Q2 before adding.");
  expect(decidedText).toContain("Keep the cash buffer until results.");
  expect(decidedText).not.toContain("plan-secret-id-99");
  expect(decidedText).not.toContain("test-actor-xyz");
  expect(decidedText).not.toMatch(/Revision \d+/);
  // 5. Since last look: plain row form ("Plan changed: <title>"), NO IDs.
  expect(res.planChangeHeadline).toContain("Plan changed: Synthetic added step");
  expect(res.planChangeHeadline).not.toContain("plan-secret-id-99");
});

test("site adapters and utility scripts no longer import src/book, src/now-page, or src/book-fences", () => {
  const files = [
    "src/site-data.ts",
    "src/web/ask-context.ts",
    "src/web/first-page.ts",
    "src/web/pages-data.ts",
    "src/web/snapshot.ts",
    "src/web/watchers.ts",
    "scripts/demo-data.ts",
    "scripts/desk-gates.ts",
    "scripts/trading-record-pack.ts",
    "scripts/exam-replay-mcp.ts",
  ];
  for (const rel of files) {
    const src = readFileSync(join(REPO, rel), "utf8");
    expect(src, `${rel} should not import src/book`).not.toMatch(/['"](\.\.?\/)+(src\/)?book['"]/);
    expect(src, `${rel} should not import src/now-page`).not.toMatch(/['"](\.\.?\/)+(src\/)?now-page['"]/);
    expect(src, `${rel} should not import src/book-fences`).not.toMatch(/['"](\.\.?\/)+(src\/)?book-fences['"]/);
  }
});
