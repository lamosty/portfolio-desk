import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { DESK_VIEW_FILE, writeDeskViewLocked, type DeskView } from "../src/desk-view";
import { migrateBookToDeskView } from "../src/desk-view-migrate";
import { applyDeskViewChanges } from "../src/angles-desk-view";
import { frozenDeskViewSchema } from "./fixtures/frozen-desk-view-schema";

const REPO = join(import.meta.dir, "..");
const dirs: string[] = [];
function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), "desk-view-r4-"));
  dirs.push(dir);
  return dir;
}
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

function runCli(args: string[], input?: string) {
  return spawnSync(process.execPath, ["scripts/desk-view-write.ts", ...args], {
    cwd: REPO, encoding: "utf8", input,
  });
}

function makeBookWithOffSignAndResults(bookDir: string) {
  mkdirSync(join(bookDir, "names"), { recursive: true });
  writeFileSync(join(bookDir, "weekly.md"), [
    "---", "title: Weekly view", "updated: 2027-03-07", "status: current", "first: true", "sources: []", "---",
    "## Now",
    "### Result", "Portfolio +1.2% this week, +4.0% YTD. S&P 500 +0.5% (+2.1% YTD), Nasdaq 100 +0.8% (+3.0% YTD).",
    "### Stance",
    "- Risk: Measured equity posture.",
    "- What would change it: Two consecutive weak prints.",
    "- Next euro: Add to FICX.",
    "### Big bets", "FICX core position.",
    "### Swaps", "No swaps.",
    "### Decisions for you", "None.",
    "## Decided", "## Replaced",
  ].join("\n"), "utf8");

  writeFileSync(join(bookDir, "portfolio.md"), [
    "---",
    "title: Portfolio",
    "updated: 2027-03-06",
    "status: current",
    "sources:",
    "  - https://example.org/peer-coverage",
    "---",
    "## Now",
    "```labels",
    JSON.stringify([{ symbol: "FICX", label: "core", call: "Hold core compute." }]),
    "```",
    "```signs",
    JSON.stringify([
      {
        id: "active-sign", name: "Active sign", state: "on", since: "2027-03-01",
        symbols: ["FICX"], tripped: "Lead times rose", clears: "Lead times fall", source: "https://example.org/active",
      },
      {
        id: "cleared-sign", name: "Cleared sign", state: "off", since: "2027-02-01", ended: "2027-02-20",
        symbols: ["FICX"], tripped: "Old spike", clears: "Normalized", source: "https://example.org/cleared",
      },
    ]),
    "```",
    "```outside",
    JSON.stringify([
      {
        kind: "date", id: "supplier-day", date: "2027-03-18", status: "confirmed",
        who: "SupplierCo", what: "Capex update", bears: ["FICX"],
        source: "https://example.org/supplier", read: "2027-03-05",
      },
      {
        kind: "results", id: "peer-res", symbols: ["FIQE", "FIQF"], bears: ["FICX"],
      },
    ]),
    "```",
    "## Decided", "## Replaced",
  ].join("\n"), "utf8");

  writeFileSync(join(bookDir, "names", "FICX.md"), [
    "---", "title: FICX", "updated: 2027-03-05", "status: current", "sources: []", "---",
    "## Now",
    "**The call:** Hold FICX.",
    "**The test now:** Gross margin must stay above 60% on 2027-04-28.",
    "## Decided", "## Replaced",
  ].join("\n"), "utf8");
}

test("R4: migrate output (including OFF signs and results outside rows) parses cleanly under frozen schema", () => {
  const root = tempDir(), bookDir = join(root, "book");
  makeBookWithOffSignAndResults(bookDir);

  const res = migrateBookToDeskView({ bookDir, root, now: "2027-03-07T12:00:00Z" });
  expect(res.ok).toBe(true);
  const raw = JSON.parse(readFileSync(join(root, DESK_VIEW_FILE), "utf8"));

  // Must parse verbatim under frozen strict schema.
  const parsed = frozenDeskViewSchema.parse(raw);
  const offSign = parsed.signs.find(s => s.id === "cleared-sign");
  expect(offSign).toBeDefined();
  expect(offSign?.on).toBe(false);
  expect(offSign?.updatedAt).toBe("2027-02-20");
  expect("ended" in (offSign as Record<string, unknown>)).toBe(false);

  const peerRes = parsed.outside.find(o => o.id === "peer-res");
  expect(peerRes).toBeDefined();
  expect(peerRes?.kind).toBe("results");
  expect(peerRes?.source).toBe("https://example.org/peer-coverage");
  expect(peerRes?.read).toBe("2027-03-06");
});

