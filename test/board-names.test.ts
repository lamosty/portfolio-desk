import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sourceIs } from "../src/telegram-routing";

const root = mkdtempSync(join(tmpdir(), "desk-board-names-"));
afterAll(() => rmSync(root, { recursive: true }));

// A fresh process per reading: the settings are cached for the life of one.
async function reading(settings: object, env: Record<string, string>) {
  const data = mkdtempSync(join(root, "data-"));
  writeFileSync(join(data, "desk.config.json"), JSON.stringify(settings));
  const code = `
    import { boardVariable } from "./src/config";
    import { pasteCandidates } from "./src/paste-sweep-source";
    import { canonicalTool } from "./scripts/exam-core";
    const links = text => pasteCandidates({ id: "a", at: 0, text, images: [] }).links;
    console.log(JSON.stringify({ engine: boardVariable("ENGINE") ?? null, tools: ["mcp__exampleboard__read", "exampleboard:read", "mcp__coplora__read", "mcp__desk__quotes", "quotes"].map(canonicalTool),
      own: links("https://chat.exampleboard.test/hosts/a/claude/b"), other: links("https://news.example.test/story/a") }));`;
  const { COPLORA_ENGINE: _, ...clean } = process.env;
  const child = Bun.spawn([process.execPath, "--no-env-file", "-e", code], { cwd: join(import.meta.dir, ".."), env: { ...clean, DESK_DATA_DIR: data, ...env }, stdout: "pipe", stderr: "pipe" });
  const [exit, out, error] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  if (exit) throw new Error(error);
  return JSON.parse(out);
}

test("a board under an older name is read once the settings list it", async () => {
  const [known, unknown, both] = await Promise.all([
    reading({ coplora: { aliases: ["exampleboard"] } }, { EXAMPLEBOARD_ENGINE: "codex" }),
    reading({}, { EXAMPLEBOARD_ENGINE: "codex" }),
    reading({ coplora: { aliases: ["exampleboard"] } }, { EXAMPLEBOARD_ENGINE: "codex", COPLORA_ENGINE: "claude" }),
  ]);
  expect(known).toEqual({ engine: "codex", tools: ["coplora:read", "coplora:read", "coplora:read", "desk:quotes", "desk:quotes"], own: [], other: ["https://news.example.test/story/a"] });
  expect(unknown).toMatchObject({ engine: null, tools: ["mcp__exampleboard__read", "exampleboard:read", "coplora:read", "desk:quotes", "desk:quotes"], own: ["https://chat.exampleboard.test/hosts/a/claude/b"] });
  expect(both.engine).toBe("claude");
});

test("a usage reader may put one name before its label and nothing else", () => {
  expect(sourceIs("shared-claude", "shared-claude")).toBe(true);
  expect(sourceIs("exampleboard-shared-claude", "shared-claude")).toBe(true);
  for (const other of ["shared-claude-2", "a-b-shared-claude", "Shared-claude", "", undefined, 7]) expect(sourceIs(other, "shared-claude")).toBe(false);
});
