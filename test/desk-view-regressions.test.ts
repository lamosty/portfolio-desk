import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildDeskViewFromBook, migrateBookToDeskView, readBookDeskViewInventory, verifyDeskViewBookCoverage } from "../src/desk-view-migrate";
import { readDeskView, updateDeskView, writeDeskViewLocked } from "../src/desk-view";

const view = { asOf: "2028-04-03", risk: "Invented risk.", fact: "Invented evidence.", nextEuro: "Invented allocation." };
const chapter = (body: string) => `---\ntitle: Invented chapter\nupdated: 2028-04-03\nstatus: current\nsources: []\n---\n## Now\n${body}\n## Decided\nNothing.\n## Replaced\nNothing.\n`;
const initialView = () => ({ version: 1 as const, updatedAt: "2028-04-03T12:00:00Z", view, holdings: [], signs: [], outside: [] });
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "desk-view-regression-"));
  const book = join(dir, "book"), root = join(dir, "data");
  mkdirSync(book); mkdirSync(root);
  writeFileSync(join(book, "weekly.md"), chapter("Invented weekly view."));
  return { dir, book, root };
}

test("full snapshots require a matching generation under the write lock", () => {
  const { root } = fixture();
  writeDeskViewLocked(root, initialView());
  const before = readDeskView(root);
  if (!before.ok) throw new Error("Invented snapshot unavailable.");
  updateDeskView(root, current => ({ ...current, view: { ...current.view, risk: "Updated invented risk." } }));
  expect(() => writeDeskViewLocked(root, before.data)).toThrow();
  expect(() => writeDeskViewLocked(root, before.data, 3000, before.generation)).toThrow();
  const after = readDeskView(root);
  if (!after.ok) throw new Error("Invented snapshot unavailable.");
  expect(after.data.view.risk).toBe("Updated invented risk.");
  writeDeskViewLocked(root, before.data, 3000, after.generation);
  expect(readDeskView(root)).toMatchObject({ ok: true, data: before.data });
});

test("migration refuses an existing store without changing weekly files", () => {
  const { root, book } = fixture();
  writeDeskViewLocked(root, initialView());
  const before = readFileSync(join(root, "desk-view.json"), "utf8");
  expect(() => migrateBookToDeskView({ root, bookDir: book, viewOverrides: view })).toThrow();
  expect(readFileSync(join(root, "desk-view.json"), "utf8")).toBe(before);
  expect(existsSync(join(root, "weekly", "latest.md"))).toBe(false);
});

test("migration refuses linked weekly destinations before changing either store", () => {
  for (const existing of [false, true]) {
    const { dir, book, root } = fixture(), outside = join(dir, "outside");
    mkdirSync(outside);
    if (existing) writeFileSync(join(outside, "latest.md"), "Invented original.");
    symlinkSync(outside, join(root, "weekly"));
    expect(() => migrateBookToDeskView({ bookDir: book, root, viewOverrides: view })).toThrow();
    expect(existsSync(join(root, "desk-view.json"))).toBe(false);
    expect(existsSync(join(outside, "2028-04-03.md"))).toBe(false);
    if (existing) expect(readFileSync(join(outside, "latest.md"), "utf8")).toBe("Invented original.");
    else expect(existsSync(join(outside, "latest.md"))).toBe(false);
  }
});

test("nested company chapters belong to the independently checked coverage inventory", () => {
  const { book } = fixture();
  mkdirSync(join(book, "names", "invented"), { recursive: true });
  writeFileSync(join(book, "names", "invented", "FICX.md"), chapter("The test now: Fictional widget sales grow."));
  const result = buildDeskViewFromBook(book, { viewOverrides: view });
  expect(result.ok).toBe(true);
  expect(result.deskView?.holdings).toContainEqual({ symbol: "FICX", stance: "hold", test: "Fictional widget sales grow." });
  const inventory = readBookDeskViewInventory(book);
  expect(inventory.chapterInventory.some(c => c.path === "names/invented/FICX.md")).toBe(true);
  if (!result.deskView) throw new Error("Invented candidate missing.");
  expect(verifyDeskViewBookCoverage(inventory, { ...result.deskView, holdings: [] }).ok).toBe(false);
});

