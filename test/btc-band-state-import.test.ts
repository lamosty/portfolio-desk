import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";

test("importing bitcoin band state does not open a native library", () => {
  // Follow the three call sites without loading the host's native library.
  const source = ts.createSourceFile("btc-band-state.ts", readFileSync(join(import.meta.dir, "../src/data/btc-band-state.ts"), "utf8"), ts.ScriptTarget.Latest, true);
  const allowedCaller: Record<string, string> = { dlopen: "openLockLibrary", openLockLibrary: "getLockLibrary", getLockLibrary: "bandRunLock" };
  const found = new Set<string>();
  function visit(node: ts.Node, caller = "module") {
    if (ts.isFunctionDeclaration(node)) caller = node.name?.text ?? "anonymous";
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
      const name = node.expression.text;
      if (Object.hasOwn(allowedCaller, name)) {
        expect(caller).toBe(allowedCaller[name]!);
        found.add(name);
      }
    }
    ts.forEachChild(node, child => visit(child, caller));
  }
  visit(source);
  expect([...found].sort()).toEqual(Object.keys(allowedCaller).sort());
});
