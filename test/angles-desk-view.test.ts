import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installWeeklyPage } from "../src/angles";
import { applyDeskViewChanges } from "../src/angles-desk-view";
import { readWeeklyPage } from "../src/weekly-page";
import { readDeskView, writeDeskViewLocked, type DeskView } from "../src/desk-view";
import { emptyAgreementsStore, initAgreements } from "../src/agreements";
import { readProjection } from "../src/projection";

const dirs: string[] = [];
function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), "desk-angles-dv-"));
  dirs.push(dir);
  return dir;
}
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

const PAGE = [
  "### Result",
  "Synthetic portfolio fell 1.0% this week.",
  "### Stance",
  "Hold steady.",
  "### Big bets",
  "FICX 8%.",
  "### Swaps",
  "| Sell | Buy |",
  "|---|---|",
  "| FICY | FICX |",
  "### Decisions for you",
  "None this week.",
].join("\n");

function baseDeskView(): DeskView {
  return {
    version: 1,
    updatedAt: "2027-03-01T10:00:00Z",
    view: {
      asOf: "2027-03-01",
      risk: "Measured risk.",
      fact: "Two weak guidance prints.",
      nextEuro: "Add to FICX.",
    },
    holdings: [{ symbol: "FICX", stance: "hold", test: "Margins stay above 60%." }],
    signs: [
      {
        id: "existing-off",
        on: false,
        name: "Existing off sign",
        summary: "Existing off sign: cleared previously",
        symbols: ["FICX"],
        updatedAt: "2027-02-15",
        since: "2027-01-10",
        tripped: "Old trigger",
        clears: "Old clear",
        source: "https://example.org/old",
      },
      {
        id: "existing-on",
        on: true,
        name: "Existing on sign",
        summary: "Existing on sign: still active",
        symbols: ["FICY"],
        updatedAt: "2027-02-20",
        since: "2027-02-20",
        tripped: "Active trigger",
        clears: "Active clear",
        source: "https://example.org/active",
      },
    ],
    outside: [
      {
        id: "existing-day",
        kind: "date",
        date: "2027-03-15",
        status: "confirmed",
        title: "SupplierCo: Investor day",
        who: "SupplierCo",
        what: "Investor day",
        bears: ["FICX"],
        source: "https://example.org/supplier",
        read: "2027-03-01",
      },
    ],
  };
}

test("installWeeklyPage writes weekly/latest.md and dated copy without any book/ directory", () => {
  const root = tempDir();
  const finalPath = join(root, "final.md");
  writeFileSync(finalPath, `---\ntitle: "Angles 2027-03-07T06-00"\n---\n${PAGE}\n`, "utf8");

  const res = installWeeklyPage(root, { runId: "2027-03-07T06-00", date: "2027-03-07", final: finalPath });
  expect(res).toEqual({ path: join(root, "weekly", "latest.md") });
  expect(existsSync(join(root, "book"))).toBe(false);
  expect(existsSync(join(root, "weekly", "2027-03-07.md"))).toBe(true);

  // Exact updated line matches job-watch grep format.
  const latestRaw = readFileSync(join(root, "weekly", "latest.md"), "utf8");
  expect(latestRaw.split("\n")).toContain("updated: 2027-03-07");

  const read = readWeeklyPage(root);
  expect(read && !("unavailable" in read)).toBe(true);
  if (read && !("unavailable" in read)) {
    expect(read.date).toBe("2027-03-07");
    expect(read.now).toContain("### Result");
    expect(read.now).toContain("### Decisions for you");
  }
});

