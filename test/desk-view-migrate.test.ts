import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { emptyAgreementsStore, initAgreements } from "../src/agreements";
import { DESK_VIEW_FILE, readDeskView, type DeskView } from "../src/desk-view";
import {
  buildDeskViewFromBook, readBookDeskViewInventory, verifyDeskViewBookCoverage,
} from "../src/desk-view-migrate";
import { rebuildStateFromDisk } from "../src/state-rebuild";
import { loadOutsideForRead, loadSignsForRead, loadSymbolBookContext } from "../src/store-readers";
import { frozenDeskViewSchema } from "./fixtures/frozen-desk-view-schema";

const REPO = join(import.meta.dir, "..");
const dirs: string[] = [];
function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), "desk-view-migrate-"));
  dirs.push(dir);
  return dir;
}
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

function makeInventedBook(bookDir: string) {
  mkdirSync(join(bookDir, "names"), { recursive: true });

  writeFileSync(join(bookDir, "weekly.md"), [
    "---",
    "title: This week",
    "updated: 2027-03-07",
    "status: current",
    "first: true",
    "sources:",
    "  - https://example.org/peer-coverage",
    "---",
    "",
    "## Now",
    "",
    "### Result",
    "Portfolio gained 1.2% on the week.",
    "",
    "### Stance",
    "- Risk: Carry selective growth exposure while credit spreads stay calm.",
    "- What changes this: Two consecutive weak guidance quarters across compute leaders.",
    "- Next euro: Add to FICX on post-results clarity before expanding smaller bets.",
    "",
    "### Big bets",
    "Compute infrastructure remains the core theme.",
    "",
    "### Swaps",
    "| Action | Name | Why |",
    "|---|---|---|",
    "| Trim | FICY | Margin pressure persists. |",
    "| Add | FICX | Order backlog accelerated. |",
    "",
    "### Decisions for you",
    "None this week.",
    "",
    "## Decided",
    "- 2027-03-07: Weekly review installed.",
    "",
    "## Replaced",
    "- Nothing yet.",
    "",
  ].join("\n"), "utf8");

  writeFileSync(join(bookDir, "portfolio.md"), [
    "---",
    "title: Fictional portfolio",
    "updated: 2027-03-06",
    "status: current",
    "first: true",
    "sources:",
    "  - https://example.org/peer-coverage",
    "---",
    "",
    "## Now",
    "",
    "```labels",
    JSON.stringify([
      { symbol: "FICX", label: "core", call: "Hold core compute supplier while margins expand." },
      { symbol: "FICY", label: "trade", call: "Trim if backlog softens next quarter." },
      { symbol: "FICZ", label: "conviction", call: "Keep long-term industrial leader through 2027." },
    ], null, 2),
    "```",
    "",
    "```signs",
    JSON.stringify([
      {
        id: "credit-tightening",
        name: "Private credit tightening",
        state: "on",
        since: "2027-03-01",
        symbols: ["FICX", "FICY"],
        tripped: "Two lenders paused new data-center facilities.",
        source: "https://example.org/credit-note",
        clears: "Lending resumes at normal spreads.",
      },
      {
        id: "old-tariff-sign",
        name: "Cleared tariff sign",
        state: "off",
        since: "2027-01-10",
        ended: "2027-02-20",
        symbols: ["FICZ"],
        tripped: "Proposed import levy announced.",
        source: "https://example.org/tariff-cleared",
        clears: "Proposal withdrawn.",
      },
    ], null, 2),
    "```",
    "",
    "```outside",
    JSON.stringify([
      {
        kind: "date",
        id: "foundry-investor-day",
        date: "2027-03-18",
        status: "confirmed",
        who: "FoundryCo",
        what: "Annual capex guidance update",
        bears: ["FICX"],
        source: "https://example.org/foundry",
        read: "2027-03-05",
      },
      {
        kind: "date",
        id: "policy-window",
        from: "2027-03-20",
        to: "2027-03-25",
        who: "Trade Office",
        what: "Export licensing review window",
        bet: "compute",
        source: "https://example.org/window",
        read: "2027-03-06",
      },
      {
        kind: "results",
        id: "peer-results",
        symbols: ["FIQE", "FIQF"],
        bears: ["FICX", "FICY"],
      },
    ], null, 2),
    "```",
    "",
    "## Decided",
    "",
    "## Replaced",
    "",
  ].join("\n"), "utf8");

  writeFileSync(join(bookDir, "names", "FICX.md"), [
    "---",
    "title: Fictional Compute X",
    "updated: 2027-03-05",
    "status: current",
    "sources: []",
    "---",
    "## Now",
    "**The call:** Add on pullbacks while backlog stays above four quarters.",
    "**The test now:** Gross margin must stay above 62% on 2027-04-28 results.",
    "## Decided",
    "## Replaced",
  ].join("\n"), "utf8");

  writeFileSync(join(bookDir, "names", "FICY.md"), [
    "---",
    "title: Fictional Cloud Y",
    "updated: 2027-03-05",
    "status: current",
    "sources: []",
    "---",
    "## Now",
    "The call: Trim half if demand softens.",
    "",
    "### Business test",
    "Net retention must stay above 105%.",
    "## Decided",
    "## Replaced",
  ].join("\n"), "utf8");

  writeFileSync(join(bookDir, "names", "FICZ.md"), [
    "---",
    "title: Fictional Industrial Z",
    "updated: 2027-03-05",
    "status: current",
    "sources: []",
    "---",
    "## Now",
    "**The call:** Keep long-term industrial leader through 2027.",
    "**Business test:** Backlog must grow at least 10% year over year.",
    "## Decided",
    "## Replaced",
  ].join("\n"), "utf8");

  // Generated now.md must be ignored by migration.
  writeFileSync(join(bookDir, "now.md"), "Generated 2027-03-07T06:55:00Z from account reading 2027-03-07T06:50:00Z; edits are overwritten.\n# Now\nGenerated noise\n", "utf8");
}

