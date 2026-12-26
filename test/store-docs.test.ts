import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const REPO = join(import.meta.dir, "..");
const readDoc = (rel: string) => readFileSync(join(REPO, rel), "utf8");

const DOCS = [
  "AGENTS.md",
  "docs/book.md",
  "jobs/morning.md",
  "jobs/angles.md",
  "jobs/angles-review.md",
  "jobs/results-check.md",
  "jobs/results-review.md",
] as const;

test("analyst brief, docs/book.md and kept job briefs contain no deleted Book script instructions", () => {
  for (const rel of DOCS) {
    const text = readDoc(rel);
    expect(text, `${rel} should not instruct running check-first-page.ts`).not.toContain("check-first-page.ts");
    expect(text, `${rel} should not instruct running now-page.ts`).not.toContain("scripts/now-page.ts");
    expect(text, `${rel} should not reference live book/now.md`).not.toContain("book/now.md");
  }
});

test("AGENTS.md points interactive sessions to the weekly page and the two write scripts", () => {
  const agents = readDoc("AGENTS.md");
  expect(agents).toContain("scripts/agreements-write.ts");
  expect(agents).toContain("scripts/desk-view-write.ts");
  expect(agents).toContain("the weekly page");
  expect(agents).toContain("the desk's view");
  expect(agents).toContain("the owner's agreements");
  expect(agents).toContain("The old Book is archived");
  expect(agents).not.toContain("After any Book edit");
  expect(agents).not.toContain("maintain optional `plan`, `labels`, `open`, `switch`, `stress`, `signs` and `outside` fences");
});

test("docs/book.md documents the archived Book and its structured replacements", () => {
  const doc = readDoc("docs/book.md");
  expect(doc).toContain("archive/book-2026-12");
  expect(doc).toContain("agreements.json");
  expect(doc).toContain("desk-view.json");
  expect(doc).toContain("weekly/latest.md");
  expect(doc).toContain("scripts/agreements-write.ts");
  expect(doc).toContain("scripts/desk-view-write.ts");
  expect(doc).toContain("scripts/archive-book.ts");
  expect(doc).toContain("scripts/restore-book.ts");
  expect(doc).not.toContain("readBookPlan");
  expect(doc).not.toContain("renderNowPage");
});

test("kept job briefs read the weekly page, the desk's view and the owner's agreements", () => {
  const morning = readDoc("jobs/morning.md");
  expect(morning).toContain("the owner's agreements");
  expect(morning).not.toContain("the Book's rules");

  const angles = readDoc("jobs/angles.md");
  expect(angles).toContain("the weekly page");
  expect(angles).toContain("the desk's view");
  expect(angles).toContain("## Desk view changes");
  expect(angles).not.toContain("the Book's first page");

  const anglesReview = readDoc("jobs/angles-review.md");
  expect(anglesReview).toContain("the desk's view");
  expect(anglesReview).toContain("Desk view changes");

  const check = readDoc("jobs/results-check.md");
  expect(check).toContain("the desk's view");
  expect(check).toContain("the owner's agreements");
  expect(check).not.toContain("the Book portfolio and this company's page");

  const review = readDoc("jobs/results-review.md");
  expect(review).toContain("the desk's view");
  expect(review).toContain("the owner's agreements");
  expect(review).not.toContain("never edit the Book");
});
