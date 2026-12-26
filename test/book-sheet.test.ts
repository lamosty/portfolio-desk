import { afterEach, expect, test } from "bun:test";

// The page module pulls in the chart code, which listens for window resizes when it loads.
(globalThis as any).window ??= { addEventListener() {} };
// @ts-expect-error Pure browser renderer has no build step.
const { renderSheet, renderPlan } = await import("../web/js/site-pages.js");

test("Plan has no Waiting on you section; open questions live in Coplora", () => {
  const el = { innerHTML: "" };
  renderPlan(el, { open: { open: [{ id: "q1", question: "Synthetic question?", options: ["Yes"] }] } }, null);
  expect(el.innerHTML).toContain("The next steps");
  expect(el.innerHTML).not.toContain("Waiting on you");
  expect(el.innerHTML).not.toContain("Synthetic question?");
});

const realDocument = (globalThis as any).document;
afterEach(() => { (globalThis as any).document = realDocument; });

async function bookSheet(data: unknown) {
  (globalThis as any).document = { querySelector: () => ({ querySelectorAll: () => [] }) };
  const shown: string[] = [];
  await renderSheet("/book", (body: unknown) => shown.push(String(body)), null, async () => ({ data }));
  return shown.at(-1)!;
}

const book = {
  archived: true,
  archivedOn: "2026-12-09",
  first: [{ title: "Weekly page", path: "weekly/latest.md", updated: "2026-12-06", now: "Hold the course this week." }],
  chapters: [
    { title: "Weekly page", path: "weekly/latest.md", updated: "2026-12-06", archived: false },
    { title: "AAA", path: "archive/names/AAA.md", updated: "2026-11-17", archived: true },
    { title: "Cash plan", path: "archive/cash.md", updated: "2026-11-30", archived: true },
  ],
};

test("the Book sheet opens with the archive notice, keeps the live weekly page apart and heads the frozen list as archived", async () => {
  const sheet = await bookSheet(book);
  const notice = sheet.indexOf("Archive: the Book stopped being updated on 9 Dec. The desk's current view is on Today, Plan and the company pages.");
  const weekly = sheet.indexOf("Hold the course this week.");
  const archived = sheet.indexOf("Archived chapters");
  expect(notice).toBeGreaterThan(0);
  expect(weekly).toBeGreaterThan(notice);
  expect(archived).toBeGreaterThan(weekly);
  expect(sheet).toContain("6 Dec");
  expect(sheet).toContain("Read the whole weekly page");
  // The live weekly page is not listed among the frozen chapters.
  expect(sheet.slice(archived)).not.toContain("Weekly page");
  expect(sheet.slice(archived)).toContain("AAA");
  expect(sheet).not.toContain("no longer updated");
  expect(sheet).not.toContain(">Chapters<");
  expect(sheet).toContain(">Ask the desk</button>");
  expect(sheet).not.toContain("Ask about the Book");
});

test("the live weekly page keeps its Weekly page tag on the phone", async () => {
  const sheet = await bookSheet(book);
  expect(sheet).toMatch(/<div class="sec-keep-meta"><section class="sec"><div class="sec-h"><h2>Weekly page<\/h2><span class="meta">Weekly page<\/span>/);
  const css = await Bun.file(new URL("../web/css/site.css", import.meta.url)).text();
  expect(css).toMatch(/@media \(max-width: 599px\) \{ \.sec-keep-meta \.sec-h \.meta \{ display: inline; \} \}/);
  // The override comes after the rule that hides section tags on the phone, so it wins.
  expect(css.indexOf(".sec-keep-meta .sec-h .meta")).toBeGreaterThan(css.indexOf(".sec-h .meta { display: none; }"));
});

test("without an archive the Book sheet shows no archive notice and no archived list", async () => {
  const sheet = await bookSheet({ archived: true, first: book.first, chapters: [book.chapters[0]] });
  expect(sheet).not.toContain("Archive: the Book stopped");
  expect(sheet).not.toContain("Archived chapters");
  expect(sheet).toContain("Hold the course this week.");
});