test("migrate builds full desk-view.json from an invented Book and passes strict coverage gate", () => {
  const root = tempDir(), bookDir = join(root, "book");
  makeInventedBook(bookDir);

  const built = buildDeskViewFromBook(bookDir, { now: "2027-03-07T12:00:00Z" });
  expect(built.ok).toBe(true);
  if (!built.ok) return;

  expect(built.deskView.view.asOf).toBe("2027-03-07");
  expect(built.deskView.view.risk).toContain("selective growth");
  expect(built.deskView.view.fact).toContain("Two consecutive weak guidance");
  expect(built.deskView.view.nextEuro).toContain("Add to FICX");

  // All 3 symbols (2 names/ files + 1 labels-only symbol FICZ) are migrated with stances and tests.
  expect(built.deskView.holdings.map(h => h.symbol).sort()).toEqual(["FICX", "FICY", "FICZ"]);
  const ficx = built.deskView.holdings.find(h => h.symbol === "FICX")!;
  const ficy = built.deskView.holdings.find(h => h.symbol === "FICY")!;
  const ficz = built.deskView.holdings.find(h => h.symbol === "FICZ")!;
  expect(ficx.stance).toBe("add");
  expect(ficx.test).toContain("Gross margin must stay above 62%");
  expect(ficx.testDate).toBe("2027-04-28");
  expect(ficy.stance).toBe("trim");
  expect(ficy.test).toBe("Net retention must stay above 105%.");
  expect(ficz.stance).toBe("hold");
  expect(ficz.test).toContain("Backlog must grow");

  // Both ON and OFF signs preserved; ON sign active with full metadata.
  expect(built.deskView.signs).toHaveLength(2);
  expect(built.deskView.signs.find(s => s.id === "credit-tightening")?.on).toBe(true);
  expect(built.deskView.signs.find(s => s.id === "old-tariff-sign")?.on).toBe(false);

  // All 3 outside rows preserved (date, window, results).
  expect(built.deskView.outside.map(o => o.id).sort()).toEqual(["foundry-investor-day", "peer-results", "policy-window"]);
  expect(built.deskView.outside.find(o => o.id === "peer-results")).toMatchObject({
    kind: "results", symbols: ["FIQE", "FIQF"], bears: ["FICX", "FICY"],
  });
  expect(built.coverage.ok).toBe(true);
  expect(built.coverage.errors).toEqual([]);
});