test("applyDeskViewChanges applies one-way signs ON and outside adds into desk-view.json, rebuilds projection, and refuses off/edits", () => {
  const root = tempDir();
  initAgreements(root, emptyAgreementsStore("2027-03-07T06:00:00Z"), {
    actor: "test", source: "synthetic-test", now: "2027-03-07T06:00:00Z",
  });
  writeDeskViewLocked(root, baseDeskView());

  const finalPath = join(root, "final.md");
  writeFileSync(finalPath, [
    "---",
    'title: "Angles 2027-03-07T06-00"',
    "---",
    PAGE,
    "",
    "## Desk view changes",
    "",
    "```signs",
    JSON.stringify([
      {
        id: "new-sign",
        name: "New funding sign",
        state: "on",
        since: "2027-03-07",
        symbols: ["FICX"],
        tripped: "Major lender paused commitments.",
        source: "https://example.org/new-sign",
        clears: "Commitments resume.",
      },
      {
        id: "existing-off",
        name: "Existing off sign",
        state: "on",
        since: "2027-03-07",
        symbols: ["FICX", "FICZ"],
        tripped: "Condition returned.",
        source: "https://example.org/reopened",
        clears: "Clears again.",
      },
      {
        id: "existing-on",
        name: "Existing on sign",
        state: "off",
        since: "2027-02-20",
        ended: "2027-03-07",
        symbols: ["FICY"],
        tripped: "Active trigger",
        source: "https://example.org/active",
        clears: "Active clear",
      },
    ], null, 2),
    "```",
    "",
    "```outside",
    JSON.stringify([
      {
        kind: "date",
        id: "new-date",
        date: "2027-03-12",
        status: "confirmed",
        who: "PeerCo",
        what: "Product launch",
        bears: ["FICX"],
        source: "https://example.org/launch",
        read: "2027-03-07",
      },
      {
        kind: "results",
        id: "peer-res",
        symbols: ["FICZ"],
        bet: "compute",
        source: "https://example.org/peer-ir",
        read: "2027-03-07",
      },
      {
        kind: "date",
        id: "existing-day",
        date: "2027-03-19",
        status: "expected",
        who: "SupplierCo",
        what: "Moved investor day",
        bears: ["FICX"],
        source: "https://example.org/supplier-2",
        read: "2027-03-07",
      },
    ], null, 2),
    "```",
  ].join("\n"), "utf8");

  const res = applyDeskViewChanges(root, finalPath, { now: "2027-03-07T08:00:00Z" });
  expect(res.applied.some(l => l.includes("new-sign"))).toBe(true);
  expect(res.applied.some(l => l.includes("existing-off"))).toBe(true);
  expect(res.applied.some(l => l.includes("new-date"))).toBe(true);
  expect(res.applied.some(l => l.includes("peer-res"))).toBe(true);

  // Refusals: turning existing-on off, changing existing-off symbols, and editing existing-day.
  expect(res.refused.some(l => l.includes("existing-on") && l.includes("off"))).toBe(true);
  expect(res.refused.some(l => l.includes("existing-off") && l.includes("symbols"))).toBe(true);
  expect(res.refused.some(l => l.includes("existing-day") && l.includes("stays with the lead"))).toBe(true);

  const dv = readDeskView(root);
  expect(dv.ok).toBe(true);
  if (!dv.ok) return;
  expect(dv.data.signs.find(s => s.id === "new-sign")?.on).toBe(true);
  expect(dv.data.signs.find(s => s.id === "existing-off")).toMatchObject({ on: true, symbols: ["FICX"] });
  expect(dv.data.signs.find(s => s.id === "existing-on")?.on).toBe(true);
  expect(dv.data.outside.find(o => o.id === "existing-day")?.date).toBe("2027-03-15");
  expect(dv.data.outside.some(o => o.id === "new-date")).toBe(true);
  expect(dv.data.outside.some(o => o.id === "peer-res" && o.kind === "results")).toBe(true);

  // Projection immediately rebuilt with newly turned-on signs.
  const proj = readProjection(root, Date.parse("2027-03-07T08:01:00Z"));
  expect(proj.ok).toBe(true);
  if (proj.ok) {
    expect(proj.data.signs?.map(s => s.id).sort()).toEqual(["existing-off", "existing-on", "new-sign"]);
  }
});