test("a fenced fake heading cannot hide a later warning sign", () => {
  const { book } = fixture();
  const sign = { id: "invented-sign", name: "Invented sign", state: "on", since: "2028-04-03", symbols: ["FICX"], tripped: "Fictional condition.", source: "https://example.org/invented", clears: "Fictional clearing condition." };
  writeFileSync(join(book, "market.md"), chapter(["Invented text.", "```text", "## Decided", "```", "```signs", JSON.stringify([sign]), "```"].join("\n")));
  const result = buildDeskViewFromBook(book, { viewOverrides: view });
  expect(result.ok).toBe(true);
  expect(result.deskView?.signs[0]).toMatchObject({ id: "invented-sign", on: true });
  const inventory = readBookDeskViewInventory(book);
  expect(inventory.chapterInventory.find(c => c.path === "market.md")?.headings.filter(h => h.title === "Decided")).toHaveLength(1);
});

test("conflicting company chapters fail both build and independent coverage with both paths", () => {
  const { book } = fixture();
  mkdirSync(join(book, "names", "invented"), { recursive: true });
  writeFileSync(join(book, "names", "FICX.md"), chapter("The test now: Fictional widget sales grow."));
  writeFileSync(join(book, "names", "invented", "FICX.md"), chapter("The test now: Fictional widget debt falls."));
  const result = buildDeskViewFromBook(book, { viewOverrides: view });
  expect(result.ok).toBe(false);
  const error = 'Conflicting company chapters for "FICX": "names/FICX.md", "names/invented/FICX.md".';
  expect(result.coverage.errors).toContain(error);
  if (!result.deskView) throw new Error("Invented candidate missing.");
  const coverage = verifyDeskViewBookCoverage(readBookDeskViewInventory(book), result.deskView);
  expect(coverage.ok).toBe(false);
  expect(coverage.errors).toContain(error);
});

test("identical duplicate company chapters merge into one holding and pass coverage", () => {
  const { book } = fixture();
  mkdirSync(join(book, "names", "invented"), { recursive: true });
  const text = chapter("The test now: Fictional widget sales grow.");
  for (const path of ["names/FICX.md", "names/invented/FICX.md"]) writeFileSync(join(book, path), text);
  const result = buildDeskViewFromBook(book, { viewOverrides: view });
  expect(result.ok).toBe(true);
  expect(result.deskView?.holdings).toEqual([{ symbol: "FICX", stance: "hold", test: "Fictional widget sales grow." }]);
  if (!result.deskView) throw new Error("Invented candidate missing.");
  expect(verifyDeskViewBookCoverage(readBookDeskViewInventory(book), result.deskView).ok).toBe(true);
  expect(result.coverage.chapters.filter(c => c.path.startsWith("names/") && c.mapped)).toHaveLength(2);
});

test("unmapped chapters require an explicit skip and retain headings at every level", () => {
  const { book } = fixture();
  writeFileSync(join(book, "unmapped.md"), chapter("###### Invented deep heading\nInvented unmapped prose."));
  const missing = buildDeskViewFromBook(book, { viewOverrides: view });
  expect(missing.ok).toBe(false);
  expect(missing.coverage.errors).toContain('Chapter "unmapped.md" has no migration mapping or explicit skip reason.');
  const mapped = buildDeskViewFromBook(book, { viewOverrides: view, input: { skipChapters: { "unmapped.md": "Invented historical appendix kept in the archive." } } });
  expect(mapped.ok).toBe(true);
  expect(mapped.coverage.chapters.find(c => c.path === "unmapped.md")?.headings).toContainEqual(expect.objectContaining({ title: "Invented deep heading", level: 6 }));
});