test("an over-long Book bet refuses without --input and passes coverage with the --input bet", () => {
  const root = tempDir(), bookDir = join(root, "book");
  makeInventedBook(bookDir);
  const longBet = "compute buildout across foundries, memory makers, and power suppliers.";
  expect(longBet.length).toBe(70);
  const portfolio = join(bookDir, "portfolio.md");
  writeFileSync(portfolio, readFileSync(portfolio, "utf8").replace('"bet": "compute"', `"bet": "${longBet}"`));

  const refused = buildDeskViewFromBook(bookDir, { now: "2027-03-07T12:00:00Z" });
  expect(refused.ok).toBe(false);
  expect(refused.coverage.errors.some(e => e.includes('"policy-window" field "bet": exceeds 64-character'))).toBe(true);

  const built = buildDeskViewFromBook(bookDir, {
    now: "2027-03-07T12:00:00Z",
    input: { outside: { "policy-window": { bet: "compute buildout" } } },
  });
  expect(built.coverage.errors).toEqual([]);
  expect(built.ok).toBe(true);
  expect(built.deskView?.outside.find(o => o.id === "policy-window")?.bet).toBe("compute buildout");
});

test("coverage gate refuses when any Book sign, outside row, holding, business test or view is missing", () => {
  const root = tempDir(), bookDir = join(root, "book");
  makeInventedBook(bookDir);
  const inv = readBookDeskViewInventory(bookDir);
  const built = buildDeskViewFromBook(bookDir, { now: "2027-03-07T12:00:00Z" });
  expect(built.ok).toBe(true);
  if (!built.ok) return;

  const dropSign: DeskView = { ...built.deskView, signs: built.deskView.signs.filter(s => s.id !== "credit-tightening") };
  expect(verifyDeskViewBookCoverage(inv, dropSign).ok).toBe(false);

  const turnOffSign: DeskView = {
    ...built.deskView,
    signs: built.deskView.signs.map(s => s.id === "credit-tightening" ? { ...s, on: false } : s),
  };
  expect(verifyDeskViewBookCoverage(inv, turnOffSign).ok).toBe(false);

  const dropOutside: DeskView = { ...built.deskView, outside: built.deskView.outside.slice(0, 2) };
  expect(verifyDeskViewBookCoverage(inv, dropOutside).ok).toBe(false);

  const dropHolding: DeskView = { ...built.deskView, holdings: built.deskView.holdings.filter(h => h.symbol !== "FICZ") };
  expect(verifyDeskViewBookCoverage(inv, dropHolding).ok).toBe(false);

  const dropTest: DeskView = {
    ...built.deskView,
    holdings: built.deskView.holdings.map(h => h.symbol === "FICX" ? { symbol: "FICX", stance: "add" } : h),
  };
  expect(verifyDeskViewBookCoverage(inv, dropTest).ok).toBe(false);
});

test("CLI migrate --from-book refuses broken Book fences, supports --dry-run, and writes desk-view.json + weekly/latest.md", () => {
  const root = tempDir(), bookDir = join(root, "book"), outDir = join(root, "desk");
  mkdirSync(outDir, { recursive: true });
  makeInventedBook(bookDir);

  // Dry-run outputs complete candidate + coverage without writing files.
  const dry = spawnSync(process.execPath, [
    "scripts/desk-view-write.ts", "migrate", "--from-book", bookDir, "--root", outDir, "--dry-run", "--now", "2027-03-07T12:00:00Z",
  ], { cwd: REPO, encoding: "utf8" });
  expect(dry.status).toBe(0);
  const dryJson = JSON.parse(dry.stdout);
  expect(dryJson.ok).toBe(true);
  expect(dryJson.dryRun).toBe(true);
  expect(dryJson.deskView.holdings).toHaveLength(3);
  expect(existsSync(join(outDir, DESK_VIEW_FILE))).toBe(false);

  // Real write persists desk-view.json and seeds weekly/latest.md.
  const run = spawnSync(process.execPath, [
    "scripts/desk-view-write.ts", "migrate", "--from-book", bookDir, "--root", outDir, "--now", "2027-03-07T12:00:00Z",
  ], { cwd: REPO, encoding: "utf8" });
  expect(run.status).toBe(0);
  const res = JSON.parse(run.stdout);
  expect(res.ok).toBe(true);
  expect(res.weeklySeeded).toBe(true);
  expect(readDeskView(outDir).ok).toBe(true);
  expect(readFileSync(join(outDir, "weekly", "latest.md"), "utf8")).toContain("updated: 2027-03-07");

  // Malformed signs fence in Book causes migrate to refuse non-zero without overwriting output.
  const badOut = join(root, "bad-desk");
  mkdirSync(badOut, { recursive: true });
  writeFileSync(join(bookDir, "portfolio.md"), readFileSync(join(bookDir, "portfolio.md"), "utf8").replace('"state": "on"', '"state": "broken"'));
  const fail = spawnSync(process.execPath, [
    "scripts/desk-view-write.ts", "migrate", "--from-book", bookDir, "--root", badOut,
  ], { cwd: REPO, encoding: "utf8" });
  expect(fail.status).not.toBe(0);
  expect(existsSync(join(badOut, DESK_VIEW_FILE))).toBe(false);
});

