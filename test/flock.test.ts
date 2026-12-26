import { expect, test } from "bun:test";
import { closeSync, constants, mkdtempSync, openSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import ts from "typescript";
import { flockLibraries, isFlockLoaded, osFlock } from "../src/flock";

const repoRoot = resolve(import.meta.dir, "..");
const LOCK_EX = 2, LOCK_NB = 4, LOCK_UN = 8;

test("only the two lazy loaders call dlopen under src/", () => {
  // The import probe below only sees the four modules it names, so a new import-time
  // dlopen elsewhere would slip past it. Calls are found in the syntax tree, so a
  // mention in a comment or a string doesn't count.
  const allowed = new Set(["src/flock.ts", "src/data/btc-band-state.ts"]);
  const callers: string[] = [];
  for (const entry of readdirSync(join(repoRoot, "src"), { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith(".ts")) continue;
    const path = join(entry.parentPath, entry.name), rel = relative(repoRoot, path);
    const text = readFileSync(path, "utf8");
    if (!text.includes("dlopen")) continue;
    const source = ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, true);
    const visit = (node: ts.Node) => {
      if (ts.isCallExpression(node)) {
        const callee = node.expression;
        const name = ts.isIdentifier(callee) ? callee.text : ts.isPropertyAccessExpression(callee) ? callee.name.text : "";
        if (name === "dlopen" && !allowed.has(rel)) callers.push(`${rel}:${source.getLineAndCharacterOfPosition(node.getStart()).line + 1}`);
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  expect(callers).toEqual([]);
});

test("flockLibraries selects Darwin dylibs on macOS and libc.so.6 on Linux", () => {
  expect(flockLibraries("darwin")).toEqual(["libc.dylib", "libSystem.B.dylib"]);
  expect(flockLibraries("linux")).toEqual(["libc.so.6"]);
});

test("importing lock-using modules does not dlopen libc at import time", () => {
  const probe = Bun.spawnSync([
    process.execPath, "-e",
    'import { isFlockLoaded } from "./src/flock"; import "./src/agreements"; import "./src/desk-view"; import "./src/book-state"; import "./src/level-watch"; console.log(JSON.stringify({ loaded: isFlockLoaded() }));',
  ], { cwd: repoRoot, stdout: "pipe", stderr: "pipe" });
  expect(probe.exitCode, probe.stderr.toString()).toBe(0);
  expect(JSON.parse(probe.stdout.toString().trim())).toEqual({ loaded: false });
});

test("osFlock loads libc lazily and enforces exclusive non-blocking locks", () => {
  const dir = mkdtempSync(join(tmpdir(), "oml-flock-"));
  const file = join(dir, "test.lock");
  let first = -1, second = -1;
  try {
    first = openSync(file, constants.O_CREAT | constants.O_RDWR, 0o600);
    second = openSync(file, constants.O_CREAT | constants.O_RDWR, 0o600);
    expect(osFlock(first, LOCK_EX | LOCK_NB)).toBe(0);
    expect(isFlockLoaded()).toBe(true);
    expect(osFlock(second, LOCK_EX | LOCK_NB)).not.toBe(0);
    expect(osFlock(first, LOCK_UN)).toBe(0);
    expect(osFlock(second, LOCK_EX | LOCK_NB)).toBe(0);
    expect(osFlock(second, LOCK_UN)).toBe(0);
  } finally {
    if (first !== -1) closeSync(first);
    if (second !== -1) closeSync(second);
    rmSync(dir, { recursive: true, force: true });
  }
});