test("R4: desk-view-write CLI output across every mutator parses cleanly under frozen schema", () => {
  const root = tempDir();
  const initial: DeskView = {
    version: 1,
    updatedAt: "2027-03-01T10:00:00Z",
    view: { asOf: "2027-03-01", risk: "Measured risk.", fact: "Two misses change stance.", nextEuro: "Add FICX." },
    holdings: [{ symbol: "FICX", stance: "hold", test: "Gross margin stays above 60%.", testDate: "2027-04-28" }],
    signs: [],
    outside: [],
  };
  expect(runCli(["init", "--root", root, "--json", "-"], JSON.stringify(initial)).status).toBe(0);
  expect(runCli(["set-view", "--root", root, "--as-of", "2027-03-02", "--risk", "Selective risk.", "--now", "2027-03-02T10:00:00Z"]).status).toBe(0);
  expect(runCli(["set-holding", "--root", root, "--symbol", "FICY", "--stance", "add", "--test", "Orders grow 15%.", "--now", "2027-03-02T10:01:00Z"]).status).toBe(0);
  expect(runCli(["sign-set", "--root", root, "--now", "2027-03-02T10:02:00Z", "--json", "-"], JSON.stringify({
    id: "sig-one", on: true, name: "Sig one", summary: "Sig one: active", symbols: ["FICX"],
    updatedAt: "2027-03-02", since: "2027-03-02", tripped: "Tripped text", clears: "Clears text", source: "https://example.org/sig",
  })).status).toBe(0);
  expect(runCli(["sign-off", "--root", root, "--id", "sig-one", "--ended", "2027-03-04", "--now", "2027-03-04T10:00:00Z"]).status).toBe(0);
  expect(runCli(["outside-add", "--root", root, "--now", "2027-03-04T10:01:00Z", "--json", "-"], JSON.stringify({
    id: "peer-res", kind: "results", title: "FICY results", symbols: ["FICY"], bears: ["FICX"],
    source: "https://example.org/ficy-ir", read: "2027-03-04",
  })).status).toBe(0);
  expect(runCli(["set-result", "--root", root, "--now", "2027-03-04T10:02:00Z", "--json", "-"], JSON.stringify({
    asOf: "2027-03-04", weekPct: 1.1, ytdPct: 3.2, sp500WeekPct: 0.4, sp500YtdPct: 2.0, ndxWeekPct: 0.6, ndxYtdPct: 2.5,
  })).status).toBe(0);

  const raw = JSON.parse(readFileSync(join(root, DESK_VIEW_FILE), "utf8"));
  const parsed = frozenDeskViewSchema.parse(raw);
  const offSign = parsed.signs.find(s => s.id === "sig-one");
  expect(offSign?.on).toBe(false);
  expect(offSign?.updatedAt).toBe("2027-03-04");
  expect("ended" in (offSign as Record<string, unknown>)).toBe(false);
});

test("R4: Angles applyDeskViewChanges output parses cleanly under frozen schema and refuses results rows without evidence", () => {
  const root = tempDir();
  writeDeskViewLocked(root, {
    version: 1,
    updatedAt: "2027-03-01T10:00:00Z",
    view: { asOf: "2027-03-01", risk: "Measured risk.", fact: "Two misses.", nextEuro: "Add FICX." },
    holdings: [{ symbol: "FICX", stance: "hold", test: "Gross margin stays above 60%." }],
    signs: [{
      id: "reopen-me", on: false, name: "Reopen me", summary: "Reopen me: cleared",
      symbols: ["FICX"], updatedAt: "2027-02-15", since: "2027-01-10",
      tripped: "Old", clears: "Old clear", source: "https://example.org/old",
    }],
    outside: [],
  });

  const finalPath = join(root, "final.md");
  writeFileSync(finalPath, [
    "---", 'title: "Angles 2027-03-07T06-00"', "---",
    "## Desk view changes",
    "```signs",
    JSON.stringify([
      {
        id: "reopen-me", name: "Reopen me", state: "on", since: "2027-03-07",
        symbols: ["FICX"], tripped: "Condition returned.", clears: "Clears again.", source: "https://example.org/reopened",
      },
      {
        id: "brand-new", name: "Brand new", state: "on", since: "2027-03-07",
        symbols: ["FICX"], tripped: "New trigger.", clears: "New clear.", source: "https://example.org/new",
      },
    ]),
    "```",
    "```outside",
    JSON.stringify([
      {
        kind: "date", id: "day-one", date: "2027-03-14", status: "confirmed",
        who: "SupplierCo", what: "Update", bears: ["FICX"],
        source: "https://example.org/day-one", read: "2027-03-07",
      },
      {
        kind: "results", id: "peer-with-evidence", symbols: ["FICZ"], bet: "compute",
        source: "https://example.org/peer-ir", read: "2027-03-07",
      },
      {
        kind: "results", id: "peer-no-evidence", symbols: ["FICA"], bet: "compute",
      },
    ]),
    "```",
  ].join("\n"), "utf8");

  const res = applyDeskViewChanges(root, finalPath, { now: "2027-03-07T08:00:00Z" });
  expect(res.applied.some(l => l.includes("peer-with-evidence"))).toBe(true);
  expect(res.refused.some(l => l.includes("peer-no-evidence"))).toBe(true);

  const raw = JSON.parse(readFileSync(join(root, DESK_VIEW_FILE), "utf8"));
  const parsed = frozenDeskViewSchema.parse(raw);
  expect(parsed.outside.map(o => o.id).sort()).toEqual(["day-one", "peer-with-evidence"]);
});