test("desk-view cutover: absent desk-view.json fails closed without Book fallback; migrate --from-book populates desk-view.json atomically", () => {
  const root = tempDir(), bookDir = join(root, "book"), outDir = join(root, "desk");
  mkdirSync(outDir, { recursive: true });
  makeInventedBook(bookDir);
  initAgreements(outDir, {
    ...emptyAgreementsStore("2027-03-07T12:00:00Z"),
    labels: [{ symbol: "FICX", tag: "owner", label: "core", call: "Hold core" }],
  }, { actor: "test", source: "cutover", ownerWords: "Activate agreements", now: "2027-03-07T12:00:00Z" });

  // 1. Before migrate --from-book (no desk-view.json): readers fail closed against desk-view.json (no Book fallback).
  expect(loadSignsForRead(bookDir, outDir).errors.map(e => e.path)).toEqual([DESK_VIEW_FILE]);
  expect(loadOutsideForRead(bookDir, outDir).errors.map(e => e.path)).toEqual([DESK_VIEW_FILE]);
  const preCtx = loadSymbolBookContext("FICX", outDir, bookDir, "2027-03-07T12:00:00Z");
  expect(preCtx.source).toBe("projection");
  expect(preCtx.error).toMatch(/desk-view/);
  expect(preCtx.stance).toBeUndefined();
  const preRb = rebuildStateFromDisk(outDir, { now: "2027-03-07T12:00:00Z" });
  expect(preRb.ok).toBe(true);
  if (preRb.ok) {
    expect(preRb.projection.signs).toBeNull();
    expect(preRb.projection.meta.sources.signs?.src).toBe(DESK_VIEW_FILE);
  }

  // 2. Run migrate --from-book: atomically writes valid desk-view.json and immediately serves all readers!
  const run = spawnSync(process.execPath, [
    "scripts/desk-view-write.ts", "migrate", "--from-book", bookDir, "--root", outDir, "--now", "2027-03-07T12:00:00Z",
  ], { cwd: REPO, encoding: "utf8" });
  expect(run.status).toBe(0);
  expect(readDeskView(outDir).ok).toBe(true);

  // Edit the Book afterwards to prove readers follow desk-view.json alone, never Book!
  writeFileSync(join(bookDir, "portfolio.md"), readFileSync(join(bookDir, "portfolio.md"), "utf8").replace("credit-tightening", "book-only-sign"));
  const postSigns = loadSignsForRead(bookDir, outDir);
  expect(postSigns.signs.map(s => [s.id, s.sources])).toContainEqual(["credit-tightening", [DESK_VIEW_FILE]]);
  expect(postSigns.signs.some(s => s.id === "book-only-sign")).toBe(false);
  expect(loadOutsideForRead(bookDir, outDir).outside.map(o => [o.id, o.sources])).toContainEqual(["foundry-investor-day", [DESK_VIEW_FILE]]);
  const postCtx = loadSymbolBookContext("FICX", outDir, bookDir, "2027-03-07T12:00:00Z");
  expect(postCtx.source).toBe("projection");
  expect(postCtx.error).toBeUndefined();
  expect(postCtx.stance).toBe("add");
  expect(postCtx.test).toContain("Gross margin must stay above 62%");
  const postRb = rebuildStateFromDisk(outDir, { now: "2027-03-07T12:00:00Z" });
  expect(postRb.ok).toBe(true);
  if (postRb.ok) {
    expect(postRb.projection.meta.sources.signs?.src).toBe(DESK_VIEW_FILE);
    // Outside dates stay out of the projection; whats_new.outsideDates carries them.
    expect("outside" in postRb.projection).toBe(false);
    expect(postRb.projection.signs?.some(s => s.id === "credit-tightening")).toBe(true);
  }
});

