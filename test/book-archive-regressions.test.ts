import { expect, test } from "bun:test";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { archiveBook, restoreBook } from "../src/book-archive";

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "desk-archive-regression-"));
  const dataDir = join(dir, "data"), book = join(dataDir, "book");
  mkdirSync(book, { recursive: true });
  writeFileSync(join(book, "weekly.md"), "Invented old weekly page.");
  return { dir, dataDir, book };
}
test("archive refuses ancestor aliases before moving or changing modes", () => {
  const { dir, dataDir, book } = fixture(), alias = join(dir, "alias");
  symlinkSync(dataDir, alias);
  expect(() => archiveBook({ dataDir: alias })).toThrow(/alias|symlink/);
  expect(existsSync(book)).toBe(true);
  expect(existsSync(join(dataDir, "archive"))).toBe(false);
});
test("archive and restore refuse multiply linked files before any mutation", () => {
  const a = fixture(), external = join(a.dir, "external.md");
  linkSync(join(a.book, "weekly.md"), external);
  const mode = statSync(external).mode;
  expect(() => archiveBook({ dataDir: a.dataDir })).toThrow(/single-link/);
  expect(statSync(external).mode).toBe(mode);
  expect(existsSync(a.book)).toBe(true);
  const b = fixture(), archived = archiveBook({ dataDir: b.dataDir });
  linkSync(join(archived.to, "weekly.md"), join(b.dir, "external.md"));
  expect(() => restoreBook({ dataDir: b.dataDir })).toThrow(/single-link/);
  expect(existsSync(b.book)).toBe(false);
  expect(existsSync(join(archived.to, ".book-archive-manifest.json"))).toBe(true);
});
test("restore replaces the weekly inode atomically and preserves the original mode", () => {
  const { dataDir, book } = fixture(), original = statSync(join(book, "weekly.md"));
  archiveBook({ dataDir });
  mkdirSync(join(dataDir, "weekly"));
  writeFileSync(join(dataDir, "weekly", "latest.md"), "Invented current weekly page.");
  restoreBook({ dataDir });
  expect(readFileSync(join(book, "weekly.md"), "utf8")).toBe("Invented current weekly page.");
  expect(statSync(join(book, "weekly.md")).ino).not.toBe(original.ino);
  expect(statSync(join(book, "weekly.md")).mode).toBe(original.mode);
});
