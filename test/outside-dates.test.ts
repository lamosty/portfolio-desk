import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { EarningsRow } from "../src/data/marketdata";
import { DESK_VIEW_FILE, writeDeskView, type DeskView } from "../src/desk-view";
import { linkedResultsSymbols, outsideDates } from "../src/outside-dates";

const today = "2031-03-02";
type DvOutside = DeskView["outside"][number];
const hand = (id: string, date: string): DvOutside => ({
  kind: "date", id, date, status: "expected", title: "Investor day", who: "Fictional Supplier Inc", what: "Investor day",
  bears: ["FICX"], source: "https://example.com/ficz/ir", read: "2031-03-01",
});
const seedView = (entries: DvOutside[]) => {
  const root = mkdtempSync(join(tmpdir(), "outside-dates-"));
  writeDeskView(root, { version: 1, updatedAt: "2031-03-02T12:00:00Z", view: { asOf: "2031-03-02", risk: "Hold", fact: "Calm", nextEuro: "Index" }, holdings: [], signs: [], outside: entries });
  return root;
};
const expected = (reportDate: string): EarningsRow => ({ reportDate, fiscal: "Q1 2031", reportTime: "after market close", fetchedAt: "2031-03-01T22:00:00.000Z" });
const never = async (): Promise<EarningsRow[]> => { throw new Error("no provider in this test"); };

test("hand-entered rows inside the 14 days show, the edge day included, and later or passed rows are left out", async () => {
  const root = seedView([hand("inside", "2031-03-05"), hand("edge", "2031-03-16"), hand("later", "2031-03-17"), hand("passed", "2031-03-01"), hand("today", today)]);
  try {
    const out = await outsideDates(today, root, never);
    expect(out.rows.map(r => r.id)).toEqual(["today", "inside", "edge"]);
    expect(out.rows[1]).toEqual({ date: "2031-03-05", id: "inside", status: "expected", who: "Fictional Supplier Inc", what: "Investor day",
      bears: ["FICX"], source: "https://example.com/ficz/ir", read: "2031-03-01", chapters: [DESK_VIEW_FILE] });
    expect(out.days).toBe(14);
    expect(out.uncovered).toBeUndefined();
    expect(out.errors).toBeUndefined();
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("a window that overlaps the 14 days shows as a window and one that has ended is left out", async () => {
  const win = (id: string, from: string, to: string): DvOutside => ({
    kind: "date", id, from, to, title: "Lock-up ends", who: "Fictional Startup", what: "Lock-up ends",
    bet: "Fictional robots theme", source: "https://example.com/ficz/lockup", read: "2031-03-01",
  });
  const root = seedView([win("open", "2031-02-20", "2031-03-04"), win("ahead", "2031-03-16", "2031-04-30"), win("ended", "2031-02-01", "2031-03-01"), win("far", "2031-03-17", "2031-03-20")]);
  try {
    const out = await outsideDates(today, root, never);
    expect(out.rows.map(r => [r.id, r.status])).toEqual([["open", "window"], ["ahead", "window"]]);
    expect(out.rows[0]).toMatchObject({ from: "2031-02-20", to: "2031-03-04", bears: [], bet: "Fictional robots theme" });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("linked companies show their next results date, confirmed from the issuer or expected from the provider", async () => {
  const root = seedView([{ kind: "results", id: "chain", title: "Linked results", symbols: ["FICY", "FICQ", "FICW"], bears: ["FICX"], source: "https://example.com/chain", read: "2031-03-01" }]);
  const calendars: Record<string, EarningsRow[]> = {
    FICY: [{ ...expected("2031-03-10"), reportTime: "before market open", dateSource: "issuer", dateStatus: "confirmed",
      dateConfirmation: { sourceUrl: "https://example.com/ficy/release", recordedAt: "2031-02-27T09:00:00.000Z", reportTime: "before market open" } as EarningsRow["dateConfirmation"] }],
    FICQ: [{ ...expected("2031-01-10"), reportedEPS: 1.2 }, { ...expected("2031-03-12"), reportTime: "unknown" }],
    FICW: [expected("2031-04-10")],
  };
  try {
    const out = await outsideDates(today, root, async s => calendars[s] ?? []);
    expect(out.rows).toEqual([
      { date: "2031-03-10", id: "chain:FICY", status: "confirmed", who: "FICY", what: "Results, before market open", bears: ["FICX"],
        source: "https://example.com/ficy/release", read: "2031-02-27", chapters: [DESK_VIEW_FILE] },
      { date: "2031-03-12", id: "chain:FICQ", status: "expected", who: "FICQ", what: "Results", bears: ["FICX"],
        source: "MarketData results calendar (provider estimate)", read: "2031-03-01", chapters: [DESK_VIEW_FILE] },
    ]);
    expect(out.uncovered).toBeUndefined();
    expect(linkedResultsSymbols(root)).toEqual(["FICQ", "FICW", "FICY"]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("a linked company the calendar cannot cover is named as uncovered and never stops the rest", async () => {
  const root = seedView([{ kind: "results", id: "chain", title: "Linked results", symbols: ["FICY", "FICQ", "FICQW"], bet: "Fictional chips", source: "https://example.com/chain", read: "2031-03-01" }, hand("inside", "2031-03-05")]);
  try {
    const out = await outsideDates(today, root, async s => {
      if (s === "FICY") throw new Error("provider refused");
      if (s === "FICQ") return [];
      return [{ ...expected("2031-03-04"), providerUnavailable: "quota" }];
    });
    expect(out.uncovered).toEqual(["FICQ", "FICQW", "FICY"]);
    expect(out.rows.map(r => r.id)).toEqual(["chain:FICQW", "inside"]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("a symbol the results calendar cannot read is uncovered without a provider call", async () => {
  const root = seedView([{ kind: "results", id: "chain", title: "Linked results", symbols: ["FIC.X", "FICQWZ"], bears: ["FICX"], source: "https://example.com/chain", read: "2031-03-01" }]);
  const asked: string[] = [];
  try {
    const out = await outsideDates(today, root, async s => { asked.push(s); return []; });
    expect(asked).toEqual([]);
    expect(out.uncovered).toEqual(["FIC.X", "FICQWZ"]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("more than 40 rows are cut in date order and the rest are counted", async () => {
  const entries = Array.from({ length: 45 }, (_, i) => hand(`row-${String(i).padStart(2, "0")}`, `2031-03-${String(3 + (i % 10)).padStart(2, "0")}`));
  const root = seedView(entries);
  try {
    const out = await outsideDates(today, root, never);
    expect(out.rows).toHaveLength(40);
    expect(out.more).toBe(5);
    const starts = out.rows.map(r => "date" in r ? r.date : r.from);
    expect(starts).toEqual([...starts].sort());
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("corrupt desk-view.json fails closed with an error", async () => {
  const root = mkdtempSync(join(tmpdir(), "outside-dates-"));
  writeFileSync(join(root, DESK_VIEW_FILE), "{corrupt", "utf8");
  try {
    const out = await outsideDates(today, root, never);
    expect(out.rows).toEqual([]);
    expect(out.errors).toHaveLength(1);
    expect(out.errors![0]).toStartWith(`${DESK_VIEW_FILE}: `);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("a missing desk-view.json gives an empty calendar that says desk-view.json is unavailable", async () => {
  const out = await outsideDates(today, join(tmpdir(), "outside-dates-absent-folder"), never);
  expect(out.days).toBe(14);
  expect(out.rows).toEqual([]);
  expect(out.errors).toHaveLength(1);
  expect(out.errors![0]).toStartWith(`${DESK_VIEW_FILE}: `);
});