test("R3: walks nested chapters recursively, handles duplicates/conflicts/malformed fences, and refuses symlinks or unreadable dirs", () => {
  const root = tempDir(), bookDir = join(root, "book");
  makeInventedBook(bookDir);

  // Add deeply nested theme chapter with an ON sign, an outside date, and an identical duplicate of credit-tightening.
  mkdirSync(join(bookDir, "themes", "power"), { recursive: true });
  writeFileSync(join(bookDir, "themes", "power", "grid.md"), [
    "---", "title: Grid bottlenecks", "updated: 2027-03-06", "status: current", "sources: []", "---",
    "## Now",
    "```signs",
    JSON.stringify([
      {
        id: "credit-tightening",
        name: "Private credit tightening",
        state: "on",
        since: "2027-03-01",
        symbols: ["FICX", "FICY"],
        tripped: "Two lenders paused new data-center facilities.",
        source: "https://example.org/credit-note",
        clears: "Lending resumes at normal spreads.",
      },
      {
        id: "grid-queue-delay",
        name: "Grid queue delay",
        state: "on",
        since: "2027-03-05",
        symbols: ["FICX"],
        tripped: "Interconnection queues exceeded 48 months.",
        source: "https://example.org/grid-queue",
        clears: "Queue times drop below 36 months.",
      },
    ]),
    "```",
    "```outside",
    JSON.stringify([
      {
        kind: "date",
        id: "grid-auction",
        date: "2027-03-22",
        status: "confirmed",
        who: "Grid Operator",
        what: "Capacity auction result",
        bears: ["FICX"],
        source: "https://example.org/grid-auction",
        read: "2027-03-06",
      },
    ]),
    "```",
    "## Decided", "## Replaced",
  ].join("\n"), "utf8");

  const ok = buildDeskViewFromBook(bookDir, { now: "2027-03-07T12:00:00Z" });
  expect(ok.ok).toBe(true);
  if (!ok.ok) return;
  expect(ok.deskView.signs.map(s => s.id).sort()).toEqual(["credit-tightening", "grid-queue-delay", "old-tariff-sign"]);
  expect(ok.deskView.outside.map(o => o.id).sort()).toEqual(["foundry-investor-day", "grid-auction", "peer-results", "policy-window"]);
  expect(() => frozenDeskViewSchema.parse(ok.deskView)).not.toThrow();

  // Conflicting sign in nested chapter must refuse.
  const conflictDir = join(root, "book-conflict");
  makeInventedBook(conflictDir);
  mkdirSync(join(conflictDir, "themes"), { recursive: true });
  writeFileSync(join(conflictDir, "themes", "conflict.md"), [
    "---", "title: Conflict", "updated: 2027-03-06", "status: current", "sources: []", "---",
    "## Now",
    "```signs",
    JSON.stringify([{
      id: "credit-tightening", name: "Private credit tightening", state: "on", since: "2027-03-01",
      symbols: ["FICZ"], tripped: "Different trigger.", source: "https://example.org/other", clears: "Other clear.",
    }]),
    "```",
    "## Decided", "## Replaced",
  ].join("\n"), "utf8");
  const conflict = buildDeskViewFromBook(conflictDir, { now: "2027-03-07T12:00:00Z" });
  expect(conflict.ok).toBe(false);
  expect(conflict.coverage.errors.some(e => e.includes("conflicting signs") && e.includes("credit-tightening"))).toBe(true);

  // Conflicting outside row in nested chapter must refuse.
  const outConflictDir = join(root, "book-out-conflict");
  makeInventedBook(outConflictDir);
  mkdirSync(join(outConflictDir, "themes"), { recursive: true });
  writeFileSync(join(outConflictDir, "themes", "out.md"), [
    "---", "title: Out conflict", "updated: 2027-03-06", "status: current", "sources: []", "---",
    "## Now",
    "```outside",
    JSON.stringify([{
      kind: "date", id: "foundry-investor-day", date: "2027-03-19", status: "expected",
      who: "FoundryCo", what: "Moved date", bears: ["FICX"],
      source: "https://example.org/foundry-2", read: "2027-03-06",
    }]),
    "```",
    "## Decided", "## Replaced",
  ].join("\n"), "utf8");
  const outConflict = buildDeskViewFromBook(outConflictDir, { now: "2027-03-07T12:00:00Z" });
  expect(outConflict.ok).toBe(false);
  expect(outConflict.coverage.errors.some(e => e.includes("conflicting outside") && e.includes("foundry-investor-day"))).toBe(true);

  // Malformed outside fence in nested chapter must refuse.
  const malDir = join(root, "book-malformed");
  makeInventedBook(malDir);
  mkdirSync(join(malDir, "themes"), { recursive: true });
  writeFileSync(join(malDir, "themes", "bad.md"), [
    "---", "title: Bad", "updated: 2027-03-06", "status: current", "sources: []", "---",
    "## Now",
    "```outside",
    "{ not valid json",
    "```",
    "## Decided", "## Replaced",
  ].join("\n"), "utf8");
  const mal = buildDeskViewFromBook(malDir, { now: "2027-03-07T12:00:00Z" });
  expect(mal.ok).toBe(false);
  expect(mal.coverage.errors.some(e => e.includes("themes/bad.md"))).toBe(true);

  // Symlinked nested directory must refuse and name the path.
  const symDir = join(root, "book-symlink");
  makeInventedBook(symDir);
  const external = join(root, "external");
  mkdirSync(external, { recursive: true });
  symlinkSync(external, join(symDir, "linked-themes"));
  const symRes = buildDeskViewFromBook(symDir, { now: "2027-03-07T12:00:00Z" });
  expect(symRes.ok).toBe(false);
  expect(symRes.coverage.errors.some(e => e.includes("linked-themes") && e.toLowerCase().includes("symlink"))).toBe(true);

  // Unreadable nested directory refuses and names the directory.
  if (process.getuid?.() !== 0) {
    const lockedDir = join(root, "book-locked");
    makeInventedBook(lockedDir);
    const hidden = join(lockedDir, "secret-themes");
    mkdirSync(hidden, { recursive: true });
    chmodSync(hidden, 0o000);
    try {
      const lockedRes = buildDeskViewFromBook(lockedDir, { now: "2027-03-07T12:00:00Z" });
      expect(lockedRes.ok).toBe(false);
      expect(lockedRes.coverage.errors.some(e => e.includes("secret-themes"))).toBe(true);
    } finally {
      chmodSync(hidden, 0o700);
    }
  }
});

test("R3: a Business test heading extracts its condition (never heading); missing business test, view fields, or results evidence refuse with no fallback and succeed with --input", () => {
  const root = tempDir(), bookDir = join(root, "book");
  makeInventedBook(bookDir);

  // 1. A "### Business test" heading on FICX: must extract "Revenue must exceed 5%.", NOT "### Business test".
  writeFileSync(join(bookDir, "names", "FICX.md"), [
    "---", "title: FICX", "updated: 2027-03-05", "status: current", "sources: []", "---",
    "## Now",
    "The call: Hold FICX.",
    "",
    "### Business test",
    "Revenue must exceed 5%.",
    "## Decided", "## Replaced",
  ].join("\n"), "utf8");
  const headingCase = buildDeskViewFromBook(bookDir, { now: "2027-03-07T12:00:00Z" });
  expect(headingCase.ok).toBe(true);
  if (headingCase.ok) {
    expect(headingCase.deskView.holdings.find(h => h.symbol === "FICX")?.test).toBe("Revenue must exceed 5%.");
  }

  // Empty Business test heading followed by another heading must refuse (never certify the heading).
  writeFileSync(join(bookDir, "names", "FICX.md"), [
    "---", "title: FICX", "updated: 2027-03-05", "status: current", "sources: []", "---",
    "## Now",
    "The call: Hold FICX.",
    "### Business test",
    "### Risks",
    "Supply chain.",
    "## Decided", "## Replaced",
  ].join("\n"), "utf8");
  const emptyTest = buildDeskViewFromBook(bookDir, { now: "2027-03-07T12:00:00Z" });
  expect(emptyTest.ok).toBe(false);
  expect(emptyTest.coverage.errors.some(e => e.includes("FICX") && e.includes("test"))).toBe(true);

  // Restore FICX with a valid business test for the remaining omission checks.
  writeFileSync(join(bookDir, "names", "FICX.md"), [
    "---", "title: FICX", "updated: 2027-03-05", "status: current", "sources: []", "---",
    "## Now",
    "The call: Hold FICX.",
    "",
    "### Business test",
    "Revenue must exceed 5%.",
    "## Decided", "## Replaced",
  ].join("\n"), "utf8");

  // 2. Real Book extraction omissions:
  // - weekly.md has ONLY Risk (no fact, no nextEuro) -> must NOT borrow risk!
  // - names/FICY.md has ONLY "The call: Trim half." (no labelled business test) -> must NOT borrow The call!
  // - names/FICZ.md deleted (labels-only symbol) -> must NOT borrow labels[].call!
  // - portfolio.md has sources: [] -> peer-results has no evidence URL!
  writeFileSync(join(bookDir, "weekly.md"), [
    "---", "title: Minimal weekly", "updated: 2027-03-07", "status: current", "first: true", "sources: []", "---",
    "## Now",
    "### Stance",
    "- Risk: Stay selective.",
    "## Decided", "## Replaced",
  ].join("\n"), "utf8");
  writeFileSync(join(bookDir, "names", "FICY.md"), [
    "---", "title: FICY", "updated: 2027-03-05", "status: current", "sources: []", "---",
    "## Now",
    "**The call:** Trim half.",
    "## Decided", "## Replaced",
  ].join("\n"), "utf8");
  rmSync(join(bookDir, "names", "FICZ.md"));
  writeFileSync(
    join(bookDir, "portfolio.md"),
    readFileSync(join(bookDir, "portfolio.md"), "utf8").replace("sources:\n  - https://example.org/peer-coverage", "sources: []"),
    "utf8",
  );

  const refused = buildDeskViewFromBook(bookDir, { now: "2027-03-07T12:00:00Z" });
  expect(refused.ok).toBe(false);
  const errs = refused.coverage.errors.join("\n");
  expect(errs).toContain("fact");
  expect(errs).toContain("nextEuro");
  expect(errs).toContain("FICY");
  expect(errs).toContain("FICZ");
  expect(errs).toContain("peer-results");

  // 3. Explicit private --input file fills ONLY the refused fields and CLI writes a desk-view.json the frozen schema accepts.
  const inputPath = join(root, "private-migrate-input.json");
  const outDir = join(root, "desk-out");
  mkdirSync(outDir, { recursive: true });
  writeFileSync(inputPath, JSON.stringify({
    view: {
      fact: "Two weak quarters in compute orders change this stance.",
      nextEuro: "Add to FICX once gross margin confirms.",
    },
    holdings: {
      FICY: { test: "Net retention must stay above 105%." },
      FICZ: { test: "Industrial backlog must stay above 12 months." },
    },
    outside: {
      "peer-results": { source: "https://example.org/peer-ir", read: "2027-03-06" },
    },
  }, null, 2), "utf8");

  const cli = spawnSync(process.execPath, [
    "scripts/desk-view-write.ts", "migrate",
    "--from-book", bookDir, "--root", outDir, "--input", inputPath, "--now", "2027-03-07T12:00:00Z",
  ], { cwd: REPO, encoding: "utf8" });
  expect(cli.status).toBe(0);
  const parsed = frozenDeskViewSchema.parse(JSON.parse(readFileSync(join(outDir, DESK_VIEW_FILE), "utf8")));
  expect(parsed.view.risk).toBe("Stay selective.");
  expect(parsed.view.fact).toBe("Two weak quarters in compute orders change this stance.");
  expect(parsed.view.nextEuro).toBe("Add to FICX once gross margin confirms.");
  expect(parsed.holdings.find(h => h.symbol === "FICY")?.test).toBe("Net retention must stay above 105%.");
  expect(parsed.holdings.find(h => h.symbol === "FICZ")?.test).toBe("Industrial backlog must stay above 12 months.");
  expect(parsed.outside.find(o => o.id === "peer-results")).toMatchObject({
    source: "https://example.org/peer-ir",
    read: "2027-03-06",
  });
});
